// Prueba de punta a punta de los handlers REALES sin red:
//   wompi-sign -> save-pending -> enviar-correo -> wompi-webhook (evento firmado) -> correos (Resend simulado)
//   enviar-correo sin pedido guardado (WhatsApp)
//   Supabase = servidor FALSO local (test/supabase-falso.mjs): códigos, suscriptores y pedidos.
// Crea un stub temporal de @netlify/blobs (getStore en memoria) y lo borra al final.
//   node pruebas/e2e-handlers.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { iniciarSupabaseFalso } from "../test/supabase-falso.mjs";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STUB = path.join(RAIZ, "node_modules", "@netlify", "blobs");
const yaHabia = fs.existsSync(STUB);
if (!yaHabia) {
  fs.mkdirSync(STUB, { recursive: true });
  fs.writeFileSync(path.join(STUB, "package.json"), JSON.stringify({ name: "@netlify/blobs", version: "0.0.0-stub", type: "module", main: "index.js" }));
  fs.writeFileSync(path.join(STUB, "index.js"), [
    "const M = globalThis.__BLOBS__ || (globalThis.__BLOBS__ = new Map());",
    "export function getStore(n) {",
    "  const k = (x) => n + '/' + x;",
    "  return {",
    "    async get(x, o) { const v = M.get(k(x)); if (v == null) return null; return o && o.type === 'json' ? JSON.parse(v) : v; },",
    "    async setJSON(x, v) { M.set(k(x), JSON.stringify(v)); },",
    "    async set(x, v) { M.set(k(x), String(v)); },",
    "    async delete(x) { M.delete(k(x)); }",
    "  };",
    "}"
  ].join("\n"));
}
const limpiar = () => { if (!yaHabia) fs.rmSync(path.join(RAIZ, "node_modules"), { recursive: true, force: true }); };

