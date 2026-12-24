// App de ventas con la base en memoria, sin red: node test/app.test.mjs
import { crearBaseFalsa } from "./supabase-falso.mjs";
import { correr } from "./app-escenarios.mjs";
globalThis.fetch = async (u) => { throw new Error("RED BLOQUEADA: " + u); };
const SB = crearBaseFalsa(), DEF = { usado: false, usado_en: null, referencia_pedido: null };
await correr({ cfg: SB.cfg, fetch: SB.fetch, fallar: (x) => { SB.modo = x ? "caido" : "ok"; }, filas: async (t) => SB.db[t], insertar: async (t, o) => { SB.db[t].push({ ...DEF, ...o }); }, limpiar: async () => { for (const t of Object.values(SB.db)) t.length = 0; } });
