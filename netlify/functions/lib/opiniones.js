// ============================================================
//  lib/opiniones.js  ·  Opiniones de clientes en la página de cada pieza
// ------------------------------------------------------------
//  GET  ?pieza=id        Opiniones publicadas de esa pieza (sin correos).
//  POST JSON             El cliente opina. Solo le llega a Felipe si ese correo
//     tiene una compra pagada de esa pieza. La respuesta es la MISMA haya compra
//     o no, para que nadie averigüe quién le compró a Felipe.
//  GET  ?id=..&t=..      Página para que Felipe decida. NO publica sola: los
//     programas de correo abren los enlaces para revisarlos.
//  POST formulario       Publica o descarta (y se puede cambiar de idea).
//  Guardado en Netlify Blobs, almacén "opiniones": op-<id> y pub-<pieza>.
// ============================================================
import crypto from "node:crypto";
import { enviarCorreos, dentroDelLimite, cabeceras, esc, ORIGENES_OK } from "./correos.js";
import { extension, mismaLlave, pagina } from "./transferencia.js";
import { sbFetch, filtro } from "./supabase-rest.js";
import { PIEZAS } from "./app/catalogo.js";

const MAX_FOTO = 400 * 1024;
const MAX_CUERPO = 700 * 1024;
const PAGADOS = "pagado,en_produccion,despachado,entregado";
const RE_CORREO = /^[^\s@%*,()"\\]+@[^\s@%*,()"\\]+\.[^\s@%*,()"\\]+$/;
const pieza = (id) => (typeof id === "string" && Object.prototype.hasOwnProperty.call(PIEZAS, id) ? PIEZAS[id] : null);
const llano = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
const limpio = (t, max, multi) => (typeof t === "string" ? t : "").replace(multi ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);
const leer = (store, k) => store.get(k, { type: "json", consistency: "strong" });

/** ¿Ese correo compró esa pieza? Los pedidos viejos no traen código: se compara el nombre. */
export async function comproLaPieza(db, correo, id, { fetchFn } = {}) {
  const patron = correo.replace(/_/g, "\\_");
  const r = await sbFetch(db, `/rest/v1/pedidos?cliente_email=ilike.${filtro(patron)}&estado=in.(${PAGADOS})&select=id&limit=50`, { fetchFn });
  if (!r.ok || !Array.isArray(r.datos)) throw new Error("base " + r.status);
  if (!r.datos.length) return false;
  const i = await sbFetch(db, `/rest/v1/pedidos_items?pedido_id=in.(${r.datos.map((x) => x.id).join(",")})&select=producto_id,nombre`, { fetchFn });
  if (!i.ok || !Array.isArray(i.datos)) throw new Error("base " + i.status);
  return i.datos.some((x) => x.producto_id === id || (!x.producto_id && llano(x.nombre) === llano(pieza(id).nombre)));
}

const paraPublico = (o) => ({ id: o.id, nota: o.nota, texto: o.texto, nombre: o.nombre, fecha: o.fecha.slice(0, 10), ...(o.foto ? { foto: o.foto } : {}) });

async function publicar(store, o, si) {
  const k = "pub-" + o.pieza, l = ((await leer(store, k)) || []).filter((x) => x.id !== o.id);
  if (si) l.unshift(paraPublico(o));
  await store.setJSON(k, l.slice(0, 40));
  await store.setJSON("op-" + o.id, { ...o, estado: si ? "publicada" : "descartada" });
}

export async function procesarOpinion(req, deps) {
  const env = deps.env || process.env, { store, db } = deps;
  const h = cabeceras(req.origen);
  const resp = (status, body) => ({ status, headers: h, body: body && JSON.stringify(body) });
  const esForm = /^application\/x-www-form-urlencoded/i.test(req.tipoContenido || "");

  // ── Felipe decide ──
  if (esForm || (req.metodo === "GET" && req.id)) {
    const f = esForm ? new URLSearchParams(req.cuerpo || "") : null;
    const id = f ? f.get("id") : req.id, t = f ? f.get("t") : req.t;
    const o = /^[a-f0-9]{32}$/.test(String(id || "")) ? await leer(store, "op-" + id) : null;
    if (!o || !mismaLlave(t, o.llave)) return pagina(404, "Enlace no válido", "<h1>Este enlace no sirve</h1><p>Ábrelo de nuevo desde el botón de tu correo.</p>");
    const datos = `<dl><div><dt>Pieza</dt><dd>${esc(pieza(o.pieza) ? pieza(o.pieza).nombre : o.pieza)}</dd></div><div><dt>Calificación</dt><dd class="v">${"★".repeat(o.nota)}${"☆".repeat(5 - o.nota)}</dd></div><div><dt>Cliente</dt><dd>${esc(o.nombre)}</dd></div></dl><p style="white-space:pre-line">«${esc(o.texto)}»</p>`;
    const boton = (a, texto) => `<form method="post"><input type="hidden" name="id" value="${id}"><input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="a" value="${a}"><button type="submit">${texto}</button></form>`;
    if (f) {
      const a = f.get("a");
      if (a !== "si" && a !== "no") return pagina(400, "Falta elegir", "<h1>Vuelve a abrir el enlace</h1>");
      await publicar(store, o, a === "si");
      return a === "si"
        ? pagina(200, "Opinión publicada", `<h1>Ya está en la página</h1><p>Aparece en la página de esa pieza.</p>${datos}${boton("no", "Quitarla de la página")}`)
        : pagina(200, "Opinión sin publicar", `<h1>No se publicó</h1><p>Nadie la ve en la página.</p>${datos}${boton("si", "Publicarla")}`);
    }
    if (o.estado === "publicada") return pagina(200, "Opinión publicada", `<h1>Ya está en la página</h1>${datos}${boton("no", "Quitarla de la página")}`);
    return pagina(200, "Revisar opinión", `<h1>¿La publicamos?</h1><p>Es de alguien que ya compró esta pieza.</p>${datos}${boton("si", "Sí, publicarla")}<p></p>${boton("no", "No publicarla")}`);
  }

  // ── La página ──
  if (!ORIGENES_OK.includes(req.origen)) return resp(403, { ok: false, error: "origen-no-permitido" });
  if (req.metodo === "OPTIONS") return { status: 204, headers: h, body: null };
  if (req.metodo === "GET") {
    if (!pieza(req.pieza)) return resp(400, { ok: false, error: "pieza" });
    return resp(200, { ok: true, opiniones: (await leer(store, "pub-" + req.pieza)) || [] });
  }
  if (req.metodo !== "POST") return resp(405, { ok: false, error: "metodo-no-permitido" });
  if (Buffer.byteLength(req.cuerpo || "") > MAX_CUERPO) return resp(413, { ok: false, error: "foto-muy-grande" });
  let j;
  try { j = JSON.parse(req.cuerpo); } catch { j = null; }
  if (!j || typeof j !== "object") return resp(400, { ok: false, error: "json-invalido" });
  const correo = limpio(j.correo, 120).toLowerCase(), texto = limpio(j.texto, 600, true), nombre = limpio(j.nombre, 60);
  if (!pieza(j.pieza) || !Number.isInteger(j.nota) || j.nota < 1 || j.nota > 5 || texto.length < 10 || !nombre || !RE_CORREO.test(correo)) return resp(400, { ok: false, error: "datos-invalidos" });
  let foto = null;
  if (j.foto) {
    const b = typeof j.foto === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(j.foto) ? Buffer.from(j.foto, "base64") : Buffer.alloc(0);
    if (b.length > MAX_FOTO) return resp(413, { ok: false, error: "foto-muy-grande" });
    if (extension(b) !== "jpg") return resp(400, { ok: false, error: "foto-no-valida" });
    foto = j.foto;
  }
  if (!store || !db) return resp(503, { ok: false, error: "sin-almacen" });
  if (!(await dentroDelLimite("opinion", req.ip, correo, { store: deps.rlStore, ahora: deps.ahora }))) return resp(429, { ok: false, error: "demasiados-envios" });

  let compro;
  try { compro = await comproLaPieza(db, correo, j.pieza, { fetchFn: deps.dbFetch }); }
  catch (e) { console.error("opiniones: no se pudo revisar la compra:", e.message); return resp(503, { ok: false, error: "sin-base" }); }
  if (!compro) return resp(200, { ok: true });

  // Una opinión por correo y pieza: si vuelve a escribir, reemplaza la que estaba y se revisa de nuevo.
  const id = crypto.createHash("sha256").update(correo + "|" + j.pieza).digest("hex").slice(0, 32);
  const previa = await leer(store, "op-" + id);
  const o = { id, pieza: j.pieza, nota: j.nota, texto, nombre, foto, estado: "por-revisar", fecha: new Date(deps.ahora || Date.now()).toISOString(), llave: crypto.randomBytes(24).toString("base64url") };
  if (previa && previa.estado === "publicada") await publicar(store, previa, false);
  await store.setJSON("op-" + id, o);
  const base = String(env.URL || "https://exquisite-pasca-848b8b.netlify.app").replace(/\/+$/, "");
  const e = await enviarCorreos("opinion", { ...o, correo, piezaNombre: pieza(j.pieza).nombre }, {
    env, fetchFn: deps.fetchFn, urlAprobar: `${base}/.netlify/functions/opiniones?id=${id}&t=${o.llave}`,
    comprobante: foto ? { filename: "foto-del-cliente.jpg", content: foto } : null
  });
  if (deps.alEnviar) deps.alEnviar(e);
  if (!e.felipe || !e.felipe.ok) return resp(502, { ok: false, error: "no-enviada" });
  return resp(200, { ok: true });
}
