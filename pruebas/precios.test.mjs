// ============================================================
//  Pruebas cliente = servidor (Black Friday, envio, codigo del Club)
//  Uso (desde fv-functions):  node pruebas/precios.test.mjs [ruta/products.js] [ruta/sitio]
//  Sin dependencias: node:assert + node:vm.
//  CLIENTE: products.js real (fvPrecio, fvNormalizarCarrito, fvTotalesCarrito)
//           y fvEnvio() (tarifas por volumen).
//  SERVIDOR: recalcularTotal() de lib/catalogo-precios.js (lo que firma wompi-sign).
// ============================================================
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recalcularTotal, configBlackFriday, precioFinal, PCT_BLACK_FRIDAY, BF_ACUMULA_CODIGO, BF_DESDE, CATALOGO } from "../netlify/functions/lib/catalogo-precios.js";
import { FV_BF_SITIO } from "../netlify/functions/lib/catalogo-datos.js";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const SITIO = process.argv[3] || path.resolve(AQUI, "..", "..", "..");
const PRODUCTS_JS = process.argv[2] || path.join(SITIO, "products.js");

// Relojes simulados: ON = viernes 27-nov-2026 01:00:00 (UTC-5) exacto;
// PRE = un segundo antes (00:59:59). El cliente usa Date.now() del navegador
// y el servidor el suyo: aqui se fuerzan los dos al mismo instante.
const ON = Date.parse(BF_DESDE);
const PRE = ON - 1000;

// ---------- CLIENTE ----------
function cargarCliente(bfOverride, ahora = ON) {
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [ahora])); }
    static now() { return ahora; }
  }
  const ctx = { console, Date: FakeDate };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(PRODUCTS_JS, "utf8") + "\n;globalThis.PRODUCTS=PRODUCTS;", ctx);
  if (bfOverride) Object.assign(ctx.FV_BF, bfOverride);
  return ctx;
}
// fvResumen() de products.js: lo que usan customer-info.html y checkout.html.
function totalCliente(c, cart, metodo, codigo) {
  cart = c.fvNormalizarCarrito(JSON.parse(JSON.stringify(cart)));
  const cod = codigo === "vip" ? { code: "FV20-AB3CD7E", tipo: "vip" } : codigo === "circulo" ? { code: "FV10-AB3CD7E", tipo: "circulo" } : codigo ? { code: "FV15-ABC1234", tipo: "club" } : null;
  const r = c.fvResumen(cart, metodo, cod);
  return { subtotalLista: r.subtotalLista, descuentoBF: r.descuentoBF, subtotal: r.subtotal, descuento: r.descuento, envio: r.envio, total: r.total, codigoPago: r.codigoPago ? "si" : "no" };
}
function totalServidor(cart, metodo, codigo, bf) {
  const r = recalcularTotal(cart.map((i) => ({ id: i.id, qty: i.qty })), metodo, codigo === true || codigo === "club", bf, { vip: codigo === "vip", circulo: codigo === "circulo" });
  assert.deepEqual(r.desconocidos, [], "piezas desconocidas en el servidor: " + r.desconocidos);
  return { subtotalLista: r.subtotalLista, descuentoBF: r.descuentoBF, subtotal: r.subtotal, descuento: r.descuento, envio: r.envio, total: r.total, codigoPago: r.descuento > 0 && codigo ? "si" : "no" };
}

let n = 0;
const filas = [];
// modo: "on" (BF activo, 01:00:00), "pre" (00:59:59), "off" (apagado a mano)
function caso(nombre, cart, metodo, codigo, modo = "on") {
  const ahora = modo === "pre" ? PRE : ON;
  const c = cargarCliente(modo === "off" ? { activo: false } : null, ahora);
  const bf = configBlackFriday(modo === "off" ? { BLACK_FRIDAY_ACTIVO: "0" } : {}, ahora);
  const cli = totalCliente(c, cart, metodo, codigo === true ? "club" : codigo);
  const srv = totalServidor(cart, metodo, codigo, bf);
  assert.deepEqual(cli, srv, nombre + ": cliente != servidor\n cli " + JSON.stringify(cli) + "\n srv " + JSON.stringify(srv));
  assert.ok(Number.isInteger(srv.total), "monto no entero");
  n++;
  filas.push({ caso: nombre, modo, entrega: metodo, codigo: codigo === "vip" ? "FV20" : codigo === "circulo" ? "FV10" : codigo ? "FV15" : "-", lista: srv.subtotalLista, ahorroBF: srv.descuentoBF, subtotal: srv.subtotal, descCodigo: srv.descuento, envio: srv.envio, total: srv.total, gasta: srv.codigoPago });
  return srv;
}

