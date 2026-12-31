// 06_app_ventas.sql en un Postgres real en memoria, y encima TODOS los escenarios
// de la app con sus permisos de verdad. node pruebas/sql-app.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import { buscarPGlite, crearBase, comoRest, leerSql, SQL_APP } from "./base-postgres.mjs";
import { UPDATE_OK } from "../test/supabase-falso.mjs";
import { correr } from "../test/app-escenarios.mjs";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };

const PGlite = await buscarPGlite();
if (!PGlite || !fs.existsSync(SQL_APP)) { console.log("OMITIDA sql-app: falta " + (PGlite ? SQL_APP : "PGlite (viene con netlify-cli)")); process.exit(0); }
const pg = await crearBase(PGlite), q = async (s, a) => (await pg.query(s, a)).rows;

// Antes: pedidos como los que ya existen.
await pg.exec(`insert into pedidos (referencia, total, estado_pago, origen, metodo_pago) values ('FV-1-AAAAA', 100, 'APPROVED', 'webhook', 'pse'), ('FV-2-AAAAA', 200, 'PENDIENTE', 'whatsapp', 'whatsapp');
insert into pedidos (referencia, total, estado_pago, origen, payload_raw) values ('FV-3-AAAAA', 300, 'PENDIENTE', 'whatsapp', '{"formaPago":"transferencia"}');`);
const antes = await q("select * from pedidos order by referencia");
const sql = leerSql(SQL_APP);
await pg.exec(sql); await pg.exec(sql); // dos veces: sin daño
const SQL_BOLD = SQL_APP.replace("06_app_ventas", "11_bold");
await pg.exec(leerSql(SQL_BOLD)); await pg.exec(leerSql(SQL_BOLD));
const luego = await q("select * from pedidos order by referencia");
antes.forEach((a, i) => { for (const k of Object.keys(a)) assert.deepEqual(luego[i][k], a[k], "cambió " + k); });
assert.deepEqual(luego.map((p) => [p.estado, p.canal, p.medio_pago, !!p.aviso_pagado_en]), [["pagado", "web", "wompi", true], ["por_verificar", "web", "otro", false], ["por_verificar", "web", "llave", false]]);
console.log("  ok  se corre dos veces, no cambia lo que ya había y clasifica los pedidos existentes");

await pg.exec("begin; insert into pedidos (referencia, total, estado_pago, origen, metodo_pago) values ('FV-9-BOLD', 1, 'APPROVED', 'webhook', 'bold'), ('FV-9-WOMPI', 1, 'APPROVED', 'webhook', 'pse')");
assert.deepEqual((await q("select medio_pago m from pedidos where referencia like 'FV-9-%' order by referencia")).map((x) => x.m), ["bold", "wompi"]);
await assert.rejects(pg.exec("update pedidos set medio_pago = 'inventado' where referencia = 'FV-9-BOLD'")); await pg.exec("rollback");
console.log("  ok  Bold queda como medio de pago; Wompi y transferencia siguen igual");

const TABLAS = ["pedidos", "pedidos_items", "gastos", "app_codigos"];
for (const t of TABLAS) {
  for (const r of ["anon", "authenticated"]) for (const p of ["SELECT", "INSERT", "UPDATE", "DELETE"]) assert.equal((await q("select has_table_privilege($1,$2,$3) x", [r, "public." + t, p]))[0].x || (p !== "DELETE" && (await q("select has_any_column_privilege($1,$2,$3) x", [r, "public." + t, p]))[0].x), false, `${r} ${p} ${t}`);
  for (const p of ["DELETE", "TRUNCATE"]) assert.equal((await q("select has_table_privilege('service_role',$1,$2) x", ["public." + t, p]))[0].x, false, `service_role ${p} ${t}`);
  const col = (await q("select column_name c, has_column_privilege('service_role', $1, column_name, 'UPDATE') x from information_schema.columns where table_schema='public' and table_name=$2", ["public." + t, t]));
  const puede = col.filter((c) => c.x).map((c) => c.c).sort();
  assert.deepEqual(puede, UPDATE_OK[t] ? [...UPDATE_OK[t]].sort() : col.map((c) => c.c).sort(), "UPDATE en " + t + " = lo que imita la base de prueba");
  assert.equal((await q("select rowsecurity x from pg_tables where schemaname='public' and tablename=$1", [t]))[0].x, true);
}
assert.equal((await q("select count(*)::int n from pg_policies where schemaname='public'"))[0].n, 0);
console.log("  ok  permisos: nada para anon ni authenticated; el servidor no borra y solo cambia sus columnas; RLS activa");

// Si la tabla real no es como se espera, se detiene sin dejar nada.
const otra = await crearBase(PGlite); await otra.exec("alter table pedidos rename column codigo_postal to cp");
await assert.rejects(otra.exec(sql), /codigo_postal/); await otra.exec("rollback");
assert.equal((await otra.query("select count(*)::int n from information_schema.columns where table_name='pedidos' and column_name='estado'")).rows[0].n, 0);
const mas = await crearBase(PGlite); await mas.exec("alter table pedidos add constraint viejo check (origen in ('webhook','whatsapp'))"); await assert.rejects(mas.exec(sql), /viejo/);
console.log("  ok  si falta una columna o hay una regla que estorba, se detiene y no cambia nada");

const rest = comoRest(pg), BORRAR = ["pedidos_items", "pedidos", "clientes", "gastos", "app_codigos", "suscriptores", "codigos_descuento"];
const lit = (v) => (v == null ? "null" : typeof v === "string" ? "'" + v.replace(/'/g, "''") + "'" : String(v));
const mal = await correr({
  cfg: rest.cfg, fetch: rest.fetch, fallar: (x) => { rest.est.caida = x; }, limpiar: () => pg.exec(BORRAR.map((t) => `delete from ${t};`).join("")),
  filas: async (t) => q(`select * from ${t}`), insertar: (t, o) => pg.exec(`insert into ${t} (${Object.keys(o).join(",")}) values (${Object.values(o).map(lit).join(",")})`)
});
assert.equal(mal, 0);

// Revertir (paso 1, tal como está escrito en el archivo)
const rev = sql.slice(sql.indexOf("CÓMO REVERTIR")).split("\n").filter((l) => /^--    /.test(l) || /^--      /.test(l)).map((l) => l.slice(2)).join("\n");
await pg.exec(rev);
assert.equal((await q("select has_any_column_privilege('service_role','public.pedidos','UPDATE') x"))[0].x, false);
await pg.exec("insert into pedidos (referencia, total, estado_pago, origen) values ('FV-9-AAAAA', 1, 'APPROVED', 'webhook')");
await pg.exec(sql); assert.equal((await q("select estado from pedidos where referencia='FV-9-AAAAA'"))[0].estado, "pagado");
console.log("  ok  revertir funciona y se puede volver a aplicar\nOK sql-app");
