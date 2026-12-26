"use strict";
// pagina-negocio.js
// El enlace propio de cada negocio, para ponerlo en Instagram: tapincol.com/@nombre
// Reúne en una página lo que alguien busca antes de ir: reservar, menú, cómo llegar,
// horario y preguntas. Existe solo si el dueño lo crea en su panel.

const fs = require("fs");
const path = require("path");
const motor = require("./asistente-motor");
const vocabulario = require("./vocabulario");

const MAX_NOMBRES = 5; // los nombres anteriores siguen sirviendo: ya pueden estar impresos
const NOMBRE = /^[a-z0-9](?:[a-z0-9._-]{1,28})[a-z0-9]$/;
const RESERVADOS = new Set("tapin tapincol admin soporte ayuda pagos seguridad oficial instagram whatsapp google".split(" "));
const texto = (v, max) => (typeof v === "string" ? v.trim().replace(/\s+/g, " ").slice(0, max) : "");
const limpiarNombre = (v) => motor.normalizar(String(v || "").replace(/^@/, "")).replace(/ñ/g, "n").replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 30);

const IC = (d) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONOS = {
  reservar: IC('<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4M9 15l2 2 4-4"/>'), menu: IC('<path d="M7 3v8M4 3v5a3 3 0 0 0 6 0V3M7 11v10M17 3c-2 1-3 4-3 7v3h3zM17 13v8"/>'),
  llegar: IC('<path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.500C5 14.800 12 21 12 21z"/><circle cx="12" cy="9.500" r="2.500"/>'), preguntar: IC('<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>'),
  whatsapp: IC('<path d="M5 4h4l2 5-2.500 1.500a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>'), puntos: IC('<path d="M12 3l2.700 5.600 6.100.8-4.500 4.300 1.100 6.100L12 16.900 6.600 19.800l1.100-6.100L3.200 9.400l6.100-.8z"/>'),
};

