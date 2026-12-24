// Prueba SIN red del recorrido comprobante -> aprobar -> aviso al cliente.
import assert from "node:assert/strict";
import { procesarTransferencia, extension } from "../netlify/functions/lib/transferencia.js";
import { validarPedido, recalcularPedido, construirCorreos, _reiniciarLimites } from "../netlify/functions/lib/correos.js";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };

const ORIGEN = "https://felipevergel.com", REF = "FV-1788187888658-JG258";
const ENV = { RESEND_API_KEY: "re_falsa", BLACK_FRIDAY_ACTIVO: "false", URL: "https://fn.example" };
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 1)]).toString("base64");
const pedido = (x = {}) => ({ ref: REF, fullName: "Ana <b>Pérez</b>", email: "ana@example.com", phone: "3001234567", docId: "1", address: "Calle 10", city: "Bogotá", department: "Cundinamarca", deliveryMethod: "domicilio", paymentMethod: "whatsapp", formaPago: "transferencia", total: 506880, cart: [{ id: "bandeja-folia-hoja-xl", qty: 1, name: "Folia XL", color: "Ámbar", price: 1 }], ...x });
const almacen = () => { const m = new Map(); return { m, get: async (k) => m.has(k) ? JSON.parse(m.get(k)) : null, setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); } }; };
const resend = (status = 200) => { const f = async (url, i) => { f.l.push({ url, h: i.headers, c: JSON.parse(i.body) }); return { ok: f.s < 300, status: f.s, json: async () => ({ id: "x" }), text: async () => "" }; }; f.l = []; f.s = status; return f; };
const mandar = (d, p = pedido(), b = PNG, o = ORIGEN) => procesarTransferencia({ metodo: "POST", origen: o, ip: "1.1.1.1", tipoContenido: "application/json", cuerpo: JSON.stringify({ pedido: p, comprobante: { nombre: "x.png", base64: b } }) }, d);
const abrir = (d, t, ref = REF) => procesarTransferencia({ metodo: "GET", ref, t }, d);
const aprobar = (d, t, ref = REF) => procesarTransferencia({ metodo: "POST", tipoContenido: "application/x-www-form-urlencoded", cuerpo: new URLSearchParams({ ref, t }).toString() }, d);
const nuevo = (s) => { const store = almacen(); return { store, env: ENV, fetchFn: resend(s) }; };
async function prueba(n, f) { _reiniciarLimites(); try { await f(); console.log("  ok  " + n); } catch (e) { console.error("  FALLA " + n, e); process.exitCode = 1; } }

