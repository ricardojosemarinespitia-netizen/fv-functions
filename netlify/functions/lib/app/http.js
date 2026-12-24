// ============================================================
//  lib/app/http.js  ·  API de la app de ventas (sin depender de Netlify)
// ------------------------------------------------------------
//  /.netlify/functions/app-ventas?accion=...   Ver CONTRATO_APP_FELIPE.md.
//  La base es Supabase (pedidos, pedidos_items, gastos): la MISMA de la web.
//  Los filtros se arman solo con valores validados (uuid, mes, listas fijas);
//  la búsqueda libre se hace en memoria y nunca llega a la consulta.
// ============================================================
import crypto from "node:crypto";
import { sbFetch, filtro } from "../supabase-rest.js";
import { ORIGENES_OK, dentroDelLimite, enviarCorreos } from "../correos.js";
import { leerItems, pedidoParaCorreo } from "../supabase-pedidos.js";
import { aprobarPago } from "../transferencia.js";
import { configurada, normalizar, RE_CORREO, autorizados, pedirCodigo, revisarCodigo, crearSesion, leerSesion } from "./acceso.js";
import { ABIERTOS, enlaceEnvio } from "../datos-envio.js";
import { clavesVapid, altaPush, bajaPush } from "./push.js";
import * as D from "./datos.js";

const MAX_CUERPO = 32 * 1024;
const MAX_CUERPO_FOTO = Math.ceil(D.MAX_FOTO * 1.34) + 16 * 1024; // solo pedido-guia; Netlify corta en 6 MB
const P = "/rest/v1/pedidos";
const G = "/rest/v1/gastos";
const PUBLICAS = { entrar: "POST", verificar: "POST" };
const PRIVADAS = {
  pedidos: "GET", gastos: "GET", resumen: "GET", "push-clave": "GET",
  "pedido-nuevo": "POST", "pedido-estado": "POST", "pedido-editar": "POST", "pedido-enlace": "POST", "pedido-guia": "POST", "pedido-quitar": "POST",
  "gasto-nuevo": "POST", "gasto-borrar": "POST", "push-alta": "POST", "push-baja": "POST"
};

class Respuesta extends Error { constructor(status, body) { super(body.error || "ok"); this.status = status; this.body = body; } }
const falla = (status, error, mensaje, mas = {}) => new Respuesta(status, { ok: false, error, mensaje, ...mas });
const sinBase = (r) => { console.error("app-ventas: la base respondió", r && r.status); return falla(500, "base-no-disponible", "La base de datos no respondió. Vuelve a intentar."); };

function cabeceras(origen, permitidos) {
  const h = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Origin" };
  if (permitidos.includes(origen)) Object.assign(h, {
    "Access-Control-Allow-Origin": origen, "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "600"
  });
  return h;
}

/**
 * @param {{metodo, origen, ip, params:URLSearchParams, autorizacion, cuerpo}} req
 * @param {{env, db, dbFetch?, fetchFn?, rlStore?, pushStore?, transfStore?, ahora?, alEnviar?, origenes?, sitio?, pisoMs?}} deps
 * @returns {Promise<{status, headers, body:string|null}>}
 */
