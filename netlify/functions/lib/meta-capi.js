// Ventas pagadas hacia Meta (API de Conversiones). La llama meta-ventas.js cada 6 horas.
// Una sola puerta para Wompi, transferencia y ventas de la app:
//  - solo si el cliente autorizó (payload_raw.meta en la web, meta_ok en el link de datos);
//  - espera ESPERA_H por si Felipe corrige o cancela, y Meta no recibe nada de más de 7 días;
//  - aparta el pedido (meta_enviado_en) ANTES de enviar: dos corridas no lo mandan dos veces.
// event_id = referencia, igual que el eventID del píxel en compra.js.
// Correo y celular salen solo cifrados (SHA-256). Sin META_CAPI_TOKEN no hace nada.
import crypto from "node:crypto";
import { sbFetch } from "./supabase-rest.js";
import { leerItems } from "./supabase-pedidos.js";
import { VENDIDOS } from "./app/datos.js";

const PIXEL = "887358797507942", P = "/rest/v1/pedidos", H = 3600000;
const ESPERA_H = 6, MAX_DIAS = 6, PRUEBA = "portavasos-prueba";
const hash = (v) => crypto.createHash("sha256").update(v).digest("hex");
const texto = (v, re, max) => (typeof v === "string" && v.length <= max && re.test(v) ? v : "");

export function eventoVenta(f, items, ahora = Date.now()) {
  const m = (f.payload_raw && f.payload_raw.meta) || {}, web = f.origen !== "app";
  const u = {}, correo = String(f.cliente_email || "").trim().toLowerCase();
  let cel = String(f.cliente_telefono || "").replace(/\D/g, "");
  if (cel.length === 10 && cel.startsWith("3")) cel = "57" + cel;
  if (correo) u.em = [hash(correo)];
  if (cel) u.ph = [hash(cel)];
  if (web) {
    const ua = texto(m.ua, /^[\x20-\x7e]+$/, 500), fbp = texto(m.fbp, /^fb\.\d\.\d+\.\d+$/, 100), fbc = texto(m.fbc, /^fb\.\d\.\d+\.[\w-]+$/, 600);
    if (ua) u.client_user_agent = ua;
    if (fbp) u.fbp = fbp;
    if (fbc) u.fbc = fbc;
  }
  return {
    event_name: "Purchase",
    event_time: Math.floor(Math.min(Date.parse(f.fecha_pedido) || ahora, ahora) / 1000),
    event_id: f.referencia,
    action_source: web ? "website" : ["whatsapp", "instagram"].includes(f.canal) ? "chat" : ["feria", "directo"].includes(f.canal) ? "physical_store" : "other",
    ...(web ? { event_source_url: "https://felipevergel.com/checkout.html" } : {}),
    user_data: u,
    custom_data: {
      currency: "COP", value: Number(f.total) || 0, content_type: "product",
      content_ids: items.map((i) => String(i.sku || i.producto_id || "")).filter(Boolean),
      num_items: items.reduce((s, i) => s + (Number(i.cantidad) || 0), 0), order_id: f.referencia
    }
  };
}

/** deps: {db, env?, dbFetch?, fetchFn?, ahora?}. Nunca lanza. */
export async function enviarVentasMeta({ db, env = process.env, dbFetch, fetchFn = fetch, ahora = Date.now() }) {
  const r = { enviadas: 0, fallidas: 0 };
  const token = env.META_CAPI_TOKEN;
  if (!token || !db) return { ...r, motivo: "sin-configurar" };
  try {
    const iso = (ms) => new Date(ms).toISOString(), libre = "meta_enviado_en=is.null&quitado_en=is.null&estado=in.(" + VENDIDOS.join(",") + ")";
    const g = await sbFetch(db, `${P}?select=id,referencia,origen,canal,fecha_pedido,cliente_email,cliente_telefono,total,payload_raw,meta_ok,items_lote&${libre}&origen=in.(webhook,whatsapp,app)&fecha_pedido=gte.${iso(ahora - MAX_DIAS * 24 * H)}&creado_en=lt.${iso(ahora - ESPERA_H * H)}&order=fecha_pedido&limit=100`, { fetchFn: dbFetch });
    if (!g.ok || !Array.isArray(g.datos)) throw new Error("base " + g.status);
    const filas = g.datos.filter((f) => (f.meta_ok === true || (f.payload_raw && f.payload_raw.meta)) && (f.cliente_email || f.cliente_telefono) && Number(f.total) > 0);
    if (!filas.length) return r;
    const items = await leerItems(db, filas, { fetchFn: dbFetch });
    for (const f of filas) {
      const suyos = items.filter((i) => i.pedido_id === f.id);
      if (!suyos.length || suyos.some((i) => i.producto_id === PRUEBA)) continue;
      const marcar = (cond, valor) => sbFetch(db, `${P}?id=eq.${f.id}&${cond}`, { method: "PATCH", prefer: "return=representation", body: { meta_enviado_en: valor }, fetchFn: dbFetch });
      const mia = await marcar(libre, iso(ahora));
      if (!mia.ok) throw new Error("marcar " + mia.status);
      if (!mia.datos || !mia.datos.length) continue; // la cancelaron o la tomó otra corrida
      let bien = false;
      try {
        const x = await fetchFn(`https://graph.facebook.com/v25.0/${PIXEL}/events`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: [eventoVenta(f, suyos, ahora)], access_token: token, ...(env.META_TEST_CODE ? { test_event_code: env.META_TEST_CODE } : {}) }),
          signal: AbortSignal.timeout(6000)
        });
        bien = x.ok;
        if (!bien) console.error("meta-ventas: Meta respondió", x.status, "para", f.referencia);
      } catch (e) { console.error("meta-ventas: sin respuesta para", f.referencia, e && e.name); }
      if (bien) r.enviadas++;
      else { r.fallidas++; await marcar(`estado=in.(${VENDIDOS.join(",")})`, null); break; } // se reintenta en la próxima corrida
    }
  } catch (e) { console.error("meta-ventas:", e && e.message); r.motivo = "error"; }
  return r;
}
