// ============================================================
//  lib/datos-envio.js  ·  El cliente llena sus datos de entrega
// ------------------------------------------------------------
//  Felipe saca el enlace en la app (acción «pedido-enlace») y se lo manda:
//    https://felipevergel.com/envio/#<id del pedido>.<firma>
//  La firma es un HMAC con SUPABASE_SERVICE_KEY: sin ella no se puede adivinar
//  ni cambiar de pedido, y no hace falta guardar nada. Si esa clave se rota,
//  los enlaces viejos dejan de servir y Felipe manda otro.
//  Todo va en el # y en el cuerpo (nunca en la dirección) para no quedar en registros.
//
//  POST {accion:"consultar", id, firma}  -> primer nombre, piezas y si ya hay datos.
//       No devuelve los datos guardados: ese enlace se puede reenviar. Solo los
//       devuelve si viene además la `clave` del botón «Editar mis datos», que va
//       únicamente en el correo de confirmación y muere si cambia el correo.
//  POST {accion:"enviar", id, firma, nombre, documento, celular, correo, direccion, ciudad}
//       Solo mientras el pedido no haya salido. Al guardar se manda la confirmación.
// ============================================================
import crypto from "node:crypto";
import { sbFetch } from "./supabase-rest.js";
import { cabeceras, dentroDelLimite, enviarCorreos, esDryRun, ORIGENES_OK } from "./correos.js";
import { leerItems } from "./supabase-pedidos.js";
import { mismaLlave } from "./transferencia.js";
import * as D from "./app/datos.js";

const MAX_CUERPO = 8 * 1024;
const P = "/rest/v1/pedidos";
export const ABIERTOS = ["por_verificar", "pagado", "en_produccion"];
export const SITIO = "https://felipevergel.com";

/** Firma del enlace. Sin la clave del servidor no hay firma: falla cerrado. */
export function firmaEnvio(id, env) {
  const clave = String((env && env.SUPABASE_SERVICE_KEY) || "");
  return clave ? crypto.createHmac("sha256", clave).update("envio|" + id).digest("base64url") : "";
}
export const enlaceEnvio = (id, env, sitio = SITIO) => `${sitio}/envio/#${id}.${firmaEnvio(id, env)}`;

/** Clave del botón «Editar mis datos»: ata el pedido al correo que la recibió. */
export function claveEditar(id, correo, env) {
  const clave = String((env && env.SUPABASE_SERVICE_KEY) || "");
  return clave && correo ? crypto.createHmac("sha256", clave).update("editar|" + id + "|" + String(correo).toLowerCase()).digest("base64url") : "";
}

