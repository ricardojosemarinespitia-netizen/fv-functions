// ============================================================
//  generar-catalogo-app.mjs  ·  categoría y fotos de cada pieza para la app de ventas
// ------------------------------------------------------------
//  Lee products.js del sitio y escribe netlify/functions/lib/app/catalogo.js.
//    node generar-catalogo-app.mjs [ruta/a/products.js]
//  Correrlo cuando entre una pieza nueva, igual que generar-catalogo.mjs.
// ============================================================
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const AQUI = path.dirname(fileURLToPath(import.meta.url));
const origen = path.resolve(process.argv[2] || path.join(AQUI, "../web-limpio/products.js"));
const P = new Function("window", fs.readFileSync(origen, "utf8") + ";return PRODUCTS")({});
const ruta = (i) => "/" + String(i || "").split("?")[0].replace(/^\/+/, "");
const o = {};
for (const p of P) {
  const colores = {};
  for (const [c, i] of Object.entries(p.colorImages || {})) if (p.images[i]) colores[c] = ruta(p.images[i]);
  o[p.id] = { nombre: p.name, categoria: p.cat, imagen: ruta(p.images[0]), colores };
}
const destino = path.join(AQUI, "netlify/functions/lib/app/catalogo.js");
fs.mkdirSync(path.dirname(destino), { recursive: true });
fs.writeFileSync(destino, `// GENERADO con: node generar-catalogo-app.mjs   NO EDITAR A MANO. Piezas: ${P.length}\nexport const PIEZAS = ${JSON.stringify(o, null, 1)};\n`);
console.log("piezas:", P.length);
