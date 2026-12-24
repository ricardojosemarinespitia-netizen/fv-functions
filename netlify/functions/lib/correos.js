// ============================================================
//  lib/correos.js  ·  Plantillas + envío por Resend (servidor)
// ------------------------------------------------------------
//  Reemplaza a EmailJS. Lo usan DOS puertas de entrada:
//    - enviar-correo.js  (el sitio llama desde el navegador con {tipo, datos})
//    - wompi-webhook.js  (respaldo del lado servidor al aprobarse un pago)
//
//  Por qué es una función y no un fetch directo desde el navegador:
//  Resend exige una clave secreta (Authorization: Bearer re_...). En el
//  navegador quedaría pública. Aquí la clave solo existe como variable de
//  entorno de Netlify (RESEND_API_KEY) y NUNCA se escribe en el código.
//
//  Variables de entorno:
//    RESEND_API_KEY  (obligatoria)  clave de Resend
//    RESEND_FROM     (obligatoria)  "Felipe Vergel <pedidos@felipevergel.com>"
//    EMAIL_FELIPE    (obligatoria)  buzón donde Felipe recibe los avisos
//    RESEND_DRY_RUN  (solo pruebas) "1" = arma los correos y los devuelve
//                    en la respuesta SIN llamar a Resend (no hace falta clave).
//  Si RESEND_FROM o EMAIL_FELIPE faltan se usan los valores por defecto de
//  abajo y se deja un aviso en el log (mejor que perder un pedido).
//
//  Tipos de correo (lista cerrada):
//    "pedido"  -> aviso a Felipe + confirmación al cliente
//    "club"    -> bienvenida al Círculo (cliente) + aviso a Felipe (ya no lo usa el sitio)
//    "vip"     -> código personal FV20 (cliente) + aviso a Felipe. SOLO lo
//                 dispara la función vip-codigo (el código lo crea el servidor);
//                 el navegador no puede pedirlo por enviar-correo.
//
//  Anti-relay: el navegador NUNCA elige destinatario ni contenido libre.
//    - El aviso a Felipe va solo a EMAIL_FELIPE.
//    - El correo al cliente va al correo del propio formulario, y:
//        pedido: piezas, precios y totales se rehacen con el catálogo del
//                servidor (o se toman del pedido que guardó wompi-sign);
//        club:   el código se recalcula del correo (mismo hash que el sitio)
//                y tiene que coincidir.
//    - Sin enlaces en nombre, notas, dirección ni color; límites por IP,
//      por destinatario y global.
// ============================================================
import { enlacesRastreo } from "./rastreo.js";
import { fueraDeZona, CATALOGO, recalcularTotal, configBlackFriday, RE_CODIGO_VIP, RE_CODIGO_CIRCULO } from "./catalogo-precios.js";
import { CABECERAS } from "./correos-cabeceras.js";

export const ORIGENES_OK = ["https://felipevergel.com", "https://www.felipevergel.com"];

export const EMAIL_FELIPE_DEFECTO = "felipevergelarteenvidrio@gmail.com";
export const FROM_DEFECTO = "Felipe Vergel <pedidos@felipevergel.com>";
export const RESEND_URL = "https://api.resend.com/emails";
export const TIPOS = ["pedido", "club"];
// Llave Bre-B de Felipe: la misma de FV_TRANSF en products.js.
export const LLAVE_BREB = "@felipe737";

const RE_REF = /^FV-\d{10,16}-[A-Z0-9]{1,12}$/;
const RE_CODIGO = /^FV15-[A-Z0-9]{7}$/;
const RE_CODIGO_PEDIDO = /^FV(10|15|20)-[A-Z0-9]{7}$/;
// Un solo buzón, sin espacios, comas, punto y coma ni saltos de línea.
const RE_EMAIL = /^[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
// Enlaces: nadie necesita una URL en su nombre, nota o dirección; un
// spammer sí. Se rechaza la solicitud completa.
const RE_ENLACE = /(https?:|ftp:|www\.|[a-z0-9-]+\.(com|co|net|org|info|biz|xyz|top|ru|io|ly|me|link|click|site|online|shop)(\/|\b))/i;

export const MAX_BODY = 24 * 1024; // bytes
export const MAX_QTY = 20;         // mismo tope que recalcularTotal()

export const esDryRun = (env) => ["1", "true", "si", "sí", "on", "yes"].includes(String((env && env.RESEND_DRY_RUN) || "").trim().toLowerCase());

// ─────────────────────────── utilidades ───────────────────────────

/** Escapa HTML: TODO dato que venga del usuario pasa por aquí. */
export function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Texto de una sola línea (sin saltos ni caracteres de control), recortado. */
function linea(v, max) {
  return String(v == null ? "" : v)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Texto multilínea (notas): conserva \n, quita el resto de controles. */
function bloque(v, max) {
  return String(v == null ? "" : v)
    // eslint-disable-next-line no-control-regex
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g, "")
    .trim()
    .slice(0, max);
}

const entero = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 1e10 ? n : 0;
};

/** $1.234.567 (es-CO) sin depender de la versión de ICU de Node. */
export const fmt = (n) => "$" + sepNum(n);
export const sepNum = (n) => String(entero(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

export function fechaHoy(now = new Date()) {
  try {
    return now.toLocaleDateString("es-CO", { year: "numeric", month: "long", day: "numeric", timeZone: "America/Bogota" });
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * Código del Círculo de un correo. Copia EXACTA de fnv1a7() en index.html
 * del sitio ("FV15-" + 7 caracteres). Si cambia allí, cambia aquí.
 */
export function codigoClub(email) {
  const str = String(email || "").toLowerCase().trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h = (Math.imul(h ^ str.charCodeAt(i), 0x01000193)) >>> 0;
  }
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let j = 0; j < 7; j++) {
    out += chars[h % chars.length];
    h = (Math.imul(h, 16807) + 1013904223) >>> 0;
  }
  return "FV15-" + out;
}

// ─────────────────────── validación (entrada HTTP) ───────────────────────

const CAMPOS_PEDIDO = [
  "ref", "fullName", "email", "phone", "docId", "address", "city", "department",
  "zipCode", "notes", "deliveryMethod", "paymentMethod", "discountCode",
  "discountAmount", "subtotal", "shipping", "total", "cart",
  // Black Friday (informativos; el servidor los recalcula igual)
  "subtotalLista", "descuentoBF", "bfPct",
  // "transferencia" = paga por llave Bre-B (paymentMethod sigue siendo "whatsapp": no pasa por Wompi)
  "formaPago"
];
const CAMPOS_ITEM = ["id", "qty", "sku", "name", "color", "price", "precioLista"];
const CAMPOS_CLUB = ["nombre", "email", "codigo", "via"];
const METODOS_PAGO = ["pse", "whatsapp"];
const METODOS_ENTREGA = ["bucaramanga", "domicilio"];

const esObjeto = (o) => o && typeof o === "object" && !Array.isArray(o);

function desconocidos(obj, permitidos) {
  return Object.keys(obj).filter((k) => !permitidos.includes(k));
}

function textoOpcional(obj, k, max, err, { multi = false, sinEnlaces = false } = {}) {
  const v = obj[k];
  if (v == null || v === "") return "";
  if (typeof v !== "string") { err.push(`${k}: debe ser texto`); return ""; }
  if (v.length > max * 2) { err.push(`${k}: demasiado largo`); return ""; }
  if (sinEnlaces && RE_ENLACE.test(v)) { err.push(`${k}: no se permiten enlaces`); return ""; }
  return multi ? bloque(v, max) : linea(v, max);
}

function numeroOpcional(obj, k, err) {
  const v = obj[k];
  if (v == null || v === "") return 0;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e10) { err.push(`${k}: número inválido`); return 0; }
  return Math.round(v);
}

function emailValido(v, err, k = "email") {
  if (typeof v !== "string") { err.push(`${k}: obligatorio`); return ""; }
  const e = v.trim();
  if (e.length > 120 || !RE_EMAIL.test(e)) { err.push(`${k}: correo inválido`); return ""; }
  return e;
}

const notaSegura = (t) => String(t || "").split(/(\s+)/).map((p) => RE_ENLACE.test(p) && !/^(https?:\/\/)?(maps\.app\.goo\.gl|goo\.gl\/maps|(www\.)?google\.com(\.co)?\/maps|maps\.google\.com)/i.test(p) && !/^[^\s@/:]+@[^\s@/:]+$/.test(p) ? "[enlace quitado]" : p).join("");

/** Valida y normaliza un pedido que llega del navegador (los montos aún NO son de confianza). */
export function validarPedido(datos) {
  const err = [];
  if (!esObjeto(datos)) return { ok: false, errores: ["datos: debe ser un objeto"] };
  const extra = desconocidos(datos, CAMPOS_PEDIDO);
  if (extra.length) err.push("campos no permitidos: " + extra.slice(0, 5).join(", "));

  const ref = typeof datos.ref === "string" ? datos.ref.trim() : "";
  if (!RE_REF.test(ref)) err.push("ref: formato inválido");

  const fullName = textoOpcional(datos, "fullName", 100, err, { sinEnlaces: true });
  if (!fullName) err.push("fullName: obligatorio");
  const email = emailValido(datos.email, err);

  const codigo = textoOpcional(datos, "discountCode", 20, err);
  if (codigo && !RE_CODIGO_PEDIDO.test(codigo)) err.push("discountCode: formato inválido");

  const paymentMethod = textoOpcional(datos, "paymentMethod", 30, err) || "pse";
  if (!METODOS_PAGO.includes(paymentMethod)) err.push("paymentMethod: valor no permitido");
  const deliveryMethod = textoOpcional(datos, "deliveryMethod", 30, err) || "domicilio";
  if (!METODOS_ENTREGA.includes(deliveryMethod)) err.push("deliveryMethod: valor no permitido");
  if (fueraDeZona(deliveryMethod, datos.city)) err.push("city: fuera de la zona metropolitana");

  const formaPago = textoOpcional(datos, "formaPago", 20, err);
  if (formaPago && (formaPago !== "transferencia" || paymentMethod !== "whatsapp")) err.push("formaPago: valor no permitido");

  const cart = [];
  if (!Array.isArray(datos.cart) || datos.cart.length < 1 || datos.cart.length > 30) {
    err.push("cart: debe tener entre 1 y 30 piezas");
  } else {
    datos.cart.forEach((it, i) => {
      if (!esObjeto(it)) { err.push(`cart[${i}]: inválido`); return; }
      const x = desconocidos(it, CAMPOS_ITEM);
      if (x.length) err.push(`cart[${i}]: campos no permitidos`);
      const qty = it.qty;
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) err.push(`cart[${i}].qty: inválida`);
      const name = textoOpcional(it, "name", 120, err);
      if (!name) err.push(`cart[${i}].name: obligatorio`);
      cart.push({
        id: textoOpcional(it, "id", 80, err),
        qty: Number.isInteger(qty) ? qty : 1,
        sku: textoOpcional(it, "sku", 40, err),
        name,
        color: textoOpcional(it, "color", 60, err, { sinEnlaces: true }),
        price: numeroOpcional(it, "price", err)
      });
    });
  }

  // Se evalúan ANTES de mirar `err`, para que un campo malo también rechace.
  const limpio = {
    ref, fullName, email, cart, paymentMethod, deliveryMethod, formaPago,
    phone: textoOpcional(datos, "phone", 30, err, { sinEnlaces: true }),
    docId: textoOpcional(datos, "docId", 30, err, { sinEnlaces: true }),
    address: textoOpcional(datos, "address", 200, err, { sinEnlaces: true }),
    city: textoOpcional(datos, "city", 80, err, { sinEnlaces: true }),
    department: textoOpcional(datos, "department", 80, err, { sinEnlaces: true }),
    zipCode: textoOpcional(datos, "zipCode", 12, err, { sinEnlaces: true }),
    // Una nota nunca tumba el pedido: el mapa y los correos se dejan, los demás enlaces se quitan.
    notes: notaSegura(textoOpcional(datos, "notes", 600, err, { multi: true })),
    discountCode: codigo,
    discountAmount: numeroOpcional(datos, "discountAmount", err),
    subtotal: numeroOpcional(datos, "subtotal", err),
    shipping: numeroOpcional(datos, "shipping", err),
    total: numeroOpcional(datos, "total", err),
    subtotalLista: numeroOpcional(datos, "subtotalLista", err),
    descuentoBF: numeroOpcional(datos, "descuentoBF", err),
    bfPct: numeroOpcional(datos, "bfPct", err)
  };

  if (err.length) return { ok: false, errores: err.slice(0, 8) };
  return { ok: true, datos: limpiarPedido(limpio) };
}