const digitos = (t) => String(t || "").replace(/\D/g, "").length;
const primerNombre = (t) => ((String(t || "").trim().split(/\s+/)[0] || "").match(/^[\p{L}'-]{1,20}$/u) || [""])[0];
const completo = (f) => !!(digitos(f.cliente_telefono) >= 7 && f.cliente_email && f.cliente_documento && f.direccion && f.ciudad);

function datosDelCliente(j) {
  const exigir = (ok, mensaje) => { if (!ok) throw new D.Falta(mensaje); };
  const o = { obligatorio: true };
  const nombre = D.texto(j.nombre, 100, "tu nombre", o), documento = D.documento(j.documento, "tu cédula", o), celular = D.texto(j.celular, 30, "tu celular", o);
  exigir(digitos(celular) >= 7 && digitos(celular) <= 15 && /^[\d\s()+.-]+$/.test(celular), "Revisa tu celular: parece incompleto.");
  exigir(D.texto(j.correo, 120, "tu correo", o), "Falta tu correo.");
  const correo = D.correo(j.correo), ciudad = D.texto(j.ciudad, 80, "tu ciudad", o);
  exigir(/^[^,]+, [^,]+$/.test(ciudad), "Elige tu departamento y tu municipio.");
  return { cliente_nombre: nombre, cliente_documento: documento, cliente_telefono: celular, cliente_email: correo, direccion: D.texto(j.direccion, 200, "tu dirección", o), ciudad, meta_ok: j.meta === true };
}

/**
 * @param {{metodo, origen, ip, cuerpo}} req
 * @param {{env, db, dbFetch?, rlStore?, ahora?}} deps
 */
export async function procesarDatosEnvio(req, deps) {
  const env = deps.env || process.env, h = cabeceras(req.origen);
  const resp = (status, body) => ({ status, headers: h, body: JSON.stringify(body) });
  const falla = (status, error, mensaje) => resp(status, { ok: false, error, mensaje });
  if (!ORIGENES_OK.includes(req.origen)) return falla(403, "origen-no-permitido", "Abre el enlace desde felipevergel.com.");
  if (req.metodo === "OPTIONS") return { status: 204, headers: h, body: null };
  if (req.metodo !== "POST") return falla(405, "metodo-no-permitido", "Eso no se hace así.");
  if (Buffer.byteLength(req.cuerpo || "") > MAX_CUERPO) return falla(413, "muy-grande", "Eso es demasiado largo.");
  let j;
  try { j = JSON.parse(req.cuerpo); } catch { j = null; }
  if (!j || typeof j !== "object" || !["consultar", "enviar"].includes(j.accion)) return falla(400, "datos-invalidos", "No se entendió lo que se envió.");
  const sinBase = () => falla(503, "sin-base", "No pudimos conectarnos. Vuelve a intentar en un momento.");
  if (!deps.db || !env.SUPABASE_SERVICE_KEY) return sinBase();

  // Primero la firma: un enlace inventado no llega a la base ni gasta el tope de los demás.
  const id = typeof j.id === "string" && D.RE_UUID.test(j.id) ? j.id.toLowerCase() : "";
  const noSirve = () => falla(404, "enlace-no-valido", "Este enlace no sirve. Pídenos uno nuevo.");
  if (!id || typeof j.firma !== "string" || !mismaLlave(j.firma, firmaEnvio(id, env))) return noSirve();
  if (!(await dentroDelLimite("datosEnvio", req.ip, id, { store: deps.rlStore, ahora: deps.ahora }))) return falla(429, "muchos-intentos", "Muchos intentos seguidos. Espera una hora y vuelve a abrir el enlace.");

  try {
    const r = await sbFetch(deps.db, `${P}?id=eq.${id}&select=id,referencia,estado,cliente_nombre,cliente_telefono,cliente_email,cliente_documento,direccion,ciudad,items_lote`, { fetchFn: deps.dbFetch });
    if (!r.ok || !Array.isArray(r.datos)) throw new Error("base " + r.status);
    const f = r.datos[0], cerrado = () => falla(409, "pedido-cerrado", "Este pedido ya no recibe cambios. Si algo está mal, escríbenos.");
    if (!f) return noSirve();
    if (!ABIERTOS.includes(f.estado)) return cerrado();
    if (j.accion === "consultar") {
      const items = await leerItems(deps.db, [f], { fetchFn: deps.dbFetch });
      return resp(200, { ok: true, nombre: primerNombre(f.cliente_nombre), piezas: items.map((i) => ({ nombre: i.nombre, color: i.color || null, cantidad: i.cantidad })), completo: completo(f),
        ...(typeof j.clave === "string" && f.cliente_email && mismaLlave(j.clave, claveEditar(id, f.cliente_email, env))
          ? { datos: { nombre: f.cliente_nombre, documento: f.cliente_documento, celular: f.cliente_telefono, correo: f.cliente_email, ciudad: f.ciudad, direccion: f.direccion } } : {}) });
    }
    const cambios = datosDelCliente(j);
    // El estado va en la condición: si Felipe lo despacha en ese instante, no se cambia nada.
    const g = await sbFetch(deps.db, `${P}?id=eq.${id}&estado=in.(${ABIERTOS.join(",")})`, { method: "PATCH", prefer: "return=representation", body: cambios, fetchFn: deps.dbFetch });
    if (!g.ok || !Array.isArray(g.datos)) throw new Error("base " + g.status);
    if (!g.datos.length) return cerrado();
    // Confirmación al cliente. Si el correo falla, los datos ya quedaron: no se le pide llenar otra vez.
    let correo = false, dryRun;
    try {
      if (env.RESEND_API_KEY || esDryRun(env)) {
        const items = await leerItems(deps.db, [f], { fetchFn: deps.dbFetch });
        const s = await enviarCorreos("datos-envio", {
          ref: /^FV-/.test(f.referencia || "") ? f.referencia : "", nombre: cambios.cliente_nombre, documento: cambios.cliente_documento, celular: cambios.cliente_telefono, email: cambios.cliente_email, ciudad: cambios.ciudad, direccion: cambios.direccion,
          cart: items.map((i) => ({ id: i.producto_id, sku: i.sku, name: i.nombre, color: i.color, qty: i.cantidad, price: i.precio_unitario })),
          urlEditar: `${enlaceEnvio(id, env)}.${claveEditar(id, cambios.cliente_email, env)}`
        }, { env, fetchFn: deps.fetchFn });
        correo = !!(s.cliente && s.cliente.ok);
        if (esDryRun(env)) dryRun = s.cliente.correo;
      }
    } catch (e) { console.error("datos-envio: no salió la confirmación:", e && e.message); }
    return resp(200, { ok: true, correo, ...(dryRun ? { dryRun } : {}) });
  } catch (e) {
    if (e && e.falta) return falla(400, "datos-invalidos", e.message);
    console.error("datos-envio:", (e && e.message) || "desconocido"); // sin datos del cliente
    return sinBase();
  }
}
