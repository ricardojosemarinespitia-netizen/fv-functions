// Escenarios de la app de ventas. Los corre test/app.test.mjs (base en memoria) y
// pruebas/sql-app.mjs (Postgres real con 06_app_ventas.sql). Sin red.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { procesarApp } from "../netlify/functions/lib/app/http.js";
import { crearSesion, leerSesion, autorizados } from "../netlify/functions/lib/app/acceso.js";
import { avisarPush, armarAviso, endpointValido, clavesVapid } from "../netlify/functions/lib/app/push.js";
import { procesarTransferencia } from "../netlify/functions/lib/transferencia.js";
import { registrarEnSupabase } from "../netlify/functions/lib/supabase-pedidos.js";
import { procesarDatosEnvio } from "../netlify/functions/lib/datos-envio.js";
import { procesarVenta } from "../netlify/functions/ventas-registrar.js";
import { _reiniciarLimites } from "../netlify/functions/lib/correos.js";

const O = "https://felipevergel.com", CORREO = "taller@example.com";
export const almacen = () => { const m = new Map(); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); }, delete: async (k) => { m.delete(k); }, list: async ({ prefix = "" } = {}) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }) }; };
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(40, 1)]).toString("base64");

/** base = {cfg, fetch, filas(t), insertar(t, obj), limpiar(), fallar(bool)} */
export async function correr(base) {
  let ok = 0, mal = 0, e;
  const preparar = async () => {
    await base.limpiar(); base.fallar(false); _reiniciarLimites();
    const env = { APP_CORREOS: `Felipe Vergel <${CORREO}>, otra@example.com`, SUPABASE_URL: "x", SUPABASE_SERVICE_KEY: "clave-larga-de-prueba", RESEND_API_KEY: "re_falsa", RESEND_FROM: "Felipe Vergel <pedidos@felipevergel.com>", EMAIL_FELIPE: "avisos@example.com", BLACK_FRIDAY_ACTIVO: "false", URL: "https://fn.example" };
    const correos = [];
    // Sin memoria de claves a propósito: así una repetición se vería aunque Resend la frenara.
    const resend = async (_u, i) => { await new Promise((r) => setTimeout(r, 2)); correos.push({ clave: i.headers["Idempotency-Key"], ...JSON.parse(i.body) }); return new Response("{}", { status: resend.s }); };
    resend.s = 200;
    e = { env, correos, resend, avisos: [], transf: almacen(), push: almacen(), ahora: undefined };
    e.deps = () => ({ env, db: base.cfg, dbFetch: base.fetch, fetchFn: resend, pushStore: e.push, transfStore: e.transf, pisoMs: 0, ahora: e.ahora });
    e.depsT = () => ({ store: e.transf, env, db: base.cfg, dbFetch: base.fetch, fetchFn: resend, estadoDeCodigo: async () => "valido", avisar: async (t, d) => { e.avisos.push([t, d]); } });
    e.token = crearSesion(CORREO, env).token;
  };
  const llamar = async (accion, cuerpo, { params = {}, token = e.token, origen = O, metodo, ip = "1.1.1.1", texto } = {}) => {
    const r = await procesarApp({ metodo: metodo || (cuerpo || texto ? "POST" : "GET"), origen, ip, params: new URLSearchParams({ accion, ...params }), autorizacion: token ? "Bearer " + token : "", cuerpo: texto || (cuerpo ? JSON.stringify(cuerpo) : "") }, e.deps());
    return { s: r.status, h: r.headers, ...(r.body ? JSON.parse(r.body) : {}) };
  };
  const prueba = async (n, f) => {
    const gritos = [], err = console.error; console.error = (...a) => gritos.push(a.join(" "));
    try { await preparar(); await f(gritos); ok++; console.log("  ok  " + n); } catch (x) { mal++; process.exitCode = 1; console.log("  FALLA " + n + "\n", x, gritos.slice(0, 5)); } finally { console.error = err; }
  };
  const venta = (x = {}) => ({ idem: crypto.randomUUID(), fecha: "2026-12-20", cliente: "Cliente de Prueba", correo: "cliente@example.com", canal: "whatsapp", medio_pago: "nequi", estado: "por_verificar", items: [{ producto_id: "lampara-caribe-brisa", nombre: "x", categoria: "x", color: "Azul", cantidad: 2, precio: 299000 }], ...x });
  const crear = async (x) => { const r = await llamar("pedido-nuevo", venta(x)); assert.equal(r.s, 200, JSON.stringify(r)); return r.pedido; };
  const REF = "FV-1788187888658-JG258";
  const pedidoWeb = (x = {}) => ({ ref: REF, fullName: "Ana Prueba", email: "ana@example.com", phone: "3001234567", docId: "1", address: "Calle 10", city: "Bogotá", department: "Cundinamarca", notes: "para regalo", deliveryMethod: "domicilio", paymentMethod: "whatsapp", formaPago: "transferencia", discountCode: "FV10-ABCDEFG", cart: [{ id: "bandeja-folia-hoja-xl", qty: 1, name: "Folia XL", color: "Ámbar", price: 1 }], ...x });
  const comprobante = async (p = pedidoWeb()) => {
    const r = await procesarTransferencia({ metodo: "POST", origen: O, ip: "2.2.2.2", tipoContenido: "application/json", cuerpo: JSON.stringify({ pedido: p, comprobante: { nombre: "x", base64: PNG } }) }, e.depsT());
    assert.equal(r.status, 200, r.body);
    return (await e.transf.get(p.ref)).llave;
  };
  const aprobarCorreo = (t, ref = REF) => procesarTransferencia({ metodo: "POST", tipoContenido: "application/x-www-form-urlencoded", cuerpo: new URLSearchParams({ ref, t }).toString() }, e.depsT());
  const codigo10 = () => base.insertar("codigos_descuento", { codigo: "FV10-ABCDEFG", tipo: "FV10", email: "ana@example.com", origen: "circulo" });
  const alCliente = (d) => e.correos.filter((c) => c.to[0] === d);
  const codigoEn = (c) => /entrar al taller: (\d{6})/.exec(c.text)[1];

  // ── Guía con foto ──
  // JPEG mínimo con medidas reales en su cabecera; la marca sirve para buscar que no quede guardado en ninguna parte.
  const MARCA = "MARCA-PRIVADA-DE-LA-FOTO";
  const jpeg = (ancho = 1200, alto = 900, relleno = 900) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, alto >> 8, alto & 255, ancho >> 8, ancho & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0, 2]), Buffer.from(MARCA), Buffer.alloc(relleno, 7), Buffer.from([0xff, 0xd9])]).toString("base64");
  const LEIDO = { destinatario: "Cliente De Prueba", ciudad: "Cali", direccion: "Calle 5 # 38-25", fecha: "2026-12-23" };
  const guiaDe = (p, x = {}) => ({ id: p.id, desde: p.estado, transportadora: "Servientrega", guia: "2152601815", foto: jpeg(), leido: LEIDO, ...x });
  const enTaller = (x = {}) => crear({ estado: "en_produccion", celular: "3001234567", documento: "1098765432", ciudad: "Cali", direccion: "Calle 5", ...x });
  const alC = () => e.correos.filter((c) => c.to[0] === "cliente@example.com");

  await prueba("guía: despacha, manda la foto con los datos y no la guarda en ninguna parte", async (gritos) => {
    const p = await enTaller(), antes = e.correos.length, r = await llamar("pedido-guia", guiaDe(p, { guia: " 21526 01815 " }));
    assert.deepEqual([r.s, r.correo, r.pedido.estado, r.pedido.guia, r.pedido.transportadora], [200, "enviado", "despachado", "2152601815", "Servientrega"], JSON.stringify(r)); assert.ok(r.pedido.despachado_en);
    assert.equal(e.correos.length, antes + 2); const c = alC().at(-1);
    const copia = e.correos.slice(antes).find((x) => /^Copia · /.test(x.subject)); assert.ok(copia && copia !== c); assert.equal(copia.html, c.html); assert.deepEqual(copia.attachments, c.attachments); assert.ok(!copia.to.includes(c.to[0])); assert.match(c.html, />Felipe Vergel<\/span>/);
    const a = c.attachments.find((x) => x.content_id === "guia"); assert.equal(a.content, guiaDe(p).foto); assert.equal(a.filename, "guia-2152601815.jpg"); assert.match(c.html, /src="cid:guia"/);
    for (const t of ["2152601815", "Servientrega", "Cliente De Prueba", "Cali", "Calle 5 # 38-25", "23 de diciembre de 2026"]) assert.ok(c.html.includes(t) && c.text.includes(t), t);
    assert.match(c.html, /href="https:\/\/mobile\.servientrega\.com[^"]*Guia=2152601815"/); assert.match(c.html, /\/guia\/#servientrega\.2152601815"/);
    const todo = JSON.stringify([await base.filas("pedidos"), [...e.push.m], [...e.transf.m], gritos, r]); assert.ok(!todo.includes(MARCA) && !todo.includes(guiaDe(p).foto.slice(40, 90)), "la foto quedó guardada");
  });
  await prueba("guía: doble toque, respuesta perdida y repetir no duplican ni el cambio ni el correo", async () => {
    const p = await enTaller(), n = alC().length, dos = await Promise.all([1, 2, 3].map(() => llamar("pedido-guia", guiaDe(p))));
    assert.deepEqual(dos.map((r) => r.s), [200, 200, 200], JSON.stringify(dos)); assert.equal(new Set(alC().slice(n).map((c) => c.clave)).size, 1, "a la vez: misma clave, y Resend entrega uno solo"); const van = alC().length;
    const otra = await llamar("pedido-guia", guiaDe(p)); assert.deepEqual([otra.s, otra.correo], [200, "no"]); assert.equal(alC().length, van); assert.equal(otra.pedido.despachado_en, dos[0].pedido.despachado_en);
  });
  await prueba("guía: si el correo falla queda despachado y se puede repetir solo el correo", async () => {
    const p = await enTaller(); e.resend.s = 500; const r = await llamar("pedido-guia", guiaDe(p)); assert.deepEqual([r.s, r.correo, r.pedido.estado], [200, "fallo", "despachado"]);
    e.resend.s = 200; const n = alC().length, v = await llamar("pedido-guia", guiaDe(r.pedido)); assert.deepEqual([v.s, v.correo], [200, "enviado"]); assert.equal(alC().length, n + 1);
  });
  await prueba("guía: un despachado sin guía la recibe después; con otra guía o cambiado en otro celular, no", async () => {
    const p = await enTaller(), d = await llamar("pedido-estado", { id: p.id, estado: "despachado", desde: "en_produccion", transportadora: "Envía", avisar: true }); assert.equal(d.correo, "enviado");
    const r = await llamar("pedido-guia", guiaDe(d.pedido, { transportadora: "Envía", guia: "014165797543" })); assert.deepEqual([r.s, r.correo, r.pedido.guia, r.pedido.despachado_en], [200, "enviado", "014165797543", d.pedido.despachado_en]);
    const n = alC().length;
    for (const x of [guiaDe(r.pedido), guiaDe(p)]) { const m = await llamar("pedido-guia", x); assert.deepEqual([m.s, m.error, m.pedido.guia], [409, "ya-cambio", "014165797543"]); }
    const q = await crear({ estado: "pagado", celular: "3001234567", documento: "1098765432", ciudad: "Cali", direccion: "Calle 5" }); assert.equal((await llamar("pedido-guia", guiaDe(q, { desde: "en_produccion" }))).s, 409); assert.equal((await llamar("pedido-guia", guiaDe(q))).s, 400); assert.equal(alC().length, n);
  });
  await prueba("guía: sin datos de envío, en persona o con una foto o un número que no sirven, no cambia nada", async () => {
    const f = await enTaller({ ciudad: "", direccion: "" }).catch(() => null), p = await enTaller();
    if (f) { const r = await llamar("pedido-guia", guiaDe(f)); assert.deepEqual([r.s, r.error], [400, "faltan-datos"]); assert.match(r.mensaje, /ciudad, dirección/); }
    const txt = (s) => Buffer.from(s).toString("base64");
    for (const x of [{ foto: "" }, { foto: undefined }, { foto: PNG }, { foto: txt("<svg onload=alert(1)>".repeat(60)) }, { foto: "no es base64 !!" }, { foto: jpeg(20, 20) }, { foto: jpeg(9000, 9000) }, { foto: jpeg().slice(0, -8) }, { foto: "data:image/jpeg;base64," + jpeg() },
      { guia: "" }, { guia: "12" }, { guia: "ABCDEFGH" }, { guia: "2152601815<b>" }, { guia: "https://x.co/1234" }, { transportadora: "" }, { transportadora: "Entrega en persona" }, { desde: "pagado" }, { leido: { fecha: "ayer" } }]) {
      const r = await llamar("pedido-guia", guiaDe(p, x)); assert.equal(r.s, 400, JSON.stringify([Object.keys(x), String(Object.values(x)[0]).slice(0, 30), r]).slice(0, 400));
    }
    const grande = await llamar("pedido-guia", guiaDe(p, { foto: jpeg(1200, 900, 3.4 * 1024 * 1024) })); assert.equal(grande.s, 400);
    assert.equal((await llamar("pedido-guia", guiaDe(p), { token: "" })).s, 401); assert.equal((await llamar("pedido-guia", guiaDe(p, { id: crypto.randomUUID() }))).s, 404);
    assert.equal((await llamar("pedido-nuevo", { ...venta(), notas: "x".repeat(40000) })).s, 400, "las demás acciones siguen con el tope pequeño");
    assert.equal(alC().length, 0); assert.equal((await llamar("pedidos", null, { params: { estado: "en_produccion" } })).pedidos.find((x) => x.id === p.id).guia, null);
  });
  await prueba("guía: lo transcrito sale escapado y hay tope de envíos por pedido", async () => {
    const p = await enTaller(), r = await llamar("pedido-guia", guiaDe(p, { transportadora: "<b>Otra</b>", leido: { destinatario: "<img src=x onerror=alert(1)>", ciudad: '"><script>', direccion: "<a href=//malo>" } })); assert.equal(r.s, 200, JSON.stringify(r));
    const h = alC().at(-1).html; for (const t of ["<img src=x", "<script>", "<a href=//malo", "<b>Otra"]) assert.ok(!h.includes(t), t); assert.ok(h.includes("&lt;img src=x")); assert.ok(!/mobile\.servientrega/.test(h));
    let s; for (let k = 0; k < 14; k++) s = (await llamar("pedido-guia", guiaDe(p, { transportadora: "<b>Otra</b>" }))).s; assert.equal(s, 429);
  });

  // ── Acceso ──
  await prueba("acceso: sin configurar falla cerrado; sin sesión o con sesión falsa no se ve nada", async () => {
    for (const k of ["APP_CORREOS", "SUPABASE_SERVICE_KEY"]) { const v = e.env[k]; delete e.env[k]; assert.equal((await llamar("pedidos")).s, 500); assert.equal((await llamar("entrar", { correo: CORREO })).s, 500); e.env[k] = v; }
    for (const a of ["pedidos", "gastos", "resumen", "push-clave"]) assert.equal((await llamar(a, null, { token: "" })).s, 401, a);
    for (const a of ["pedido-nuevo", "pedido-estado", "pedido-editar", "gasto-nuevo", "gasto-borrar", "push-alta", "push-baja"]) assert.equal((await llamar(a, { x: 1 }, { token: "" })).s, 401, a);
    const [v, c, f] = e.token.split(".");
    const otro = Buffer.from(JSON.stringify({ c: "intruso@example.com", x: 9e15 })).toString("base64url");
    for (const t of [`${v}.${otro}.${f}`, `${v}.${c}.${"A".repeat(43)}`, c, "v1..", e.token + "x"]) assert.equal((await llamar("pedidos", null, { token: t })).s, 401);
    assert.equal(leerSesion("Bearer " + e.token, e.env, Date.now() + 91 * 864e5), null, "vence a los 90 días");
    assert.equal(leerSesion("Bearer " + e.token, { ...e.env, APP_CORREOS: "otra@example.com" }), null, "quitar el correo lo saca");
    assert.equal(leerSesion("Bearer " + e.token, { ...e.env, SUPABASE_SERVICE_KEY: "otra" }), null);
    assert.equal((await llamar("pedidos", null, { origen: "https://malo.example" })).s, 403);
    const pre = await llamar("pedidos", null, { metodo: "OPTIONS", token: "" }); assert.equal(pre.s, 204); assert.match(pre.h["Access-Control-Allow-Headers"], /Authorization/);
    assert.equal((await llamar("constructor")).s, 404); assert.equal((await llamar("pedido-nuevo")).s, 400);
    assert.deepEqual([...autorizados({ APP_CORREOS: "Ana Ruiz <A@B.co>; mal, luz.diaz@c.co" })], [["a@b.co", "Ana Ruiz"], ["luz.diaz@c.co", "Luz"]]);
  });
  await prueba("acceso: responde igual exista o no; el código entra una vez y queda solo como huella", async () => {
    const a = await llamar("entrar", { correo: "nadie@example.com" }), b = await llamar("entrar", { correo: " Taller@Example.com " });
    assert.deepEqual([a.s, a.ok, Object.keys(a)], [b.s, b.ok, Object.keys(b)]); assert.equal(e.correos.length, 1); assert.deepEqual(e.correos[0].to, [CORREO]);
    const cod = codigoEn(e.correos[0]), guardado = JSON.stringify(await base.filas("app_codigos")); assert.ok(!guardado.includes(cod) && !guardado.includes(CORREO));
    assert.equal((await llamar("verificar", { correo: "nadie@example.com", codigo: cod })).s, 401);
    const dos = await Promise.all([1, 2].map(() => llamar("verificar", { correo: CORREO, codigo: cod }))); assert.deepEqual(dos.map((r) => r.s).sort(), [200, 401], "un solo uso");
    const r = dos.find((x) => x.s === 200); assert.equal(r.nombre, "Felipe Vergel"); assert.equal((await llamar("pedidos", null, { token: r.token })).s, 200);
  });
  await prueba("acceso: 30 intentos a la vez no pasan de 5; vence a los 10 minutos; 5 envíos por hora", async () => {
    await llamar("entrar", { correo: CORREO }); const cod = codigoEn(e.correos[0]), malo = cod === "000000" ? "000001" : "000000";
    await Promise.all(Array.from({ length: 30 }, (_, i) => llamar("verificar", { correo: CORREO, codigo: malo }, { ip: "9.9.9." + i })));
    assert.ok((await base.filas("app_codigos"))[0].intentos <= 5); _reiniciarLimites();
    for (let i = 0; i < 5; i++) await llamar("verificar", { correo: CORREO, codigo: malo });
    assert.equal((await llamar("verificar", { correo: CORREO, codigo: cod })).s, 401, "agotado: ni el bueno sirve");
    await llamar("entrar", { correo: CORREO }); e.ahora = Date.now() + 11 * 60e3; assert.equal((await llamar("verificar", { correo: CORREO, codigo: codigoEn(e.correos[1]) })).s, 401, "vencido"); e.ahora = undefined;
    for (let i = 0; i < 6; i++) { _reiniciarLimites(); assert.equal((await llamar("entrar", { correo: CORREO })).s, 200); }
    assert.equal(e.correos.length, 5);
  });

  // ── Pedidos ──
  await prueba("venta nueva: el total lo calcula el servidor y el doble toque no la duplica", async () => {
    const b = venta({ descuento_pct: 10, total: 1, celular: "300 000 0000", notas: "frágil" });
    const [x, y] = await Promise.all([llamar("pedido-nuevo", b), llamar("pedido-nuevo", b)]);
    assert.equal(x.s, 200, JSON.stringify(x)); assert.equal(y.s, 200); assert.equal(x.pedido.id, y.pedido.id);
    assert.equal((await base.filas("pedidos")).length, 1); assert.equal((await base.filas("pedidos_items")).length, 1);
    const p = x.pedido; assert.deepEqual([p.subtotal, p.descuento, p.envio, p.total, p.origen, p.fecha, p.canal, p.comprobante], [598000, 59800, 0, 538200, "app", "2026-12-20", "whatsapp", false]);
    assert.deepEqual([p.items[0].nombre, p.items[0].categoria, p.items[0].imagen], ["Lámpara Caribe Brisa", "lamparas", "/img/lampara-caribe-brisa/lampara-caribe-brisa-01.jpg"]);
    assert.equal(e.correos.length, 0);
  });
  await prueba("si se cae después de crear el pedido, repetir completa las piezas", async () => {
    const b = venta(), f = base.fetch; base.fetch = async (u, i) => (i && i.method === "POST" && u.includes("pedidos_items") ? new Response("{}", { status: 400 }) : f(u, i));
    assert.equal((await llamar("pedido-nuevo", b)).s, 500); base.fetch = f;
    const r = await llamar("pedido-nuevo", b); assert.equal(r.s, 200); assert.equal(r.pedido.items.length, 1); assert.equal((await base.filas("pedidos")).length, 1);
  });
  await prueba("datos malos: 400 con mensaje, y nada queda guardado", async () => {
    const it = venta().items[0];
    const malos = [{ idem: "x" }, { fecha: "2026-02-30" }, { fecha: "20/12/2026" }, { cliente: "  " }, { cliente: "a".repeat(101) }, { cliente: { a: 1 } }, { correo: "no-es" }, { canal: "tiktok" }, { medio_pago: "toString" }, { estado: "revisar" }, { descuento_pct: 101 }, { descuento_pct: "10" }, { items: [] }, { items: Array(31).fill(it) },
      { items: [{ ...it, cantidad: 0 }] }, { items: [{ ...it, cantidad: 1.5 }] }, { items: [{ ...it, precio: -1 }] }, { items: [{ ...it, precio: 1e9 }] }, { items: [{ ...it, producto_id: "constructor" }] }, { items: [{ ...it, producto_id: null, nombre: "" }] }];
    for (const m of malos) { const r = await llamar("pedido-nuevo", venta(m)); assert.equal(r.s, 400, JSON.stringify(m).slice(0, 80)); assert.ok(r.mensaje && r.error); }
    assert.equal((await llamar("pedido-nuevo", null, { texto: "{mal" })).s, 400); assert.equal((await llamar("pedido-nuevo", venta({ notas: "a".repeat(40000) }))).s, 400);
    for (const params of [{ mes: "2026-13" }, { mes: "2026-01&or=(id.gt.0)" }, { estado: "pagado)" }]) assert.equal((await llamar("pedidos", null, { params })).s, 400);
    for (const id of ["1", "eq.1", "x' or 1=1"]) assert.equal((await llamar("pedido-estado", { id, estado: "pagado", desde: "por_verificar" })).s, 400);
    assert.equal((await llamar("pedido-estado", { id: crypto.randomUUID(), estado: "pagado", desde: "por_verificar" })).s, 404);
    assert.equal((await base.filas("pedidos")).length, 0);
  });
  await prueba("lista: filtra por estado, mes (hora de Colombia) y búsqueda sin tildes; los conteos cuadran", async () => {
    await crear({ cliente: "Zoé Núñez" }); await crear({ estado: "entregado", fecha: "2026-11-30" }); await crear({ estado: "pagado", canal: "feria", items: [{ producto_id: null, nombre: "Fuente (especial), 50%", categoria: "otros", color: "", cantidad: 1, precio: 100 }] });
    const t = await llamar("pedidos"); assert.equal(t.pedidos.length, 3); assert.deepEqual([t.conteos.por_verificar, t.conteos.entregado, t.conteos.pagado, t.conteos.cancelado], [1, 1, 1, 0]);
    const v = await llamar("pedidos", null, { params: { estado: "pagado" } }); assert.equal(v.pedidos.length, 1); assert.equal(v.conteos.entregado, 1);
    assert.equal((await llamar("pedidos", null, { params: { mes: "2026-11" } })).pedidos.length, 1);
    for (const [q, n] of [["nunez ZOE", 1], ["fuente (especial), 50%", 1], ["azul", 2], ["*", 0], ["%", 1]]) assert.equal((await llamar("pedidos", null, { params: { q } })).pedidos.length, n, q);
  });
  await prueba("estados: avanza, avisa el despacho una vez, vuelve atrás sin correo y responde 409 con lo actual", async () => {
    const p = await crear({ estado: "pagado" }), paso = (estado, desde, x = {}) => llamar("pedido-estado", { id: p.id, estado, desde, ...x });
    const dos = await Promise.all([paso("en_produccion", "pagado"), paso("en_produccion", "pagado")]);
    assert.deepEqual(dos.map((r) => r.s).sort(), [200, 409]); assert.equal(dos.find((r) => r.s === 409).pedido.estado, "en_produccion");
    const d = await paso("despachado", "en_produccion", { transportadora: "Servientrega", guia: "ABC-123", avisar: true });
    assert.equal(d.correo, "enviado"); assert.ok(d.pedido.despachado_en && d.pedido.pagado_en); assert.equal(e.correos.length, 2, "cliente y copia a Felipe");
    const c = alC()[0]; assert.deepEqual(c.to, ["cliente@example.com"]); assert.match(c.subject, /en camino/); assert.match(c.html, /Servientrega/); assert.match(c.html, /ABC-123/);
    const fuera = c.html.replace(/<a href="[^"]*" style="display:inline-block;padding:21px[\s\S]*?<\/a>/g, ""); assert.ok(!/<a /.test(fuera), "todo enlace es un botón");
    const a = await paso("en_produccion", "despachado"); assert.equal(a.correo, "no"); assert.equal(a.pedido.despachado_en, null);
    assert.deepEqual([a.pedido.guia, a.pedido.transportadora], [null, null], "al devolverlo no queda la guía vieja");
    assert.equal((await paso("despachado", "en_produccion", { transportadora: "Servientrega", guia: "ABC-123", avisar: true })).correo, "no", "mismo aviso, no se repite");
    assert.equal((await paso("despachado", "despachado", { guia: "ABC-999", avisar: true })).correo, "enviado", "guía corregida sí avisa");
    const f = await paso("entregado", "despachado", { avisar: true }); assert.equal(f.correo, "no"); assert.ok(f.pedido.entregado_en); assert.equal(e.correos.length, 4);
    assert.equal((await paso("cancelado", "entregado")).pedido.estado, "cancelado"); assert.equal((await paso("pagado", "cancelado", { guia: "x" })).s, 400);
  });
  await prueba("correo que falla o que no hay: el estado cambia igual y se dice", async () => {
    const p = await crear(), q = await crear({ correo: "" }); e.resend.s = 500;
    const r = await llamar("pedido-estado", { id: p.id, estado: "pagado", desde: "por_verificar", avisar: true }); assert.deepEqual([r.s, r.correo, r.pedido.estado], [200, "fallo", "pagado"]);
    assert.equal((await base.filas("pedidos")).find((f) => f.id === p.id).aviso_pagado_en, null, "queda libre para reintentar");
    assert.equal((await llamar("pedido-estado", { id: q.id, estado: "pagado", desde: "por_verificar", avisar: true })).correo, "sin-correo");
  });
  await prueba("editar: contacto siempre; piezas y valor solo si no es de la web; dos a la vez = 409", async () => {
    const p = await crear({ descuento_pct: 10 }), it = { producto_id: "candelabro-arco", nombre: "x", categoria: "x", color: null, cantidad: 3, precio: 50000 };
    const r = await llamar("pedido-editar", { id: p.id, cliente: "Otro Nombre", correo: "", items: [it] });
    assert.equal(r.s, 200, JSON.stringify(r)); assert.deepEqual([r.pedido.total, r.pedido.descuento, r.pedido.items.length, r.pedido.correo, r.pedido.cliente], [135000, 15000, 1, null, "Otro Nombre"]);
    assert.equal((await llamar("pedido-editar", { id: p.id, descuento_pct: 0 })).pedido.total, 150000);
    const dos = await Promise.all([1, 2].map((n) => llamar("pedido-editar", { id: p.id, items: [{ ...it, cantidad: n }] }))); assert.deepEqual(dos.map((x) => x.s).sort(), [200, 409]);
    assert.equal((await llamar("pedido-editar", { id: p.id, estado: "pagado" })).s, 400);
    await registrarEnSupabase(REF, { ...pedidoWeb(), total: 500, subtotal: 500 }, null, { db: base.cfg, origen: "whatsapp", estado: "PENDIENTE", fetchFn: base.fetch });
    const w = (await llamar("pedidos", null, { params: { q: REF } })).pedidos[0];
    for (const x of [{ items: [it] }, { descuento_pct: 5 }, { canal: "otro" }]) assert.equal((await llamar("pedido-editar", { id: w.id, ...x })).s, 400);
    assert.equal((await llamar("pedido-editar", { id: w.id, ciudad: "Cali" })).s, 400, "el departamento guardado es de otra ciudad");
    const z = await llamar("pedido-editar", { id: w.id, ciudad: "Cali, Valle del Cauca" }); assert.deepEqual([z.s, z.pedido.ciudad, z.pedido.total], [200, "Cali, Valle del Cauca", 500]);
  });

  // ── Web + app ──
  await prueba("web: Wompi entra pagado, transferencia y WhatsApp por verificar, con su medio de pago", async () => {
    const reg = (ref, p, tx, o) => registrarEnSupabase(ref, p, tx, { db: base.cfg, fetchFn: base.fetch, ...o });
    await reg("FV-1788187888001-WOMPI", pedidoWeb({ paymentMethod: "pse", formaPago: "" }), { id: "t", status: "APPROVED" });
    await reg("FV-1788187888002-TRANS", pedidoWeb(), null, { origen: "whatsapp", estado: "PENDIENTE" }); await reg("FV-1788187888003-WHATS", pedidoWeb({ formaPago: "" }), null, { origen: "whatsapp", estado: "PENDIENTE" });
    const por = Object.fromEntries((await llamar("pedidos")).pedidos.map((p) => [p.referencia.slice(-5), [p.estado, p.medio_pago, p.canal, p.origen, p.items[0].categoria]]));
    assert.deepEqual(por, { WOMPI: ["pagado", "wompi", "web", "web", "centros-mesa"], TRANS: ["por_verificar", "llave", "web", "web", "centros-mesa"], WHATS: ["por_verificar", "otro", "web", "web", "centros-mesa"] });
  });
  await prueba("comprobante: aparece por verificar con comprobante, avisa y el correo a Felipe no felicita", async () => {
    const d = { env: e.env, db: base.cfg, fetchFn: base.fetch, legado: null, avisar: async (t, x) => { e.avisos.push([t, x]); } };
    await codigo10(); const w = pedidoWeb(); await procesarVenta({ metodo: "POST", origen: O, ip: "3", cuerpo: JSON.stringify({ action: "registrar", ref: REF, pedido: w }) }, d);
    await comprobante(); const p = (await llamar("pedidos")).pedidos; assert.equal(p.length, 1); assert.deepEqual([p[0].estado, p[0].comprobante, p[0].items.length], ["por_verificar", true, 1]);
    assert.deepEqual(e.avisos.map((a) => a[0]), ["nuevo", "por-aprobar"]);
    assert.match(e.correos[0].attachments[0].path, /cab-revisar-/); assert.ok(!e.correos[0].html.includes("cab-venta-"));
  });
  for (const [n, orden] of [["primero la app", "app"], ["primero el correo", "correo"], ["los dos a la vez", "ambos"]]) {
    await prueba(`aprobar, ${n}: un solo correo al cliente y el código gastado una vez`, async () => {
      await codigo10(); const t = await comprobante(), id = (await llamar("pedidos")).pedidos[0].id;
      const app = () => llamar("pedido-estado", { id, estado: "pagado", desde: "por_verificar", avisar: true });
      let a, c;
      if (orden === "app") { a = await app(); c = await aprobarCorreo(t); } else if (orden === "correo") { c = await aprobarCorreo(t); a = await app(); } else [a, c] = await Promise.all([app(), aprobarCorreo(t)]);
      assert.equal(c.status, 200, c.body); assert.match(c.body, /aprobada/);
      if (orden === "app") assert.deepEqual([a.s, a.correo], [200, "enviado"]); if (orden === "correo") { assert.equal(a.s, 409); assert.equal(a.pedido.estado, "pagado"); }
      assert.equal(alCliente("ana@example.com").length, 1); assert.match(alCliente("ana@example.com")[0].subject, /Venta aprobada/);
      const k = (await base.filas("codigos_descuento"))[0]; assert.deepEqual([k.usado, k.referencia_pedido], [true, REF]);
      const f = (await base.filas("pedidos"))[0]; assert.deepEqual([f.estado, f.estado_pago], ["pagado", "APPROVED"]); assert.equal((await e.transf.get(REF)).estado, "aprobada");
      // deshacer y volver a aprobar no repite el correo
      await llamar("pedido-estado", { id, estado: "por_verificar", desde: "pagado" }); const r = await app(); assert.deepEqual([r.s, r.correo], [200, "no"]); assert.match((await aprobarCorreo(t)).body, /ya está aprobada/); assert.equal(alCliente("ana@example.com").length, 1);
    });
  }
  await prueba("carrera repetida 15 veces: siempre un correo", async () => {
    for (let i = 0; i < 15; i++) {
      _reiniciarLimites(); const ref = `FV-17881878887${10 + i}-RACE`, mail = `c${i}@example.com`, t = await comprobante(pedidoWeb({ ref, email: mail, discountCode: "" })), id = (await llamar("pedidos", null, { params: { q: ref } })).pedidos[0].id;
      const ap = () => llamar("pedido-estado", { id, estado: "pagado", desde: "por_verificar", avisar: true });
      await Promise.all(i % 2 ? [aprobarCorreo(t, ref), ap(), aprobarCorreo(t, ref)] : [ap(), aprobarCorreo(t, ref), ap()]); assert.equal(alCliente(mail).length, 1, "vuelta " + i);
    }
  });
  await prueba("aprobar sin avisar, cancelar antes, o con la base caída", async () => {
    const t = await comprobante(pedidoWeb({ discountCode: "" })), id = (await llamar("pedidos")).pedidos[0].id;
    assert.equal((await llamar("pedido-estado", { id, estado: "cancelado", desde: "por_verificar" })).s, 200);
    const x = await aprobarCorreo(t); assert.equal(x.status, 409); assert.match(x.body, /cancelado/); assert.equal(alCliente("ana@example.com").length, 0);
    assert.equal((await llamar("pedido-estado", { id, estado: "pagado", desde: "cancelado", avisar: false })).correo, "no"); assert.match((await aprobarCorreo(t)).body, /ya está aprobada/); assert.equal(alCliente("ana@example.com").length, 0);
    const ref = "FV-1788187888999-CAIDA", t2 = await comprobante(pedidoWeb({ ref, email: "b@example.com", discountCode: "" })); base.fallar(true);
    assert.equal((await aprobarCorreo(t2, ref)).status, 200); assert.equal(alCliente("b@example.com").length, 1); assert.equal((await llamar("pedidos")).s, 500); base.fallar(false);
    const p2 = (await llamar("pedidos", null, { params: { q: ref } })).pedidos[0]; assert.equal(p2.estado, "por_verificar");
    assert.equal((await llamar("pedido-estado", { id: p2.id, estado: "pagado", desde: "por_verificar", avisar: true })).correo, "no"); assert.equal(alCliente("b@example.com").length, 1);
  });
  await prueba("las notas de Felipe no le llegan al cliente; las que él escribió en la web, sí", async () => {
    const p = await crear({ notas: "cobrar saldo" }); await llamar("pedido-estado", { id: p.id, estado: "pagado", desde: "por_verificar", avisar: true });
    assert.equal(e.correos.length, 1); assert.ok(!e.correos[0].html.includes("cobrar saldo")); assert.match(e.correos[0].html, /Caribe Brisa/);
    await comprobante(pedidoWeb({ discountCode: "" })); const w = (await llamar("pedidos", null, { params: { q: REF } })).pedidos[0]; await llamar("pedido-editar", { id: w.id, notas: "interna" }); await llamar("pedido-estado", { id: w.id, estado: "pagado", desde: "por_verificar", avisar: true });
    const c = alCliente("ana@example.com")[0]; assert.ok(!c.html.includes("interna") && c.html.includes("para regalo"));
  });

  await prueba("quitar: solo un cancelado, desaparece de la app y no se puede recuperar; la fila queda en la base", async () => {
    const a = await crear({ estado: "pagado" }), x = await crear({ estado: "cancelado" });
    assert.equal((await llamar("pedido-quitar", { id: a.id })).s, 409); assert.equal((await llamar("pedido-quitar", { id: crypto.randomUUID() })).s, 404); assert.equal((await llamar("pedido-quitar", { id: x.id }, { token: "" })).s, 401);
    for (let i = 0; i < 2; i++) assert.equal((await llamar("pedido-quitar", { id: x.id })).s, 200);
    const l = await llamar("pedidos"); assert.deepEqual([l.pedidos.length, l.conteos.cancelado, l.pedidos[0].id], [1, 0, a.id]);
    assert.equal((await llamar("pedido-estado", { id: x.id, estado: "pagado", desde: "cancelado" })).s, 404); assert.equal((await llamar("pedido-editar", { id: x.id, notas: "x" })).s, 404);
    assert.equal((await base.filas("pedidos")).length, 2);
  });

  // ── Dinero ──
  await prueba("resumen: solo cuenta lo pagado, categorías y canales suman las ventas, y los gastos restan", async () => {
    await crear({ estado: "pagado", descuento_pct: 7, items: [{ producto_id: "lampara-caribe-brisa", cantidad: 1, precio: 299000 }, { producto_id: "candelabro-arco", cantidad: 3, precio: 33333 }] });
    await crear({ estado: "entregado", canal: "feria" }); await crear({ estado: "cancelado" }); await crear(); await crear({ estado: "pagado", fecha: "2026-11-30" });
    const g = { idem: crypto.randomUUID(), fecha: "2026-12-05", categoria: "materiales", concepto: "Vidrio", valor: 100000 };
    const [g1, g2] = await Promise.all([llamar("gasto-nuevo", g), llamar("gasto-nuevo", g)]); assert.equal(g1.gasto.id, g2.gasto.id);
    const otro = (await llamar("gasto-nuevo", { ...g, idem: undefined, fecha: "2026-12-31" })).gasto;
    let r = await llamar("resumen", null, { params: { mes: "2026-12" } }); const suma = (o) => Object.values(o).reduce((a, b) => a + b, 0);
    assert.equal(r.ventas, Math.round(398999 * 0.93) + 598000); assert.equal(r.num_pedidos, 2); assert.equal(suma(r.por_canal), r.ventas); assert.equal(suma(r.por_categoria), r.ventas);
    assert.equal(r.gastos, 200000); assert.equal(r.queda, r.ventas - 200000); assert.equal(r.por_verificar_valor, 598000);
    assert.equal(r.meses.length, 6); assert.deepEqual(r.meses[4], { mes: "2026-11", ventas: 598000, gastos: 0 });
    const y = await llamar("resumen", null, { params: { anio: "2026" } });
    assert.deepEqual([y.ventas, y.gastos, y.num_pedidos, y.por_verificar_valor, y.meses.length, y.meses[0].mes, y.meses[11].ventas], [r.ventas + 598000, 200000, 3, 598000, 12, "2026-01", r.ventas]);
    assert.equal(suma(y.por_canal), y.ventas); assert.equal(suma(y.por_categoria), y.ventas); assert.equal((await llamar("resumen", null, { params: { anio: "2025" } })).ventas, 0); assert.equal((await llamar("resumen", null, { params: { anio: "x" } })).s, 400);
    for (let i = 0; i < 2; i++) assert.equal((await llamar("gasto-borrar", { id: otro.id })).s, 200); assert.equal((await llamar("gasto-borrar", { id: crypto.randomUUID() })).s, 404);
    r = await llamar("gastos", null, { params: { mes: "2026-12" } }); assert.equal(r.gastos.length, 1); assert.equal((await base.filas("gastos")).length, 2, "borrado lógico");
    for (const m of [{ valor: 0 }, { valor: 1.5 }, { categoria: "x" }, { concepto: "" }]) assert.equal((await llamar("gasto-nuevo", { ...g, ...m })).s, 400); assert.equal((await llamar("gastos")).s, 400);
  });

  await prueba("lo del Excel sin estado suma en el mes, se informa aparte, se puede corregir y clasificar sin correo de venta aprobada", async () => {
    const id = crypto.randomUUID(); await base.insertar("pedidos", { id, referencia: "XLS-2026-PRUEBA0001", origen: "excel", estado: "revisar", estado_pago: "PENDIENTE", canal: "web", medio_pago: "otro", metodo_pago: "otro", fecha_pedido: "2026-12-03T12:00:00-05:00", cliente_nombre: "Cliente de Prueba", cliente_email: "viejo@example.com", subtotal: 545000, descuento: 0, envio: 0, total: 545000, aviso_pagado_en: "2026-12-03T12:00:00-05:00" });
    await base.insertar("pedidos_items", { id: crypto.randomUUID(), pedido_id: id, nombre: "Mini lámpara", categoria: "lamparas", cantidad: 3, precio_unitario: 181667, precio_linea: 545000 });
    let r = await llamar("resumen", null, { params: { mes: "2026-12" } }); assert.deepEqual([r.ventas, r.sin_clasificar_valor, r.por_categoria.lamparas, r.meses[5].ventas], [545000, 545000, 545000, 545000]);
    const p = (await llamar("pedidos", null, { params: { estado: "revisar" } })).pedidos[0]; assert.deepEqual([p.estado, p.origen, p.total], ["revisar", "excel", 545000]);
    assert.equal((await llamar("pedido-editar", { id, items: [{ producto_id: null, nombre: "Mini lámpara", categoria: "lamparas", color: null, cantidad: 1, precio: 600000 }] })).pedido.total, 600000, "aunque diga canal web, se corrige");
    const c = await llamar("pedido-estado", { id, estado: "pagado", desde: "revisar", avisar: true }); assert.deepEqual([c.s, c.correo, c.pedido.estado], [200, "no", "pagado"]); assert.equal(e.correos.length, 0);
    r = await llamar("resumen", null, { params: { mes: "2026-12" } }); assert.deepEqual([r.ventas, r.sin_clasificar_valor], [600000, 0]);
  });

  // ── Avisos ──
  await prueba("avisos: claves propias, solo servicios de navegador, solo primer nombre y valor, y nunca tumban nada", async () => {
    const [a, b] = [await llamar("push-clave"), await llamar("push-clave")]; assert.equal(a.clave, b.clave); assert.equal(Buffer.from(a.clave, "base64url").length, 65); assert.ok(!JSON.stringify(a).includes((await clavesVapid(e.push)).privada));
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: crypto.randomBytes(65).toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") } };
    assert.equal((await llamar("push-alta", { subscription: sub })).s, 200);
    for (const x of ["http://fcm.googleapis.com/x", "https://169.254.169.254/x", "https://fcm.googleapis.com.malo.example/x", "https://localhost/x", "https://fcm.googleapis.com:8443/x"]) { assert.ok(!endpointValido(x), x); assert.equal((await llamar("push-alta", { subscription: { ...sub, endpoint: x } })).s, 400); }
    const idos = [], d = { env: e.env, store: e.push, enviar: async (s, t) => { idos.push(JSON.parse(t)); } };
    assert.equal(await avisarPush("nuevo", { nombre: "Ana María Pérez", total: 506880, ref: REF }, d), 1); assert.equal(idos[0].cuerpo, "Ana · $506.880"); assert.ok(!JSON.stringify(idos[0]).includes(REF));
    assert.equal(armarAviso("nuevo", { nombre: "ana@example.com", total: 5 }).cuerpo, "$5");
    assert.equal(await avisarPush("nuevo", {}, { ...d, env: {} }), 0, "correo retirado: su celular ya no recibe");
    assert.equal(await avisarPush("nuevo", {}, { ...d, espera: 20, enviar: () => new Promise(() => {}) }), 0); assert.equal(await avisarPush("nuevo", {}, { ...d, store: { list: async () => { throw new Error("x"); } } }), 0);
    await avisarPush("nuevo", {}, { ...d, enviar: async () => { throw Object.assign(new Error("x"), { statusCode: 410 }); } }); assert.equal((await e.push.list({ prefix: "sub-" })).blobs.length, 0, "celular dado de baja");
    await llamar("push-alta", { subscription: sub }); assert.equal((await llamar("push-baja", { endpoint: sub.endpoint })).s, 200); assert.equal((await e.push.list({ prefix: "sub-" })).blobs.length, 0);
  });
  await prueba("entrega en persona: se guarda como transportadora y se puede quitar sin tocar una de verdad", async () => {
    const p = await crear({ en_persona: true }); assert.equal(p.transportadora, "Entrega en persona"); assert.equal((await crear()).transportadora, null); assert.equal((await crear({ en_persona: false })).transportadora, null);
    const editar = async (en_persona) => llamar("pedido-editar", { id: p.id, en_persona });
    assert.equal((await editar(false)).pedido.transportadora, null); assert.equal((await editar(true)).pedido.transportadora, "Entrega en persona"); assert.equal((await editar("si")).s, 400); assert.equal((await llamar("pedido-nuevo", venta({ en_persona: 1 }))).s, 400);
    await llamar("pedido-estado", { id: p.id, estado: "despachado", desde: "por_verificar", transportadora: "TCC", guia: "G1" });
    const r = (await editar(false)).pedido; assert.deepEqual([r.transportadora, r.guia], ["TCC", "G1"]); const s = (await editar(true)).pedido; assert.deepEqual([s.transportadora, s.guia], ["Entrega en persona", null]);
  });
  await prueba("enlace de datos: solo con sesión; el cliente los llena y Felipe los ve en el pedido", async () => {
    const p = await crear({ correo: "" }); assert.equal((await llamar("pedido-enlace", { id: p.id }, { token: "" })).s, 401); assert.equal((await llamar("pedido-enlace", { id: crypto.randomUUID() })).s, 404); assert.equal((await llamar("pedido-enlace", { id: "x" })).s, 400);
    const { enlace } = await llamar("pedido-enlace", { id: p.id }), [id, firma] = new URL(enlace).hash.slice(1).split("."); assert.ok(enlace.startsWith("https://felipevergel.com/envio/#" + p.id + "."));
    const cliente = (x) => procesarDatosEnvio({ metodo: "POST", origen: O, ip: "5.5.5.5", cuerpo: JSON.stringify({ id, firma, ...x }) }, { env: e.env, db: base.cfg, dbFetch: base.fetch });
    const c = JSON.parse((await cliente({ accion: "consultar" })).body); assert.deepEqual([c.nombre, c.completo, c.piezas.length], ["Cliente", false, 1]);
    assert.equal((await cliente({ accion: "enviar", nombre: "Laura Prueba", documento: "1098765432", celular: "3001234567", correo: "laura@example.com", direccion: "Calle 1", ciudad: "Cali, Valle del Cauca" })).status, 200);
    const v = (await llamar("pedidos", null, { params: { q: p.referencia } })).pedidos[0]; assert.deepEqual([v.cliente, v.celular, v.correo, v.direccion, v.ciudad, v.total, v.estado], ["Laura Prueba", "3001234567", "laura@example.com", "Calle 1", "Cali, Valle del Cauca", p.total, p.estado]);
    await llamar("pedido-estado", { id: p.id, estado: "despachado", desde: "por_verificar" }); const x = await llamar("pedido-enlace", { id: p.id }); assert.deepEqual([x.s, x.pedido.estado], [409, "despachado"]); assert.equal((await cliente({ accion: "consultar" })).status, 409);
  });
  await prueba("los registros del servidor no llevan datos del cliente", async (gritos) => {
    const p = await crear(); e.resend.s = 500; await llamar("pedido-estado", { id: p.id, estado: "pagado", desde: "por_verificar", avisar: true }); base.fallar(true); await llamar("pedidos"); await llamar("pedido-nuevo", venta()); base.fallar(false);
    assert.ok(gritos.length > 1); assert.ok(!/cliente@example|Cliente de Prueba/.test(gritos.join("\n")), gritos.join("\n"));
  });
  console.log(`${ok} escenarios bien, ${mal} mal`);
  return mal;
}
