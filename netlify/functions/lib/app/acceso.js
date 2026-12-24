// ============================================================
//  lib/app/acceso.js  ·  Quién entra a la app de ventas
// ------------------------------------------------------------
//  APP_CORREOS (Netlify) = correos autorizados, separados por coma. Admite
//  "Nombre <correo>". Sin esa variable, o sin Supabase, nadie entra.
//
//  - Código de 6 dígitos por correo: 10 min, 5 intentos, un uso. En la base
//    (app_codigos) solo queda su huella. Cada intento se cobra ANTES de comparar,
//    con un cambio condicionado: mil intentos a la vez no dan más de cinco.
//  - Sesión: token firmado (HMAC) por 90 días. La llave se deriva de
//    SUPABASE_SERVICE_KEY con una etiqueta fija; si esa clave se rota, todos
//    vuelven a entrar. Quitar un correo de APP_CORREOS lo saca de inmediato.
// ============================================================
import crypto from "node:crypto";
import { sbFetch, filtro } from "../supabase-rest.js";
import { enviarCorreos } from "../correos.js";

export const RE_CORREO = /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const VIDA_CODIGO = 10 * 60 * 1000;
const VIDA_SESION = 90 * 24 * 60 * 60 * 1000;
export const MAX_INTENTOS = 5;
export const MAX_ENVIOS_HORA = 5;
const HORA = 60 * 60 * 1000;
const T = "/rest/v1/app_codigos";

export const normalizar = (c) => (typeof c === "string" && c.length <= 200 ? c.trim().toLowerCase() : "");

/** Map correo -> nombre. Vacío = la app está cerrada. */
export function autorizados(env) {
  const m = new Map();
  for (const parte of String((env && env.APP_CORREOS) || "").split(/[,;\n]+/)) {
    const con = /^\s*([^<>]*)<([^<>]+)>\s*$/.exec(parte);
    const correo = normalizar(con ? con[2] : parte);
    if (!RE_CORREO.test(correo)) continue;
    const base = con && con[1].trim() ? con[1].trim() : correo.split("@")[0].split(/[.\d_+-]/)[0];
    m.set(correo, base.charAt(0).toUpperCase() + base.slice(1, 40));
  }
  return m;
}

const llave = (env, uso) => Buffer.from(crypto.hkdfSync("sha256", String(env.SUPABASE_SERVICE_KEY), "felipe-vergel", "app-ventas/" + uso + "/v1", 32));
const hmac = (env, uso, texto) => crypto.createHmac("sha256", llave(env, uso)).update(texto).digest();
const iguales = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/** ¿Están las variables para dejar entrar a alguien? */
export const configurada = (env, db) => !!(db && env && env.SUPABASE_SERVICE_KEY && autorizados(env).size);

/** Manda el código si el correo está autorizado. El que llama responde siempre igual. */
export async function pedirCodigo(correo, { env, db, dbFetch, fetchFn, ahora = Date.now(), alEnviar }) {
  if (!autorizados(env).has(correo)) return "no-autorizado";
  const codigo = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  const ch = hmac(env, "correo", correo).toString("hex");
  const nuevo = { codigo_hash: hmac(env, "codigo", correo + "|" + codigo).toString("hex"), vence: new Date(ahora + VIDA_CODIGO).toISOString(), intentos: 0, usado: false };
  const g = await sbFetch(db, `${T}?correo_hash=eq.${ch}&select=*`, { fetchFn: dbFetch });
  if (!g.ok || !Array.isArray(g.datos)) throw new Error("app_codigos " + g.status);
  const fila = g.datos[0];
  let r;
  if (!fila) {
    r = await sbFetch(db, T, { method: "POST", prefer: "return=representation", reintentos: 0, body: { correo_hash: ch, ...nuevo, envios: 1, ventana_desde: new Date(ahora).toISOString() }, fetchFn: dbFetch });
  } else {
    const misma = ahora - Date.parse(fila.ventana_desde) < HORA;
    if (misma && fila.envios >= MAX_ENVIOS_HORA) return "muchos-envios";
    r = await sbFetch(db, `${T}?correo_hash=eq.${ch}&codigo_hash=eq.${filtro(fila.codigo_hash)}&envios=eq.${Number(fila.envios)}`, {
      method: "PATCH", prefer: "return=representation", reintentos: 0, fetchFn: dbFetch,
      body: { ...nuevo, envios: misma ? fila.envios + 1 : 1, ventana_desde: misma ? fila.ventana_desde : new Date(ahora).toISOString() }
    });
  }
  // Otra solicitud idéntica ganó: su código es el que vale.
  if (!r.ok || !(r.datos || []).length) return "otro-en-curso";
  const e = await enviarCorreos("codigo-app", { email: correo, codigo }, { env, fetchFn });
  if (!e.cliente || !e.cliente.ok) return "correo-fallo";
  if (alEnviar) alEnviar(e);
  return "enviado";
}