export async function procesarApp(req, deps) {
  const permitidos = deps.origenes || ORIGENES_OK;
  const headers = cabeceras(req.origen, permitidos);
  const salida = (status, body) => ({ status, headers, body: body == null ? null : JSON.stringify(body) });
  try {
    if (req.origen && !permitidos.includes(req.origen)) throw falla(403, "origen-no-permitido", "Abre la app desde felipevergel.com.");
    if (req.metodo === "OPTIONS") return salida(204);
    const accion = String(req.params.get("accion") || "");
    const metodo = Object.hasOwn(PUBLICAS, accion) ? PUBLICAS[accion] : Object.hasOwn(PRIVADAS, accion) ? PRIVADAS[accion] : null;
    if (!metodo) throw falla(404, "accion-desconocida", "Esa acción no existe.");
    if (req.metodo !== metodo) throw falla(400, "metodo-no-permitido", "Esa acción no se hace así.");
    const env = deps.env || process.env;
    // Sin variables no entra nadie.
    if (!configurada(env, deps.db)) throw falla(500, "sin-configurar", "La app todavía no está configurada. Avísale a Ricardo.");
    const ctx = { ...deps, env, ahora: deps.ahora || Date.now(), params: req.params, ip: req.ip };
    if (!Object.hasOwn(PUBLICAS, accion)) {
      ctx.correo = leerSesion(req.autorizacion, env, ctx.ahora);
      if (!ctx.correo) throw falla(401, "sesion", "Tu sesión venció. Entra de nuevo.");
    }
    if (metodo === "POST") {
      if (Buffer.byteLength(req.cuerpo || "") > (accion === "pedido-guia" ? MAX_CUERPO_FOTO : MAX_CUERPO)) throw falla(400, "muy-grande", "Eso es demasiado largo.");
      try { ctx.b = JSON.parse(req.cuerpo); } catch { ctx.b = null; }
      if (!ctx.b || typeof ctx.b !== "object" || Array.isArray(ctx.b)) throw falla(400, "json-invalido", "No se entendió lo que se envió.");
    }
    return salida(200, { ok: true, ...(await ACCIONES[accion](ctx)) });
  } catch (e) {
    if (e instanceof Respuesta) return salida(e.status, e.body);
    if (e && e.falta) return salida(400, { ok: false, error: "datos-invalidos", mensaje: e.message });
    console.error("app-ventas: error interno:", (e && e.message) || "desconocido"); // sin datos de clientes
    return salida(500, { ok: false, error: "error-interno", mensaje: "Algo falló en el servidor. Vuelve a intentar." });
  }
}

// ── Lecturas ──
async function leerTodo(c, ruta) {
  const todo = [];
  for (let desde = 0; desde < 10000; desde += 1000) {
    const r = await sbFetch(c.db, `${ruta}&limit=1000&offset=${desde}`, { fetchFn: c.dbFetch });
    if (!r.ok || !Array.isArray(r.datos)) throw sinBase(r);
    todo.push(...r.datos);
    if (r.datos.length < 1000) break;
  }
  return todo;
}
const enMes = (campo, desde, hasta) => `&${campo}=gte.${filtro(desde)}&${campo}=lt.${filtro(hasta)}`;
async function conItems(c, filas) {
  const por = new Map(filas.map((f) => [f.id, []]));
  for (const i of await leerItems(c.db, filas, { fetchFn: c.dbFetch })) if (por.has(i.pedido_id)) por.get(i.pedido_id).push(i);
  return filas.map((f) => D.aPedido(f, por.get(f.id)));
}
async function filaPor(c, campo, valor, columnas = D.COLUMNAS) {
  const r = await sbFetch(c.db, `${P}?${campo}=eq.${filtro(valor)}&select=${columnas}`, { fetchFn: c.dbFetch });
  if (!r.ok || !Array.isArray(r.datos)) throw sinBase(r);
  return r.datos[0] || null;
}
async function filaObligada(c, campo, valor, columnas) {
  const f = await filaPor(c, campo, valor, columnas);
  if (!f || f.quitado_en) throw falla(404, "no-existe", "Ese pedido no existe.");
  return f;
}
const pedidoDe = async (c, f) => (await conItems(c, [f]))[0];
const mesPedido = (c, obligatorio) => {
  const m = c.params.get("mes");
  if (!m && !obligatorio) return null;
  if (!D.RE_MES.test(m || "")) throw new D.Falta("Revisa el mes.");
  return m;
};
async function parchar(c, ruta, body) {
  const r = await sbFetch(c.db, ruta, { method: "PATCH", prefer: "return=representation", body, fetchFn: c.dbFetch });
  if (!r.ok) throw sinBase(r);
  return (r.datos || [])[0] || null;
}

