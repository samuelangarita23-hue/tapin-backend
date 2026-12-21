"use strict";
// puntos.js
// Puntos de fidelización, para cualquier negocio (restaurante, bar, peluquería, tienda…).
//
//   - El dueño decide: "por cada $X de compra, 1 punto" y sus premios ("100 puntos: un café").
//   - El cliente suma con su número de celular, al pedir desde la mesa o en el local.
//   - Los puntos de un pedido se suman cuando queda pagado, y se devuelven si se cancela
//     (conciliar() se llama en cada guardado de pedidos: nunca suma dos veces).
//   - El dueño canjea premios y suma puntos de ventas hechas por fuera de Tapin.
//
// El celular solo se guarda si el cliente acepta (Ley 1581). Cada negocio tiene su archivo.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const OLVIDAR_DIAS = 730; // 2 años sin movimiento: se borra el cliente (lo dice la política de privacidad)
const MAX_FALLOS_CODIGO = 5; // códigos equivocados seguidos antes de bloquear el canje una hora
const MAX_PREMIOS = 8;
const MAX_MOVIMIENTOS = 300;
const MAX_CLIENTES = 20000;
const POR_CADA_INICIAL = 1000;
const tiene = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const texto = (v, max) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");

// Celular de Colombia: 10 dígitos que empiezan por 3. Acepta espacios, guiones y +57.
function celularValido(v) {
  let d = String(v == null ? "" : v).replace(/[\s().-]/g, "");
  if (d.startsWith("+57")) d = d.slice(3);
  else if (d.length === 12 && d.startsWith("57")) d = d.slice(2);
  return /^3\d{9}$/.test(d) ? d : null;
}
const oculto = (cel) => "•••• " + cel.slice(-4);

// Dos maneras de ganar puntos:
//   "compra": cada compra da N puntos (como una tarjeta de sellos). Es la que se activa primero.
//   "pesos":  1 punto por cada $X de compra.
// Sin "modo" guardado (negocios que ya tenían puntos) se sigue usando "pesos".
const config = (rest) => {
  const p = (rest && rest.puntos) || {};
  return {
    activa: !!p.activa,
    modo: p.modo === "compra" ? "compra" : "pesos",
    porCompra: Number.isInteger(p.porCompra) && p.porCompra >= 1 && p.porCompra <= 1000 ? p.porCompra : 1,
    minimo: Number.isInteger(p.minimo) && p.minimo > 0 ? p.minimo : 0,
    porCada: Number.isInteger(p.porCada) && p.porCada >= 100 ? p.porCada : POR_CADA_INICIAL,
    premios: Array.isArray(p.premios) ? p.premios : [],
  };
};
const activa = (rest) => config(rest).activa;
// Lo que cuenta para puntos: los productos, sin la propina.
const baseDe = (o) => Math.max(0, (o.total || 0) - (o.propina || 0));
function puntosPor(rest, monto) {
  const c = config(rest);
  if (c.modo === "compra") return monto > 0 && monto >= c.minimo ? c.porCompra : 0;
  return Math.floor(Math.max(0, monto) / c.porCada);
}
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
// La regla en palabras, igual en todas partes: "1 punto por cada compra de $10.000 o más".
function regla(rest, pesos) {
  const c = config(rest);
  if (c.modo === "compra") return `${plural(c.porCompra, "punto", "puntos")} por cada compra${c.minimo ? ` de ${pesos(c.minimo)} o más` : ""}`;
  return `1 punto por cada ${pesos(c.porCada)} de compra`;
}
// Correo opcional del cliente, para avisarle sus puntos.
function correoValido(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  return s.length <= 120 && /^[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}$/.test(s) ? s : null;
}
const correoOculto = (c) => { const [u, dom] = c.split("@"); return `${u.slice(0, 2)}•••@${dom}`; };

