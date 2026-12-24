// Coherencia sitio <-> servidor de correos.  node test/coherencia-sitio.test.mjs "<carpeta del sitio>"
// Comprueba: el hash del código del Círculo (fnv1a7) es idéntico, el sitio
// llama a esta función por su URL de producción y no queda nada de EmailJS.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { codigoClub, ORIGENES_OK } from "../netlify/functions/lib/correos.js";

const SITIO = process.argv[2];
if (!SITIO) { console.error("Uso: node test/coherencia-sitio.test.mjs <carpeta del sitio>"); process.exit(2); }
const leer = (f) => fs.readFileSync(path.join(SITIO, f), "utf8");
const index = leer("index.html");

// 1) El sitio no inventa códigos: ni la fórmula vieja ni un FV15 armado en el navegador.
for (const f of ["index.html", "circulo.js", "perfil.js"]) assert.ok(!/fnv1a7|codigoPara|generarCodigo|"FV15-"\s*\+|oauth2\/v3\/userinfo/.test(leer(f)), f + " todavía inventa códigos o le cree al navegador");

// 2) URL de la función y CSP
const URL_FN = "https://exquisite-pasca-848b8b.netlify.app/.netlify/functions/enviar-correo";
const URL_VIP = "https://exquisite-pasca-848b8b.netlify.app/.netlify/functions/vip-codigo";
assert.ok(index.includes(URL_VIP), "index.html (Círculo) no llama a vip-codigo");
assert.ok(leer("vip/index.html").includes(URL_VIP), "/vip no llama a vip-codigo");
assert.ok(leer("customer-info.html").includes(URL_VIP), "customer-info no verifica FV20");
assert.ok(!/Vista previa/.test(leer("vip/index.html")), "/vip sigue en vista previa");
assert.ok(leer("checkout.html").includes(URL_FN), "checkout.html no llama a enviar-correo");
for (const f of ["index.html", "checkout.html", "customer-info.html", "product.html", "_headers"]) {
  const t = leer(f);
  assert.ok(!/emailjs/i.test(t), f + " todavía menciona EmailJS");
  const csp = (t.match(/connect-src[^;"]*/) || [""])[0];
  assert.ok(csp.includes("https://exquisite-pasca-848b8b.netlify.app"), f + ": connect-src sin el servidor de funciones");
  // Supabase es la base: el sitio ya no habla con la hoja (Apps Script) ni con Google Forms.
  assert.ok(!/script\.google\.com|script\.googleusercontent\.com|docs\.google\.com/.test(t), f + " todavía menciona Apps Script / Google Forms");
}
const ci = leer("customer-info.html");
assert.ok(!/action=checkCode/.test(ci), "customer-info sigue verificando FV15 en el Apps Script");
assert.ok(/accion:"entrar",token/.test(index) && /accion: 'entrar', token/.test(leer("circulo.js")), "Google no entra por el servidor");
assert.ok(/pedido:datosPedido\(order\)/.test(leer("checkout.html")), "checkout no manda el pedido de WhatsApp a ventas-registrar");
assert.deepEqual(ORIGENES_OK, ["https://felipevergel.com", "https://www.felipevergel.com"]);
// 3) Círculo = FV10 (10 %); el 20 % queda solo para /vip. El sitio y el servidor hablan igual.
const prod = leer("products.js");
for (const [f, t] of [["products.js", prod], ["customer-info.html", ci], ["checkout.html", leer("checkout.html")]]) {
  assert.ok(/FV10-\[A-Z0-9\]\{7\}/.test(t), f + " no reconoce el formato FV10");
}
assert.ok(/tipo==="circulo"/.test(prod) && /codigoMenorQueBF/.test(prod), "products.js sin la regla del FV10 (10 % / no suma con Black Friday)");
assert.ok(/10&#8239;% de descuento|>10<span class="club-cover-pct">/.test(index), "el popup del Círculo no muestra el 10 %");
assert.ok(!/Tu código personal del 20&#8239;%<\/p>/.test(index), "el popup del Círculo sigue prometiendo 20 % por defecto");
console.log("coherencia sitio/servidor OK");
