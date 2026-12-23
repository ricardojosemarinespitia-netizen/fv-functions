// Compra hacia Meta desde el servidor (API de Conversiones).
// El píxel del navegador no la ve si el cliente no vuelve del banco (PSE).
// event_id = referencia del pedido (igual que el eventID del píxel en compra.js),
// así Meta no la cuenta dos veces. Sin META_CAPI_TOKEN no hace nada.
// Correo y celular salen solo cifrados (SHA-256), como los pide Meta.
import crypto from "node:crypto";

const PIXEL = "887358797507942";
const hash = (v) => crypto.createHash("sha256").update(v).digest("hex");

export function eventoCompra(ref, pedido, tx) {
  const usuario = {};
  const correo = String(pedido.email || "").trim().toLowerCase();
  let cel = String(pedido.phone || "").replace(/\D/g, "");
  if (cel.length === 10 && cel.startsWith("3")) cel = "57" + cel;
  if (correo) usuario.em = [hash(correo)];
  if (cel) usuario.ph = [hash(cel)];
  const cart = Array.isArray(pedido.cart) ? pedido.cart : [];
  const cuando = Date.parse((tx && tx.finalized_at) || "") || Date.now();
  return {
    event_name: "Purchase",
    event_time: Math.floor(cuando / 1000),
    event_id: ref,
    action_source: "website",
    event_source_url: "https://felipevergel.com/checkout.html",
    user_data: usuario,
    custom_data: {
      currency: "COP",
      value: Number(pedido.total) || 0,
      content_type: "product",
      content_ids: cart.map((i) => String(i.sku || i.id)),
      num_items: cart.reduce((s, i) => s + (Number(i.qty) || 0), 0),
      order_id: ref
    }
  };
}

// Nunca lanza: la medición no puede frenar el registro del pedido ni los correos.
export async function enviarCompraMeta(ref, pedido, tx) {
  try {
    const token = process.env.META_CAPI_TOKEN;
    if (!token) return { ok: false, motivo: "sin-token" };
    if (!pedido || !pedido._serverPriced || !(pedido.email || pedido.phone)) return { ok: false, motivo: "pedido-incompleto" };
    const r = await fetch("https://graph.facebook.com/v21.0/" + PIXEL + "/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: [eventoCompra(ref, pedido, tx)], access_token: token }),
      signal: AbortSignal.timeout(4000)
    });
    if (!r.ok) {
      console.error("meta-capi: Meta respondió", r.status, "para", ref, (await r.text()).slice(0, 300));
      return { ok: false, motivo: "http-" + r.status };
    }
    return { ok: true };
  } catch (e) {
    console.error("meta-capi:", ref, e && e.message);
    return { ok: false, motivo: "error" };
  }
}
