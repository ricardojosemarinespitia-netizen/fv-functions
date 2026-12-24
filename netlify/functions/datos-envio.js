// datos-envio  ·  El cliente llena sus datos de entrega con el enlace que le manda Felipe.
// Solo el adaptador a Netlify; la lógica está en lib/datos-envio.js. No necesita variables nuevas.
import { getStore } from "@netlify/blobs";
import { procesarDatosEnvio } from "./lib/datos-envio.js";
import { configSupabase } from "./lib/supabase-rest.js";

export default async (req) => {
  const r = await procesarDatosEnvio({
    metodo: req.method,
    origen: req.headers.get("origin") || "",
    ip: req.headers.get("x-nf-client-connection-ip") || "desconocida",
    cuerpo: req.method === "POST" ? await req.text() : ""
  }, { env: process.env, db: configSupabase(), rlStore: getStore("correos-limite") });
  return new Response(r.body, { status: r.status, headers: r.headers });
};
