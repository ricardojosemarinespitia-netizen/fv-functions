// opiniones  ·  Opiniones de clientes: recibirlas, que Felipe decida y mostrarlas.
// Solo el adaptador a Netlify; la lógica está en lib/opiniones.js.
import { getStore } from "@netlify/blobs";
import { procesarOpinion } from "./lib/opiniones.js";
import { configSupabase } from "./lib/supabase-rest.js";

export default async (req) => {
  const q = new URL(req.url).searchParams;
  const r = await procesarOpinion({
    metodo: req.method,
    origen: req.headers.get("origin") || "",
    ip: req.headers.get("x-nf-client-connection-ip") || "desconocida",
    tipoContenido: req.headers.get("content-type") || "",
    cuerpo: req.method === "POST" ? await req.text() : "",
    pieza: q.get("pieza"), id: q.get("id"), t: q.get("t")
  }, { store: getStore("opiniones"), rlStore: getStore("correos-limite"), db: configSupabase() });
  return new Response(r.body, { status: r.status, headers: r.headers });
};
