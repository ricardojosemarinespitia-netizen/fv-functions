// ============================================================
//  lib/app/push.js  ·  Avisos al celular de Felipe
// ------------------------------------------------------------
//  Las claves VAPID se generan solas la primera vez y viven, junto con los
//  celulares inscritos, en Netlify Blobs (almacén "app-push").
//  El aviso lleva solo el primer nombre y el valor. avisarPush() nunca lanza ni
//  espera más de 5 segundos: un pedido jamás se cae por un aviso.
// ============================================================
import crypto from "node:crypto";
import { autorizados } from "./acceso.js";

const MAX_CELULARES = 20;
const ESPERA = 5000;
// Solo los servicios de los navegadores: así nadie usa la función para llamar a otra dirección.
const SERVICIOS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];
const clave = (endpoint) => "sub-" + crypto.createHash("sha256").update(endpoint).digest("hex");

export function endpointValido(e) {
  if (typeof e !== "string" || e.length > 1000) return false;
  try { const u = new URL(e); return u.protocol === "https:" && !u.port && !u.username && SERVICIOS.some((r) => r.test(u.hostname)); } catch { return false; }
}

export async function clavesVapid(store) {
  const leer = () => store.get("vapid", { type: "json", consistency: "strong" });
  const hay = await leer();
  if (hay && hay.publica && hay.privada) return hay;
  const e = crypto.createECDH("prime256v1");
  e.generateKeys();
  const priv = e.getPrivateKey();
  const k = { publica: e.getPublicKey().toString("base64url"), privada: Buffer.concat([Buffer.alloc(32 - priv.length), priv]).toString("base64url"), creada: new Date().toISOString() };
  await store.setJSON("vapid", k);
  return (await leer()) || k; // la que quedó guardada es la que manda
}

async function listar(store) {
  const { blobs } = await store.list({ prefix: "sub-" });
  return blobs.map((b) => b.key);
}

/** @returns {"ok"|"invalida"|"muchos"} */
export async function altaPush(store, sub, correo) {
  const k = sub && sub.keys;
  const b64 = (v, bytes) => typeof v === "string" && /^[A-Za-z0-9_-]+={0,2}$/.test(v) && Buffer.from(v, "base64url").length === bytes;
  if (!sub || !endpointValido(sub.endpoint) || !k || !b64(k.p256dh, 65) || !b64(k.auth, 16)) return "invalida";
  const id = clave(sub.endpoint);
  const ya = await listar(store);
  if (!ya.includes(id) && ya.length >= MAX_CELULARES) return "muchos";
  await store.setJSON(id, { endpoint: sub.endpoint, keys: { p256dh: k.p256dh, auth: k.auth }, correo, desde: new Date().toISOString() });
  return "ok";
}

export async function bajaPush(store, endpoint) {
  if (typeof endpoint === "string" && endpoint.length <= 1000) await store.delete(clave(endpoint));
}

export const TEXTOS = {
  nuevo: { titulo: "Pedido nuevo", tag: "nuevo-" },
  "por-aprobar": { titulo: "Pago por aprobar", tag: "aprobar-" }
};
export function armarAviso(tipo, { nombre, total, ref }) {
  const t = TEXTOS[tipo];
  // Solo letras del primer nombre: ni apellidos, ni correos escritos en ese campo.
  const primero = ((String(nombre || "").trim().split(/\s+/)[0] || "").match(/^[\p{L}'-]{1,20}$/u) || [""])[0];
  const valor = "$" + String(Math.max(0, Math.round(Number(total) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return { titulo: t.titulo, cuerpo: [primero, valor].filter(Boolean).join(" · "), url: "/taller/", tag: t.tag + crypto.createHash("sha256").update(String(ref || "")).digest("hex").slice(0, 12) };
}

async function repartir(tipo, datos, deps) {
  const env = deps.env || process.env;
  const store = deps.store || (await import("@netlify/blobs")).getStore("app-push");
  if (typeof store.list !== "function") return 0;
  const ids = await listar(store);
  if (!ids.length) return 0;
  const vapid = await clavesVapid(store);
  const permitidos = autorizados(env);
  const enviar = deps.enviar || (async (sub, texto) => {
    const m = await import("web-push");
    return (m.default || m).sendNotification(sub, texto, { TTL: 24 * 3600, urgency: "high", timeout: 4000, vapidDetails: { subject: "https://felipevergel.com", publicKey: vapid.publica, privateKey: vapid.privada } });
  });
  const texto = JSON.stringify(armarAviso(tipo, datos));
  const r = await Promise.all(ids.map(async (id) => {
    try {
      const s = await store.get(id, { type: "json" });
      if (!s || !endpointValido(s.endpoint) || !permitidos.has(s.correo)) return 0;
      await enviar({ endpoint: s.endpoint, keys: s.keys }, texto);
      return 1;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) await store.delete(id).catch(() => {}); // ese celular ya no recibe
      else console.error("push: un celular no recibió el aviso:", (e && (e.statusCode || e.code)) || "error");
      return 0;
    }
  }));
  return r.reduce((a, b) => a + b, 0);
}

/** Avisa a los celulares inscritos. Nunca lanza. */
export async function avisarPush(tipo, datos, deps = {}) {
  let reloj;
  try {
    const tope = new Promise((ok) => { reloj = setTimeout(() => ok(0), deps.espera || ESPERA); });
    return await Promise.race([repartir(tipo, datos, deps), tope]);
  } catch (e) {
    console.error("push: aviso no enviado:", (e && e.code) || "error");
    return 0;
  } finally { clearTimeout(reloj); }
}