await prueba("el 4 % sale del servidor y no toca el envío", () => {
  const r = recalcularPedido(validarPedido(pedido()).datos, ENV).datos;
  assert.deepEqual([r.subtotal, r.discountAmount, r.shipping, r.total, r.discountCode, r.avisoTotalNavegador], [480000, 19200, 46080, 506880, "", null]);
});
await prueba("se suma al 10 % de primera compra, no a Black Friday, y sin transferencia no hay 4 %", () => {
  const cod = recalcularPedido(validarPedido(pedido({ discountCode: "FV10-ABCDEFG" })).datos, ENV, { circuloValido: true }).datos;
  assert.deepEqual([cod.discountAmount, cod.discountCode, cod.shipping, cod.total], [65280, "FV10-ABCDEFG", 41472, 456192]);
  assert.equal(recalcularPedido(validarPedido(pedido({ discountCode: "FV20-ABCDEFG" })).datos, ENV, { vipValido: true }).datos.discountAmount, 96000);
  const bf = recalcularPedido(validarPedido(pedido()).datos, { BLACK_FRIDAY_ACTIVO: "1", BLACK_FRIDAY_DESDE: "2026-01-01T00:00:00-05:00", BLACK_FRIDAY_HASTA: "2099-01-01T00:00:00-05:00" }).datos;
  assert.equal(bf.discountAmount, 0);
  assert.equal(recalcularPedido(validarPedido(pedido({ formaPago: "" })).datos, ENV).datos.discountAmount, 0);
  assert.equal(validarPedido(pedido({ paymentMethod: "pse" })).ok, false);
});
await prueba("recorrido completo: abrir no aprueba, el botón sí, y una sola vez", async () => {
  const d = nuevo();
  assert.equal((await mandar(d)).status, 200);
  const c = d.fetchFn.l[0].c;
  assert.equal(d.fetchFn.l.length, 1);
  assert.match(c.subject, /aprueba la venta/); assert.ok(!c.to.includes("ana@example.com"));
  const adj = c.attachments.find((a) => a.content); assert.equal(adj.content, PNG); assert.match(adj.filename, /\.png$/);
  assert.ok(!c.html.includes("<b>Pérez")); assert.match(c.html, /APROBAR VENTA/); assert.match(c.html, /506\.880/);
  const t = /&t=([\w-]+)/.exec(c.text)[1];
  const g = await abrir(d, t); assert.equal(g.status, 200); assert.ok(!g.body.includes("<b>Pérez"));
  assert.equal(JSON.parse(d.store.m.get(REF)).estado, "por-revisar"); assert.equal(d.fetchFn.l.length, 1);
  assert.match((await aprobar(d, t)).body, /Venta aprobada/);
  assert.equal(d.fetchFn.l.length, 2); assert.deepEqual(d.fetchFn.l[1].c.to, ["ana@example.com"]);
  assert.match(d.fetchFn.l[1].c.subject, /Venta aprobada/);
  assert.match((await aprobar(d, t)).body, /ya está aprobada/); assert.equal(d.fetchFn.l.length, 2);
  assert.equal(JSON.parse((await mandar(d)).body).estado, "aprobada"); assert.equal(d.fetchFn.l.length, 2);
});
await prueba("sin comprobante también avisa a Felipe, con la foto de la pieza y sin adjunto", async () => {
  const d = nuevo(); assert.equal((await mandar(d, pedido(), "")).status, 200);
  const c = d.fetchFn.l[0].c; assert.match(c.html, /no lo adjunt/); assert.ok(!(c.attachments || []).some((x) => /^comprobante/.test(x.filename)));
  assert.match(JSON.stringify(c), /cab-revisar-bandeja-folia-hoja-xl/);
  assert.match((await aprobar(d, JSON.parse(d.store.m.get(REF)).llave)).body, /Venta aprobada/);
});
await prueba("llave falsa, vacía o de otro pedido no aprueba", async () => {
  const d = nuevo(); await mandar(d);
  for (const [t, r] of [["mala", REF], ["", REF], [undefined, REF], ["x", "FV-1788187888659-AAAAA"], ["x", "../x"]]) assert.equal((await aprobar(d, t, r)).status, 404);
  assert.equal(d.fetchFn.l.length, 1);
});
await prueba("si el correo al cliente falla, queda aprobada y se puede reintentar", async () => {
  const d = nuevo(); await mandar(d); const t = JSON.parse(d.store.m.get(REF)).llave;
  d.fetchFn.s = 500; assert.equal((await aprobar(d, t)).status, 502);
  d.fetchFn.s = 200; assert.equal((await aprobar(d, t)).status, 200);
});
await prueba("si el aviso a Felipe falla, al cliente se le dice", async () => { assert.equal((await mandar(nuevo(500))).status, 502); });
await prueba("rechaza archivos disfrazados, muy grandes, otro origen u otro correo", async () => {
  const d = nuevo();
  assert.equal((await mandar(d, pedido(), Buffer.from("<html>hola</html>").toString("base64"))).status, 400);
  assert.equal((await mandar(d, pedido(), Buffer.alloc(4.2 * 1024 * 1024, 1).toString("base64"))).status, 413);
  assert.equal((await mandar(d, pedido(), PNG, "https://malo.example")).status, 403);
  await mandar(d); assert.equal((await mandar(d, pedido({ email: "otro@example.com" }))).status, 403);
  assert.equal(extension(Buffer.from("%PDF-1.7 aaaaaaaa")), "pdf");
});
await prueba("la base sin permiso de cambio no frena la aprobación", async () => {
  const d = nuevo(); await mandar(d); const t = JSON.parse(d.store.m.get(REF)).llave;
  d.db = { url: "http://db", key: "k" }; d.dbFetch = async () => ({ ok: false, status: 403, text: async () => '{"message":"sin permiso"}' });
  assert.equal((await aprobar(d, t)).status, 200);
});
await prueba("al aprobar se gasta el código de primera compra", async () => {
  const d = nuevo(); d.estadoDeCodigo = async () => "valido"; await mandar(d, pedido({ discountCode: "FV10-ABCDEFG" }));
  const urls = []; d.db = { url: "http://db", key: "k" };
  d.dbFetch = async (u, i) => { urls.push([i.method, u, i.body]); return { ok: true, status: 200, text: async () => "[{}]" }; };
  assert.equal((await aprobar(d, JSON.parse(d.store.m.get(REF)).llave)).status, 200);
  assert.ok(urls.some(([m, u, b]) => m === "PATCH" && u.includes("codigos_descuento?codigo=eq.FV10-ABCDEFG") && b.includes(REF)));
});
await prueba("al reservar, el cliente recibe la llave y el valor", () => {
  const [f, c] = construirCorreos("pedido", recalcularPedido(validarPedido(pedido()).datos, ENV).datos);
  assert.match(c.subject, /reservado/); assert.match(c.html, /@felipe737/); assert.match(f.subject, /falta el pago/);
});