const ACCIONES = {
  async entrar(c) {
    const correo = normalizar(c.b.correo);
    if (!RE_CORREO.test(correo)) throw new D.Falta("Escribe tu correo completo.");
    if (!(await dentroDelLimite("appEntrar", c.ip, correo, { store: c.rlStore, ahora: c.ahora }))) throw falla(429, "muchos-intentos", "Pediste muchos códigos. Espera una hora.");
    // Mismo tiempo mínimo exista o no el correo, para que la demora no lo delate.
    const piso = new Promise((ok) => setTimeout(ok, c.pisoMs == null ? 2500 : c.pisoMs));
    try {
      const r = await pedirCodigo(correo, c);
      if (r === "correo-fallo" || r === "muchos-envios") console.error("app-ventas: código no enviado:", r);
    } catch (e) { console.error("app-ventas: entrar:", e && e.message); }
    await piso;
    return {};
  },

  async verificar(c) {
    const correo = normalizar(c.b.correo), codigo = typeof c.b.codigo === "string" ? c.b.codigo.replace(/\s/g, "") : "";
    if (!RE_CORREO.test(correo) || !/^\d{6}$/.test(codigo)) throw new D.Falta("El código tiene 6 números.");
    if (!(await dentroDelLimite("appVerificar", c.ip, correo, { store: c.rlStore, ahora: c.ahora }))) throw falla(429, "muchos-intentos", "Muchos intentos seguidos. Espera una hora.");
    if (!(await revisarCodigo(correo, codigo, c))) throw falla(401, "codigo-invalido", "Ese código no sirve o ya venció. Pide uno nuevo.");
    return { ...crearSesion(correo, c.env, c.ahora), nombre: autorizados(c.env).get(correo) };
  },

  async pedidos(c) {
    const estado = c.params.get("estado"), mes = mesPedido(c), q = D.buscable(D.texto(c.params.get("q"), 80, "la búsqueda"));
    if (estado && estado !== "revisar") D.uno(estado, D.ESTADOS, "un estado válido");
    const filas = await leerTodo(c, `${P}?select=${D.COLUMNAS}&quitado_en=is.null${mes ? enMes("fecha_pedido", D.inicioMes(mes), D.inicioMes(D.sumarMes(mes, 1))) : ""}&order=fecha_pedido.desc,id`);
    const conteos = Object.fromEntries([...D.ESTADOS, "revisar"].map((e) => [e, 0]));
    let ps;
    if (q) {
      const partes = q.split(/\s+/);
      const todos = (await conItems(c, filas)).filter((p) => {
        const t = D.buscable([p.cliente, p.referencia, p.celular, p.correo, p.ciudad, p.guia, ...p.items.flatMap((i) => [i.nombre, i.color])].filter(Boolean).join(" "));
        return partes.every((x) => t.includes(x));
      });
      for (const p of todos) conteos[p.estado]++;
      ps = estado ? todos.filter((p) => p.estado === estado) : todos;
    } else {
      for (const f of filas) conteos[f.estado]++;
      ps = await conItems(c, estado ? filas.filter((f) => f.estado === estado) : filas);
    }
    return { pedidos: ps, conteos };
  },

  async "pedido-nuevo"(c) {
    const b = c.b, idem = D.uuid(b.idem, "el identificador de la venta"), items = D.piezas(b.items), pct = D.porcentaje(b.descuento_pct);
    const estado = D.uno(b.estado, D.ESTADOS, "el estado"), ahora = new Date(c.ahora).toISOString();
    const fila = {
      idem, items_lote: idem, referencia: `FV-${c.ahora}-A${crypto.randomBytes(4).toString("hex").toUpperCase()}`, origen: "app",
      fecha_pedido: D.mediodia(D.fecha(b.fecha)), cliente_nombre: D.texto(b.cliente, 100, "el nombre del cliente", { obligatorio: true }),
      cliente_telefono: D.texto(b.celular, 30, "el celular"), cliente_email: D.correo(b.correo), cliente_documento: D.documento(b.documento), direccion: D.texto(b.direccion, 200, "la dirección"), ciudad: D.texto(b.ciudad, 80, "la ciudad"),
      canal: D.uno(b.canal, D.CANALES, "por dónde vendiste"), medio_pago: D.uno(b.medio_pago, D.MEDIOS, "el medio de pago"), metodo_pago: b.medio_pago,
      notas: D.texto(b.notas, 600, "las notas", { multi: true }), estado, estado_pago: D.VENDIDOS.includes(estado) ? "APPROVED" : "PENDIENTE",
      ...D.tiempos({}, estado, ahora), ...D.cuentas(items, pct), descuento_pct: pct, envio: 0,
      transportadora: b.en_persona !== undefined && D.booleano(b.en_persona, "la entrega") ? D.EN_PERSONA : null
    };
    const r = await sbFetch(c.db, `${P}?on_conflict=idem`, { method: "POST", prefer: "resolution=ignore-duplicates,return=representation", body: [fila], fetchFn: c.dbFetch });
    if (!r.ok) throw sinBase(r);
    let f = (r.datos || [])[0];
    if (!f) {
      f = await filaObligada(c, "idem", idem); // doble toque: es la misma venta
      if (f.items_lote !== idem || f.total !== fila.total) return { pedido: await pedidoDe(c, f) };
    }
    // ids fijos: si la primera vez se cayó antes de guardar las piezas, repetir las completa sin duplicar.
    const ri = await sbFetch(c.db, "/rest/v1/pedidos_items?on_conflict=id", { method: "POST", prefer: "resolution=ignore-duplicates,return=minimal", body: items.map((i, n) => ({ id: D.uuidDe(idem, n), pedido_id: f.id, lote: idem, ...i })), fetchFn: c.dbFetch });
    if (!ri.ok) throw sinBase(ri);
    return { pedido: await pedidoDe(c, f) };
  },

  async "pedido-estado"(c) {
    const b = c.b, id = D.uuid(b.id, "el pedido"), estado = D.uno(b.estado, D.ESTADOS, "el estado");
    const desde = b.desde === "revisar" ? "revisar" : D.uno(b.desde, D.ESTADOS, "el estado anterior"), avisar = b.avisar === true;
    const envio = {};
    if (b.transportadora !== undefined) envio.transportadora = D.texto(b.transportadora, 60, "la transportadora");
    if (b.guia !== undefined) envio.guia = D.texto(b.guia, 40, "la guía");
    else if (estado === "despachado" && envio.transportadora) envio.guia = null; // otro despacho sin guía no hereda la anterior
    if (Object.keys(envio).length && estado !== "despachado") throw new D.Falta("La guía solo va al despachar.");
    if (estado === desde && estado !== "despachado") throw new D.Falta("El pedido ya está en ese paso.");
    const f = await filaObligada(c, "id", id);
    const cambio409 = async (x) => falla(409, "ya-cambio", "Este pedido ya había cambiado. Mira cómo quedó.", { pedido: await pedidoDe(c, x) });
    if (f.estado !== desde) throw await cambio409(f);
    const cambios = { ...envio, ...D.tiempos(f, estado, new Date(c.ahora).toISOString()) };
    let nueva, correo = "no";

    if (D.VENDIDOS.includes(estado) && !D.VENDIDOS.includes(desde)) {
      // Dar un pago por recibido: la MISMA operación del botón del correo.
      const a = await aprobarPago({ ref: f.referencia, desde, destino: estado, avisar: avisar && estado === "pagado", cambios, exigirBase: true },
        { store: c.transfStore, db: c.db, dbFetch: c.dbFetch, env: c.env, fetchFn: c.fetchFn, ahora: c.ahora, alEnviar: c.alEnviar });
      if (a.estado === "error") throw sinBase(null);
      if (a.estado !== "aprobada") throw await cambio409(a.fila);
      nueva = a.fila;
      correo = a.correo === "ya-enviado" ? "no" : a.correo;
    } else {
      const cambio = crypto.randomUUID();
      nueva = await parchar(c, `${P}?id=eq.${id}&estado=eq.${desde}`, { ...cambios, estado, cambio_id: cambio, ...(estado === "por_verificar" ? { estado_pago: "PENDIENTE" } : {}) });
      if (!nueva) {
        const x = await filaObligada(c, "id", id, "*");
        if (x.cambio_id !== cambio) throw await cambio409(x);
        nueva = x; // la primera respuesta se perdió, pero el cambio era este
      }
    }
    const adelante = estado === "despachado" && (desde === "cancelado" || D.rango(desde) <= D.rango(estado));
    if (avisar && adelante) correo = await avisarDespacho(c, nueva);
    return { pedido: await pedidoDe(c, nueva), correo };
  },

  /**
   * «Analizar guía»: guarda transportadora y guía, despacha si faltaba y le manda al cliente la foto con los datos.
   * La foto y lo transcrito solo pasan hacia el correo de ESE cliente: no se guardan ni se registran.
   * Repetir la misma guía (doble toque o respuesta perdida) no cambia nada dos veces ni repite el correo.
   */
  async "pedido-guia"(c) {
    const b = c.b, id = D.uuid(b.id, "el pedido"), desde = D.uno(b.desde, ["en_produccion", "despachado"], "el estado anterior");
    const transportadora = D.texto(b.transportadora, 60, "la transportadora", { obligatorio: true }), guia = D.guia(b.guia);
    if (transportadora.toLowerCase() === D.EN_PERSONA.toLowerCase()) throw new D.Falta("Una entrega en persona no lleva guía.");
    const l = b.leido && typeof b.leido === "object" ? b.leido : {};
    const leido = { destinatario: D.texto(l.destinatario, 100, "el destinatario"), ciudad: D.texto(l.ciudad, 80, "la ciudad"), direccion: D.texto(l.direccion, 200, "la dirección"), fecha: l.fecha ? D.fecha(l.fecha) : null };
    const foto = D.fotoJpeg(b.foto), f = await filaObligada(c, "id", id);
    const cambio409 = async (x) => falla(409, "ya-cambio", "Este pedido ya había cambiado. Mira cómo quedó.", { pedido: await pedidoDe(c, x) });
    const esEsta = (x) => x.estado === "despachado" && x.guia === guia && x.transportadora === transportadora;
    const repetida = esEsta(f);
    if (!repetida) {
      if (f.estado !== desde || (desde === "despachado" && f.guia)) throw await cambio409(f);
      if (f.transportadora === D.EN_PERSONA) throw new D.Falta("Este pedido se entrega en persona. Cámbialo primero en «Editar».");
    }
    const completo = repetida || desde === "despachado" ? [] : [[String(f.cliente_telefono || "").replace(/\D/g, "").length >= 7, "celular"], [f.cliente_documento, "cédula"], [f.ciudad, "ciudad"], [f.direccion, "dirección"]];
    const falta = [[f.cliente_email, "correo"], ...completo].filter((x) => !x[0]).map((x) => x[1]);
    if (falta.length) throw falla(400, "faltan-datos", `Para enviarlo falta: ${falta.join(", ")}.`);
    if (!(await dentroDelLimite("appGuia", c.ip, id, { store: c.rlStore, ahora: c.ahora }))) throw falla(429, "muchos-intentos", "Muchos envíos seguidos. Espera una hora.");
    let nueva = f;
    if (!repetida) {
      nueva = await parchar(c, `${P}?id=eq.${id}&estado=eq.${desde}${desde === "despachado" ? "&guia=is.null" : ""}`, { ...D.tiempos(f, "despachado", new Date(c.ahora).toISOString()), estado: "despachado", transportadora, guia, cambio_id: crypto.randomUUID() });
      if (!nueva) {
        nueva = await filaObligada(c, "id", id);
        if (!esEsta(nueva)) throw await cambio409(nueva);
      }
    }
    const correo = await avisarDespacho(c, nueva, { leido, fotoGuia: { filename: `guia-${guia}.jpg`, content: foto, content_id: "guia" } });
    return { pedido: await pedidoDe(c, nueva), correo };
  },

  async "pedido-editar"(c) {
    const b = c.b, f = await filaObligada(c, "id", D.uuid(b.id, "el pedido")), hay = (k) => b[k] !== undefined;
    if (hay("estado")) throw new D.Falta("El estado se cambia con su botón.");
    const cambios = {};
    if (hay("fecha")) cambios.fecha_pedido = D.mediodia(D.fecha(b.fecha));
    if (hay("cliente")) cambios.cliente_nombre = D.texto(b.cliente, 100, "el nombre del cliente", { obligatorio: true });
    if (hay("celular")) cambios.cliente_telefono = D.texto(b.celular, 30, "el celular");
    if (hay("correo")) cambios.cliente_email = D.correo(b.correo);
    if (hay("documento")) cambios.cliente_documento = D.documento(b.documento);
    if (hay("direccion")) cambios.direccion = D.texto(b.direccion, 200, "la dirección");
    if (hay("ciudad")) {
      cambios.ciudad = D.texto(b.ciudad, 80, "la ciudad");
      // El departamento de la compra web es el de la ciudad vieja: con otra ciudad hay que decir cuál es.
      if (f.departamento && cambios.ciudad && cambios.ciudad !== f.ciudad && !/,/.test(cambios.ciudad) && !/^bogot/i.test(cambios.ciudad)) throw new D.Falta("Escribe la ciudad con su departamento. Por ejemplo: Cali, Valle del Cauca.");
    }
    if (hay("notas")) cambios.notas = D.texto(b.notas, 600, "las notas", { multi: true });
    if (hay("en_persona")) {
      // Al quitarla solo se borra ese texto: una transportadora de verdad no se toca.
      if (D.booleano(b.en_persona, "la entrega")) Object.assign(cambios, { transportadora: D.EN_PERSONA, guia: null });
      else if (f.transportadora === D.EN_PERSONA) cambios.transportadora = null;
    }
    if (hay("medio_pago")) cambios.medio_pago = D.uno(b.medio_pago, D.MEDIOS, "el medio de pago");
    if (hay("canal")) {
      cambios.canal = D.uno(b.canal, D.CANALES, "por dónde vendiste");
      if (D.esWeb(f) && cambios.canal !== f.canal) throw falla(400, "pedido-web", "Este pedido entró por la página: el canal no se cambia.");
    }
    let ruta = `${P}?id=eq.${f.id}`;
    if (hay("items") || hay("descuento_pct")) {
      // Lo importado del Excel sí se corrige, aunque su canal diga web: ahí el servidor no hizo la cuenta.
      if (D.esWeb(f) || (f.canal === "web" && f.origen !== "excel")) throw falla(400, "pedido-web", "Este pedido entró por la página: las piezas y el valor no se cambian.");
      const items = hay("items") ? D.piezas(b.items) : await leerItems(c.db, [f], { fetchFn: c.dbFetch });
      // Sin descuento nuevo se conserva el que tenía.
      const previo = f.descuento_pct != null ? Number(f.descuento_pct) : f.subtotal > 0 ? (f.descuento / f.subtotal) * 100 : 0;
      const pct = hay("descuento_pct") ? D.porcentaje(b.descuento_pct) : previo;
      Object.assign(cambios, D.cuentas(items, pct, f.envio), { descuento_pct: Math.round(pct * 100) / 100 });
      if (hay("items")) {
        const lote = crypto.randomUUID();
        const r = await sbFetch(c.db, "/rest/v1/pedidos_items?on_conflict=id", { method: "POST", prefer: "resolution=ignore-duplicates,return=minimal", body: items.map((i, n) => ({ id: D.uuidDe(lote, n), pedido_id: f.id, lote, ...i })), fetchFn: c.dbFetch });
        if (!r.ok) throw sinBase(r);
        cambios.items_lote = lote; // hasta aquí nadie ve las piezas nuevas; este cambio las estrena de una vez
      }
      ruta += f.items_lote ? `&items_lote=eq.${f.items_lote}` : "&items_lote=is.null";
      ruta += `&total=eq.${Number(f.total)}`;
    }
    if (!Object.keys(cambios).length) return { pedido: await pedidoDe(c, f) };
    const nueva = await parchar(c, ruta, cambios);
    if (!nueva) {
      const x = await filaObligada(c, "id", f.id);
      if (!cambios.items_lote || x.items_lote !== cambios.items_lote) throw falla(409, "ya-cambio", "Este pedido ya había cambiado. Mira cómo quedó.", { pedido: await pedidoDe(c, x) });
      return { pedido: await pedidoDe(c, x) };
    }
    return { pedido: await pedidoDe(c, nueva) };
  },

  /** Quita de la app un pedido cancelado, para siempre. La fila queda en la base con quitado_en. */
  async "pedido-quitar"(c) {
    const id = D.uuid(c.b.id, "el pedido"), f = await filaPor(c, "id", id);
    if (!f) throw falla(404, "no-existe", "Ese pedido no existe.");
    if (f.quitado_en) return {};
    if (f.estado !== "cancelado" || !(await parchar(c, `${P}?id=eq.${id}&estado=eq.cancelado`, { quitado_en: new Date(c.ahora).toISOString() })))
      throw falla(409, "ya-cambio", "Solo se quitan los pedidos cancelados.", { pedido: await pedidoDe(c, await filaObligada(c, "id", id)) });
    return {};
  },

  /** Enlace para que el cliente llene sus datos de entrega (lib/datos-envio.js). */
  async "pedido-enlace"(c) {
    const f = await filaObligada(c, "id", D.uuid(c.b.id, "el pedido"));
    if (!ABIERTOS.includes(f.estado)) throw falla(409, "ya-cambio", "Este pedido ya no necesita datos de envío.", { pedido: await pedidoDe(c, f) });
    return { enlace: enlaceEnvio(f.id, c.env, c.sitio) };
  },

  async gastos(c) {
    const mes = mesPedido(c, true);
    const filas = await leerTodo(c, `${G}?select=id,fecha,categoria,concepto,valor,notas&borrado_en=is.null${enMes("fecha", mes + "-01", D.sumarMes(mes, 1) + "-01")}&order=fecha.desc,id`);
    return { gastos: filas.map(D.aGasto) };
  },

  async "gasto-nuevo"(c) {
    const b = c.b, idem = b.idem == null ? crypto.randomUUID() : D.uuid(b.idem, "el identificador del gasto");
    const fila = {
      idem, fecha: D.fecha(b.fecha), categoria: D.uno(b.categoria, D.CATEGORIAS_GASTO, "la categoría"), concepto: D.texto(b.concepto, 120, "el concepto", { obligatorio: true }),
      valor: D.entero(b.valor, 1, 1_000_000_000, "el valor"), notas: D.texto(b.notas, 600, "las notas", { multi: true })
    };
    const r = await sbFetch(c.db, `${G}?on_conflict=idem`, { method: "POST", prefer: "resolution=ignore-duplicates,return=representation", body: [fila], fetchFn: c.dbFetch });
    if (!r.ok) throw sinBase(r);
    let g = (r.datos || [])[0];
    if (!g) {
      const x = await sbFetch(c.db, `${G}?idem=eq.${idem}&select=*`, { fetchFn: c.dbFetch });
      g = x.ok && (x.datos || [])[0];
      if (!g) throw sinBase(x);
    }
    return { gasto: D.aGasto(g) };
  },

  async "gasto-borrar"(c) {
    const id = D.uuid(c.b.id, "el gasto");
    if (!(await parchar(c, `${G}?id=eq.${id}&borrado_en=is.null`, { borrado_en: new Date(c.ahora).toISOString() }))) {
      const x = await sbFetch(c.db, `${G}?id=eq.${id}&select=id`, { fetchFn: c.dbFetch });
      if (!x.ok) throw sinBase(x);
      if (!(x.datos || []).length) throw falla(404, "no-existe", "Ese gasto no existe."); // si existe, ya estaba borrado
    }
    return {};
  },

  async resumen(c) {
    // Un mes (con los 6 últimos para comparar) o un año completo: ?mes=2026-12 o ?anio=2026
    const anio = c.params.get("anio");
    if (anio && !/^20\d\d$/.test(anio)) throw new D.Falta("Revisa el año.");
    const mes = anio ? null : mesPedido(c, true), cuantos = anio ? 12 : 6;
    const primero = anio ? anio + "-01" : D.sumarMes(mes, -5), fin = D.sumarMes(primero, cuantos), cuenta = (m) => !!anio || m === mes;
    const [filas, gastos] = await Promise.all([
      leerTodo(c, `${P}?select=id,fecha_pedido,estado,canal,total,items_lote&estado=in.(por_verificar,revisar,${D.VENDIDOS.join(",")})${enMes("fecha_pedido", D.inicioMes(primero), D.inicioMes(fin))}&order=fecha_pedido,id`),
      leerTodo(c, `${G}?select=id,fecha,valor&borrado_en=is.null${enMes("fecha", primero + "-01", fin + "-01")}&order=fecha,id`)
    ]);
    const meses = Array.from({ length: cuantos }, (_, i) => ({ mes: D.sumarMes(primero, i), ventas: 0, gastos: 0 })), por = new Map(meses.map((m) => [m.mes, m]));
    const delMes = [];
    let porVerificar = 0, sinClasificar = 0;
    // «revisar» solo lo trae el Excel: Felipe lo escribió como venta y olvidó el estado. Suma,
    // para que cada mes dé lo mismo que su hoja, y se informa aparte en sin_clasificar_valor.
    for (const f of filas) {
      const m = D.diaCo(f.fecha_pedido).slice(0, 7);
      if (f.estado === "por_verificar") { if (cuenta(m)) porVerificar += f.total; continue; }
      por.get(m).ventas += f.total;
      if (cuenta(m) && f.estado === "revisar") sinClasificar += f.total;
      if (cuenta(m) && (f.total || f.estado !== "revisar")) delMes.push(f);
    }
    for (const g of gastos) por.get(g.fecha.slice(0, 7)).gastos += g.valor;
    const porCanal = {}, porCategoria = {}, items = new Map(delMes.map((f) => [f.id, []]));
    for (const i of await leerItems(c.db, delMes, { fetchFn: c.dbFetch })) items.get(i.pedido_id).push(i);
    for (const f of delMes) {
      porCanal[f.canal] = (porCanal[f.canal] || 0) + f.total;
      // El total (con descuento y envío) se reparte según el peso de cada pieza: las categorías suman lo vendido.
      const suyos = items.get(f.id), base = suyos.reduce((s, i) => s + i.precio_linea, 0);
      let queda = f.total;
      suyos.forEach((i, n) => {
        const v = n === suyos.length - 1 ? queda : Math.round(base ? f.total * i.precio_linea / base : f.total / suyos.length);
        queda -= v;
        const k = D.aItem(i).categoria;
        porCategoria[k] = (porCategoria[k] || 0) + v;
      });
      if (!suyos.length) porCategoria.otros = (porCategoria.otros || 0) + f.total;
    }
    const m = anio ? meses.reduce((s, x) => ({ ventas: s.ventas + x.ventas, gastos: s.gastos + x.gastos }), { ventas: 0, gastos: 0 }) : por.get(mes);
    return { mes, anio: anio || null, ventas: m.ventas, num_pedidos: delMes.length, gastos: m.gastos, queda: m.ventas - m.gastos, por_verificar_valor: porVerificar, sin_clasificar_valor: sinClasificar, por_canal: porCanal, por_categoria: porCategoria, meses };
  },

  async "push-clave"(c) { return { clave: (await clavesVapid(c.pushStore)).publica }; },
  async "push-alta"(c) {
    const r = await altaPush(c.pushStore, c.b.subscription, c.correo);
    if (r !== "ok") throw falla(400, "avisos-" + r, r === "muchos" ? "Ya hay muchos celulares con avisos. Apágalos en uno." : "Este celular no permitió activar los avisos.");
    return {};
  },
  async "push-baja"(c) { await bajaPush(c.pushStore, c.b.endpoint); return {}; }
};

