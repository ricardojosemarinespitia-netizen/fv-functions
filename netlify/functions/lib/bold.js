// Bold (Botón de pagos): firma de los avisos y consulta del estado de un pago.
import crypto from "node:crypto";

const igual = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/** Bold firma el base64 del cuerpo tal como llega. Sin llave se rechaza: en pruebas Bold firma con clave vacía. */
export function firmaValida(crudo, firma, secreto) {
  if (!secreto || !firma) return false;
  return igual(crypto.createHmac("sha256", secreto).update(Buffer.from(crudo).toString("base64")).digest("hex"), String(firma).toLowerCase());
}

const ESTADO = { SALE_APPROVED: "APPROVED", SALE_REJECTED: "DECLINED", VOID_APPROVED: "VOIDED" };

/** Aviso de Bold -> la forma de transacción que entiende procesarPago. Bold cobra en pesos. */
export function txDeEvento(ev) {
  const d = ev && ev.data;
  if (!d || !d.amount) return null;
  return { id: String(d.payment_id || ev.subject || ""), status: ESTADO[ev.type] || String(ev.type || ""), reference: String((d.metadata && d.metadata.reference) || ""), amount_in_cents: Math.round(Number(d.amount.total) * 100), currency: d.amount.currency };
}

/** Pregunta a Bold cómo va un pago. Lanza si no contesta. */
export async function consultarBold(ref, llave, fetchFn = fetch) {
  const r = await fetchFn("https://payments.api.bold.co/v2/payment-voucher/" + encodeURIComponent(ref), { headers: { Authorization: "x-api-key " + llave }, signal: AbortSignal.timeout(5000) });
  if (r.status === 404) return { status: "NO_TRANSACTION_FOUND" };
  if (!r.ok) throw new Error("bold " + r.status);
  const v = await r.json();
  return { status: String(v.payment_status || "NO_TRANSACTION_FOUND") };
}
