// Prueba SIN red de las opiniones: comprar -> opinar -> Felipe publica -> se ve.
import assert from "node:assert/strict";
import { procesarOpinion } from "../netlify/functions/lib/opiniones.js";
import { _reiniciarLimites } from "../netlify/functions/lib/correos.js";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };
const ORIGEN = "https://felipevergel.com", ENV = { RESEND_API_KEY: "re_falsa", URL: "https://fn.example" };
const JPG = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.alloc(60, 1)]).toString("base64");
const nuevo = (items = [{ producto_id: "micro-vaso", nombre: "Micro Vaso" }], hayPedido = true) => {
  const m = new Map(), l = [], q = [];
  return { l, q, m, env: ENV, db: { url: "https://base.example", key: "k" },
    store: { get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); } },
    dbFetch: async (u) => { q.push(String(u)); const d = /pedidos_items/.test(u) ? items : hayPedido ? [{ id: "p1" }] : []; return { ok: true, status: 200, text: async () => JSON.stringify(d), json: async () => d, headers: new Map() }; },
    fetchFn: async (u, i) => { l.push(JSON.parse(i.body)); return { ok: true, status: 200, json: async () => ({}), text: async () => "" }; } };
};
const cuerpo = (x = {}) => ({ pieza: "micro-vaso", nota: 5, texto: "Llegó <b>hermosa</b> y muy bien empacada.", nombre: "Ana", correo: "Ana@Example.com", ...x });
const opinar = (d, x, origen = ORIGEN) => procesarOpinion({ metodo: "POST", origen, ip: "1.1.1.1", tipoContenido: "application/json", cuerpo: JSON.stringify(cuerpo(x)) }, d);
const ver = async (d, pieza = "micro-vaso") => JSON.parse((await procesarOpinion({ metodo: "GET", origen: ORIGEN, pieza }, d)).body).opiniones;
const enlace = (d) => { const u = new URL(/https:\/\/fn\.example\S+/.exec(d.l.at(-1).text)[0]); return { id: u.searchParams.get("id"), t: u.searchParams.get("t") }; };
const decidir = (d, e, a) => procesarOpinion({ metodo: "POST", tipoContenido: "application/x-www-form-urlencoded", cuerpo: new URLSearchParams({ ...e, a }).toString() }, d);
async function prueba(n, f) { _reiniciarLimites(); try { await f(); console.log("  ok  " + n); } catch (e) { console.error("  FALLA " + n, e); process.exitCode = 1; } }

await prueba("recorrido completo: abrir el enlace no publica, el botón sí, y se puede quitar", async () => {
  const d = nuevo(); assert.equal((await opinar(d, { foto: JPG })).status, 200);
  assert.equal(d.l.length, 1); assert.ok(!d.l[0].html.includes("<b>hermosa")); assert.equal(d.l[0].attachments.at(-1).filename, "foto-del-cliente.jpg");
  assert.deepEqual(await ver(d), []);
  const e = enlace(d), g = await procesarOpinion({ metodo: "GET", ...e }, d);
  assert.equal(g.status, 200); assert.ok(g.body.includes("&lt;b&gt;")); assert.deepEqual(await ver(d), []);
  await decidir(d, e, "si"); const [o] = await ver(d);
  assert.deepEqual([o.nota, o.nombre, o.foto], [5, "Ana", JPG]); assert.ok(!JSON.stringify(o).toLowerCase().includes("example.com") && !o.llave);
  await decidir(d, e, "no"); assert.deepEqual(await ver(d), []);
});
await prueba("sin compra: misma respuesta, sin correo ni registro", async () => {
  const si = await opinar(nuevo()); _reiniciarLimites();
  for (const d of [nuevo([], false), nuevo([{ producto_id: "vaso-ondas", nombre: "Vaso Ondas" }])]) { const no = await opinar(d); assert.deepEqual([no.status, no.body], [si.status, si.body]); assert.equal(d.l.length + d.m.size, 0); }
});
await prueba("pedido viejo sin código: vale por el nombre", async () => { const d = nuevo([{ producto_id: null, nombre: "micro vaso" }]); await opinar(d); assert.equal(d.l.length, 1); });
await prueba("volver a opinar reemplaza y pide revisar otra vez", async () => {
  const d = nuevo(); await opinar(d); await decidir(d, enlace(d), "si"); assert.equal((await ver(d)).length, 1);
  await opinar(d, { nota: 2 }); assert.deepEqual(await ver(d), []); await decidir(d, enlace(d), "si"); assert.deepEqual((await ver(d)).map((x) => x.nota), [2]);
});
await prueba("rechaza lo inválido", async () => {
  const d = nuevo();
  for (const x of [{ nota: 6 }, { nota: "5" }, { texto: "corto" }, { nombre: " " }, { correo: "a%@b.co" }, { correo: "nada" }, { pieza: "no-existe" }, { pieza: "__proto__" }, { foto: Buffer.from("<svg>").toString("base64") }]) assert.equal((await opinar(d, x)).status, 400, JSON.stringify(x));
  assert.equal((await opinar(d, {}, "https://otra.example")).status, 403);
  assert.equal((await opinar(d, { foto: Buffer.alloc(410 * 1024, 1).toString("base64") })).status, 413);
  await opinar(d); const e = enlace(d);
  assert.equal((await procesarOpinion({ metodo: "GET", id: e.id, t: "mala" }, d)).status, 404); assert.equal((await decidir(d, { ...e, t: "x" }, "si")).status, 404);
});
await prueba("hay tope por hora y el guion bajo del correo no es comodín", async () => {
  const d = nuevo(); const s = []; for (let i = 0; i < 6; i++) s.push((await opinar(d, { correo: "ana_p@example.com" })).status);
  assert.ok(s.includes(429)); assert.ok(d.q[0].includes(encodeURIComponent("ana\\_p@example.com")));
});