/** Valida y normaliza una suscripción al Círculo. */
export function validarClub(datos) {
  const err = [];
  if (!esObjeto(datos)) return { ok: false, errores: ["datos: debe ser un objeto"] };
  const extra = desconocidos(datos, CAMPOS_CLUB);
  if (extra.length) err.push("campos no permitidos: " + extra.slice(0, 5).join(", "));
  const email = emailValido(datos.email, err);
  const nombre = textoOpcional(datos, "nombre", 80, err, { sinEnlaces: true }) || "coleccionista";
  const codigo = typeof datos.codigo === "string" ? datos.codigo.trim().toUpperCase() : "";
  if (!RE_CODIGO.test(codigo)) err.push("codigo: formato inválido");
  // El código sale del correo (mismo hash que el sitio): así nadie usa la
  // función para mandar códigos inventados a terceros.
  else if (email && codigo !== codigoClub(email)) err.push("codigo: no corresponde a ese correo");
  const via = datos.via == null || datos.via === "" ? "formulario" : datos.via;
  if (!["formulario", "google"].includes(via)) err.push("via: valor no permitido");
  if (err.length) return { ok: false, errores: err.slice(0, 8) };
  return { ok: true, datos: { nombre, email, codigo, via } };
}

/** Coerción SIN rechazo (para datos de confianza, p. ej. el pedido guardado por save-pending). */
export function limpiarPedido(p) {
  p = p || {};
  const cart = (Array.isArray(p.cart) ? p.cart : []).slice(0, 30).map((i) => ({
    qty: Math.min(50, Math.max(1, entero(i && i.qty) || 1)),
    sku: linea(i && i.sku, 40),
    name: linea(i && i.name, 120),
    color: linea(i && i.color, 60),
    price: entero(i && i.price),
    precioLista: entero(i && (i.precioLista != null ? i.precioLista : i.price)),
    id: linea(i && i.id, 80)
  }));
  return {
    ref: linea(p.ref, 40),
    fullName: linea(p.fullName, 100),
    email: linea(p.email, 120),
    phone: linea(p.phone, 30),
    docId: linea(p.docId, 30),
    address: linea(p.address, 200),
    city: linea(p.city, 80),
    department: linea(p.department, 80),
    zipCode: linea(p.zipCode, 12),
    notes: bloque(p.notes, 600),
    deliveryMethod: linea(p.deliveryMethod, 30),
    paymentMethod: linea(p.paymentMethod, 30),
    formaPago: p.formaPago === "transferencia" ? "transferencia" : "",
    discountCode: linea(p.discountCode, 20),
    discountAmount: entero(p.discountAmount),
    subtotal: entero(p.subtotal),
    shipping: entero(p.shipping),
    total: entero(p.total),
    subtotalLista: entero(p.subtotalLista),
    descuentoBF: entero(p.descuentoBF),
    bfPct: entero(p.bfPct),
    avisoTotalNavegador: p.avisoTotalNavegador != null ? entero(p.avisoTotalNavegador) : null,
    cart
  };
}

/**
 * Rehace piezas y montos con el catálogo del SERVIDOR (lista + Black Friday
 * + envío + código), para que nadie pueda mandar un correo "de Felipe Vergel"
 * con piezas o precios inventados. Las piezas se buscan por id y, si no
 * llega, por SKU. Una pieza desconocida rechaza la solicitud.
 * Si el total que vio el cliente difiere, se avisa a Felipe (avisoTotalNavegador).
 */
export function recalcularPedido(p, env, { vipValido = false, circuloValido = false, clubValido = false } = {}) {
  const porSku = new Map(Object.entries(CATALOGO).map(([id, x]) => [String(x.sku).toUpperCase(), id]));
  const ids = [];
  for (const i of p.cart) {
    const id = i.id && CATALOGO[i.id] ? i.id : porSku.get(String(i.sku || "").toUpperCase());
    if (!id) return { ok: false, error: "pieza-desconocida" };
    ids.push(id);
  }
  const bf = configBlackFriday(env);
  const esVip = RE_CODIGO_VIP.test(p.discountCode || "");
  const esCirculo = RE_CODIGO_CIRCULO.test(p.discountCode || "");
  // FV20, FV15 y FV10: solo si Supabase los dio por válidos. El formato no basta.
  const r = recalcularTotal(ids.map((id, k) => ({ id, qty: p.cart[k].qty })), p.deliveryMethod, !esVip && !esCirculo && clubValido, bf, { vip: esVip && vipValido, circulo: esCirculo && circuloValido, transferencia: p.formaPago === "transferencia" });
  const cart = r.lineas.map((l, k) => ({
    id: l.id, qty: l.qty, sku: l.sku, name: l.nombre, color: p.cart[k].color, price: l.precio, precioLista: l.precioLista
  }));
  const datos = limpiarPedido({
    ...p,
    cart,
    subtotal: r.subtotal,
    discountAmount: r.descuento,
    discountCode: r.descuento > 0 && r.tipoDescuento !== "transferencia" ? p.discountCode : "",
    shipping: r.envio,
    total: r.total,
    subtotalLista: r.subtotalLista,
    descuentoBF: r.descuentoBF,
    bfPct: r.blackFriday.pct,
    avisoTotalNavegador: p.total && p.total !== r.total ? p.total : null
  });
  return { ok: true, datos };
}

// ─────────────────────────── plantillas ───────────────────────────
//  Marca: crema + terracota/ladrillo sobre el vino de la plantilla que ya
//  usaba EmailJS (email-templates/template-universal.html). Logo real por
//  URL pública del sitio. Tipografías: Cormorant Garamond (títulos) y Jost
//  (texto), con respaldo Georgia / Arial porque muchos clientes de correo no
//  cargan fuentes web.

const SANS = "'Jost',-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
const SERIF = "'Cormorant Garamond',Georgia,serif";
const C = { fondo: "#3a1c22", vino: "#572932", terracota: "#C66E4E", crema: "#FAF4ED", rosa: "#F3CFB3", texto: "#E7CDBC", suave: "#B89A8E" };
const SITIO = "https://felipevergel.com";

function envoltura({ asunto, nombre, saludo = true, cuerpo, cta = true }) {
  return `<!DOCTYPE html>
<html lang="es"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${esc(asunto)}</title>
<style>
@import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;1,500&family=Jost:wght@300;400;600;700&display=swap');
body,table,td{margin:0;padding:0}
img{border:0;display:block;outline:none;text-decoration:none}
a{text-decoration:none}
@media only screen and (max-width:620px){.wrap{width:100%!important}.px{padding-left:24px!important;padding-right:24px!important}.h1{font-size:28px!important}}
</style></head>
<body style="margin:0;padding:0;background:${C.fondo};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.fondo};font-size:1px;">${esc(asunto)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.fondo};">
<tr><td align="center" style="padding:34px 16px 44px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;background:${C.vino};border-radius:22px;overflow:hidden;">
<tr><td style="height:5px;background:${C.terracota};line-height:5px;font-size:5px;">&nbsp;</td></tr>
<tr><td align="center" class="px" style="padding:40px 48px 0;">
<img src="${SITIO}/img/logo/logo_blanco.png" width="110" alt="Felipe Vergel · Arte en Vidrio" style="width:110px;height:auto;margin:0 auto 18px;">
<div style="font-family:${SANS};font-size:11px;letter-spacing:4px;text-transform:uppercase;color:${C.rosa};font-weight:600;">&#10022;&nbsp;&nbsp;Arte en Vidrio&nbsp;&nbsp;&#10022;</div>
</td></tr>
<tr><td align="center" class="px" style="padding:20px 48px 0;">
<h1 class="h1" style="margin:0;font-family:${SERIF};font-style:italic;font-weight:500;font-size:34px;line-height:1.15;color:${C.crema};">${esc(asunto)}</h1>
</td></tr>
${saludo ? `<tr><td class="px" style="padding:20px 56px 0;"><p style="margin:0;font-family:${SANS};font-size:15px;line-height:1.8;color:${C.rosa};font-weight:300;">Hola <strong style="color:${C.crema};font-weight:600;">${esc(nombre)}</strong>,</p></td></tr>` : ""}
<tr><td class="px" style="padding:16px 56px 0;">${cuerpo}</td></tr>
${cta ? `<tr><td align="center" style="padding:30px 48px 6px;"><table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr><td align="center" bgcolor="${C.terracota}" style="border-radius:999px;"><a href="${SITIO}/#catalogo" style="display:inline-block;padding:15px 38px;font-family:${SANS};font-size:12px;letter-spacing:2px;text-transform:uppercase;font-weight:700;color:${C.crema};border-radius:999px;">Ver cat&aacute;logo de piezas</a></td></tr></table></td></tr>` : ""}
<tr><td align="center" class="px" style="padding:32px 56px 44px;">
<p style="margin:0;font-family:${SERIF};font-style:italic;font-size:17px;line-height:1.6;color:${C.rosa};">&quot;El cristal es mi lenguaje: mi musa, mi motor y mi medio para crear arte que emociona.&quot;</p>
<p style="margin:10px 0 0;font-family:${SANS};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${C.terracota};font-weight:600;">Felipe Vergel</p>
</td></tr>
</table>
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" style="width:600px;max-width:600px;"><tr><td align="center" style="padding:24px 40px 10px;">
<p style="margin:0;font-family:${SANS};font-size:12px;line-height:1.7;color:${C.suave};font-weight:300;">Felipe Vergel &middot; Arte en Vidrio &middot; Floridablanca, Santander<br>
<a href="https://wa.me/573116214726" style="color:${C.rosa};">WhatsApp 311 621 4726</a>&nbsp;&middot;&nbsp;<a href="mailto:${EMAIL_FELIPE_DEFECTO}" style="color:${C.rosa};">${EMAIL_FELIPE_DEFECTO}</a></p>
</td></tr></table>
</td></tr></table>
</body></html>`;
}

