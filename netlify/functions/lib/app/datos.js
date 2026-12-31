// ============================================================
//  lib/app/datos.js  ·  Validación y forma de los datos de la app
// ============================================================
import crypto from "node:crypto";
import { CATALOGO } from "../catalogo-datos.js";
import { PIEZAS } from "./catalogo.js";
import { RE_CORREO } from "./acceso.js";
import { RE_GUIA } from "../rastreo.js";

export const ESTADOS = ["por_verificar", "pagado", "en_produccion", "despachado", "entregado", "cancelado"];
export const VENDIDOS = ["pagado", "en_produccion", "despachado", "entregado"];
export const CANALES = ["web", "whatsapp", "instagram", "feria", "directo", "otro"];
export const MEDIOS = ["bancolombia", "llave", "nequi", "bold", "wompi", "efectivo", "otro"];
export const CATEGORIAS_GASTO = ["infraestructura", "servicios", "materiales", "personal", "marketing", "otros"];
export const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const RE_MES = /^20\d\d-(0[1-9]|1[0-2])$/;
/** Mismo texto que usa la app al despachar. */
export const EN_PERSONA = "Entrega en persona";
const TOPE = 2_000_000_000; // cabe en integer

export class Falta extends Error { constructor(mensaje) { super(mensaje); this.falta = true; } }
const exigir = (ok, mensaje) => { if (!ok) throw new Falta(mensaje); };

export function texto(v, max, nombre, { obligatorio = false, multi = false } = {}) {
  if (v == null || v === "") { exigir(!obligatorio, `Falta ${nombre}.`); return null; }
  exigir(typeof v === "string", `Revisa ${nombre}.`);
  // eslint-disable-next-line no-control-regex
  const t = (multi ? v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g, "") : v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ")).trim();
  exigir(t.length <= max, `${nombre.charAt(0).toUpperCase() + nombre.slice(1)}: es muy largo (máximo ${max} letras).`);
  exigir(t || !obligatorio, `Falta ${nombre}.`);
  return t || null;
}
export function fecha(v) {
  exigir(typeof v === "string" && /^20\d\d-\d\d-\d\d$/.test(v), "Revisa la fecha.");
  const d = new Date(v + "T12:00:00Z");
  exigir(!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v, "Esa fecha no existe.");
  return v;
}
export const uno = (v, lista, nombre) => { exigir(lista.includes(v), `Elige ${nombre}.`); return v; };
export const booleano = (v, nombre) => { exigir(typeof v === "boolean", `Revisa ${nombre}.`); return v; };
export const entero = (v, min, max, nombre) => { exigir(Number.isInteger(v) && v >= min && v <= max, `Revisa ${nombre}.`); return v; };
export function correo(v) {
  const t = texto(v, 120, "el correo");
  exigir(!t || RE_CORREO.test(t), "Ese correo no parece bien escrito.");
  return t && t.toLowerCase();
}
/** Número de guía sin espacios y en mayúsculas. */
export function guia(v) {
  const t = (texto(v, 60, "el número de guía", { obligatorio: true }) || "").replace(/\s+/g, "").toUpperCase();
  exigir(RE_GUIA.test(t) && /\d{4}/.test(t), "Revisa el número de guía: no parece completo.");
  return t;
}

/** Foto de la guía en base64. Se revisa el archivo, no lo que diga el celular: JPEG completo y con medidas normales. */
export const MAX_FOTO = 3 * 1024 * 1024;
export function fotoJpeg(v) {
  exigir(typeof v === "string" && v.length > 0, "Falta la foto de la guía.");
  exigir(v.length <= Math.ceil(MAX_FOTO / 3) * 4, "La foto pesa demasiado. Repítela.");
  const b = v.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v) ? Buffer.from(v, "base64") : Buffer.alloc(0);
  let i = 2, medidas = null;
  if (b.length > 500 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9) {
    while (i + 9 < b.length && b[i] === 0xff) {
      const m = b[i + 1], largo = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xc3) { medidas = [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]; break; }
      if (m === 0xda || largo < 2) break;
      i += 2 + largo;
    }
  }
  exigir(medidas && medidas.every((x) => x >= 200 && x <= 6000), "Esa foto no se puede usar. Repítela.");
  return v;
}
export function uuid(v, nombre) { exigir(typeof v === "string" && RE_UUID.test(v), `Falta ${nombre}.`); return v.toLowerCase(); }
export function porcentaje(v) {
  if (v == null) return 0;
  exigir(typeof v === "number" && v >= 0 && v <= 100, "El descuento va de 0 a 100 %.");
  return Math.round(v * 100) / 100;
}

export function piezas(v) {
  exigir(Array.isArray(v) && v.length >= 1 && v.length <= 30, "Agrega entre 1 y 30 piezas.");
  return v.map((i) => {
    exigir(i && typeof i === "object", "Revisa las piezas.");
    const id = texto(i.producto_id, 80, "la pieza");
    const del = id && Object.hasOwn(CATALOGO, id) ? CATALOGO[id] : null;
    exigir(!id || del, "Esa pieza ya no está en el catálogo.");
    const p = id && Object.hasOwn(PIEZAS, id) ? PIEZAS[id] : null;
    const cantidad = entero(i.cantidad, 1, 999, "la cantidad"), precio = entero(i.precio, 0, 100_000_000, "el precio");
    return {
      producto_id: id, sku: del ? del.sku : null,
      nombre: del ? del.nombre : texto(i.nombre, 120, "el nombre de la pieza", { obligatorio: true }),
      categoria: p ? p.categoria : texto(i.categoria, 40, "la categoría", { obligatorio: true }),
      color: texto(i.color, 60, "el color"), cantidad, precio_unitario: precio, precio_linea: cantidad * precio
    };
  });
}

