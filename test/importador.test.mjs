// Importador del Excel, con datos inventados: node test/importador.test.mjs
// El SQL que produce se corre de verdad en Postgres (PGlite) si está disponible.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buscarPGlite, crearBase, leerSql, SQL_APP } from "../pruebas/base-postgres.mjs";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };

const DIR = process.env.APP_DATOS || path.join(path.dirname(fileURLToPath(import.meta.url)), "../../app-datos");
if (!fs.existsSync(path.join(DIR, "importar_excel.mjs"))) { console.log("OMITIDA importador: no está " + DIR); process.exit(0); }
const I = await import(pathToFileURL(path.join(DIR, "importar_excel.mjs")).href);
let n = 0; const prueba = async (t, f) => { try { await f(); n++; console.log("  ok  " + t); } catch (e) { process.exitCode = 1; console.log("  FALLA " + t + "\n", e); } };
const csv = (f) => I.leerCsv(fs.readFileSync(path.join(DIR, "ejemplo", f), "utf8"));
const ej = () => I.procesar({ ventas: { filas: csv("ventas_ejemplo.csv") }, gastos: { filas: csv("gastos_ejemplo.csv") } });

await prueba("montos, descuentos y fechas", () => {
  for (const [a, b] of [["196.000 COP", 196000], ["$ 1.040.000", 1040000], ["263950.0", 263950], [392000, 392000], ["1.234,50", 1235], ["", null], ["abc", null], ["12.34.5", null]]) assert.equal(I.monto(a), b, String(a));
  for (const [a, p, r] of [["0,0%", 0], ["0", 0], ["", 0], ["15,0%", 15], [0.15, 15], ["20.0", 20, true], ["x", 0, true]]) { const d = I.descuento(a); assert.deepEqual([d.pct, !!d.raro], [p, !!r], String(a)); }
  assert.deepEqual(I.fecha("06/07/26", "2026-07"), { iso: "2026-07-06" }); assert.deepEqual(I.fecha("8/7/2026", "2026-07"), { iso: "2026-07-08" });
  assert.equal(I.fecha("07/09/2026", "2026-07").iso, "2026-07-09"); assert.match(I.fecha("2026-09-07", "2026-07").duda, /al revés/); assert.match(I.fecha("15/10/26", "2026-07").duda, /no es del mes/); assert.equal(I.fecha("31/02/26").iso, null); assert.equal(I.fecha("").iso, null);
});
await prueba("estados, pagos y categorías con erratas", () => {
  for (const [a, b] of [["entregado", "entregado"], ["entrregado", "entregado"], ["Producción.", "en_produccion"], ["Enviado ", "despachado"], ["Recogió ", "entregado"], ["", "revisar"], ["quién sabe", "revisar"]]) assert.equal(I.estado(a).estado, b, a);
  for (const [a, m, c] of [["bancoolombia", "bancolombia", "otro"], ["whtats app", "otro", "whatsapp"], ["whata app", "otro", "whatsapp"], ["what app", "otro", "whatsapp"], ["Página web ", "otro", "web"], ["Llave ", "llave", "otro"], ["Cliente personal", "otro", "directo"], ["Instagram", "otro", "instagram"], ["", "otro", "otro"]]) { const p = I.pago(a); assert.deepEqual([p.medio, p.canal, p.dudas.length], [m, c, 0], a); }
  assert.equal(I.pago("Página web compra por whats app").dudas.length, 1); assert.equal(I.pago("consignacion").dudas.length, 1); assert.equal(I.pago("trueque").dudas.length, 1);
  for (const [a, b] of [["Lámpara ", "lamparas"], ["jarron", "floreros"], ["Porta matera", "porta-plantas"], ["Candelabro y jarrón", "candelabros"], ["centro de m marea", "centros-mesa"], ["cosa rara", "otros"]]) assert.equal(I.categoria(a, ""), b, a);
});
await prueba("ejemplo: agrupa, cuadra por mes, marca lo dudoso y no inventa", () => {
  const { v, g } = ej(), [a, b, x, c, d, e, z] = v.pedidos; assert.equal(v.pedidos.length, 7); assert.deepEqual(v.secciones.map((s) => [s.lineas, s.suma, s.escrito]), [[4, 966000, 966000], [3, 953000, 953000]]);
  assert.deepEqual([a.items.length, a.total, a.estado, a.celular, a.medio_pago], [2, 616000, "entregado", "3001112233", "bancolombia"]); assert.match(a.dudas.join(), /por suposición/);
  assert.equal(b.fecha, "2026-07-09"); assert.match(b.dudas.join(), /al revés/);
  assert.deepEqual([c.estado, c.correo, c.celular, c.items[0].precio_linea], ["revisar", "cliente3@example.com", null, 545000]); assert.match(c.dudas.join(), /varios celulares/);
  assert.equal(d.total, 108000); assert.match(d.dudas.join(), /no cuadra/); assert.equal(e.items[0].cantidad, 1); assert.match(e.dudas.join(), /1 y 2/); assert.match(e.dudas.join(), /no parece una pieza/);
  assert.deepEqual([x.fecha, x.estado, x.total], ["2026-07-01", "revisar", 100000]); assert.deepEqual([z.fecha, z.estado, z.total], ["2026-08-05", "revisar", 0]); for (const p of [x, z]) assert.match(p.notas, /Fila \d+ del Excel: /);
  assert.equal(v.rescatadas.length, 2); assert.equal(v.pedidos.reduce((s, p) => s + p.total, 0), 966000 + 953000, "no se pierde ni un peso"); assert.equal(g.gastos.length, 4); assert.match(g.gastos.find((y) => y.valor === 50).notas, /mal escrito/);
  const app = I.paraApp({ pedidos: v.pedidos, gastos: g.gastos }); assert.equal(app.pedidos_items.length, 8); assert.equal(new Set(app.pedidos.map((p) => p.id)).size, 7);
});
await prueba("las celdas combinadas mandan, y corregir estado o notas no cambia la referencia", () => {
  const cab = ["FECHA"], L = (f, p, c, t, e) => [f, "", p, "florero", c, t, 1, 0, t, "nequi", "", "", e];
  const filas = [["▸ JULIO 2026"], cab, L("2026-07-01", "florero", "Uno", 1000, "entregado"), L(null, "jarron", null, 2000, null), L("2026-07-01", "florero", null, 3000, "entregado"), ["TOTAL JULIO", "", "", "", "", "", "", "", 6000]];
  const v = I.leerVentas({ filas, unidas: [[3, 5, 4, 5], [3, 13, 4, 13]] }); assert.deepEqual(v.pedidos.map((p) => [p.items.length, p.total, p.estado]), [[2, 3000, "entregado"], [1, 3000, "entregado"]]); assert.match(v.pedidos[1].dudas.join(), /sin nombre/);
  const otra = structuredClone(filas); otra[2][12] = "enviado"; otra[2][10] = "azul"; assert.equal(I.leerVentas({ filas: otra, unidas: [[3, 5, 4, 5]] }).pedidos[0].referencia, v.pedidos[0].referencia);
});
await prueba("la vista previa escapa el texto y avisa que es privada", () => { const { v, g } = ej(); v.pedidos[0].cliente = "<script>x</script>"; const t = I.vistaPrevia(v, g); assert.ok(!t.includes("<script>")); assert.match(t, /PRIVADO/); });

