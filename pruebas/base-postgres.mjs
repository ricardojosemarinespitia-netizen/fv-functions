// Postgres de verdad en memoria (PGlite, el que trae netlify-cli) con la API REST
// de Supabase imitada: cada petición corre con el rol service_role. Sin red.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const AQUI = path.dirname(fileURLToPath(import.meta.url));
export const SQL_APP = process.env.SQL_APP || path.join(AQUI, "../../app-datos/06_app_ventas.sql");
export const leerSql = (f) => fs.readFileSync(f, "utf8");

export async function buscarPGlite() {
  const lugares = [process.env.PGLITE];
  try { lugares.push(path.join(execSync("npm root -g", { encoding: "utf8" }).trim(), "netlify-cli/node_modules/@electric-sql/pglite")); } catch { /* sin npm */ }
  for (const l of lugares) if (l && fs.existsSync(path.join(l, "dist/index.js"))) return (await import(pathToFileURL(path.join(l, "dist/index.js")).href)).PGlite;
  return null;
}

export async function crearBase(PGlite) {
  const pg = new PGlite();
  await pg.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; grant usage on schema public to anon, authenticated, service_role; alter default privileges in schema public grant all on tables to anon, authenticated, service_role;");
  await pg.exec(leerSql(path.join(AQUI, "esquema-base.sql")));
  return pg;
}

const id = (x) => { if (!/^[a-z_]+$/.test(x)) throw Object.assign(new Error("identificador"), { code: "42703" }); return '"' + x + '"'; };
const HTTP = { 42501: 403, 23505: 409, 23503: 409 };

export function comoRest(pg) {
  const est = { caida: false };
  const fetchFn = async (url, init = {}) => {
    const dar = (s, d) => new Response(d === undefined ? null : typeof d === "string" ? d : JSON.stringify(d), { status: s });
    if (est.caida) return dar(503, { message: "caida" });
    const u = new URL(url), t = "public." + id(u.pathname.replace("/rest/v1/", "")), q = u.searchParams, pre = (init.headers && init.headers.Prefer) || "";
    const args = [], arg = (v) => "$" + args.push(v), OPS = { eq: "=", gte: ">=", lt: "<" };
    const donde = () => {
      const c = [];
      for (const [k, v] of q) {
        if (["select", "order", "limit", "offset", "on_conflict"].includes(k)) continue;
        const [, op, x] = /^(\w+)\.([\s\S]*)$/.exec(v);
        if (op === "is") { if (!["null", "true", "false"].includes(x)) throw new Error("is"); c.push(`x.${id(k)} is ${x}`); }
        else if (op === "in") c.push(`x.${id(k)} in (${x.slice(1, -1).split(",").map((y) => arg(y)).join(",")})`);
        else c.push(`x.${id(k)} ${OPS[op]} ${arg(x)}`);
      }
      return c.length ? " where " + c.join(" and ") : "";
    };
    const cols = () => (q.get("select") || "*").split(",").map((k) => (k === "*" ? "x.*" : "x." + id(k))).join(",");
    const rep = pre.includes("return=representation");
    try {
      let sql, ok = 200;
      const m = init.method || "GET";
      if (m === "GET") sql = `select ${cols()} from ${t} x${donde()}` + (q.get("order") ? " order by " + q.get("order").split(",").map((o) => { const [k, d] = o.split("."); return "x." + id(k) + (d === "desc" ? " desc" : ""); }).join(",") : "") + ` limit ${Math.min(1000, Number(q.get("limit") || 1000))} offset ${Number(q.get("offset") || 0)}`;
      else if (m === "POST") {
        const filas = [].concat(JSON.parse(init.body)), ks = Object.keys(filas[0]);
        if (filas.some((f) => Object.keys(f).sort().join() !== [...ks].sort().join())) return dar(400, { code: "PGRST102", message: "All object keys must match" });
        const c = q.get("on_conflict"), dup = pre.includes("ignore-duplicates") ? " do nothing" : pre.includes("merge-duplicates") ? " do update set " + ks.map((k) => `${id(k)}=excluded.${id(k)}`).join(",") : "";
        sql = `insert into ${t} as x (${ks.map(id).join(",")}) select ${ks.map((k) => "j." + id(k)).join(",")} from json_populate_recordset(null::${t}, ${arg(JSON.stringify(filas))}::json) j${c && dup ? ` on conflict (${c.split(",").map(id).join(",")})${dup}` : ""}`;
        ok = 201;
      } else if (m === "PATCH") {
        const b = JSON.parse(init.body);
        sql = `update ${t} x set ${Object.keys(b).map((k) => `${id(k)}=j.${id(k)}`).join(",")} from json_populate_record(null::${t}, ${arg(JSON.stringify(b))}::json) j${donde()}`;
      } else return dar(405, {});
      const datos = await pg.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        if (m !== "GET" && !rep) { await tx.query(sql, args); return undefined; }
        const r = await tx.query(`with r as (${sql}${m === "GET" ? "" : " returning x.*"}) select coalesce(json_agg(r), '[]')::text as j from r`, args);
        return r.rows[0].j;
      });
      return datos === undefined ? dar(m === "POST" ? 201 : 204) : dar(ok, datos);
    } catch (e) { return dar(HTTP[e.code] || 400, { code: e.code, message: e.message }); }
  };
  return { fetch: fetchFn, est, cfg: { url: "http://pg.local", key: "local" } };
}
