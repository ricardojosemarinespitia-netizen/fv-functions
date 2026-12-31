// Avisos de Bold (panel.bold.co > Integraciones > Webhooks). Variable: BOLD_SECRET_KEY.
// Bold espera 2 s y, si no recibe 200, insiste a los 15 min, 1 h, 4 h, 8 h y 24 h:
// lo que tarde o falle se completa en el siguiente intento, sin duplicar.
import { firmaValida, txDeEvento } from "./lib/bold.js";
import { procesarPago } from "./lib/pago-aprobado.js";

export default async (req, context) => {
  if (req.method !== "POST") return new Response("Método no permitido", { status: 405 });
  const secreto = process.env.BOLD_SECRET_KEY;
  if (!secreto) { console.error("bold-webhook: falta BOLD_SECRET_KEY"); return new Response("Sin configurar", { status: 503 }); }
  const crudo = Buffer.from(await req.arrayBuffer());
  if (!firmaValida(crudo, req.headers.get("x-bold-signature"), secreto)) return new Response("Firma inválida", { status: 401 });
  let tx = null;
  try { tx = txDeEvento(JSON.parse(crudo.toString("utf8"))); } catch { return new Response("JSON inválido", { status: 400 }); }
  // El datáfono y los links de pago avisan por aquí mismo: solo interesan los pedidos de la web.
  if (!tx || !/^FV-/.test(tx.reference)) return new Response("No es un pedido de la web", { status: 200 });
  const trabajo = procesarPago(tx, "bold");
  if (context && context.waitUntil) context.waitUntil(trabajo.catch(() => {}));
  return trabajo;
};