/** «Tu pieza va en camino». Solo llama aquí quien ganó el cambio de estado. */
async function avisarDespacho(c, nueva, conGuia = {}) {
  if (!nueva.cliente_email) return "sin-correo";
  const huella = crypto.createHash("sha256").update([nueva.cliente_email, nueva.transportadora, nueva.guia].join("|")).digest("hex").slice(0, 16);
  if (nueva.aviso_despacho === huella) return "no"; // ya recibió este mismo aviso
  try {
    const f = await filaObligada(c, "id", nueva.id, "*");
    const p = pedidoParaCorreo(f, await leerItems(c.db, [f], { fetchFn: c.dbFetch }));
    if (!p.cart.length) return "fallo";
    const e = await enviarCorreos("despachada", { ...p, transportadora: nueva.transportadora || "", guia: nueva.guia || "", ...conGuia }, { env: c.env, fetchFn: c.fetchFn, clave: `despachada-${nueva.referencia}-${huella}` });
    if (!e.cliente || !e.cliente.ok) return "fallo";
    if (c.alEnviar) c.alEnviar(e);
    await sbFetch(c.db, `${P}?id=eq.${nueva.id}`, { method: "PATCH", prefer: "return=minimal", body: { aviso_despacho: huella }, fetchFn: c.dbFetch });
    return "enviado";
  } catch (e) { console.error("app-ventas: aviso de despacho:", e && e.message); return "fallo"; }
}