function montar(app, d) {
  const { DATA_DIR, abrirNegocio, asistenteDe, exigirDueno, rutaPanel, urlPanel, paginaMensaje, pagina, escaparHtml: e, logoSvg, MARCA, limitarIntentos, puntosActiva, anotar, leerRestaurante, guardarRestaurante, quienPanel } = d;
  const ARCHIVO = path.join(DATA_DIR, "enlaces.json"); // { slug: { nombres: ["actual", "anterior"], whatsapp, frase } }
  const URL_BASE = (process.env.TAPIN_URL || "https://tapincol.com").replace(/\/+$/, "");
  let datos = null;
  function leer() {
    if (!datos) {
      datos = {};
      try { if (fs.existsSync(ARCHIVO)) datos = JSON.parse(fs.readFileSync(ARCHIVO, "utf8")); } catch (err) {
        console.error(`[ERROR] enlaces.json dañado (${err.message}). Se usa la copia .bak.`);
        datos = JSON.parse(fs.readFileSync(ARCHIVO + ".bak", "utf8"));
      }
    }
    return datos;
  }
  function guardar() {
    const tmp = `${ARCHIVO}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(datos, null, 2));
    if (fs.existsSync(ARCHIVO)) { try { fs.copyFileSync(ARCHIVO, ARCHIVO + ".bak"); } catch (_) { /* sigue sin copia */ } }
    fs.renameSync(tmp, ARCHIVO);
  }
  const de = (slug) => (Object.prototype.hasOwnProperty.call(leer(), slug) ? leer()[slug] : null);
  const duenoDe = (nombre) => Object.keys(leer()).find((s) => leer()[s].nombres.includes(nombre));

  app.get("/@:nombre", limitarIntentos(300, 10), (req, res) => {
    const nombre = String(req.params.nombre).toLowerCase(), slug = duenoDe(nombre), x = slug && abrirNegocio(slug);
    if (!x) return paginaMensaje(res, 404, "No encontramos este negocio", "Revisa que el enlace esté bien escrito.");
    if (leer()[slug].nombres[0] !== req.params.nombre) return res.redirect(302, "/@" + leer()[slug].nombres[0]);
    const { negocio, rest } = x, mio = leer()[slug], a = asistenteDe(slug), s = encodeURIComponent(slug), tipo = vocabulario.tipoValido(rest.tipoLocal);
    const h = a.config.horario, hay = motor.hayHorario(h), dir = a.config.direccion;
    const mapa = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${negocio.nombre}, ${dir}`)}`;
    const boton = (href, icono, titulo, sub, clase = "", fuera = false) => `<a class="pn-boton ${clase}" href="${e(href)}"${fuera ? ' target="_blank" rel="noopener"' : ""}>${ICONOS[icono]}<span><b>${titulo}</b>${sub ? `<small>${sub}</small>` : ""}</span></a>`;
    const hoy = motor.diaDeHoy(h, a.ahora);
    res.setHeader("Cache-Control", "no-store");
    const html = pagina(negocio.nombre, ESTILO(MARCA), `
      <main class="pn">
        <header class="pn-cabeza"><h1>${e(negocio.nombre)}</h1>${mio.frase ? `<p>${e(mio.frase)}</p>` : ""}
          ${hay ? `<p class="pn-estado${motor.estaAbierto(h, a.ahora.fecha, a.ahora.hora) ? " si" : ""}">${motor.estaAbierto(h, a.ahora.fecha, a.ahora.hora) ? "Abierto ahora" : "Cerrado ahora"} · hoy ${hoy}</p>` : ""}</header>
        <nav class="pn-botones" aria-label="Qué quieres hacer">
          ${a.activa && a.reservas ? boton(`/asistente/${s}?reservar=1`, "reservar", "Reservar", "A cualquier hora", "pn-principal") : ""}
          ${rest.general !== "no" && rest.productos.length ? boton(`/menu/${s}`, "menu", vocabulario.cambiarTexto("Ver el menú", tipo), "Con precios") : ""}
          ${dir ? boton(mapa, "llegar", "Cómo llegar", e(dir), "", true) : ""}
          ${a.activa ? boton(`/asistente/${s}`, "preguntar", "Preguntar", "Te responde al instante") : ""}
          ${mio.whatsapp ? boton(`https://wa.me/57${mio.whatsapp}`, "whatsapp", "Escribir por WhatsApp", "", "", true) : ""}
          ${puntosActiva(rest) ? boton(`/puntos/${s}`, "puntos", "Mis puntos", "Premios por volver") : ""}
        </nav>
        ${hay ? `<section class="pn-horario"><h2>Horario</h2><dl>${motor.horarioPorDias(h).map(([dia, t]) => `<div><dt>${dia}</dt><dd>${t}</dd></div>`).join("")}</dl></section>` : ""}
        <footer><a href="/" aria-label="Hecho con Tapin">Hecho con ${logoSvg("currentColor", 15)}</a></footer>
      </main>`);
    const desc = `Reserva, mira el menú y cómo llegar a ${negocio.nombre}.`;
    // Vista previa al compartir el enlace por WhatsApp o Instagram.
    res.send(html.replace("</title>", `</title><meta name="description" content="${e(desc)}"><meta property="og:title" content="${e(negocio.nombre)}"><meta property="og:description" content="${e(desc)}"><meta property="og:type" content="website">`));
  });

  app.post(`${rutaPanel}/enlace-propio`, exigirDueno, (req, res) => {
    const { slug } = req.params, b = req.body || {}, nombre = limpiarNombre(b.nombre), duenoActual = duenoDe(nombre);
    if (!NOMBRE.test(nombre) || RESERVADOS.has(nombre)) return paginaMensaje(res, 400, "Prueba otro nombre", "Usa de 3 a 30 letras o números, sin espacios. Por ejemplo: cafe-la-plaza.");
    if (duenoActual && duenoActual !== slug) return paginaMensaje(res, 409, "Ese nombre ya lo tiene otro negocio", `Prueba con tu ciudad o barrio: ${nombre.slice(0, 24)}-chia.`);
    const wa = texto(b.whatsapp, 20), cel = wa ? motor.celularValido(wa) : "";
    if (wa && (!cel || cel.startsWith("+"))) return paginaMensaje(res, 400, "Revisa el WhatsApp", "Son 10 dígitos, por ejemplo 300 123 4567.");
    const antes = de(slug);
    leer()[slug] = { nombres: [nombre, ...((antes && antes.nombres) || []).filter((n) => n !== nombre)].slice(0, MAX_NOMBRES), whatsapp: cel || "", frase: texto(b.frase, 90) };
    guardar();
    const rest = leerRestaurante(slug);
    anotar(rest, quienPanel(req), `Guardó su enlace @${nombre}`);
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#enlace");
  });

  function seccion({ slug, url, negocio }) {
    const mio = de(slug), enlace = mio ? `${URL_BASE}/@${mio.nombres[0]}` : "";
    return `<section class="p-seccion" id="enlace" data-seccion><h2>Tu enlace</h2>
        <p class="r-suave">Una página tuya para Instagram: reservar, ver el menú, cómo llegar, horario y preguntas, todo en un toque.</p>
        ${mio ? `<div class="r-caja"><p style="margin-top:0;"><b>Este es tu enlace:</b></p><div class="r-fila"><input class="r-campo" readonly value="${e(enlace)}" aria-label="Tu enlace"><button type="button" class="r-btn claro" data-copiar="${e(enlace)}">Copiar</button></div>
          <p><a class="r-btn claro as-link" href="/@${e(mio.nombres[0])}" target="_blank" rel="noopener">Ver mi página</a></p>
          <p class="r-suave">En Instagram: Editar perfil, Enlaces, Agregar enlace externo, y lo pegas.</p></div>` : ""}
        <form class="r-caja" method="POST" action="${url("/enlace-propio")}">
          <label>Nombre de tu enlace<input class="r-campo" name="nombre" maxlength="31" required autocapitalize="none" autocomplete="off" spellcheck="false" value="${e(mio ? mio.nombres[0] : limpiarNombre(negocio.nombre))}"></label>
          <p class="r-suave">Queda así: ${e(URL_BASE.replace(/^https?:\/\//, ""))}/@${e(mio ? mio.nombres[0] : limpiarNombre(negocio.nombre))}. ${mio ? "Si lo cambias, el anterior sigue sirviendo." : "Puedes cambiarlo después."}</p>
          <label>Frase corta (opcional)<input class="r-campo" name="frase" maxlength="90" value="${e(mio ? mio.frase : "")}" placeholder="Ej.: Café de origen y desayunos en Chía"></label>
          <label>WhatsApp del negocio (opcional)<input class="r-campo" name="whatsapp" inputmode="tel" maxlength="20" value="${e(mio ? mio.whatsapp : "")}" placeholder="300 123 4567"></label>
          <button type="submit" class="r-btn">${mio ? "Guardar" : "Crear mi enlace"}</button></form>
        <p class="r-suave">El horario, la dirección y las reservas salen de <a href="#asistente">Asistente</a>. ${asistenteDe(slug).activa ? "" : "Actívalo para que aparezcan Reservar y Preguntar."}</p></section>`;
  }
  return { seccion, resumen: (slug) => (de(slug) ? "@" + e(de(slug).nombres[0]) : "Sin crear") };
}

const ESTILO = (M) => `
      body{min-height:100dvh;}
      .pn{max-width:480px;margin:0 auto;padding:0 0 32px;}
      .pn-cabeza{background:${M.verdeOscuro};color:#fff;padding:56px 24px 60px;border-radius:0 0 28px 28px;}
      .pn-cabeza h1{font-size:2.1rem;line-height:1.1;margin:0;color:#fff;overflow-wrap:anywhere;text-wrap:balance;}
      .pn-cabeza p{margin:10px 0 0;color:#dcebe1;}
      .pn-estado{display:flex;align-items:center;gap:8px;font-weight:700;font-size:.92rem;}
      .pn-estado::before{content:"";width:9px;height:9px;border-radius:50%;background:#f2b632;flex:none;}
      .pn-estado.si::before{background:#6fdc8c;}
      .pn-botones{display:grid;gap:10px;padding:0 16px;margin-top:-32px;}
      .pn .pn-boton{display:flex;align-items:center;gap:16px;min-height:66px;padding:12px 20px;border-radius:18px;background:var(--r-caja);border:1px solid var(--r-borde);color:var(--r-texto);text-decoration:none;}
      .pn-boton svg{flex:none;}
      .pn-boton span{min-width:0;} .pn-boton b{display:block;font-size:1.05rem;}
      .pn-boton small{display:block;color:var(--r-suave);overflow-wrap:anywhere;}
      .pn .pn-principal{background:#ffdc7a;border-color:#ffdc7a;color:#062e1e;min-height:76px;} .pn-principal small{color:#28422f;}
      .pn-boton:active{transform:scale(.985);}
      .pn-horario{padding:26px 20px 0;} .pn-horario h2{font-size:1.15rem;margin:0 0 8px;}
      .pn-horario dl{margin:0;} .pn-horario dl div{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid var(--r-borde);} .pn-horario dd{margin:0;color:var(--r-suave);text-align:right;}
      .pn footer{text-align:center;margin-top:30px;font-size:.84rem;} .pn footer a{color:var(--r-suave);text-decoration:none;display:inline-flex;align-items:center;gap:6px;}
      #tapin-cookies{max-width:460px!important;}`;

module.exports = { montar, limpiarNombre };
