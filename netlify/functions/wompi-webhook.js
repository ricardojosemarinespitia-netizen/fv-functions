// ============================================================
//  wompi-webhook  ·  Recibe los eventos de Wompi
// ------------------------------------------------------------
//  Wompi hace un POST a esta URL cada vez que una transacción
//  cambia de estado. Cuando el pago queda APROBADO:
//    1. Valida la firma del evento (WOMPI_EVENTS_SECRET)
//    2. Recupera el pedido guardado por save-pending (por referencia)
//    3. Marca usado el código de descuento (Supabase codigos_descuento)
//    4. Lo registra en Supabase (clientes, pedidos, pedidos_items,
//       suscriptores). Google Forms solo como respaldo si Supabase falla.
//    5. Envía los correos a Felipe y al cliente vía Resend (lib/correos.js,
//       el mismo módulo que usa la función enviar-correo)
//  Variables de Supabase: SUPABASE_URL y SUPABASE_SERVICE_KEY.
//
//  Así el pedido se registra AUNQUE el cliente cierre la ventana
//  de Wompi sin dar "Volver al comercio".
//
//  Variables de entorno requeridas en Netlify:
//    WOMPI_EVENTS_SECRET   -> Secreto de eventos (Wompi > Desarrolladores)
//    RESEND_API_KEY        -> Clave de Resend
//    RESEND_FROM           -> "Felipe Vergel <pedidos@felipevergel.com>"
//    EMAIL_FELIPE          -> buzón donde Felipe recibe los avisos
//  (El correo lleva la línea de Black Friday: lib/correos.js la arma con
//   subtotalLista/descuentoBF/bfPct que fija wompi-sign.)
// ============================================================
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import { registrarEnSupabase } from "./lib/supabase-pedidos.js";
import { enviarCorreos, limpiarPedido } from "./lib/correos.js";
import { RE_FV20, RE_FV15, RE_FV10, marcarCodigoUsado } from "./lib/vip.js";
import { configSupabase } from "./lib/supabase-rest.js";
import { abrirLegado } from "./lib/vip-legado.js";
import { enviarCompraMeta } from "./lib/meta-capi.js";
import { avisarPush } from "./lib/app/push.js";

// --- Configuración pública ---
// Google Forms queda SOLO como respaldo: se usa si Supabase no registró el pedido.
const FORM_ID             = "1FAIpQLSflsK1YlaHGgdxFdOQ4pvnrF_cA0KUnLUVubAlO2eD3LBfm4Q";

const fmt = (n) => "$" + (Number(n) || 0).toLocaleString("es-CO");

// ── Respaldo de verificación · SOLO si falta WOMPI_EVENTS_SECRET ──────────
//  Por que existe: antes el webhook fallaba ABIERTO (`if (secret && sig && …)`).
//  Endurecerlo a "sin secreto -> 503 y no proceso nada" cierra el agujero, pero
//  si esa variable no estuviera creada en Netlify el dia del despliegue se
//  dejarian de registrar TODAS las ventas en Google Forms y de enviar los dos
//  correos, en silencio (Wompi reintenta unas veces y desiste).
//  En vez de creerle al POST (inseguro) o de tirarlo (rompe el negocio), se le
//  pregunta a la fuente de verdad: la propia API de Wompi. Si Wompi confirma la
//  transaccion con la misma referencia, estado y monto, el evento es real.
//  Si Wompi no la confirma —o no responde— se rechaza igual que antes.
async function confirmarConWompi(tx) {
  if (!tx || !tx.id) return false;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5000);
  try {
    const cabeceras = { "Content-Type": "application/json" };
    // La llave publica puede viajar sin riesgo; algunos comercios la exigen.
    const pub = process.env.WOMPI_PUBLIC_KEY;
    if (pub) cabeceras.Authorization = "Bearer " + pub;

    const r = await fetch(
      "https://production.wompi.co/v1/transactions/" + encodeURIComponent(tx.id),
      { headers: cabeceras, signal: ctl.signal }
    );
    if (!r.ok) {
      console.error("wompi-webhook: Wompi respondio", r.status, "al confirmar", tx.id);
      return false;
    }
    const j = await r.json();
    const real = j && j.data;
    if (!real) return false;

    const refOk = String(real.reference) === String(tx.reference);
    const estadoOk = String(real.status) === String(tx.status);
    // El monto solo se compara si el evento lo trae (no bloquear por un campo ausente).
    const montoOk =
      tx.amount_in_cents == null ||
      Number(real.amount_in_cents) === Number(tx.amount_in_cents);

    return refOk && estadoOk && montoOk;
  } catch (e) {
    console.error("wompi-webhook: no se pudo confirmar la transaccion contra Wompi:", e.message);
    return false;
  } finally {
    clearTimeout(t);
  }
}