const PGlite = await buscarPGlite();
if (!PGlite) console.log("OMITIDA importador en Postgres: falta PGlite");
else await prueba("el SQL entra, no duplica al repetir y deja por fuera los parecidos a pedidos web", async () => {
  const pg = await crearBase(PGlite); await pg.exec(leerSql(SQL_APP));
  await pg.exec("insert into pedidos (referencia, total, subtotal, origen, cliente_nombre, cliente_telefono, fecha_pedido) values ('FV-1-WEBBB', 638000, 616000, 'webhook', 'Cliente  De Prueba UNO', '+57 300 111 2233', '2026-07-05 20:00-05')");
  const { v, g } = ej(), correr = async (s) => (await pg.exec(s)).at(-1).rows, sql = I.armarSql({ pedidos: v.pedidos, gastos: g.gastos });
  const cuenta = (r) => r.reduce((o, x) => { const k = x.resultado.replace(/ de .*/, ""); o[k] = (o[k] || 0) + 1; return o; }, {});
  const pres = await correr(sql); assert.deepEqual(cuenta(pres), { importado: 10, "posible repetido": 1 }); assert.match(pres.find((x) => /repetido/.test(x.resultado)).resultado, /FV-1-WEBBB/);
  assert.deepEqual(cuenta(await correr(sql)), { "ya estaba": 10, "posible repetido": 1 });
  assert.deepEqual(cuenta(await correr(I.armarSql({ pedidos: v.pedidos, gastos: [] }, { forzar: [v.pedidos[0].referencia] }))), { importado: 1, "ya estaba": 6 });
  const p = (await pg.query("select count(*)::int n, sum(total)::int t, sum(subtotal-descuento)::int s, bool_and(aviso_pagado_en is not null) a, bool_and(revisar is not null) r from pedidos where origen='excel'")).rows[0]; assert.deepEqual(p, { n: 7, t: 1919000, s: 1919000, a: true, r: true });
  assert.equal((await pg.query("select sum(precio_linea)::int s from pedidos_items")).rows[0].s, 1919000); assert.ok((await pg.query("select 1 from pedidos where cliente_nombre = 'Cliente d''Prueba Tres'")).rows.length);
  assert.equal((await pg.query("select (fecha_pedido at time zone 'America/Bogota')::text f from pedidos where referencia=$1", [v.pedidos[1].referencia])).rows[0].f, "2026-07-09 12:00:00");
});
console.log(`${n} pruebas del importador bien`);
