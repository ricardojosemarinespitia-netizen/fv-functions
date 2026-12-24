// ============================================================
//  lib/cuenta.js  ·  Cuenta del Círculo de quien entra con Google
// ------------------------------------------------------------
//  El navegador manda la credencial temporal que Google le dio a la persona.
//  Aquí se comprueba CON GOOGLE que es de esta tienda y de qué correo es; solo
//  así se devuelven su código, su fecha de registro y sus pedidos. Quien solo
//  escribe un correo nunca ve datos en pantalla: el código va a esa bandeja.
// ============================================================
import { sbFetch, filtro } from "./supabase-rest.js";
import { normalizarEmail } from "./vip.js";
import { leerItems } from "./supabase-pedidos.js";

export const CLIENTE_GOOGLE = "897813963659-orsrno4atrftfhfn17niedute4k32d57.apps.googleusercontent.com";
const RE_TOKEN = /^[A-Za-z0-9._~+/=-]{20,2048}$/;

/** @returns {Promise<{ok:true,email,nombre}|{ok:false,motivo:"invalida"|"sin-google"}>} */
export async function verificarGoogle(token, { fetchFn = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (typeof token !== "string" || !RE_TOKEN.test(token)) return { ok: false, motivo: "invalida" };
  const pedir = async (url, init) => {
    const r = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    return { st: r.status, j: await r.json().catch(() => null) };
  };
  try {
    const t = await pedir("https://oauth2.googleapis.com/tokeninfo", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ access_token: token }).toString() });
    if (t.st >= 500 || t.st === 429) return { ok: false, motivo: "sin-google" };
    // aud: la credencial tiene que ser de ESTA tienda, no de otra página donde la persona entró con Google.
    if (t.st !== 200 || !t.j || t.j.aud !== CLIENTE_GOOGLE || String(t.j.email_verified) !== "true" || !t.j.email) return { ok: false, motivo: "invalida" };
    let nombre = "";
    try {
      const u = await pedir("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + token } });
      if (u.st === 200 && u.j) nombre = String(u.j.given_name || u.j.name || "");
    } catch { /* el nombre es opcional */ }
    return { ok: true, email: normalizarEmail(t.j.email), nombre };
  } catch { return { ok: false, motivo: "sin-google" }; }
}

/** Desde cuándo está en el Círculo (su registro o su primer código). null = no estaba. */
export async function miembroDesde(db, email, { fetchFn } = {}) {
  const e = filtro(normalizarEmail(email));
  const r = await Promise.all([
    sbFetch(db, `/rest/v1/suscriptores?email=eq.${e}&origen=in.(circulo,vip)&select=nombre,creado_en`, { fetchFn }),
    sbFetch(db, `/rest/v1/codigos_descuento?email=eq.${e}&select=creado_en`, { fetchFn })
  ]);
  if (r.some((x) => !x.ok || !Array.isArray(x.datos))) return undefined; // no se pudo consultar
  const fechas = r.flatMap((x) => x.datos.map((f) => f.creado_en)).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b));
  return fechas.length ? fechas[0] : null;
}

const ESTADO = { por_verificar: "Por confirmar", pagado: "En preparación", en_produccion: "En producción", despachado: "En camino", entregado: "Entregado" };
/** Últimos pedidos de ese correo, sin direcciones ni teléfonos. Si falla devuelve null: es un extra. */
export async function pedidosDe(db, email, { fetchFn } = {}) {
  try {
    const r = await sbFetch(db, `/rest/v1/pedidos?cliente_email=eq.${filtro(normalizarEmail(email))}&estado=in.(${Object.keys(ESTADO).join(",")})&quitado_en=is.null&select=id,referencia,fecha_pedido,total,estado,items_lote&order=fecha_pedido.desc&limit=5`, { fetchFn });
    if (!r.ok || !Array.isArray(r.datos)) return null;
    const items = r.datos.length ? await leerItems(db, r.datos, { fetchFn }) : [];
    return r.datos.map((p) => ({
      ref: p.referencia, fecha: p.fecha_pedido, total: p.total, estado: ESTADO[p.estado],
      items: items.filter((i) => i.pedido_id === p.id).map((i) => ({ name: i.nombre, qty: i.cantidad }))
    }));
  } catch (e) { console.error("cuenta: no se leyeron los pedidos:", e && e.message); return null; }
}
