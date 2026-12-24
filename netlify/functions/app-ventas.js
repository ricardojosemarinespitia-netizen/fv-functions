// ============================================================
//  app-ventas  ·  Servidor de la app de ventas de Felipe (felipevergel.com/taller)
// ------------------------------------------------------------
//  Solo el adaptador a Netlify; la lógica está en lib/app/.
//  Variables: APP_CORREOS (nueva) y las que ya existen: SUPABASE_URL,
//  SUPABASE_SERVICE_KEY, RESEND_API_KEY, RESEND_FROM, EMAIL_FELIPE.
//  Sin APP_CORREOS o sin Supabase responde 500 y no entra nadie.
// ============================================================
import { getStore } from "@netlify/blobs";
import { procesarApp } from "./lib/app/http.js";
import { configSupabase } from "./lib/supabase-rest.js";

export default async (req) => {
  const r = await procesarApp({
    metodo: req.method,
    origen: req.headers.get("origin") || "",
    ip: req.headers.get("x-nf-client-connection-ip") || "desconocida",
    params: new URL(req.url).searchParams,
    autorizacion: req.headers.get("authorization") || "",
    cuerpo: req.method === "POST" ? await req.text() : ""
  }, { env: process.env, db: configSupabase(), rlStore: getStore("correos-limite"), pushStore: getStore("app-push"), transfStore: getStore("transferencias") });
  return new Response(r.body, { status: r.status, headers: r.headers });
};
