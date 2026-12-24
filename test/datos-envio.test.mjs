// Prueba SIN red del enlace para que el cliente llene sus datos: node test/datos-envio.test.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { crearBaseFalsa } from "./supabase-falso.mjs";
import { procesarDatosEnvio, firmaEnvio, enlaceEnvio } from "../netlify/functions/lib/datos-envio.js";
import { _reiniciarLimites, LIMITES } from "../netlify/functions/lib/correos.js";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };
const O = "https://felipevergel.com", env = { SUPABASE_SERVICE_KEY: "clave-larga-de-prueba" }, SB = crearBaseFalsa();
const deps = { env, db: SB.cfg, dbFetch: SB.fetch };
const BUENOS = { nombre: "Laura Prueba", documento: "1.098.765.432", celular: "300 123 4567", correo: "Laura@Example.com", direccion: "Calle 1 # 2-3, apto 4", ciudad: "Cali, Valle del Cauca" };
const pedido = (x = {}) => {
  const id = crypto.randomUUID();
  SB.db.pedidos.push({ id, referencia: "FV-1-" + id.slice(0, 5), items_lote: null, estado: "pagado", cliente_nombre: "Laura Secreta", cliente_telefono: null, cliente_email: null, direccion: null, ciudad: null, total: 987654, notas: "nota privada", ...x });
  SB.db.pedidos_items.push({ id: crypto.randomUUID(), pedido_id: id, lote: null, producto_id: null, nombre: "Lámpara Caribe", color: "Azul", cantidad: 2, precio_unitario: 1, precio_linea: 2 });
  return id;
};
const fila = (id) => SB.db.pedidos.find((p) => p.id === id);
const pedir = async (cuerpo, { origen = O, metodo = "POST", ip = "1.1.1.1", d = deps } = {}) => {
  const r = await procesarDatosEnvio({ metodo, origen, ip, cuerpo: typeof cuerpo === "string" ? cuerpo : JSON.stringify(cuerpo) }, d);
  return { s: r.status, h: r.headers, texto: r.body || "", ...(r.body ? JSON.parse(r.body) : {}) };
};
const con = (id, accion, x = {}) => ({ accion, id, firma: firmaEnvio(id, env), ...x });
async function prueba(n, f) {
  _reiniciarLimites(); SB.modo = "ok"; const gritos = [], err = console.error; console.error = (...a) => gritos.push(a.join(" "));
  try { await f(gritos); console.log("  ok  " + n); } catch (e) { console.log("  FALLA " + n, e); process.exitCode = 1; } finally { console.error = err; }
}