function almacen(DATA_DIR) {
  const DIR = path.join(DATA_DIR, "puntos");
  fs.mkdirSync(DIR, { recursive: true });
  const archivo = (slug) => path.join(DIR, `${String(slug).toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60)}.json`);
  const cache = new Map();
  function leer(slug) {
    if (!cache.has(slug)) {
      let d = { clientes: {}, movimientos: [] };
      try { if (fs.existsSync(archivo(slug))) d = JSON.parse(fs.readFileSync(archivo(slug), "utf8")); } catch (err) {
        console.error(`[ERROR] puntos de ${slug} dañados (${err.message}). Se usa la copia .bak.`);
        try { d = JSON.parse(fs.readFileSync(archivo(slug) + ".bak", "utf8")); } catch (_) { throw err; }
      }
      d.clientes = d.clientes || {};
      d.movimientos = d.movimientos || [];
      cache.set(slug, d);
      if (olvidarViejos(d)) guardar(slug);
    }
    return cache.get(slug);
  }
  // Política de privacidad: quien pasa 2 años sin ganar ni cambiar puntos se borra.
  function olvidarViejos(d) {
    const limite = Date.now() - OLVIDAR_DIAS * 864e5;
    let n = 0;
    for (const [cel, c] of Object.entries(d.clientes)) if (Date.parse(c.ultima || c.desde) < limite) { delete d.clientes[cel]; n++; }
    return n;
  }
  const nuevoCodigo = () => String(crypto.randomInt(0, 10000)).padStart(4, "0");
  function guardar(slug) {
    const d = leer(slug);
    d.movimientos = d.movimientos.slice(0, MAX_MOVIMIENTOS);
    const a = archivo(slug), tmp = `${a}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d));
    if (fs.existsSync(a)) { try { fs.copyFileSync(a, a + ".bak"); } catch (_) { /* sigue sin copia */ } }
    fs.renameSync(tmp, a);
  }
  // Mueve puntos de un cliente. delta puede ser negativo (canje o pedido cancelado).
  function mover(slug, cel, delta, motivo, quien, nombre) {
    const d = leer(slug);
    if (!tiene(d.clientes, cel)) {
      if (delta <= 0) return null;
      if (Object.keys(d.clientes).length >= MAX_CLIENTES) return null;
      d.clientes[cel] = { nombre: "", puntos: 0, ganados: 0, canjeados: 0, desde: new Date().toISOString(), codigo: nuevoCodigo() };
    }
    const c = d.clientes[cel];
    if (nombre && !c.nombre) c.nombre = texto(nombre, 40);
    c.puntos = Math.max(0, c.puntos + delta);
    if (delta > 0 && !/^Canje/.test(motivo)) c.ganados += delta;
    c.ultima = new Date().toISOString();
    d.movimientos.unshift({ cuando: c.ultima, cel: oculto(cel), delta, motivo: texto(motivo, 80), quien: quien || "" });
    return c;
  }
  const cliente = (slug, cel) => { const d = leer(slug); return tiene(d.clientes, cel) ? d.clientes[cel] : null; };
  function cambiarCodigo(slug, cel) {
    const c = cliente(slug, cel);
    if (!c) return null;
    c.codigo = nuevoCodigo();
    return c.codigo;
  }
  function borrar(slug, cel) {
    const d = leer(slug);
    if (!tiene(d.clientes, cel)) return false;
    delete d.clientes[cel];
    d.movimientos = d.movimientos.filter((m) => m.cel !== oculto(cel) || !m.cel);
    return true;
  }
  return { leer, guardar, mover, cliente, cambiarCodigo, borrar, olvidarTodos: () => { for (const [slug, d] of cache) if (olvidarViejos(d)) guardar(slug); } };
}

function montar(app, d) {
  const { DATA_DIR, leerRestaurante, guardarRestaurante, anotar, exigirDueno, rutaPanel, urlPanel, quienPanel, paginaMensaje, pagina,
    escaparHtml: e, pesos, limitarIntentos, nombreDe, logoSvg } = d;
  const alm = almacen(DATA_DIR);
  const regla2 = (rest) => regla(rest, pesos);

  // Llamada en cada guardado de pedidos: suma lo pagado, devuelve lo cancelado. Una sola vez.
  function conciliar(slug, ordenes) {
    let rest = null, cambio = false;
    const avisos = [];
    for (const o of ordenes || []) {
      if (!o.puntosCel && !o.puntosDados) continue;
      const vale = o.pagado && o.estado !== "cancelado";
      if (vale && !o.puntosDados && o.puntosCel && Date.now() - Date.parse(o.creadaEl) < 2 * 864e5) {
        rest = rest || leerRestaurante(slug);
        if (!activa(rest)) continue;
        const n = puntosPor(rest, baseDe(o));
        o.puntosDados = n || 0.0001; // marca de "ya se revisó", aunque no alcance para 1 punto
        if (n) {
          const yaEstaba = !!alm.cliente(slug, o.puntosCel);
          const c = alm.mover(slug, o.puntosCel, n, `${o.venta ? "Compra" : "Pedido"} #${o.numero}`, "", o.nombre);
          if (!yaEstaba) o.puntosAbrio = true; // este pedido abrió sus puntos: aquí se le muestra su código
          // El correo solo se guarda si el cliente no tenía uno: nadie cambia el correo de otro escribiendo su celular.
          if (c && o.puntosCorreo && !c.correo) c.correo = o.puntosCorreo;
          if (c) avisos.push({ c, n, conCodigo: !yaEstaba });
        }
        cambio = true;
      } else if (!vale && o.puntosDados) {
        const n = Math.floor(o.puntosDados);
        if (n && o.puntosCel) alm.mover(slug, o.puntosCel, -n, `Pedido #${o.numero} cancelado`, "");
        delete o.puntosDados;
        cambio = true;
      }
    }
    if (cambio) alm.guardar(slug);
    for (const a of avisos) avisarPuntos(slug, rest, a.c, a.n, a.conCodigo);
  }

  // Correo al cliente cada vez que gana puntos. El código va solo la primera vez
  // (o cuando el dueño le da uno nuevo), porque ese correo es de quien abrió los puntos.
  const URL_BASE = (process.env.TAPIN_URL || "https://tapincol.com").replace(/\/+$/, "");
  function avisarPuntos(slug, rest, c, n, conCodigo, asunto) {
    if (!c || !c.correo || typeof d.enviarEmail !== "function") return;
    rest = rest || leerRestaurante(slug);
    const cfg = config(rest), negocio = nombreDe(slug) || "el negocio";
    const proximo = cfg.premios.find((p) => p.puntos > c.puntos);
    const ya = cfg.premios.filter((p) => p.puntos <= c.puntos);
    const boton = `<p><a href="${e(URL_BASE + "/puntos/" + encodeURIComponent(slug))}" style="display:inline-block;background:#155C2C;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;">Ver mis puntos y premios</a></p>`;
    Promise.resolve(d.enviarEmail(c.correo, asunto || `Ganaste ${plural(n, "punto", "puntos")} en ${negocio}`, `
      <p>Hola${c.nombre ? `, ${e(c.nombre)}` : ""}.</p>
      ${n ? `<p>Ganaste <b>${plural(n, "punto", "puntos")}</b> con tu compra en <b>${e(negocio)}</b>.</p>` : ""}
      <p style="font-size:20px;">Ahora tienes <b>${plural(c.puntos, "punto", "puntos")}</b>.</p>
      ${ya.length ? `<p>¡Ya puedes cambiarlos por: ${ya.map((p) => e(p.premio)).join(", ")}!</p>` : proximo ? `<p>Te ${proximo.puntos - c.puntos === 1 ? "falta 1 punto" : `faltan ${proximo.puntos - c.puntos} puntos`} para: ${e(proximo.premio)}.</p>` : ""}
      ${conCodigo && c.codigo ? `<p>Tu código de puntos es <b style="font-size:20px;letter-spacing:2px;">${e(c.codigo)}</b>. Guárdalo: lo dices en la caja, con tu celular, para cambiar un premio.</p>` : `<p>Para cambiar un premio, di en la caja tu celular y tu código de puntos.</p>`}
      ${boton}
      <p style="color:#666;font-size:13px;">Ganas ${e(regla(rest, pesos))}. Recibes este correo porque aceptaste sumar puntos en ${e(negocio)}. Si ya no quieres puntos, pídele al negocio que borre tus datos.</p>`)).catch(() => {});
  }

  // Para la tarjeta del pedido del cliente.
  function dePedido(slug, rest, o) {
    if (!o.puntosCel) return null;
    const c = alm.cliente(slug, o.puntosCel);
    const n = o.puntosDados ? Math.floor(o.puntosDados) : puntosPor(rest, baseDe(o));
    // El código solo se muestra si este pedido fue el que abrió sus puntos:
    // así nadie ve el código de otro escribiendo un celular ajeno.
    return { n, dados: !!o.puntosDados, total: c ? c.puntos : 0, codigo: o.puntosAbrio && c && c.codigo ? c.codigo : "" };
  }
  // Lo que el cliente ve en el menú.
  function paraCliente(rest) {
    const c = config(rest);
    if (!c.activa) return null;
    return { regla: regla2(rest), porCada: c.porCada, premios: c.premios.map((p) => ({ puntos: p.puntos, premio: p.premio })) };
  }

  // ---------- Página pública: "Mis puntos" ----------
  app.get("/puntos/:slug", (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    if (!rest || !activa(rest)) return paginaMensaje(res, 404, "Puntos no disponibles", "Este negocio no tiene puntos activos.");
    res.setHeader("Cache-Control", "no-store");
    res.send(paginaPuntos(req.params.slug, rest, null, ""));
  });
  app.post("/puntos/:slug", limitarIntentos(20, 10), (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    if (!rest || !activa(rest)) return paginaMensaje(res, 404, "Puntos no disponibles", "Este negocio no tiene puntos activos.");
    res.setHeader("Cache-Control", "no-store");
    const cel = celularValido(req.body && req.body.celular);
    if (!cel) return res.status(400).send(paginaPuntos(req.params.slug, rest, null, "Escribe tu celular de 10 dígitos, por ejemplo 300 123 4567."));
    res.send(paginaPuntos(req.params.slug, rest, { cel, c: alm.cliente(req.params.slug, cel) }, ""));
  });
  function listaPremios(cfg, tengo) {
    if (!cfg.premios.length) return `<p class="r-suave">El negocio todavía no ha puesto premios.</p>`;
    return `<ul class="pt-premios">${cfg.premios.map((p) => {
      const falta = tengo == null ? null : p.puntos - tengo;
      return `<li><span><b>${e(p.premio)}</b><small>${p.puntos} puntos</small></span>${falta == null ? "" : falta <= 0 ? `<em class="si">¡Ya lo puedes pedir!</em>` : `<em>Te faltan ${falta}</em>`}</li>`;
    }).join("")}</ul>`;
  }
  function paginaPuntos(slug, rest, resultado, error) {
    const cfg = config(rest), negocio = nombreDe(slug) || "este negocio";
    return pagina(`Mis puntos — ${negocio}`, ESTILO_PUBLICO, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <main class="content">
        <h1 class="titulo-pagina">Mis puntos en ${e(negocio)}</h1>
        <p>Ganas <b>${e(regla2(rest))}</b>. Cámbialos por estos premios:</p>
        ${resultado ? `<div class="r-caja pt-saldo"><span>Tienes</span><b>${resultado.c ? resultado.c.puntos : 0}</b><span>puntos</span></div>
          ${resultado.c ? "" : `<p class="r-suave">Todavía no tienes puntos con el celular ${e(oculto(resultado.cel))}. Al pagar tu próxima compra, da tu celular y empiezas a sumar.</p>`}` : ""}
        <div class="r-caja">${listaPremios(cfg, resultado ? (resultado.c ? resultado.c.puntos : 0) : null)}</div>
        ${resultado ? `<p class="r-suave">Para cambiar un premio, dile al negocio tu celular y tu <b>código de puntos</b> (4 números). Te llegó en el correo de tus primeros puntos y lo ves en la página de tu pedido. Si lo perdiste, el negocio te da uno nuevo.</p>` : ""}
        <details class="r-caja"><summary><b>Reglas de los puntos</b></summary><ul>
          <li>Ganas ${e(regla2(rest))}. La propina no cuenta.</li><li>Si dejaste tu correo, te llega un aviso cada vez que ganas puntos.</li><li>Los puntos se suman cuando la compra queda pagada. Si se cancela, se descuentan.</li>
          <li>El premio lo entrega ${e(negocio)}. Los premios pueden cambiar.</li><li>Tus puntos no vencen mientras compres o canjees al menos una vez cada 2 años.</li>
          <li>Puedes pedir que borren tu celular y tus puntos cuando quieras. <a href="/privacidad#puntos">Privacidad</a></li></ul></details>
        <form class="r-caja" method="POST" action="/puntos/${encodeURIComponent(slug)}">
          <label><b>${resultado ? "Consultar otro celular" : "¿Cuántos puntos tengo?"}</b><input class="r-campo" name="celular" inputmode="tel" autocomplete="tel" maxlength="16" placeholder="Tu celular, ej.: 300 123 4567" required></label>
          ${error ? `<div class="r-error" role="alert">${e(error)}</div>` : ""}
          <button type="submit" class="r-btn">Ver mis puntos</button>
        </form>
      </main>`);
  }

  // ==================== PANEL DEL DUEÑO ====================
  const volver = (req, res) => res.redirect(303, urlPanel(req) + "#puntos");
  app.post(`${rutaPanel}/puntos/activa`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const si = req.body.activa === "si";
    const c = config(rest);
    // La primera vez: 1 punto por compra y un premio a los 10 puntos (como una tarjeta de sellos).
    const primera = !rest.puntos;
    rest.puntos = { ...(rest.puntos || {}), activa: si, porCada: c.porCada, ...(primera ? { modo: "compra", porCompra: 1 } : {}),
      premios: c.premios.length || !si ? c.premios : [{ id: "p1", puntos: primera || c.modo === "compra" ? 10 : 100, premio: "Un producto de hasta $10.000 gratis" }] };
    anotar(rest, quienPanel(req), si ? "Activó los puntos" : "Apagó los puntos");
    guardarRestaurante(req.params.slug, rest);
    volver(req, res);
  });
  app.post(`${rutaPanel}/puntos/reglas`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const b = req.body || {};
    const cfgAntes = config(rest);
    const modo = b.modo === "compra" ? "compra" : b.modo === "pesos" || b.porCada ? "pesos" : cfgAntes.modo;
    const numero = (v) => Number(String(v == null ? "" : v).replace(/[.$\s]/g, ""));
    let porCada = cfgAntes.porCada, porCompra = cfgAntes.porCompra, minimo = cfgAntes.minimo;
    if (modo === "pesos") {
      porCada = numero(b.porCada);
      if (!Number.isInteger(porCada) || porCada < 100 || porCada > 10000000) return paginaMensaje(res, 400, "Revisa cuánto vale un punto", "Escribe cuántos pesos de compra dan 1 punto. Por ejemplo 1000.");
    } else {
      porCompra = numero(b.porCompra || 1);
      if (!Number.isInteger(porCompra) || porCompra < 1 || porCompra > 1000) return paginaMensaje(res, 400, "Revisa los puntos por compra", "Escribe cuántos puntos da cada compra: un número entero, por ejemplo 1.");
      minimo = String(b.minimo == null ? "" : b.minimo).trim() === "" ? 0 : numero(b.minimo);
      if (!Number.isInteger(minimo) || minimo < 0 || minimo > 100000000) return paginaMensaje(res, 400, "Revisa la compra mínima", "Escribe el valor en pesos, por ejemplo 10000, o déjalo vacío.");
    }
    const premios = [];
    for (let i = 0; i < MAX_PREMIOS; i++) {
      const premio = texto(b[`premio${i}`], 80), pts = String(b[`puntos${i}`] || "").trim();
      if (!premio && !pts) continue;
      const n = Number(pts);
      if (!premio || !Number.isInteger(n) || n < 1 || n > 1000000) return paginaMensaje(res, 400, "Revisa los premios", "Cada premio necesita un nombre y los puntos que cuesta (un número entero).");
      premios.push({ id: "p" + (i + 1), puntos: n, premio });
    }
    premios.sort((a, c) => a.puntos - c.puntos);
    rest.puntos = { ...(rest.puntos || {}), modo, porCada, porCompra, minimo, premios };
    anotar(rest, quienPanel(req), "Cambió las reglas de los puntos");
    guardarRestaurante(req.params.slug, rest);
    volver(req, res);
  });
  // Buscar a un cliente, canjear y sumar a mano: respuestas JSON para el panel.
  const exigirActiva = (req, res, next) => (activa(leerRestaurante(req.params.slug)) ? next() : res.status(409).json({ error: "Primero activa los puntos." }));
  const vista = (slug, cel) => {
    const c = alm.cliente(slug, cel);
    return { celular: oculto(cel), nombre: c ? c.nombre : "", puntos: c ? c.puntos : 0, existe: !!c, conCodigo: !!(c && c.codigo), correo: c && c.correo ? correoOculto(c.correo) : "" };
  };
  app.post(`${rutaPanel}/puntos/cliente`, exigirDueno, exigirActiva, (req, res) => {
    const cel = celularValido(req.body && req.body.celular);
    if (!cel) return res.status(400).json({ error: "Escribe el celular de 10 dígitos." });
    res.json(vista(req.params.slug, cel));
  });
  app.post(`${rutaPanel}/puntos/canjear`, exigirDueno, exigirActiva, (req, res) => {
    const { slug } = req.params;
    const b = req.body || {};
    const cel = celularValido(b.celular);
    if (!cel) return res.status(400).json({ error: "Escribe el celular de 10 dígitos." });
    const rest = leerRestaurante(slug);
    const p = config(rest).premios.find((x) => x.id === b.premio);
    if (!p) return res.status(409).json({ error: "Ese premio ya no existe. Recarga la página." });
    const c = alm.cliente(slug, cel);
    if (!c || c.puntos < p.puntos) return res.status(409).json({ error: `Le faltan ${p.puntos - (c ? c.puntos : 0)} puntos para ${p.premio}.`, ...vista(slug, cel) });
    // El código de 4 números evita que alguien cambie los puntos de otra persona con solo saber su celular.
    const llave = slug + "|" + cel, f = fallos.get(llave);
    if (f && f.n >= MAX_FALLOS_CODIGO && f.hasta > Date.now()) return res.status(429).json({ error: "Se escribió mal el código muchas veces. Espera una hora, o dale un código nuevo al cliente si de verdad es él.", ...vista(slug, cel) });
    if (!c.codigo) return res.status(409).json({ error: "Este cliente todavía no tiene código. Toca Darle un código nuevo y díselo.", ...vista(slug, cel) });
    if (String(b.codigo || "").trim() !== c.codigo) {
      fallos.set(llave, { n: (f && f.hasta > Date.now() ? f.n : 0) + 1, hasta: Date.now() + 36e5 });
      return res.status(403).json({ error: "El código no coincide. El cliente lo ve en la página de su pedido.", ...vista(slug, cel) });
    }
    fallos.delete(llave);
    alm.mover(slug, cel, -p.puntos, `Canje: ${p.premio}`, quienPanel(req));
    alm.guardar(slug);
    anotar(rest, quienPanel(req), `Canjeó ${p.premio} (${p.puntos} puntos)`);
    guardarRestaurante(slug, rest);
    res.json({ ok: true, mensaje: `Listo: entrega ${p.premio}. Le quedan ${alm.cliente(slug, cel).puntos} puntos.`, ...vista(slug, cel) });
  });
  const fallos = new Map();
  // Código nuevo: cuando el cliente lo perdió (el dueño lo ve y se lo dice en persona).
  app.post(`${rutaPanel}/puntos/codigo`, exigirDueno, exigirActiva, (req, res) => {
    const { slug } = req.params, cel = celularValido(req.body && req.body.celular);
    if (!cel) return res.status(400).json({ error: "Escribe el celular de 10 dígitos." });
    const codigo = alm.cambiarCodigo(slug, cel);
    if (!codigo) return res.status(404).json({ error: "Ese celular no tiene puntos todavía." });
    alm.guardar(slug);
    fallos.delete(slug + "|" + cel);
    const rest = leerRestaurante(slug);
    anotar(rest, quienPanel(req), `Dio un código de puntos nuevo a ${oculto(cel)}`);
    guardarRestaurante(slug, rest);
    const c = alm.cliente(slug, cel);
    avisarPuntos(slug, rest, c, 0, true, `Tu nuevo código de puntos en ${nombreDe(slug) || "el negocio"}`);
    res.json({ ok: true, mensaje: `Su código nuevo es ${codigo}. Díselo al cliente: el anterior ya no sirve.` + (c.correo ? " También le llegó a su correo." : ""), ...vista(slug, cel) });
  });
  // Derecho a borrar sus datos (Ley 1581).
  app.post(`${rutaPanel}/puntos/borrar`, exigirDueno, (req, res) => {
    const { slug } = req.params, cel = celularValido(req.body && req.body.celular);
    if (!cel) return res.status(400).json({ error: "Escribe el celular de 10 dígitos." });
    if (!alm.borrar(slug, cel)) return res.status(404).json({ error: "Ese celular no tiene puntos." });
    alm.guardar(slug);
    const rest = leerRestaurante(slug);
    anotar(rest, quienPanel(req), `Borró el celular ${oculto(cel)} y sus puntos`);
    guardarRestaurante(slug, rest);
    res.json({ ok: true, borrado: true, mensaje: "Listo: se borraron su celular y sus puntos." });
  });
  app.post(`${rutaPanel}/puntos/sumar`, exigirDueno, exigirActiva, (req, res) => {
    const { slug } = req.params;
    const b = req.body || {};
    const cel = celularValido(b.celular);
    if (!cel) return res.status(400).json({ error: "Escribe el celular de 10 dígitos." });
    if (b.acepta !== true) return res.status(400).json({ error: "Pregúntale al cliente si acepta que guardes su celular para sus puntos, y marca la casilla." });
    const rest = leerRestaurante(slug), cfg = config(rest);
    const correo = String(b.correo || "").trim() ? correoValido(b.correo) : "";
    if (correo === null) return res.status(400).json({ error: "Revisa el correo del cliente, o déjalo vacío." });
    // Por compra, el valor solo hace falta si hay compra mínima.
    const montoTxt = String(b.monto || "").replace(/[.$\s]/g, "");
    const monto = montoTxt === "" && cfg.modo === "compra" && !cfg.minimo ? null : Number(montoTxt);
    if (monto !== null && (!Number.isInteger(monto) || monto < 1 || monto > 100000000)) return res.status(400).json({ error: "Escribe el valor de la compra en pesos." });
    const n = monto === null ? cfg.porCompra : puntosPor(rest, monto);
    if (!n) return res.status(400).json({ error: `Una compra de ${pesos(monto)} no alcanza para puntos (${regla2(rest)}).` });
    const nuevo = !alm.cliente(slug, cel);
    const c = alm.mover(slug, cel, n, monto === null ? "Compra en el local" : `Compra en el local de ${pesos(monto)}`, quienPanel(req), texto(b.nombre, 40));
    if (!c) return res.status(409).json({ error: "No se pudo guardar. Inténtalo de nuevo." });
    if (correo) c.correo = correo; // aquí sí se puede cambiar: el cliente está en persona con el negocio
    alm.guardar(slug);
    avisarPuntos(slug, rest, c, n, nuevo);
    res.json({ ok: true, mensaje: `Sumó ${n} ${n === 1 ? "punto" : "puntos"}.` + (nuevo ? ` Es su primera vez: dile su código de puntos, ${c.codigo}. Lo necesita para cambiar premios.` : "")
      + (c.correo ? " Le llegó un correo con sus puntos." : ""), ...vista(slug, cel) });
  });

  // Sección "Puntos" del panel.
  function seccion({ slug, rest, url, fecha, tablero }) {
    const cfg = config(rest);
    const abrir = `<section class="p-seccion" id="puntos" data-seccion><h2>Puntos para tus clientes</h2>
        <p class="r-suave">Tus clientes ganan puntos cada vez que compran y los cambian por premios que tú eliges. Así vuelven.</p>`;
    if (!cfg.activa) {
      return `${abrir}
        <div class="r-caja">
          <p><b>Así funciona:</b></p>
          <ol><li>Cada compra da puntos (empieza con 1 punto por compra y un premio a los 10 puntos; lo cambias cuando quieras).</li>
            <li>El cliente da su celular, y si quiere su correo, al pedir o al pagar. Le llega un correo con sus puntos.</li>
            <li>Cuando le alcanza, te dice su celular y su código de 4 números (le llega al correo y lo ve en su pedido), y tú le entregas el premio.</li></ol>
          <p class="r-suave">Sirve para cualquier negocio. El cliente no descarga nada: ve sus puntos en una página con su celular.</p>
          <form method="POST" action="${url("/puntos/activa")}"><input type="hidden" name="activa" value="si"><button type="submit" class="r-btn">Activar puntos</button></form>
        </div></section>`;
    }
    const datos = alm.leer(slug);
    const clientes = Object.values(datos.clientes);
    const hace30 = Date.now() - 30 * 864e5;
    const canjes30 = datos.movimientos.filter((m) => m.delta < 0 && /^Canje/.test(m.motivo) && Date.parse(m.cuando) > hace30).length;
    const filasPremio = Array.from({ length: MAX_PREMIOS }, (_, i) => cfg.premios[i] || null).map((p, i) => `
          <div class="pt-fila"${!p && i > cfg.premios.length ? " hidden data-extra" : ""}>
            <label><span>Premio</span><input class="r-campo" name="premio${i}" maxlength="80" autocomplete="off" placeholder="Ej.: Un corte gratis" value="${e(p ? p.premio : "")}"></label>
            <label><span>Puntos</span><input class="r-campo" name="puntos${i}" type="number" min="1" step="1" inputmode="numeric" placeholder="100" value="${p ? p.puntos : ""}"></label>
          </div>`).join("");
    const enlace = `/puntos/${encodeURIComponent(slug)}`;
    return `${abrir}
        ${tablero([
    [clientes.length, clientes.length === 1 ? "cliente con puntos" : "clientes con puntos"],
    [clientes.reduce((s, c) => s + c.puntos, 0), "puntos por canjear"],
    [canjes30, "premios entregados (30 días)"],
  ], "Cifras de los puntos")}
        <h3 class="p-sub">Entregar un premio o sumar puntos</h3>
        <div class="r-caja" id="pt-caja" data-url="${url("/puntos")}" data-premios="${e(JSON.stringify(cfg.premios))}">
          <label><b>Celular del cliente</b><input class="r-campo" id="pt-cel" inputmode="tel" autocomplete="off" maxlength="16" placeholder="300 123 4567"></label>
          <button type="button" class="r-btn" id="pt-buscar">Buscar</button>
          <div id="pt-error" class="r-error" role="alert" hidden></div>
          <div id="pt-ok" class="pt-ok" role="status" hidden></div>
          <div id="pt-cliente" hidden>
            <p class="pt-saldo-panel"><span id="pt-quien"></span><b id="pt-tiene"></b></p>
            <label>Código de puntos del cliente<input class="r-campo" id="pt-codigo" inputmode="numeric" autocomplete="off" maxlength="4" placeholder="4 números"></label>
            <p class="r-suave" style="margin-top:-4px;">Le llegó al correo con sus primeros puntos y lo ve en la página de su pedido. Sin el código no se entrega el premio.</p>
            <div id="pt-premios"></div>
            <div class="pt-extra"><button type="button" class="pt-mas" id="pt-nuevo-codigo">Perdió su código: darle uno nuevo</button><button type="button" class="pt-mas" id="pt-borrar">Borrar su celular y sus puntos</button></div>
            <details class="pt-sumar"><summary>Sumar puntos de una compra hecha en el local</summary>
              <p class="r-suave">Para ventas que no pasaron por Tapin. ${e(regla2(rest)).replace(/^./, (x) => x.toUpperCase())}.</p>
              <label>Valor de la compra${cfg.modo === "compra" && !cfg.minimo ? " (opcional)" : ""}<input class="r-campo" id="pt-monto" inputmode="numeric" maxlength="12" placeholder="Ej.: 45000" autocomplete="off"></label>
              <label>Nombre (opcional)<input class="r-campo" id="pt-nombre" maxlength="40" autocomplete="off"></label>
              <label>Correo para avisarle sus puntos (opcional)<input class="r-campo" id="pt-correo" type="email" maxlength="120" autocomplete="off" placeholder="nombre@correo.com"></label>
              <label class="pt-acepta"><input type="checkbox" id="pt-acepta"> El cliente acepta que guardemos su celular (y su correo, si lo da) para sus puntos.</label>
              <button type="button" class="r-btn claro" id="pt-sumar">Sumar puntos</button>
            </details>
          </div>
        </div>
        <h3 class="p-sub">Tus reglas</h3>
        <form class="r-caja" method="POST" action="${url("/puntos/reglas")}">
          <p><b>¿Cómo gana puntos el cliente?</b></p>
          <div class="pt-modos" role="radiogroup" aria-label="Cómo se ganan los puntos">
            <label class="pt-modo"><input type="radio" name="modo" value="compra"${cfg.modo === "compra" ? " checked" : ""}>
              <span><b>Por cada compra</b> <span class="r-suave">(como una tarjeta de sellos)</span>
                <span class="pt-regla">Cada compra da <input class="r-campo pt-num" name="porCompra" type="number" min="1" max="1000" step="1" inputmode="numeric" value="${cfg.porCompra}"> ${cfg.porCompra === 1 ? "punto" : "puntos"}, si la compra es de <span class="pt-pesos">$<input class="r-campo" name="minimo" inputmode="numeric" maxlength="9" placeholder="0" value="${cfg.minimo || ""}"></span> o más.</span>
                <span class="r-suave">Deja el valor vacío para que cualquier compra sume.</span></span></label>
            <label class="pt-modo"><input type="radio" name="modo" value="pesos"${cfg.modo === "pesos" ? " checked" : ""}>
              <span><b>Según lo que gasta</b>
                <span class="pt-regla">1 punto por cada <span class="pt-pesos">$<input class="r-campo" name="porCada" inputmode="numeric" maxlength="9" value="${cfg.porCada}"></span> de compra.</span></span></label>
          </div>
          <p class="r-suave">Ahora: ${e(regla2(rest))}. La propina no cuenta. Si el cliente deja su correo, le llega un aviso cada vez que gana puntos.</p>
          <p><b>Premios</b></p>
          ${filasPremio}
          ${cfg.premios.length + 1 < MAX_PREMIOS ? `<button type="button" class="pt-mas" id="pt-mas">+ Agregar otro premio</button>` : ""}
          <p class="r-suave">Deja vacío un premio para quitarlo.</p>
          <button type="submit" class="r-btn">Guardar reglas</button>
        </form>
        <div class="r-caja">
          <p><b>Tus clientes ven sus puntos aquí:</b> <a href="${e(enlace)}" target="_blank" rel="noopener">${e(enlace)}</a></p>
          <p class="r-suave">También aparece en tu menú: al pedir, el cliente escribe su celular y suma solo cuando el pedido queda pagado. Si se cancela, los puntos se devuelven.</p>
        </div>
        <details class="r-caja"><summary><b>Últimos movimientos</b></summary>
          ${datos.movimientos.length ? `<ul class="i-falta">${datos.movimientos.slice(0, 40).map((m) => `<li><span>${e(m.cel)}<small>${e(fecha(m.cuando))}, ${e(m.motivo)}${m.quien ? `, ${e(m.quien)}` : ""}</small></span><b>${m.delta > 0 ? "+" : "−"}${Math.abs(m.delta)}</b></li>`).join("")}</ul>`
    : `<p class="r-suave">Aquí verás cada punto que se suma o se canjea.</p>`}
        </details>
        <form method="POST" action="${url("/puntos/activa")}" data-confirmar="Tus clientes dejarán de sumar puntos. Los puntos que ya tienen quedan guardados. ¿Apagar los puntos?" style="margin-top:18px;">
          <input type="hidden" name="activa" value="no"><button type="submit" class="r-btn claro">Apagar puntos</button></form>
        <script>(${clientePuntosPanel.toString()})();</script>
        </section>`;
  }
  const resumen = (rest) => (activa(rest) ? "Activos" : "Sin activar");
  return { conciliar, dePedido, paraCliente, seccion, resumen, ESTILO };
}

const ESTILO_PUBLICO = `
      .content{max-width:520px;padding:22px 16px 60px;}
      .pt-saldo{display:flex;flex-direction:column;align-items:center;gap:2px;text-align:center;}
      .pt-saldo b{font-size:3rem;line-height:1.1;color:#155C2C;}
      html.tapin-dark .pt-saldo b{color:#8fd3ae;}
      .pt-premios{list-style:none;margin:0;padding:0;}
      .pt-premios li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0;border-top:1px solid var(--r-borde);}
      .pt-premios li:first-child{border-top:0;}
      .pt-premios small{display:block;color:var(--r-suave);}
      .pt-premios em{font-style:normal;font-size:.85rem;color:var(--r-suave);white-space:nowrap;}
      .pt-premios em.si{color:#155C2C;font-weight:800;}
      html.tapin-dark .pt-premios em.si{color:#8fd3ae;}`;
const ESTILO = `
      .pt-fila{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,1fr);gap:10px;}
      .pt-fila label span{font-size:.8rem;color:var(--r-suave);}
      .pt-fila .r-campo{margin:2px 0 8px;}
      .pt-regla{display:block;line-height:2.6;}
      .pt-pesos{display:inline-flex;align-items:center;gap:2px;margin:0 4px;vertical-align:middle;}
      .pt-pesos .r-campo{width:110px;margin:0;text-align:right;line-height:normal;}
      .pt-modos{display:flex;flex-direction:column;gap:10px;margin:0 0 10px;}
      .pt-modo{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--r-borde);border-radius:12px;padding:12px 14px;cursor:pointer;}
      .pt-modo:has(input:checked){border-color:#0d432b;box-shadow:0 0 0 1px #0d432b inset;}
      html.tapin-dark .pt-modo:has(input:checked){border-color:#8fd3ae;box-shadow:0 0 0 1px #8fd3ae inset;}
      .pt-modo > input{width:20px;height:20px;margin:2px 0 0;flex:none;}
      .pt-modo .pt-regla{line-height:2.4;}
      .pt-num{width:70px;display:inline-block;margin:0 4px;text-align:center;line-height:normal;vertical-align:middle;}
      .pt-mas{font:inherit;font-weight:700;background:none;border:0;color:var(--r-texto);text-decoration:underline;cursor:pointer;padding:4px 0;}
      .pt-mas:hover{transform:none;box-shadow:none;}
      .pt-saldo-panel{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:1.1rem;margin:14px 0 6px;}
      .pt-saldo-panel b{font-size:1.5rem;}
      .pt-canje{display:flex;justify-content:space-between;align-items:center;gap:10px;border-top:1px solid var(--r-borde);padding:10px 0;}
      .pt-canje .r-btn{margin:0;white-space:nowrap;}
      .pt-canje small{display:block;color:var(--r-suave);}
      .pt-ok{background:var(--r-tenue);border-left:4px solid #155C2C;border-radius:8px;padding:10px 12px;margin:10px 0;font-weight:700;}
      .pt-extra{display:flex;flex-wrap:wrap;gap:4px 18px;margin-top:8px;font-size:.9rem;}
      .pt-extra .pt-mas{color:var(--r-suave);font-weight:600;}
      .pt-sumar{margin-top:12px;border-top:1px solid var(--r-borde);padding-top:10px;}
      .pt-sumar summary{cursor:pointer;font-weight:700;}
      .pt-acepta{display:flex;gap:8px;align-items:flex-start;margin:6px 0 10px;}
      .pt-acepta input{width:20px;height:20px;flex:none;margin-top:2px;}`;

// ==================== CÓDIGO DEL NAVEGADOR (panel) ====================
function clientePuntosPanel() {
  const $ = (id) => document.getElementById(id);
  const caja = $("pt-caja");
  if (!caja) return;
  const base = caja.dataset.url, premios = JSON.parse(caja.dataset.premios || "[]");
  const ruta = (sub) => { const [r, q] = base.split("?"); return r + sub + (q ? "?" + q : ""); };
  const crear = (tag, clase, t) => { const el = document.createElement(tag); if (clase) el.className = clase; if (t != null) el.textContent = t; return el; };
  const error = (m) => { $("pt-error").textContent = m || ""; $("pt-error").hidden = !m; };
  const ok = (m) => { $("pt-ok").textContent = m || ""; $("pt-ok").hidden = !m; };
  async function enviar(sub, cuerpo) {
    const r = await fetch(ruta(sub), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(cuerpo) });
    const j = await r.json().catch(() => ({}));
    if (j.celular) pintar(j);
    if (!r.ok) throw new Error(j.error || "No se pudo. Inténtalo de nuevo.");
    return j;
  }
  function pintar(c) {
    $("pt-cliente").hidden = false;
    $("pt-quien").textContent = (c.nombre ? c.nombre + " · " : "") + c.celular + (c.correo ? " · " + c.correo : "");
    $("pt-tiene").textContent = c.puntos + (c.puntos === 1 ? " punto" : " puntos");
    $("pt-premios").replaceChildren(...(premios.length ? premios.map((p) => {
      const f = crear("div", "pt-canje");
      const info = crear("span", "", p.premio);
      info.append(crear("small", "", p.puntos + " puntos" + (c.puntos < p.puntos ? " · le faltan " + (p.puntos - c.puntos) : "")));
      const b = crear("button", "r-btn" + (c.puntos >= p.puntos ? "" : " claro"), "Entregar");
      b.type = "button";
      b.disabled = c.puntos < p.puntos;
      b.onclick = async () => {
        if (!confirm("¿Entregar " + p.premio + " y descontar " + p.puntos + " puntos?")) return;
        error(""); ok("");
        b.disabled = true;
        try { ok((await enviar("/canjear", { celular: $("pt-cel").value, premio: p.id, codigo: $("pt-codigo").value })).mensaje); $("pt-codigo").value = ""; } catch (err) { error(err instanceof TypeError ? "Sin conexión. No se descontó nada." : err.message); }
      };
      f.append(info, b);
      return f;
    }) : [crear("p", "r-suave", "Todavía no tienes premios. Escríbelos abajo, en Tus reglas.")]));
  }
  async function buscar() {
    error(""); ok("");
    try { await enviar("/cliente", { celular: $("pt-cel").value }); } catch (err) { $("pt-cliente").hidden = true; error(err instanceof TypeError ? "Sin conexión." : err.message); }
  }
  $("pt-buscar").onclick = buscar;
  $("pt-cel").onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); buscar(); } };
  $("pt-sumar").onclick = async () => {
    error(""); ok("");
    try {
      const j = await enviar("/sumar", { celular: $("pt-cel").value, monto: $("pt-monto").value, nombre: $("pt-nombre").value, correo: $("pt-correo").value, acepta: $("pt-acepta").checked });
      ok(j.mensaje);
      $("pt-monto").value = "";
    } catch (err) { error(err instanceof TypeError ? "Sin conexión. No se sumó nada." : err.message); }
  };
  $("pt-nuevo-codigo").onclick = async () => {
    if (!confirm("¿Darle un código nuevo? Hazlo solo si confirmaste que es el dueño de ese celular. El código anterior deja de servir.")) return;
    error(""); ok("");
    try { ok((await enviar("/codigo", { celular: $("pt-cel").value })).mensaje); } catch (err) { error(err instanceof TypeError ? "Sin conexión." : err.message); }
  };
  $("pt-borrar").onclick = async () => {
    if (!confirm("¿Borrar el celular de este cliente y todos sus puntos? No se puede deshacer.")) return;
    error(""); ok("");
    try { ok((await enviar("/borrar", { celular: $("pt-cel").value })).mensaje); $("pt-cliente").hidden = true; } catch (err) { error(err instanceof TypeError ? "Sin conexión." : err.message); }
  };
  const mas = $("pt-mas");
  if (mas) mas.onclick = () => {
    const f = document.querySelector(".pt-fila[data-extra][hidden]");
    if (f) { f.hidden = false; f.querySelector("input").focus(); }
    if (!document.querySelector(".pt-fila[data-extra][hidden]")) mas.hidden = true;
  };
}

module.exports = { montar, activa, celularValido, correoValido, config };
