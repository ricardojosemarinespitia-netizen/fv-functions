// ============================================================
//  lib/transferencia.js  ·  Comprobante -> Felipe aprueba -> aviso al cliente
// ------------------------------------------------------------
//  POST JSON {pedido, comprobante:{nombre, base64}}   (desde el checkout)
//     Valida, rehace los montos con el catálogo, guarda y le manda a Felipe
//     el correo «Aprobar venta» con el comprobante adjunto.
//  GET  ?ref=..&t=..      Página para confirmar. NO aprueba: los programas de
//     correo abren los enlaces solos para revisarlos, y aprobarían sin Felipe.
//  POST formulario ref, t  Aprueba y le manda al cliente «Venta aprobada».
//
//  Estado en Netlify Blobs (almacén "transferencias") y en Supabase (pedidos).
//  aprobarPago() es la ÚNICA puerta para dar un pago por recibido: la usan este
//  botón del correo y la app de ventas (lib/app/http.js). Quien cambia la fila de
//  por_verificar a pagado gana; el correo al cliente y el código salen una vez.
//  La llave de cada pedido (t) es aleatoria y solo viaja en el correo a Felipe.
// ============================================================
import crypto from "node:crypto";
import { validarPedido, recalcularPedido, enviarCorreos, dentroDelLimite, cabeceras, esc, fmt, ORIGENES_OK } from "./correos.js";
import { sbFetch, filtro } from "./supabase-rest.js";
import { marcarCodigoUsado } from "./vip.js";
import { registrarEnSupabase, leerItems, pedidoParaCorreo } from "./supabase-pedidos.js";

export const MAX_ARCHIVO = 4 * 1024 * 1024;           // Netlify corta el cuerpo en 6 MB y base64 pesa un tercio más
const MAX_CUERPO = Math.ceil(MAX_ARCHIVO * 1.4) + 32 * 1024;
const RE_REF = /^FV-\d{10,16}-[A-Z0-9]{1,12}$/;

/** El tipo sale de los primeros bytes, no de lo que diga el navegador. */
export function extension(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (b.toString("latin1", 0, 5) === "%PDF-") return "pdf";
  if (b.length > 12 && b.toString("latin1", 4, 8) === "ftyp" && /^(heic|heix|mif1|msf1)$/.test(b.toString("latin1", 8, 12))) return "heic";
  return null;
}

export function mismaLlave(a, b) {
  const x = crypto.createHash("sha256").update(String(a || "")).digest();
  const y = crypto.createHash("sha256").update(String(b || "")).digest();
  return !!a && !!b && crypto.timingSafeEqual(x, y);
}

const H_PAGINA = {
  "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
};

export function pagina(status, titulo, cuerpo) {
  return { status, headers: H_PAGINA, body: `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titulo}</title>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;1,500&family=Jost:wght@400;500&display=swap" rel="stylesheet">
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:#f4ece0;color:#2a2320;font:400 17px/1.6 Jost,Arial,sans-serif}
main{width:100%;max-width:480px;background:#fff;border-top:6px solid #9c4a2f;padding:36px 26px}
h1{margin:0 0 12px;font:500 36px/1.1 'Cormorant Garamond',Georgia,serif;color:#572932}p{margin:0 0 16px}
dl{margin:22px 0;border-top:1px solid #e3d6c5}dl div{display:flex;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid #e3d6c5}dt{color:#6b5d54}dd{margin:0;text-align:right;font-weight:500;overflow-wrap:anywhere}
.v{font-size:24px;color:#9c4a2f}button{width:100%;min-height:58px;border:0;border-radius:2px;background:#9c4a2f;color:#fff;font:500 17px Jost,Arial,sans-serif;cursor:pointer}button:focus-visible{outline:3px solid #572932;outline-offset:3px}small{display:block;margin-top:14px;font-size:15px;color:#6b5d54}</style></head><body><main>${cuerpo}</main></body></html>` };
}

const CANCELADO = "cancelado";
const T_PEDIDOS = "/rest/v1/pedidos";

/**
 * Da por recibido el pago de un pedido. La base decide quién gana: el cambio solo
 * entra si el pedido sigue en `desde`.
 * @param {{ref, desde?, destino?, avisar?, cambios?, exigirBase?}} o
 *   avisar      mandar «Venta aprobada» al cliente (si tiene correo y no le ha llegado)
 *   cambios     otras columnas que viajan en el mismo cambio (transportadora, guia…)
 *   exigirBase  true = sin base no se aprueba (la app). El correo a Felipe puede
 *               aprobar aunque la base falle: el pedido vive también en Blobs.
 * @returns {{estado:"aprobada"|"ya-estaba"|"cancelada"|"error", fila, correo, envio?}}
 *   correo: "enviado" | "ya-enviado" | "sin-correo" | "no" | "fallo"
 */
