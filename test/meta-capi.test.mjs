import assert from "node:assert/strict";
import { enviarCompraMeta, eventoCompra } from "../netlify/functions/lib/meta-capi.js";

const pedido = { _serverPriced: true, email: " Cliente@Ejemplo.test ", phone: "300 000 0000", total: 65250, cart: [{ id: 1, sku: "A1", qty: 2 }] };
const e = eventoCompra("FV-1-A", pedido, {});
assert.equal(e.event_id, "FV-1-A");
assert.equal(e.custom_data.value, 65250);
assert.equal(e.custom_data.num_items, 2);
assert.ok(!JSON.stringify(e).toLowerCase().includes("ejemplo.test"));
assert.ok(!JSON.stringify(e).includes("3000000000"));

let llamadas = 0;
globalThis.fetch = async () => { llamadas++; throw new Error("sin red"); };
delete process.env.META_CAPI_TOKEN;
assert.equal((await enviarCompraMeta("FV-1-A", pedido, {})).motivo, "sin-token");
assert.equal(llamadas, 0);
process.env.META_CAPI_TOKEN = "prueba";
assert.equal((await enviarCompraMeta("FV-1-A", pedido, {})).ok, false);
assert.equal(llamadas, 1);
console.log("meta-capi: OK");
