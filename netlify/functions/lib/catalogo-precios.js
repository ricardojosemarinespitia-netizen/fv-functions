// ============================================================
//  catalogo-precios  ·  REGLAS DE PRECIO DEL SERVIDOR (a mano)
// ------------------------------------------------------------
//  Los precios de LISTA vienen de lib/catalogo-datos.js, que se
//  regenera con `node generar-catalogo.mjs` desde products.js.
//  Este archivo NO se regenera: aqui viven las reglas (Black Friday,
//  envio, codigo del Club) para que regenerar el catalogo no las borre.
//
//  Por que existe: el navegador manda el carrito, y el navegador es
//  territorio enemigo. El precio que llega en el body de la peticion
//  es una AFIRMACION del cliente, no un dato. El servidor firma la
//  transaccion de Wompi sobre el precio calculado AQUI.
// ============================================================
import { CATALOGO } from "./catalogo-datos.js";

export { CATALOGO };

// ── BLACK FRIDAY ────────────────────────────────────────────
//  Espejo EXACTO de window.FV_BF / fvPrecioFinal() en products.js.
//  Si cambias el % aqui, cambialo alli (y al reves). Las pruebas
//  (pruebas/precios.test.mjs) fallan si no coinciden.
//
//  Variables de entorno en Netlify (opcionales):
//    BLACK_FRIDAY_ACTIVO = "1" | "0"    sin definir -> BF_ACTIVO_POR_DEFECTO
//    BLACK_FRIDAY_DESDE  = ISO 8601     sin definir -> BF_DESDE (inicio automatico)
//    BLACK_FRIDAY_HASTA  = ISO 8601     sin definir -> BF_HASTA (null = sin fin)
//  El % NO va por variable a proposito: tiene que ser el mismo numero
//  que products.js, y una variable olvidada en Netlify lo romperia.
//  La HORA la decide el reloj del SERVIDOR (Date.now() de Netlify), nunca el
//  del navegador: antes de BF_DESDE se cobra precio de lista.
export const PCT_BLACK_FRIDAY = 15;
export const BF_ACTIVO_POR_DEFECTO = true;
// Activo desde el 26-nov-2026 (orden de Ricardo), hora de Colombia. MISMO valor que
// FV_BF.desde en products.js (las pruebas lo comparan).
export const BF_DESDE = "2026-11-26T00:00:00-05:00";
export const BF_HASTA = "2026-11-30T01:00:00-05:00"; // fin ordenado por Ricardo; MISMO valor que FV_BF.hasta
export const BF_ACUMULA_CODIGO = false;  // regla de Ricardo: nunca se acumulan descuentos

const SI = ["1", "true", "si", "sí", "on", "yes"];

export function configBlackFriday(env = (typeof process !== "undefined" ? process.env : {}), ahora = Date.now()) {
  env = env || {};
  const v = String(env.BLACK_FRIDAY_ACTIVO == null ? "" : env.BLACK_FRIDAY_ACTIVO).trim().toLowerCase();
  const encendido = v === "" ? BF_ACTIVO_POR_DEFECTO : SI.includes(v);
  let activo = encendido;
  const desde = env.BLACK_FRIDAY_DESDE || BF_DESDE;
  const hasta = env.BLACK_FRIDAY_HASTA || BF_HASTA;
  if (activo && desde) {
    const t = Date.parse(desde);
    if (!Number.isNaN(t) && ahora < t) activo = false;
  }
  if (activo && hasta) {
    const t = Date.parse(hasta);
    if (!Number.isNaN(t) && ahora >= t) activo = false;
  }
  return { activo, pct: activo ? PCT_BLACK_FRIDAY : 0, acumulaCodigo: BF_ACUMULA_CODIGO, desde: desde || null, hasta: hasta || null, encendido };
}

// ── CODIGO VIP (FV20) ───────────────────────────────────────
//  20 % sobre el precio de LISTA de todo el pedido. Reemplaza a Black
//  Friday y al codigo del Club (nunca se acumulan). Un solo uso: se marca
//  usado solo cuando Wompi aprueba (wompi-webhook). Ver lib/vip.js.
export const RE_CODIGO_VIP = /^FV20-[A-Z0-9]{7}$/;
export const PCT_VIP = 0.20;

// ── CODIGO DEL CIRCULO (FV10) ───────────────────────────────
//  10 % sobre el precio de LISTA, un solo uso, uno por correo. Lo entrega la
//  ventana del Circulo (el 20 % queda solo para /vip). Durante Black Friday
//  el 15 % publico ya es mejor: el codigo se acepta pero no cambia el precio
//  y no se gasta. Se verifica en Supabase igual que el FV20.
export const RE_CODIGO_CIRCULO = /^FV10-[A-Z0-9]{7}$/;
export const PCT_CIRCULO = 0.10;

// ── TRANSFERENCIA DIRECTA ───────────────────────────────────
//  4 % sobre las piezas (no sobre el envio) si paga por llave Bre-B. Igual que
//  FV_TRANSF en products.js. SI se suma al 10 % de primera compra (FV10): el 4 %
//  va sobre lo que queda (orden de Ricardo, 24-dic-2026). No se suma a FV20,
//  FV15 ni Black Friday.
export const PCT_TRANSFERENCIA = 4;