export async function aprobarPago({ ref, desde = "por_verificar", destino = "pagado", avisar = true, cambios = {}, exigirBase = false }, deps) {
  const { store, db, dbFetch } = deps;
  const ahora = new Date(deps.ahora || Date.now()).toISOString();
  let reg = null;
  try { reg = store ? await store.get(ref, { type: "json", consistency: "strong" }) : null; } catch (e) { if (!exigirBase) throw e; }
  const donde = `${T_PEDIDOS}?referencia=eq.${filtro(ref)}`;

  // 1. La base elige un solo ganador.
  let fila = null, gano = false, baseOk = false;
  if (db) {
    const cambio = crypto.randomUUID();
    const reclamar = () => sbFetch(db, `${donde}&estado=eq.${filtro(desde)}`, {
      method: "PATCH", prefer: "return=representation", fetchFn: dbFetch,
      body: { pagado_en: ahora, ...cambios, estado: destino, estado_pago: "APPROVED", cambio_id: cambio }
    });
    const leer = async () => { const g = await sbFetch(db, `${donde}&select=*`, { fetchFn: dbFetch }); return { ok: g.ok && Array.isArray(g.datos), fila: g.ok && Array.isArray(g.datos) ? g.datos[0] || null : null }; };
    let r = await reclamar();
    if (r.ok && !(r.datos || []).length) {
      let g = await leer();
      if (g.ok && !g.fila && reg) {
        // El checkout no alcanzó a registrarlo: se registra ahora y se reclama.
        await registrarEnSupabase(ref, reg.pedido, null, { db, origen: "whatsapp", estado: "PENDIENTE", fetchFn: dbFetch });
        r = await reclamar();
        if (r.ok && !(r.datos || []).length) g = await leer();
      }
      if (r.ok && !(r.datos || []).length) {
        fila = g.fila;
        baseOk = g.ok && !!fila;
        // La respuesta se perdió pero el cambio sí entró: este es el ganador.
        gano = !!fila && fila.cambio_id === cambio;
      }
    }
    if (r.ok && Array.isArray(r.datos) && r.datos[0]) { fila = r.datos[0]; gano = true; baseOk = true; }
    if (!r.ok) console.error("transferencia: la base no cambió el estado de", ref, r.status, r.error);
  }
  if (exigirBase && !baseOk) return { estado: "error", fila, correo: "no" };
  if (!baseOk && !reg) return { estado: "error", fila, correo: "no" };
  if (baseOk && !gano) {
    if (fila.estado === CANCELADO) return { estado: "cancelada", fila, correo: "no" };
    if (exigirBase) return { estado: "ya-estaba", fila, correo: "no" };
  }

  // 2. Blobs queda igual que la base.
  const guardar = async (x) => { if (reg) { reg = { ...reg, ...x }; try { await store.setJSON(ref, reg); } catch (e) { if (!baseOk) throw e; console.error("transferencia: Blobs no guardó", ref); } } };
  await guardar({ estado: "aprobada", aprobadaEn: (reg && reg.aprobadaEn) || ahora });

  // 3. El código de primera compra se gasta aquí: por transferencia no pasa por Wompi. Repetirlo no hace daño.
  const codigo = (reg && reg.pedido.discountCode) || (fila && fila.codigo_descuento) || "";
  if (db && codigo) {
    const m = await marcarCodigoUsado(db, codigo, ref, { fetchFn: dbFetch });
    if (!m.ok || (m.usadoRef && m.usadoRef !== ref)) console.error("transferencia: revisar a mano el código", codigo, ref, m.motivo || "lo usó otro pedido");
  }

  // 4. Un solo correo al cliente.
  const fin = (correo, envio) => ({ estado: gano || !baseOk ? "aprobada" : "ya-estaba", fila, correo, envio });
  if (!avisar) { await guardar({ sinAviso: true }); return fin("no"); }
  if (reg && reg.avisado) return fin("ya-enviado");
  const pedido = reg ? { ...reg.pedido } : pedidoParaCorreo(fila, await leerItems(db, [fila], { fetchFn: dbFetch }));
  if (fila && fila.cliente_email) pedido.email = fila.cliente_email; // Felipe pudo corregirlo en la app
  if (!pedido.email) return fin("sin-correo");
  if (!pedido.cart.length) return fin("fallo");
  const avisoDe = (valor, filtroAviso) => sbFetch(db, donde + filtroAviso, { method: "PATCH", prefer: "return=representation", reintentos: 0, body: { aviso_pagado_en: valor }, fetchFn: dbFetch });
  if (baseOk) {
    // Se reserva el envío antes de mandarlo: si dos llegan a la vez, solo uno lo consigue.
    const c = await avisoDe(ahora, "&aviso_pagado_en=is.null");
    if (c.ok && !(c.datos || []).length) return fin("ya-enviado");
  }
  // La misma clave en las dos puertas: Resend tampoco lo repetiría.
  const envio = await enviarCorreos("aprobada", pedido, { env: deps.env, fetchFn: deps.fetchFn, now: deps.now, clave: `aprobada-${ref}` });
  if (!envio.cliente || !envio.cliente.ok) {
    if (baseOk) await avisoDe(null, "");
    return fin("fallo", envio);
  }
  await guardar({ avisado: true, sinAviso: false });
  if (deps.alEnviar) deps.alEnviar(envio);
  return fin("enviado", envio);
}

