"use strict";
// asistente.js
// Asistente de cada negocio: contesta preguntas y toma reservas a cualquier hora.
//
//   - Cliente: /asistente/:slug (también se abre desde el menú de su mesa).
//   - Dueño: sección "Asistente" del panel. Lo activa, pone horario y preguntas,
//     confirma reservas y ve lo que el asistente no supo contestar.
//
// Las respuestas salen de asistente-motor.js: reglas propias, en este servidor, sin
// proveedores de IA ni costo por consulta. Nace apagado en todos los negocios.
// Los datos de los clientes se borran a los 30 días (Ley 1581).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const motor = require("./asistente-motor");

const DIAS_DATOS = 30; // lo dice la política de privacidad
const MAX_PREGUNTAS = 60, MAX_RESERVAS = 3000, MAX_MENSAJES = 500, MAX_SIN_RESPUESTA = 60;
const DIAS_CLIENTE = 730; // 2 años sin venir: se olvida al cliente (lo dice la política de privacidad)
const MAX_CLIENTES = 20000;
const SIN_VOLVER = 60; // días sin venir para contarlo como "no ha vuelto"
// Autorizaciones OPCIONALES y separadas de la reserva (Ley 1581 de 2012 y Decreto 1377 de 2013):
// nacen sin marcar, dicen para qué son, y se guarda cuándo y qué texto aceptó cada cliente.
const AUTORIZACION = { version: "2026-12", recordar: "Quiero que este negocio me recuerde: guarda mi nombre, mi celular y mis visitas para reconocerme cuando vuelva.", promos: "También me puede escribir con promociones." };
const MAX_POR_CELULAR = 3; // reservas futuras a la vez con el mismo celular
const ORDEN_DIAS = [1, 2, 3, 4, 5, 6, 0];
const texto = (v, max) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");
const id = () => crypto.randomBytes(12).toString("hex");

