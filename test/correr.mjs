// npm test: corre TODOS los archivos de prueba. Los que no comparten nada van en
// paralelo; e2e-handlers va solo porque crea y borra un node_modules temporal.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
const RAIZ = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const JUNTOS = ["test/correos.test.mjs", "test/adaptador.test.mjs", "test/vip.test.mjs", "test/supabase.test.mjs", "test/meta-capi.test.mjs", "test/transferencia.test.mjs", "test/opiniones.test.mjs", "test/datos-envio.test.mjs", "test/app.test.mjs", "test/guia.test.mjs", "test/importador.test.mjs", "pruebas/sql-app.mjs"];
const correr = (f) => new Promise((ok) => {
  let s = ""; const p = spawn(process.execPath, ["--no-warnings", f], { cwd: RAIZ });
  for (const c of [p.stdout, p.stderr]) c.on("data", (d) => { s += d; });
  p.on("close", (codigo) => { console.log(`\n===== ${f}: ${codigo === 0 ? "bien" : "MAL (" + codigo + ")"}\n${s.trimEnd()}`); ok({ f, codigo, omitida: /^OMITIDA/m.test(s) }); });
});
const r = await Promise.all(JUNTOS.map(correr));
r.push(await correr("pruebas/e2e-handlers.mjs"));
const mal = r.filter((x) => x.codigo !== 0), om = r.filter((x) => x.omitida);
console.log(`\n${r.length - mal.length} de ${r.length} archivos de prueba bien.${om.length ? " Con partes OMITIDAS: " + om.map((x) => x.f).join(", ") : ""}${mal.length ? " MAL: " + mal.map((x) => x.f).join(", ") : ""}`);
process.exit(mal.length ? 1 : 0);