const filaDato = (etq, val) =>
  `<tr><td style="padding:7px 0;font-family:${SANS};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:${C.terracota};font-weight:700;width:34%;vertical-align:top;">${esc(etq)}</td><td style="padding:7px 0;font-family:${SANS};font-size:14px;line-height:1.6;color:${C.crema};vertical-align:top;">${val}</td></tr>`;

const CELDA = `padding:10px 18px;border-bottom:1px solid rgba(243,207,179,.12);font-family:${SANS};font-size:13px;`;

function lineasHtml(cart) {
  return cart
    .map((i) => `${esc(i.qty)}&times; ${i.sku ? `[${esc(i.sku)}] ` : ""}${esc(i.name)}${i.color ? ` (${esc(i.color)})` : ""} &mdash; ${fmt(i.price * i.qty)}`)
    .join("<br>");
}
function lineasTexto(cart) {
  return cart.map((i) => `${i.qty}x ${i.sku ? `[${i.sku}] ` : ""}${i.name}${i.color ? ` (${i.color})` : ""} - ${fmt(i.price * i.qty)}`).join("\n");
}

function datosDerivados(p, opts) {
  const esTransf = p.formaPago === "transferencia";
  const esWhatsApp = p.paymentMethod === "whatsapp" && !esTransf;
  return {
    esWhatsApp, esTransf,
    metodoPago: esTransf ? (opts && opts.pagoAprobado ? "Transferencia (pago aprobado)" : "Transferencia con llave (por verificar)") : esWhatsApp ? "WhatsApp (pago por confirmar)" : "PSE / Wompi",
    metodoEntrega: p.deliveryMethod === "bucaramanga" ? "Envío gratis · Zona metropolitana de Bucaramanga" : "Envío a domicilio",
    entrega: [p.address, p.city, p.department, p.zipCode ? "CP " + p.zipCode : ""].filter(Boolean).join(", "),
    fecha: fechaHoy(opts && opts.now)
  };
}

// ───────────── Diseño nuevo (dic-2026): cabecera con la foto de la pieza difuminada ─────────────
//  Las cabeceras son imágenes ya hechas (carpeta /correos/ del sitio): una por pieza y color,
//  más una de bienvenida y una de registro. Cuáles existen lo dice correos-cabeceras.js
//  (generado junto con las imágenes). Si no existe la de una pieza se usa la genérica.
const CORREOS_IMG = SITIO + "/correos/";
const V_IMG = "?v=1";
const P2 = "#4a2630"; // panel un poco más claro que el fondo
const BORDE = "#6b3944";

