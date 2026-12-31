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
import crypto from "node:crypto";
import { procesarPago } from "./lib/pago-aprobado.js";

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

  return procesarPago(tx, "wompi");
};
