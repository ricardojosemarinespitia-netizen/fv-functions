// Enlaces de rastreo y correo con guía. Sin red: node test/guia.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { EMPRESAS, enlacesRastreo, claveEmpresa } from "../netlify/functions/lib/rastreo.js";
import { construirCorreos } from "../netlify/functions/lib/correos.js";
let n = 0; const prueba = (t, f) => { f(); n++; console.log("  ok  " + t); };

prueba("cada nombre de la app tiene su empresa; las demás no", () => {
  for (const [t, k] of [["Servientrega", "servientrega"], ["Interrapidísimo", "interrapidisimo"], ["Coordinadora", "coordinadora"], ["Envía", "envia"], ["TCC", "tcc"], ["Deprisa", "deprisa"], ["4-72", "472"]]) assert.equal(claveEmpresa(t), k);
  for (const t of ["Otra", "", null, "constructor", "Entrega en persona"]) assert.equal(claveEmpresa(t), null);
});
prueba("sin número válido no hay enlaces y el número nunca va en la ruta propia", () => {
  for (const g of ["", null, "a b", "<x>", "../../x1234"]) assert.deepEqual(enlacesRastreo("TCC", g), { empresa: null, copiar: null });
  const e = enlacesRastreo("TCC", "691186252"); assert.equal(new URL(e.copiar).pathname, "/guia/"); assert.equal(new URL(e.copiar).search, ""); assert.equal(new URL(e.copiar).hash, "#tcc.691186252");
  assert.equal(enlacesRastreo("Otra", "691186252").empresa, null);
});
prueba("el correo sin guía o en persona no trae bloque de guía ni foto", () => {
  const p = { ref: "FV-1", fullName: "Ana Prueba", email: "a@example.com", cart: [{ id: "x", name: "Florero", qty: 1, price: 1 }], transportadora: "Servientrega", fotoGuia: { filename: "x", content: "x", content_id: "guia" } };
  for (const x of [p, { ...p, transportadora: "Entrega en persona", guia: "123456" }]) { const [c] = construirCorreos("despachada", x); assert.ok(!/cid:guia|\/guia\/#/.test(c.html)); assert.deepEqual(c.adjuntos, []); }
});
const web = [path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "web-limpio", "guia", "guia.js")].find((f) => fs.existsSync(f));
if (!web) console.log("OMITIDA: no está la web al lado para comparar la lista de empresas");
else prueba("la página /guia/ abre exactamente las mismas direcciones que el correo", () => {
  const abrir = (hash) => {
    const E = {}, el = (id) => (E[id] ||= { textContent: "", hidden: true, href: "", addEventListener() {} });
    vm.runInNewContext(fs.readFileSync(web, "utf8"), { document: { getElementById: el }, location: { hash }, window: { addEventListener() {} }, navigator: {}, setTimeout, encodeURIComponent }); return E;
  };
  for (const [k, x] of Object.entries(EMPRESAS)) { const E = abrir(`#${k}.RA123456785CO`); assert.equal(E.ver.href, x.url("RA123456785CO")); assert.ok(E.empresa.textContent.endsWith(x.nombre)); assert.equal(E.numero.textContent, "RA123456785CO"); }
  assert.equal(abrir("#otra.12345678").ver.hidden, true);
  for (const h of ["", "#", "#tcc.", "#tcc.<img>", "#TCC.12345", "#tcc.javascript:alert(1)"]) { const E = abrir(h); assert.deepEqual([E.envio.hidden, E.nada.hidden], [true, false], h); }
  assert.equal(abrir("#constructor.12345678").ver.hidden, true);
});
console.log(`\n${n} pruebas OK`);