function slugColor(t) {
  return String(t == null ? "" : t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** URL de la cabecera de compra/venta para la primera pieza del pedido. */
export function urlCabecera(tipo, item) {
  const id = item && typeof item.id === "string" ? item.id.replace("portavasos-prueba", "portavasos-cuadrados") : ""; // la pieza de prueba usa la foto de la real
  const colores = Object.prototype.hasOwnProperty.call(CABECERAS, id) ? CABECERAS[id] : null;
  if (!colores) return `${CORREOS_IMG}cab-${tipo}${tipo === "revisar" ? "" : "-generico"}.jpg${V_IMG}`;
  const s = slugColor(item.color);
  const clave = s && colores.includes(s) ? `${id}-${s}` : id;
  return `${CORREOS_IMG}cab-${tipo}-${clave}.jpg${V_IMG}`;
}

const primerNombre = (n) => linea(n, 60).split(" ")[0] || "";

function boton2(texto, url) {
  return `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="${C.terracota}" style="background-color:${C.terracota};border-radius:2px;"><a href="${url}" style="display:inline-block;padding:21px 44px;font-family:${SANS};font-size:15px;font-weight:bold;letter-spacing:3px;text-decoration:none;color:#ffffff;">${texto}</a></td></tr></table>`;
}

function filas2(rows) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">` +
    rows.filter(Boolean).map(([k, v]) => `<tr><td valign="top" style="padding:14px 0;border-bottom:1px solid ${BORDE};font-family:${SANS};color:${C.rosa};font-size:12px;letter-spacing:2px;text-transform:uppercase;">${k}</td><td align="right" valign="top" style="padding:14px 0 14px 16px;border-bottom:1px solid ${BORDE};font-family:${SANS};font-size:17px;color:${C.crema};line-height:1.5;">${v}</td></tr>`).join("") +
    `</table>`;
}

function tarjetaPieza(i) {
  const detalle = [i.color ? esc(i.color) : "", `${esc(i.qty)} &times; ${fmt(i.price)}`, i.sku ? esc(i.sku) : ""].filter(Boolean).join(" &middot; ");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${P2}" style="background-color:${P2};border-left:5px solid ${C.terracota};margin-bottom:12px;"><tr><td align="left" style="padding:20px 24px;"><div style="font-family:${SERIF};font-style:italic;font-size:30px;line-height:1.1;color:${C.crema};">${esc(i.name)}</div><div style="font-family:${SANS};font-size:14px;letter-spacing:1.5px;color:#E7A486;padding-top:8px;text-transform:uppercase;">${detalle}</div></td></tr></table>`;
}

/** Arma un correo completo con el diseño nuevo. Todo lo que entra ya viene escapado. */
function disenar({ asunto, cab, alt, eyebrow, saludo, intro, piezas = "", filas = "", extra = "", cierre = "", botones = [], firma = true, pie, pieEnlaces = true }) {
  const td = (c, st, bg = C.fondo) => `<tr><td align="center" bgcolor="${bg}" style="background-color:${bg};${st}">${c}</td></tr>`;
  let c = "";
  c += td(eyebrow, `padding:38px 40px 0;font-family:${SANS};font-size:12px;font-weight:bold;letter-spacing:5px;color:${C.terracota};`);
  c += td(saludo, `padding:14px 40px 6px;font-family:${SERIF};font-style:italic;font-size:40px;line-height:1.12;color:${C.crema};`);
  c += td(intro, `padding:12px 46px 30px;font-family:${SANS};color:${C.rosa};font-size:19px;line-height:1.75;`);
  if (piezas) c += td(piezas, "padding:0 40px 14px;");
  if (filas) c += td(filas, "padding:6px 40px 30px;");
  if (extra) c += td(extra, "padding:0 40px 30px;");
  if (cierre) c += td(cierre, `padding:2px 52px 34px;font-family:${SERIF};font-style:italic;font-size:26px;line-height:1.35;color:${C.crema};`);
  if (botones.length) c += td(botones.map(([t, u]) => `<span style="display:block;padding-bottom:14px;">${boton2(t, u)}</span>`).join(""), "padding:0 24px 24px;");
  if (firma) c += td(`<span style="font-family:${SANS};font-size:17px;color:${C.rosa};">Con cari&ntilde;o,</span><br><span style="font-family:${SERIF};color:${C.crema};font-style:italic;font-size:44px;line-height:1.2;">Felipe</span>`, "padding:6px 40px 38px;");
  c += td(`${pie}<br><span style="letter-spacing:2px;">Felipe Vergel &middot; Arte en Vidrio &middot; Floridablanca, Santander</span>${pieEnlaces ? `<br><a href="https://wa.me/573116214726" style="color:${C.rosa};">WhatsApp 311 621 4726</a>&nbsp;&middot;&nbsp;<a href="mailto:${EMAIL_FELIPE_DEFECTO}" style="color:${C.rosa};">${EMAIL_FELIPE_DEFECTO}</a>` : ""}`, `padding:22px 32px;font-family:${SANS};font-size:12px;line-height:1.8;color:${C.suave};`, "#2a1218");
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${esc(asunto)}</title></head>
<body style="margin:0;padding:0;background-color:#2a1218;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#2a1218;font-size:1px;">${esc(asunto)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#2a1218" style="background-color:#2a1218;"><tr><td align="center" style="padding:24px 12px;"><table role="presentation" width="600" cellpadding="0" cellspacing="0" bgcolor="${C.fondo}" style="width:100%;max-width:600px;background-color:${C.fondo};">
<tr><td height="6" bgcolor="${C.terracota}" style="background-color:${C.terracota};font-size:6px;line-height:6px;">&nbsp;</td></tr>
${td(`<img src="${cab}" width="600" alt="${esc(alt)}" style="display:block;width:100%;max-width:600px;height:auto;">`, "")}
${c}
</table></td></tr></table></body></html>`;
}

/** Correo de confirmación al cliente. */
function correoPedidoCliente(p, opts) {
  const d = datosDerivados(p, opts);
  const aprobado = !!(opts && opts.pagoAprobado);
  const porPagar = d.esTransf && !aprobado;
  const asunto = porPagar ? `Tu pedido está reservado · ${p.ref}` : aprobado ? `¡Venta aprobada! Tu pago llegó · ${p.ref}` : d.esWhatsApp ? `Recibimos tu pedido · ${p.ref}` : `Tu pedido está confirmado · ${p.ref}`;
  const nombre = esc(primerNombre(p.fullName));
  const crema = (t) => `<b style="color:${C.crema};">${t}</b>`;
  const intro = porPagar
    ? `Tu pieza qued&oacute; reservada. Transfiere ${crema(fmt(p.total))} a la llave Bre-B ${crema(LLAVE_BREB)} desde la app de tu banco y toca &laquo;Ya transfer&iacute;&raquo; en la p&aacute;gina. Apenas vea el pago, te confirmo la compra.`
    : aprobado
    ? `Tu pago lleg&oacute; y tu compra qued&oacute; aprobada. Tu pieza entra al taller y estar&aacute; lista en aproximadamente ${crema("8 d&iacute;as h&aacute;biles")}. La preparo con mucho cari&ntilde;o para ti.`
    : d.esWhatsApp
    ? `Recibimos tu solicitud de pedido. Te escribir&eacute; por WhatsApp para confirmar el pago y coordinar la entrega. Una vez confirmado, tu pieza estar&aacute; lista en aproximadamente <b style="color:${C.crema};">8 d&iacute;as h&aacute;biles</b>, y la preparo con mucho cari&ntilde;o.`
    : `Tu pedido fue confirmado y tu pieza entra hoy al taller. Estar&aacute; lista en aproximadamente <b style="color:${C.crema};">8 d&iacute;as h&aacute;biles</b>. La estoy alistando con mucho cari&ntilde;o para ti.`;
  const bf = p.descuentoBF > 0 ? ["Precio de lista &middot; Black Friday " + esc(p.bfPct) + "&nbsp;%", `${fmt(p.subtotalLista)} &middot; -${fmt(p.descuentoBF)}`] : null;
  const desc = p.discountAmount > 0 ? [p.formaPago === "transferencia" ? (/^FV10/.test(p.discountCode) ? "Primera compra 10&nbsp;% + transferencia 4&nbsp;%" : p.discountCode ? "Descuento (" + esc(p.discountCode) + ")" : "Transferencia 4&nbsp;%") : "Descuento" + (p.discountCode ? " (" + esc(p.discountCode) + ")" : ""), `<span style="color:${C.terracota};">-${fmt(p.discountAmount)}</span>`] : null;
  const filas = filas2([
    bf, ["Subtotal", fmt(p.subtotal)], desc,
    ["Env&iacute;o", p.shipping > 0 ? fmt(p.shipping) : "Gratis"],
    ["Total", `<b style="font-size:22px;">${fmt(p.total)}</b>`],
    ["Entrega", esc(d.entrega) || "&mdash;"],
    ["Fecha", esc(d.fecha)],
    p.notes ? ["Tu nota", esc(p.notes).replace(/\n/g, "<br>")] : null
  ]);
  const texto =
    `Hola ${p.fullName},\n\n` +
    (porPagar
      ? `Tu pieza quedó reservada. Transfiere ${fmt(p.total)} a la llave Bre-B ${LLAVE_BREB} desde la app de tu banco y toca «Ya transferí» en la página. Apenas Felipe vea el pago, te confirmamos la compra.\n\n`
      : aprobado
      ? "Tu pago llegó y tu compra quedó aprobada. Tu pieza entra al taller y estará lista en aproximadamente 8 días hábiles.\n\n"
      : d.esWhatsApp
      ? "Recibimos tu solicitud de pedido. Felipe te escribirá por WhatsApp para confirmar el pago y coordinar la entrega. Una vez confirmado, tu pieza estará lista en aproximadamente 8 días hábiles.\n\n"
      : "Tu pedido fue confirmado. Tu pieza entra al taller hoy y estará lista en aproximadamente 8 días hábiles.\n\n") +
    `Referencia: ${p.ref}\n${lineasTexto(p.cart)}\n\n` +
    (p.descuentoBF > 0 ? `Precio de lista: ${fmt(p.subtotalLista)}\nBlack Friday ${p.bfPct} %: -${fmt(p.descuentoBF)}\n` : "") +
    `Subtotal: ${fmt(p.subtotal)}\n` +
    (p.discountAmount > 0 ? `Descuento: -${fmt(p.discountAmount)}\n` : "") +
    `Envío: ${p.shipping > 0 ? fmt(p.shipping) : "Gratis"}\nTotal: ${fmt(p.total)}\n\nEntrega: ${d.entrega || "—"}\nFecha: ${d.fecha}\n` +
    (p.notes ? `Tu nota: ${p.notes}\n` : "") +
    `\nFelipe Vergel · Arte en Vidrio\nWhatsApp 311 621 4726 · ${EMAIL_FELIPE_DEFECTO}\n`;
  const html = disenar({
    asunto, cab: urlCabecera("compra", p.cart[0]), alt: `${p.cart[0].name}, vidrio hecho a mano por Felipe Vergel`,
    eyebrow: "PEDIDO " + esc(p.ref), saludo: porPagar ? (nombre ? `${nombre}, ya casi es tuya` : "Ya casi es tuya") : nombre ? `${nombre}, &iexcl;qu&eacute; alegr&iacute;a!` : "&iexcl;Qu&eacute; alegr&iacute;a!",
    intro, piezas: p.cart.map(tarjetaPieza).join(""), filas,
    cierre: "Gracias por dejar que mi vidrio ilumine tu casa.",
    botones: [["H&Aacute;BLAME POR WHATSAPP", "https://wa.me/573116214726"], ["VER EL CAT&Aacute;LOGO", SITIO + "/#catalogo"]],
    pie: "Guarda este correo: aqu&iacute; est&aacute; tu referencia de pedido."
  });
  return { rol: "cliente", to: p.email, subject: asunto, html, text: texto };
}

/** Aviso de nuevo pedido para Felipe. */
function correoPedidoFelipe(p, opts) {
  const d = datosDerivados(p, opts);
  const etiqueta = opts && opts.pagoConfirmado ? "Nuevo pedido (pago confirmado)" : d.esTransf ? "Pedido por transferencia (falta el pago)" : d.esWhatsApp ? "Pedido por WhatsApp" : "Nuevo pedido";
  const asunto = `${etiqueta} · ${p.ref} · ${fmt(p.total)}`;
  const aviso = p.avisoTotalNavegador
    ? ["Ojo", `<span style="color:${C.terracota};">En la pantalla del cliente el total era ${fmt(p.avisoTotalNavegador)}; el cat&aacute;logo del servidor da ${fmt(p.total)}. Conf&iacute;rmalo con el cliente.</span>`]
    : null;
  const filas = filas2([
    ["Referencia", esc(p.ref)],
    ["Cliente", esc(p.fullName)],
    ["C&eacute;dula / NIT", esc(p.docId) || "&mdash;"],
    ["Correo", esc(p.email)],
    ["Tel&eacute;fono", esc(p.phone) || "&mdash;"],
    ["M&eacute;todo de pago", esc(d.metodoPago)],
    ["Total", `<b style="font-size:22px;">${fmt(p.total)}</b>`],
    aviso,
    p.descuentoBF > 0 ? [`Black Friday ${esc(p.bfPct)} %`, `Precio de lista ${fmt(p.subtotalLista)} &middot; ahorro ${fmt(p.descuentoBF)}`] : null,
    p.discountCode ? ["C&oacute;digo descuento", esc(p.discountCode) + (p.discountAmount > 0 ? " (-" + fmt(p.discountAmount) + ")" : "")] : null,
    ["Direcci&oacute;n", esc(d.entrega) || "&mdash;"],
    ["Tipo de env&iacute;o", esc(d.metodoEntrega)],
    ["Notas del cliente", p.notes ? esc(p.notes).replace(/\n/g, "<br>") : "&mdash;"],
    ["Fecha", esc(d.fecha)]
  ]);
  const texto =
    `${etiqueta}\n\nReferencia: ${p.ref}\nCliente: ${p.fullName}\nCédula / NIT: ${p.docId || "—"}\nCorreo: ${p.email}\nTeléfono: ${p.phone || "—"}\n` +
    `Método de pago: ${d.metodoPago}\nTotal: ${fmt(p.total)}\n` +
    (p.avisoTotalNavegador ? `OJO: en la pantalla del cliente el total era ${fmt(p.avisoTotalNavegador)}.\n` : "") +
    (p.descuentoBF > 0 ? `Black Friday ${p.bfPct} %: lista ${fmt(p.subtotalLista)}, ahorro ${fmt(p.descuentoBF)}\n` : "") +
    (p.discountCode ? `Código descuento: ${p.discountCode}\n` : "") +
    `Dirección: ${d.entrega || "—"}\nTipo de envío: ${d.metodoEntrega}\nNotas: ${p.notes || "—"}\nFecha: ${d.fecha}\n\nPiezas:\n${lineasTexto(p.cart)}\n`;
  // Escribirle al cliente: WhatsApp si el teléfono es un celular colombiano de 10 dígitos; si no, por correo.
  const tel = String(p.phone || "").replace(/\D/g, "").replace(/^57(?=3\d{9}$)/, "");
  const botonCliente = /^3\d{9}$/.test(tel)
    ? ["ESCRIBIRLE AL CLIENTE", "https://wa.me/57" + tel]
    : ["RESPONDER POR CORREO", "mailto:" + esc(p.email)];
  const nombre = esc(primerNombre(p.fullName)) || "tu cliente";
  const titulo = opts && opts.pagoConfirmado ? "&iexcl;Pago confirmado, Felipe!" : d.esWhatsApp || d.esTransf ? "&iexcl;Te lleg&oacute; un pedido, Felipe!" : "&iexcl;Felicitaciones, Felipe!";
  const html = disenar({
    asunto, cab: urlCabecera("venta", p.cart[0]), alt: `${p.cart[0].name}, vidrio hecho a mano`,
    eyebrow: esc(etiqueta).toUpperCase(), saludo: titulo,
    intro: `<b style="color:${C.crema};">${esc(p.fullName)}</b> eligi&oacute; ${p.cart.length > 1 ? "varias de tus piezas" : "una de tus piezas"} por ${fmt(p.total)}. Algo hecho por tus manos va a iluminar una casa nueva. ${d.esTransf ? "A&uacute;n no ha pagado: cuando mande el comprobante te llega otro correo para revisar y aprobar la venta." : `Escr&iacute;bele a ${nombre} para darle las gracias y coordinar el env&iacute;o.`}`,
    piezas: p.cart.map(tarjetaPieza).join(""), filas,
    botones: [botonCliente], firma: false,
    pie: "Aviso interno para Felipe Vergel. Quien responda este correo le escribe directo al cliente."
  });
  return { rol: "felipe", to: null, subject: asunto, html, text: texto, replyToCliente: p.email };
}

function correoClubCliente(c, opts) {
  const asunto = "Bienvenido al Círculo · Tu 15% de descuento";
  // Durante Black Friday el código no se suma (BF_ACUMULA_CODIGO=false) y el
  // cliente lo conserva: se lo decimos para que no crea que no le funcionó.
  const bf = opts && opts.blackFriday && opts.blackFriday.activo && !opts.blackFriday.acumulaCodigo;
  const notaBF = bf
    ? `Durante Black Friday el ${opts.blackFriday.pct}&nbsp;% ya está en todos los precios de la tienda, así que este código no se suma a la campaña. Consérvalo: sigue siendo tuyo para tu primera compra.`
    : "";
  const nombre = esc(primerNombre(c.nombre));
  const codigo =
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto 20px;"><tr><td align="center" style="border:2px dashed ${C.rosa};border-radius:16px;background-color:${P2};padding:24px 40px;">` +
    `<div style="font-family:${SANS};font-size:11px;letter-spacing:3px;text-transform:uppercase;color:${C.terracota};font-weight:700;margin-bottom:10px;">Tu c&oacute;digo de bienvenida &middot; 15% OFF</div>` +
    `<div style="font-family:${SANS};font-size:30px;letter-spacing:8px;font-weight:700;color:${C.crema};">${esc(c.codigo)}</div>` +
    `<div style="font-family:${SANS};font-size:13px;color:${C.rosa};margin-top:10px;">Solo v&aacute;lido en tu primera compra &middot; No transferible</div></td></tr></table>` +
    (notaBF ? `<p style="font-family:${SANS};font-size:14px;line-height:1.7;color:${C.suave};margin:0;">${notaBF}</p>` : "");
  const texto =
    `Hola ${c.nombre},\n\nAcabas de unirte a un espacio reservado para quienes aman las piezas únicas hechas a mano.\n\n` +
    `Tu código de bienvenida (15% OFF): ${c.codigo}\nSolo válido en tu primera compra · No transferible\n\n` +
    (bf ? `Durante Black Friday el ${opts.blackFriday.pct} % ya está en todos los precios de la tienda, así que este código no se suma a la campaña. Consérvalo: sigue siendo tuyo para tu primera compra.\n\n` : "") +
    `Ver catálogo: ${SITIO}/#catalogo\n\nFelipe Vergel · Arte en Vidrio\n`;
  const html = disenar({
    asunto, cab: CORREOS_IMG + "cab-bienvenida.jpg" + V_IMG, alt: "Florero Tríptico, vidrio hecho a mano por Felipe Vergel",
    eyebrow: "BIENVENIDA AL C&Iacute;RCULO", saludo: nombre ? `${nombre}, ya eres parte de esto` : "Ya eres parte de esto",
    intro: `Aqu&iacute; cada pieza nace del fuego, se enfr&iacute;a despacito y se pule a mano. Y t&uacute; vas a ser de las primeras personas en verlas, <b style="color:${C.crema};">antes que nadie</b>. Este c&oacute;digo es tuyo:`,
    extra: codigo,
    cierre: "&ldquo;El vidrio tiene luz propia. Yo solo ayudo a que salga.&rdquo;",
    botones: [["QUIERO VER EL CAT&Aacute;LOGO", SITIO + "/#catalogo"]],
    pie: "Recibes este correo porque te uniste al C&iacute;rculo de Felipe Vergel en felipevergel.com. Si no quieres seguir recibi&eacute;ndolos, responde este mensaje y te saco de la lista."
  });
  return { rol: "cliente", to: c.email, subject: asunto, html, text: texto };
}

function correoClubFelipe(c) {
  const asunto = `Nuevo suscriptor · ${c.nombre}`;
  const filas = filas2([["Nombre", esc(c.nombre)], ["Correo", esc(c.email)], ["C&oacute;digo", esc(c.codigo)], ["V&iacute;a", c.via === "google" ? "Google Sign-In" : "Formulario"]]);
  const texto = `Nuevo suscriptor al Círculo (${c.via === "google" ? "Google Sign-In" : "formulario"}).\nNombre: ${c.nombre}\nCorreo: ${c.email}\nCódigo: ${c.codigo}\n`;
  const html = disenar({
    asunto, cab: CORREOS_IMG + "cab-registro.jpg" + V_IMG, alt: "Lámpara Caribe Brisa, vidrio hecho a mano",
    eyebrow: "NUEVO EN EL C&Iacute;RCULO", saludo: "&iexcl;Buenas noticias, Felipe!",
    intro: `<b style="color:${C.crema};">${esc(c.nombre)}</b> se acaba de unir al C&iacute;rculo y ya recibi&oacute; su bienvenida. Una persona m&aacute;s que quiere ver tu trabajo.`,
    filas, botones: [["RESPONDER AL SUSCRIPTOR", "mailto:" + esc(c.email)]], firma: false,
    pie: "Aviso interno para Felipe Vergel."
  });
  return { rol: "felipe", to: null, subject: asunto, html, text: texto, replyToCliente: c.email };
}

function correoVipCliente(c) {
  const esFV10 = c.tipo === "FV10" || /^FV10-/.test(c.codigo || "");
  const pct = Number((/^FV(\d\d)-/.exec(c.codigo || "") || [])[1]) || (esFV10 ? 10 : 20);
  const asunto = `Tu código personal del ${pct} %`;
  const nota = c.soloBF
    ? `Escríbelo en &laquo;¿Tienes un código de descuento?&raquo; al pagar. Vale solo mientras dure Black Friday. Tu 20&nbsp;% reemplaza el 15&nbsp;% de la tienda: los descuentos no se acumulan.`
    : esFV10
    ? `Escríbelo en &laquo;¿Tienes un código de descuento?&raquo; al pagar. Si pagas con transferencia, se suma el 4&nbsp;% de descuento.`
    : pct === 15
    ? `Escríbelo en &laquo;¿Tienes un código de descuento?&raquo; al pagar. No se suma a otros descuentos.`
    : `Escríbelo en &laquo;¿Tienes un código de descuento?&raquo; al pagar. No se suma a otros descuentos: si Black Friday está activo, tu 20&nbsp;% reemplaza el 15&nbsp;%.`;
  const notaTxt = c.soloBF
    ? `Escríbelo en "¿Tienes un código de descuento?" al pagar. Vale solo mientras dure Black Friday. Tu 20 % reemplaza el 15 % de la tienda: los descuentos no se acumulan.`
    : esFV10
    ? `Escríbelo en "¿Tienes un código de descuento?" al pagar. Si pagas con transferencia, se suma el 4 % de descuento.`
    : pct === 15
    ? `Escríbelo en "¿Tienes un código de descuento?" al pagar. No se suma a otros descuentos.`
    : `Escríbelo en "¿Tienes un código de descuento?" al pagar. No se suma a otros descuentos: si Black Friday está activo, tu 20 % reemplaza el 15 %.`;
  const texto =
    `Hola ${c.nombre},

Este es tu código personal del ${pct} % sobre el precio de lista: ${c.codigo}
` +
    `Un solo uso. Se gasta cuando tu pago es aprobado.
${notaTxt}
` +
    (c.hasta ? `Vale hasta el ${c.hastaTexto || c.hasta}.
` : "") +
    `
Ver catálogo: ${SITIO}/#catalogo

Felipe Vergel · Arte en Vidrio
`;
  const nombre = esc(primerNombre(c.nombre));
  const caja =
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto 20px;"><tr><td align="center" style="border:2px dashed ${C.rosa};border-radius:16px;background-color:${P2};padding:24px 40px;">` +
    `<div style="font-family:${SANS};font-size:11px;letter-spacing:3px;text-transform:uppercase;color:${C.terracota};font-weight:700;margin-bottom:10px;">C&oacute;digo personal &middot; ${pct}&nbsp;%</div>` +
    `<div style="font-family:${SANS};font-size:30px;letter-spacing:6px;font-weight:700;color:${C.crema};">${esc(c.codigo)}</div>` +
    `<div style="font-family:${SANS};font-size:13px;color:${C.rosa};margin-top:10px;">Un solo uso &middot; Se gasta cuando tu pago es aprobado</div></td></tr></table>` +
    `<p style="font-family:${SANS};font-size:14px;line-height:1.7;color:${C.suave};margin:0;">${nota}` +
    (c.hasta ? ` Vale hasta el ${esc(c.hastaTexto || c.hasta)}.` : "") + `</p>`;
  const html = disenar({
    asunto, cab: CORREOS_IMG + "cab-bienvenida.jpg" + V_IMG, alt: "Florero Tríptico, vidrio hecho a mano por Felipe Vergel",
    eyebrow: "BIENVENIDA AL C&Iacute;RCULO", saludo: nombre ? `${nombre}, ya eres parte de esto` : "Ya eres parte de esto",
    intro: `Aqu&iacute; cada pieza nace del fuego, se enfr&iacute;a despacito y se pule a mano. Este es tu c&oacute;digo personal para comprar cualquier pieza con <b style="color:${C.crema};">${pct}&nbsp;% de descuento</b> sobre el precio de lista:`,
    extra: caja,
    cierre: "&ldquo;El vidrio tiene luz propia. Yo solo ayudo a que salga.&rdquo;",
    botones: [["QUIERO VER EL CAT&Aacute;LOGO", SITIO + "/#catalogo"]],
    pie: "Recibes este correo porque pediste tu c&oacute;digo en felipevergel.com. Si no quieres recibir m&aacute;s correos, responde este mensaje."
  });
  return { rol: "cliente", to: c.email, subject: asunto, html, text: texto };
}

function correoVipFelipe(c) {
  const esFV10 = c.tipo === "FV10" || /^FV10-/.test(c.codigo || "");
  const etiqueta = esFV10 ? "Nuevo código del Círculo (10 %)" : c.soloBF ? "Nuevo código Black Friday del Círculo (20 %)" : "Nuevo código VIP";
  const asunto = `${etiqueta} · ${c.nombre}`;
  const texto = `${etiqueta} (${c.origen === "circulo" ? "Círculo" : "/vip"}).
Nombre: ${c.nombre}
Correo: ${c.email}
Código: ${c.codigo}
Descuento: ${esFV10 ? "10 %" : "20 %"}
`;
  const filas = filas2([["Nombre", esc(c.nombre)], ["Correo", esc(c.email)], ["C&oacute;digo", esc(c.codigo)], ["Descuento", esFV10 ? "10 %" : "20 %"], ["Desde", c.origen === "circulo" ? "Ventana del Círculo" : "Enlace /vip"]]);
  const html = disenar({
    asunto, cab: CORREOS_IMG + "cab-registro.jpg" + V_IMG, alt: "Lámpara Caribe Brisa, vidrio hecho a mano",
    eyebrow: "NUEVO EN EL C&Iacute;RCULO", saludo: "&iexcl;Buenas noticias, Felipe!",
    intro: `<b style="color:${C.crema};">${esc(c.nombre)}</b> pidi&oacute; su c&oacute;digo y ya lo recibi&oacute; por correo. Una persona m&aacute;s que quiere ver tu trabajo.`,
    filas, botones: [["RESPONDER AL SUSCRIPTOR", "mailto:" + esc(c.email)]], firma: false,
    pie: "Aviso interno para Felipe Vergel."
  });
  return { rol: "felipe", to: null, subject: asunto, html, text: texto, replyToCliente: c.email };
}

/** El cliente ya mandó el comprobante: Felipe revisa su banco y aprueba. */
function correoTransferenciaFelipe(p, opts) {
  const d = datosDerivados(p, opts);
  const asunto = `Revisa este pago y aprueba la venta · ${fmt(p.total)} · ${p.ref}`;
  const nombre = esc(primerNombre(p.fullName)) || "tu cliente";
  const tel = String(p.phone || "").replace(/\D/g, "").replace(/^57(?=3\d{9}$)/, "");
  const html = disenar({
    // Cabecera propia: las cab-venta-* llevan escrito «¡Felicitaciones, nueva venta!» y aquí todavía no hay venta.
    asunto, cab: urlCabecera("revisar", p.cart[0]), alt: `Hay un pago por revisar: ${p.cart[0].name}`,
    eyebrow: "PAGO POR VERIFICAR", saludo: "Felipe, revisa tu cuenta",
    intro: `<b style="color:${C.crema};">${esc(p.fullName)}</b> dice que te transfiri&oacute; <b style="color:${C.crema};">${fmt(p.total)}</b> a tu llave ${LLAVE_BREB}. Abre la app de tu banco y confirma que el dinero lleg&oacute;. Si ya est&aacute;, aprueba la venta y le avisamos a ${nombre}.`,
    piezas: p.cart.map(tarjetaPieza).join(""),
    filas: filas2([
      ["Debe haber llegado", `<b style="font-size:22px;">${fmt(p.total)}</b>`],
      ["Pedido", esc(p.ref)],
      ["Cliente", esc(p.fullName)],
      ["C&eacute;dula / NIT", esc(p.docId) || "&mdash;"],
      ["Tel&eacute;fono", esc(p.phone) || "&mdash;"],
      ["Entrega", esc(d.entrega) || "&mdash;"],
      ["Comprobante", opts.comprobante ? "Va adjunto en este correo" : "El cliente no lo adjunt&oacute;"]
    ]),
    botones: [["APROBAR VENTA", esc(opts.urlAprobar)], /^3\d{9}$/.test(tel) ? ["ESCRIBIRLE AL CLIENTE", "https://wa.me/57" + tel] : ["ESCRIBIRLE AL CLIENTE", "mailto:" + esc(p.email)]],
    firma: false,
    pie: "No apruebes solo con la foto del comprobante: revisa que el dinero est&eacute; en tu cuenta."
  });
  const text = `Felipe, revisa tu cuenta\n\n${p.fullName} dice que te transfirió ${fmt(p.total)} a tu llave ${LLAVE_BREB}.\nPedido: ${p.ref}\nTeléfono: ${p.phone || "—"}\n\n${lineasTexto(p.cart)}\n\nCuando veas el dinero en tu banco, aprueba la venta aquí:\n${opts.urlAprobar}\n\nNo apruebes solo con la foto del comprobante.\n`;
  return { rol: "felipe", to: null, subject: asunto, html, text, replyToCliente: p.email, adjuntos: opts.comprobante ? [opts.comprobante] : [] };
}

const MESES_ES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const fechaLarga = (f) => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(f || ""); return m ? `${Number(m[3])} de ${MESES_ES[m[2] - 1]} de ${m[1]}` : ""; };

/** Tu pieza va en camino. p trae además transportadora y guia (app de ventas) y, si Felipe
 *  analizó la guía, leido {destinatario, ciudad, direccion, fecha} y fotoGuia (adjunto en línea). */
function correoDespachadaCliente(p) {
  const nombre = esc(primerNombre(p.fullName));
  const varias = p.cart.length > 1 || p.cart.some((i) => i.qty > 1);
  const enPersona = /^entrega en persona$/i.test(p.transportadora || "");
  const asunto = `${varias ? "Tus piezas van" : "Tu pieza va"} en camino · ${p.ref}`;
  const crema = (t) => `<b style="color:${C.crema};">${t}</b>`;
  const leido = p.leido || {}, enlaces = enPersona ? {} : enlacesRastreo(p.transportadora, p.guia);
  // Con la guía analizada manda lo que dice el papel; si no, los datos del pedido.
  const entrega = leido.direccion || leido.ciudad ? leido.direccion || "" : [p.address, p.city, p.department].filter(Boolean).join(", ");
  const que = varias ? "Tus piezas ya salieron" : "Tu pieza ya sali&oacute;";
  const intro = enPersona
    ? `${que} del taller y te ${varias ? "las" : "la"} entregamos en persona.`
    : `${que} del taller${p.transportadora ? ` con ${crema(esc(p.transportadora))}` : ""}.${p.guia ? ` Tu n&uacute;mero de gu&iacute;a es ${crema(esc(p.guia))}: con &eacute;l puedes seguir el env&iacute;o en la p&aacute;gina de la transportadora.` : ""}`;
  const bloqueGuia = !p.guia || enPersona ? "" : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${P2}" style="background-color:${P2};"><tr><td align="center" style="padding:24px 14px 8px;font-family:${SANS};font-size:14px;color:${C.rosa};">N&uacute;mero de gu&iacute;a</td></tr><tr><td align="center" style="padding:0 14px 24px;font-family:${SANS};font-size:30px;line-height:1.25;font-weight:bold;color:${C.crema};word-break:break-all;-webkit-user-select:all;user-select:all;">${esc(p.guia)}</td></tr></table>` +
    [enlaces.empresa && ["VER MI ENV&Iacute;O", enlaces.empresa], enlaces.copiar && ["COPIAR N&Uacute;MERO", enlaces.copiar]].filter(Boolean).map(([t, u]) => `<div style="padding-top:16px;">${boton2(t, esc(u)).replace("<table ", '<table align="center" ')}</div>`).join("") +
    (p.fotoGuia ? `<div style="padding-top:28px;font-family:${SANS};font-size:16px;color:${C.rosa};">Esta es la foto de tu gu&iacute;a:</div><div style="padding-top:12px;"><img src="cid:guia" width="520" alt="Foto de la gu&iacute;a ${esc(p.guia)}" style="display:block;width:100%;max-width:520px;height:auto;margin:0 auto;"></div>` : "");
  const html = disenar({
    asunto, cab: urlCabecera("compra", p.cart[0]), alt: `${p.cart[0].name}, vidrio hecho a mano por Felipe Vergel`,
    eyebrow: "PEDIDO " + esc(p.ref), saludo: `${nombre ? nombre + ", " : ""}${varias ? "van" : "va"} en camino`,
    intro, piezas: p.cart.map(tarjetaPieza).join(""),
    filas: filas2([
      p.transportadora ? [enPersona ? "Entrega" : "Transportadora", esc(p.transportadora)] : null,
      leido.destinatario ? ["Destinatario", esc(leido.destinatario)] : null,
      leido.ciudad ? ["Ciudad", esc(leido.ciudad)] : null,
      entrega ? ["Direcci&oacute;n", esc(entrega)] : null,
      fechaLarga(leido.fecha) ? ["Fecha", fechaLarga(leido.fecha)] : null
    ]),
    extra: bloqueGuia,
    cierre: varias ? "Al recibirlas, &aacute;brelas con calma: son vidrio hecho a mano." : "Al recibirla, &aacute;brela con calma: es vidrio hecho a mano.",
    botones: [["H&Aacute;BLAME POR WHATSAPP", "https://wa.me/573116214726"]],
    pie: "Guarda este correo: aqu&iacute; est&aacute;n los datos de tu env&iacute;o.", pieEnlaces: false
  });
  const text = `Hola ${p.fullName},\n\n${varias ? "Tus piezas ya salieron" : "Tu pieza ya salió"} del taller.\n\nPedido: ${p.ref}\n` +
    (p.transportadora ? `${enPersona ? "Entrega" : "Transportadora"}: ${p.transportadora}\n` : "") + (p.guia ? `Guía: ${p.guia}\n` : "") + (leido.destinatario ? `Destinatario: ${leido.destinatario}\n` : "") + (leido.ciudad ? `Ciudad: ${leido.ciudad}\n` : "") + (entrega ? `Dirección: ${entrega}\n` : "") + (fechaLarga(leido.fecha) ? `Fecha: ${fechaLarga(leido.fecha)}\n` : "") + (enlaces.empresa ? `\nVer mi envío: ${enlaces.empresa}\n` : "") +
    `\n${lineasTexto(p.cart)}\n\nFelipe Vergel · Arte en Vidrio\nWhatsApp 311 621 4726\n`;
  return { rol: "cliente", to: p.email, subject: asunto, html, text, adjuntos: p.fotoGuia && bloqueGuia ? [p.fotoGuia] : [] };
}

/** Un pago de Wompi que Felipe tiene que mirar a mano. */
function correoAlertaPago(d) {
  const T = {
    "no-cuadra": ["No despaches todav&iacute;a", "Entr&oacute; un pago por Wompi, pero el valor no coincide con el del pedido.", "Revisa el pago en Wompi antes de preparar la pieza."],
    "sin-datos": ["Entr&oacute; un pago sin datos", "Wompi aprob&oacute; un pago, pero no quedaron guardados los datos del cliente.", "Busca el pago en Wompi con el n&uacute;mero de pedido y escr&iacute;bele al cliente."],
    "anulado": ["Se anul&oacute; un pago", "Wompi anul&oacute; un pago que ya estaba aprobado.", "Revisa este pedido antes de enviarlo."],
    "codigo-repetido": ["C&oacute;digo usado dos veces", "El c&oacute;digo de descuento de este pedido ya se hab&iacute;a usado en otra compra.", "El pago s&iacute; entr&oacute;. T&uacute; decides si respetas el descuento."]
  }[d.caso];
  const asunto = `Revisa este pago · ${d.ref}`;
  const html = disenar({
    asunto, cab: urlCabecera("revisar"), alt: "Revisa un pago", eyebrow: "PEDIDO " + esc(d.ref), saludo: T[0], intro: T[1],
    filas: filas2([["Pagado", fmt(d.pagado)], ["Valor del pedido", d.esperado ? fmt(d.esperado) : ""], ["Cliente", esc(d.nombre || "")], ["Celular", esc(d.celular || "")], ["C&oacute;digo", d.caso === "codigo-repetido" ? esc(d.codigo || "") : ""], ["Transacci&oacute;n", esc(d.tx || "")]]),
    cierre: T[2], botones: [["ABRIR WOMPI", "https://comercios.wompi.co/"]], firma: false, pieEnlaces: false
  });
  const plano = (x) => x.replace(/&([aeiou])acute;/g, (_, l) => ({ a: "á", e: "é", i: "í", o: "ó", u: "ú" }[l]));
  return { rol: "felipe", subject: asunto, html, text: `${plano(T[0])}\n\n${plano(T[1])}\n\nPedido: ${d.ref}\nPagado: ${fmt(d.pagado)}\n${d.esperado ? "Valor del pedido: " + fmt(d.esperado) + "\n" : ""}Transacción: ${d.tx || ""}\n\n${plano(T[2])}\n` };
}

/** El cliente llenó sus datos de entrega con el enlace: se le confirma con lo que quedó guardado. */
/** En el correo solo va el final: alcanza para revisarla y no queda completa en un buzón. */
const finalDe = (t) => "Termina en " + String(t || "").replace(/[^A-Za-z0-9]/g, "").slice(-4);
function correoDatosEnvioCliente(d) {
  const nombre = esc(primerNombre(d.nombre));
  const varias = d.cart.length > 1 || d.cart.some((i) => i.qty > 1);
  const asunto = `Recibimos tus datos de entrega${d.ref ? " · " + d.ref : ""}`;
  const html = disenar({
    asunto, cab: d.cart.length ? urlCabecera("compra", d.cart[0]) : CORREOS_IMG + "cab-bienvenida.jpg" + V_IMG,
    alt: d.cart.length ? `${d.cart[0].name}, vidrio hecho a mano por Felipe Vergel` : "Vidrio hecho a mano por Felipe Vergel",
    eyebrow: d.ref ? "PEDIDO " + esc(d.ref) : "TU PEDIDO", saludo: `${nombre ? nombre + ", ya" : "Ya"} sabemos a d&oacute;nde enviar`,
    intro: `Tus datos quedaron guardados. Rev&iacute;salos con calma: a esta direcci&oacute;n ${varias ? "van tus piezas" : "va tu pieza"}.`,
    piezas: d.cart.map(tarjetaPieza).join(""),
    filas: filas2([
      ["Recibe", esc(d.nombre)],
      ["C&eacute;dula", esc(finalDe(d.documento))],
      ["Celular", esc(d.celular)],
      ["Ciudad", esc(d.ciudad)],
      ["Direcci&oacute;n", esc(d.direccion)],
      ["Correo", esc(d.email)]
    ]),
    cierre: "Si algo est&aacute; mal, c&aacute;mbialo antes de que salga del taller.",
    botones: [["EDITAR MIS DATOS", esc(d.urlEditar)], ["H&Aacute;BLAME POR WHATSAPP", "https://wa.me/573116214726"]],
    pie: "El bot&oacute;n para editar es solo tuyo: no lo compartas.", pieEnlaces: false
  });
  const text = `Hola ${d.nombre},\n\nTus datos de entrega quedaron guardados.\n\nRecibe: ${d.nombre}\nCédula: ${finalDe(d.documento)}\nCelular: ${d.celular}\nCiudad: ${d.ciudad}\nDirección: ${d.direccion}\nCorreo: ${d.email}\n\n${lineasTexto(d.cart)}\n\nSi algo está mal, cámbialo aquí: ${d.urlEditar}\n\nFelipe Vergel · Arte en Vidrio\nWhatsApp 311 621 4726\n`;
  return { rol: "cliente", to: d.email, subject: asunto, html, text };
}

/** Alguien que ya compró dejó su opinión: Felipe decide si sale en la página. */
function correoOpinionFelipe(o, opts) {
  const estrellas = "★".repeat(o.nota) + "☆".repeat(5 - o.nota);
  const asunto = `Nueva opinión de ${o.nombre}: ${estrellas} ${o.piezaNombre}`;
  const html = disenar({
    asunto, cab: CORREOS_IMG + "cab-codigo.jpg" + V_IMG, alt: "Felipe Vergel, arte en vidrio", // las cab-revisar-* llevan escrito «pago por revisar»
    eyebrow: "OPINI&Oacute;N DE UN CLIENTE", saludo: `${esc(primerNombre(o.nombre))} opin&oacute; sobre tu pieza`,
    intro: `<span style="font-size:28px;letter-spacing:4px;color:${C.crema};">${estrellas}</span><br>&laquo;${esc(o.texto).replace(/\n/g, "<br>")}&raquo;`,
    filas: filas2([["Pieza", esc(o.piezaNombre)], ["Cliente", esc(o.nombre)], ["Correo", esc(o.correo)], ["Foto", opts.comprobante ? "Va adjunta en este correo" : "No mand&oacute;"]]),
    botones: [["REVISAR Y PUBLICAR", esc(opts.urlAprobar)]], firma: false,
    pie: "Solo sale en la p&aacute;gina si t&uacute; la publicas. El correo del cliente nunca se muestra."
  });
  return { rol: "felipe", to: null, subject: asunto, html, text: `${o.nombre} opinó sobre ${o.piezaNombre}\n${estrellas}\n\n${o.texto}\n\nRevisar y publicar:\n${opts.urlAprobar}\n`, replyToCliente: o.correo, adjuntos: opts.comprobante ? [opts.comprobante] : [] };
}

/** Código para entrar a la app de ventas. Solo lo dispara la función app-ventas. */
function correoCodigoApp(c) {
  const asunto = "Tu código para entrar al taller";
  const html = disenar({
    asunto, cab: CORREOS_IMG + "cab-codigo.jpg" + V_IMG, alt: "Felipe Vergel, arte en vidrio",
    eyebrow: "APP DE VENTAS", saludo: "Tu c&oacute;digo para entrar",
    intro: "Escr&iacute;belo en la app. Sirve una sola vez y vence en 10 minutos.",
    extra: `<div style="font-family:${SANS};font-size:44px;letter-spacing:12px;font-weight:700;color:${C.crema};background-color:${P2};padding:24px 12px 24px 24px;">${esc(c.codigo)}</div>`,
    firma: false, pie: "Si no lo pediste t&uacute;, no hagas nada y no se lo des a nadie.", pieEnlaces: false
  });
  return { rol: "cliente", to: c.email, subject: asunto, html, text: `Tu código para entrar al taller: ${c.codigo}\n\nSirve una sola vez y vence en 10 minutos. Si no lo pediste tú, no se lo des a nadie.\n` };
}

/** Arma los correos de un tipo. Los datos ya deben venir validados/limpios. */
export function construirCorreos(tipo, datos, opts = {}) {
  if (tipo === "pedido") return [correoPedidoFelipe(datos, opts), correoPedidoCliente(datos, opts)];
  if (tipo === "club") return [correoClubCliente(datos, opts), correoClubFelipe(datos)];
  // Reenvío a quien ya estaba en el Círculo: Felipe no recibe un «nuevo código» que no es nuevo.
  if (tipo === "vip") return datos.reenvio ? [correoVipCliente(datos)] : [correoVipCliente(datos), correoVipFelipe(datos)];
  if (tipo === "transferencia") return [correoTransferenciaFelipe(datos, opts)];
  if (tipo === "aprobada") return [correoPedidoCliente(datos, { ...opts, pagoAprobado: true })];
  if (tipo === "despachada") return [correoDespachadaCliente(datos)];
  if (tipo === "alerta-pago") return [correoAlertaPago(datos)];
  if (tipo === "datos-envio") return [correoDatosEnvioCliente(datos)];
  if (tipo === "opinion") return [correoOpinionFelipe(datos, opts)];
  if (tipo === "codigo-app") return [correoCodigoApp(datos)];
  throw new Error("tipo desconocido: " + tipo);
}

// ───────────────────────────── envío (Resend) ─────────────────────────────

/** Cuerpo exacto que se manda a la API de Resend (lo devuelve también el modo de prueba). */
export function cuerpoResend(correo, { from, emailFelipe, sinFoto = false }) {
  // EMAIL_FELIPE puede traer varias direcciones separadas por coma (el aviso llega a todas).
  const avisos = String(emailFelipe || "").split(/[,;\s]+/).filter((d) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(d));
  const principal = avisos[0] || emailFelipe;
  const para = correo.rol === "felipe" ? (avisos.length ? avisos : [emailFelipe]) : [correo.to];
  // La foto de la cabecera viaja DENTRO del correo (adjunto en línea): se ve apenas se abre,
  // sin esperar a que el programa de correo la descargue de la web. Resend la toma de esa URL al enviar.
  let html = correo.html;
  let attachments = null;
  const foto = sinFoto ? null : /src="(https:\/\/felipevergel\.com\/correos\/[a-z0-9-]+\.jpg(?:\?v=\d+)?)"/.exec(html);
  if (foto) {
    attachments = [{ path: foto[1], filename: "felipe-vergel.jpg", content_id: "cabecera" }];
    html = html.replace(foto[0], 'src="cid:cabecera"');
  }
  // Comprobante de la transferencia (en el aviso a Felipe) o foto de la guía (al cliente, cid:guia).
  if (correo.adjuntos && correo.adjuntos.length) attachments = [...(attachments || []), ...correo.adjuntos];
  return {
    from,
    to: para,
    subject: correo.subject,
    html,
    ...(attachments ? { attachments } : {}),
    text: correo.text,
    // Al cliente le responde Felipe; a Felipe le responde el cliente.
    reply_to: correo.rol === "felipe" ? correo.replyToCliente || principal : principal
  };
}

/** Un correo a la API REST de Resend. Lanza error si falla; nunca imprime la clave. */
export async function enviarResend(correo, { fetchFn = fetch, apiKey, from, emailFelipe, idempotencyKey, timeoutMs = 8000, sinFoto = false } = {}) {
  if (!apiKey) throw new Error("falta RESEND_API_KEY");
  const cuerpo = cuerpoResend(correo, { from, emailFelipe, sinFoto });
  const headers = { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchFn(RESEND_URL, { method: "POST", headers, body: JSON.stringify(cuerpo), signal: ctl.signal });
    // 409 con Idempotency-Key = ese mismo correo ya salió (navegador + webhook): no es error.
    if (r.status === 409 && idempotencyKey) return { duplicado: true };
    // Si Resend rechaza el correo con la foto adjunta, sale igual con la foto enlazada: nunca se pierde el correo.
    if (!r.ok && !sinFoto && cuerpo.attachments && (r.status === 400 || r.status === 413 || r.status === 422)) {
      console.error("correos: Resend rechazó la foto adjunta (" + r.status + "); se envía con la foto enlazada");
      return await enviarResend(correo, { fetchFn, apiKey, from, emailFelipe, idempotencyKey: idempotencyKey ? idempotencyKey + "-sf" : undefined, timeoutMs, sinFoto: true });
    }
    if (!r.ok) {
      let detalle = "";
      try { detalle = (await r.text()).slice(0, 300); } catch { /* nada */ }
      throw new Error(`Resend ${r.status}: ${detalle}`);
    }
    let id = null;
    try { id = (await r.json()).id || null; } catch { /* nada */ }
    return { id };
  } finally {
    clearTimeout(t);
  }
}

let avisoConfig = false;
function configEnvio(env) {
  const from = env.RESEND_FROM || FROM_DEFECTO;
  const emailFelipe = env.EMAIL_FELIPE || EMAIL_FELIPE_DEFECTO;
  if ((!env.RESEND_FROM || !env.EMAIL_FELIPE) && !avisoConfig) {
    avisoConfig = true;
    console.warn("correos: falta RESEND_FROM o EMAIL_FELIPE en Netlify; se usan los valores por defecto.");
  }
  return { apiKey: env.RESEND_API_KEY, from, emailFelipe };
}

/**
 * Construye y envía todos los correos de un tipo. Cada correo es independiente:
 * si uno falla, el otro igual sale. Devuelve { cliente, felipe } con
 * { ok, error? } para cada uno. En RESEND_DRY_RUN=1 no llama a Resend y
 * devuelve en cada rol { ok:true, dryRun:true, correo:<cuerpo para Resend> }.
 */
export async function enviarCorreos(tipo, datos, deps = {}) {
  const env = deps.env || process.env;
  const { apiKey, from, emailFelipe } = configEnvio(env);
  const correos = construirCorreos(tipo, datos, {
    now: deps.now,
    pagoConfirmado: deps.pagoConfirmado,
    urlAprobar: deps.urlAprobar,
    comprobante: deps.comprobante,
    blackFriday: configBlackFriday(env)
  });
  const clave = tipo === "pedido" ? `pedido-${datos.ref}` : deps.clave || null;
  const salida = {};
  if (esDryRun(env)) {
    for (const c of correos) salida[c.rol] = { ok: true, dryRun: true, correo: cuerpoResend(c, { from, emailFelipe }) };
    return salida;
  }
  await Promise.all(
    correos.map(async (c) => {
      try {
        await enviarResend(c, {
          fetchFn: deps.fetchFn || fetch,
          apiKey, from, emailFelipe,
          idempotencyKey: clave ? `${clave}-${c.rol}` : undefined
        });
        salida[c.rol] = { ok: true };
      } catch (e) {
        console.error(`correos: fallo ${tipo}/${c.rol}:`, e && e.message);
        salida[c.rol] = { ok: false, error: String((e && e.message) || e).slice(0, 120) };
      }
    })
  );
  return salida;
}

// ───────────────────── límite de abuso (IP, destinatario y global) ─────────────────────
//  En memoria por instancia + (si se inyecta `store`, p. ej. Netlify Blobs)
//  contador compartido entre instancias. Si el almacén falla, se abre el
//  paso (el correo de un pedido real vale más que el riesgo de un spam puntual).

const memoria = new Map();
export function _reiniciarLimites() { memoria.clear(); }

async function contar(clave, ventanaMs, store, ahora) {
  const r = memoria.get(clave);
  let n = 1, t0 = ahora;
  if (r && ahora - r.t0 < ventanaMs) { n = r.n + 1; t0 = r.t0; }
  memoria.set(clave, { n, t0 });
  if (store) {
    try {
      const k = "rl-" + clave.replace(/[^A-Za-z0-9@._-]/g, "_").slice(0, 150);
      const g = await store.get(k, { type: "json" }).catch(() => null);
      let gn = 1, gt0 = ahora;
      if (g && ahora - g.t0 < ventanaMs) { gn = g.n + 1; gt0 = g.t0; }
      await store.setJSON(k, { n: gn, t0: gt0 });
      n = Math.max(n, gn);
    } catch { /* abre el paso */ }
  }
  return n;
}

//  Por hora. "global" es el techo de toda la tienda: si alguien reparte el
//  abuso entre muchas IP, igual se corta. Holgado para el tráfico real.
export const LIMITES = {
  pedido: { ip: 12, destinatario: 4, global: 60, ventanaMs: 60 * 60 * 1000 },
  club: { ip: 6, destinatario: 2, global: 150, ventanaMs: 60 * 60 * 1000 },
  vip: { ip: 8, destinatario: 3, global: 200, ventanaMs: 60 * 60 * 1000 },
  vipVerificar: { ip: 40, destinatario: 40, global: 2000, ventanaMs: 60 * 60 * 1000 },
  // ventas-registrar (pedidos por WhatsApp a Supabase)
  venta: { ip: 12, destinatario: 6, global: 150, ventanaMs: 60 * 60 * 1000 },
  // transferencia.js (comprobantes de pago por llave)
  transferencia: { ip: 8, destinatario: 5, global: 60, ventanaMs: 60 * 60 * 1000 },
  // opiniones.js (opiniones de compradores)
  opinion: { ip: 6, destinatario: 4, global: 40, ventanaMs: 60 * 60 * 1000 },
  // datos-envio.js (el cliente llena sus datos). "destinatario" es el pedido.
  datosEnvio: { ip: 40, destinatario: 20, global: 400, ventanaMs: 60 * 60 * 1000 },
  // app-ventas: correo con la foto de la guía. "destinatario" es el pedido.
  appGuia: { ip: 60, destinatario: 12, global: 150, ventanaMs: 60 * 60 * 1000 },
  // app-ventas: pedir código y escribirlo. El tope por código (5 intentos) lo cuida la base.
  appEntrar: { ip: 10, destinatario: 8, global: 200, ventanaMs: 60 * 60 * 1000 },
  appVerificar: { ip: 30, destinatario: 30, global: 2000, ventanaMs: 60 * 60 * 1000 }
};

/** true = permitido. */
export async function dentroDelLimite(tipo, ip, email, { store, ahora = Date.now() } = {}) {
  const L = LIMITES[tipo];
  const nIp = await contar(`${tipo}:ip:${ip || "desconocida"}`, L.ventanaMs, store, ahora);
  if (nIp > L.ip) return false;
  const nDest = await contar(`${tipo}:dest:${String(email).toLowerCase()}`, L.ventanaMs, store, ahora);
  if (nDest > L.destinatario) return false;
  const nGlobal = await contar(`${tipo}:global`, L.ventanaMs, store, ahora);
  return nGlobal <= L.global;
}

// ───────────────────── lógica HTTP (sin depender de Netlify) ─────────────────────

export function cabeceras(origen) {
  const h = {
    "Content-Type": "application/json",
    "Vary": "Origin",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  };
  // CORS exacto: solo se devuelve Allow-Origin a los dos orígenes del sitio.
  if (ORIGENES_OK.includes(origen)) {
    h["Access-Control-Allow-Origin"] = origen;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type";
    h["Access-Control-Max-Age"] = "600";
  }
  return h;
}

const completo = (p) => !!(p && p.fullName && p.email && Array.isArray(p.cart) && p.cart.length);

/**
 * @param {{metodo:string, origen:string, ip:string, cuerpo:string}} req
 * @param {{env?, fetchFn?, store?, ahora?, now?, buscarPedido?: (ref)=>Promise<object|null>}} deps
 * @returns {{status:number, headers:object, body:object|null}}
 */
export async function procesarSolicitud(req, deps = {}) {
  const h = cabeceras(req.origen);
  const resp = (status, body) => ({ status, headers: h, body });
  if (req.metodo === "OPTIONS") return ORIGENES_OK.includes(req.origen) ? { status: 204, headers: h, body: null } : resp(403, { ok: false, error: "origen-no-permitido" });
  if (req.metodo !== "POST") return resp(405, { ok: false, error: "metodo-no-permitido" });
  if (!ORIGENES_OK.includes(req.origen)) return resp(403, { ok: false, error: "origen-no-permitido" });

  const env = deps.env || process.env;
  const dry = esDryRun(env);
  if (!env.RESEND_API_KEY && !dry) {
    console.error("enviar-correo: falta RESEND_API_KEY en Netlify (Site configuration > Environment variables).");
    return resp(503, { ok: false, error: "sin-clave" });
  }

  const texto = typeof req.cuerpo === "string" ? req.cuerpo : "";
  if (Buffer.byteLength(texto, "utf8") > MAX_BODY) return resp(413, { ok: false, error: "cuerpo-muy-grande" });
  let json;
  try { json = JSON.parse(texto); } catch { return resp(400, { ok: false, error: "json-invalido" }); }
  if (!esObjeto(json)) return resp(400, { ok: false, error: "json-invalido" });
  const extra = desconocidos(json, ["tipo", "datos"]);
  if (extra.length) return resp(400, { ok: false, error: "campos-no-permitidos" });
  if (!TIPOS.includes(json.tipo)) return resp(400, { ok: false, error: "tipo-no-permitido" });

  const v = json.tipo === "pedido" ? validarPedido(json.datos) : validarClub(json.datos);
  if (!v.ok) return resp(400, { ok: false, error: "datos-invalidos", detalle: v.errores });
  let datos = v.datos;

  if (json.tipo === "pedido") {
    // Si save-pending/wompi-sign ya guardaron ese pedido (pago por Wompi), el
    // correo del comprador debe coincidir y los montos salen de ESE registro.
    let guardado = null;
    if (deps.buscarPedido) {
      try { guardado = await deps.buscarPedido(datos.ref); } catch { guardado = null; }
    }
    if (guardado && guardado.email && String(guardado.email).trim().toLowerCase() !== datos.email.toLowerCase()) {
      return resp(403, { ok: false, error: "pedido-no-coincide" });
    }
    if (guardado && guardado._serverPriced && completo(guardado)) {
      datos = limpiarPedido({ ...guardado, ref: datos.ref });
    } else {
      let vipValido = false;
      let circuloValido = false;
      const esVipCod = RE_CODIGO_VIP.test(datos.discountCode || "");
      const esCirculoCod = RE_CODIGO_CIRCULO.test(datos.discountCode || "");
      const esClubCod = RE_CODIGO.test(datos.discountCode || "");
      let clubValido = false;
      if ((esVipCod || esCirculoCod || esClubCod) && deps.verificarVip) {
        let ok = false;
        try { ok = (await deps.verificarVip(datos.discountCode)) === "valido"; } catch { ok = false; }
        vipValido = esVipCod && ok;
        circuloValido = esCirculoCod && ok;
        clubValido = esClubCod && ok;
      }
      const rc = recalcularPedido(datos, env, { vipValido, circuloValido, clubValido });
      if (!rc.ok) return resp(400, { ok: false, error: rc.error });
      datos = rc.datos;
    }
  }

  if (!(await dentroDelLimite(json.tipo, req.ip, datos.email, { store: deps.store, ahora: deps.ahora }))) {
    return resp(429, { ok: false, error: "demasiados-envios" });
  }

  const r = await enviarCorreos(json.tipo, datos, { env, fetchFn: deps.fetchFn, now: deps.now });
  // El correo que el cliente espera es obligatorio; el aviso a Felipe es "mejor esfuerzo".
  const ok = r.cliente && r.cliente.ok;
  const body = { ok: !!ok, cliente: !!(r.cliente && r.cliente.ok), felipe: !!(r.felipe && r.felipe.ok) };
  if (dry) {
    body.dryRun = true;
    body.correos = [r.felipe, r.cliente].filter(Boolean).map((x) => x.correo);
  }
  return resp(ok ? 200 : 502, body);
}