// 0. Paridad de configuracion y catalogo
assert.equal(FV_BF_SITIO.pct, PCT_BLACK_FRIDAY, "products.js y el servidor tienen distinto %");
assert.equal(FV_BF_SITIO.acumulaCodigo, BF_ACUMULA_CODIGO, "acumulaCodigo distinto");
assert.equal(Date.parse(FV_BF_SITIO.desde), Date.parse(BF_DESDE), "products.js y el servidor tienen distinta hora de inicio");
{
  const sitio = cargarCliente(null, ON);
  assert.equal(Date.parse(sitio.FV_BF.desde), ON, "FV_BF.desde no es el 27-nov 01:00 (UTC-5)");
}
{
  const c = cargarCliente();
  assert.equal(c.PRODUCTS.length, Object.keys(CATALOGO).length, "catalogo del servidor desactualizado: corre node generar-catalogo.mjs");
  for (const p of c.PRODUCTS) {
    assert.ok(CATALOGO[p.id], "falta en servidor: " + p.id);
    assert.equal(CATALOGO[p.id].precio, p.price, "precio de lista distinto: " + p.id);
    const f = c.fvPrecio(p).final;
    assert.equal(f, precioFinal(p.price, 15), "precio final distinto: " + p.id);
    assert.equal(f % 10, 0, "no es multiplo de 10: " + p.id);
    assert.equal(f, p.price * 0.85, "redondeo movio el precio: " + p.id);
  }
  n++;
}

const P = (id, qty = 1) => ({ key: id + "::x", id, qty, price: CATALOGO[id].precio, name: id, color: "x" });

// 1. Una pieza
caso("1 pieza (Lampara Caribe Brisa)", [P("lampara-caribe-brisa")], "domicilio", false);
// 2. Varias piezas y cantidades
caso("varias piezas", [P("lampara-caribe-brisa", 2), P("plato-postre", 6), P("candelabro-arco", 3)], "domicilio", false);
caso("pieza cara (Triada)", [P("lampara-triada")], "domicilio", false);
// 3. Con y sin codigo del Club
caso("con codigo, BF on (mismo 15 %, no se gasta)", [P("lampara-caribe-brisa")], "domicilio", true);
caso("con codigo, BF off (si resta 15 %)", [P("lampara-caribe-brisa")], "domicilio", true, "off");
caso("sin codigo, BF off", [P("lampara-caribe-brisa")], "domicilio", false, "off");
// 4. Bucaramanga gratis
caso("Bucaramanga gratis", [P("centro-mesa-marea", 2)], "bucaramanga", false);
caso("Bucaramanga gratis + codigo BF off", [P("centro-mesa-marea")], "bucaramanga", true, "off");

// 5. Envio por VOLUMEN: valores exactos, y cliente = servidor pieza por pieza.
{
  const { calcularEnvio, ENVIO, tamanoPieza } = await import("../netlify/functions/lib/catalogo-precios.js");
  const c = cargarCliente();
  assert.deepEqual(JSON.parse(JSON.stringify(c.FV_ENVIO)), ENVIO, "tarifas distintas entre web y servidor");
  const ids = ENVIO.piezas.join(" ").split(" ");
  assert.equal(new Set(ids).size, ids.length, "pieza repetida en dos tamanos");
  assert.deepEqual([...ids].sort(), Object.keys(CATALOGO).sort(), "hay piezas sin tamano o de mas");
  for (const id of ids) for (const q of [1, 2, 7, 25]) for (const m of ["domicilio", "bucaramanga"])
    assert.equal(c.fvEnvio([{ id, qty: q }], m), calcularEnvio([{ id, qty: q }], m), id);
  const E = (...l) => calcularEnvio(l.map(([id, qty]) => ({ id, qty })), "domicilio");
  assert.equal(E(["micro-vaso", 1]), 20000);
  assert.equal(E(["florero-irregular-boca-ancha", 1]), 30000);
  assert.equal(E(["centro-mesa-marea", 1]), 45000);
  assert.equal(E(["lampara-triada", 1]), 85000);
  assert.equal(E(["lampara-triada", 2]), 170000);
  assert.equal(E(["centro-mesa-marea", 3]), 85000);
  assert.equal(E(["micro-vaso", 2], ["centro-mesa-marea", 1], ["florero-irregular-boca-ancha", 1]), 67000);
  assert.equal(E(["lampara-triada", 1], ["micro-vaso", 1]), 90000);
  assert.equal(E(["pieza-nueva-sin-tamano", 1]), 45000);
  assert.equal(tamanoPieza("folia"), tamanoPieza("folia"));
  assert.equal(calcularEnvio([], "domicilio"), 0);
  assert.equal(calcularEnvio([{ id: "lampara-triada", qty: 3 }], "bucaramanga"), 0);
  // El descuento no cambia el envio.
  const r = caso("codigo no cambia el envio", [P("lampara-triada")], "domicilio", "circulo", "off");
  assert.equal(r.envio, 85000); assert.equal(r.total, 1970000 * 0.9 + 85000);
  n++;
}