/** El servidor hace las cuentas; lo que mande la app como total no cuenta. */
export function cuentas(items, pct, envio = 0) {
  const subtotal = items.reduce((s, i) => s + i.precio_linea, 0);
  const descuento = Math.round(subtotal * pct / 100);
  exigir(subtotal <= TOPE, "El valor es demasiado alto.");
  return { subtotal, descuento, total: subtotal - descuento + envio };
}

/** uuid fijo a partir de otro: repetir la misma petición produce las mismas filas. */
export function uuidDe(base, n) {
  const h = crypto.createHash("sha256").update(base + "|" + n).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// ── Fechas en hora de Colombia (UTC-5, sin horario de verano) ──
export const diaCo = (iso) => { const t = Date.parse(iso); return Number.isNaN(t) ? null : new Date(t - 5 * 3600e3).toISOString().slice(0, 10); };
export const mediodia = (dia) => dia + "T12:00:00-05:00";
export const sumarMes = (mes, n) => { const [a, m] = mes.split("-").map(Number); return new Date(Date.UTC(a, m - 1 + n, 1)).toISOString().slice(0, 7); };
export const inicioMes = (mes) => mes + "-01T00:00:00-05:00";

const RANGO = { por_verificar: 0, revisar: 0, pagado: 1, en_produccion: 2, despachado: 3, entregado: 4 };
export const rango = (e) => RANGO[e];
/** Marcas de tiempo que cambian al pasar a `estado`. Volver atrás borra las posteriores. */
export function tiempos(fila, estado, ahoraIso) {
  if (estado === "cancelado") return {};
  const r = RANGO[estado], t = {};
  t.pagado_en = r >= 1 ? fila.pagado_en || ahoraIso : null;
  t.despachado_en = estado === "despachado" ? fila.despachado_en || ahoraIso : r > 3 ? fila.despachado_en || null : null;
  t.entregado_en = r === 4 ? fila.entregado_en || ahoraIso : null;
  // Si vuelve atrás desde despachado, la guía de ese despacho ya no vale (la entrega en persona sí se conserva).
  if (r < 3 && RANGO[fila.estado] >= 3) { t.guia = null; if (fila.transportadora !== EN_PERSONA) t.transportadora = null; }
  return t;
}

export const COLUMNAS = "id,referencia,fecha_pedido,creado_en,cliente_nombre,cliente_telefono,cliente_email,cliente_documento,direccion,ciudad,departamento,canal,medio_pago,estado,subtotal,descuento,descuento_pct,envio,total,notas,transportadora,guia,pagado_en,despachado_en,entregado_en,origen,comprobante_en,items_lote,aviso_despacho,quitado_en";

const sinTildes = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
export const buscable = sinTildes;
const ORIGEN = { app: "app", excel: "excel" };
/** Cédula, NIT, cédula de extranjería o pasaporte: la pide la transportadora. */
export function documento(v, campo = "la cédula", o = {}) {
  const t = texto(v, 20, campo, o);
  if (t && (!/^[A-Za-z0-9 .-]+$/.test(t) || t.replace(/[^A-Za-z0-9]/g, "").length < 5)) throw new Falta(`Revisa ${campo}: parece incompleta.`);
  return t;
}
export const esWeb = (f) => !ORIGEN[f.origen];

export function aItem(i) {
  const p = i.producto_id && Object.hasOwn(PIEZAS, i.producto_id) ? PIEZAS[i.producto_id] : null;
  const color = p && i.color ? Object.keys(p.colores).find((c) => sinTildes(c) === sinTildes(i.color)) : null;
  return { producto_id: i.producto_id || null, nombre: i.nombre, categoria: i.categoria || (p && p.categoria) || "otros", color: i.color || null, cantidad: i.cantidad, precio: i.precio_unitario, imagen: p ? (color && p.colores[color]) || p.imagen : null };
}
export function aPedido(f, items) {
  return {
    id: f.id, referencia: f.referencia, fecha: diaCo(f.fecha_pedido), creado_en: f.creado_en || f.fecha_pedido, cliente: f.cliente_nombre || "Sin nombre",
    celular: f.cliente_telefono || null, correo: f.cliente_email || null, documento: f.cliente_documento || null, direccion: f.direccion || null, ciudad: f.ciudad && f.departamento && !/,/.test(f.ciudad) && !/^bogot/i.test(f.ciudad) ? `${f.ciudad}, ${f.departamento}` : f.ciudad || null,
    canal: f.canal, medio_pago: f.medio_pago, estado: f.estado, subtotal: f.subtotal, descuento: f.descuento, envio: f.envio, total: f.total,
    notas: f.notas || null, transportadora: f.transportadora || null, guia: f.guia || null,
    pagado_en: f.pagado_en || null, despachado_en: f.despachado_en || null, entregado_en: f.entregado_en || null,
    origen: ORIGEN[f.origen] || "web", comprobante: !!f.comprobante_en, items: items.map(aItem)
  };
}
export const aGasto = (g) => ({ id: g.id, fecha: g.fecha, categoria: g.categoria, concepto: g.concepto, valor: g.valor, notas: g.notas || null });