function almacen(DATA_DIR) {
  const DIR = path.join(DATA_DIR, "asistente");
  fs.mkdirSync(DIR, { recursive: true });
  const archivo = (slug) => path.join(DIR, `${String(slug).toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60)}-${crypto.createHash("sha256").update(String(slug)).digest("hex").slice(0, 8)}.json`);
  const cache = new Map();
  function leer(slug) {
    if (cache.has(slug)) return cache.get(slug);
    let d = {};
    const a = archivo(slug);
    try { if (fs.existsSync(a)) d = JSON.parse(fs.readFileSync(a, "utf8")); } catch (err) {
      console.error(`[ERROR] asistente de ${slug} dañado (${err.message}). Se usa la copia .bak.`);
      d = JSON.parse(fs.readFileSync(a + ".bak", "utf8")); // si tampoco sirve, falla: nunca se borra lo guardado
    }
    d.config = d.config || {};
    for (const k of ["reservas", "mensajes", "sinRespuesta"]) d[k] = Array.isArray(d[k]) ? d[k] : [];
    d.clientes = d.clientes && typeof d.clientes === "object" && !Array.isArray(d.clientes) ? d.clientes : {};
    d.config.preguntas = Array.isArray(d.config.preguntas) ? d.config.preguntas : [];
    // Solo se recuerdan los negocios que usan el asistente (la dirección la escribe cualquiera).
    if (fs.existsSync(a)) cache.set(slug, d);
    return d;
  }
  function guardar(slug, d) {
    limpiar(d);
    const a = archivo(slug), tmp = `${a}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, "w", 0o600);
    try { fs.writeSync(fd, JSON.stringify({ slug, ...d })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (fs.existsSync(a)) { try { fs.copyFileSync(a, a + ".bak"); } catch (_) { /* sigue sin copia */ } }
    fs.renameSync(tmp, a);
    cache.set(slug, d);
  }
  function limpiar(d) {
    const limite = Date.now() - DIAS_DATOS * 864e5, dia = new Date(limite).toISOString().slice(0, 10);
    const cuantos = () => d.reservas.length + d.mensajes.length + d.sinRespuesta.length + Object.keys(d.clientes).length;
    const antes = cuantos(), viejo = Date.now() - DIAS_CLIENTE * 864e5;
    for (const [cel, c] of Object.entries(d.clientes)) if (Date.parse(c.ultima || c.autorizo.cuando) < viejo) delete d.clientes[cel];
    d.reservas = d.reservas.filter((r) => r.fecha >= dia);
    d.mensajes = d.mensajes.filter((m) => Date.parse(m.cuando) > limite);
    d.sinRespuesta = d.sinRespuesta.filter((q) => Date.parse(q.cuando) > limite);
    return antes !== cuantos();
  }
  function limpiarTodos() {
    for (const n of fs.readdirSync(DIR)) {
      if (!n.endsWith(".json")) continue;
      try {
        const { slug } = JSON.parse(fs.readFileSync(path.join(DIR, n), "utf8"));
        if (!slug) continue;
        const d = leer(slug);
        if (limpiar(d)) { guardar(slug, d); fs.copyFileSync(archivo(slug), archivo(slug) + ".bak"); } // que tampoco queden en la copia
      } catch (err) { console.error(`[asistente] no se pudo limpiar ${n}: ${err.message}`); }
    }
  }
  return { leer, guardar, limpiarTodos };
}

function montar(app, d) {
  const { DATA_DIR, obtenerNegocio, zonaDe, leerRestaurante, guardarRestaurante, leerComandas, estadoPrueba, anotar, exigirDueno, rutaPanel, urlPanel, quienPanel,
    pagina, paginaMensaje, escaparHtml: e, jsonScript, pesos, limitarIntentos, logoSvg, MARCA, agotado, pagosDe, puntosActiva, esTienda, enviarEmail } = d;
  const alm = almacen(DATA_DIR);
  setTimeout(alm.limpiarTodos, 45 * 1000).unref();
  setInterval(alm.limpiarTodos, 12 * 3600 * 1000).unref();
  const URL_BASE = (process.env.TAPIN_URL || "https://tapincol.com").replace(/\/+$/, "");
  const rutaDe = (slug) => `/asistente/${encodeURIComponent(slug)}`;
  // En una tienda las reservas arrancan apagadas; en los demás, prendidas.
  const configDe = (slug, rest, negocio, datos) => ({
    ...datos.config, direccion: datos.config.direccion || (negocio && negocio.direccion) || "",
    reservas: { activa: !esTienda(rest), ...(datos.config.reservas || {}) },
  });
  function abrir(slug) { // null si el negocio no existe, no tiene el servicio o no activó el asistente
    const negocio = obtenerNegocio(slug);
    if (!negocio) return null;
    const rest = leerRestaurante(slug);
    if (!rest.habilitado || (estadoPrueba(slug, rest) || {}).vencida) return null;
    const datos = alm.leer(slug);
    return datos.config.activa ? { slug, negocio, rest, datos, ctx: contexto(slug, negocio, rest, datos) } : null;
  }
  const activa = (slug) => !!alm.leer(slug).config.activa;
  function contexto(slug, negocio, rest, datos) {
    return {
      config: configDe(slug, rest, negocio, datos), reservas: datos.reservas, pesos, ahora: motor.ahoraLocal(zonaDe(negocio)), pagos: pagosDe(slug, rest),
      productos: rest.productos.map((p) => ({ id: p.id, nombre: p.nombre, categoria: p.categoria, precio: p.precio, descripcion: p.descripcion || "", disponible: p.disponible !== false && !agotado(slug, p) })),
      enlaceMenu: rest.general === "no" ? "" : `/menu/${encodeURIComponent(slug)}`, enlacePuntos: puntosActiva(rest) ? `/puntos/${encodeURIComponent(slug)}` : "",
      masPedidos() { // de los pedidos reales de los últimos 30 días
        const n = new Map(), desde = Date.now() - 30 * 864e5;
        for (const o of leerComandas(slug).ordenes) if (o.estado !== "cancelado" && Date.parse(o.creadaEl) > desde) for (const i of o.items || []) n.set(i.id, (n.get(i.id) || 0) + i.cantidad);
        return [...n].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
      },
    };
  }
  const plano = (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  };
  // El límite general responde con texto; el chat necesita un mensaje que pueda mostrar.
  const limite = (n, min) => {
    const l = limitarIntentos(n, min);
    return (req, res, next) => {
      const enviar = res.send;
      res.send = function (x) { res.send = enviar; return res.statusCode === 429 && typeof x === "string" ? res.json({ error: "Vas muy rápido. Espera unos minutos e inténtalo de nuevo." }) : res.send(x); };
      l(req, res, () => { res.send = enviar; next(); });
    };
  };
  // Límites altos a propósito: todo un local suele compartir la misma conexión.
  const cerrado = (res) => res.status(404).json({ error: "El asistente de este negocio no está disponible." });

  // ==================== CLIENTE ====================
  app.get("/asistente/:slug", plano, (req, res) => {
    const a = abrir(req.params.slug);
    if (!a) return paginaMensaje(res, 404, "Asistente no disponible", "Este negocio no tiene activo su asistente.");
    const nombre = a.negocio.nombre, dentro = req.query.dentro === "1";
    const conReserva = req.query.reservar === "1" && motor.reglas(a.ctx.config).activa;
    const inicio = { texto: `¡Hola! Soy el asistente de ${nombre}. Respondo solo, a cualquier hora. ¿Qué necesitas?`, opciones: motor.INICIO(a.ctx) };
    // Dentro del menú, el aviso de cookies y el botón de tema ya están en la página de afuera.
    // En la página sola, el aviso va arriba para no tapar donde se escribe.
    const extra = dentro ? "#tapin-cookies,body #tapin-theme-toggle{display:none!important;}" : "#tapin-cookies{top:84px!important;bottom:auto!important;}";
    res.send(pagina(`Asistente de ${nombre}`, ESTILO_CHAT(MARCA) + extra, `
      <div class="as-todo">
        <header class="as-cabeza"${dentro ? ' data-dentro' : ""}>${dentro ? "" : `<div>${logoSvg("#FFFFFF", 24)}</div>`}<h1>${e(nombre)}</h1><p>Asistente automático</p></header>
        <main class="as-chat" id="as-chat" role="log" aria-live="polite" aria-label="Conversación"></main>
        <div id="as-error" class="r-error as-error" role="alert" hidden></div>
        <div class="as-opciones" id="as-opciones"></div>
        <form class="as-escribir" id="as-form" autocomplete="off">
          <input class="r-campo" id="as-texto" maxlength="500" aria-label="Escribe tu mensaje" placeholder="Escribe aquí…" enterkeyhint="send">
          <button type="submit" class="r-btn" id="as-enviar">Enviar</button>
        </form>
        <p class="as-pie">No escribas claves ni datos de tarjetas. <a href="/privacidad#asistente" target="_blank" rel="noopener">Privacidad</a></p>
      </div>
      <script>(${clienteAsistente.toString()})(${jsonScript({ base: rutaDe(a.slug), inicio, conReserva, autorizacion: AUTORIZACION, dias: DIAS_DATOS, dentro, pedir: dentro && req.query.pedir === "1" })});</script>`));
  });

  app.post("/asistente/:slug/mensaje", plano, limite(400, 10), (req, res) => {
    const a = abrir(req.params.slug);
    if (!a) return cerrado(res);
    const b = req.body || {}, original = texto(b.texto, 500);
    a.ctx.pideEnMenu = a.rest.activo && (b.pedir === true || a.rest.general === "pedir");
    const r = motor.responder(a.ctx, original, b.estado);
    if (r.noSupo && original.length > 2) anotarSinRespuesta(a, original);
    res.json({ texto: r.texto, opciones: r.opciones || [], estado: r.estado || {}, confirmar: r.confirmar || "", enlace: r.enlace || null });
  });
  // Sin números largos ni correos: aquí solo interesa la pregunta, no quién la hizo.
  function anotarSinRespuesta(a, original) {
    const limpio = original.replace(/\S+@\S+/g, "…").replace(/\+?\d[\d\s().-]{5,}\d/g, "…").slice(0, 160), k = motor.normalizar(limpio);
    const { sinRespuesta: l } = a.datos, ya = l.find((q) => motor.normalizar(q.texto) === k);
    if (ya) { ya.veces += 1; ya.cuando = new Date().toISOString(); } else l.unshift({ id: id(), texto: limpio, veces: 1, cuando: new Date().toISOString() });
    a.datos.sinRespuesta = l.slice(0, MAX_SIN_RESPUESTA);
    alm.guardar(a.slug, a.datos);
  }

  app.post("/asistente/:slug/enviar", plano, limite(60, 15), (req, res) => {
    const a = abrir(req.params.slug);
    if (!a) return cerrado(res);
    const b = req.body || {}, { datos, ctx, slug, negocio } = a;
    if (b.acepta !== true) return res.status(400).json({ error: "Para enviarlo, acepta que el negocio use tus datos." });
    const intento = typeof b.intento === "string" && /^[a-f0-9]{32}$/.test(b.intento) ? b.intento : null;
    if (!intento) return res.status(400).json({ error: "Recarga la página e inténtalo de nuevo." });
    const estado = motor.limpiarEstado(b.estado); // lo del celular se revisa otra vez, completo
    const ya = [...datos.reservas, ...datos.mensajes].find((x) => x.intento === intento);
    if (ya) return res.json(ya.fecha ? respuestaReserva(a, ya) : { texto: "Tu mensaje ya le llegó al negocio." }); // se fue la señal y lo mandó dos veces
    if (estado.mensaje) {
      const m = estado.mensaje;
      if (!m.texto || !m.nombre || !m.celular) return res.status(400).json({ error: "Faltan datos del mensaje." });
      if (datos.mensajes.length >= MAX_MENSAJES) return res.status(409).json({ error: "El negocio tiene muchos mensajes por leer. Inténtalo más tarde." });
      datos.mensajes.unshift({ id: id(), intento, ...m, cuando: new Date().toISOString() });
      alm.guardar(slug, datos);
      avisar(negocio, slug, `Nuevo mensaje de ${m.nombre}`, `<p><b>${e(m.nombre)}</b> (${e(m.celular)}) te escribió por el asistente:</p><p style="font-size:17px;">“${e(m.texto)}”</p>`);
      return res.status(201).json({ texto: `Listo, ${m.nombre}. Tu mensaje ya le llegó al negocio. Te responden al ${m.celular}.` });
    }
    const r = estado.reserva;
    if (!r || !r.personas || !r.fecha || !r.hora || !r.nombre || !r.celular) return res.status(400).json({ error: "Faltan datos de la reserva." });
    const g = motor.reglas(ctx.config);
    if (!g.activa) return res.status(409).json({ error: "Este negocio ya no recibe reservas por aquí." });
    const mal = motor.problemaReserva(ctx, r); // la hora pudo pasar o llenarse mientras escribía
    if (mal) { const x = motor.responder(ctx, "seguir", { reserva: r, falta: "confirmar" }); return res.status(409).json({ error: mal.texto, estado: x.estado, opciones: x.opciones || [] }); }
    const futuras = datos.reservas.filter((x) => x.celular === r.celular && x.fecha >= ctx.ahora.fecha && ["pendiente", "confirmada"].includes(x.estado));
    if (futuras.length >= MAX_POR_CELULAR) return res.status(409).json({ error: `Ese celular ya tiene ${MAX_POR_CELULAR} reservas. Déjale un mensaje al negocio si necesitas otra.` });
    if (datos.reservas.length >= MAX_RESERVAS) return res.status(409).json({ error: "El negocio no puede recibir más reservas por ahora." });
    const nueva = { id: id(), intento, personas: r.personas, fecha: r.fecha, hora: r.hora, nombre: r.nombre, celular: r.celular, estado: g.auto ? "confirmada" : "pendiente", cuando: new Date().toISOString() };
    if (b.recordar === true) { nueva.recordar = true; recordar(datos, r, b.promos === true); }
    datos.reservas.push(nueva);
    alm.guardar(slug, datos);
    avisar(negocio, slug, `${g.auto ? "Reserva confirmada" : "Reserva por confirmar"}: ${r.nombre}, ${r.personas} ${r.personas === 1 ? "persona" : "personas"}`,
      `<p style="font-size:17px;">${e(motor.resumenReserva(ctx, r))}</p><p>${g.auto ? "Quedó confirmada sola, porque había cupo." : "El cliente está esperando que la confirmes."}</p>`);
    res.status(201).json(respuestaReserva(a, nueva));
  });
  function recordar(datos, r, promos) {
    const ya = Object.prototype.hasOwnProperty.call(datos.clientes, r.celular) ? datos.clientes[r.celular] : null;
    if (!ya && Object.keys(datos.clientes).length >= MAX_CLIENTES) return;
    const cuando = new Date().toISOString();
    datos.clientes[r.celular] = {
      nombre: r.nombre, visitas: ya ? ya.visitas : [], noVino: ya ? ya.noVino : 0, ultima: ya ? ya.ultima : "", desde: ya ? ya.desde : cuando,
      autorizo: { cuando, version: AUTORIZACION.version, texto: AUTORIZACION.recordar, medio: "asistente" },
      promos: promos ? { cuando, version: AUTORIZACION.version, texto: AUTORIZACION.promos } : ya ? ya.promos : null,
    };
  }
  const urlReserva = (slug, r) => `${rutaDe(slug)}/reserva/${r.id}`;
  const respuestaReserva = (a, r) => ({
    texto: (r.estado === "confirmada" ? `¡Reserva confirmada! ` : `¡Listo! El negocio recibió tu solicitud y te confirma al ${r.celular}. Todavía no está confirmada. `) + motor.resumenReserva(a.ctx, r),
    enlace: { texto: "Ver o cancelar mi reserva", url: urlReserva(a.slug, r) },
  });
  function avisar(negocio, slug, asunto, cuerpo) {
    if (!negocio.email) return;
    const enlace = `${URL_BASE}/mi-panel/${encodeURIComponent(slug)}/restaurante#asistente`;
    Promise.resolve(enviarEmail(negocio.email, `${asunto} — ${negocio.nombre}`, `${cuerpo}<p><a href="${e(enlace)}" style="display:inline-block;background:#155C2C;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;">Abrir mi panel</a></p>`))
      .catch((err) => console.error(`[asistente] no salió el correo de ${slug}: ${err.message}`));
  }

  // Página de una reserva. El código del enlace tiene 24 letras al azar: solo la ve quien la hizo.
  const ESTADOS = { pendiente: ["Esperando confirmación", "El negocio todavía no la ha confirmado."], confirmada: ["Reserva confirmada", "Te esperamos."], rechazada: ["No se pudo confirmar", "El negocio no pudo recibirte a esa hora. Puedes pedir otra."], cancelada: ["Reserva cancelada", "Ya le avisamos al negocio."] };
  const buscarReserva = (req) => {
    const negocio = obtenerNegocio(req.params.slug);
    const datos = negocio && alm.leer(req.params.slug);
    const r = datos && datos.reservas.find((x) => x.id === req.params.id);
    return r ? { negocio, datos, r } : null;
  };
  app.get("/asistente/:slug/reserva/:id", plano, limitarIntentos(60, 10), (req, res) => {
    const x = buscarReserva(req);
    if (!x) return paginaMensaje(res, 404, "Reserva no encontrada", "Revisa el enlace. Las reservas se borran 30 días después de su fecha.");
    const { r, negocio } = x, ahora = motor.ahoraLocal(zonaDe(negocio)), viva = ["pendiente", "confirmada"].includes(r.estado) && r.fecha >= ahora.fecha;
    res.setHeader("Referrer-Policy", "no-referrer");
    res.send(pagina(`Tu reserva en ${negocio.nombre}`, ESTILO_CHAT(MARCA), `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <main class="content as-reserva"><h1 class="titulo-pagina">${e(ESTADOS[r.estado][0])}</h1><p>${e(ESTADOS[r.estado][1])}</p>
        <div class="r-caja"><p><b>${e(negocio.nombre)}</b></p><p>${e(motor.decirFecha(r.fecha, ahora.fecha).replace(/^./, (c) => c.toUpperCase()))}, ${e(motor.decirHora(r.hora))}</p><p>${r.personas} ${r.personas === 1 ? "persona" : "personas"}, a nombre de ${e(r.nombre)}</p></div>
        ${viva ? `<form method="POST" action="${e(urlReserva(req.params.slug, r))}/cancelar"><button type="submit" class="r-btn rojo">Cancelar esta reserva</button></form>` : `<a class="r-btn as-link" href="${e(rutaDe(req.params.slug))}">Hacer otra reserva</a>`}
        ${r.recordar && x.datos.clientes[r.celular] ? `<form method="POST" action="${e(urlReserva(req.params.slug, r))}/olvidarme" class="as-olvidar"><p class="r-suave">Aceptaste que este negocio te recuerde. Puedes cambiar de opinión cuando quieras.</p><button type="submit" class="r-btn claro">Borrar mis datos de cliente</button></form>` : ""}
      </main>`));
  });
  app.post("/asistente/:slug/reserva/:id/olvidarme", plano, limitarIntentos(10, 15), (req, res) => {
    const x = buscarReserva(req);
    if (!x) return paginaMensaje(res, 404, "Reserva no encontrada", "Revisa el enlace.");
    delete x.datos.clientes[x.r.celular];
    for (const r of x.datos.reservas) if (r.celular === x.r.celular) delete r.recordar;
    alm.guardar(req.params.slug, x.datos);
    paginaMensaje(res, 200, "Listo, borramos tus datos", "El negocio ya no guarda tu historial de visitas. Si tienes una reserva pendiente, sigue en pie.");
  });
  app.post("/asistente/:slug/reserva/:id/cancelar", plano, limitarIntentos(10, 15), (req, res) => {
    const x = buscarReserva(req);
    if (!x) return paginaMensaje(res, 404, "Reserva no encontrada", "Revisa el enlace.");
    if (["pendiente", "confirmada"].includes(x.r.estado)) {
      x.r.estado = "cancelada";
      alm.guardar(req.params.slug, x.datos);
      avisar(x.negocio, req.params.slug, `Cancelaron una reserva: ${x.r.nombre}`, `<p>${e(x.r.nombre)} canceló su reserva del ${e(x.r.fecha)} a las ${e(motor.decirHora(x.r.hora))}, para ${x.r.personas}.</p>`);
    }
    res.redirect(303, urlReserva(req.params.slug, x.r));
  });

  // ==================== PANEL DEL DUEÑO ====================
  const volver = (req, res) => res.redirect(303, urlPanel(req) + "#asistente");
  function cambiar(req, que, f) {
    const datos = alm.leer(req.params.slug), r = f(datos);
    alm.guardar(req.params.slug, datos);
    if (que) { const rest = leerRestaurante(req.params.slug); anotar(rest, quienPanel(req), que); guardarRestaurante(req.params.slug, rest); }
    return r;
  }
  app.post(`${rutaPanel}/asistente/activa`, exigirDueno, (req, res) => {
    const si = req.body.activa === "si";
    cambiar(req, si ? "Activó el asistente" : "Apagó el asistente", (x) => { x.config.activa = si; });
    volver(req, res);
  });
  app.post(`${rutaPanel}/asistente/ajustes`, exigirDueno, (req, res) => {
    const b = req.body || {}, horario = {};
    for (const dia of ORDEN_DIAS) {
      if (b[`abierto${dia}`] !== "si") { horario[dia] = null; continue; }
      const abre = b[`abre${dia}`], cierra = b[`cierra${dia}`];
      if (!motor.horaValida(abre) || !motor.horaValida(cierra) || abre === cierra) return paginaMensaje(res, 400, "Revisa el horario", `Escribe a qué hora abres y cierras el ${motor.DIAS[dia]}, o desmarca ese día.`);
      horario[dia] = { abre, cierra };
    }
    const entero = (v, min, max) => { const n = Number(String(v == null ? "" : v).trim()); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
    const maxPersonas = entero(b.maxPersonas, 1, 200), diasMax = entero(b.diasMax, 1, 365), horasAntes = entero(b.horasAntes, 0, 72), auto = b.confirmacion === "auto";
    if (!maxPersonas || !diasMax || horasAntes === null) return paginaMensaje(res, 400, "Revisa las reservas", "Escribe números enteros: hasta 200 personas, 365 días y 72 horas de anticipación.");
    const cupo = entero(b.cupo, 1, 2000);
    if (auto && !cupo) return paginaMensaje(res, 400, "Falta el cupo", "Para confirmar solo, el asistente necesita saber cuántas personas puedes atender a la vez.");
    cambiar(req, "Cambió los ajustes del asistente", (x) => {
      Object.assign(x.config, { horario, direccion: texto(b.direccion, 160), reservas: { activa: b.reservas === "si", auto, maxPersonas, diasMax, horasAntes, ...(cupo ? { cupo } : {}) } });
    });
    volver(req, res);
  });
  app.post(`${rutaPanel}/asistente/pregunta`, exigirDueno, (req, res) => {
    const b = req.body || {}, p = texto(b.p, 160), r = texto(b.r, 500);
    if (!p || !r) return paginaMensaje(res, 400, "Falta la pregunta o la respuesta", "Escribe las dos.");
    if (!motor.claves(p).length) return paginaMensaje(res, 400, "Escribe una pregunta más clara", "Incluye la palabra importante, por ejemplo: ¿Tienen parqueadero?");
    const ok = cambiar(req, "", (x) => {
      const l = x.config.preguntas, ya = l.find((q) => q.id === b.id);
      if (ya) Object.assign(ya, { p, r }); else if (l.length >= MAX_PREGUNTAS) return false; else l.push({ id: id(), p, r });
      x.sinRespuesta = x.sinRespuesta.filter((q) => q.id !== b.sinRespuesta);
      return true;
    });
    if (!ok) return paginaMensaje(res, 409, "Ya tienes muchas preguntas", `Puedes tener hasta ${MAX_PREGUNTAS}. Borra una para agregar otra.`);
    volver(req, res);
  });
  // Borrar una pregunta, un mensaje leído o una duda que no interesa.
  app.post(`${rutaPanel}/asistente/quitar`, exigirDueno, (req, res) => {
    const b = req.body || {};
    cambiar(req, "", (x) => {
      if (b.que === "pregunta") x.config.preguntas = x.config.preguntas.filter((q) => q.id !== b.id);
      if (b.que === "mensaje") x.mensajes = x.mensajes.filter((q) => q.id !== b.id);
      if (b.que === "duda") x.sinRespuesta = x.sinRespuesta.filter((q) => q.id !== b.id);
    });
    volver(req, res);
  });
  app.post(`${rutaPanel}/asistente/reserva/:id`, exigirDueno, (req, res) => {
    const estado = { confirmar: "confirmada", rechazar: "rechazada" }[req.body.accion];
    const datos = alm.leer(req.params.slug), r = datos.reservas.find((x) => x.id === req.params.id);
    if (!estado || !r) return paginaMensaje(res, 404, "Reserva no encontrada", "Vuelve al panel y recarga la página.");
    if (r.estado === "cancelada") return paginaMensaje(res, 409, "El cliente ya la canceló", "Vuelve al panel y recarga la página.");
    cambiar(req, `${estado === "confirmada" ? "Confirmó" : "Rechazó"} la reserva de ${r.nombre}`, () => { r.estado = estado; });
    volver(req, res);
  });

  app.post(`${rutaPanel}/asistente/asistio/:id`, exigirDueno, (req, res) => {
    const vino = { si: true, no: false }[req.body.vino], datos = alm.leer(req.params.slug), r = datos.reservas.find((x) => x.id === req.params.id);
    if (vino === undefined || !r || r.estado !== "confirmada") return paginaMensaje(res, 404, "Reserva no encontrada", "Vuelve al panel y recarga la página.");
    if (typeof r.asistio !== "boolean") cambiar(req, "", (x) => {
      r.asistio = vino;
      const c = r.recordar && x.clientes[r.celular]; // sin autorización no queda en el registro
      if (c) { if (vino) { c.visitas = [...c.visitas, r.fecha].slice(-200); c.ultima = new Date(motor.aUtc(r.fecha, r.hora)).toISOString(); } else c.noVino += 1; }
    });
    volver(req, res);
  });
  app.post(`${rutaPanel}/asistente/cliente/borrar`, exigirDueno, (req, res) => {
    cambiar(req, "Borró los datos de un cliente", (x) => { delete x.clientes[String(req.body.celular)]; for (const r of x.reservas) if (r.celular === req.body.celular) delete r.recordar; });
    res.redirect(303, urlPanel(req) + "#clientes");
  });
  // Ley 2300 de 2023: mensajes comerciales solo de lunes a viernes 7 a. m. a 7 p. m. y sábados 8 a. m. a 3 p. m.
  function horaDePromos({ fecha, hora }) {
    const dia = new Date(motor.aUtc(fecha)).getUTCDay();
    return dia >= 1 && dia <= 5 ? hora >= "07:00" && hora < "19:00" : dia === 6 && hora >= "08:00" && hora < "15:00";
  }
  function seccionClientes({ slug, url, tablero, negocio }) {
    const datos = alm.leer(slug), ahora = motor.ahoraLocal(zonaDe(negocio)), hoy = motor.aUtc(ahora.fecha), puede = horaDePromos(ahora);
    const l = Object.entries(datos.clientes).map(([cel, c]) => {
      const n = c.visitas.length, dias = n ? Math.max(0, Math.round((hoy - motor.aUtc(c.visitas[n - 1])) / 864e5)) : null;
      return { cel, ...c, n, dias, tipo: !n ? "nuevo" : dias > SIN_VOLVER ? "perdido" : n > 1 ? "vuelve" : "una" };
    }).sort((a, b) => (b.ultima || b.desde).localeCompare(a.ultima || a.desde));
    const vinieron = l.filter((c) => c.n), volvieron = l.filter((c) => c.n > 1), perdidos = l.filter((c) => c.tipo === "perdido");
    const NOMBRE = { nuevo: "Aún no viene", una: "Vino 1 vez", vuelve: "Vuelve", perdido: "No ha vuelto" };
    const fila = (c) => `<div class="as-fila"><div><b>${e(c.nombre)}</b><span>${e(c.cel)}</span><small>${c.n ? `${c.n} ${c.n === 1 ? "visita" : "visitas"} · la última ${c.dias === 0 ? "hoy" : `hace ${c.dias} ${c.dias === 1 ? "día" : "días"}`}` : "Reservó, todavía no viene"}${c.noVino ? ` · no llegó ${c.noVino} ${c.noVino === 1 ? "vez" : "veces"}` : ""}</small></div>
        <div class="as-acciones"><span class="as-tipo as-${c.tipo}">${NOMBRE[c.tipo]}</span>${c.promos && c.tipo === "perdido" && puede ? `<a class="r-btn claro as-link" href="${e(whatsapp(c.cel, `Hola, ${c.nombre}. Te escribo de ${negocio.nombre}. ¡Hace rato no te vemos y nos gustaría que volvieras! Si no quieres recibir estos mensajes, dímelo y no te escribo más.`))}" target="_blank" rel="noopener">Invitar a volver</a>` : ""}
          <form method="POST" action="${url("/asistente/cliente/borrar")}" data-confirmar="¿Borrar a este cliente y sus visitas? No se puede deshacer."><input type="hidden" name="celular" value="${e(c.cel)}"><button type="submit" class="r-btn claro">Borrar</button></form></div></div>`;
    return `<section class="p-seccion" id="clientes" data-seccion><h2>Clientes que vuelven</h2>
        <p class="r-suave">Quién vuelve y quién no. Aquí solo aparecen los clientes que aceptaron que los recuerdes al reservar.</p>
        ${tablero([[l.length, l.length === 1 ? "cliente" : "clientes"], [vinieron.length ? `${Math.round((volvieron.length / vinieron.length) * 100)}%` : "—", "volvió al menos una vez", volvieron.length ? "t-bien" : ""], [volvieron.length, volvieron.length === 1 ? "vuelve" : "vuelven"], [perdidos.length, `sin venir hace ${SIN_VOLVER} días`, perdidos.length ? "t-aviso" : ""]], "Cifras de clientes")}
        ${l.length ? `<div class="r-caja">${l.slice(0, 200).map(fila).join("")}</div>${l.length > 200 ? `<p class="r-suave">Se muestran los 200 más recientes de ${l.length}.</p>` : ""}` : `<div class="r-caja"><p style="margin:0;">Todavía no hay clientes. Cuando alguien reserve y acepte, lo verás aquí. En <a href="#asistente">Asistente</a> marcas si vino.</p></div>`}
        <details class="r-caja"><summary><b>Lo que debes cumplir</b></summary><ul><li>Usa estos datos solo para reconocer a tus clientes. No los vendas ni los pases a otros.</li><li>Si alguien te pide que lo borres, bórralo aquí.</li><li>Solo puedes invitar a volver a quien aceptó recibir promociones, de lunes a viernes de 7 a. m. a 7 p. m. y sábados de 8 a. m. a 3 p. m. Domingos y festivos no.</li><li>Quien pasa 2 años sin venir se borra solo.</li></ul></details></section>`;
  }
  const resumenClientes = (slug) => { const n = Object.keys(alm.leer(slug).clientes).length; return n ? String(n) : "Quién vuelve"; };

  const pendientes = (slug) => { const x = alm.leer(slug), n = obtenerNegocio(slug); const hoy = motor.ahoraLocal(zonaDe(n)).fecha; return x.reservas.filter((r) => r.estado === "pendiente" && r.fecha >= hoy).length; };
  function resumen(slug) {
    const x = alm.leer(slug);
    if (!x.config.activa) return "Apagado";
    const n = pendientes(slug);
    return n ? `${n} por confirmar` : x.mensajes.length ? `${x.mensajes.length} ${x.mensajes.length === 1 ? "mensaje" : "mensajes"}` : "Activo";
  }
  const whatsapp = (cel, t) => `https://wa.me/${(cel.startsWith("+") ? cel.slice(1) : "57" + cel)}?text=${encodeURIComponent(t)}`;
  function seccion({ slug, rest, url, fecha, tablero, negocio }) {
    const datos = alm.leer(slug), cfg = configDe(slug, rest, negocio, datos), g = motor.reglas(cfg), ahora = motor.ahoraLocal(zonaDe(negocio));
    const abre = `<section class="p-seccion" id="asistente" data-seccion><h2>Asistente</h2>
        <p class="r-suave">Contesta preguntas y toma reservas por ti a cualquier hora. Solo dice lo que está en tu menú y lo que escribas aquí.</p>`;
    const boton = (sub, campos, t, clase = "claro") => `<form method="POST" action="${url(sub)}">${Object.entries(campos).map(([k, v]) => `<input type="hidden" name="${k}" value="${e(v)}">`).join("")}<button type="submit" class="r-btn ${clase}">${t}</button></form>`;
    if (!cfg.activa) return `${abre}
        <div class="r-caja"><p><b>Antes de activarlo:</b> pon tu horario y revisa las reservas aquí abajo. Mientras esté apagado, tus clientes no lo ven.</p>${boton("/asistente/activa", { activa: "si" }, "Activar asistente", "")}</div>
        ${ajustes()}</section>`;
    const hayMas = (n) => (n === 1 ? "persona" : "personas");
    const yaFue = (r) => motor.aUtc(r.fecha, r.hora) <= motor.aUtc(ahora.fecha, ahora.hora);
    const porMarcar = datos.reservas.filter((r) => r.estado === "confirmada" && yaFue(r) && typeof r.asistio !== "boolean").sort((a, b) => (b.fecha + b.hora).localeCompare(a.fecha + a.hora));
    const proximas = datos.reservas.filter((r) => r.fecha >= ahora.fecha && !(r.estado === "confirmada" && yaFue(r)) && ["pendiente", "confirmada"].includes(r.estado)).sort((a, b) => (a.fecha + a.hora).localeCompare(b.fecha + b.hora));
    const pend = proximas.filter((r) => r.estado === "pendiente"), conf = proximas.filter((r) => r.estado === "confirmada");
    const fila = (r) => {
      const cuando = `${motor.decirFecha(r.fecha, ahora.fecha)}, ${motor.decirHora(r.hora)}`, enlace = `${URL_BASE}${urlReserva(slug, r)}`;
      const aviso = r.estado === "confirmada" ? `Hola, ${r.nombre}. Tu reserva en ${negocio.nombre} está confirmada: ${cuando}, para ${r.personas}. Si no puedes venir, cancélala aquí: ${enlace}` : `Hola, ${r.nombre}. Te escribo de ${negocio.nombre} por tu reserva para ${cuando}.`;
      return `<div class="as-fila"><div><b>${e(cuando.replace(/^./, (c) => c.toUpperCase()))}</b><span>${e(r.nombre)} · ${r.personas} ${hayMas(r.personas)} · ${e(r.celular)}</span></div>
          <div class="as-acciones">${r.estado === "pendiente" ? boton(`/asistente/reserva/${r.id}`, { accion: "confirmar" }, "Confirmar", "") : ""}<a class="r-btn claro as-link" href="${e(whatsapp(r.celular, aviso))}" target="_blank" rel="noopener">${r.estado === "confirmada" ? "Avisarle" : "Escribirle"} por WhatsApp</a>${boton(`/asistente/reserva/${r.id}`, { accion: "rechazar" }, r.estado === "pendiente" ? "No puedo" : "Anular", "rojo")}</div></div>`;
    };
    const enlaceChat = `${URL_BASE}${rutaDe(slug)}`;
    return `${abre}
        ${tablero([[pend.length, "por confirmar", pend.length ? "t-aviso" : ""], [conf.length, conf.length === 1 ? "reserva confirmada" : "reservas confirmadas"], [datos.mensajes.length, datos.mensajes.length === 1 ? "mensaje" : "mensajes"], [datos.sinRespuesta.length, "sin respuesta"]], "Cifras del asistente")}
        ${pend.length ? `<h3 class="p-sub">Por confirmar</h3><div class="r-caja">${pend.map(fila).join("")}</div>` : ""}
        ${porMarcar.length ? `<h3 class="p-sub">¿Vinieron?</h3><div class="r-caja">${porMarcar.map((r) => `<div class="as-fila"><div><b>${e(r.nombre)}</b><span>${e(motor.decirFecha(r.fecha, ahora.fecha).replace(/^./, (c) => c.toUpperCase()))}, ${e(motor.decirHora(r.hora))} · ${r.personas} ${hayMas(r.personas)}</span></div>
          <div class="as-acciones">${boton(`/asistente/asistio/${r.id}`, { vino: "si" }, "Sí vino", "")}${boton(`/asistente/asistio/${r.id}`, { vino: "no" }, "No llegó")}</div></div>`).join("")}<p class="r-suave">Así sabes quién vuelve. Lo ves en <a href="#clientes">Clientes</a>.</p></div>` : ""}
        <h3 class="p-sub">Reservas confirmadas</h3>
        <div class="r-caja">${conf.length ? `${conf.map(fila).join("")}<p class="r-suave">Al confirmar no se envía nada solo: toca Avisarle por WhatsApp. El cliente también lo ve en el enlace de su reserva.</p>` : `<p class="r-suave" style="margin:0;">Todavía no hay reservas confirmadas.</p>`}</div>
        ${datos.mensajes.length ? `<h3 class="p-sub">Mensajes</h3><div class="r-caja">${datos.mensajes.map((m) => `<div class="as-fila"><div><b>${e(m.nombre)}</b><span>${e(m.texto)}</span><small>${e(m.celular)} · ${e(fecha(m.cuando))}</small></div>
          <div class="as-acciones"><a class="r-btn claro as-link" href="${e(whatsapp(m.celular, `Hola, ${m.nombre}. Te escribo de ${negocio.nombre} por tu mensaje.`))}" target="_blank" rel="noopener">Responder por WhatsApp</a>${boton("/asistente/quitar", { que: "mensaje", id: m.id }, "Borrar")}</div></div>`).join("")}</div>` : ""}
        ${datos.sinRespuesta.length ? `<h3 class="p-sub">Lo que no supo contestar</h3><div class="r-caja"><p class="r-suave" style="margin-top:0;">Escribe la respuesta y la próxima vez la sabrá.</p>${datos.sinRespuesta.map((q) => `
          <details class="as-duda"><summary>${e(q.texto)}${q.veces > 1 ? ` <small>(${q.veces} veces)</small>` : ""}</summary>
            <form method="POST" action="${url("/asistente/pregunta")}"><input type="hidden" name="sinRespuesta" value="${e(q.id)}"><label>Pregunta<input class="r-campo" name="p" maxlength="160" required value="${e(q.texto)}"></label><label>Respuesta<textarea class="r-campo" name="r" maxlength="500" rows="2" required></textarea></label><button type="submit" class="r-btn">Guardar respuesta</button></form>
            ${boton("/asistente/quitar", { que: "duda", id: q.id }, "No me interesa")}</details>`).join("")}</div>` : ""}
        <h3 class="p-sub">Tus preguntas y respuestas</h3>
        <div class="r-caja">${cfg.preguntas.map((q) => `<details class="as-duda"><summary>${e(q.p)}</summary>
            <form method="POST" action="${url("/asistente/pregunta")}"><input type="hidden" name="id" value="${e(q.id)}"><label>Pregunta<input class="r-campo" name="p" maxlength="160" required value="${e(q.p)}"></label><label>Respuesta<textarea class="r-campo" name="r" maxlength="500" rows="2" required>${e(q.r)}</textarea></label><button type="submit" class="r-btn">Guardar</button></form>
            ${boton("/asistente/quitar", { que: "pregunta", id: q.id }, "Borrar", "rojo")}</details>`).join("")}
          <form method="POST" action="${url("/asistente/pregunta")}"><label>Pregunta<input class="r-campo" name="p" maxlength="160" required placeholder="Ej.: ¿Tienen parqueadero?"></label><label>Respuesta<textarea class="r-campo" name="r" maxlength="500" rows="2" required placeholder="Ej.: Sí, gratis para clientes."></textarea></label><button type="submit" class="r-btn">Agregar</button></form></div>
        ${ajustes()}
        <h3 class="p-sub">Compártelo</h3>
        <div class="r-caja"><p style="margin-top:0;">Tus clientes ya lo ven en tu menú. También puedes poner este enlace en Instagram, Google o WhatsApp:</p>
          <div class="r-fila"><input class="r-campo" readonly value="${e(enlaceChat)}" aria-label="Enlace del asistente"><button type="button" class="r-btn claro" data-copiar="${e(enlaceChat)}">Copiar</button></div>
          <p><a class="r-btn claro as-link" href="${e(rutaDe(slug))}" target="_blank" rel="noopener">Probarlo como cliente</a></p></div>
        ${boton("/asistente/activa", { activa: "no" }, "Apagar asistente")}</section>`;
    function ajustes() {
      const h = cfg.horario || {};
      return `<h3 class="p-sub">Horario, dirección y reservas</h3>
        <form class="r-caja" method="POST" action="${url("/asistente/ajustes")}">
          <fieldset class="as-horario"><legend><b>Horario</b></legend>${ORDEN_DIAS.map((dia) => { const x = h[dia], nombre = motor.DIAS[dia]; return `
            <div><label><input type="checkbox" name="abierto${dia}" value="si"${x || !cfg.horario ? " checked" : ""}> ${nombre[0].toUpperCase()}${nombre.slice(1)}</label>
              <input class="r-campo" type="time" name="abre${dia}" value="${e(x ? x.abre : "11:00")}" aria-label="Abre el ${nombre}"><span>a</span><input class="r-campo" type="time" name="cierra${dia}" value="${e(x ? x.cierra : "21:00")}" aria-label="Cierra el ${nombre}"></div>`; }).join("")}</fieldset>
          <p class="r-suave">Desmarca los días que no abres. Si cierras después de medianoche, pon esa hora: de 6 p. m. a 3 a. m. está bien.</p>
          <label>Dirección<input class="r-campo" name="direccion" maxlength="160" value="${e(cfg.direccion)}" placeholder="Ej.: Calle 5 # 6-10, Chía"></label>
          <label class="as-si"><input type="checkbox" name="reservas" value="si"${g.activa ? " checked" : ""}> <b>Recibir reservas</b></label>
          <label>¿Quién confirma las reservas?<select class="r-campo" name="confirmacion"><option value="manual"${g.auto ? "" : " selected"}>Yo confirmo cada una (recomendado)</option><option value="auto"${g.auto ? " selected" : ""}>Se confirman solas mientras haya cupo</option></select></label>
          <label>Personas que puedes atender a la vez (solo si se confirman solas)<input class="r-campo" name="cupo" type="number" min="1" max="2000" inputmode="numeric" value="${g.cupo || ""}" placeholder="Ej.: 40"></label>
          <p class="r-suave">Cada reserva ocupa su cupo durante 2 horas.</p>
          <div class="as-tres"><label>Máximo de personas por reserva<input class="r-campo" name="maxPersonas" type="number" min="1" max="200" required value="${g.maxPersonas}"></label>
            <label>Días hacia adelante<input class="r-campo" name="diasMax" type="number" min="1" max="365" required value="${g.diasMax}"></label>
            <label>Horas de anticipación<input class="r-campo" name="horasAntes" type="number" min="0" max="72" required value="${g.horasAntes}"></label></div>
          <button type="submit" class="r-btn">Guardar</button></form>`;
    }
  }
  // Lo que necesita la página del negocio (pagina-negocio.js).
  const paraEnlace = (slug) => { const negocio = obtenerNegocio(slug), datos = alm.leer(slug), config = configDe(slug, leerRestaurante(slug), negocio, datos); return { activa: !!config.activa, config, reservas: motor.reglas(config).activa, ahora: motor.ahoraLocal(zonaDe(negocio)) }; };
  return { activa, rutaDe, seccion, resumen, seccionClientes, resumenClientes, paraEnlace, ESTILO: ESTILO_PANEL };
}

const ESTILO_PANEL = `
      .as-fila{display:flex;justify-content:space-between;align-items:center;gap:12px;border-top:1px solid var(--r-borde);padding:12px 0;flex-wrap:wrap;}
      .as-fila:first-child{border-top:0;padding-top:0;}
      .as-fila>div:first-child{display:flex;flex-direction:column;min-width:0;flex:1 1 220px;overflow-wrap:anywhere;}
      .as-fila small,.as-duda small{color:var(--r-suave);}
      .as-acciones{display:flex;gap:8px;flex-wrap:wrap;}
      .as-acciones form{margin:0;}
      .as-link{display:inline-flex;align-items:center;justify-content:center;text-decoration:none;}
      .as-tipo{align-self:center;font-size:.8rem;font-weight:700;padding:5px 11px;border-radius:99px;background:var(--r-tenue);white-space:nowrap;}
      .as-vuelve{background:#155C2C;color:#fff;} .as-perdido{background:#fff3cd;color:#5c4400;}
      .as-duda{border-top:1px solid var(--r-borde);padding:10px 0;}
      .as-duda summary{font-weight:700;}
      .as-duda form{margin:10px 0 0;}
      .as-horario{border:0;padding:0;margin:0 0 6px;min-width:0;}
      .as-horario>div{display:grid;grid-template-columns:minmax(104px,1.2fr) minmax(0,1fr) auto minmax(0,1fr);gap:8px;align-items:center;padding:3px 0;}
      .as-horario label,.as-si{display:flex;align-items:center;gap:8px;min-height:44px;}
      .as-horario .r-campo{margin:0;min-width:0;padding:9px 8px;}
      .as-horario input[type=checkbox],.as-si input{width:20px;height:20px;margin:0;flex:none;accent-color:#155C2C;}
      @media(max-width:560px){.as-horario>div{grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);border-top:1px solid var(--r-borde);padding:4px 0 10px;}.as-horario>div>label{grid-column:1/-1;}}
      .as-tres{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;align-items:end;}`;
const ESTILO_CHAT = (M) => `
      html,body{height:100%;}
      .as-todo{display:flex;flex-direction:column;height:100dvh;max-width:640px;margin:0 auto;}
      .as-cabeza{background:${M.verdeOscuro};color:#fff;padding:14px 64px 14px 16px;}
      .as-cabeza h1{font-size:1.15rem;margin:2px 0 0;color:#fff;overflow-wrap:anywhere;}
      .as-cabeza p{margin:0;font-size:.82rem;color:#dcebe1;}
      .as-chat{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px;}
      .as-m{max-width:85%;padding:11px 14px;border-radius:16px;white-space:pre-line;overflow-wrap:anywhere;line-height:1.45;background:var(--r-caja);border:1px solid var(--r-borde);align-self:flex-start;border-bottom-left-radius:4px;}
      .as-m.yo{align-self:flex-end;background:${M.verdeOscuro};border-color:${M.verdeOscuro};color:#fff;border-radius:16px;border-bottom-right-radius:4px;}
      .as-m a{display:block;margin-top:8px;font-weight:700;color:inherit;}
      .as-m.espera{color:var(--r-suave);}
      .as-opciones{display:flex;gap:8px;flex-wrap:wrap;padding:4px 16px 8px;}
      .as-opciones button{font:inherit;font-weight:700;font-size:.92rem;min-height:44px;padding:8px 16px;border-radius:99px;border:1px solid ${M.verdeOscuro};background:var(--r-caja);color:var(--r-texto);cursor:pointer;}
      .as-opciones .as-principal{background:${M.verdeOscuro};color:#fff;flex:1 1 100%;}
      html.tapin-dark .as-opciones button{border-color:#ffdc7a;} html.tapin-dark .as-opciones .as-principal,html.tapin-dark .as-m.yo{background:#ffdc7a;border-color:#ffdc7a;color:#062e1e;}
      .as-acepta{flex:1 1 100%;margin:0;font-size:.82rem;color:var(--r-suave);}
      .as-casilla{flex:1 1 100%;display:flex;gap:10px;align-items:flex-start;font-size:.88rem;line-height:1.35;} .as-casilla input{width:22px;height:22px;flex:none;margin:0;accent-color:${M.verdeOscuro};}
      .as-olvidar{margin-top:26px;border-top:1px solid var(--r-borde);padding-top:12px;}
      .as-error{margin:0 16px 8px;}
      .as-escribir{display:flex;gap:8px;padding:8px 16px;border-top:1px solid var(--r-borde);}
      .as-escribir .r-campo{margin:0;min-width:0;}
      .as-pie{margin:0;padding:0 16px calc(10px + env(safe-area-inset-bottom));font-size:.78rem;color:var(--r-suave);}
      .as-reserva{max-width:460px;} .as-reserva .r-caja p{margin:0 0 6px;} .as-link{display:inline-flex;align-items:center;text-decoration:none;}`;

// ==================== CÓDIGO DEL NAVEGADOR ====================
// Todo se escribe con textContent: nada de lo que llegue se interpreta como HTML.
function clienteAsistente(D) {
  const $ = (x) => document.getElementById(x);
  const chat = $("as-chat"), opciones = $("as-opciones"), campo = $("as-texto");
  let estado = {}, ocupado = false, intento = "";
  let casillas = { recordar: false, promos: false };
  const CLAVE = "tapin-reserva:" + D.base;
  const nuevoIntento = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  const abajo = () => { chat.scrollTop = chat.scrollHeight; };
  function burbuja(texto, clase, enlace) {
    const m = document.createElement("div");
    m.className = "as-m" + (clase ? " " + clase : "");
    m.textContent = texto;
    if (enlace && /^\/(?!\/)/.test(enlace.url)) {
      const a = document.createElement("a");
      a.href = enlace.url; a.target = "_blank";
      // Abierto desde el menú: volver es cerrar el chat, sin perder el pedido.
      if (enlace.menu && D.dentro && parent !== window) a.onclick = (ev) => { ev.preventDefault(); parent.document.getElementById("caja-asistente").close(); }; a.rel = "noopener"; a.textContent = enlace.texto;
      m.append(a);
    }
    chat.append(m); abajo();
    return m;
  }
  const error = (t) => { $("as-error").textContent = t || ""; $("as-error").hidden = !t; };
  function boton(t, hacer, clase) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = t; if (clase) b.className = clase;
    b.onclick = hacer;
    return b;
  }
  function pintarOpciones(lista, confirmar) {
    opciones.replaceChildren();
    if (confirmar) {
      const p = document.createElement("p");
      p.className = "as-acepta";
      p.textContent = "Al enviar, aceptas que este negocio use tu nombre y tu celular para " + (confirmar === "reserva" ? "tu reserva" : "responderte") + ". Se borran a los " + D.dias + " días.";
      opciones.append(p);
      if (confirmar === "reserva") { // opcionales: nacen sin marcar y la reserva funciona igual sin ellas
        for (const k of ["recordar", "promos"]) {
          const l = document.createElement("label"), c = document.createElement("input"), s = document.createElement("span");
          l.className = "as-casilla"; c.type = "checkbox"; c.checked = casillas[k];
          s.textContent = "(Opcional) " + D.autorizacion[k];
          c.onchange = () => { casillas[k] = c.checked; if (k === "recordar") { const o = $("as-promos"); o.hidden = !c.checked; if (!c.checked) { casillas.promos = false; o.querySelector("input").checked = false; } abajo(); } };
          l.append(c, s); if (k === "promos") { l.id = "as-promos"; l.hidden = !casillas.recordar; }
          opciones.append(l);
        }
      }
      opciones.append(boton(confirmar === "reserva" ? "Acepto y pedir la reserva" : "Acepto y enviar mensaje", enviarFinal, "as-principal"));
    }
    for (const o of lista || []) opciones.append(boton(o, () => decir(o)));
    abajo();
  }
  async function pedir(sub, cuerpo) {
    const r = await fetch(D.base + sub, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(cuerpo) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || "No se pudo. Inténtalo de nuevo."), { datos: j });
    return j;
  }
  const sinRed = (err) => (err instanceof TypeError ? "Sin conexión. Revisa tu internet e inténtalo de nuevo." : err.message);
  async function decir(t) {
    t = String(t).trim();
    if (!t || ocupado) return;
    ocupado = true; error("");
    const mio = burbuja(t, "yo"), espera = burbuja("Escribiendo…", "espera");
    campo.value = "";
    try {
      const j = await pedir("/mensaje", { texto: t, estado, pedir: D.pedir });
      estado = j.estado || {};
      if (j.confirmar) intento = intento || nuevoIntento();
      espera.remove();
      burbuja(j.texto, "", j.enlace);
      pintarOpciones(j.opciones, j.confirmar);
    } catch (err) { espera.remove(); mio.remove(); campo.value = t; error(sinRed(err)); }
    ocupado = false;
  }
  async function enviarFinal() {
    if (ocupado) return;
    ocupado = true; error("");
    for (const b of opciones.querySelectorAll("button")) b.disabled = true;
    try {
      const j = await pedir("/enviar", { estado, acepta: true, intento, recordar: casillas.recordar, promos: casillas.recordar && casillas.promos });
      if (j.enlace) { try { localStorage.setItem(CLAVE, j.enlace.url); } catch (_) { /* sin guardar */ } }
      burbuja(j.texto, "", j.enlace);
      estado = {}; intento = ""; casillas = { recordar: false, promos: false };
      pintarOpciones(D.inicio.opciones);
    } catch (err) {
      for (const b of opciones.querySelectorAll("button")) b.disabled = false;
      if (err.datos && err.datos.estado) { estado = err.datos.estado; intento = ""; burbuja(err.message); pintarOpciones(err.datos.opciones); }
      else error(sinRed(err));
    }
    ocupado = false;
  }
  $("as-form").onsubmit = (ev) => { ev.preventDefault(); decir(campo.value); };
  let previa = null;
  try { previa = localStorage.getItem(CLAVE); } catch (_) { /* sin guardar */ }
  burbuja(D.inicio.texto, "", previa && previa.startsWith(D.base + "/reserva/") ? { texto: "Ver mi última reserva", url: previa } : null);
  pintarOpciones(D.inicio.opciones);
  if (D.conReserva) decir("Hacer una reserva");
}