// Precio final de UNA unidad. Misma formula que products.js:
//   final = Math.round(lista * (100 - pct) / 1000) * 10
// -> COP entero, multiplo de 10. Con precios multiplos de $1.000 y pct 15
//    es exacto (lista x 0,85).
export function precioFinal(lista, pct) {
  lista = Math.round(Number(lista) || 0);
  if (!(pct > 0) || lista <= 0) return lista;
  return Math.round(lista * (100 - pct) / 1000) * 10;
}

// Envio por VOLUMEN (30-dic-2026): cada pieza tiene un tamano (0 pequena,
// 1 mediana, 2 grande, 3 extragrande). Se cobra completa la mas grande y un
// valor menor por cada pieza adicional. Bucaramanga metropolitana: gratis.
// Pieza nueva: agregar su id aqui Y en products.js de la web (window.FV_ENVIO); sin id cuenta como grande.
export const ENVIO={
  tarifa:[20000,30000,45000,85000],
  extra:[5000,12000,20000,85000],
  piezas:[
    // PEQUEÑA
    "lampara-caribe-brisa lampara-caribe-coral mini-lampara-caribe-marea florero-triptico florero-diptico mini-florero micro-vaso vaso-florero vaso-ondas mini-vaso-ondas solitario-circular solitario-guitarra solitario-teja porta-plantas-individual plato-postre plato-ensalada portavasos-cuadrados candelabro-arco candelabro-manta",
    // MEDIANA
    "lampara-caribe-marea aplique-caribe-marea bandeja-maxi-rect-ondas bandeja-hoja-midi-relieve centro-mesa-redondo-mosaico florero-alto-irregular florero-irregular-boca-ancha porta-plantas-doble porta-plantas-triple porta-matera porta-pasabocas-doble plato-cena pedestal-repostero centro-mesa-huella",
    // GRANDE
    "bandeja-hoja-maxi-irregular bandeja-hoja-jaspeada-xl centro-mesa-ovalado-franjas centro-mesa-ovalado-mosaico centro-mesa-conico-mosaico centro-mesa-conico-degrade centro-mesa-ovalado-hojas centro-mesa-conico-hojas centro-mesa-cuadrado-mosaico centro-mesa-ovalado-liso centro-mesa-conico-franjas centro-mesa-conico centro-mesa-marea centro-mesa-folia bandeja-vetas bandeja-folia-hoja centro-mesa-huella-xl batea-pliegues bandeja-folia-hoja-xl centro-mesa-esfera",
    // EXTRAGRANDE
    "lampara-triada"
  ]
};
export function tamanoPieza(id){for(var t=0;t<4;t++)if((" "+ENVIO.piezas[t]+" ").indexOf(" "+id+" ")>=0)return t;return 2}
export function calcularEnvio(items, metodo) {
  if(metodo==="bucaramanga")return 0;
  var mayor=-1,suma=0;
  (items||[]).forEach(function(i){
    var q=Math.floor(Number(i&&i.qty));if(!(q>=1))q=1;if(q>20)q=20;
    var t=tamanoPieza(i&&i.id);if(t>mayor)mayor=t;suma+=ENVIO.extra[t]*q;
  });
  return mayor<0?0:suma-ENVIO.extra[mayor]+ENVIO.tarifa[mayor];
}

// Formato del codigo del Club: FV15-XXXXXXX (15% sobre el subtotal).
export const RE_CODIGO = /^FV15-[A-Z0-9]{7}$/;
export const PCT_DESCUENTO = 0.15;

/**
 * Recalcula el total del pedido SOLO con datos del servidor.
 * @param {Array<{id:string, qty:number}>} items  ids y cantidades que manda el navegador
 * @param {string} metodoEntrega  "bucaramanga" | "domicilio"
 * @param {boolean} descuentoValido  true si el codigo del Club (FV15) se verifico
 * @param {{activo:boolean,pct:number,acumulaCodigo:boolean}} [bf]  config de Black Friday
 * @param {{vip?:boolean, circulo?:boolean}} [opts]  vip:true si un codigo FV20 se verifico (valido y sin usar);
 *        circulo:true si un codigo FV10 se verifico (valido y sin usar)
 * @returns {{subtotalLista:number, descuentoBF:number, subtotal:number, descuento:number,
 *            envio:number, total:number, lineas:Array, desconocidos:Array, blackFriday:object,
 *            tipoDescuento:"ninguno"|"bf"|"club"|"circulo"|"vip", codigoIgualQueBF:boolean,
 *            codigoMenorQueBF:boolean}}
 *
 *  UN SOLO DESCUENTO POR PEDIDO (regla de Ricardo):
 *   - FV20 valido          -> precios de lista, descuento = 20 % del subtotal de lista
 *   - FV15 valido sin BF   -> precios de lista, descuento = 15 % del subtotal
 *   - FV15 valido con BF   -> precios BF, descuento 0 (mismo 15 %: el codigo NO se gasta)
 *   - FV10 valido sin BF   -> precios de lista, descuento = 10 % del subtotal
 *   - FV10 valido con BF   -> precios BF, descuento 0 (el 15 % publico es mejor: el codigo NO se gasta)
 *   - sin codigo           -> precios BF si la campana esta activa, si no lista
 *  envio = por volumen de las piezas (calcularEnvio); total = subtotal - descuento + envio
 *  subtotalLista / descuentoBF son informativos (subtotalLista - descuentoBF = subtotal).
 */