export default async (req) => {
  // 1) Leer el evento
  const raw = await req.text();
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return new Response("JSON inválido", { status: 400 });
  }

  const tx = event && event.data && event.data.transaction;
  if (!tx) {
    return new Response("Sin transacción", { status: 200 });
  }

  // 2) Validar que el evento viene de Wompi — NUNCA se procesa a ciegas.
  //    Antes esto era `if (secret && sig && ...)`: si faltaba la variable de
  //    entorno, la validación se SALTABA y cualquier POST forjado se procesaba
  //    como un pago real (registro en Forms + correos).
  //
  //    Camino normal   -> firma del evento con WOMPI_EVENTS_SECRET.
  //    Camino degradado (sin esa variable) -> se confirma la transacción contra
  //      la API de Wompi, para que el negocio no se caiga si la variable falta.
  const secret = process.env.WOMPI_EVENTS_SECRET;
  const sig = event.signature;

  if (secret) {
    if (!sig || !Array.isArray(sig.properties) || !sig.checksum) {
      return new Response("Evento sin firma", { status: 401 });
    }

    const concat = sig.properties
      .map((path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), event.data))
      .join("");
    const calc = crypto
      .createHash("sha256")
      .update(concat + event.timestamp + secret)
      .digest("hex")
      .toUpperCase();

    const esperado = Buffer.from(calc, "utf8");
    const recibido = Buffer.from(String(sig.checksum).toUpperCase(), "utf8");
    // timingSafeEqual exige la misma longitud: si no coincide, ya es firma inválida.
    if (esperado.length !== recibido.length || !crypto.timingSafeEqual(esperado, recibido)) {
      return new Response("Firma inválida", { status: 401 });
    }
  } else {
    console.error(
      "wompi-webhook: falta WOMPI_EVENTS_SECRET en Netlify (Site settings > Environment " +
      "variables). Modo degradado: el evento se confirma contra la API de Wompi. " +
      "Configura la variable para volver al camino normal."
    );
    const confirmado = await confirmarConWompi(tx);
    if (!confirmado) {
      console.error("wompi-webhook: RECHAZADO, Wompi no confirma", tx.id, tx.reference);
      return new Response("Transacción no confirmada por Wompi", { status: 401 });
    }
    console.warn("wompi-webhook: evento aceptado por confirmación directa con Wompi:", tx.reference);
  }

  // 3) Solo actuamos cuando el pago está APROBADO
  if (tx.status !== "APPROVED") {
    return new Response(`Ignorado (estado ${tx.status})`, { status: 200 });
  }

  const ref = tx.reference;
  const store = getStore("pedidos");
  // Lectura con consistencia FUERTE: el webhook puede dispararse pocos segundos
  // después de save-pending; con la consistencia eventual por defecto el pedido
  // recién guardado a veces todavía no se ve y la venta se perdía sin más.
  // (Misma corrección que ya tenía el webhook de Alejandra.)
  let pedido = await store.get(ref, { type: "json", consistency: "strong" }).catch(() => null);

  // Reintento defensivo por si aún no propagó (hasta 3 intentos, 1,5 s c/u).
  for (let i = 0; !pedido && i < 3; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    pedido = await store.get(ref, { type: "json", consistency: "strong" }).catch(() => null);
  }

  if (!pedido) {
    return new Response(`Sin pedido pendiente para ${ref}`, { status: 200 });
  }

  // 3.5) Código de descuento (FV20, FV15 o FV10): se gasta SOLO aquí, con el pago
  //      APROBADO por Wompi, y solo si fue el código que dio el descuento
  //      cobrado (wompi-sign guarda discountCode únicamente en ese caso). Va
  //      ANTES de la idempotencia: si el navegador ya marcó el pedido como
  //      "done", el código igual tiene que quedar usado. Es idempotente
  //      (Supabase: codigos_descuento, filtro usado=false).
  const cod = String(pedido.discountCode || "");
  if (pedido._serverPriced && (RE_FV20.test(cod) || RE_FV15.test(cod) || RE_FV10.test(cod)) && Number(pedido.discountAmount) > 0) {
    try {
      const rv = await marcarCodigoUsado(configSupabase(), cod, ref, { legado: await abrirLegado() });
      if (!rv.ok) console.error("wompi-webhook: no se pudo marcar el código (revisar a mano en codigos_descuento):", cod, ref, rv.motivo, rv.error || "");
    } catch (e) {
      console.error("wompi-webhook: error marcando el código (revisar a mano):", cod, ref, e && e.message);
    }
  }

  // 4) Idempotencia: si ya se procesó (aquí o en el navegador), no repetir
  //    correos ni respaldo. PERO el pedido igual tiene que quedar en Supabase:
  //    cuando el cliente vuelve de Wompi, el navegador lo marca "done" y ya
  //    no escribe en ninguna base (antes iba a la hoja); el único que lo
  //    registra es este webhook. registrarEnSupabase es idempotente.
  if (pedido._status === "done") {
    await enviarCompraMeta(ref, pedido, tx);
    if (pedido._serverPriced && pedido.email && Array.isArray(pedido.cart) && pedido.cart.length) {
      try {
        const r = await registrarEnSupabase(ref, pedido, tx);
        if (!r.ok) console.error("wompi-webhook: pedido 'done' sin registrar en Supabase (revisar a mano):", ref, r.motivo);
        if (r.motivo === "registrado") await avisarPush("nuevo", { nombre: pedido.fullName, total: pedido.total, ref });
      } catch (e) {
        console.error("wompi-webhook: Supabase (pedido done):", ref, e && e.message);
      }
    }
    return new Response("Ya estaba procesado", { status: 200 });
  }

  // El registro llega en DOS escrituras separadas: wompi-sign pone el precio
  // primero (server-a-server, siempre a tiempo) y el navegador del cliente
  // llama despues con fullName/email/phone/cart. Ese `if (!pedido)` de arriba
  // ya queda satisfecho con SOLO la primera escritura, asi que si la segunda
  // se demora, el webhook seguia de largo con el pedido incompleto: registraba
  // en Google Forms y mandaba los correos con nombre/correo/piezas en blanco.
  // Caso real: FV-1788187888658-JG258 (31-ago-2026), pago aprobado y sin
  // registrar — la causa de fondo era la llamada fire-and-forget en
  // checkout.html (corregida por separado con keepalive+reintento), pero
  // esta espera es la red de seguridad para cuando aun asi llegue tarde.
  const completo = (p) => !!(p && p.fullName && p.email && Array.isArray(p.cart) && p.cart.length);
  for (let i = 0; !completo(pedido) && i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    pedido = await store.get(ref, { type: "json", consistency: "strong" }).catch(() => pedido);
  }
  if (!completo(pedido)) {
    console.error(
      "wompi-webhook: RECHAZADO, el pedido", ref, "sigue incompleto tras esperar",
      "(fullName:", !!pedido.fullName, "email:", !!pedido.email,
      "cart:", Array.isArray(pedido.cart) ? pedido.cart.length : pedido.cart, ")",
      "No se registra ni se envian correos con datos en blanco."
    );
    return new Response("Pedido incompleto: falta identidad del cliente", { status: 409 });
  }

  // 4.5) El pedido tiene que haber pasado por wompi-sign (recalculo del monto
  //      contra el catalogo del servidor). Sin esto, alguien con el secreto de
  //      integridad de Wompi (aunque ya no viaje en el cliente, pudo copiarse
  //      mientras estuvo expuesto) podia llamar a save-pending con un total
  //      inventado, firmar ese mismo monto por su cuenta y pagarlo directo en
  //      Wompi sin pasar nunca por wompi-sign: el webhook igual registraba la
  //      venta y mandaba los correos con el precio falso.
  //      _serverPriced solo lo pone wompi-sign (ver save-pending.js), asi que
  //      exigirlo aqui cierra ese camino aunque la clave vieja siga circulando.
  if (!pedido._serverPriced) {
    console.error(
      "wompi-webhook: RECHAZADO, el pedido", ref, "nunca paso por wompi-sign",
      "(_serverPriced ausente). No se registra ni se envian correos."
    );
    return new Response("Pedido no verificado por el servidor", { status: 409 });
  }

  // Compra hacia Meta (aunque el cliente no vuelva a la página).
  await enviarCompraMeta(ref, pedido, tx);

  // 5) Armar datos
  const cart = pedido.cart || [];
  const lineas = cart
    .map((i) => `${i.qty}x ${i.sku ? `[${i.sku}] ` : ""}${i.name} (${i.color}) - ${fmt(i.price * i.qty)}`)
    .join("\n");
  const entrega = `${pedido.address || ""}${pedido.city ? ", " + pedido.city : ""}`;

  // 6) Registrar en Supabase (fuente de verdad): cliente, pedido, piezas y el
  //    correo del comprador en suscriptores (origen "compra").
  let enSupabase = { ok: false, motivo: "no-intentado" };
  try {
    enSupabase = await registrarEnSupabase(ref, pedido, tx);
  } catch (e) {
    console.error("Supabase (no bloqueante):", e);
  }

  // 6.5) RESPALDO: solo si Supabase NO registró el pedido (caído, pausado o sin
  //      variables), se manda a Google Forms como antes para no perder la venta.
  //      Con Supabase funcionando esta escritura era redundante y se quitó.
  if (!enSupabase.ok) {
    console.error("wompi-webhook: Supabase no registró", ref, "(", enSupabase.motivo, ") -> respaldo en Google Forms");
    try {
      const productos = cart
        .map((i) => `${i.qty}× ${i.sku ? `[${i.sku}] ` : ""}${i.name} (${i.color}) — ${fmt(i.price * i.qty)}`)
        .join(" | ");
      const qty = cart.reduce((s, i) => s + i.qty, 0);
      const desc = `PEDIDO #${ref} · ${pedido.email} · ${productos} · Total ${fmt(pedido.total)} [AUTO/WEBHOOK]`;
      const fd = new URLSearchParams();
      fd.append("entry.297753956", pedido.fullName || "");
      fd.append("entry.1064695391", entrega);
      fd.append("entry.1732518498", pedido.phone || "");
      fd.append("entry.1495498498", desc);
      fd.append("entry.932926498", String(qty));
      await fetch(`https://docs.google.com/forms/d/e/${FORM_ID}/formResponse`, { method: "POST", body: fd });
    } catch (e) {
      console.error("Google Forms (respaldo):", e);
    }
  }

  // 7) Correos (Felipe + cliente)
  //    Las plantillas y el envío por Resend viven en lib/correos.js (los
  //    datos del cliente se escapan allí). Cada correo es independiente y un
  //    fallo NO rompe el flujo: el pedido ya quedó registrado arriba.
  //    El Idempotency-Key "pedido-<ref>-<rol>" evita que el correo salga
  //    dos veces si el navegador ya lo envió con enviar-correo.
  try {
    const datosCorreo = limpiarPedido({ ...pedido, ref });
    const r = await enviarCorreos("pedido", datosCorreo, { pagoConfirmado: true });
    if (!r.felipe.ok) console.error("Correo Felipe:", r.felipe.error);
    if (!r.cliente.ok) console.error("Correo cliente:", r.cliente.error);
  } catch (e) {
    console.error("Correos (no bloqueante):", e);
  }

  // 8) (El código de descuento ya se marcó usado en el paso 3.5, en Supabase.
  //    Antes los FV15 se marcaban aquí en la hoja vía Apps Script "markUsed".)

  // 9) Marcar como procesado (idempotencia)
  await store.setJSON(ref, { ...pedido, _status: "done", _processedAt: Date.now() });

  // 10) Aviso al celular de Felipe (nunca lanza ni demora más de unos segundos).
  if (enSupabase.motivo !== "ya-existia") await avisarPush("nuevo", { nombre: pedido.fullName, total: pedido.total, ref });

  return new Response("OK", { status: 200 });
};
