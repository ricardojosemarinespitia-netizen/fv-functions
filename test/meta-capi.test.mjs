import assert from "node:assert/strict";
import { enviarVentasMeta, eventoVenta } from "../netlify/functions/lib/meta-capi.js";
import { validarPedido } from "../netlify/functions/lib/correos.js";
import { crearBaseFalsa } from "./supabase-falso.mjs";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };
console.error = () => {};

const ahora = Date.parse("2026-12-27T15:00:00Z"), h = (n) => new Date(ahora - n * 3600000).toISOString();
const meta = { ua: "Mozilla/5.0 (iPhone)", fbp: "fb.1.1700000000000.123", fbc: "fb.1.1700000000000.AbC-_9" };
const env = { META_CAPI_TOKEN: "t-prueba" };
function base(filas) {
  const b = crearBaseFalsa();
  filas.forEach((f, n) => {
    const id = "id-" + n;
    b.db.pedidos.push({ id, referencia: "FV-" + n, origen: "webhook", canal: "web", estado: "pagado", quitado_en: null, meta_enviado_en: null, meta_ok: null, fecha_pedido: h(10), creado_en: h(10), cliente_email: "Cliente@Ejemplo.test", cliente_telefono: "300 000 0000", total: 65250, payload_raw: { meta }, items_lote: null, ...f });
    b.db.pedidos_items.push({ id: "i" + n, pedido_id: id, lote: null, sku: "A1", producto_id: f.pieza || "micro-vaso", cantidad: 2 });
  });
  return b;
}
async function correr(b, o = {}) {
  const env2 = o.env || env, vistos = [];
  const r = await enviarVentasMeta({ db: b.cfg, env: env2, dbFetch: b.fetch, ahora, fetchFn: async (u, i) => { vistos.push({ u, c: JSON.parse(i.body) }); if (o.lanza) throw new Error("sin red"); return new Response("{}", { status: o.st || 200 }); } });
  return { r, vistos, refs: vistos.map((v) => v.c.data[0].event_id) };
}

// Qué sale y qué no
const b = base([
  {}, { payload_raw: {} }, { estado: "cancelado" }, { quitado_en: h(1) }, { estado: "por_verificar" }, { creado_en: h(2), fecha_pedido: h(2) }, { fecha_pedido: h(24 * 8), creado_en: h(24 * 8) },
  { origen: "excel", canal: "whatsapp", meta_ok: true }, { pieza: "portavasos-prueba" }, { origen: "app", canal: "whatsapp", payload_raw: null, meta_ok: true }, { origen: "app", payload_raw: null, meta_ok: false }, { meta_enviado_en: h(3) }, { cliente_email: null, cliente_telefono: null }
]);
let x = await correr(b);
assert.deepEqual(x.refs, ["FV-0", "FV-9"]);
assert.deepEqual(x.r, { enviadas: 2, fallidas: 0 });
assert.deepEqual((await correr(b)).refs, [], "no repite");
const [w, a] = x.vistos.map((v) => v.c.data[0]);
assert.equal(w.action_source, "website"); assert.equal(w.user_data.client_user_agent, meta.ua); assert.equal(w.user_data.fbc, meta.fbc);
assert.equal(a.action_source, "chat"); assert.equal(a.event_source_url, undefined); assert.equal(a.user_data.fbp, undefined);
assert.equal(w.custom_data.value, 65250); assert.equal(w.custom_data.num_items, 2);
assert.match(w.user_data.em[0], /^[0-9a-f]{64}$/);
assert.ok(!/ejemplo\.test|3000000000/i.test(JSON.stringify(x.vistos)), "nada sin cifrar");
assert.ok(!x.vistos[0].u.includes("t-prueba"), "la clave no va en la dirección");

// Dos corridas a la vez: una sola vez
const d = base([{}]), dos = await Promise.all([correr(d), correr(d)]);
assert.equal(dos[0].refs.length + dos[1].refs.length, 1);

// Falla de Meta o de red: queda libre y se reintenta
for (const o of [{ st: 400 }, { lanza: true }]) {
  const f = base([{}]);
  assert.equal((await correr(f, o)).r.fallidas, 1);
  assert.equal(f.db.pedidos[0].meta_enviado_en, null);
  assert.equal((await correr(f)).r.enviadas, 1);
}
// Sin clave o con la base caída: nada sale y no lanza
const s = base([{}]);
assert.equal((await correr(s, { env: {} })).refs.length, 0); assert.equal(s.db.pedidos[0].meta_enviado_en, null); assert.equal(s.llamadas.length, 0);
s.modo = "caido"; const c = await correr(s); assert.equal(c.refs.length, 0); assert.equal(c.r.motivo, "error");
assert.equal((await correr(base([{}]), { env: { ...env, META_TEST_CODE: "TEST1" } })).vistos[0].c.test_event_code, "TEST1");
// Venta de la app con fecha de hoy al mediodía: nunca en el futuro
assert.equal(eventoVenta({ origen: "app", canal: "feria", fecha_pedido: new Date(ahora + 7200000).toISOString() }, [], ahora).event_time, ahora / 1000);

// El permiso viaja con el pedido de la web y se limpia
const p = { ref: "FV-1790000000000-ABCDE", fullName: "Ana Ruiz", email: "ana@ejemplo.test", paymentMethod: "whatsapp", deliveryMethod: "domicilio", cart: [{ id: "micro-vaso", qty: 1, name: "Micro Vaso" }] };
assert.equal(validarPedido(p).datos.meta, undefined);
assert.deepEqual(validarPedido({ ...p, meta: { ...meta, otro: 1 } }).datos.meta, meta);
assert.equal(validarPedido({ ...p, meta: "x" }).datos.meta, undefined);
console.log("meta-capi: OK");