const formulario = (ref, t, texto) => `<form method="post"><input type="hidden" name="ref" value="${esc(ref)}"><input type="hidden" name="t" value="${esc(t)}"><button type="submit">${texto}</button></form>`;

/**
 * @param {{metodo, origen, ip, tipoContenido, cuerpo, ref, t}} req
 * @param {{store, env?, db?, fetchFn?, rlStore?, ahora?, now?, estadoDeCodigo?}} deps
 */
export async function procesarTransferencia(req, deps) {
  const env = deps.env || process.env;
  const store = deps.store;
  const esForm = /^application\/x-www-form-urlencoded/i.test(req.tipoContenido || "");

  // ── Felipe: mirar o aprobar ──
  if (req.metodo === "GET" || (req.metodo === "POST" && esForm)) {
    let { ref, t } = req;
    if (esForm) { const f = new URLSearchParams(req.cuerpo || ""); ref = f.get("ref"); t = f.get("t"); }
    const reg = RE_REF.test(String(ref || "")) && store ? await store.get(ref, { type: "json", consistency: "strong" }) : null;
    if (!reg || !mismaLlave(t, reg.llave)) return pagina(404, "Enlace no válido", "<h1>Este enlace no sirve</h1><p>Ábrelo de nuevo desde el botón «Aprobar venta» de tu correo.</p>");
    const p = reg.pedido;
    const datos = `<dl><div><dt>Valor</dt><dd class="v">${fmt(p.total)}</dd></div><div><dt>Cliente</dt><dd>${esc(p.fullName)}</dd></div><div><dt>Pedido</dt><dd>${esc(ref)}</dd></div></dl>`;
    const yaEsta = (avisado) => pagina(200, "Venta aprobada", `<h1>Esta venta ya está aprobada</h1><p>${avisado ? `A ${esc(p.fullName)} ya le llegó la confirmación.` : "No tienes que hacer nada más."}</p>${datos}`);
    if (reg.estado === "aprobada" && (reg.avisado || reg.sinAviso)) return yaEsta(reg.avisado);
    if (req.metodo === "GET") return pagina(200, "Aprobar venta", `<h1>¿Ya te llegó el dinero?</h1><p>Míralo en la app de tu banco antes de aprobar.</p>${datos}${formulario(ref, t, "Sí, aprobar la venta")}<small>Si todavía no ha llegado, cierra esta página. El botón del correo sigue sirviendo.</small>`);

    const a = await aprobarPago({ ref }, { ...deps, env });
    if (a.estado === "cancelada") return pagina(409, "Pedido cancelado", `<h1>Este pedido está cancelado</h1><p>Si el dinero sí llegó, devuélvelo a «Por verificar» en la app y apruébalo allí.</p>${datos}`);
    if (a.correo === "ya-enviado") return yaEsta(true);
    if (a.correo !== "enviado") return pagina(502, "Falta avisar al cliente", `<h1>Aprobada, pero falta avisar</h1><p>La venta quedó aprobada, pero el correo al cliente no salió.</p>${datos}${formulario(ref, t, "Enviar el correo otra vez")}`);
    return pagina(200, "Venta aprobada", `<h1>Venta aprobada</h1><p>Le enviamos la confirmación a ${esc(p.fullName)}. Ya puedes preparar su pieza.</p>${datos}`);
  }

  // ── Cliente: manda el comprobante ──
  const h = cabeceras(req.origen);
  const resp = (status, body) => ({ status, headers: h, body: JSON.stringify(body) });
  if (!ORIGENES_OK.includes(req.origen)) return resp(403, { ok: false, error: "origen-no-permitido" });
  if (req.metodo === "OPTIONS") return { status: 204, headers: h, body: null };
  if (req.metodo !== "POST") return resp(405, { ok: false, error: "metodo-no-permitido" });
  if (!store) return resp(503, { ok: false, error: "sin-almacen" });
  if (Buffer.byteLength(req.cuerpo || "") > MAX_CUERPO) return resp(413, { ok: false, error: "archivo-muy-grande" });
  let j;
  try { j = JSON.parse(req.cuerpo); } catch { return resp(400, { ok: false, error: "json-invalido" }); }
  const v = validarPedido(j && j.pedido);
  if (!v.ok) return resp(400, { ok: false, error: "datos-invalidos", detalle: v.errores });
  if (v.datos.formaPago !== "transferencia") return resp(400, { ok: false, error: "no-es-transferencia" });
  const b64 = j.comprobante && typeof j.comprobante.base64 === "string" ? j.comprobante.base64 : "";
  const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(b64) ? Buffer.from(b64, "base64") : Buffer.alloc(0);
  if (bytes.length > MAX_ARCHIVO) return resp(413, { ok: false, error: "archivo-muy-grande" });
  const ext = extension(bytes);
  // El comprobante es opcional; si mandan algo, tiene que ser una imagen o un PDF.
  if (b64 && !ext) return resp(400, { ok: false, error: "archivo-no-valido" });
  if (!(await dentroDelLimite("transferencia", req.ip, v.datos.email, { store: deps.rlStore, ahora: deps.ahora }))) return resp(429, { ok: false, error: "demasiados-envios" });

  const ref = v.datos.ref;
  const previo = await store.get(ref, { type: "json", consistency: "strong" });
  if (previo && previo.pedido.email.toLowerCase() !== v.datos.email.toLowerCase()) return resp(403, { ok: false, error: "pedido-no-coincide" });
  if (previo && previo.estado === "aprobada") return resp(200, { ok: true, estado: "aprobada" });

  let pedido = previo && previo.pedido;
  if (!pedido) {
    let valido = false;
    const cod = v.datos.discountCode;
    if (cod && deps.estadoDeCodigo) { try { valido = (await deps.estadoDeCodigo(cod)) === "valido"; } catch { valido = false; } }
    const rc = recalcularPedido(v.datos, env, { vipValido: valido, circuloValido: valido, clubValido: valido });
    if (!rc.ok) return resp(400, { ok: false, error: rc.error });
    pedido = rc.datos;
  }
  const llave = (previo && previo.llave) || crypto.randomBytes(32).toString("base64url");
  await store.setJSON(ref, { pedido, llave, estado: "por-revisar", recibidoEn: new Date(deps.ahora || Date.now()).toISOString() });

  // La app de ventas lo muestra «por verificar» con comprobante. Si la base falla, el correo a Felipe sale igual.
  if (deps.db) {
    try {
      const rg = await registrarEnSupabase(ref, pedido, null, { db: deps.db, origen: "whatsapp", estado: "PENDIENTE", fetchFn: deps.dbFetch });
      const c = rg.ok && !ext ? { ok: true } : rg.ok && await sbFetch(deps.db, `${T_PEDIDOS}?referencia=eq.${filtro(ref)}`, { method: "PATCH", prefer: "return=minimal", body: { comprobante_en: new Date(deps.ahora || Date.now()).toISOString() }, fetchFn: deps.dbFetch });
      if (!c || !c.ok) console.error("transferencia: la app no verá el comprobante de", ref, (c && c.status) || rg.motivo);
    } catch (e) { console.error("transferencia: registro no bloqueante", ref, e && e.message); }
  }

  const base = env.URL || "https://exquisite-pasca-848b8b.netlify.app";
  const e = await enviarCorreos("transferencia", pedido, {
    env, fetchFn: deps.fetchFn, now: deps.now,
    urlAprobar: `${base}/.netlify/functions/transferencia?ref=${encodeURIComponent(ref)}&t=${llave}`,
    comprobante: ext ? { filename: `comprobante-${ref}.${ext}`, content: b64 } : null,
    // Otro archivo = otro correo; el mismo archivo repetido no molesta a Felipe dos veces.
    clave: `transf-${ref}-${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`
  });
  if (!e.felipe || !e.felipe.ok) return resp(502, { ok: false, error: "aviso-no-enviado" });
  if (deps.alEnviar) deps.alEnviar(e);
  if (deps.avisar) await deps.avisar("por-aprobar", { nombre: pedido.fullName, total: pedido.total, ref });
  return resp(200, { ok: true, estado: "por-revisar" });
}