/** @returns {Promise<boolean>} true solo si el código es el vigente. Lanza si la base no responde. */
export async function revisarCodigo(correo, codigo, { env, db, dbFetch, ahora = Date.now() }) {
  if (!autorizados(env).has(correo) || !/^\d{6}$/.test(codigo)) return false;
  const ch = hmac(env, "correo", correo).toString("hex");
  const uno = `${T}?correo_hash=eq.${ch}`;
  for (let vuelta = 0; vuelta < 4; vuelta++) {
    const g = await sbFetch(db, uno + "&select=*", { fetchFn: dbFetch });
    if (!g.ok || !Array.isArray(g.datos)) throw new Error("app_codigos " + g.status);
    const f = g.datos[0];
    if (!f || f.usado || f.intentos >= MAX_INTENTOS || !(Date.parse(f.vence) > ahora)) return false;
    const este = `${uno}&codigo_hash=eq.${filtro(f.codigo_hash)}&usado=is.false`;
    const c = await sbFetch(db, `${este}&intentos=eq.${Number(f.intentos)}`, { method: "PATCH", prefer: "return=representation", reintentos: 0, body: { intentos: f.intentos + 1 }, fetchFn: dbFetch });
    if (!c.ok) throw new Error("app_codigos " + c.status);
    if (!(c.datos || []).length) continue; // otro intento se cobró primero
    if (!iguales(Buffer.from(f.codigo_hash, "hex"), hmac(env, "codigo", correo + "|" + codigo))) return false;
    const u = await sbFetch(db, este, { method: "PATCH", prefer: "return=representation", reintentos: 0, body: { usado: true }, fetchFn: dbFetch });
    if (!u.ok) throw new Error("app_codigos " + u.status);
    return (u.datos || []).length === 1; // un solo uso, aunque lleguen dos a la vez
  }
  return false;
}

export function crearSesion(correo, env, ahora = Date.now()) {
  const vence = ahora + VIDA_SESION;
  const cuerpo = Buffer.from(JSON.stringify({ c: correo, x: vence })).toString("base64url");
  return { token: `v1.${cuerpo}.${hmac(env, "sesion", "v1." + cuerpo).toString("base64url")}`, vence: new Date(vence).toISOString() };
}

/** Correo de la sesión, o null. */
export function leerSesion(autorizacion, env, ahora = Date.now()) {
  if (!env || !env.SUPABASE_SERVICE_KEY) return null;
  const m = /^Bearer (v1\.([A-Za-z0-9_-]{10,600}))\.([A-Za-z0-9_-]{43})$/.exec(String(autorizacion || ""));
  if (!m || !iguales(Buffer.from(m[3], "base64url"), hmac(env, "sesion", m[1]))) return null;
  let d;
  try { d = JSON.parse(Buffer.from(m[2], "base64url").toString("utf8")); } catch { return null; }
  if (!d || typeof d.x !== "number" || d.x <= ahora || !autorizados(env).has(d.c)) return null;
  return d.c;
}
