// ============================================================
//  Supabase FALSO para pruebas sin red (servidor HTTP local, PostgREST mínimo)
// ------------------------------------------------------------
//  Imita lo que usan las funciones: GET con filtros eq./is./in., POST con
//  on_conflict + Prefer resolution/return, PATCH con filtros. Aplica las
//  mismas restricciones que la base real (01_esquema.sql + tablas viejas):
//   - únicos: suscriptores.email, codigos_descuento.codigo, FV20 y FV10 por email,
//     clientes.email, pedidos.referencia
//   - checks: correos en minúsculas, formato y tipo de código
//   - permisos: UPDATE por columnas como en 06_app_ventas.sql (403 si no)
//   - los valores por defecto que pone el disparador de 06_app_ventas.sql
//  crearBaseFalsa() = la misma base sin servidor HTTP (fetch en memoria).
//  Modos de falla: srv.modo = "ok" | "caido" (503) | "lento" (no contesta a tiempo)
// ============================================================
import http from "node:http";
import crypto from "node:crypto";

export const CLAVE = "clave-de-prueba-service-role";

const UNICOS = {
  suscriptores: [["email"]],
  codigos_descuento: [["codigo"], ["email", (f) => f.tipo === "FV20"], ["email", (f) => f.tipo === "FV10"]],
  clientes: [["email"]],
  pedidos: [["referencia"], ["idem"]],
  pedidos_items: [["id"]],
  gastos: [["idem"], ["clave_importacion"]],
  app_codigos: [["correo_hash"]]
};
// null = todas. pruebas/sql-app.mjs comprueba contra Postgres que coincide con el SQL.
export const UPDATE_OK = {
  suscriptores: null, codigos_descuento: null, clientes: null, app_codigos: null,
  pedidos: ["quitado_en", "estado", "estado_pago", "canal", "medio_pago", "metodo_pago", "transportadora", "guia", "comprobante_en", "pagado_en", "despachado_en", "entregado_en", "aviso_pagado_en", "aviso_despacho", "cambio_id", "cliente_nombre", "cliente_email", "cliente_telefono", "cliente_documento", "direccion", "ciudad", "notas", "fecha_pedido", "subtotal", "descuento", "descuento_pct", "total", "items_lote", "meta_ok", "meta_enviado_en"],
  pedidos_items: [], gastos: ["borrado_en"]
};
const sinPermiso = (t, campos) => UPDATE_OK[t] && campos.some((c) => !UPDATE_OK[t].includes(c));
const PEDIDO_NUEVO = { quitado_en: null, canal: null, medio_pago: null, estado: null, descuento_pct: null, transportadora: null, guia: null, comprobante_en: null, pagado_en: null, despachado_en: null, entregado_en: null, aviso_pagado_en: null, aviso_despacho: null, revisar: null, idem: null, cambio_id: null, items_lote: null, notas: null, payload_raw: null, codigo_descuento: null, meta_ok: null, meta_enviado_en: null };
function disparador(f) {
  const ahora = new Date().toISOString(), forma = f.payload_raw && f.payload_raw.formaPago;
  if (!f.estado) f.estado = f.estado_pago === "APPROVED" ? "pagado" : "por_verificar";
  if (!f.canal) f.canal = ["app", "excel", "manual"].includes(f.origen) ? "otro" : "web";
  if (!f.medio_pago) f.medio_pago = forma === "transferencia" ? "llave" : f.metodo_pago === "bold" ? "bold" : f.origen === "webhook" || ["wompi", "pse"].includes(String(f.metodo_pago || "").toLowerCase()) ? "wompi" : "otro";
  if (f.estado === "pagado" && !f.pagado_en && !["app", "excel"].includes(f.origen)) f.pagado_en = ahora;
  if (f.origen === "webhook" && f.estado === "pagado" && !f.aviso_pagado_en) f.aviso_pagado_en = ahora;
}
const DEFECTOS = {
  suscriptores: () => ({ id: crypto.randomUUID(), origen: "otro", baja: false, es_prueba: false, notas: null, metodo: null, creado_en: new Date().toISOString() }),
  codigos_descuento: () => ({ usado: false, usado_en: null, referencia_pedido: null, origen: null, creado_en: new Date().toISOString() }),
  clientes: () => ({ id: crypto.randomUUID(), creado_en: new Date().toISOString() }),
  pedidos: () => ({ ...PEDIDO_NUEVO, id: crypto.randomUUID(), estado_pago: "APPROVED", origen: "webhook", fecha_pedido: new Date().toISOString(), creado_en: new Date().toISOString() }),
  pedidos_items: () => ({ id: crypto.randomUUID(), categoria: null, lote: null }),
  gastos: () => ({ id: crypto.randomUUID(), idem: null, notas: null, borrado_en: null, clave_importacion: null, creado_en: new Date().toISOString() }),
  app_codigos: () => ({ intentos: 0, usado: false, envios: 1, ventana_desde: new Date().toISOString() })
};

function revisar(t, f) {
  const minus = (e) => e == null || e === String(e).trim().toLowerCase();
  if ((t === "suscriptores" || t === "codigos_descuento") && !minus(f.email)) return "check email en minúsculas";
  if (t === "suscriptores" && !["circulo", "vip", "compra", "otro"].includes(f.origen)) return "check origen";
  if (t === "codigos_descuento") {
    if (!/^FV(10|15|20)-[A-Z0-9]{7}$/.test(f.codigo)) return "check formato";
    if (f.codigo.slice(0, 4) !== f.tipo) return "check tipo";
  }
  return null;
}