// 6. Migracion de carritos viejos (solo traian price = lista)
{
  const c = cargarCliente();
  const viejo = [{ key: "a::x", id: "lampara-caribe-brisa", qty: 2, price: 299000 }, { key: "z::x", id: "pieza-que-ya-no-existe", qty: 1, price: 50000 }];
  const nuevo = c.fvNormalizarCarrito(JSON.parse(JSON.stringify(viejo)));
  assert.equal(nuevo[0].price, 254150); assert.equal(nuevo[0].precioLista, 299000);
  assert.equal(nuevo[1].price, 50000); assert.equal(nuevo[1].precioLista, 50000);
  assert.deepEqual(c.fvNormalizarCarrito(JSON.parse(JSON.stringify(nuevo))), nuevo, "no es idempotente");
  const off = cargarCliente({ activo: false });
  assert.equal(off.fvNormalizarCarrito(JSON.parse(JSON.stringify(nuevo)))[0].price, 299000, "al apagar no vuelve a lista");
  n++;
}
// 7. Fecha de fin e interruptor (cliente y servidor)
{
  const c = cargarCliente({ hasta: "2020-01-01T00:00:00-05:00" });
  assert.equal(c.fvBFActivo(), false);
  assert.equal(configBlackFriday({ BLACK_FRIDAY_HASTA: "2020-01-01T00:00:00-05:00" }).activo, false);
  assert.equal(configBlackFriday({}, ON).activo, true, "a las 01:00:00 debe estar activo");
  assert.equal(configBlackFriday({}, PRE).activo, false, "a las 00:59:59 NO debe estar activo");
  assert.equal(configBlackFriday({ BLACK_FRIDAY_ACTIVO: "0" }, ON).activo, false);
  assert.equal(configBlackFriday({ BLACK_FRIDAY_ACTIVO: "false" }, ON).activo, false);
  // Adelantar / retrasar con un solo valor por lado
  assert.equal(configBlackFriday({ BLACK_FRIDAY_DESDE: "2026-11-25T00:00:00-05:00" }, PRE).activo, true);
  assert.equal(cargarCliente({ desde: "2026-11-25T00:00:00-05:00" }, PRE).fvBFActivo(), true);
  assert.equal(cargarCliente(null, ON).fvBFActivo(), true, "cliente a las 01:00:00");
  assert.equal(cargarCliente(null, PRE).fvBFActivo(), false, "cliente a las 00:59:59");
  n++;
}

// 8. MATRIZ completa: hora (00:59:59 / 01:00:00 / apagado) x codigo (ninguno /
//    FV15 / FV20 / FV10) x entrega (domicilio / Bucaramanga) x carritos que cruzan
//    los tramos de envio. Un solo descuento por pedido; cliente = servidor.
{
  const carritos = {
    "1 Brisa (299k)": [P("lampara-caribe-brisa")],
    "2 porta plantas (216k)": [P("porta-plantas-individual", 2)],
    "Maxi Hoja (310k)": [P("bandeja-hoja-maxi-irregular")],
    "2 solitarios (180k)": [P("solitario-circular", 2)],
    "mixto grande": [P("lampara-caribe-brisa", 2), P("plato-postre", 6), P("candelabro-arco", 3)]
  };
  for (const modo of ["pre", "on", "off"]) for (const codigo of [false, "club", "vip", "circulo"]) for (const metodo of ["domicilio", "bucaramanga"]) for (const [nom, cart] of Object.entries(carritos)) {
    const r = caso("matriz " + nom, cart, metodo, codigo, modo);
    const lista = r.subtotalLista;
    if (codigo === "vip") {
      assert.equal(r.subtotal, lista, "FV20 va sobre lista");
      assert.equal(r.descuentoBF, 0, "FV20 quita Black Friday");
      assert.equal(r.descuento, Math.round(lista * 0.2));
      assert.equal(r.codigoPago, "si");
    } else if (codigo === "circulo" && modo === "on") {
      assert.equal(r.descuento, 0, "FV10 en BF no suma (el 15 % publico es mayor)"); assert.equal(r.codigoPago, "no", "FV10 en BF no se gasta");
      assert.ok(r.descuentoBF > 0, "con FV10 en BF siguen los precios BF");
    } else if (codigo === "circulo") {
      assert.equal(r.descuento, Math.round(lista * 0.10), "FV10 = 10 % sobre lista"); assert.equal(r.codigoPago, "si"); assert.equal(r.descuentoBF, 0);
    } else if (codigo === "club" && modo === "on") {
      assert.equal(r.descuento, 0, "FV15 en BF no suma"); assert.equal(r.codigoPago, "no", "FV15 en BF no se gasta");
    } else if (codigo === "club") {
      assert.equal(r.descuento, Math.round(lista * 0.15)); assert.equal(r.codigoPago, "si");
    } else {
      assert.equal(r.descuento, 0);
      assert.equal(r.descuentoBF > 0, modo === "on", "BF solo desde las 01:00:00");
    }
    if (metodo === "bucaramanga") assert.equal(r.envio, 0);
  }
}

console.table(filas);
console.log("OK: " + n + " pruebas, cliente = servidor en todos los casos.");