const M0 = () => globalThis.__BLOBS__;
const SB = await iniciarSupabaseFalso();
try {
  process.env.SUPABASE_URL = SB.url;
  process.env.SUPABASE_SERVICE_KEY = SB.cfg.key;
  process.env.WOMPI_INTEGRITY = "secreto_de_prueba";
  process.env.WOMPI_EVENTS_SECRET = "eventos_de_prueba";
  process.env.RESEND_API_KEY = "re_falsa_de_prueba";
  process.env.EMAIL_FELIPE = "avisos@felipevergel.com";
  process.env.RESEND_FROM = "Felipe Vergel <pedidos@felipevergel.com>";
  process.env.BLACK_FRIDAY_ACTIVO = "1"; process.env.BLACK_FRIDAY_HASTA = "2099-12-31T00:00:00-05:00"; delete process.env.RESEND_DRY_RUN; delete process.env.VIP_HASTA;
  // Pasos 1-5: Black Friday YA iniciado (inicio simulado en el pasado).
  process.env.BLACK_FRIDAY_DESDE = "2026-01-01T00:00:00-05:00";

  // Red: solo "responde" Resend (simulado); todo lo demás se bloquea y se anota.
  const resend = []; const bloqueadas = [];
  const fetchReal = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(SB.url)) return fetchReal(url, init);
    if (String(url) === "https://api.resend.com/emails") {
      resend.push({ headers: init.headers, cuerpo: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: "simulado" }), { status: 200 });
    }
    bloqueadas.push(String(url));
    throw new Error("red bloqueada en la prueba: " + url);
  };
  const sign = (await import("../netlify/functions/wompi-sign.js")).default;
  const save = (await import("../netlify/functions/save-pending.js")).default;
  const hook = (await import("../netlify/functions/wompi-webhook.js")).default;
  const correo = (await import("../netlify/functions/enviar-correo.js")).default;
  const vipFn = (await import("../netlify/functions/vip-codigo.js")).default;
  const O = "https://felipevergel.com";
  const req = (fn, body, origin = O) => new Request("https://x/.netlify/functions/" + fn, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });

  // 1) Firma: Brisa x1 + Candelabro Arco x2, domicilio, con FV15 (no acumula en BF)
  const ref = "FV-1795000000000-ABCDE";
  const j = await (await sign(req("wompi-sign", { ref, items: [{ id: "lampara-caribe-brisa", qty: 1 }, { id: "candelabro-arco", qty: 2 }], deliveryMethod: "domicilio", discountCode: "FV15-ABC1234" }))).json();
  assert.equal(j.resumen.subtotal, 454750); assert.equal(j.resumen.descuento, 0); assert.equal(j.amountInCents, 48475000);

  // 2) Guardado con el carrito del navegador (precios de lista viejos a propósito)
  const s = await save(req("save-pending", {
    ref, fullName: "Ana Prueba", email: "ana@example.com", phone: "3000000000", address: "Calle 1", city: "Floridablanca", department: "Santander",
    deliveryMethod: "domicilio", paymentMethod: "pse", total: 1000, subtotal: 1,
    cart: [{ id: "lampara-caribe-brisa", sku: "LAM-002", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }, { id: "candelabro-arco", qty: 2, price: 98000, name: "Candelabro Arco", color: "Ámbar" }]
  }));
  assert.equal(s.status, 200);

  // 3) el navegador ya no puede confirmar un pago por Wompi
  resend.length = 0;
  const rc = await (await correo(req("enviar-correo", { tipo: "pedido", datos: { ref, fullName: "Ana Prueba", email: "ana@example.com", paymentMethod: "pse", cart: [{ id: "lampara-caribe-brisa", qty: 1, name: "x", price: 1 }] } }))).json();
  assert.equal(rc.enviado, false); assert.equal(resend.length, 0);

  // 4) Webhook con evento firmado APPROVED -> correos "pago confirmado" con línea Black Friday
  resend.length = 0;
  const data = { transaction: { id: "tx-1", status: "APPROVED", reference: ref, amount_in_cents: 48475000 } };
  const props = ["transaction.id", "transaction.status", "transaction.amount_in_cents"];
  const ts = 1795000000;
  const checksum = crypto.createHash("sha256").update("tx-1APPROVED48475000" + ts + "eventos_de_prueba").digest("hex");
  const rh = await hook(new Request("https://x/.netlify/functions/wompi-webhook", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "transaction.updated", data, timestamp: ts, signature: { properties: props, checksum } }) }));
  assert.equal(rh.status, 200, await rh.clone().text());
  assert.equal(resend.length, 2);
  const felipe = resend.find((c) => c.cuerpo.to[0] === "avisos@felipevergel.com");
  assert.equal(felipe.cuerpo.subject, `Nuevo pedido (pago confirmado) · ${ref} · $484.750`);
  assert.ok(felipe.cuerpo.html.includes("Black Friday 15 %") && felipe.cuerpo.html.includes("ahorro $80.250"));
  assert.equal(felipe.headers["Idempotency-Key"], `pedido-${ref}-felipe`);
  // segunda entrega del mismo evento: idempotente, no reenvía
  resend.length = 0;
  const rh2 = await hook(new Request("https://x/.netlify/functions/wompi-webhook", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "transaction.updated", data, timestamp: ts, signature: { properties: props, checksum } }) }));
  assert.equal(rh2.status, 200); assert.equal(resend.length, 0);

  // 4.5) Bold: firma en pesos, estado, aviso firmado, reintento, anulación y falsificaciones
  {
    const hookB = (await import("../netlify/functions/bold-webhook.js")).default, estadoB = (await import("../netlify/functions/bold-estado.js")).default;
    const refB = "FV-1795000000060-BOLDA", cuerpoFirma = { ref: refB, pasarela: "bold", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga" };
    assert.equal((await sign(req("wompi-sign", cuerpoFirma))).status, 503, "sin llaves de Bold no firma");
    assert.equal((await hookB(new Request("https://x/", { method: "POST", body: "{}" }))).status, 503, "sin llave no recibe avisos");
    process.env.BOLD_IDENTITY_KEY = "identidad_prueba"; process.env.BOLD_SECRET_KEY = "secreta_prueba";
    const b = await (await sign(req("wompi-sign", cuerpoFirma))).json(), total = b.resumen.total;
    assert.equal(b.llave, "identidad_prueba"); assert.equal(JSON.stringify(b).includes("secreta_prueba"), false);
    assert.equal(b.signature, crypto.createHash("sha256").update(refB + total + "COP" + "secreta_prueba").digest("hex"));
    assert.equal((await save(req("save-pending", { ref: refB, fullName: "Beto Bold", email: "bold@example.com", phone: "3000000000", address: "Calle 1", city: "Girón", department: "Santander", deliveryMethod: "bucaramanga", paymentMethod: "pse", total: 1, _pasarela: "wompi", cart: [{ id: "lampara-caribe-brisa", qty: 1, name: "Brisa", color: "Azul", price: 1 }] }))).status, 200);
    const evento = (type, x = {}) => JSON.stringify({ id: crypto.randomUUID(), type, subject: "CNP1", data: { payment_id: "CNP1", amount: { currency: "COP", total, tip: 0, taxes: [] }, metadata: { reference: refB }, payment_method: "PSE", ...x } });
    const firmar = (c, k = "secreta_prueba") => crypto.createHmac("sha256", k).update(Buffer.from(c).toString("base64")).digest("hex");
    const mandar = (c, f = firmar(c)) => hookB(new Request("https://x/", { method: "POST", headers: f ? { "x-bold-signature": f } : {}, body: c }));
    const pedir = (r) => estadoB(new Request("https://x/?ref=" + r, { headers: { Origin: O } }));
    // estado: pregunta a Bold con la llave pública; no registra nada
    const red = globalThis.fetch; let visto = null, estado = "PENDING";
    globalThis.fetch = async (u, i) => { if (!String(u).startsWith("https://payments.api.bold.co/")) return red(u, i); visto = [String(u), i.headers.Authorization]; return new Response(JSON.stringify({ payment_status: estado, reference_id: refB, total })); };
    assert.deepEqual(await (await pedir(refB)).json(), { ok: true, estado: "PENDING" });
    assert.deepEqual(visto, ["https://payments.api.bold.co/v2/payment-voucher/" + refB, "x-api-key identidad_prueba"]);
    assert.equal((await pedir("otra")).status, 400); assert.equal((await pedir("FV-1795000000999-NADIE")).status, 404); assert.equal((await pedir(ref)).status, 404, "un pedido de Wompi no se consulta en Bold");
    // falsificados
    resend.length = 0; const ok = evento("SALE_APPROVED");
    for (const f of ["", "abc", firmar(ok, ""), firmar(ok, "otra")]) assert.equal((await mandar(ok, f)).status, 401);
    assert.equal((await mandar(ok.replace("Girón", "").replace("CNP1", "CNP2"), firmar(ok))).status, 401, "cuerpo alterado");
    assert.equal((await mandar(evento("SALE_REJECTED"))).status, 200);
    assert.equal((await mandar(evento("SALE_APPROVED", { metadata: { reference: null } }))).status, 200, "venta de datáfono: se ignora");
    assert.equal(resend.length, 0); assert.equal(SB.db.pedidos.filter((p) => p.referencia === refB).length, 0);
    // aprobado, y el mismo aviso otra vez
    const r1 = await mandar(ok); assert.equal(r1.status, 200, await r1.clone().text());
    const fila = SB.db.pedidos.filter((p) => p.referencia === refB); assert.equal(fila.length, 1);
    assert.deepEqual([fila[0].total, fila[0].wompi_tx_id, fila[0].metodo_pago, fila[0].estado_pago, fila[0].origen], [total, "CNP1", "bold", "APPROVED", "webhook"]);
    assert.equal(resend.length, 2); assert.ok(resend.some((c) => c.cuerpo.html.includes("Bold (pago en l")), "el correo dice Bold");
    assert.equal((await mandar(ok)).status, 200); assert.equal(resend.length, 2); assert.equal(SB.db.pedidos.filter((p) => p.referencia === refB).length, 1);
    estado = "PENDING"; assert.equal((await (await pedir(refB)).json()).estado, "APPROVED");
    // anulado después
    assert.equal((await mandar(evento("VOID_APPROVED"))).status, 200); assert.equal(resend.length, 3); assert.ok(resend[2].cuerpo.html.includes("ABRIR BOLD") && !resend[2].cuerpo.html.includes("Wompi"));
    // pagan otro valor: no se registra y se avisa
    const refC = "FV-1795000000061-BOLDC"; await sign(req("wompi-sign", { ...cuerpoFirma, ref: refC })); resend.length = 0;
    const malo = evento("SALE_APPROVED", { metadata: { reference: refC }, amount: { currency: "COP", total: 1000 } });
    assert.equal((await mandar(malo)).status, 200); assert.equal(resend.length, 1); assert.equal(SB.db.pedidos.filter((p) => p.referencia === refC).length, 0);
    globalThis.fetch = red;
    console.log("OK Bold: firma, estado, aviso, reintento, anulación, valor distinto y falsificaciones");
  }

  // 5) WhatsApp (sin pedido guardado): montos recalculados con el catálogo
  resend.length = 0;
  const wa = await correo(req("enviar-correo", { tipo: "pedido", datos: { ref: "FV-1795000000002-WHATS", fullName: "Beto", email: "beto@example.com", paymentMethod: "whatsapp", deliveryMethod: "bucaramanga", total: 254150, subtotal: 254150, cart: [{ id: "lampara-caribe-brisa", sku: "LAM-002", qty: 1, name: "Lámpara Caribe Brisa", color: "Azul", price: 254150, precioLista: 299000 }] } }));
  assert.equal(wa.status, 200);
  assert.deepEqual(resend.map((c) => c.cuerpo.subject).sort(), ["Pedido por WhatsApp · FV-1795000000002-WHATS · $254.150", "Recibimos tu pedido · FV-1795000000002-WHATS"]);

  // 6) Antes del lanzamiento (inicio en el futuro): precio de lista, sin BF
  process.env.BLACK_FRIDAY_DESDE = "2099-01-01T00:00:00-05:00";
  const pre = await (await sign(req("wompi-sign", { ref: "FV-1795000000010-PREBF", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga" }))).json();
  assert.equal(pre.resumen.subtotal, 299000); assert.equal(pre.resumen.blackFriday.activo, false); assert.equal(pre.amountInCents, 29900000);

  // 7) FV20 de punta a punta (antes del lanzamiento: el único descuento)
  const firmarEvento = (id, status, ref, cents) => {
    const d = { transaction: { id, status, reference: ref, amount_in_cents: cents } };
    const cs = crypto.createHash("sha256").update(id + status + cents + ts + "eventos_de_prueba").digest("hex");
    return new Request("https://x/.netlify/functions/wompi-webhook", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: "transaction.updated", data: d, timestamp: ts, signature: { properties: props, checksum: cs } }) });
  };
  resend.length = 0;
  const sv = await vipFn(req("vip-codigo", { accion: "solicitar", origen: "vip", nombre: "Vera", email: "vera@example.com", web: "" }));
  const jv = await sv.json();
  assert.equal(sv.status, 200, JSON.stringify(jv)); assert.match(jv.codigo, /^FV20-[A-Z0-9]{7}$/); assert.equal(jv.correo, true);
  assert.equal(resend.length, 2, "correo VIP a cliente + aviso a Felipe");
  const COD = jv.codigo;
  const ver = async () => (await (await vipFn(req("vip-codigo", { accion: "verificar", codigo: COD }))).json()).estado;
  assert.equal(await ver(), "valido");
  // 7a) pago RECHAZADO: el código sigue válido
  const refV1 = "FV-1795000000020-VIPUN";
  const s1 = await (await sign(req("wompi-sign", { ref: refV1, items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "domicilio", discountCode: COD }))).json();
  // 299.000 - 20 % = 239.200; envío 15 % (tramo hasta 310.000) = 35.880; total 275.080
  assert.equal(s1.resumen.descuento, 59800); assert.equal(s1.resumen.tipoDescuento, "vip"); assert.equal(s1.resumen.codigo, COD); assert.equal(s1.amountInCents, 25920000);
  await save(req("save-pending", { ref: refV1, fullName: "Vera", email: "vera@example.com", deliveryMethod: "domicilio", paymentMethod: "pse", discountCode: COD, cart: [{ id: "lampara-caribe-brisa", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }] }));
  assert.equal((await hook(firmarEvento("tx-v1", "DECLINED", refV1, s1.amountInCents))).status, 200);
  assert.equal(await ver(), "valido", "un pago rechazado no gasta el código");
  // 7b) pago APROBADO: se marca usado (aunque el navegador ya lo marcó "done")
  const refV2 = "FV-1795000000021-VIPDO";
  await sign(req("wompi-sign", { ref: refV2, items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "domicilio", discountCode: COD }));
  await save(req("save-pending", { ref: refV2, fullName: "Vera", email: "vera@example.com", deliveryMethod: "domicilio", paymentMethod: "pse", discountCode: COD, cart: [{ id: "lampara-caribe-brisa", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }], _status: "done" }));
  resend.length = 0;
  assert.equal((await hook(firmarEvento("tx-v2", "APPROVED", refV2, s1.amountInCents))).status, 200);
  assert.equal(await ver(), "usado", "pago aprobado gasta el código");
  // 7c) reusar el código: el servidor cobra sin descuento (el checkout no abre Wompi)
  const s3 = await (await sign(req("wompi-sign", { ref: "FV-1795000000022-VIPRE", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "domicilio", discountCode: COD }))).json();
  assert.equal(s3.resumen.descuento, 0); assert.equal(s3.resumen.veredictoCodigo, "usado"); assert.equal(s3.resumen.codigo, "");
  // 7c2) FV10 del Círculo de punta a punta (antes del lanzamiento): 10 % sobre lista, un uso
  const jc = await (await vipFn(req("vip-codigo", { accion: "solicitar", origen: "circulo", email: "cira@example.com", web: "" }))).json();
  assert.match(jc.codigo, /^FV10-[A-Z0-9]{7}$/); assert.equal(jc.tipo, "FV10"); assert.equal(jc.pct, 10);
  const C10 = jc.codigo;
  const ver10 = async () => (await (await vipFn(req("vip-codigo", { accion: "verificar", codigo: C10 }))).json()).estado;
  assert.equal(await ver10(), "valido");
  const refC1 = "FV-1795000000050-CIR10";
  const c1 = await (await sign(req("wompi-sign", { ref: refC1, items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: C10 }))).json();
  // 299.000 - 10 % = 269.100 (Bucaramanga: sin envío)
  assert.equal(c1.resumen.descuento, 29900); assert.equal(c1.resumen.tipoDescuento, "circulo"); assert.equal(c1.resumen.codigo, C10); assert.equal(c1.resumen.veredictoCodigo, "valido"); assert.equal(c1.amountInCents, 26910000);
  await save(req("save-pending", { ref: refC1, fullName: "Cira", email: "cira@example.com", deliveryMethod: "bucaramanga", paymentMethod: "pse", discountCode: C10, cart: [{ id: "lampara-caribe-brisa", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }] }));
  assert.equal((await hook(firmarEvento("tx-c1", "DECLINED", refC1, 26910000))).status, 200);
  assert.equal(await ver10(), "valido", "un pago rechazado no gasta el FV10");
  assert.equal((await hook(firmarEvento("tx-c2", "APPROVED", refC1, 26910000))).status, 200);
  assert.equal(await ver10(), "usado", "pago aprobado gasta el FV10");
  const c3 = await (await sign(req("wompi-sign", { ref: "FV-1795000000051-CIR1R", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: C10 }))).json();
  assert.equal(c3.resumen.descuento, 0); assert.equal(c3.resumen.veredictoCodigo, "usado"); assert.equal(c3.resumen.codigo, "");
  // FV10 inventado / formato malo: sin descuento
  const c4 = await (await sign(req("wompi-sign", { ref: "FV-1795000000052-CIR1X", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV10-ZZZZZZZ" }))).json();
  assert.equal(c4.resumen.descuento, 0); assert.equal(c4.resumen.veredictoCodigo, "invalido");

  // 7d) FV20 después del lanzamiento: reemplaza al 15 % (sobre lista), no se acumula
  process.env.BLACK_FRIDAY_DESDE = "2026-01-01T00:00:00-05:00";
  const jv2 = await (await vipFn(req("vip-codigo", { accion: "solicitar", origen: "vip", nombre: "Post", email: "post@example.com", web: "" }))).json();
  assert.match(jv2.codigo, /^FV20-/);
  const s4 = await (await sign(req("wompi-sign", { ref: "FV-1795000000023-VIPBF", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: jv2.codigo }))).json();
  assert.equal(s4.resumen.subtotal, 299000); assert.equal(s4.resumen.descuentoBF, 0); assert.equal(s4.resumen.descuento, 59800); assert.equal(s4.amountInCents, 23920000);
  // 7e) FV15 durante BF: mismo 15 %, no se guarda como código (no se gasta)
  const s5 = await (await sign(req("wompi-sign", { ref: "FV-1795000000024-CLUBF", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV15-ABC1234" }))).json();
  assert.equal(s5.resumen.subtotal, 254150); assert.equal(s5.resumen.descuento, 0); assert.equal(s5.resumen.codigo, ""); assert.equal(s5.resumen.veredictoCodigo, "igual-que-black-friday");
  // 7e2) Círculo durante BF: FV20 de campaña (20 % sobre lista, reemplaza al 15 %)
  const jc2 = await (await vipFn(req("vip-codigo", { accion: "solicitar", origen: "circulo", email: "cira2@example.com", web: "" }))).json();
  assert.match(jc2.codigo, /^FV20-/); assert.equal(jc2.pct, 20); assert.equal(jc2.soloBF, true);
  const s6 = await (await sign(req("wompi-sign", { ref: "FV-1795000000053-CIRBF", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: jc2.codigo }))).json();
  assert.equal(s6.resumen.subtotal, 299000); assert.equal(s6.resumen.descuentoBF, 0); assert.equal(s6.resumen.descuento, 59800); assert.equal(s6.amountInCents, 23920000);
  const verC2 = async () => (await (await vipFn(req("vip-codigo", { accion: "verificar", codigo: jc2.codigo }))).json()).estado;
  assert.equal(await verC2(), "valido");
  // al terminar Black Friday ese código deja de valer
  process.env.BLACK_FRIDAY_HASTA = "2026-01-02T00:00:00-05:00";
  assert.equal(await verC2(), "vencido");
  const s7 = await (await sign(req("wompi-sign", { ref: "FV-1795000000054-CIRFIN", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: jc2.codigo }))).json();
  assert.equal(s7.resumen.descuento, 0);
  process.env.BLACK_FRIDAY_HASTA = "2099-12-31T00:00:00-05:00";
  // 7f) Correo de pedido por WhatsApp con FV20 válido: el 20 % sale en el correo
  resend.length = 0;
  const waV = await correo(req("enviar-correo", { tipo: "pedido", datos: { ref: "FV-1795000000025-WAVIP", fullName: "Post", email: "post@example.com", paymentMethod: "whatsapp", deliveryMethod: "bucaramanga", discountCode: jv2.codigo, total: 239200, subtotal: 299000, cart: [{ id: "lampara-caribe-brisa", qty: 1, name: "Lámpara Caribe Brisa", color: "Azul", price: 254150 }] } }));
  assert.equal(waV.status, 200);
  assert.ok(resend.every((c) => c.cuerpo.html.includes("$239.200") && c.cuerpo.html.includes(jv2.codigo)));

  // 8) Origen ajeno
  assert.equal((await correo(req("enviar-correo", { tipo: "club", datos: {} }, "https://evil.example"))).status, 403);

  // 9) Supabase quedó como fuente de verdad: pedidos aprobados, código usado, suscriptores
  const pedidosDb = SB.db.pedidos.map((p) => p.referencia).sort();
  assert.deepEqual(pedidosDb, [ref, refV2, refC1, "FV-1795000000060-BOLDA"].sort(), "solo los pagos APROBADOS quedan en pedidos");
  const pAna = SB.db.pedidos.find((p) => p.referencia === ref);
  assert.equal(pAna.total, 484750); assert.equal(pAna.wompi_tx_id, "tx-1"); assert.equal(pAna.origen, "webhook");
  assert.equal(SB.db.pedidos_items.filter((i) => i.pedido_id === pAna.id).length, 2);
  const cV = SB.db.codigos_descuento.find((c) => c.codigo === COD);
  assert.equal(cV.usado, true); assert.equal(cV.referencia_pedido, refV2);
  const sus = Object.fromEntries(SB.db.suscriptores.map((x) => [x.email, x.origen]));
  assert.equal(sus["vera@example.com"], "vip", "pidió su código en /vip y luego compró: sigue como vip");
  assert.equal(sus["ana@example.com"], "compra"); assert.equal(sus["post@example.com"], "vip"); assert.equal(sus["cira@example.com"], "circulo"); assert.equal(SB.db.codigos_descuento.find((c) => c.codigo === C10).usado, true); assert.equal(SB.db.codigos_descuento.find((c) => c.codigo === C10).referencia_pedido, refC1);

  // 10) FV15 histórico fuera de Black Friday: Supabase lo valida, da 15 % y se gasta al aprobar
  process.env.BLACK_FRIDAY_DESDE = "2099-01-01T00:00:00-05:00";
  SB.db.codigos_descuento.push({ codigo: "FV15-HISTO12", tipo: "FV15", email: "histo@example.com", usado: false, usado_en: null, referencia_pedido: null, origen: "circulo" });
  const ref15 = "FV-1795000000030-CLUBQ";
  const f15 = await (await sign(req("wompi-sign", { ref: ref15, items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV15-HISTO12" }))).json();
  assert.equal(f15.resumen.veredictoCodigo, "valido"); assert.equal(f15.resumen.descuento, 44850); assert.equal(f15.resumen.codigo, "FV15-HISTO12");
  await save(req("save-pending", { ref: ref15, fullName: "Histo", email: "histo@example.com", deliveryMethod: "bucaramanga", paymentMethod: "pse", cart: [{ id: "lampara-caribe-brisa", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }] }));
  assert.equal((await hook(firmarEvento("tx-15", "APPROVED", ref15, f15.amountInCents))).status, 200);
  assert.equal(SB.db.codigos_descuento.find((c) => c.codigo === "FV15-HISTO12").referencia_pedido, ref15);
  const r15b = await (await sign(req("wompi-sign", { ref: "FV-1795000000031-CLUBR", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV15-HISTO12" }))).json();
  assert.equal(r15b.resumen.veredictoCodigo, "usado"); assert.equal(r15b.resumen.descuento, 0);
  // FV15 que no existe en la base: sin descuento (antes "sin-verificar" se aplicaba igual)
  const r15c = await (await sign(req("wompi-sign", { ref: "FV-1795000000032-CLUBS", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV15-NOEXIST" }))).json();
  assert.equal(r15c.resumen.veredictoCodigo, "invalido"); assert.equal(r15c.resumen.descuento, 0);

  // 11) Supabase CAÍDO: el cobro va sin descuento (falla cerrado) y el webhook usa Google Forms de respaldo
  assert.equal(bloqueadas.length, 0, "con Supabase arriba no se escribe en Google: " + bloqueadas.join(", "));
  SB.db.codigos_descuento.push({ codigo: "FV15-CAIDO12", tipo: "FV15", email: "cai@example.com", usado: false });
  SB.modo = "caido";
  const errOrig = console.error; console.error = () => {};
  try {
    const fc = await (await sign(req("wompi-sign", { ref: "FV-1795000000040-CAIDO", items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV15-CAIDO12" }))).json();
    assert.equal(fc.resumen.veredictoCodigo, "sin-verificar"); assert.equal(fc.resumen.descuento, 0); assert.equal(fc.amountInCents, 29900000);
    await save(req("save-pending", { ref: "FV-1795000000040-CAIDO", fullName: "Cai", email: "cai@example.com", deliveryMethod: "bucaramanga", paymentMethod: "pse", cart: [{ id: "lampara-caribe-brisa", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }] }));
    resend.length = 0;
    assert.equal((await hook(firmarEvento("tx-c", "APPROVED", "FV-1795000000040-CAIDO", 29900000))).status, 500, "sin base: Wompi debe reintentar");
    assert.equal(resend.length, 2, "los correos salen igual");
  } finally { console.error = errOrig; }
  assert.deepEqual(bloqueadas.map((u) => new URL(u).host), ["docs.google.com"], "respaldo: un envío a Google Forms");
  SB.modo = "ok";
  assert.equal((await hook(firmarEvento("tx-c", "APPROVED", "FV-1795000000040-CAIDO", 29900000))).status, 200);
  assert.equal(SB.db.pedidos.filter((p) => p.referencia === "FV-1795000000040-CAIDO").length, 1, "el reintento lo registra");

  // 11b) Pagos que no cuadran o se pierden
  const S0 = { deliveryMethod: "bucaramanga" }, pieza = (id, qty) => [{ id, qty }];
  const firmar = async (r, items, x = {}) => { const q = await sign(req("wompi-sign", { ref: r, items, ...S0, ...x })); return { s: q.status, ...(await q.json()) }; };
  const guardar = (r, cart, x = {}) => save(req("save-pending", { ref: r, fullName: "Mar", email: "mar@example.com", city: "Girón", deliveryMethod: "bucaramanga", paymentMethod: "pse", cart, ...x }));
  const err0 = console.error; console.error = () => {};
  try {
    // misma referencia con otras piezas: no se firma
    const rA = "FV-1795000000060-AAAAA"; await guardar(rA, [{ id: "candelabro-arco", qty: 1, color: "Ámbar", name: "Candelabro" }]);
    const fA = await firmar(rA, pieza("candelabro-arco", 1)); assert.equal(fA.s, 200);
    assert.deepEqual([(await firmar(rA, pieza("lampara-caribe-brisa", 5))).s, (await firmar(rA, pieza("candelabro-arco", 1))).s], [409, 200]);
    // pagar otro monto: no entra como venta y Felipe recibe el aviso
    resend.length = 0;
    assert.equal((await hook(firmarEvento("tx-A", "APPROVED", rA, 100000))).status, 200);
    assert.ok(!SB.db.pedidos.some((p) => p.referencia === rA)); assert.equal(resend.length, 1);
    assert.deepEqual([resend[0].cuerpo.to[0], resend[0].cuerpo.subject], ["avisos@felipevergel.com", "Revisa este pago · " + rA]); assert.match(resend[0].cuerpo.html, /No despaches/);
    // pieza que no se firmó: fuera. Dos colores de la misma pieza: se conservan.
    const rB = "FV-1795000000061-BBBBB"; await guardar(rB, [{ id: "candelabro-arco", qty: 3, color: "Azul", name: "C" }, { id: "candelabro-arco", qty: 1, color: "Verde", name: "C" }]);
    const fB = await firmar(rB, [...pieza("candelabro-arco", 3), ...pieza("candelabro-arco", 1)]);
    await guardar(rB, [{ id: "candelabro-arco", qty: 1, color: "Verde", name: "C" }, { id: "candelabro-arco", qty: 3, color: "Azul", name: "C" }, { id: "lampara-caribe-brisa", qty: 10, name: "L" }], { _status: "done", _processedAt: 1 });
    resend.length = 0; assert.equal((await hook(firmarEvento("tx-B", "APPROVED", rB, fB.amountInCents))).status, 200); assert.equal(resend.length, 2);
    const pB = SB.db.pedidos.find((p) => p.referencia === rB);
    assert.deepEqual(SB.db.pedidos_items.filter((i) => i.pedido_id === pB.id).map((i) => [i.color, i.cantidad]).sort(), [["Azul", 3], ["Verde", 1]]);
    // después de pagado, nadie cambia el pedido; y si se anula, Felipe se entera
    await guardar(rB, [], { address: "OTRA" }); assert.ok(!/OTRA/.test(M0().get("pedidos/" + rB)));
    resend.length = 0; await hook(firmarEvento("tx-B", "VOIDED", rB, fB.amountInCents)); assert.equal(resend.length, 1);
    // pago aprobado sin pedido guardado: aviso
    resend.length = 0; assert.equal((await hook(firmarEvento("tx-N", "APPROVED", "FV-1795000000062-NADIE", 5000000))).status, 200); assert.equal(resend.length, 1);
    // Resend caído: 500 y al reintentar sí salen
    const rC = "FV-1795000000063-CCCCC"; await guardar(rC, [{ id: "candelabro-arco", qty: 1, name: "C" }]); const fC = await firmar(rC, pieza("candelabro-arco", 1));
    const bueno = globalThis.fetch; globalThis.fetch = async (u, i) => String(u).includes("api.resend.com") ? new Response("no", { status: 500 }) : bueno(u, i);
    assert.equal((await hook(firmarEvento("tx-C", "APPROVED", rC, fC.amountInCents))).status, 500); globalThis.fetch = bueno;
    // y si faltaron las piezas, el reintento las completa
    const pC = SB.db.pedidos.find((p) => p.referencia === rC); SB.db.pedidos_items = SB.db.pedidos_items.filter((i) => i.pedido_id !== pC.id);
    resend.length = 0; assert.equal((await hook(firmarEvento("tx-C", "APPROVED", rC, fC.amountInCents))).status, 200); assert.equal(resend.length, 2);
    assert.equal(SB.db.pedidos_items.filter((i) => i.pedido_id === pC.id).length, 1);
    // envío gratis con ciudad de afuera: no se firma
    const rD = "FV-1795000000064-DDDDD"; await guardar(rD, [{ id: "candelabro-arco", qty: 1, name: "C" }], { city: "Bogotá, D.C." });
    assert.deepEqual([(await firmar(rD, pieza("candelabro-arco", 1))).error, (await firmar(rD, pieza("candelabro-arco", 1), { deliveryMethod: "domicilio" })).ok], ["ciudad-fuera-de-zona", true]);
  } finally { console.error = err0; }

  // 12) Migración perezosa: FV20 pedido en /vip con el servidor ANTERIOR (solo en Blobs "vip-codigos")
  const M = globalThis.__BLOBS__;
  const shaE = (e) => crypto.createHash("sha256").update(e).digest("hex");
  M.set("vip-codigos/codigo:FV20-BLOBSAA", JSON.stringify({ codigo: "FV20-BLOBSAA", email: "blob@example.com", nombre: "Blob", origen: "vip", creado: "2026-11-19T21:25:00.000Z", usado: false }));
  M.set("vip-codigos/correo:" + shaE("blob@example.com"), JSON.stringify({ codigo: "FV20-BLOBSAA" }));
  const refB = "FV-1795000000050-BLOBX";
  const fb = await (await sign(req("wompi-sign", { ref: refB, items: [{ id: "lampara-caribe-brisa", qty: 1 }], deliveryMethod: "bucaramanga", discountCode: "FV20-BLOBSAA" }))).json();
  assert.equal(fb.resumen.veredictoCodigo, "valido"); assert.equal(fb.resumen.descuento, 59800);
  assert.equal(SB.db.codigos_descuento.find((c) => c.codigo === "FV20-BLOBSAA").creado_en, "2026-11-19T21:25:00.000Z");
  await save(req("save-pending", { ref: refB, fullName: "Blob", email: "blob@example.com", deliveryMethod: "bucaramanga", paymentMethod: "pse", cart: [{ id: "lampara-caribe-brisa", qty: 1, price: 299000, name: "Lámpara Caribe Brisa", color: "Azul" }] }));
  assert.equal((await hook(firmarEvento("tx-b", "APPROVED", refB, fb.amountInCents))).status, 200);
  assert.equal(SB.db.codigos_descuento.find((c) => c.codigo === "FV20-BLOBSAA").referencia_pedido, refB);
  const vb = await (await vipFn(req("vip-codigo", { accion: "solicitar", origen: "vip", nombre: "Blob", email: "blob@example.com", web: "" }))).json();
  assert.equal(vb.codigo, "FV20-BLOBSAA", "pedirlo otra vez devuelve el mismo código");
  assert.equal(JSON.parse(M.get("vip-codigos/codigo:FV20-BLOBSAA")).usado, false, "Blobs no se escribe");

  console.log("OK e2e (+ migración perezosa desde Blobs): firma, guardado, enviar-correo, webhook firmado e idempotente, inicio de BF por hora, FV20 completo (rechazado no gasta, aprobado gasta, reuso sin descuento, reemplaza BF), FV15 en BF no se gasta, FV15 histórico validado y gastado en Supabase, pedidos y suscriptores en Supabase, Supabase caído = sin descuento + respaldo en Forms.");
} finally {
  limpiar();
  await SB.cerrar();
}