export function recalcularTotal(items, metodoEntrega, descuentoValido, bf = configBlackFriday(), opts = {}) {
  const vip = !!(opts && opts.vip);
  const circulo = !vip && !!(opts && opts.circulo);
  const pct = !vip && bf && bf.activo ? bf.pct : 0;
  const lineas = [];
  const desconocidos = [];
  let subtotalLista = 0;
  let subtotal = 0;

  for (const it of Array.isArray(items) ? items : []) {
    const id = it && it.id;
    const pieza = id ? CATALOGO[id] : null;
    if (!pieza) { desconocidos.push(String(id)); continue; }
    // Cantidad: entero, minimo 1, tope 20 para que nadie desborde el monto.
    let qty = Math.floor(Number(it.qty));
    if (!Number.isFinite(qty) || qty < 1) qty = 1;
    if (qty > 20) qty = 20;
    const final = precioFinal(pieza.precio, pct);
    subtotalLista += pieza.precio * qty;
    subtotal += final * qty;
    // "precio" = lo que se cobra por unidad (save-pending lo pone en cart[].price).
    lineas.push({ id, qty, precio: final, precioLista: pieza.precio, sku: pieza.sku, nombre: pieza.nombre });
  }

  const codigoIgualQueBF = !vip && !circulo && !!descuentoValido && pct > 0 && !!bf && bf.acumulaCodigo === false;
  const codigoAplica = !vip && !circulo && !!descuentoValido && !codigoIgualQueBF;
  // FV10: con Black Friday activo (pct > 0) el 15 % publico ya es mayor: no resta nada.
  const codigoMenorQueBF = circulo && pct > 0;
  const circuloAplica = circulo && !codigoMenorQueBF;
  const transfAplica = !!(opts && opts.transferencia) && !vip && !codigoAplica && !(pct > 0);
  const descuentoCodigo = vip ? Math.round(subtotal * PCT_VIP)
    : circuloAplica ? Math.round(subtotal * PCT_CIRCULO)
    : codigoAplica ? Math.round(subtotal * PCT_DESCUENTO) : 0;
  const descuentoTransf = transfAplica ? Math.round((subtotal - descuentoCodigo) * PCT_TRANSFERENCIA / 100) : 0;
  const descuento = descuentoCodigo + descuentoTransf;
  const tipoDescuento = vip ? "vip" : circuloAplica ? "circulo" : codigoAplica ? "club" : pct > 0 ? "bf" : transfAplica ? "transferencia" : "ninguno";
  const subtotalConDescuento = subtotal - descuento;
  const envio = calcularEnvio(lineas, metodoEntrega === "bucaramanga" ? "bucaramanga" : "domicilio");
  const total = subtotalConDescuento + envio;

  return {
    subtotalLista,
    descuentoBF: subtotalLista - subtotal,
    subtotal,
    descuento,
    descuentoTransf,
    envio,
    total,
    lineas,
    desconocidos,
    blackFriday: { activo: pct > 0, pct, acumulaCodigo: bf ? bf.acumulaCodigo : true, campanaActiva: !!(bf && bf.activo) },
    tipoDescuento,
    codigoIgualQueBF,
    codigoMenorQueBF
  };
}

/**
 * Carrito del pedido = lo que se firmó (piezas, cantidades y precios del servidor).
 * Del navegador solo se toma el color y el nombre; una pieza que no se firmó no entra.
 */
export function carritoFirmado(cart, lineas) {
  const libres = Array.isArray(cart) ? cart.filter((i) => i && typeof i === "object") : [];
  return lineas.map((l) => {
    let k = libres.findIndex((i) => String(i.id) === String(l.id) && Number(i.qty) === l.qty);
    if (k < 0) k = libres.findIndex((i) => String(i.id) === String(l.id));
    const i = k < 0 ? {} : libres.splice(k, 1)[0];
    return { ...i, id: l.id, qty: l.qty, price: l.precio, precioLista: l.precioLista != null ? l.precioLista : l.precio, sku: l.sku || i.sku, name: i.name || l.nombre };
  });
}

const llanoCiudad = (v) => String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(",")[0].trim();
/** El envío gratis es solo para la zona metropolitana. Sin ciudad escrita no se puede juzgar. */
export function fueraDeZona(metodo, ciudad) {
  const c = llanoCiudad(ciudad);
  return metodo === "bucaramanga" && !!c && !/^(bucaramanga|floridablanca|(san juan de )?giron|piedecuesta)$/.test(c);
}
