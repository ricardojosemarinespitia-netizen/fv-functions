// ============================================================
//  pago-aprobado  ·  Qué hacer cuando una pasarela confirma un pago
// ------------------------------------------------------------
//  Lo usan wompi-webhook y bold-webhook, que ya verificaron
//  que el aviso es auténtico. tx = {id, status, reference, amount_in_cents, currency}.
//  Se puede llamar varias veces con el mismo pago: no duplica nada.
// ============================================================
import { getStore } from "@netlify/blobs";
import { registrarEnSupabase } from "./supabase-pedidos.js";
import { enviarCorreos, limpiarPedido } from "./correos.js";
import { RE_FV20, RE_FV15, RE_FV10, marcarCodigoUsado } from "./vip.js";
import { configSupabase } from "./supabase-rest.js";
import { abrirLegado } from "./vip-legado.js";
import { avisarPush } from "./app/push.js";

// --- Configuración pública ---
// Google Forms queda SOLO como respaldo: se usa si Supabase no registró el pedido.
const FORM_ID             = "1FAIpQLSflsK1YlaHGgdxFdOQ4pvnrF_cA0KUnLUVubAlO2eD3LBfm4Q";

const fmt = (n) => "$" + (Number(n) || 0).toLocaleString("es-CO");

export async function procesarPago(tx, pasarela) {
  const ref = String(tx.reference || "");
  const store = getStore("pedidos");
  // Correo a Felipe cuando un pago necesita que él lo mire. La clave evita repetirlo.
  const alertar = async (caso, pedido) => {
    const r = await enviarCorreos("alerta-pago", {
      caso, pasarela, ref, tx: tx.id, pagado: (Number(tx.amount_in_cents) || 0) / 100,
      esperado: pedido && pedido.total, nombre: pedido && pedido.fullName, celular: pedido && pedido.phone, codigo: pedido && pedido.discountCode
    }, { clave: `alerta-${caso}-${tx.id}` });
    return !!(r.felipe && r.felipe.ok);
  };
  const reintentar = (texto) => new Response(texto, { status: 500 }); // con 500 la pasarela vuelve a mandar el evento

  // 3) Solo actuamos cuando el pago está APROBADO
  if (tx.status !== "APPROVED") {
    if (tx.status === "VOIDED") {
      const p = await store.get(ref, { type: "json", consistency: "strong" }).catch(() => null);
      if (p && (p._processedAt || p._registrado) && !(await alertar("anulado", p))) return reintentar("Falta avisar");
    }
    return new Response(`Ignorado (estado ${tx.status})`, { status: 200 });
  }

  // Consistencia FUERTE: el evento puede llegar segundos después de guardar el pedido.
  let pedido = null, almacen = false;
  for (let i = 0; !pedido && i < 4; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1500));
    try { pedido = await store.get(ref, { type: "json", consistency: "strong" }); almacen = true; } catch { almacen = false; }
  }
  if (!pedido) {
    if (!almacen) return reintentar("Almacén no disponible");
    // Una referencia que no es nuestra (p. ej. un link de pago de Wompi) no es un pedido de la web.
    if (/^FV-/.test(ref) && !(await alertar("sin-datos", null))) return reintentar("Falta avisar");
    return new Response(`Sin pedido pendiente para ${ref}`, { status: 200 });
  }
  if (pedido._processedAt || pedido._revisar) return new Response("Ya estaba procesado", { status: 200 });
  if (pasarela === "bold") pedido = { ...pedido, paymentMethod: "bold" };

  // 3.2) Lo pagado tiene que ser EXACTAMENTE lo que firmó el servidor para este pedido.
  if (!pedido._serverPriced || Number(tx.amount_in_cents) !== Math.round(Number(pedido.total) * 100) || (tx.currency && tx.currency !== "COP")) {
    console.error("pago-aprobado: el pago no cuadra con el pedido", ref, tx.amount_in_cents, pedido.total);
    if (!(await alertar("no-cuadra", pedido))) return reintentar("Falta avisar");
    await store.setJSON(ref, { ...pedido, _revisar: "monto", _txPagada: tx.id });
    return new Response("El monto no coincide: queda para revisar", { status: 200 });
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
      if (rv.ok && rv.usadoRef && rv.usadoRef !== ref) await alertar("codigo-repetido", pedido);
      if (!rv.ok) console.error("pago-aprobado: no se pudo marcar el código (revisar a mano en codigos_descuento):", cod, ref, rv.motivo, rv.error || "");
    } catch (e) {
      console.error("pago-aprobado: error marcando el código (revisar a mano):", cod, ref, e && e.message);
    }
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
    pedido = await store.get(ref, { type: "json", consistency: "strong" }).catch(() => pedido) || pedido;
    if (pasarela === "bold") pedido = { ...pedido, paymentMethod: "bold" };
  }
  if (!completo(pedido)) {
    console.error(
      "pago-aprobado: RECHAZADO, el pedido", ref, "sigue incompleto tras esperar",
      "(fullName:", !!pedido.fullName, "email:", !!pedido.email,
      "cart:", Array.isArray(pedido.cart) ? pedido.cart.length : pedido.cart, ")",
      "No se registra ni se envian correos con datos en blanco."
    );
    await alertar("sin-datos", pedido);
    return new Response("Pedido incompleto: falta identidad del cliente", { status: 409 });
  }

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
  if (!enSupabase.ok && !pedido._respaldo) {
    console.error("pago-aprobado: Supabase no registró", ref, "(", enSupabase.motivo, ") -> respaldo en Google Forms");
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
      const rf = await fetch(`https://docs.google.com/forms/d/e/${FORM_ID}/formResponse`, { method: "POST", body: fd });
      if (rf.ok) pedido._respaldo = true;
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
  let correosOk = false;
  try {
    const datosCorreo = limpiarPedido({ ...pedido, ref });
    const r = await enviarCorreos("pedido", datosCorreo, { pagoConfirmado: true });
    correosOk = r.felipe.ok && r.cliente.ok;
  } catch (e) {
    console.error("Correos:", e);
  }

  // 8) Aviso al celular de Felipe, una sola vez.
  if (enSupabase.motivo === "registrado") await avisarPush("nuevo", { nombre: pedido.fullName, total: pedido.total, ref });

  // 9) Solo queda "done" cuando la base y los dos correos salieron bien. Si algo
  //    falló se responde 500 y Wompi reintenta; nada se duplica (referencia única
  //    en la base e Idempotency-Key en los correos).
  const listo = enSupabase.ok && correosOk;
  await store.setJSON(ref, { ...pedido, _status: listo ? "done" : pedido._status, _registrado: enSupabase.ok || undefined, ...(listo ? { _processedAt: Date.now() } : {}) });
  if (!listo) return reintentar(enSupabase.ok ? "Faltan correos" : "Falta registrar en la base");

  return new Response("OK", { status: 200 });
}