// Botón del menú: abre el chat encima, sin perder el pedido que se está armando.
const MENU = {
  estilo: `
      .m-asistente{display:flex;width:100%;align-items:center;justify-content:center;gap:8px;margin-top:10px;}
      .m-as-caja{width:min(100vw,480px);max-width:none;height:min(100dvh,760px);max-height:none;padding:0;border:0;border-radius:18px;overflow:hidden;background:var(--r-fondo);}
      .m-as-caja::backdrop{background:rgba(6,30,20,.6);}
      .m-as-caja iframe{display:block;width:100%;height:100%;border:0;}
      .m-as-cerrar{position:absolute;top:10px;right:10px;width:44px;height:44px;border-radius:50%;border:1px solid rgba(255,255,255,.4);background:rgba(0,0,0,.25);color:#fff;font-size:1.3rem;line-height:1;cursor:pointer;}
      @media(max-width:520px){.m-as-caja{width:100vw;height:100dvh;border-radius:0;margin:0;}}`,
  boton: `<button type="button" class="m-ayuda m-asistente" id="abrir-asistente"><span aria-hidden="true">💬</span> Preguntar o reservar</button>`,
  caja: `<dialog class="m-as-caja" id="caja-asistente" aria-label="Asistente"><button type="button" class="m-as-cerrar" aria-label="Cerrar asistente">×</button></dialog>`,
  codigo: `(function(u,p){var d=document.getElementById("caja-asistente"),b=document.getElementById("abrir-asistente");if(!d||!b)return;b.onclick=function(){if(!d.showModal){location.href=u;return;}if(!d.querySelector("iframe")){var f=document.createElement("iframe");f.title="Asistente";f.src=u+"?dentro=1"+(p?"&pedir=1":"");d.append(f);}d.showModal();};d.querySelector(".m-as-cerrar").onclick=function(){d.close();};})`,
};

module.exports = { montar, almacen, MENU };