await prueba("el enlace lleva id y firma en el #, y el recorrido completo guarda los datos", async () => {
  const id = pedido(), u = new URL(enlaceEnvio(id, env)); assert.equal(u.origin + u.pathname + u.search, "https://felipevergel.com/envio/");
  const [i, firma] = u.hash.slice(1).split("."); assert.equal(i, id); assert.match(firma, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual((({ s, ok, nombre, piezas, completo }) => ({ s, ok, nombre, piezas, completo }))(await pedir({ accion: "consultar", id, firma })), { s: 200, ok: true, nombre: "Laura", piezas: [{ nombre: "Lámpara Caribe", color: "Azul", cantidad: 2 }], completo: false });
  assert.equal((await pedir({ accion: "enviar", id, firma, ...BUENOS })).s, 200);
  const f = fila(id); assert.deepEqual([f.cliente_nombre, f.cliente_telefono, f.cliente_email, f.direccion, f.ciudad], ["Laura Prueba", "300 123 4567", "laura@example.com", BUENOS.direccion, BUENOS.ciudad]);
  assert.deepEqual([f.estado, f.total, f.notas], ["pagado", 987654, "nota privada"], "lo demás queda igual");
});
await prueba("al guardar sale la confirmación, y su botón abre el formulario con los datos", async () => {
  const mandados = [], e2 = { ...env, RESEND_API_KEY: "re_x", EMAIL_FELIPE: "a@felipevergel.com", RESEND_FROM: "F <p@felipevergel.com>" };
  let cae = false;
  const d = { ...deps, env: e2, fetchFn: async (u, i) => { if (cae) throw new Error("caído"); mandados.push(JSON.parse(i.body)); return new Response('{"id":"1"}', { status: 200 }); } };
  const id = pedido(), r = await pedir(con(id, "enviar", BUENOS), { d }); assert.deepEqual([r.s, r.correo, mandados.length], [200, true, 1]);
  const m = mandados[0]; assert.deepEqual(m.to, ["laura@example.com"]); for (const x of ["300 123 4567", "Calle 1 # 2-3, apto 4", "Cali, Valle del Cauca", "Lámpara Caribe", "EDITAR MIS DATOS"]) assert.ok(m.html.includes(x), x);
  const clave = m.html.match(new RegExp("/envio/#" + id + "\\.[\\w-]{43}\\.([\\w-]{43})"))[1];
  assert.deepEqual((await pedir(con(id, "consultar", { clave }), { d })).datos, { nombre: "Laura Prueba", documento: "1.098.765.432", celular: "300 123 4567", correo: "laura@example.com", ciudad: BUENOS.ciudad, direccion: BUENOS.direccion });
  for (const mala of ["x", clave.slice(1) + "A", firmaEnvio(id, env)]) assert.equal((await pedir(con(id, "consultar", { clave: mala }), { d })).datos, undefined);
  assert.equal((await pedir(con(pedido({ cliente_email: "otra@example.com", cliente_telefono: "300", direccion: "x", ciudad: "y" }), "consultar", { clave }), { d })).datos, undefined);
  await pedir(con(id, "enviar", { ...BUENOS, correo: "nueva@example.com" }), { d }); assert.equal((await pedir(con(id, "consultar", { clave }), { d })).datos, undefined, "la clave vieja muere al cambiar el correo");
  cae = true; const f = await pedir(con(id, "enviar", BUENOS), { d }); assert.deepEqual([f.s, f.ok, f.correo], [200, true, false], "sin correo, los datos igual quedan");
});
await prueba("consultar nunca devuelve los datos guardados ni el valor", async () => {
  const id = pedido({ cliente_telefono: "3009998877", cliente_documento: "55667788", cliente_email: "secreto@example.com", direccion: "Carrera Secreta", ciudad: "Pasto, Nariño" });
  const r = await pedir(con(id, "consultar")); assert.equal(r.completo, true); assert.deepEqual(JSON.parse(r.texto), { ok: true, nombre: "Laura", piezas: r.piezas, completo: true });
  assert.ok(!/300999|556677|secret|Pasto|987654|privada/i.test(r.texto)); assert.ok(!/300999|secret/i.test((await pedir(con(id, "enviar", BUENOS))).texto));
  assert.equal((await pedir(con(pedido({ cliente_nombre: "ana@example.com" }), "consultar"))).nombre, "", "un correo escrito como nombre no sale");
});
await prueba("firma falsa, de otro pedido o sin clave: no llega a la base", async () => {
  const id = pedido(), otro = pedido(); SB.llamadas.length = 0;
  for (const x of [{ firma: "" }, { firma: "x" }, { firma: null }, { firma: firmaEnvio(otro, env) }, { firma: firmaEnvio(id, { SUPABASE_SERVICE_KEY: "otra" }) }, { id: "1)or(id.gt.0" }, { id: 5 }]) assert.equal((await pedir({ ...con(id, "enviar", BUENOS), ...x })).s, 404, JSON.stringify(x));
  assert.equal(SB.llamadas.length, 0); assert.equal(firmaEnvio(id, {}), "");
  assert.equal((await pedir({ ...con(id, "enviar", BUENOS), firma: "" }, { d: { ...deps, env: {} } })).s, 503); assert.equal(fila(id).direccion, null);
  const nadie = crypto.randomUUID(); assert.equal((await pedir(con(nadie, "consultar"))).s, 404);
});
await prueba("solo mientras no haya salido, aunque lo despachen en ese instante", async () => {
  for (const estado of ["por_verificar", "pagado", "en_produccion"]) assert.equal((await pedir(con(pedido({ estado }), "enviar", BUENOS))).s, 200, estado);
  for (const estado of ["despachado", "entregado", "cancelado", "revisar"]) { const id = pedido({ estado }); for (const a of ["consultar", "enviar"]) assert.equal((await pedir(con(id, a, BUENOS))).s, 409, estado); assert.equal(fila(id).direccion, null); }
  const id = pedido(), dbFetch = async (u, i) => { if (i.method === "PATCH") fila(id).estado = "despachado"; return SB.fetch(u, i); };
  assert.equal((await pedir(con(id, "enviar", BUENOS), { d: { ...deps, dbFetch } })).s, 409); assert.equal(fila(id).direccion, null);
});
await prueba("datos malos: 400 con mensaje y nada cambia", async () => {
  const id = pedido(); let n = 0;
  for (const x of [{ nombre: " " }, { documento: "" }, { documento: "123" }, { documento: "<b>12345</b>" }, { celular: "" }, { celular: "12345" }, { celular: "llámame 3001234567" }, { celular: "1".repeat(16) }, { correo: "" }, { correo: "  " }, { correo: "no-es" }, { direccion: "" }, { direccion: "a".repeat(201) }, { ciudad: "" }, { ciudad: "Cali" }, { ciudad: "a".repeat(50) + ", " + "b".repeat(50) }, { nombre: { a: 1 } }]) {
    if (++n % 9 === 0) _reiniciarLimites();
    const r = await pedir(con(id, "enviar", { ...BUENOS, ...x })); assert.equal(r.s, 400, JSON.stringify(x)); assert.ok(r.mensaje);
  }
  assert.equal(fila(id).cliente_nombre, "Laura Secreta");
  for (const c of ["{mal", "[]", "null", { accion: "borrar", id }]) assert.equal((await pedir(c)).s, 400);
  assert.equal((await pedir(con(id, "enviar", { ...BUENOS, relleno: "a".repeat(9000) }))).s, 413);
});
await prueba("origen, método y permisos del navegador", async () => {
  const id = pedido(); assert.equal((await pedir(con(id, "consultar"), { origen: "https://malo.example" })).s, 403); assert.equal((await pedir(con(id, "consultar"), { origen: "" })).s, 403);
  assert.equal((await pedir("", { metodo: "GET" })).s, 405); const o = await pedir("", { metodo: "OPTIONS" }); assert.equal(o.s, 204); assert.equal(o.h["Access-Control-Allow-Origin"], O);
  assert.equal((await pedir(con(id, "consultar"))).h["Cache-Control"], "no-store");
});
await prueba("hay tope por hora y lo inventado no gasta el de los demás", async () => {
  const id = pedido(), L = LIMITES.datosEnvio; for (let i = 0; i < L.global + 5; i++) await pedir({ ...con(id, "consultar"), firma: "x" });
  const s = []; for (let i = 0; i <= L.destinatario; i++) s.push((await pedir(con(id, "consultar"), { ip: "3.3.3." + i })).s); assert.deepEqual([s[0], s.at(-2), s.at(-1)], [200, 200, 429]);
});
await prueba("base caída: 503, y los registros no llevan datos del cliente", async (gritos) => {
  const id = pedido(); SB.modo = "caido"; assert.equal((await pedir(con(id, "enviar", BUENOS))).s, 503); assert.ok(gritos.length); assert.ok(!/Laura|300 123|example|Calle/i.test(gritos.join()));
});