function filtrar(filas, params) {
  let r = filas;
  for (const [k, v] of params) {
    if (["select", "on_conflict", "order", "limit", "offset"].includes(k)) continue;
    const [op, ...resto] = v.split(".");
    const val = resto.join(".");
    if (op === "eq") r = r.filter((f) => String(f[k]) === val);
    else if (op === "is") r = r.filter((f) => (val === "null" ? f[k] == null : String(!!f[k]) === val));
    else if (op === "in") { const set = val.replace(/^\(|\)$/g, "").split(","); r = r.filter((f) => set.includes(String(f[k]))); }
    else if (op === "gte" || op === "lt") {
      const n = (x) => (/^\d{4}-\d\d-\d\d/.test(x) ? Date.parse(x) : Number(x));
      r = r.filter((f) => f[k] != null && (op === "gte" ? n(f[k]) >= n(val) : n(f[k]) < n(val)));
    }
    else throw new Error("operador no soportado en el falso: " + op);
  }
  return r;
}
function paginar(filas, q) {
  let r = [...filas];
  for (const c of String(q.get("order") || "").split(",").filter(Boolean).reverse()) {
    const [k, d] = c.split("."), s = d === "desc" ? -1 : 1;
    r.sort((a, b) => (a[k] === b[k] ? 0 : (a[k] > b[k] ? 1 : -1) * s));
  }
  const o = Number(q.get("offset") || 0);
  return r.slice(o, o + Math.min(1000, Number(q.get("limit") || 1000)));
}

/** La base en memoria: srv.fetch(url, init) responde como PostgREST. */
export function crearBaseFalsa() {
  const db = { suscriptores: [], codigos_descuento: [], clientes: [], pedidos: [], pedidos_items: [], gastos: [], app_codigos: [] };
  const srv = { db, modo: "ok", llamadas: [], url: "http://base-falsa.local" };
  srv.cfg = { url: srv.url, key: CLAVE };
  srv.fetch = async (url, init = {}) => {
    const h = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    await new Promise((r) => setImmediate(r)); // deja que las peticiones simultáneas se crucen
    const { st, d } = await atender(srv, { method: init.method || "GET", url: String(url).replace(/^https?:\/\/[^/]+/, ""), headers: h }, init.body || "");
    return new Response(d === undefined || st === 204 ? null : JSON.stringify(d), { status: st });
  };
  return srv;
}

async function atender(srv, req, cuerpo) {
  const u = new URL(req.url, "http://x");
  srv.llamadas.push({ metodo: req.method, ruta: u.pathname + u.search });
  const json = (st, d) => ({ st, d });
  if (srv.modo === "caido") return json(503, { message: "servicio no disponible (simulado)" });
  if (srv.modo === "lento") { await new Promise((r) => setTimeout(r, 6000)); return json(503, {}); }
  if (req.headers.apikey !== CLAVE || req.headers.authorization !== "Bearer " + CLAVE) return json(401, { message: "clave inválida" });
  const db = srv.db;
  const m = u.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
  if (!m || !db[m[1]]) return json(404, { message: "tabla no existe" });
  const t = m[1], tabla = db[t], params = [...u.searchParams];
  const prefer = String(req.headers.prefer || "");
  const rep = prefer.includes("return=representation");
  try {
    if (req.method === "GET") return json(200, structuredClone(paginar(filtrar(tabla, params), u.searchParams)));
    if (req.method === "POST") {
      const entrada = JSON.parse(cuerpo);
      const filas = Array.isArray(entrada) ? entrada : [entrada];
      const onc = u.searchParams.get("on_conflict");
      const salida = [];
      for (const f0 of filas) {
        const f = { ...DEFECTOS[t](), ...f0 };
        if (t === "pedidos") disparador(f);
          const err = revisar(t, f);
        if (err) return json(400, { code: "23514", message: err });
        const choque = tabla.find((x) => UNICOS[t].some(([col, cond]) => (!cond || (cond(x) && cond(f))) && x[col] != null && x[col] === f[col]));
        if (choque) {
          if (onc && prefer.includes("resolution=ignore-duplicates")) continue;
          if (onc && prefer.includes("resolution=merge-duplicates")) {
            if (sinPermiso(t, Object.keys(f0))) return json(403, { code: "42501", message: "permission denied" });
            Object.assign(choque, f0); salida.push(choque); continue;
          }
          return json(409, { code: "23505", message: "duplicate key value violates unique constraint" });
        }
        tabla.push(f); salida.push(f);
      }
      return rep ? json(201, structuredClone(salida)) : json(201);
    }
    if (req.method === "PATCH") {
      const cambios = JSON.parse(cuerpo);
      if (sinPermiso(t, Object.keys(cambios))) return json(403, { code: "42501", message: "permission denied for table " + t });
      const afectadas = filtrar(tabla, params);
      for (const f of afectadas) Object.assign(f, cambios);
      return rep ? json(200, structuredClone(afectadas)) : json(204);
    }
    if (req.method === "DELETE") return json(403, { code: "42501", message: "permission denied (sin DELETE)" });
    return json(405, { message: "método" });
  } catch (e) {
    return json(500, { message: e.message });
  }
}

export async function iniciarSupabaseFalso() {
  const srv = crearBaseFalsa();
  const server = http.createServer(async (req, res) => {
    let cuerpo = "";
    for await (const c of req) cuerpo += c;
    const { st, d } = await atender(srv, req, cuerpo);
    // Connection: close -> sin conexiones vivas que impidan terminar la prueba.
    res.writeHead(st, { "Content-Type": "application/json", Connection: "close" });
    res.end(d === undefined ? "" : JSON.stringify(d));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  srv.url = `http://127.0.0.1:${server.address().port}`;
  srv.cfg = { url: srv.url, key: CLAVE };
  srv.cerrar = () => new Promise((r) => { server.closeAllConnections && server.closeAllConnections(); server.close(r); });
  return srv;
}
