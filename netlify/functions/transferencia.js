// transferencia  ·  Comprobantes de pago por llave Bre-B y aprobación de Felipe.
// Solo el adaptador a Netlify; la lógica está en lib/transferencia.js.
import { getStore } from "@netlify/blobs";
import { procesarTransferencia } from "./lib/transferencia.js";
import { estadoCodigo } from "./lib/vip.js";
import { configSupabase } from "./lib/supabase-rest.js";
import { abrirLegado } from "./lib/vip-legado.js";
import { avisarPush } from "./lib/app/push.js";

export default async (req) => {
  const u = new URL(req.url);
  const db = configSupabase();
  const r = await procesarTransferencia({
    metodo: req.method,
    origen: req.headers.get("origin") || "",
    ip: req.headers.get("x-nf-client-connection-ip") || "desconocida",
    tipoContenido: req.headers.get("content-type") || "",
    cuerpo: req.method === "POST" ? await req.text() : "",
    ref: u.searchParams.get("ref"), t: u.searchParams.get("t")
  }, {
    store: getStore("transferencias"), rlStore: getStore("correos-limite"), db, avisar: avisarPush,
    estadoDeCodigo: async (c) => (await estadoCodigo(db, c, { timeoutMs: 3000, reintentos: 1, legado: await abrirLegado() })).estado
  });
  return new Response(r.body, { status: r.status, headers: r.headers });
};
