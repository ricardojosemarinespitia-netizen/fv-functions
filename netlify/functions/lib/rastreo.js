// ============================================================
//  lib/rastreo.js  ·  Página oficial de rastreo de cada transportadora
// ------------------------------------------------------------
//  Probadas en un navegador el 24-dic-2026. `url(n)` lleva el número solo si la
//  página de la empresa lo recibe de verdad en la dirección; en las demás el
//  cliente lo pega (para eso está felipevergel.com/guia/).
//  La página /guia/ (web: guia/guia.js) tiene esta misma lista: si cambias una,
//  cambia la otra (test/guia.test.mjs las compara).
// ============================================================
const n = encodeURIComponent;
export const EMPRESAS = {
  servientrega: { nombre: "Servientrega", url: (g) => "https://mobile.servientrega.com/WebSitePortal/RastreoEnvioDetalle.html?Guia=" + n(g) },
  interrapidisimo: { nombre: "Interrapidísimo", url: () => "https://siguetuenvio.interrapidisimo.com/" },
  coordinadora: { nombre: "Coordinadora", url: (g) => "https://coordinadora.com/rastreo/rastreo-de-guia/detalle-de-rastreo-de-guia/?guia=" + n(g) },
  envia: { nombre: "Envía", url: (g) => "https://envia.co/rastreo/?guia=" + n(g) },
  tcc: { nombre: "TCC", url: (g) => "https://tcc.com.co/rastreo/?tipo=Gu%C3%ADa&documento=" + n(g) },
  // Deprisa no dejó entrar al navegador de pruebas: queda la portada, sin verificar.
  deprisa: { nombre: "Deprisa", url: () => "https://www.deprisa.com/" },
  472: { nombre: "4-72", url: () => "https://www.4-72.com.co/" }
};
export const RE_GUIA = /^[A-Z0-9][A-Z0-9-]{3,38}[A-Z0-9]$/;

const llano = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
/** Clave de la empresa a partir de su nombre, o null si no es una de las conocidas. */
export const claveEmpresa = (nombre) => Object.keys(EMPRESAS).find((k) => k === llano(nombre)) || null;

/** Enlaces para seguir un envío. Sin número válido no hay enlaces. */
export function enlacesRastreo(transportadora, guia, sitio = "https://felipevergel.com") {
  if (!RE_GUIA.test(guia || "")) return { empresa: null, copiar: null };
  const k = claveEmpresa(transportadora);
  // El número va en el #: no llega a ningún servidor ni queda en registros.
  return { empresa: k ? EMPRESAS[k].url(guia) : null, copiar: `${sitio}/guia/#${k || "otra"}.${guia}` };
}
