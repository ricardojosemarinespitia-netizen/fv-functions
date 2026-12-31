// El checkout pregunta aquí cómo quedó un pago al volver de Bold (el "approved" que trae la URL se
// puede falsificar). Solo informa: la venta la registra bold-webhook.
import { getStore } from "@netlify/blobs";
import { consultarBold } from "./lib/bold.js";

const ORIGENES = ["https://felipevergel.com", "https://www.felipevergel.com"];
const RE_REF = /^FV-\d{10,16}-[A-Z0-9]{1,12}$/;

export default async (req) => {
  const o = req.headers.get("origin");
  const dar = (s, d) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin", "Access-Control-Allow-Origin": ORIGENES.includes(o) ? o : ORIGENES[0] } });
  if (req.method !== "GET") return dar(405, { ok: false, error: "metodo-no-permitido" });
  const ref = new URL(req.url).searchParams.get("ref") || "";
  if (!RE_REF.test(ref)) return dar(400, { ok: false, error: "referencia-invalida" });
  const llave = process.env.BOLD_IDENTITY_KEY;
  if (!llave) return dar(503, { ok: false, error: "sin-configurar" });
  try {
    const p = await getStore("pedidos").get(ref, { type: "json", consistency: "strong" });
    if (!p || p._pasarela !== "bold") return dar(404, { ok: false, error: "sin-pedido" });
    if (p._processedAt) return dar(200, { ok: true, estado: "APPROVED" });
    return dar(200, { ok: true, estado: (await consultarBold(ref, llave)).status });
  } catch (e) {
    console.error("bold-estado:", e && e.message);
    return dar(502, { ok: false, error: "sin-respuesta" });
  }
};
