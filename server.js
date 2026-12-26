// server.js
// Backend de Tapin: cuenta y registra cada toque NFC/QR con fecha y hora exactas,
// redirige al cliente a Google, y permite exportar el historial por negocio
// (útil para cobrar la suscripción a tus clientes con datos reales).

const express = require("express");
const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");

const app = express();
// Render pone la app detrás de un proxy que sí habla HTTPS con el navegador,
// pero le reenvía a la app en HTTP plano. Sin esta línea, req.protocol
// siempre da "http" aunque el sitio real sea https — y eso rompe cualquier
// cosa que arme una URL completa a partir de req.protocol (como el login de
// Google, que exige que el redirect_uri coincida exactamente con https).
// Limitador de intentos simple, en memoria (sin librerías ni base de datos
// aparte) — protege login de cliente, acceso de administrador, y registro
// contra alguien probando contraseñas o claves sin parar. Se resetea si el
// servidor se reinicia, lo cual es aceptable para este tamaño de proyecto.
const intentosPorIP = {};
function limitarIntentos(maxIntentos, ventanaMinutos) {
  return (req, res, next) => {
    const ip = req.ip || "desconocida";
    // Por la ruta real: escribirla con mayúsculas, con "/" al final o con
    // letras en código (%61) no da intentos de más.
    const clave = req.route ? `${ip}:${req.method}:${req.route.path}:${Object.values(req.params || {}).join("/")}` : `${ip}:${req.path}`;
    const ahora = Date.now();
    const ventanaMs = ventanaMinutos * 60 * 1000;
    if (!intentosPorIP[clave]) intentosPorIP[clave] = [];
    intentosPorIP[clave] = intentosPorIP[clave].filter((t) => ahora - t < ventanaMs);
    if (intentosPorIP[clave].length >= maxIntentos) {
      return res.status(429).send("Demasiados intentos. Espera unos minutos e inténtalo de nuevo.");
    }
    intentosPorIP[clave].push(ahora);
    next();
  };
}
// Limpieza periódica para que este objeto no crezca sin control con el tiempo.
setInterval(() => {
  const ahora = Date.now();
  for (const clave in intentosPorIP) {
    intentosPorIP[clave] = intentosPorIP[clave].filter((t) => ahora - t < 30 * 60 * 1000);
    if (intentosPorIP[clave].length === 0) delete intentosPorIP[clave];
  }
}, 10 * 60 * 1000);

// Protege ADMIN_KEY contra fuerza bruta en TODAS las rutas de administrador
// (/stats, /editar, /codigos, /auditoria, /respaldo, etc.) — hasta ahora solo
// /admin/entrar tenía límite de intentos, pero esas otras rutas también
// aceptan ?key= directamente sin pasar por ahí. Solo cuenta intentos FALLIDOS
// (clave incorrecta) — el administrador real, con la clave correcta, nunca
// se ve afectado por esto sin importar cuántas veces recargue la página.
const intentosAdminFallidos = {};
function limitarIntentosAdmin(req, res, next) {
  if (!req.query.key || req.query.key === ADMIN_KEY) return next();
  const ip = req.ip || "desconocida";
  const ahora = Date.now();
  const ventanaMs = 15 * 60 * 1000;
  if (!intentosAdminFallidos[ip]) intentosAdminFallidos[ip] = [];
  intentosAdminFallidos[ip] = intentosAdminFallidos[ip].filter((t) => ahora - t < ventanaMs);
  if (intentosAdminFallidos[ip].length >= 10) {
    return res.status(429).send("Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.");
  }
  intentosAdminFallidos[ip].push(ahora);
  next();
}
setInterval(() => {
  const ahora = Date.now();
  for (const ip in intentosAdminFallidos) {
    intentosAdminFallidos[ip] = intentosAdminFallidos[ip].filter((t) => ahora - t < 30 * 60 * 1000);
    if (intentosAdminFallidos[ip].length === 0) delete intentosAdminFallidos[ip];
  }
}, 10 * 60 * 1000);

app.set("trust proxy", 1);

// Solo se aceptan las direcciones reales de Tapin. Varias páginas y correos
// arman enlaces con la dirección que dice traer la visita; sin esto, una
// visita falsa podría hacer que un correo de Tapin lleve a un sitio ajeno.
function direccionesPermitidas() {
  const lista = new Set(["tapincol.com", "www.tapincol.com", "tapin.page", "www.tapin.page"]);
  for (const v of [process.env.TAPIN_URL, process.env.RENDER_EXTERNAL_URL]) {
    try { if (v) lista.add(new URL(v).host.toLowerCase()); } catch (_) {}
  }
  if (process.env.RENDER_EXTERNAL_HOSTNAME) lista.add(process.env.RENDER_EXTERNAL_HOSTNAME.toLowerCase());
  return lista;
}
app.use((req, res, next) => {
  const host = String(req.headers.host || "").toLowerCase();
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) && !direccionesPermitidas().has(host)) {
    let principal = "tapincol.com";
    try { if (process.env.TAPIN_URL) principal = new URL(process.env.TAPIN_URL).host; } catch (_) {}
    req.headers.host = principal;
  }
  // Ignora X-Forwarded-Host: lo podría escribir cualquiera.
  delete req.headers["x-forwarded-host"];
  next();
});

// Encabezados de seguridad básicos en cada respuesta — sin librerías extra.
// No cambian nada visual ni de comportamiento, solo le dicen al navegador
// que sea más estricto (no dejar que Tapin se cargue dentro de un iframe
// ajeno, no adivinar tipos de archivo, etc.).
app.disable("x-powered-by");
// De dónde puede cargar cosas una página de Tapin. Las páginas llevan su código
// adentro, por eso 'unsafe-inline'; lo que no puede es traer código de otro
// sitio, ni quedar metida en una página ajena. Si se agrega un servicio nuevo
// (otro mapa, otra pasarela con widget), hay que sumarlo aquí.
const POLITICA_CONTENIDO = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://unpkg.com https://checkout.wompi.co https://maps.googleapis.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "connect-src 'self' data: blob: https://maps.googleapis.com https://places.googleapis.com https://*.wompi.co",
  "worker-src 'self' blob:",
  "frame-src 'self' https://*.wompi.co",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join("; ");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  res.setHeader("Permissions-Policy", "camera=(self), geolocation=(self), microphone=()");
  res.setHeader("Content-Security-Policy", POLITICA_CONTENIDO);
  next();
});
app.use(express.urlencoded({ extended: true }));
// Necesario para recibir el webhook de Wompi (manda JSON). Leer el menú desde
// fotos o PDF y guardar un menú grande necesitan más espacio: esas dos rutas
// usan su propio límite en restaurante.js (solo para el dueño ya autenticado).
const jsonNormal = express.json();
app.use((req, res, next) => (/^\/mi-panel\/[^/]+\/restaurante\/(leer-menu|importar|categoria-foto|producto\/[^/]+\/foto)$/.test(req.path) ? next() : jsonNormal(req, res, next)));

// Nombres internos de JavaScript ("__proto__", "constructor"...) nunca son una
// tarjeta ni un negocio: si llegan en la dirección, no existe.
const nombreReservado = (x) => String(x) in Object.prototype;
app.use((req, res, next) => {
  const partes = req.path.split("/").map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  if (partes.some((p) => p && nombreReservado(p))) return res.status(404).send("Página no encontrada.");
  next();
});
// Los formularios de estas páginas solo llevan texto. Si alguien manda listas u
// objetos ("email[]=x"), se descartan: guardados, dañarían la entrada de todos.
const FORMULARIOS_SOLO_TEXTO = /^\/+(?:(?:editar|codigos|activar|mis-negocios|restablecer-clave|cliente|cuenta|pedido|admin|registro|suscripcion|entrega)(?:\/|$)|mi-panel\/[^/]+\/(?:editar|clave|configuracion|tarjeta)(?:\/|$))/i;
app.use((req, res, next) => {
  if (req.query.key !== undefined && typeof req.query.key !== "string") delete req.query.key;
  let ruta = req.path;
  try { ruta = decodeURIComponent(ruta); } catch { /* Express responde 400 */ }
  if (req.method === "POST" && FORMULARIOS_SOLO_TEXTO.test(ruta)) {
    const limpio = {};
    if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
      for (const [k, v] of Object.entries(req.body)) {
        if (nombreReservado(k) || v == null || typeof v === "object") continue;
        limpio[k] = String(v);
      }
    }
    req.body = limpio;
  }
  next();
});

// ---------- Protección contra CSRF (envíos desde sitios ajenos) ----------
// 1) Todo envío (POST) debe venir de una página de Tapin: se revisa el
//    encabezado Origin (o Referer si no hay Origin).
// 2) Si el envío lleva alguna sesión de Tapin (dueño, equipo, cliente o
//    administrador), además debe traer el código anti-CSRF que Tapin pone en
//    sus propias páginas. Ese código sale de una cookie aleatoria
//    "__Host-tapin_csrf" (que ningún subdominio puede escribir) firmada con
//    una clave del servidor; otro sitio no puede leerla ni adivinarla.
// Los avisos de pago (webhooks) llegan de servidor a servidor, sin cookies:
// se dejan pasar y siguen validando su propia firma como antes.
const CSRF_COOKIE = "__Host-tapin_csrf";
const CSRF_CAMPO = "_csrf";
const CSRF_ENCABEZADO = "x-csrf-token";
const CSRF_SIN_REVISION = /^\/webhook\/(wompi|wompi\/restaurante\/[^/]+|redeban\/restaurante\/[^/]+)\/?$/;
const METODOS_SEGUROS = new Set(["GET", "HEAD", "OPTIONS"]);
let csrfClave = null;
function claveCsrf() {
  if (!csrfClave) {
    const base = process.env.CSRF_SECRET || process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_KEY || crypto.randomBytes(32).toString("hex");
    csrfClave = crypto.createHmac("sha256", base).update("tapin-csrf-v1").digest();
  }
  return csrfClave;
}
function tokenCsrf(semilla) {
  return crypto.createHmac("sha256", claveCsrf()).update(String(semilla)).digest("hex");
}
function tokenCsrfValido(semilla, token) {
  if (!semilla || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return false;
  const a = Buffer.from(token, "hex");
  const b = Buffer.from(tokenCsrf(semilla), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function cookiesDeSesionTapin(req) {
  const nombres = String(req.headers.cookie || "").split(";").map((p) => p.trim().split("=")[0]);
  return nombres.some((n) => n === "tapin_admin_sesion" || n === "tapin_sesion" || n.startsWith("tapin_sesion_") || n.startsWith("tapin_eq_"));
}
function esLocal(host) {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(host || "").toLowerCase());
}
// ¿La dirección de origen (Origin o Referer) es de Tapin?
function origenDeTapin(req, valor) {
  let u;
  try { u = new URL(valor); } catch (_) { return false; }
  const host = u.host.toLowerCase();
  if (esLocal(host)) return esLocal(req.headers.host); // solo cuando se prueba en el propio computador
  if (u.protocol !== "https:") return false;
  return direccionesPermitidas().has(host);
}
function rechazarCsrf(req, res, motivo) {
  console.warn(`[csrf] envío rechazado (${motivo}): ${req.method} ${req.path}`);
  const quiereJson = /json/.test(req.get("accept") || "") || /json/.test(req.get("content-type") || "") || (req.get("sec-fetch-mode") && req.get("sec-fetch-mode") !== "navigate");
  res.status(403);
  if (quiereJson) return res.json({ ok: false, error: "No se pudo verificar que el envío venga de Tapin. Recarga la página e intenta de nuevo." });
  return res.send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Envío no válido</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#14261d"><h1 style="font-size:1.3rem">No pudimos verificar este envío</h1><p>Por seguridad, Tapin solo acepta formularios enviados desde sus propias páginas. Vuelve atrás, recarga la página y envíalo de nuevo.</p><p><a href="/">Ir a Tapin</a></p></body></html>`);
}
app.use((req, res, next) => {
  req.csrfSemilla = leerCookies(req)[CSRF_COOKIE] || "";
  if (METODOS_SEGUROS.has(req.method) || CSRF_SIN_REVISION.test(req.path)) return next();
  // 1) Origen del envío. Las páginas del restaurante usan
  //    "Referrer-Policy: no-referrer" (para que las claves no salgan en el
  //    Referer); con eso el navegador manda "Origin: null" y no manda Referer.
  //    En ese caso decide Sec-Fetch-Site, que lo pone el navegador y ninguna
  //    página puede cambiar. Si tampoco viene (navegador muy viejo), se exige
  //    el código anti-CSRF aunque no haya sesión.
  const origen = req.get("origin");
  const referer = req.get("referer");
  const sitio = req.get("sec-fetch-site");
  let exigirCodigo = cookiesDeSesionTapin(req);
  if (origen && origen !== "null") {
    if (!origenDeTapin(req, origen)) return rechazarCsrf(req, res, "origen ajeno");
  } else if (referer) {
    if (!origenDeTapin(req, referer)) return rechazarCsrf(req, res, "referer ajeno");
  } else if (sitio) {
    if (sitio !== "same-origin" && sitio !== "none") return rechazarCsrf(req, res, "sitio ajeno");
  } else if (origen === "null") {
    exigirCodigo = true;
  }
  // 2) Código anti-CSRF si el envío lleva una sesión de Tapin.
  const enCuerpo = req.body && typeof req.body === "object" ? req.body[CSRF_CAMPO] : undefined;
  if (enCuerpo !== undefined) delete req.body[CSRF_CAMPO]; // la lógica de cada ruta no lo ve
  if (exigirCodigo) {
    const token = req.get(CSRF_ENCABEZADO) || (typeof enCuerpo === "string" ? enCuerpo : "");
    if (!tokenCsrfValido(req.csrfSemilla, token)) return rechazarCsrf(req, res, "sin código válido");
  }
  next();
});
// Pone el código en las páginas de Tapin: en cada formulario POST propio y en
// los envíos con fetch() de la misma página.
function formularioPropio(etiqueta) {
  const m = etiqueta.match(/\saction\s*=\s*(["'])(.*?)\1/i) || etiqueta.match(/\saction\s*=\s*([^\s>]+)/i);
  const destino = m ? (m[2] !== undefined ? m[2] : m[1]).trim() : "";
  if (!destino || (destino.startsWith("/") && !destino.startsWith("//")) || destino.startsWith("?") || destino.startsWith("#")) return true;
  try {
    const u = new URL(destino);
    return u.protocol === "https:" && direccionesPermitidas().has(u.host.toLowerCase());
  } catch (_) { return false; }
}
function scriptCsrf(token) {
  return `<script>(function(){var t=${JSON.stringify(token)};var f=window.fetch;if(f){window.fetch=function(i,o){try{var u=new URL(typeof i==="string"?i:(i&&i.url)||String(i),location.href);var m=String((o&&o.method)||(i&&i.method)||"GET").toUpperCase();if(u.origin===location.origin&&m!=="GET"&&m!=="HEAD"){o=Object.assign({},o||{});var h=new Headers(o.headers||(typeof Request!=="undefined"&&i instanceof Request?i.headers:undefined));h.set("X-CSRF-Token",t);o.headers=h;}}catch(e){}return f.call(this,i,o);};}document.addEventListener("submit",function(e){var fm=e.target;try{if(!fm||String(fm.method).toLowerCase()!=="post")return;if(new URL(fm.action,location.href).origin!==location.origin)return;if(!fm.querySelector('input[name="${CSRF_CAMPO}"]')){var x=document.createElement("input");x.type="hidden";x.name="${CSRF_CAMPO}";x.value=t;fm.appendChild(x);}}catch(e){}},true);})();</script>`;
}
app.use((req, res, next) => {
  const enviar = res.send.bind(res);
  res.send = (contenido) => {
    if (typeof contenido === "string" && /<\/body>/i.test(contenido) && !res.headersSent) {
      if (!req.csrfSemilla) {
        req.csrfSemilla = crypto.randomBytes(32).toString("hex");
        res.append("Set-Cookie", `${CSRF_COOKIE}=${req.csrfSemilla}; Path=/; HttpOnly; Secure; SameSite=Lax`);
      }
      const token = tokenCsrf(req.csrfSemilla);
      const oculto = `<input type="hidden" name="${CSRF_CAMPO}" value="${token}">`;
      contenido = contenido.replace(/<form\b[^>]*>/gi, (etiqueta) =>
        /\smethod\s*=\s*["']?post\b/i.test(etiqueta) && formularioPropio(etiqueta) ? etiqueta + oculto : etiqueta
      );
      const script = scriptCsrf(token);
      contenido = /<head\b[^>]*>/i.test(contenido)
        ? contenido.replace(/<head\b[^>]*>/i, (h) => h + script)
        : contenido.replace(/<body\b[^>]*>/i, (b) => b + script);
    }
    return enviar(contenido);
  };
  next();
});

// Servicio de pruebas aparte: solo se activa con esta variable, que NO debe
// existir en el servicio real. Va antes que todas las rutas y que DATA_DIR.
if (process.env.TAPIN_SOLO_PRUEBAS === "si") require("./pruebas")(app);

// ---------- Las claves no viajan en la dirección de la página ----------
// Antes, la clave del negocio (y la de administrador) iba en cada enlace
// (?key=...), y quedaba en el historial, en los registros y en capturas.
// Ahora: 1) si alguien abre una página con ?key= válida, se cambia por una
// sesión (cookie) y se quita de la dirección; 2) sin ?key=, se usa la sesión;
// 3) la clave de la sesión se borra de todo lo que el servidor envía.
function segmentosDeRuta(ruta) {
  return ruta.split("/").filter(Boolean).slice(0, 3).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
}
function rutaDecodificada(ruta) {
  try { return decodeURIComponent(ruta); } catch { return ruta; }
}
function esNavegacion(req) {
  const modo = req.get("sec-fetch-mode");
  if (modo) return modo === "navigate";
  return /text\/html/.test(req.get("accept") || "");
}
function quitarSecretos(texto, secretos) {
  for (const v of secretos) {
    for (const forma of new Set([v, encodeURIComponent(v), escaparHtml(v)])) texto = texto.split(forma).join("");
  }
  return texto;
}
// Enlaces que HACEN algo (cobrar, mandar correos, agregar tarjeta...). Si se
// abren desde otro sitio (un enlace trampa), la sesión guardada no vale: hay
// que entrar desde Tapin o escribir la clave.
// ¿De quién es la clave que vino en la dirección? 20 equivocadas en 15 minutos
// desde una conexión la dejan en pausa; las equivocadas de un negocio también
// suman a la pausa de ese negocio (fallosPorNegocio), aunque lleguen de muchas
// conexiones. Los enlaces temporales (tok_) son al azar y no se cuentan.
const clavesMalasPorIP = new Map();
function quienEsClave(req, key) {
  const ahora = Date.now();
  const temporal = key.startsWith("tok_");
  for (const [ip, f] of clavesMalasPorIP) if (f.hasta < ahora) clavesMalasPorIP.delete(ip);
  const f = clavesMalasPorIP.get(req.ip);
  if (!temporal && f && f.n >= 20) return { pausa: true };
  if (esClaveAdmin(key)) return { admin: true };
  let conocido = null;
  for (const s of segmentosDeRuta(req.path)) {
    const negocio = obtenerNegocio(s);
    if (!negocio) continue;
    if (!temporal && negocioBloqueado(s)) return { pausa: true };
    if (claveNegocioValida(negocio, s, key)) return { slug: s };
    if (negocio.claveSoloLectura && key === negocio.claveSoloLectura) return {};
    conocido = conocido || { s, negocio };
  }
  if (temporal) return {};
  clavesMalasPorIP.set(req.ip, { n: (f ? f.n : 0) + 1, hasta: ahora + 15 * 60 * 1000 });
  if (!conocido) anotarFalloAdmin(req);
  // El panel y los pedidos ya cuentan sus propios fallos: aquí no se repiten.
  else if (!/^\/+mi-panel\/[^/]+(\/restaurante(\/.*)?)?\/*$/i.test(rutaDecodificada(req.path))) anotarFalloClave(conocido.s, conocido.negocio);
  return {};
}
// Intentos fallidos contra la clave de administrador: quedan en la auditoría y,
// con 5 en una hora, llega un aviso al correo del administrador (máx. 1 cada 6 h).
const fallosAdmin = { n: 0, desde: 0, avisado: 0 };
function anotarFalloAdmin(req) {
  const ahora = Date.now();
  if (ahora - fallosAdmin.desde > 60 * 60 * 1000) { fallosAdmin.n = 0; fallosAdmin.desde = ahora; }
  fallosAdmin.n++;
  if (fallosAdmin.n <= 20) registrarAuditoriaGlobal("clave_admin_equivocada", "Alguien escribió mal la clave de administrador", req);
  const destino = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  if (fallosAdmin.n !== 5 || !destino || ahora - fallosAdmin.avisado < 6 * 60 * 60 * 1000) return;
  fallosAdmin.avisado = ahora;
  enviarEmail(destino, "Aviso de seguridad: intentos de entrar como administrador — Tapin",
    `<p>En la última hora hubo <b>5 intentos con una clave equivocada</b> en el acceso de administrador de Tapin. La última conexión fue ${escaparHtml(req.ip)}.</p>
     <p>Si fuiste tú, no pasa nada. Si no, cambia ADMIN_KEY en Render. El detalle queda en la página de auditoría.</p>`).catch(() => {});
}
const ACCIONES_POR_ENLACE = /^\/+(enviar-reportes-mensuales|verificar-links-google|enviar-resumenes-quejas|avisar-vencimiento-anual|cobrar-suscripciones|test-email|respaldo|respaldo-correo|notificar\/[^/]+|export\/[^/]+|mi-panel\/[^/]+\/agregar-tarjeta)\/*$/i;
app.use((req, res, next) => {
  const key = typeof req.query.key === "string" ? req.query.key : "";
  // La clave que de verdad vino en la dirección (antes de usar la sesión).
  req.claveEscrita = key;
  const sitio = req.get("sec-fetch-site");
  if ((sitio === "cross-site" || sitio === "same-site") && ACCIONES_POR_ENLACE.test(rutaDecodificada(req.path))) req.sinSesionCookie = true;
  // 0) Claves escritas a mano: se cuentan las equivocadas, en cualquier página.
  const dueno = key ? quienEsClave(req, key) : null;
  if (dueno && dueno.pausa) {
    return res.status(429).send("Por seguridad, hay una pausa de 15 minutos por muchos intentos con clave equivocada.");
  }
  // 1) Página abierta con la clave en la dirección.
  if (key && req.method === "GET" && esNavegacion(req)) {
    let valida = false;
    if (dueno.admin) {
      iniciarSesionAdmin(res);
      registrarAuditoriaGlobal("entrar_admin", "Entró al panel de administrador con un enlace con clave", req);
      valida = true;
    } else if (dueno.slug) {
      ponerCookieSesion(res, dueno.slug, key);
      valida = true;
    }
    if (valida) {
      const u = new URL(req.originalUrl, "http://tapin.local");
      u.searchParams.delete("key");
      res.setHeader("Cache-Control", "no-store");
      return res.redirect(303, u.pathname + u.search);
    }
    return next();
  }
  // 2) Sin clave en la dirección: se usa la sesión guardada.
  const secretos = [];
  if (!key && !req.sinSesionCookie) {
    const cookies = leerCookies(req);
    for (const s of segmentosDeRuta(req.path)) {
      const c = cookies[`tapin_sesion_${s}`];
      if (!c) continue;
      req.query.key = c;
      secretos.push(c);
      // Cookies viejas guardaban la clave misma: se cambian por una sesión.
      if (!c.startsWith("tok_")) {
        const negocio = obtenerNegocio(s);
        if (negocio && claveNegocioValida(negocio, s, c)) ponerCookieSesion(res, s);
      }
      break;
    }
    if (!secretos.length && adminSesionValida(req)) req.query.key = ADMIN_KEY;
  }
  if (adminSesionValida(req)) secretos.push(ADMIN_KEY);
  // 3) Lo que se envía nunca lleva esas claves.
  const utiles = secretos.filter((v) => v && v.length >= 6);
  if (utiles.length) {
    const enviar = res.send.bind(res);
    res.send = (x) => enviar(typeof x === "string" ? quitarSecretos(x, utiles) : x);
    const ubicar = res.location.bind(res);
    res.location = (u) => ubicar(typeof u === "string" ? quitarSecretos(u, utiles) : u);
  }
  next();
});

// Selector de tema disponible en todas las páginas HTML. Solo cambia la
// apariencia y recuerda la preferencia en el navegador; no altera datos,
// sesiones, rutas ni la lógica de negocio.
// Negocios de la portada: cada uno abre su ejemplo en /demo-menu.
const NEGOCIOS_PORTADA = [
  ["tienda", "Tienda", '<path d="M7 19v21h34V19"/><path d="M9 8h30l4 11a6 6 0 0 1-12.6 0 6.4 6.4 0 0 1-12.8 0A6 6 0 0 1 5 19L9 8z"/><path d="M19 40V29h10v11"/>'],
  ["restaurante", "Restaurante", '<path d="M11 7v11a5 5 0 0 0 10 0V7M16 7v34"/><path d="M34 27v14M34 27c-5-2-5-18 0-20z"/>'],
  ["hotel", "Hotel", '<path d="M5 39V13M5 33h38v6M43 33v-5a7 7 0 0 0-7-7H21v12"/><circle cx="13" cy="25" r="4"/>'],
  ["bar", "Bar", '<path d="M8 9h32L24 27 8 9zM24 27v14M15 41h18M14.500 16h19"/>'],
  ["otro", "Otro negocio", '<path d="M9 16h30l3 25H6l3-25z"/><path d="M16 21v-6a8 8 0 0 1 16 0v6"/>'],
];

const BANNER_COOKIES = `
  <div id="tapin-cookies" style="position:fixed;left:12px;right:12px;bottom:12px;z-index:100000;max-width:720px;margin:0 auto;background:#0d432b;color:#fff;border-radius:14px;padding:14px 16px;box-shadow:0 12px 30px rgba(0,0,0,.35);font-family:'Inter',-apple-system,Arial,sans-serif;display:none;">
    <div style="font-size:.9rem;line-height:1.5;">Usamos cookies necesarias para que Tapin funcione (tu sesion y tus preferencias). Puedes aceptar todas o solo las necesarias. <a href="/cookies" style="color:#8be0b0;">Mas informacion</a>.</div>
    <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap;">
      <button type="button" onclick="tapinCookies('todas')" style="flex:1;min-width:140px;background:#18b45c;color:#fff;border:0;border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer;">Aceptar todas</button>
      <button type="button" onclick="tapinCookies('necesarias')" style="flex:1;min-width:140px;background:transparent;color:#fff;border:1px solid rgba(255,255,255,.5);border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer;">Solo necesarias</button>
    </div>
  </div>
  <script>
    (function(){
      function set(v){try{localStorage.setItem('tapin_cookies',v);document.cookie='tapin_cookies='+v+';path=/;max-age=31536000;samesite=lax';}catch(e){}}
      window.tapinCookies=function(v){set(v);var b=document.getElementById('tapin-cookies');if(b)b.style.display='none';};
      try{var ya=localStorage.getItem('tapin_cookies')||(document.cookie.match(/tapin_cookies=([^;]+)/)||[])[1];var el=document.getElementById('tapin-cookies');if(el&&!ya)el.style.display='block';}catch(e){}
    })();
  </script>
`;
const CONTROL_TEMA_GLOBAL = `
  <style>
    #tapin-theme-toggle{position:fixed;right:16px;bottom:16px;z-index:99999;width:48px;height:48px;border:1px solid rgba(255,255,255,.45);border-radius:50%;padding:0;background:#0d432b;color:#fff;font:700 21px/1 'Segoe UI Emoji','Segoe UI',sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.28);cursor:pointer;display:flex;align-items:center;justify-content:center;}
    #tapin-theme-toggle:hover{transform:translateY(-2px);box-shadow:0 12px 28px rgba(0,0,0,.34);}
    body .tabla-pro th:first-child,body .tabla-pro td:first-child{text-align:center!important;}
    body .tabla-pro td{padding-top:12px!important;padding-bottom:12px!important;}
    body .precios-grid{align-items:stretch!important;}
    body .precios-grid>.precio-card{display:flex!important;flex-direction:column!important;height:auto!important;}
    body .precios-grid>.precio-card>.tabla-precios{flex:1;}
    body .tabla-pro tr:not(:first-child):hover td{filter:brightness(.97);}
    body .tabla-pro tr.fila-empresa td{background:#fbf1d8!important;color:#624a08!important;font-weight:800!important;border-top:2px solid #e8ad32!important;}
    html.tapin-dark{color-scheme:dark;--ink:#f4faf6;--forest:#438b67;--forest2:#256448;--cream:#071f16;--paper:#1b5139;--muted:#d0e0d6;--line:#5c8a70;--gold:#e8ad32;--gold2:#f7d77d;}
    html.tapin-dark body{background:#071f16!important;color:#f4faf6!important;}
    html.tapin-dark body :is(.site-header,.box,.card,.seccion,.form-card,.chart-card,.metric,.plan,.flujo,.precio-card,.nota,.tarjeta-info,.reco,.faq-item,table){background:#1b5139!important;color:#f4faf6!important;border:1px solid #5c8a70!important;box-shadow:0 14px 30px rgba(0,0,0,.34);}
    html.tapin-dark body :is(.paso,.chart-card .reco,.form-card input,.form-card select,.form-card textarea){background:#0f3525!important;border-color:#46745b!important;box-shadow:0 7px 16px rgba(0,0,0,.2);}
    html.tapin-dark body :is(h1,h2,h3,h4,.card-titulo,.seccion-titulo,.titulo-pagina){color:#f4faf6!important;}
    html.tapin-dark body :is(p,.nota,.subtitulo,.seccion-sub,.flujo-descripcion,.paso p,.acceso p,td,th,label,.metric-lbl){color:#c2d1c7!important;}
    html.tapin-dark body :is(input,select,textarea){background:#0d2b1e!important;color:#f4faf6!important;border-color:#668f78!important;}
    html.tapin-dark body :is(input,textarea)::placeholder{color:#8fa598!important;}
    html.tapin-dark body :is(td,th){background:#1b5139!important;}
    html.tapin-dark body .tabla-precios tr:nth-child(even) td{background:#103625!important;}
    html.tapin-dark body .tabla-precios tr:last-child td{background:#2a684a!important;color:#fff!important;}
    html.tapin-dark body .tabla-pro tr.fila-empresa td{background:#f3efe3!important;color:#163a2a!important;border-top-color:#e8ad32!important;}
    html.tapin-dark body .paso-num{background:#294637!important;color:#fff!important;}
    html.tapin-dark body .metric-num{background:transparent!important;color:#fff!important;box-shadow:none!important;}
    html.tapin-dark body :is(.check,.eyebrow){color:#ffdc7a!important;}
    html.tapin-dark body :is(.topbar,.site-order){background:#0b2a1d!important;color:#fff!important;}
    html.tapin-dark body .hero{background:linear-gradient(145deg,#347e5b 0%,#286f4f 48%,#205b41 100%)!important;color:#fff!important;}
    html.tapin-dark body :is(.hero,.topbar,.site-order) *{color:#fff!important;}
    html.tapin-dark body :is(.hero-cta-main,.plan-anual,.plan-anual-badge,.plan-badge,.acceso-badge){background:#f0b83e!important;color:#062e1e!important;}
    html.tapin-dark body :is(.hero-cta-main,.plan-anual,.plan-anual-badge,.plan-badge,.acceso-badge) *{color:#062e1e!important;}
    html.tapin-dark body .paso-pro-badge{background:#2f7655!important;color:#fff!important;}
    html.tapin-dark body .acceso{border:1px solid #6b957e!important;box-shadow:0 14px 30px rgba(0,0,0,.34);}
    html.tapin-dark body .acceso-1{background:linear-gradient(135deg,#0d3b29,#236346)!important;color:#fff!important;}
    html.tapin-dark body .acceso-3{background:#dbe8df!important;color:#0b3424!important;border-color:#a9c2b3!important;}
    html.tapin-dark body .acceso-3 :is(h3,p,span,div){color:#0b3424!important;}
    html.tapin-dark body .acceso-4{background:linear-gradient(135deg,#ffdc7a,#f0b83e)!important;color:#062e1e!important;}
    html.tapin-dark body .acceso-4 :is(h3,p,span){color:#062e1e!important;}
    html.tapin-dark body .flujo-pro{background:linear-gradient(135deg,#1b5139,#46391e)!important;border:2px solid #e8ad32!important;}
    html.tapin-dark body :is(.site-brand,.logo,.topbar>div:first-child) svg [fill]{fill:#fff!important;}
    html.tapin-dark body :is(.site-brand,.logo,.topbar>div:first-child) svg [stroke]{stroke:#fff!important;}
    html.tapin-dark body .tarjeta-nfc{background:#fff!important;}
    html.tapin-dark body .tarjeta-nfc *{color:#062e1e!important;}
    html.tapin-dark body .tarjeta-google span:nth-child(1),html.tapin-dark body .tarjeta-google span:nth-child(4){color:#4285F4!important;}
    html.tapin-dark body .tarjeta-google span:nth-child(2),html.tapin-dark body .tarjeta-google span:nth-child(6){color:#EA4335!important;}
    html.tapin-dark body .tarjeta-google span:nth-child(3){color:#FBBC05!important;}
    html.tapin-dark body .tarjeta-google span:nth-child(5){color:#34A853!important;}
    html.tapin-dark body a{color:#ffdc7a;}
    html.tapin-dark body .google-login{background:#fff!important;color:#27312b!important;border-color:#d7ddd9!important;box-shadow:none!important;}
    html.tapin-dark body .google-login svg path{border-color:transparent!important;}
    html.tapin-dark #tapin-theme-toggle{background:#ffdc7a;color:#062e1e;border-color:#f0b83e;}
    html.tapin-dark body[data-tapin-page="admin"],html.tapin-dark body[data-tapin-page="negocio"]{background:#071f16!important;}
    html.tapin-dark body[data-tapin-page="admin"] :is(.content,.contenido),html.tapin-dark body[data-tapin-page="negocio"] :is(.content,.contenido){background:transparent!important;}
    html.tapin-dark body[data-tapin-page="admin"] :is(button[type="submit"],.btn),html.tapin-dark body[data-tapin-page="negocio"] :is(button[type="submit"],.btn){background:#f3efe3!important;color:#163a2a!important;border-color:#d8cfba!important;}
    html.tapin-dark body[data-tapin-page="admin"] :is(button[type="submit"],.btn) *,html.tapin-dark body[data-tapin-page="negocio"] :is(button[type="submit"],.btn) *{color:#163a2a!important;}
    html.tapin-dark body :is(.ver-clave,.icono-toggle){background:transparent!important;color:#d6e4db!important;border:none!important;box-shadow:none!important;transform:none!important;}
    html.tapin-dark body .ver-clave{position:absolute!important;right:4px!important;top:4px!important;bottom:4px!important;width:36px!important;height:auto!important;padding:0!important;margin:0!important;border-radius:7px!important;}
    html.tapin-dark body[data-tapin-page="admin"] .seccion,html.tapin-dark body[data-tapin-page="negocio"] .seccion{background:transparent!important;border:none!important;box-shadow:none!important;}
    html.tapin-dark body[data-tapin-page="admin"] :is(.resumen-box,.negocio-card,.pais-card,.chart-card),html.tapin-dark body[data-tapin-page="negocio"] :is(.resumen-box,.negocio-card,.chart-card){background:#123a29!important;color:#f4faf6!important;border:1px solid #4f7d64!important;box-shadow:0 8px 20px rgba(0,0,0,.22)!important;}
    html.tapin-dark body[data-tapin-page="admin"] :is(.resumen-num,.resumen-lbl,.card-total,.card-total span),html.tapin-dark body[data-tapin-page="negocio"] :is(.resumen-num,.resumen-lbl,.card-total,.card-total span){color:#f4faf6!important;}
    html.tapin-dark body :is(.spark-bar,.hora-barra){background:#62c28d!important;box-shadow:0 0 0 1px rgba(255,255,255,.08);}
    html.tapin-dark body[data-tapin-page="admin"] .sparkline>div>div:not(.spark-bar),html.tapin-dark body[data-tapin-page="negocio"] .sparkline>div>div:not(.spark-bar){color:#e6f1ea!important;}
    html.tapin-dark body[data-tapin-page="negocio"] :is(.tabla-actividad,table){border:1px solid #72a088!important;background:#0d3021!important;}
    html.tapin-dark body[data-tapin-page="negocio"] :is(.tabla-actividad,table) th{background:#164631!important;color:#fff!important;border-color:#72a088!important;}
    html.tapin-dark body[data-tapin-page="negocio"] :is(.tabla-actividad,table) td{background:#1b5139!important;color:#f4faf6!important;border-color:#72a088!important;}
    html.tapin-dark body[data-tapin-page="negocio"] :is(.tabla-actividad,table) tr:nth-child(even) td{background:#15442f!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .chart-card .tabla-actividad{background:transparent!important;border:none!important;border-radius:0!important;box-shadow:none!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .seccion-actividad{margin-top:38px!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .seccion-actividad>.card-titulo{margin-bottom:14px!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .chart-card :is(div,span,p){color:#dcebe1!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .chart-card :is(b,strong){color:#fff!important;}
    html.tapin-dark body[data-tapin-page="negocio"] :is(.btn-herramienta,.panel-acciones a),html.tapin-dark body[data-tapin-page="admin"] :is(.card-actions a,.btn-pais){background:#f3efe3!important;color:#163a2a!important;border:1px solid #d8cfba!important;box-shadow:0 5px 12px rgba(0,0,0,.18)!important;}
    html.tapin-dark body[data-tapin-page="negocio"] :is(.btn-herramienta,.panel-acciones a):hover,html.tapin-dark body[data-tapin-page="admin"] :is(.card-actions a,.btn-pais):hover{background:#fffaf0!important;color:#0b2f20!important;border-color:#e8ad32!important;}
    html.tapin-dark body[data-tapin-page="admin"] .sector-badge,html.tapin-dark body[data-tapin-page="negocio"] .sector-badge{color:#8ce3b2!important;}
    html.tapin-dark body[data-tapin-page="admin"] .ultimo-toque,html.tapin-dark body[data-tapin-page="negocio"] .ultimo-toque{color:#cfe1d6!important;}
    html.tapin-dark body[data-tapin-page="admin"] .ultimo-toque b,html.tapin-dark body[data-tapin-page="negocio"] .ultimo-toque b{color:#fff!important;}
    html.tapin-dark body[data-tapin-page="admin"] .card-ultimo{color:#cfe1d6!important;border-top-color:#72a088!important;}
    html.tapin-dark body[data-tapin-page="admin"] .card-ultimo b{color:#fff!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-dia.cal-vacio{color:#173b2b!important;background:#dedbcd!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-dia.cal-activo{color:#fff!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-dia.cal-nivel-1{background:#78d7a1!important;color:#092719!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-dia.cal-nivel-2{background:#4caf78!important;color:#092719!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-dia.cal-nivel-3{background:#34875d!important;color:#fff!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-dia.cal-nivel-4{background:#174f36!important;color:#fff!important;}
    html.tapin-dark body[data-tapin-page="negocio"] .cal-leyenda{color:#cfe1d6!important;}
    html.tapin-dark body[data-tapin-page="descubre"] #mapa *{border-color:initial!important;}
    html.tapin-dark body[data-tapin-page="descubre"] :is(.chip-cat,.leyenda,.vacio,.leaflet-popup-content-wrapper,.leaflet-popup-tip,.leaflet-control-zoom a,.leaflet-control-attribution){background:#17432f!important;color:#f4faf6!important;border-color:#5c8a70!important;}
    html.tapin-dark body[data-tapin-page="descubre"] :is(.chip-cat,.leyenda,.vacio,.leaflet-popup-content-wrapper,.leaflet-control-zoom a,.leaflet-control-attribution) *{color:#f4faf6!important;}
    html.tapin-dark body[data-tapin-page="descubre"] .chip-cat.activo{background:#e8ad32!important;color:#062e1e!important;border-color:#f7d77d!important;}
    html.tapin-dark body[data-tapin-page="descubre"] .chip-cat.activo *{color:#062e1e!important;}
    html.tapin-dark body[data-tapin-page="descubre"] :is(.popup-link,.popup-fav.activo){background:#e8ad32!important;color:#062e1e!important;}
  </style>
  <button id="tapin-theme-toggle" type="button" aria-label="Activar tema oscuro" title="Activar tema oscuro">🌙</button>
  <script>
    (() => {
      const raiz = document.documentElement;
      const boton = document.getElementById("tapin-theme-toggle");
      let oscuro = false;
      try { oscuro = localStorage.getItem("tapin-tema") === "oscuro"; } catch (_) {}
      const aplicar = () => {
        raiz.classList.toggle("tapin-dark", oscuro);
        boton.textContent = oscuro ? "☀️" : "🌙";
        const descripcion = oscuro ? "Activar tema claro" : "Activar tema oscuro";
        boton.setAttribute("aria-label", descripcion);
        boton.setAttribute("title", descripcion);
      };
      aplicar();
      boton.addEventListener("click", () => {
        oscuro = !oscuro;
        aplicar();
        try { localStorage.setItem("tapin-tema", oscuro ? "oscuro" : "claro"); } catch (_) {}
      });
    })();
  </script>`;

app.use((req, res, next) => {
  const enviar = res.send.bind(res);
  res.send = (contenido) => {
    if (typeof contenido === "string" && /<\/body>/i.test(contenido) && !contenido.includes('id="tapin-theme-toggle"')) {
      let pagina = "general";
      if (req.path === "/") pagina = "principal";
      else if (req.path === "/descubre") pagina = "descubre";
      else if (/^\/(mi-panel|mis-negocios)(\/|$)/.test(req.path) || /^\/editar\/[^/]+/.test(req.path)) pagina = "negocio";
      else if (/^\/(admin|stats|editar|codigos|auditoria|respaldo)(\/|$)/.test(req.path)) pagina = "admin";
      contenido = contenido.replace(/<body([^>]*)>/i, `<body$1 data-tapin-page="${pagina}">`);
      contenido = contenido.replace(/<\/body>/i, `${CONTROL_TEMA_GLOBAL}${BANNER_COOKIES}</body>`);
    }
    return enviar(contenido);
  };
  next();
});

// tapin.page se redirige automáticamente a tapincol.com (el dominio nuevo y
// principal de aquí en adelante) — así las tarjetas físicas grabadas con
// tapin.page siguen funcionando para siempre, y todo el tráfico nuevo, SEO
// y enlaces se consolidan en tapincol.com. Redirect 301 (permanente) — es
// la señal correcta para que Google entienda que el sitio se mudó y
// traslade el posicionamiento acumulado al dominio nuevo.
app.use((req, res, next) => {
  const host = (req.get("host") || "").toLowerCase();
  if (host === "tapin.page" || host === "www.tapin.page") {
    return res.redirect(301, `https://tapincol.com${req.originalUrl}`);
  }
  next();
});

const PORT = process.env.PORT || 3000;

// ---------- IMPORTANTE: almacenamiento persistente ----------
// Todos los archivos .json que usa este backend como "base de datos" (toques,
// negocios activados, clientes, pedidos) se guardan en DATA_DIR. Por defecto
// apunta a la misma carpeta del código (__dirname), lo cual funciona bien en
// tu computador — PERO en Render, la carpeta del código se reconstruye desde
// cero cada vez que subes código nuevo, así que cualquier archivo guardado ahí
// se BORRA en cada redeploy.
//
// Para que los datos sobrevivan entre redeploys en Render, crea un "Persistent
// Disk" en tu servicio (Settings → Disks → Add Disk), móntalo por ejemplo en
// /var/data, y agrega la variable de entorno DATA_DIR=/var/data. A partir de
// ahí, todo lo que se guarde (negocios, planes, clientes, pedidos) sobrevive
// sin importar cuántas veces redespliegues.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(DATA_DIR, "data.json");
// Lo que el administrador debe ver antes de vender: si los datos sobreviven a una
// actualización y si los correos salen. Solo dice sí o no, nunca muestra claves.
function estadoServidor() {
  const enRender = !!process.env.RENDER;
  return [
    { ok: !enRender || (!!process.env.DATA_DIR && !path.resolve(DATA_DIR).startsWith(path.resolve(__dirname))), si: "Los datos se guardan en el disco permanente.", no: "Los datos NO están en un disco permanente: se borran con cada actualización. Pon DATA_DIR=/var/data en Render." },
    { ok: !!(process.env.SENDGRID_API_KEY || (process.env.EMAIL_USER && process.env.EMAIL_PASS)), si: "El envío de correos está configurado.", no: "No hay envío de correos: no salen facturas, avisos ni reportes. Configura SendGrid o EMAIL_USER/EMAIL_PASS." },
    { ok: (process.env.PAGOS_CLAVE || "").length >= 32, si: "La clave para guardar los datos de cobro está puesta.", no: "Falta PAGOS_CLAVE (32 caracteres o más) para guardar seguras las llaves de cobro de los negocios." },
  ];
}
for (const x of estadoServidor()) if (!x.ok) console.warn("[AVISO] " + x.no);

// ---------- Envío de correos (alertas, reportes mensuales, etc.) ----------
// Funciona con cualquier SMTP. Para Gmail: activa verificación en 2 pasos en la
// cuenta y genera una "contraseña de aplicación" (myaccount.google.com/apppasswords),
// esa es la que va en EMAIL_PASS (NO tu contraseña normal de Gmail).
// Variables de entorno necesarias en Render: EMAIL_USER, EMAIL_PASS.
let transportadorEmail = null;
function obtenerTransportador() {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) return null;
  if (!transportadorEmail) {
    const puerto = parseInt(process.env.EMAIL_PORT, 10) || 465;
    transportadorEmail = nodemailer.createTransport({
      host: process.env.EMAIL_HOST || "smtp.gmail.com",
      port: puerto,
      // BUG CORREGIDO: antes esto era siempre "true", lo cual rompe la conexión
      // si alguien configura EMAIL_PORT=587 (Gmail con STARTTLS en vez de SSL directo).
      // El puerto 465 usa SSL directo (secure:true); el 587 usa STARTTLS (secure:false).
      secure: puerto === 465,
      connectionTimeout: 10000, // 10s — si Render bloquea el puerto saliente, falla rápido en vez de colgarse
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
    });
  }
  return transportadorEmail;
}

async function enviarEmail(destinatario, asunto, html, adjuntos = []) {
  if (!destinatario) {
    console.log(`[email no enviado — falta destinatario] asunto: ${asunto}`);
    return { ok: false, motivo: "El negocio no tiene 'email' configurado." };
  }

  // Si hay SENDGRID_API_KEY configurada, se usa esa primero — mejor
  // entregabilidad (menos probabilidad de caer en spam) que el SMTP básico.
  // Si no está configurada, cae solo al método anterior (Gmail/SMTP), sin
  // romper nada de lo que ya funcionaba.
  if (process.env.SENDGRID_API_KEY) {
    try {
      const attachments = adjuntos.map((a) => ({
        filename: a.filename,
        content: Buffer.isBuffer(a.content) ? a.content.toString("base64") : Buffer.from(a.content).toString("base64"),
        type: a.filename.endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
        disposition: "attachment",
      }));
      const resp = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: destinatario }] }],
          from: { email: process.env.SENDGRID_FROM || process.env.EMAIL_USER, name: "Tapin" },
          subject: asunto,
          content: [{ type: "text/html", value: html }],
          ...(attachments.length ? { attachments } : {}),
        }),
      });
      if (resp.ok || resp.status === 202) {
        console.log(`[email enviado con SendGrid] a ${destinatario} — "${asunto}"`);
        return { ok: true };
      }
      const errorTexto = await resp.text();
      console.error(`[error SendGrid] a ${destinatario}:`, resp.status, errorTexto);
      // sigue abajo e intenta con SMTP como respaldo, en vez de fallar directo
    } catch (err) {
      console.error("[error SendGrid — intentando SMTP como respaldo]:", err.message);
    }
  }

  const transportador = obtenerTransportador();
  if (!transportador) {
    console.log(`[email no enviado — falta config] asunto: ${asunto}`);
    return { ok: false, motivo: "Falta EMAIL_USER/EMAIL_PASS o SENDGRID_API_KEY en el servidor." };
  }
  try {
    await transportador.sendMail({
      from: `"Tapin" <${process.env.EMAIL_USER}>`,
      to: destinatario,
      subject: asunto,
      html,
      attachments: adjuntos, // [{ filename, content }] — usado para adjuntar el PDF del reporte mensual
    });
    console.log(`[email enviado] a ${destinatario} — "${asunto}"`);
    return { ok: true };
  } catch (err) {
    // Log completo en la consola de Render para poder diagnosticar (antes solo
    // se veía "Error enviando email" sin detalle suficiente para saber la causa real).
    console.error(`[error enviando email] a ${destinatario} — "${asunto}":`, err.message, err.code || "");
    return { ok: false, motivo: err.message };
  }
}

// Llama a la API de Claude (Anthropic) para generar texto — se usa en el
// generador de contenido para redes y el análisis de patrones en quejas.
// Necesita ANTHROPIC_API_KEY en las variables de entorno de Render (se saca
// gratis con crédito inicial en console.anthropic.com). Si no está
// configurada, devuelve null y quien la llame debe manejar ese caso
// (mostrar el texto de plantilla de siempre, sin romper nada).
async function generarConIA(prompt, maxTokens = 300) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001", // rápido y barato, perfecto para textos cortos
        max_tokens: maxTokens,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    const data = await resp.json();
    const texto = data?.content?.find((b) => b.type === "text")?.text;
    return texto ? texto.trim() : null;
  } catch (err) {
    console.error("[generarConIA] Error:", err.message);
    return null;
  }
}

// Clave simple para proteger /stats, /historial y /export (cámbiala por la tuya)
const ADMIN_KEY = process.env.ADMIN_KEY || "cambia-esta-clave";
// En Render nunca se arranca con la clave de ejemplo.
if (process.env.RENDER && !process.env.ADMIN_KEY) {
  console.error("Falta ADMIN_KEY en Render: Tapin no arranca con la clave de ejemplo.");
  process.exit(1);
}
// Compara con la clave de administrador en tiempo constante.
function esClaveAdmin(valor) {
  if (typeof valor !== "string" || !valor) return false;
  const h = (v) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(h(valor), h(ADMIN_KEY));
}

// Zona horaria de Colombia para mostrar fecha/hora legibles
// Zonas horarias soportadas por país. Cada negocio guarda cuál le corresponde
// en su campo "zonaHoraria" — así los reportes muestran la hora local correcta
// sin importar en qué país esté el negocio.
const ZONAS_HORARIAS = {
  colombia: "America/Bogota",
  panama: "America/Panama",
  paraguay: "America/Asuncion",
  miami: "America/New_York", // Miami / Este de EE.UU.
};
const TIMEZONE_DEFAULT = ZONAS_HORARIAS.colombia;

function zonaDe(negocio) {
  return (negocio && ZONAS_HORARIAS[negocio.pais]) || TIMEZONE_DEFAULT;
}

// ---------- Marca Tapin ----------
// Logo de Tapin como vector real, trazado directamente del archivo de marca
// oficial (marca mixta) que Samuel subió, a resolución alta (945x945) — no
// una aproximación ni una reconstrucción con una tipografía parecida. Se ve
// nítido en cualquier tamaño y pantalla, y admite cualquier color.
const LOGO_ANCHO_VB = 1152.776120;
const LOGO_ALTO_VB = 434.961655;
const LOGO_PATH_DATA = `<path d="M504 4761 c-48 -29 -59 -69 -59 -211 1 -145 21 -211 72 -231 19 -8
188 -13 523 -16 436 -4 499 -7 530 -21 53 -26 63 -56 53 -165 -5 -50 -9 -659
-8 -1352 0 -1198 1 -1262 18 -1293 27 -49 63 -59 227 -66 162 -7 200 1 234 47
l21 28 -3 1292 c-3 857 -7 1304 -14 1329 -6 20 -31 62 -57 94 -68 84 -67 82
-54 95 9 9 165 11 600 10 388 -1 598 2 619 9 58 19 64 41 64 220 0 172 -7 203
-52 234 -20 14 -163 16 -1353 16 -1284 0 -1331 -1 -1361 -19z"/>
<path d="M8938 4767 c-67 -19 -109 -56 -148 -128 -30 -57 -33 -70 -32 -148 0
-107 20 -158 78 -210 83 -73 199 -99 297 -65 59 20 129 96 151 162 25 77 31
171 13 214 -20 49 -101 135 -150 159 -49 25 -148 33 -209 16z"/>
<path d="M4010 3850 c-188 -20 -183 -18 -310 -73 -166 -71 -301 -172 -457
-342 -206 -224 -263 -367 -308 -765 -3 -30 -1 -98 5 -150 6 -52 15 -135 20
-185 9 -94 26 -140 123 -334 36 -72 63 -105 192 -238 162 -168 251 -235 403
-305 102 -47 170 -63 344 -83 246 -27 332 -19 538 52 149 52 189 73 269 145
41 36 63 48 87 48 41 0 52 -15 70 -92 17 -70 49 -112 98 -127 17 -6 94 -9 172
-8 153 3 188 13 200 61 11 44 -2 1255 -15 1371 -22 207 -57 304 -172 480 -64
100 -261 301 -353 362 -178 118 -467 205 -667 202 -41 -1 -148 -9 -239 -19z
m363 -449 c152 -28 231 -68 330 -168 100 -102 156 -178 205 -277 46 -92 55
-122 82 -273 25 -134 25 -155 -1 -267 -25 -106 -36 -130 -122 -263 -114 -175
-235 -266 -421 -313 -87 -22 -214 -25 -393 -11 -93 8 -109 13 -180 51 -219
117 -361 277 -415 465 -20 70 -22 103 -22 265 0 213 5 238 85 404 44 92 61
115 127 177 108 101 141 123 250 166 171 66 290 77 475 44z"/>
<path d="M10810 3859 c-84 -12 -128 -24 -215 -59 -44 -18 -100 -40 -125 -49
-25 -10 -81 -45 -125 -78 -44 -34 -89 -64 -101 -67 -38 -11 -55 14 -64 93 -12
113 -17 115 -201 119 -167 4 -184 -1 -216 -61 -17 -30 -18 -102 -21 -1142 -2
-610 -1 -1124 3 -1141 10 -58 41 -69 205 -72 164 -4 210 6 244 51 20 27 21 43
27 445 11 689 20 951 35 1022 21 92 97 246 147 298 49 51 208 143 287 167 72
22 311 32 377 16 57 -15 226 -125 276 -180 20 -22 52 -71 70 -108 19 -37 45
-88 58 -113 l24 -45 0 -730 c0 -687 1 -732 18 -763 29 -52 63 -61 229 -59 161
3 183 10 215 70 17 30 18 81 15 807 l-4 775 -62 150 c-35 83 -69 166 -76 185
-19 50 -90 147 -152 207 -104 100 -321 215 -478 253 -91 21 -278 26 -390 9z"/>
<path d="M6870 3846 c-102 -24 -245 -77 -320 -120 -41 -24 -85 -46 -98 -50
-23 -8 -147 -102 -210 -160 -19 -17 -70 -75 -114 -130 -62 -76 -95 -129 -143
-230 -72 -152 -95 -214 -95 -259 0 -18 -9 -104 -20 -191 -19 -150 -20 -222
-20 -1160 0 -933 1 -1003 18 -1035 34 -67 56 -75 216 -79 118 -4 150 -1 178
12 63 30 62 18 65 605 3 534 3 535 25 558 36 39 71 31 157 -35 25 -19 75 -48
111 -65 36 -16 88 -39 115 -52 28 -12 100 -38 160 -58 110 -35 111 -35 260
-31 161 4 203 10 335 48 248 71 280 83 328 123 26 22 88 67 138 101 118 79
219 204 322 397 83 156 102 220 127 421 17 136 17 147 1 250 -10 60 -24 147
-31 194 -16 102 -27 134 -93 267 -77 154 -215 330 -327 416 -172 132 -220 159
-390 217 l-160 55 -240 2 c-167 1 -257 -2 -295 -11z m377 -427 c164 -22 370
-130 459 -241 81 -101 159 -248 186 -353 34 -133 32 -294 -5 -430 -31 -111
-56 -160 -147 -287 -71 -100 -130 -145 -257 -198 -244 -102 -331 -116 -508
-81 -127 25 -183 49 -299 124 -88 58 -122 97 -229 258 -80 122 -92 172 -91
384 0 154 3 177 26 246 52 156 189 365 281 427 202 136 372 180 584 151z"/>
<path d="M8860 3833 c-25 -9 -52 -36 -62 -63 -6 -16 -11 -439 -13 -1140 -3
-1221 -6 -1162 57 -1200 29 -18 50 -20 186 -20 122 0 161 3 188 16 69 33 65
-46 62 1208 -3 1118 -3 1134 -23 1156 -37 42 -74 50 -232 49 -81 0 -155 -3
-163 -6z"/>`;

function logoSvg(color, height) {
  const ancho = Math.round(height * (LOGO_ANCHO_VB / LOGO_ALTO_VB));
  return `<svg width="${ancho}" height="${height}" viewBox="0 0 ${LOGO_ANCHO_VB} ${LOGO_ALTO_VB}" xmlns="http://www.w3.org/2000/svg" style="display:block;">
    <g transform="translate(-44.532706,477.996311) scale(0.100000,-0.100000)" fill="${color}" stroke="none">
      ${LOGO_PATH_DATA}
    </g>
  </svg>`;
}

// Paleta de marca (extraída del logo oficial de Tapin)
const MARCA = {
  verdeOscuro: "#0d432b",
  verde: "#146542",
  verdeClaro: "#edf1ed",
  crema: "#fbf6e9",
  texto: "#062e1e",
  textoSuave: "#50695b",
  borde: "#dedccc",
  rojo: "#C0392B",
  oro: "#9c6f1f",
};

// Estilos base compartidos por todas las páginas del panel — look "pro" consistente.
// Íconos de "mostrar/ocultar contraseña", reutilizados en los formularios de
// login/registro de cliente y en el acceso de administrador.
const ICONO_OJO_ABIERTO = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1 12C1 12 5 4 12 4C19 4 23 12 23 12C23 12 19 20 12 20C5 20 1 12 1 12Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="3.2" stroke="currentColor" stroke-width="1.8"/></svg>`;
const ICONO_OJO_CERRADO = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M3 3L21 21" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M10.6 5.2C11.05 5.1 11.51 5 12 5C19 5 23 12 23 12C23 12 21.8 14.2 19.6 16.1M6.9 6.9C3.7 8.9 1 12 1 12C1 12 5 19 12 19C13.6 19 15 18.6 16.2 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M9.9 9.9C9.34 10.46 9 11.19 9 12C9 13.66 10.34 15 12 15C12.81 15 13.54 14.66 14.1 14.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;

const ESTILO_BASE = `
  *{box-sizing:border-box;}
  @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Playfair+Display:ital,wght@0,600;0,700;1,600;1,700&display=swap');
  :root{--ink:#062e1e;--forest:#0d432b;--forest2:#146542;--cream:#fbf6e9;--paper:#fffefd;--muted:#50695b;--line:#dedccc;--gold:#e8a623;--gold2:#f3d576;}
  body{font-family:'DM Sans','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};color:${MARCA.texto};margin:0;min-height:100vh;line-height:1.5;}
  a{color:${MARCA.verde};}
  .topbar{background:linear-gradient(155deg,var(--forest2) 0%,var(--forest) 55%,#082c1c 100%);padding:20px max(24px,calc((100vw - 1140px)/2));display:flex;align-items:center;justify-content:space-between;box-shadow:0 4px 20px rgba(4,41,25,.15);position:relative;}
  .topbar .back{color:#CFE3D8;font-size:0.82rem;font-weight:500;text-decoration:none;}
  .topbar .back:hover{color:#fff;}
  .content{padding:52px 32px 76px;max-width:1140px;margin:0 auto;}
  .eyebrow{font-size:0.72rem;font-weight:800;letter-spacing:0.1em;text-transform:uppercase;color:var(--muted);margin-bottom:8px;}
  .titulo-pagina{font-family:'Playfair Display',Georgia,serif;font-size:clamp(1.9rem,3vw,2.7rem);font-weight:700;margin:0 0 8px;letter-spacing:-.03em;color:var(--ink);}
  .subtitulo{color:${MARCA.textoSuave};font-size:0.92rem;margin-bottom:30px;}
  button,.btn{transition:transform .2s ease,box-shadow .2s ease;font-family:'DM Sans','Segoe UI',sans-serif;}
  button:hover,.btn:hover{transform:translateY(-2px);box-shadow:0 10px 20px rgba(5,58,36,.14);}
  input:focus,select:focus,textarea:focus{outline:none;border-color:${MARCA.verde}!important;box-shadow:0 0 0 3px rgba(15,81,50,.12);}
  h1,h2,h3{font-family:'Playfair Display',Georgia,serif;}
`;

// Barra lateral compartida por el panel de reseñas y el de pedidos. En el
// celular se vuelve una barra inferior de 3 botones (Pedidos, Reseñas, Ajustes).
const ESTILO_SIDEBAR_NEGOCIO = `n          /* ---------- Layout tipo dashboard (sidebar + contenido) ---------- */
          html,body{height:100%;}
          body{background:${MARCA.crema};}
          .dashboard-layout{display:flex;min-height:100vh;align-items:stretch;}
          .sidebar{width:236px;flex-shrink:0;background:linear-gradient(180deg,${MARCA.verdeOscuro} 0%,#082c1c 100%);
                   color:#fff;display:flex;flex-direction:column;padding:26px 18px;box-sizing:border-box;position:sticky;top:0;height:100vh;}
          .sidebar-logo{padding:0 8px;margin-bottom:34px;}
          .sidebar-nav{display:flex;flex-direction:column;gap:3px;flex:1;}
          .sidebar-nav a{display:flex;align-items:center;gap:11px;padding:11px 12px;border-radius:10px;
                         color:#CFE3D8;text-decoration:none;font-size:0.86rem;font-weight:600;transition:background .15s,color .15s;}
          .sidebar-nav a:hover{background:rgba(255,255,255,0.08);color:#fff;}
          .sidebar-nav a.activo{background:#fff;color:${MARCA.verdeOscuro};}
          .sidebar-nav a svg{flex-shrink:0;width:17px;height:17px;}
          .sidebar-nav a.deshabilitado{opacity:0.45;pointer-events:none;}
          .sidebar-pie{border-top:1px solid rgba(255,255,255,0.14);padding-top:10px;margin-top:10px;}
          .sidebar-pie a{display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:8px;
                         color:#9FBBAE;text-decoration:none;font-size:0.74rem;font-weight:600;opacity:0.85;}
          .sidebar-pie form{margin:0;}
        .sidebar-pie button{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;border:0;border-radius:8px;background:none;color:#9FBBAE;opacity:0.85;font:inherit;font-weight:600;font-size:0.74rem;text-align:left;cursor:pointer;}
        .sidebar-pie button svg{flex-shrink:0;width:13px;height:13px;}
        .sidebar-pie button:hover{background:rgba(255,255,255,0.08);color:#fff;opacity:1;}
        .sidebar-pie a svg{flex-shrink:0;width:13px;height:13px;}
          .sidebar-pie a:hover{background:rgba(255,255,255,0.08);color:#fff;opacity:1;}
          .dashboard-main{flex:1;min-width:0;padding:34px 40px 60px;box-sizing:border-box;}
          .sidebar{overflow-y:auto;}
          .sb-negocio{padding:0 12px;margin:-22px 0 22px;font-size:0.74rem;color:#9FBBAE;font-weight:600;overflow-wrap:anywhere;}
          .sb-grupo{font-size:0.66rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:#8FB3A2;padding:14px 12px 4px;}
          .sb-grupo:first-child{padding-top:0;}
          .sidebar-nav a.sb-sub{padding:8px 12px 8px 40px;font-size:0.82rem;font-weight:500;}
          .sb-movil{display:none;}
          /* En pedidos, "Mesas en vivo" encabeza el grupo: blanco solo si es la sección abierta. */
          /* En computador solo se marca en blanco lo que se está viendo; en el celular, el botón de abajo del grupo. */
          @media (min-width:901px){.sidebar-nav a[data-sb].activo:not(.aqui){background:transparent;color:#CFE3D8;}}
          @media (max-width:900px){
            /* Celular: barra fija abajo con 3 botones grandes; las subsecciones
               van en las pestañas de cada panel. */
            .dashboard-layout{flex-direction:column;}
            .sidebar{position:fixed;left:0;right:0;bottom:0;top:auto;z-index:50;width:100%;height:auto;
                     flex-direction:row;padding:6px 6px calc(6px + env(safe-area-inset-bottom));overflow:visible;
                     box-shadow:0 -6px 24px rgba(6,46,30,.18);}
            .sidebar-logo,.sb-negocio,.sb-grupo,.sidebar-pie,.sidebar-nav a.sb-sub{display:none;}
            .sidebar-nav{flex-direction:row;flex:1;gap:4px;}
            .sidebar-nav a{flex:1;flex-direction:column;gap:3px;justify-content:center;padding:8px 4px;
                           font-size:0.72rem;min-height:52px;text-align:center;}
            .sidebar-nav a svg{width:21px;height:21px;}
            .sidebar-nav a.activo{background:rgba(255,255,255,0.14);color:#fff;}
            .sb-txt{display:none;}
            .sb-movil{display:inline;}
            .dashboard-main{padding:22px 16px calc(84px + env(safe-area-inset-bottom));}
            /* El botón de tema no debe tapar la barra de abajo. */
            body:has(.sb-movil) #tapin-theme-toggle{bottom:calc(84px + env(safe-area-inset-bottom));}
          }

`;

// CSS del panel de negocio (/mi-panel/:slug) — extraído a una constante
// para poder reutilizarlo tal cual en /demo, sin duplicar cientos de
// líneas de estilos que tendrían que mantenerse sincronizadas a mano.
const ESTILO_PANEL_NEGOCIO = `
          .content{max-width:660px;}
          .seccion{margin-bottom:26px;}
          .seccion-header{text-align:center;margin-bottom:14px;}
          .seccion-header .eyebrow{justify-content:center;}
          .seccion-header h2{font-size:1.1rem;font-weight:700;margin:0 0 4px;}
          .seccion-header p{color:${MARCA.textoSuave};font-size:0.85rem;margin:0;}

          .grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;align-items:stretch;}
          .grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;align-items:stretch;}
          .grid-3 .reco{margin-bottom:0;height:100%;box-sizing:border-box;}
          @media (max-width:480px){
            .fila-herramientas{flex-direction:column;}
            .btn-herramienta{min-width:0;}
            .resumen-num{font-size:1.3rem;}
            .content{padding:24px 18px 50px;}
          }

          .card-titulo{font-size:0.86rem;font-weight:700;color:${MARCA.verdeOscuro};margin-bottom:12px;
                       display:flex;align-items:center;justify-content:space-between;
                       padding-left:10px;border-left:3px solid ${MARCA.verde};}
          .card-titulo span.suave{font-weight:600;color:${MARCA.oro};font-size:0.72rem;}

          .resumen-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;}
          .resumen-box{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:14px 8px;text-align:center;
                       box-shadow:0 1px 2px rgba(11,61,44,0.04);}
          .resumen-num{font-size:1.5rem;font-weight:700;color:${MARCA.verdeOscuro};line-height:1;}
          .resumen-lbl{font-size:0.64rem;color:${MARCA.textoSuave};margin-top:5px;font-weight:600;text-transform:uppercase;letter-spacing:0.02em;}

          .chart-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:16px 18px;margin-top:12px;
                      box-shadow:0 1px 2px rgba(11,61,44,0.04);box-sizing:border-box;}
          .grid-2 .chart-card{height:100%;}
          .chart-card-titulo{font-size:0.78rem;font-weight:600;color:${MARCA.textoSuave};margin-bottom:12px;text-align:center;}
          .sparkline{display:flex;align-items:flex-end;gap:5px;}
          .sparkline-grande{height:70px;}

          .ultimo-toque{text-align:center;font-size:0.8rem;color:${MARCA.textoSuave};margin-top:10px;}
          .ultimo-toque b{color:${MARCA.texto};}

          .reco{background:${MARCA.verdeClaro};border-left:3px solid ${MARCA.verde};border-radius:8px;padding:12px 14px;
                font-size:0.83rem;margin-bottom:8px;color:${MARCA.verdeOscuro};}

          .horas-chart{display:flex;align-items:flex-end;justify-content:center;gap:2px;height:60px;}
          .horas-labels{display:flex;justify-content:space-between;font-size:0.6rem;color:${MARCA.textoSuave};margin-top:6px;}
          .horas-nota{text-align:center;font-size:0.76rem;color:${MARCA.textoSuave};margin-top:10px;}
          .horas-nota b{color:${MARCA.texto};}

          .sentimiento-barra{display:flex;height:14px;border-radius:100px;overflow:hidden;background:${MARCA.borde};}
          .sentimiento-leyenda{display:flex;flex-direction:column;gap:6px;margin-top:10px;font-size:0.78rem;color:${MARCA.textoSuave};}
          .sentimiento-leyenda span{display:flex;align-items:center;gap:6px;}
          .sentimiento-leyenda i{width:9px;height:9px;border-radius:50%;display:inline-block;flex-shrink:0;}
          .sentimiento-vacio{text-align:center;font-size:0.8rem;color:${MARCA.textoSuave};padding:6px 0;}

          .tabla-actividad{width:100%;border-collapse:collapse;font-size:0.78rem;table-layout:fixed;}
          .tabla-actividad th:first-child, .tabla-actividad td:first-child{width:58%;}
          .tabla-actividad th:last-child, .tabla-actividad td:last-child{width:42%;}
          .tabla-actividad th{text-align:left;color:${MARCA.textoSuave};font-weight:600;font-size:0.66rem;
                               text-transform:uppercase;letter-spacing:0.03em;padding:0 0 6px;border-bottom:1px solid ${MARCA.borde};}
          .tabla-actividad td{padding:7px 10px 7px 0;border-bottom:1px solid ${MARCA.borde};color:${MARCA.texto};}
          .tabla-actividad tr:last-child td{border-bottom:none;}

          .fila-herramientas{display:flex;gap:10px;flex-wrap:wrap;}
          .btn-herramienta{flex:1;min-width:140px;background:#fff;border:1px solid ${MARCA.borde};border-radius:12px;
                           padding:12px 14px;text-decoration:none;color:${MARCA.texto};font-size:0.82rem;font-weight:700;
                           text-align:center;box-shadow:0 1px 2px rgba(11,61,44,0.04);}
          .btn-herramienta:hover{border-color:${MARCA.verde};}
          .btn-reporte-pdf{display:flex;align-items:center;justify-content:space-between;gap:12px;
                           background:${MARCA.verdeOscuro};color:#fff;border-radius:14px;padding:16px 20px;
                           text-decoration:none;margin-top:12px;}
          .btn-reporte-pdf b{font-size:0.92rem;}
          .btn-reporte-pdf span{font-size:0.76rem;color:#CFE3D6;display:block;margin-top:2px;}
          .btn-reporte-pdf .flecha{font-size:1.3rem;flex-shrink:0;}

          ${ESTILO_SIDEBAR_NEGOCIO}

          .dash-header{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:22px;flex-wrap:wrap;}
          .dash-header h1{font-family:'Playfair Display',Georgia,serif;font-size:1.7rem;margin:0;color:${MARCA.texto};letter-spacing:-.02em;}
          .dash-header-chip{display:inline-flex;align-items:center;gap:8px;background:#fff;border:1px solid ${MARCA.borde};
                            border-radius:100px;padding:8px 16px;font-size:0.78rem;font-weight:700;color:${MARCA.verdeOscuro};
                            box-shadow:0 1px 2px rgba(11,61,44,0.04);}

          .dash-cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-bottom:16px;}
          @media (max-width:760px){.dash-cards{grid-template-columns:1fr;}}
          .dash-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:20px 22px;
                     box-shadow:0 1px 2px rgba(11,61,44,0.04);}
          .dash-card-lbl{font-size:0.74rem;color:${MARCA.textoSuave};font-weight:600;margin-bottom:10px;}
          .dash-card-num{font-size:1.9rem;font-weight:800;color:${MARCA.texto};line-height:1;}
          .dash-card-sub{font-size:0.76rem;color:${MARCA.textoSuave};margin-top:4px;}
          .dash-card-delta{display:inline-flex;align-items:center;gap:3px;font-size:0.74rem;font-weight:700;margin-top:10px;}
          .dash-card-delta.up{color:${MARCA.verde};}
          .dash-card-delta.down{color:${MARCA.rojo};}
          .dash-card-estrellas{color:${MARCA.oro};font-size:1rem;letter-spacing:2px;margin-top:6px;}

          .dash-charts{display:grid;grid-template-columns:1fr 1fr;gap:16px;}
          @media (max-width:900px){.dash-charts{grid-template-columns:1fr;}}
          .dash-panel{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:20px 22px;
                      box-shadow:0 1px 2px rgba(11,61,44,0.04);}
          .dash-panel-top{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:16px;}
          .dash-panel-titulo{font-size:0.92rem;font-weight:700;color:${MARCA.texto};}
          .dash-panel-sub{font-size:0.72rem;color:${MARCA.textoSuave};margin-top:2px;}
          .dash-panel-num{font-size:1.5rem;font-weight:800;color:${MARCA.texto};text-align:right;}
          .dash-panel-numlbl{font-size:0.7rem;color:${MARCA.textoSuave};text-align:right;}
          .dash-actividad-bars{display:flex;align-items:flex-end;gap:10px;height:150px;}
          .actividad-visual{padding:14px 14px 10px;border:1px solid ${MARCA.borde};border-radius:13px;
                            background:repeating-linear-gradient(to bottom,#FBFCF9 0,#FBFCF9 36px,rgba(15,81,50,.07) 37px);}
          .actividad-visual .dash-actividad-bars{border-bottom:1px solid ${MARCA.borde};}
          .actividad-resumen{display:grid;grid-template-columns:repeat(3,1fr);gap:7px;margin-top:12px;}
          .actividad-metrica{padding:9px 7px;border-radius:10px;background:${MARCA.crema};text-align:center;}
          .actividad-metrica b{display:block;font-size:.84rem;color:${MARCA.texto};}
          .actividad-metrica span{font-size:.59rem;color:${MARCA.textoSuave};text-transform:uppercase;letter-spacing:.02em;}
          .actividad-leyenda{display:flex;align-items:center;justify-content:center;gap:6px;margin-top:9px;
                             color:${MARCA.textoSuave};font-size:.64rem;}
          .actividad-leyenda i{width:8px;height:8px;border-radius:2px;background:${MARCA.oro};}
          .proyeccion-panel{position:relative;overflow:hidden;}
          .proyeccion-grafica{padding:14px 14px 8px;border:1px solid ${MARCA.borde};border-radius:13px;
                              background:linear-gradient(180deg,#FBFCF9 0%,#F4F8F3 100%);}
          .proyeccion-grafica svg{height:112px!important;filter:drop-shadow(0 4px 7px rgba(15,81,50,.10));}
          .proyeccion-eje{display:flex;justify-content:space-between;margin-top:6px;font-size:.61rem;color:${MARCA.textoSuave};}
          .proyeccion-periodos{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;}
          .proyeccion-periodo{text-decoration:none;font-size:.68rem;font-weight:700;padding:7px 10px;border-radius:999px;
                              border:1px solid ${MARCA.borde};background:#fff;color:${MARCA.verdeOscuro};}
          .proyeccion-periodo.activo{border-color:${MARCA.verde};background:${MARCA.verdeClaro};box-shadow:inset 0 0 0 1px ${MARCA.verde};}
          .proyeccion-metricas{display:grid;grid-template-columns:repeat(3,1fr);gap:7px;margin-top:12px;}
          .proyeccion-metrica{padding:9px 7px;border-radius:10px;background:${MARCA.crema};text-align:center;}
          .proyeccion-metrica b{display:block;color:${MARCA.texto};font-size:.82rem;}
          .proyeccion-metrica span{font-size:.6rem;color:${MARCA.textoSuave};text-transform:uppercase;letter-spacing:.02em;}

          /* Estructura del panel Pro basada en el boceto del negocio. */
          .panel-boceto{display:flex;flex-direction:column;gap:26px;margin-top:26px;}
          .boceto-fila-superior{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;align-items:stretch;}
          .boceto-fila-media{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(300px,.95fr);gap:16px;align-items:stretch;}
          .boceto-botones,.boceto-contenidos{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;align-items:start;}
          .boceto-contenidos{margin-top:-14px;}
          .boceto-bloque{min-width:0;display:flex;flex-direction:column;}
          .boceto-bloque .chart-card{margin-top:0;flex:1;}
          .boceto-fila-superior .chart-card{min-height:340px;display:flex;flex-direction:column;justify-content:center;}
          .boceto-calendario{display:grid;grid-template-columns:repeat(7,minmax(34px,1fr));gap:7px;width:100%;max-width:390px;margin:0 auto;}
          .boceto-calendario .cal-dia{font-size:.76rem!important;border-radius:8px!important;}
          .boceto-boton{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;
                        background:${MARCA.verdeOscuro};color:#fff;text-decoration:none;font-size:.84rem;font-weight:800;
                        border-radius:12px;box-shadow:0 1px 2px rgba(11,61,44,.08);}
          .boceto-boton span{font-size:1rem;}
          .boceto-contenido{min-width:0;padding:4px 2px 0;}
          .boceto-contenido-titulo{font-size:.92rem;font-weight:800;color:${MARCA.texto};margin:0 0 12px;padding-left:10px;border-left:3px solid ${MARCA.verde};}
          .boceto-contenido .reco:last-child{margin-bottom:0;}
          .boceto-alerta{font-size:.78rem;color:${MARCA.textoSuave};line-height:1.5;margin:0 0 10px;}
          .grafica-vertical-marco{padding:16px 16px 10px;border:1px solid ${MARCA.borde};border-radius:13px;
                                  background:repeating-linear-gradient(to bottom,#FBFCF9 0,#FBFCF9 52px,rgba(15,81,50,.07) 53px);}
          .grafica-vertical{height:220px;display:flex;align-items:flex-end;justify-content:center;gap:42px;padding:0;
                            border-bottom:1px solid ${MARCA.borde};}
          .barra-vertical-grupo{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;min-width:64px;}
          .barra-vertical-valor{font-size:.82rem;font-weight:900;margin-bottom:7px;}
          .barra-vertical{width:58px;min-height:24px;border-radius:9px 9px 2px 2px;box-shadow:inset 0 1px rgba(255,255,255,.3);}
          .barra-vertical-etiqueta{font-size:.7rem;color:${MARCA.textoSuave};text-align:center;margin-top:8px;line-height:1.25;}
          .grafica-resumen{display:flex;justify-content:center;gap:7px;flex-wrap:wrap;margin-top:11px;}
          .grafica-resumen span{padding:6px 9px;border-radius:999px;background:${MARCA.crema};color:${MARCA.textoSuave};font-size:.66rem;font-weight:700;}
          .grafica-resumen span b{color:${MARCA.texto};}
          .horas-visual{width:92%;max-width:760px;margin:0 auto;padding:15px 18px 12px;box-sizing:border-box;
                        border:1px solid ${MARCA.borde};border-radius:13px;background:linear-gradient(180deg,#FBFCF9 0%,#F5F8F3 100%);}
          .horas-visual-top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;
                            font-size:.7rem;font-weight:700;color:${MARCA.textoSuave};}
          .hora-pico-badge{padding:5px 9px;border-radius:999px;background:#E5E9E2;color:#3F4A3D;font-weight:800;}
          .boceto-fila-media .horas-chart{position:relative;width:100%;max-width:none;height:118px;margin:0;gap:4px;
                                         border-bottom:1px solid ${MARCA.borde};
                                         background:repeating-linear-gradient(to bottom,transparent 0,transparent 28px,rgba(15,81,50,.08) 29px);}
          .boceto-fila-media .horas-chart>div{min-width:3px;border-radius:3px 3px 0 0!important;}
          .boceto-fila-media .horas-labels{width:100%;max-width:none;margin:8px 0 0;font-size:.64rem;}
          .tarjeta-bloqueada{position:relative;overflow:hidden;min-height:170px;border-color:#B8BDBA!important;background:#F4F5F3!important;}
          .tarjeta-bloqueada>*{filter:none;opacity:1;pointer-events:none;user-select:none;}
          .tarjeta-bloqueada .barra-vertical{background:linear-gradient(180deg,#B9BEBA,#747C77)!important;}
          .tarjeta-bloqueada .barra-vertical-valor{color:#5F6762!important;}
          .tarjeta-bloqueada .horas-chart>div{background:#858D88!important;}
          .tarjeta-bloqueada .hora-pico-badge{background:#D9DCDA!important;color:#5F6762!important;}
          .tarjeta-bloqueada .cal-dia.cal-vacio{background:#E0E2E0!important;color:#7A817D!important;}
          .tarjeta-bloqueada .cal-dia.cal-nivel-1{background:#C8CCC9!important;color:#505753!important;}
          .tarjeta-bloqueada .cal-dia.cal-nivel-2{background:#A9AFAB!important;color:#303632!important;}
          .tarjeta-bloqueada .cal-dia.cal-nivel-3{background:#858D88!important;color:#fff!important;}
          .tarjeta-bloqueada .cal-dia.cal-nivel-4{background:#626A65!important;color:#fff!important;}
          .tarjeta-bloqueada svg path{stroke:#727A75!important;}
          .tarjeta-bloqueada svg path[fill]:not([fill="none"]){fill:#AEB3B0!important;}
          .tarjeta-bloqueada::after{content:"Vista previa · PRO";position:absolute;right:12px;top:12px;
                                    z-index:2;width:max-content;max-width:80%;padding:6px 9px;border-radius:999px;
                                    background:#737B76;color:#fff;font-size:.6rem;font-weight:900;
                                    letter-spacing:.03em;box-shadow:0 5px 14px rgba(44,50,46,.14);}
          .boton-mejorar{display:inline-block;margin-top:8px;padding:10px 14px;border-radius:10px;background:${MARCA.verde};
                         color:#fff!important;text-decoration:none;font-size:.78rem;font-weight:800;}
          .panel-gratis .boceto-contenidos{align-items:stretch;}
          .panel-gratis .boceto-contenido{display:flex;flex-direction:column;height:100%;box-sizing:border-box;background:#fff;
                                         border:1px solid ${MARCA.borde};border-radius:14px;padding:18px;
                                         box-shadow:0 1px 2px rgba(11,61,44,.04);}
          .panel-gratis .boceto-contenido-titulo{margin-bottom:14px;}
          .panel-gratis .boceto-contenido .reco{line-height:1.5;}
          .panel-gratis .boton-mejorar{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;
                                      box-sizing:border-box;margin-top:auto;padding:14px 16px;border-radius:12px;
                                      background:linear-gradient(135deg,${MARCA.oro},#F7D77D);color:${MARCA.verdeOscuro}!important;
                                      font-size:.84rem;box-shadow:0 8px 18px rgba(232,173,50,.24);transition:transform .15s,box-shadow .15s;}
          .panel-gratis .boton-mejorar:hover{transform:translateY(-2px);box-shadow:0 11px 22px rgba(232,173,50,.34);}
          .panel-gratis .boton-mejorar b{font-size:1.05rem;}
          .panel-gratis .boceto-boton{position:relative;padding-right:42px;}
          .panel-gratis .boceto-boton::after{content:"PRO";position:absolute;right:13px;top:50%;transform:translateY(-50%);
                                             padding:3px 6px;border-radius:999px;background:#737B76;color:#fff;
                                             font-size:.56rem;font-weight:900;letter-spacing:.04em;}
          .panel-gratis .boceto-boton>span{display:none;}
          .panel-gratis .boceto-boton{background:#E7E9E6;color:#626A65;border:1px solid #BFC4C1;box-shadow:none;}
          .panel-gratis .boceto-contenido:nth-child(2) .reco{background:#EFF0EE;border-left-color:#969D99;color:#5F6762;}
          .preview-pro-aviso{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 15px;
                             border:1px solid #E8C66F;border-radius:13px;background:#FFF9E9;color:#6B520F;
                             font-size:.76rem;line-height:1.45;}
          .preview-pro-aviso a{flex-shrink:0;padding:8px 11px;border-radius:9px;background:${MARCA.verdeOscuro};
                               color:#fff;text-decoration:none;font-weight:800;}
          .pro-original{display:none!important;}
          @media (max-width:760px){
            .boceto-fila-media{grid-template-columns:1fr;}
            .boceto-contenidos{margin-top:0;}
            .boceto-fila-superior .chart-card{min-height:300px;}
            .boceto-calendario{grid-template-columns:repeat(7,minmax(30px,1fr));gap:6px;max-width:360px;}
            .grafica-vertical{height:230px;}
            .preview-pro-aviso{align-items:flex-start;flex-direction:column;}
          }
`;

// ---------- Configuración de negocios ----------
// Agrega aquí un negocio por cada Tapin que tengas en la calle.
// "slug" es lo que va en la URL del QR/NFC, ej: /r/mi-negocio
// "categoria" se usa para comparar el negocio contra otros del mismo tipo (punto 9).
// "claveAcceso" es opcional: si la pones, el dueño puede entrar a SU PROPIO panel
// (/mi-panel/slug?key=claveAcceso) sin ver los datos de tus otros negocios.
const NEGOCIOS = {
  "mi-negocio": {
    nombre: "Mi Negocio",
    googleUrl: "https://g.page/r/REEMPLAZA_CON_TU_ENLACE/review",
    categoria: "restaurante",
    pais: "colombia",
    claveAcceso: "mi-negocio-2026",
    email: "dueno@minegocio.com",
    plan: "basico", // "basico" o "pro" — solo "pro" recibe alertas, reporte mensual y contenido
    direccion: "",  // dirección legible, opcional (para mostrar en el mapa público)
    lat: null,      // latitud, opcional (para el mapa de calor de /descubre)
    lng: null,      // longitud, opcional
  },
  // "otro-local": {
  //   nombre: "Otro Local",
  //   googleUrl: "https://g.page/r/OTRO_ENLACE/review",
  //   categoria: "peluqueria",
  //   claveAcceso: "otro-local-2026",
  //   email: "dueno@otrolocal.com",
  //   plan: "pro",
  //   direccion: "Cra 7 # 12-34, Chía",
  //   lat: 4.8617,
  //   lng: -74.0397,
  // },
};

// ---------- Lectura y escritura seguras de archivos JSON ----------
// Se escribe en un archivo temporal, se fuerza a disco y se renombra: un corte a
// mitad de camino (reinicio, falta de memoria) nunca deja el archivo a medias.
// La versión anterior queda como .bak por si el archivo principal se daña.
function escribirJsonSeguro(archivo, datos) {
  const tmp = `${archivo}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, JSON.stringify(datos, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(archivo)) {
    try { fs.copyFileSync(archivo, `${archivo}.bak`); } catch (e) { console.error(`[ERROR] no se pudo copiar ${path.basename(archivo)} a .bak: ${e.message}`); }
  }
  fs.renameSync(tmp, archivo);
}
// Si el archivo está dañado NO devuelve {} (eso borraría todo al guardar):
// guarda el dañado aparte, usa la copia .bak y, si tampoco sirve, falla a propósito.
function leerJsonSeguro(archivo, vacio = {}) {
  if (!fs.existsSync(archivo)) return vacio;
  try {
    return JSON.parse(fs.readFileSync(archivo, "utf8"));
  } catch (e) {
    console.error(`[ERROR] ${path.basename(archivo)} está dañado (${e.message}). Se usa la copia .bak.`);
    try { fs.copyFileSync(archivo, `${archivo}.danado-${Date.now()}`); } catch (_) {}
    const bak = `${archivo}.bak`;
    if (fs.existsSync(bak)) {
      const datos = JSON.parse(fs.readFileSync(bak, "utf8"));
      fs.copyFileSync(bak, archivo);
      return datos;
    }
    throw new Error(`${path.basename(archivo)} está dañado y no hay copia: no se guarda nada para no perder datos.`);
  }
}

// ---------- Almacenamiento simple en archivo JSON ----------
function leerDatos() {
  return leerJsonSeguro(DATA_FILE);
}

function guardarDatos(datos) {
  escribirJsonSeguro(DATA_FILE, datos);
}

// ---------- Códigos de activación ----------
// Permite generar un código único por cada tarjeta Tapin física ANTES de saber
// a qué negocio va a parar. Programas el QR/NFC con ese código, y cuando consigas
// el cliente, lo activas con sus datos reales (nombre, enlace de Google, categoría).

const CODIGOS_FILE = path.join(DATA_DIR, "codigos.json");

function leerCodigos() {
  return leerJsonSeguro(CODIGOS_FILE);
}

function guardarCodigos(codigos) {
  escribirJsonSeguro(CODIGOS_FILE, codigos);
}

// ---------- Login mágico de dueños (sin contraseña) ----------
// Un dueño puede tener varios locales (varios slugs). En vez de manejar
// usuarios y contraseñas, mandamos un link temporal por correo que, al
// abrirse, muestra todos los negocios cuyo campo "email" coincide.
const TOKENS_FILE = path.join(DATA_DIR, "tokens.json");
function leerTokens() {
  return leerJsonSeguro(TOKENS_FILE);
}
function guardarTokens(tokens) {
  escribirJsonSeguro(TOKENS_FILE, tokens);
}
function generarToken() {
  const chars = "abcdefghijkmnpqrstuvwxyz23456789";
  let t = "";
  // Azar criptográfico: Math.random se puede predecir.
  for (let i = 0; i < 24; i++) t += chars[require("crypto").randomInt(chars.length)];
  return t;
}

// ---------- Pagos con Wompi (checkout del Plan Básico) ----------
// Necesitas dos variables de entorno en Render, sacadas de tu dashboard de
// comercio en Wompi (comercios.wompi.co → Desarrolladores):
//   WOMPI_PUBLIC_KEY      → empieza con "pub_test_" (pruebas) o "pub_prod_" (real)
//   WOMPI_INTEGRITY_SECRET → tu "Secreto de integridad" (NUNCA la Llave Privada,
//                             son cosas distintas). Se usa solo en el servidor,
//                             nunca se envía al navegador.
const PEDIDOS_FILE = path.join(DATA_DIR, "pedidos.json");
function leerPedidos() {
  return leerJsonSeguro(PEDIDOS_FILE);
}
function guardarPedidos(pedidos) {
  escribirJsonSeguro(PEDIDOS_FILE, pedidos);
}

// Genera la firma de integridad que exige Wompi: SHA256 de
// referencia + monto_en_centavos + moneda + secreto_de_integridad (en ese orden,
// todo concatenado sin separadores). Esto se hace en el servidor por seguridad.
function firmaIntegridadWompi(referencia, montoCentavos, moneda) {
  const cadena = `${referencia}${montoCentavos}${moneda}${process.env.WOMPI_INTEGRITY_SECRET}`;
  return crypto.createHash("sha256").update(cadena).digest("hex");
}

// ---------- Cuentas de cliente (persona normal) ----------
// A diferencia del dueño de negocio (que entra sin contraseña, por link mágico),
// el cliente sí crea una cuenta real con correo + contraseña, porque necesitamos
// identificarlo de forma persistente para guardar sus favoritos y su historial
// de reseñas entre visitas.
const crypto = require("crypto");
const CLIENTES_FILE = path.join(DATA_DIR, "clientes.json");
const CONSENTIMIENTOS_FILE = path.join(DATA_DIR, "consentimientos.json");
// Deja constancia de cuando alguien acepto los Terminos y la Privacidad (trazabilidad).
function registrarConsentimiento(d) {
  try {
    const todos = leerJsonSeguro(CONSENTIMIENTOS_FILE, []);
    todos.push({ fecha: new Date().toISOString(), terminos: true, privacidad: true, ...d });
    if (todos.length > 20000) todos.splice(0, todos.length - 20000);
    escribirJsonSeguro(CONSENTIMIENTOS_FILE, todos);
  } catch (e) {}
}
const SESIONES_FILE = path.join(DATA_DIR, "sesiones-clientes.json");

function leerClientes() {
  return leerJsonSeguro(CLIENTES_FILE);
}
function guardarClientes(clientes) {
  escribirJsonSeguro(CLIENTES_FILE, clientes);
}
function leerSesionesClientes() {
  return leerJsonSeguro(SESIONES_FILE);
}
function guardarSesionesClientes(sesiones) {
  escribirJsonSeguro(SESIONES_FILE, sesiones);
}
// Sesiones y enlaces de acceso se guardan por su huella, nunca tal cual: si
// alguien copia el archivo o un respaldo, no le sirven para entrar.
function huellaToken(token) {
  return "h_" + crypto.createHash("sha256").update(String(token)).digest("hex");
}

// Hashea la contraseña con scrypt (nativo de Node, no necesita librerías externas
// como bcrypt). Cada cuenta tiene su propia "sal" aleatoria.
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function crearHashConSal(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: hashPassword(password, salt) };
}
function verificarPassword(password, salt, hashGuardado) {
  const hashIntento = hashPassword(password, salt);
  // Comparación en tiempo constante para no filtrar info por timing.
  const a = Buffer.from(hashIntento, "hex");
  const b = Buffer.from(hashGuardado, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- Clave de acceso de negocio: cifrada con scrypt (igual que las
// contraseñas de clientes), en vez de guardada en texto plano en codigos.json.
// Como ya había negocios activos con la clave en texto plano ANTES de este
// cambio, tieneClaveConfigurada() y claveNegocioValida() saben leer ambos
// formatos — y en cuanto un negocio viejo entra una vez con su clave de
// siempre, se migra sola a cifrada en ese mismo momento, sin que el dueño
// tenga que hacer nada ni se quede sin poder entrar.
function tieneClaveConfigurada(negocio) {
  return !!(negocio && (negocio.claveAcceso || negocio.claveAccesoHash));
}
// Aciertos recientes de clave de negocio (solo en memoria, nunca la clave).
const PIMIENTA_CLAVES = crypto.randomBytes(32);
const clavesRecientes = new Map();
// El código del negocio es público (va en el QR) y la clave de ejemplo está en
// este archivo: ninguna de las dos sirve como clave. Quien tuviera esa clave de
// fábrica entra con su correo y pone una propia.
function claveFacil(slug, clave) {
  const c = String(clave).trim().toLowerCase(), s = String(slug || "").toLowerCase();
  return c === `${s}-panel` || c === s || c === "mi-negocio-2026";
}
function claveNegocioValida(negocio, slug, intento) {
  if (!intento || !negocio || typeof intento !== "string") return false;
  if (claveFacil(slug, intento)) return false;
  // Un link de acceso temporal (generado por el propio servidor para correos
  // o navegación entre sedes) — no es la clave real, es un token aparte.
  if (typeof intento === "string" && intento.startsWith("tok_")) {
    const tokens = leerTokensAccesoNegocio();
    const entrada = tokens[huellaToken(intento)];
    return !!(entrada && !entrada.tipo && entrada.slug === slug && new Date(entrada.expiraEl) > new Date());
  }
  if (negocio.claveAccesoHash && negocio.claveAccesoSalt) {
    // Verificar la clave es lento a propósito (~60 ms). El panel pregunta cada
    // pocos segundos, así que un acierto se recuerda 10 minutos en memoria.
    // Incluye la huella guardada: si el dueño cambia la clave, deja de valer.
    const marca = crypto.createHmac("sha256", PIMIENTA_CLAVES).update(`${slug}\0${negocio.claveAccesoHash}\0${intento}`).digest("hex");
    const hasta = clavesRecientes.get(marca);
    if (hasta && hasta > Date.now()) return true;
    const valida = verificarPassword(intento, negocio.claveAccesoSalt, negocio.claveAccesoHash);
    if (valida) {
      if (clavesRecientes.size >= 5000) clavesRecientes.clear();
      clavesRecientes.set(marca, Date.now() + 10 * 60 * 1000);
    }
    return valida;
  }
  // Cuenta vieja, todavía con la clave en texto plano.
  if (negocio.claveAcceso && intento === negocio.claveAcceso) {
    if (slug) {
      const { salt, hash } = crearHashConSal(intento);
      guardarCambiosNegocio(slug, negocio, { claveAccesoHash: hash, claveAccesoSalt: salt, claveAcceso: undefined });
    }
    return true;
  }
  return false;
}
// Claves equivocadas por negocio (de cualquier conexión). Con 10 en una hora se
// le avisa al dueño por correo; con 20, ese negocio no acepta claves escritas
// por 15 minutos (las sesiones ya abiertas siguen funcionando).
const fallosPorNegocio = new Map();
function negocioBloqueado(slug) {
  const f = fallosPorNegocio.get(String(slug));
  return !!(f && f.n >= 20 && Date.now() - f.ultimo < 15 * 60 * 1000);
}
function anotarFalloClave(slug, negocio) {
  slug = String(slug);
  const ahora = Date.now();
  let f = fallosPorNegocio.get(slug);
  if (!f || ahora - f.desde > 60 * 60 * 1000) f = { n: 0, desde: ahora, avisado: f ? f.avisado : 0 };
  f.n++;
  f.ultimo = ahora;
  fallosPorNegocio.set(slug, f);
  if (fallosPorNegocio.size > 5000) fallosPorNegocio.clear();
  if (f.n === 10 && negocio && negocio.email && ahora - (f.avisado || 0) > 6 * 60 * 60 * 1000) {
    f.avisado = ahora;
    enviarEmail(
      negocio.email,
      `Aviso de seguridad: intentos de entrar a tu panel — ${negocio.nombre || "Tapin"}`,
      `<div style="font-family:-apple-system,Arial,sans-serif;max-width:480px;">
        <h2 style="color:#0B3D2C;">Alguien intentó entrar a tu panel</h2>
        <p>En la última hora hubo <b>10 intentos con una clave equivocada</b> en el panel de <b>${escaparHtml(negocio.nombre || "")}</b>.</p>
        <p>Si fuiste tú, no pasa nada. Si no fuiste tú, cambia tu clave desde tu panel (Mi negocio → Clave) y no la compartas.</p>
        <p style="font-size:0.85rem;color:#888;">Por seguridad, si siguen los intentos, el panel deja de aceptar claves por 15 minutos.</p>
      </div>`
    ).catch(() => {});
  }
}
// Genera la pareja {hash, salt} para guardar una clave de negocio nueva —
// se usa al activar una tarjeta, al crear un negocio a mano, o al cambiar
// la clave desde el panel. Nunca se guarda el texto plano después de esto.
function hashClaveNegocio(claveTextoPlano) {
  return crearHashConSal(claveTextoPlano);
}

// Algunos links los arma el SERVIDOR solo, sin que el negocio haya escrito su
// clave en esa petición (ej: un correo automático de recordatorio, o el link
// para saltar a "tu otra sede" desde el panel) — antes esos links usaban
// negocio.claveAcceso directamente. Ahora que la clave está cifrada, el
// servidor ya no la puede leer de vuelta, así que estos links usan en su
// lugar un token temporal de un solo propósito, independiente de la clave real.
const TOKENS_ACCESO_NEGOCIO_FILE = path.join(DATA_DIR, "tokens-acceso-negocio.json");
function leerTokensAccesoNegocio() {
  return leerJsonSeguro(TOKENS_ACCESO_NEGOCIO_FILE);
}
function guardarTokensAccesoNegocio(tokens) {
  escribirJsonSeguro(TOKENS_ACCESO_NEGOCIO_FILE, tokens);
}
function generarLinkAccesoNegocio(slug, diasValidez = 7) {
  const tokens = leerTokensAccesoNegocio();
  // limpieza de tokens vencidos, para que el archivo no crezca sin control
  const ahora = Date.now();
  for (const t in tokens) {
    if (new Date(tokens[t].expiraEl).getTime() < ahora) delete tokens[t];
  }
  const token = "tok_" + generarToken();
  tokens[huellaToken(token)] = { slug, expiraEl: new Date(ahora + diasValidez * 24 * 60 * 60 * 1000).toISOString() };
  guardarTokensAccesoNegocio(tokens);
  return token;
}
// Al cambiar la clave se cierran todas las sesiones y enlaces de ese negocio.
function cerrarSesionesNegocio(slug) {
  const tokens = leerTokensAccesoNegocio();
  // Desde la principal se entra a sus sedes: al cambiar su clave se cierran también.
  const codigos = leerCodigos();
  const suyos = new Set([slug, ...Object.keys(codigos).filter((c) => codigos[c].negocio && codigos[c].negocio.sedeDe === slug)]);
  let cambio = false;
  for (const t in tokens) if (suyos.has(tokens[t].slug) && !tokens[t].tipo) { delete tokens[t]; cambio = true; }
  if (cambio) guardarTokensAccesoNegocio(tokens);
}
// Una sola vez: los archivos viejos guardaban los tokens tal cual.
function pasarTokensAHuella(leer, guardar) {
  try {
    const todo = leer();
    let cambio = false;
    for (const t of Object.keys(todo)) {
      if (t.startsWith("h_")) continue;
      todo[huellaToken(t)] = todo[t];
      delete todo[t];
      cambio = true;
    }
    if (cambio) guardar(todo);
  } catch (err) {
    console.error("[seguridad] no se pudieron pasar los tokens a huella:", err.message);
  }
}
pasarTokensAHuella(leerTokensAccesoNegocio, guardarTokensAccesoNegocio);
pasarTokensAHuella(leerSesionesClientes, guardarSesionesClientes);
pasarTokensAHuella(leerTokens, guardarTokens);
// Las sesiones de clientes de antes no tenían vencimiento: se les ponen 30 días.
try {
  const sesiones = leerSesionesClientes();
  const viejas = Object.keys(sesiones).filter((k) => typeof sesiones[k] === "string");
  for (const k of viejas) sesiones[k] = { id: sesiones[k], expiraEl: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() };
  if (viejas.length) guardarSesionesClientes(sesiones);
} catch (err) {
  console.error("[seguridad] no se pudo poner vencimiento a las sesiones de clientes:", err.message);
}
function cerrarSesionesCliente(clienteId) {
  const sesiones = leerSesionesClientes();
  for (const k of Object.keys(sesiones)) if (sesiones[k].id === clienteId) delete sesiones[k];
  guardarSesionesClientes(sesiones);
}

// Lee cookies manualmente del header (sin depender de cookie-parser).
function leerCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  header.split(";").forEach((parte) => {
    const [k, ...v] = parte.trim().split("=");
    if (!k || nombreReservado(k)) return;
    try { cookies[k] = decodeURIComponent(v.join("=") || ""); } catch { /* cookie dañada: se ignora */ }
  });
  return cookies;
}

// Sesión corta del administrador. Permite que, después de validar ADMIN_KEY
// en /stats o /admin/entrar, el administrador abra cualquier panel de negocio
// sin volver a escribir la clave del negocio. La cookie no contiene ADMIN_KEY.
const ADMIN_SESSION_COOKIE = "tapin_admin_sesion";
const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || ADMIN_KEY;
function firmaSesionAdmin(valor) {
  return crypto.createHmac("sha256", ADMIN_SESSION_SECRET).update(valor).digest("hex");
}
function iniciarSesionAdmin(res) {
  const payload = `${Date.now()}.${generarToken()}`;
  const valor = `${payload}.${firmaSesionAdmin(payload)}`;
  res.append(
    "Set-Cookie",
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(valor)}; Max-Age=${ADMIN_SESSION_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Strict`
  );
}
// La sesión del administrador va firmada, no guardada, y el panel la renueva en
// cada visita. Por eso "Cerrar sesión" anula todas las abiertas hasta ese momento.
const ADMIN_CERRADAS_FILE = path.join(DATA_DIR, "sesiones-admin-cerradas.json");
let adminCerradasHasta = null;
function sesionesAdminCerradasHasta() {
  if (adminCerradasHasta === null) adminCerradasHasta = Number(leerJsonSeguro(ADMIN_CERRADAS_FILE, {}).hasta) || 0;
  return adminCerradasHasta;
}
function cerrarSesionAdmin(req, res) {
  if (adminSesionValida(req)) {
    adminCerradasHasta = Date.now();
    escribirJsonSeguro(ADMIN_CERRADAS_FILE, { hasta: adminCerradasHasta });
  }
  res.append("Set-Cookie", `${ADMIN_SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
}
function adminSesionValida(req) {
  if (req.sinSesionCookie) return false; // enlace trampa desde otro sitio
  const valor = leerCookies(req)[ADMIN_SESSION_COOKIE];
  if (!valor) return false;
  const partes = valor.split(".");
  if (partes.length !== 3) return false;
  const [momento, aleatorio, firma] = partes;
  const edad = Date.now() - Number(momento);
  if (!aleatorio || !Number.isFinite(edad) || edad < 0 || edad > ADMIN_SESSION_TTL_SECONDS * 1000) return false;
  if (Number(momento) <= sesionesAdminCerradasHasta()) return false;
  const esperada = firmaSesionAdmin(`${momento}.${aleatorio}`);
  const a = Buffer.from(firma || "", "hex");
  const b = Buffer.from(esperada, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Dado un request, devuelve el cliente logueado (o null) a partir de la cookie de sesión.
function clienteActual(req) {
  const cookies = leerCookies(req);
  const token = cookies.tapin_sesion;
  if (!token) return null;
  const sesiones = leerSesionesClientes();
  const sesion = sesiones[huellaToken(token)];
  if (!sesion || !(new Date(sesion.expiraEl) > new Date())) return null;
  const clienteId = sesion.id;
  const clientes = leerClientes();
  return clientes[clienteId] ? { id: clienteId, ...clientes[clienteId] } : null;
}

function iniciarSesionCliente(res, clienteId, recordar = true) {
  const sesiones = leerSesionesClientes();
  const token = generarToken() + generarToken(); // más largo que los magic links, es persistente
  const ahora = Date.now();
  for (const k of Object.keys(sesiones)) if (!(new Date(sesiones[k].expiraEl).getTime() > ahora)) delete sesiones[k];
  // Sin "recordar" también vence aquí: el navegador podría no borrar la cookie.
  sesiones[huellaToken(token)] = { id: clienteId, expiraEl: new Date(ahora + (recordar ? 30 : 1) * 24 * 60 * 60 * 1000).toISOString() };
  guardarSesionesClientes(sesiones);
  // Si "recordar" está marcado, la sesión dura 30 días. Si no, es una cookie
  // de sesión normal — se borra sola al cerrar el navegador.
  const maxAge = recordar ? `Max-Age=${30 * 24 * 60 * 60}; ` : "";
  res.setHeader("Set-Cookie", `tapin_sesion=${token}; HttpOnly; Secure; Path=/; ${maxAge}SameSite=Lax`);
}

function generarCodigo() {
  // Código corto, fácil de escribir a mano si toca, ej: "7K9P2M"
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin 0/O/1/I para evitar confusión
  let codigo = "";
  for (let i = 0; i < 6; i++) {
    codigo += chars[crypto.randomInt(chars.length)];
  }
  return codigo;
}

// Busca un negocio primero en NEGOCIOS (configurado a mano en el código)
// y si no lo encuentra, en los códigos de activación ya activados.
// Esto permite que /r/:slug funcione igual para ambos casos.
function obtenerNegocio(slug) {
  const codigos = leerCodigos();
  if (nombreReservado(slug)) return null;
  const entrada = codigos[slug];
  if (entrada && entrada.desactivado) return null; // tarjeta quitada explícitamente
  if (entrada && entrada.activado && entrada.negocio) {
    return {
      ...entrada.negocio,
      claveAcceso: entrada.negocio.claveAcceso || entrada.claveAcceso || `${slug.toLowerCase()}-panel`,
    };
  }
  if (NEGOCIOS[slug]) return NEGOCIOS[slug];
  return null;
}

// Funciones exclusivas de Plan Pro: retroalimentación privada + alerta instantánea
// ante retroalimentación negativa, registro detallado toque por toque, reporte
// mensual (correo + PDF con picos/caídas por hora), exportación de reportes
// (CSV/PDF/Word), generador de contenido para redes, y comparación sectorial.
// El plan básico (pago único) solo incluye: tarjeta física + envío, redirección
// automática a Google, panel con historial y estadísticas resumidas, y acta de entrega.
// Si el negocio no tiene plan "pro", estas simplemente no se disparan — sin
// importar si el código las soporta técnicamente.
function esPro(negocio) {
  // Un solo plan: todo viene incluido con la tarjeta, sin mensualidad ni
  // distinción de plan. Se deja la función (en vez de borrar sus ~50 usos en
  // el resto del archivo) para no tener que tocar cada sección una por una —
  // así todo lo que antes dependía de "esPro" queda desbloqueado para todos.
  return !!negocio;
}

// Escapa HTML para que texto escrito por clientes (comentarios de quejas,
// nombres, etc.) nunca se interprete como código — sin esto, alguien podría
// escribir <script> en un comentario y que se ejecute cuando el negocio abra
// su panel o su correo de alerta. Se usa en TODO texto libre de usuario que
// se inserta en HTML.
// Sugerencia de cómo llamar cada tarjeta física extra, según el tipo de
// negocio — para que un restaurante piense en "Mesa 1", una peluquería en
// "Silla 1", etc. Es solo un placeholder en el formulario; el dueño puede
// escribir lo que quiera.
function sugerenciaEtiquetaTarjeta(categoria) {
  const palabras = {
    restaurante: "Mesa",
    peluqueria: "Silla",
    tienda: "Caja",
    clinica: "Consultorio",
  };
  return palabras[categoria] || "Tarjeta";
}

// Enlace seguro para un href: solo http(s), escapado. Si no sirve, "#".
function urlSegura(u) {
  try { const x = new URL(String(u || "")); return (x.protocol === "https:" || x.protocol === "http:") ? escaparHtml(x.href) : "#"; } catch { return "#"; }
}
function escaparHtml(texto) {
  return String(texto == null ? "" : texto)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Valida que un link realmente sea de Google Maps/Reseñas, para no dejar
// pasar por error un link equivocado que rompería la redirección de reseñas.
function esLinkGoogleValido(url) {
  const dominiosValidos = ["google.com", "g.page", "goo.gl", "maps.app.goo.gl"];
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    if (/["'<>\s]/.test(String(url))) return false; // nada que pueda salirse de un atributo
    const host = u.hostname.replace(/^www\./, "");
    return dominiosValidos.some((d) => host === d || host.endsWith("." + d));
  } catch {
    return false;
  }
}

// Lee una cookie sin depender de ningún paquete adicional (parseo manual del
// header Cookie), y arma el valor a guardar cuando alguien se autentica con
// éxito — así la clave no tiene que viajar en cada link del panel.
function leerCookie(req, nombre) {
  const cabecera = req.headers.cookie;
  if (!cabecera) return null;
  const partes = cabecera.split(";").map((c) => c.trim());
  for (const parte of partes) {
    const [k, ...v] = parte.split("=");
    if (k === nombre) { try { return decodeURIComponent(v.join("=")); } catch { return null; } }
  }
  return null;
}
// La cookie guarda una sesión de 30 días (tok_...), nunca la clave del negocio.
function ponerCookieSesion(res, slug, token) {
  const valor = token && String(token).startsWith("tok_") ? String(token) : generarLinkAccesoNegocio(slug, 30);
  res.append(
    "Set-Cookie",
    `tapin_sesion_${slug}=${encodeURIComponent(valor)}; Max-Age=${60 * 60 * 24 * 30}; Path=/; HttpOnly; Secure; SameSite=Lax`
  );
  return valor;
}
// Da la clave efectiva a usar: la de la URL si vino, si no la de la cookie de
// esa sesión — así una vez que entraste una vez con el link completo, las
// visitas siguientes no necesitan la clave visible en la URL.
function claveEfectiva(req, slug) {
  if (req.sinSesionCookie) return req.query.key || null; // enlace trampa desde otro sitio
  return req.query.key || leerCookie(req, `tapin_sesion_${slug}`) || null;
}

// Autoriza al admin (ADMIN_KEY) O al dueño del negocio con su propia clave,
// siempre que el negocio sea Pro — usado en las funciones que antes eran
// "solo admin" (quejas, contenido, exportes) para que el negocio también
// pueda entrar directamente con su clave de panel.
function autorizadoProNegocio(req, negocio, slug) {
  const key = slug ? claveEfectiva(req, slug) : req.query.key;
  if (adminSesionValida(req) || esClaveAdmin(key)) return true;
  if (!tieneClaveConfigurada(negocio)) return false;
  return claveNegocioValida(negocio, slug, key) && esPro(negocio);
}

// Detecta tipo de dispositivo de forma simple a partir del user-agent
function detectarDispositivo(userAgent = "") {
  const ua = userAgent.toLowerCase();
  if (ua.includes("iphone") || ua.includes("ipad")) return "iPhone/iPad";
  if (ua.includes("android")) return "Android";
  if (ua.includes("windows")) return "Windows";
  if (ua.includes("mac")) return "Mac";
  return "Desconocido";
}

// Calcula métricas de resumen para el dashboard: hoy, esta semana, último toque,
// y un mini-histograma de los últimos 7 días (para la barra tipo gráfica).
function calcularResumen(eventos) {
  const ahora = new Date();
  const inicioHoy = new Date(ahora);
  inicioHoy.setHours(0, 0, 0, 0);

  let hoy = 0;
  let semana = 0;
  const dias7 = new Array(7).fill(0); // [hace 6 dias, ..., hoy]
  const inicioSemana = new Date(inicioHoy);
  inicioSemana.setDate(inicioSemana.getDate() - 6);

  for (const e of eventos) {
    const fecha = new Date(e.fechaISO);
    if (fecha >= inicioHoy) hoy++;
    if (fecha >= inicioSemana) semana++;

    const diffDias = Math.floor((inicioHoy - new Date(fecha).setHours(0, 0, 0, 0)) / 86400000);
    if (diffDias >= 0 && diffDias < 7) {
      dias7[6 - diffDias]++;
    }
  }

  const ultimo = eventos.length ? eventos[eventos.length - 1] : null;

  return { hoy, semana, dias7, ultimo, total: eventos.length };
}

// Desglosa los toques por tarjeta física de origen (Mesa 1, Silla 2, etc.) —
// para negocios que vincularon varias tarjetas y quieren ver cuál se usa
// más. Los toques de la tarjeta principal (sin etiqueta) se agrupan como
// "Tarjeta principal". Reutiliza el mismo criterio de fechas que
// calcularResumen para que "Hoy" y "Esta semana" signifiquen lo mismo.
function calcularActividadPorOrigen(eventos) {
  const ahora = new Date();
  const inicioHoy = new Date(ahora);
  inicioHoy.setHours(0, 0, 0, 0);
  const inicioSemana = new Date(inicioHoy);
  inicioSemana.setDate(inicioSemana.getDate() - 6);

  const grupos = {};
  for (const e of eventos) {
    const clave = e.origen || "Tarjeta principal";
    if (!grupos[clave]) grupos[clave] = { etiqueta: clave, hoy: 0, semana: 0, total: 0, ultimo: null };
    const g = grupos[clave];
    const fecha = new Date(e.fechaISO);
    if (fecha >= inicioHoy) g.hoy++;
    if (fecha >= inicioSemana) g.semana++;
    g.total++;
    g.ultimo = e;
  }

  return Object.values(grupos).sort((a, b) => b.total - a.total);
}

// Actividad por hora (0-23) de UNA tarjeta en particular, en UN día en
// particular — para el selector "ver el día de esta mesa" en el panel.
// origen null/"" = la tarjeta principal. fechaStr en formato YYYY-MM-DD,
// interpretado en la zona horaria del negocio.
function horasPorTarjetaYFecha(eventos, origen, fechaStr, negocio) {
  const tz = zonaDe(negocio);
  const porHora = new Array(24).fill(0);
  let total = 0;
  for (const e of eventos) {
    const claveEvento = e.origen || "Tarjeta principal";
    const claveBuscada = origen || "Tarjeta principal";
    if (claveEvento !== claveBuscada) continue;
    const fecha = new Date(e.fechaISO);
    const fechaLocal = fecha.toLocaleDateString("en-CA", { timeZone: tz }); // YYYY-MM-DD
    if (fechaLocal !== fechaStr) continue;
    const hora = parseInt(fecha.toLocaleString("en-US", { timeZone: tz, hour: "2-digit", hour12: false }), 10) % 24;
    porHora[hora]++;
    total++;
  }
  const maxToques = Math.max(0, ...porHora);
  const picoHora = maxToques > 0 ? porHora.indexOf(maxToques) : null;
  return { porHora, picoHora, maxToques, total };
}

// Analiza la actividad por hora del día (0-23) durante el último mes, para
// identificar picos (horas de más movimiento) y caídas (horas muertas).
// También compara la última semana contra la anterior para ver si el pico
// de actividad está subiendo o bajando.
function analizarHoras(eventos, negocio) {
  const ahora = new Date();
  const hace30Dias = new Date(ahora);
  hace30Dias.setDate(hace30Dias.getDate() - 30);

  const porHora = new Array(24).fill(0);
  let totalMes = 0;

  for (const e of eventos) {
    const fecha = new Date(e.fechaISO);
    if (fecha < hace30Dias) continue;
    totalMes++;
    // Usamos la hora local del negocio, no la del servidor, para que el
    // pico/caída refleje la realidad del negocio (ej: hora de almuerzo real).
    const horaLocalStr = fecha.toLocaleString("en-US", { timeZone: zonaDe(negocio), hour: "2-digit", hour12: false });
    const hora = parseInt(horaLocalStr, 10) % 24;
    porHora[hora]++;
  }

  const maxToques = Math.max(...porHora);
  const horasConDatos = porHora.filter((v) => v > 0).length;
  const picoHora = porHora.indexOf(maxToques);

  // "Caída" = la hora con menos actividad, mirando solo horas dentro del
  // rango donde el negocio SÍ ha tenido algún toque alguna vez (para no
  // marcar como "caída" la 3am si el negocio nunca abre a esa hora).
  let horaCaida = null;
  let minToques = Infinity;
  const horasActivas = porHora
    .map((v, h) => ({ h, v }))
    .filter(({ h }) => porHora[h] > 0 || (h >= 6 && h <= 22)); // rango razonable de horario comercial
  horasActivas.forEach(({ h, v }) => {
    if (v < minToques) { minToques = v; horaCaida = h; }
  });

  // Comparativo semana actual vs semana anterior, en la hora pico detectada.
  const inicioSemanaActual = new Date(ahora);
  inicioSemanaActual.setDate(inicioSemanaActual.getDate() - 7);
  const inicioSemanaAnterior = new Date(ahora);
  inicioSemanaAnterior.setDate(inicioSemanaAnterior.getDate() - 14);

  let picoSemanaActual = 0;
  let picoSemanaAnterior = 0;
  for (const e of eventos) {
    const fecha = new Date(e.fechaISO);
    const horaLocalStr = fecha.toLocaleString("en-US", { timeZone: zonaDe(negocio), hour: "2-digit", hour12: false });
    const hora = parseInt(horaLocalStr, 10) % 24;
    if (hora !== picoHora) continue;
    if (fecha >= inicioSemanaActual) picoSemanaActual++;
    else if (fecha >= inicioSemanaAnterior) picoSemanaAnterior++;
  }

  return {
    porHora, totalMes, maxToques, picoHora, horaCaida, minToques: minToques === Infinity ? 0 : minToques,
    horasConDatos, picoSemanaActual, picoSemanaAnterior,
    tendenciaPico: picoSemanaActual - picoSemanaAnterior,
  };
}

// Idea 5: mirando TODO el histórico (no solo la última semana), ¿cuál día de
// la semana rinde menos? Necesita al menos 3 días distintos con datos para
// que la conclusión tenga algo de sentido — si no, devuelve null.
function diaMasFlojo(eventos, negocio) {
  const zona = zonaDe(negocio);
  const porDia = new Array(7).fill(0); // 0=domingo ... 6=sábado
  const mapaDia = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  for (const e of eventos) {
    const nombreCorto = new Date(e.fechaISO).toLocaleString("en-US", { timeZone: zona, weekday: "short" });
    porDia[mapaDia[nombreCorto]]++;
  }
  const conDatos = porDia.map((v, i) => ({ v, i })).filter((d) => d.v > 0);
  if (conDatos.length < 3) return null;
  const min = conDatos.reduce((a, b) => (b.v < a.v ? b : a));
  const nombres = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  return { dia: nombres[min.i], toques: min.v };
}

// Idea 6: compara esta semana contra el PROPIO promedio histórico del
// negocio (no contra el sector) — si cayó fuerte, avisa. Necesita algo de
// histórico acumulado para que el promedio signifique algo.
function alertaCaidaPropia(eventos, semanaActual) {
  if (eventos.length < 10) return null;
  const primerEvento = new Date(eventos[0].fechaISO);
  const semanasTranscurridas = Math.max(1, Math.round((Date.now() - primerEvento.getTime()) / (7 * 86400000)));
  const promedioSemanal = eventos.length / semanasTranscurridas;
  if (promedioSemanal < 3) return null; // muy poco volumen para que el aviso sirva de algo
  if (semanaActual < promedioSemanal * 0.6) {
    return {
      pctCaida: Math.round((1 - semanaActual / promedioSemanal) * 100),
      promedioSemanal: Math.round(promedioSemanal),
    };
  }
  return null;
}

// Idea 7: cuántos clientes CON CUENTA en Tapin han calificado este negocio 3
// veces o más — es la mejor señal de clientes recurrentes que ya tenemos,
// sin pedir ningún dato nuevo.
function contarClientesRecurrentes(slug) {
  const clientes = leerClientes();
  let recurrentes = 0;
  for (const id in clientes) {
    const visitas = (clientes[id].historial || []).filter((h) => h.slug === slug).length;
    if (visitas >= 3) recurrentes++;
  }
  return recurrentes;
}

// Idea 8: percentil del negocio dentro de su propia categoría y país, según
// toques de la última semana — sin exponer nombres de la competencia.
// Necesita al menos 3 negocios de la misma categoría para que un percentil
// tenga sentido.
function percentilCategoria(negocio, slug, todosNegocios, datos) {
  const pares = Object.entries(todosNegocios).filter(
    ([s, n]) => n.categoria === negocio.categoria && n.pais === negocio.pais
  );
  if (pares.length < 3) return null;
  const valores = pares.map(([s]) => calcularResumen((datos[s] && datos[s].eventos) || []).semana);
  const propio = calcularResumen((datos[slug] && datos[slug].eventos) || []).semana;
  const debajoOigual = valores.filter((v) => v <= propio).length;
  return Math.round((debajoOigual / valores.length) * 100);
}

// Idea 1/11: compara el mes calendario actual contra el mes calendario
// anterior (no "últimos 30 días" — mes de verdad, del 1 al 1).
function compararMesAnterior(eventos, negocio) {
  const zona = zonaDe(negocio);
  const ahora = new Date();
  const inicioMesActual = new Date(ahora.getFullYear(), ahora.getMonth(), 1);
  const inicioMesAnterior = new Date(ahora.getFullYear(), ahora.getMonth() - 1, 1);

  let mesActual = 0, mesAnterior = 0;
  for (const e of eventos) {
    const fecha = new Date(e.fechaISO);
    if (fecha >= inicioMesActual) mesActual++;
    else if (fecha >= inicioMesAnterior && fecha < inicioMesActual) mesAnterior++;
  }
  if (mesAnterior === 0) return { mesActual, mesAnterior, disponible: mesAnterior > 0 };
  const cambioPct = Math.round(((mesActual - mesAnterior) / mesAnterior) * 100);
  return { mesActual, mesAnterior, cambioPct, disponible: true };
}

// Idea 21: mismo mes calendario, pero contra el año pasado — solo funciona
// cuando ya hay un año de historia, así que casi siempre da null por ahora.
function compararAnioAnterior(eventos, negocio) {
  const ahora = new Date();
  const inicioMesActual = new Date(ahora.getFullYear(), ahora.getMonth(), 1);
  const inicioMesAnioPasado = new Date(ahora.getFullYear() - 1, ahora.getMonth(), 1);
  const finMesAnioPasado = new Date(ahora.getFullYear() - 1, ahora.getMonth() + 1, 1);

  let mesActual = 0, mesAnioPasado = 0;
  for (const e of eventos) {
    const fecha = new Date(e.fechaISO);
    if (fecha >= inicioMesActual) mesActual++;
    else if (fecha >= inicioMesAnioPasado && fecha < finMesAnioPasado) mesAnioPasado++;
  }
  if (mesAnioPasado === 0) return null; // no hay suficiente historia todavía
  const cambioPct = Math.round(((mesActual - mesAnioPasado) / mesAnioPasado) * 100);
  return { mesActual, mesAnioPasado, cambioPct };
}

// Idea 4: calendario tipo mapa de calor del mes actual — cuadrito por día,
// más oscuro entre más toques tuvo ese día.
function calendarioMes(eventos, negocio) {
  const zona = zonaDe(negocio);
  const ahora = new Date();
  const anio = ahora.getFullYear(), mes = ahora.getMonth();
  const diasEnMes = new Date(anio, mes + 1, 0).getDate();
  const conteo = new Array(diasEnMes + 1).fill(0);
  for (const e of eventos) {
    const fecha = new Date(e.fechaISO);
    if (fecha.getFullYear() === anio && fecha.getMonth() === mes) {
      conteo[fecha.getDate()]++;
    }
  }
  const max = Math.max(1, ...conteo);
  return { dias: conteo.slice(1), max, primerDiaSemana: new Date(anio, mes, 1).getDay() };
}

// Idea 20: progreso hacia la meta mensual que el negocio se puso.
function progresoMeta(eventos, metaMensual) {
  if (!metaMensual || metaMensual <= 0) return null;
  const ahora = new Date();
  const inicioMes = new Date(ahora.getFullYear(), ahora.getMonth(), 1);
  const toquesMes = eventos.filter((e) => new Date(e.fechaISO) >= inicioMes).length;
  return { toquesMes, metaMensual, pct: Math.min(100, Math.round((toquesMes / metaMensual) * 100)) };
}

// Proyeccion simple y transparente del cierre del mes basada en el ritmo real.
function proyeccionMes(eventos, negocio) {
  const ahora = new Date();
  const inicio = new Date(ahora.getFullYear(), ahora.getMonth(), 1);
  const fin = new Date(ahora.getFullYear(), ahora.getMonth() + 1, 0);
  const dia = ahora.getDate();
  const toquesMes = eventos.filter((e) => {
    const fecha = new Date(e.fechaISO);
    return fecha >= inicio && fecha <= ahora;
  }).length;
  const suficiente = dia >= 3 && toquesMes >= 3;
  const promedio = toquesMes / Math.max(1, dia);
  const proyectado = Math.max(toquesMes, Math.round(promedio * fin.getDate()));
  const nombreMes = ahora.toLocaleDateString("es-CO", { month: "long", year: "numeric", timeZone: zonaDe(negocio) });
  return {
    suficiente,
    nombreMes,
    toquesMes,
    proyectado,
    promedio: Math.round(promedio * 100) / 100,
    minimo: suficiente ? Math.max(toquesMes, Math.round(proyectado * 0.85)) : 0,
    maximo: suficiente ? Math.round(proyectado * 1.15) : 0,
    restantes: Math.max(0, fin.getDate() - dia),
  };
}

function proyeccionPeriodo(eventos, negocio, periodo) {
  const ahora = new Date();
  const inicioSemana = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
  inicioSemana.setHours(0, 0, 0, 0);
  const diaSemana = inicioSemana.getDay() || 7;
  inicioSemana.setDate(inicioSemana.getDate() - diaSemana + 1);
  const finSemana = new Date(inicioSemana);
  finSemana.setDate(finSemana.getDate() + 7);
  const configuraciones = {
    dia: { etiqueta: "1 día", inicio: new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate()), fin: new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate() + 1) },
    semana: { etiqueta: "1 semana", inicio: inicioSemana, fin: finSemana },
    mes: { etiqueta: "1 mes", inicio: new Date(ahora.getFullYear(), ahora.getMonth(), 1), fin: new Date(ahora.getFullYear(), ahora.getMonth() + 1, 1) },
    semestre: { etiqueta: "6 meses", inicio: new Date(ahora.getFullYear(), ahora.getMonth() < 6 ? 0 : 6, 1), fin: new Date(ahora.getFullYear(), ahora.getMonth() < 6 ? 6 : 12, 1) },
    anio: { etiqueta: "1 año", inicio: new Date(ahora.getFullYear(), 0, 1), fin: new Date(ahora.getFullYear() + 1, 0, 1) },
  };
  const config = configuraciones[periodo] || configuraciones.mes;
  const totalDias = Math.max(1, Math.round((config.fin - config.inicio) / 86400000));
  const transcurridos = Math.min(totalDias, Math.max(1, Math.floor((ahora - config.inicio) / 86400000) + 1));
  const restantes = Math.max(0, Math.ceil((config.fin - ahora) / 86400000));
  const toquesPeriodo = eventos.filter((e) => {
    const fecha = new Date(e.fechaISO);
    return fecha >= config.inicio && fecha <= ahora;
  }).length;
  const suficiente = periodo === "dia" ? toquesPeriodo >= 1 : toquesPeriodo >= 3;
  const promedio = toquesPeriodo / transcurridos;
  const proyectado = Math.max(toquesPeriodo, Math.round(promedio * totalDias));
  return {
    suficiente,
    periodo,
    etiqueta: config.etiqueta,
    nombrePeriodo: periodo === "anio" ? `${config.etiqueta} ${ahora.getFullYear()}` : config.etiqueta,
    toquesMes: toquesPeriodo,
    proyectado,
    promedio: Math.round(promedio * 100) / 100,
    minimo: suficiente ? Math.max(toquesPeriodo, Math.round(proyectado * 0.85)) : 0,
    maximo: suficiente ? Math.round(proyectado * 1.15) : 0,
    restantes,
  };
}

function barraSemana(dias7) {
  const max = Math.max(1, ...dias7);
  const nombresDias = [];
  const ahora = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(ahora);
    d.setDate(d.getDate() - i);
    nombresDias.push(d.toLocaleDateString("es-CO", { weekday: "short" }));
  }
  return dias7
    .map((v, i) => {
      const alturaPx = 10 + Math.round((v / max) * 82);
      const esPico = v > 0 && v === Math.max(...dias7);
      const colorBarra = esPico
        ? `linear-gradient(180deg,#F7D77D,${MARCA.oro})`
        : `linear-gradient(180deg,#2C9560,${MARCA.verde})`;
      return `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:8px;flex:1;height:100%;">
          <div style="font-size:0.75rem;font-weight:800;color:${esPico ? "#8A6200" : MARCA.textoSuave};line-height:1;">${v}</div>
          <div style="width:100%;max-width:34px;height:${alturaPx}px;background:${colorBarra};border-radius:6px 6px 2px 2px;box-shadow:inset 0 1px rgba(255,255,255,.28);"></div>
          <div style="font-size:0.62rem;color:#999;text-transform:capitalize;line-height:1;">${nombresDias[i]}</div>
        </div>`;
    })
    .join("");
}

// Gráfica de 24 barras (una por hora) para mostrar los picos de actividad del
// día. Se usa en el panel del negocio junto a analizarHoras().
function barraHoras(porHora, picoHora) {
  const max = Math.max(1, ...porHora);
  return porHora
    .map((v, h) => {
      const alturaPx = 4 + Math.round((v / max) * 64);
      const color = h === picoHora && v > 0 ? MARCA.oro : MARCA.verde;
      return `<div style="flex:1;height:${alturaPx}px;background:${color};border-radius:2px 2px 0 0;" title="${h}:00 — ${v} toques"></div>`;
    })
    .join("");
}

// Gráfica de línea con área rellena (SVG) — puramente visual, se le pasa un
// arreglo de valores ya calculados en otro lado (ej. calendario.dias) y solo
// dibuja la curva; no calcula ni inventa ningún dato nuevo.
function graficaLinea(valores, { alto = 90, color = MARCA.verde } = {}) {
  const datos = valores && valores.length ? valores : [0];
  const max = Math.max(1, ...datos);
  const ancho = 100; // porcentual, escala con el contenedor vía viewBox
  const paso = datos.length > 1 ? ancho / (datos.length - 1) : 0;
  const puntos = datos.map((v, i) => {
    const x = i * paso;
    const y = alto - (v / max) * (alto - 10) - 5;
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });
  const lineaPath = "M" + puntos.join(" L");
  const areaPath = `${lineaPath} L${ancho},${alto} L0,${alto} Z`;
  return `<svg viewBox="0 0 ${ancho} ${alto}" preserveAspectRatio="none" style="width:100%;height:${alto}px;display:block;">
    <path d="${areaPath}" fill="${color}" opacity="0.12" stroke="none"/>
    <path d="${lineaPath}" fill="none" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

function registrarToque(slug, req, negocio, origen = null) {
  const datos = leerDatos();
  if (!datos[slug]) {
    datos[slug] = { total: 0, eventos: [] };
  }

  const ahora = new Date();
  const tz = zonaDe(negocio);

  const evento = {
    fechaISO: ahora.toISOString(), // fecha exacta en formato estándar (para guardar/exportar)
    fechaLegible: ahora.toLocaleString("es-CO", { timeZone: tz }), // ej: 27/6/2026, 9:14:32 a. m. (hora local del negocio)
    dispositivo: detectarDispositivo(req.headers["user-agent"]),
    origen: origen || null, // etiqueta de la tarjeta física que lo generó (ej. "Mesa 2") — null = la tarjeta principal
  };

  datos[slug].total += 1;
  datos[slug].eventos.push(evento);

  // Para no crecer infinito, guardamos los últimos 2000 eventos por negocio
  if (datos[slug].eventos.length > 2000) {
    datos[slug].eventos = datos[slug].eventos.slice(-2000);
  }

  guardarDatos(datos);
  return evento;
}

function guardarTestimonio(slug, frase, valor, negocio) {
  const datos = leerDatos();
  if (!datos[slug]) datos[slug] = { total: 0, eventos: [] };
  if (!datos[slug].testimonios) datos[slug].testimonios = [];
  const ahora = new Date();
  datos[slug].testimonios.push({
    fechaISO: ahora.toISOString(),
    fechaLegible: ahora.toLocaleString("es-CO", { timeZone: zonaDe(negocio) }),
    frase,
    valor,
  });
  guardarDatos(datos);
}

// Promedio de las calificaciones positivas que sí pasan el filtro de Tapin.
// Las quejas privadas no se mezclan porque no son reseñas publicadas.
function promedioEstrellasFiltradas(testimonios, quejas = []) {
  const valores = [...(testimonios || []), ...(quejas || [])]
    .map((t) => t.valor == null && Object.prototype.hasOwnProperty.call(t, "comentario") ? 3 : Number(t.valor))
    .filter((v) => Number.isFinite(v) && v >= 1 && v <= 5);
  if (!valores.length) return null;
  return Math.round((valores.reduce((suma, valor) => suma + valor, 0) / valores.length) * 10) / 10;
}

function guardarQueja(slug, comentario, negocio, telefono = "", valor = null) {
  const datos = leerDatos();
  if (!datos[slug]) datos[slug] = { total: 0, eventos: [] };
  if (!datos[slug].quejas) datos[slug].quejas = [];
  const ahora = new Date();
  datos[slug].quejas.push({
    fechaISO: ahora.toISOString(),
    fechaLegible: ahora.toLocaleString("es-CO", { timeZone: zonaDe(negocio) }),
    comentario,
    telefono,
    valor: Number.isFinite(Number(valor)) && Number(valor) >= 1 && Number(valor) <= 5 ? Number(valor) : null,
    estado: "pendiente", // pendiente | contactado | resuelto
  });
  guardarDatos(datos);

  // Alerta instantánea (solo Pro): el dueño se entera de la queja apenas
  // llega, no hasta el reporte mensual. No bloquea la respuesta al cliente
  // si el correo falla — es un "fire and forget" a propósito. Solo se manda
  // al instante si el negocio eligió frecuencia "instantánea" — si eligió
  // resumen diario o semanal, esta queja se junta con las demás y se manda
  // agrupada desde /enviar-resumenes-quejas (ver más abajo).
  const frecuenciaQuejas = (negocio.alertas && negocio.alertas.frecuenciaQuejas) || "instantanea";
  const quiereAlertas = (!negocio.alertas || negocio.alertas.quejas !== false) && frecuenciaQuejas === "instantanea";
  if (esPro(negocio) && negocio.email && quiereAlertas) {
    enviarEmail(
      negocio.email,
      `⚠️ Nueva queja privada en ${negocio.nombre}`,
      `<p>Un cliente dejó una calificación negativa y este comentario privado:</p>
       <p style="background:#F8F4EC;padding:14px;border-radius:8px;">"${escaparHtml(comentario)}"</p>
       ${telefono ? `<p>Teléfono de contacto: <b>${escaparHtml(telefono)}</b></p>` : ""}
       <p>Puedes verla y marcarla como contactada/resuelta en tu panel Pro.</p>`
    ).catch((err) => console.error("[alerta queja] Error enviando correo:", err.message));
  }
}

// Genera recomendaciones automáticas simples (reglas si-entonces) a partir de los
// datos ya calculados — esto es lo que convierte "te muestro números" en
// "te doy un consejo basado en tus números" (punto 8).
function generarRecomendaciones(eventos, r, negocio) {
  const recos = [];
  const tz = zonaDe(negocio);

  // Regla 1: comparación semana actual vs. semana anterior
  const ahora = new Date();
  const inicioHoy = new Date(ahora);
  inicioHoy.setHours(0, 0, 0, 0);
  const inicioSemanaAnterior = new Date(inicioHoy);
  inicioSemanaAnterior.setDate(inicioSemanaAnterior.getDate() - 13);
  const finSemanaAnterior = new Date(inicioHoy);
  finSemanaAnterior.setDate(finSemanaAnterior.getDate() - 6);

  let semanaAnterior = 0;
  for (const e of eventos) {
    const f = new Date(e.fechaISO);
    if (f >= inicioSemanaAnterior && f < finSemanaAnterior) semanaAnterior++;
  }

  if (semanaAnterior > 0) {
    const cambio = (r.semana - semanaAnterior) / semanaAnterior;
    if (cambio <= -0.3) {
      recos.push(
        `Tu actividad bajó ${Math.round(Math.abs(cambio) * 100)}% esta semana comparado con la anterior. Revisa si la tarjeta sigue visible y en buen estado.`
      );
    } else if (cambio >= 0.3) {
      recos.push(
        `Tu actividad subió ${Math.round(cambio * 100)}% esta semana comparado con la anterior. Lo que estás haciendo está funcionando, sigue así.`
      );
    }
  }

  // Regla 2: inactividad reciente
  if (r.ultimo) {
    const diasSinToque = Math.floor((ahora - new Date(r.ultimo.fechaISO)) / 86400000);
    if (diasSinToque >= 3) {
      recos.push(
        `Llevas ${diasSinToque} días sin ningún toque registrado. Confirma que la tarjeta esté en un lugar visible y que el chip no esté dañado.`
      );
    }
  } else {
    recos.push("Todavía no se ha registrado ningún toque. Confirma que la tarjeta esté colocada en un lugar visible para tus clientes.");
  }

  // Regla 3: hora/día pico de la semana, usando la hora LOCAL del negocio (no la del servidor)
  const conteoPorDiaHora = {};
  for (const e of eventos) {
    const f = new Date(e.fechaISO);
    const dia = f.toLocaleDateString("es-CO", { timeZone: tz, weekday: "long" });
    const horaLocal = parseInt(f.toLocaleString("es-CO", { timeZone: tz, hour: "2-digit", hour12: false }), 10);
    const bloque = horaLocal < 12 ? "en la mañana" : horaLocal < 18 ? "en la tarde" : "en la noche";
    const clave = `${dia} ${bloque}`;
    conteoPorDiaHora[clave] = (conteoPorDiaHora[clave] || 0) + 1;
  }
  const entradas = Object.entries(conteoPorDiaHora).sort((a, b) => b[1] - a[1]);
  if (entradas.length > 0 && entradas[0][1] >= 3) {
    recos.push(`Tu momento de mayor actividad es ${entradas[0][0]}. Considera reforzar al personal para pedir reseñas en ese horario.`);
  }

  if (recos.length === 0) {
    recos.push("Todo se ve estable. Sigue usando la tarjeta con normalidad.");
  }

  return recos;
}

// Junta los negocios configurados a mano (NEGOCIOS) con los activados por código.
// Se usa en el panel principal y en las comparaciones de sector.
function todosLosNegocios() {
  const codigos = leerCodigos();
  const dinamicos = {};
  for (const codigo in codigos) {
    if (codigos[codigo].desactivado) continue;
    if (codigos[codigo].activado && codigos[codigo].negocio) {
      dinamicos[codigo] = {
        ...codigos[codigo].negocio,
        // Compatibilidad con tarjetas activadas antes de guardar la clave.
        // Conserva la clave existente y solo crea una de respaldo si falta.
        claveAcceso: codigos[codigo].negocio.claveAcceso || codigos[codigo].claveAcceso || `${codigo.toLowerCase()}-panel`,
      };
    }
  }
  const resultado = { ...NEGOCIOS, ...dinamicos };
  for (const slug in codigos) {
    if (codigos[slug].desactivado) delete resultado[slug];
  }
  return resultado;
}

// Calcula el promedio de toques (últimos 7 días) de los negocios de la misma categoría,
// excluyendo al propio negocio. Sirve para el comparativo "vs. promedio del sector" (punto 9).
function promedioSector(categoria, slugActual, datos) {
  const todos = todosLosNegocios();
  const pares = Object.entries(todos).filter(
    ([slug, n]) => n.categoria === categoria && slug !== slugActual
  );
  if (pares.length === 0) return null;
  const total = pares.reduce((acc, [slug]) => {
    const eventos = (datos[slug] && datos[slug].eventos) || [];
    return acc + calcularResumen(eventos).semana;
  }, 0);
  return Math.round(total / pares.length);
}

// Lista blanca de frases válidas de testimonio — se usa tanto para mostrar
// los chips en /calificar como para VALIDAR que lo que llega a /testimonio
// (que viaja como parámetro en la URL) sea de verdad una de estas frases y
// no texto arbitrario. Sin esto, alguien podría armar un link con cualquier
// texto en "?frase=" y ese texto terminaría metido sin control en el prompt
// que le mandamos a la IA para generar el caption (inyección de prompt).
const FRASES_POR_CATEGORIA = {
  restaurante: ["Excelente atención", "Muy buena comida", "Ambiente increíble", "Rápido y eficiente", "Lo recomiendo 100%", "Volveré seguro"],
  peluqueria: ["Excelente atención", "Quedé feliz con el resultado", "Ambiente muy agradable", "Rápido y puntual", "Lo recomiendo 100%", "Volveré seguro"],
  tienda: ["Excelente atención", "Buenos precios", "Gran variedad", "Rápido y eficiente", "Lo recomiendo 100%", "Volveré seguro"],
  clinica: ["Excelente atención", "Muy profesionales", "Instalaciones impecables", "Puntualidad", "Lo recomiendo 100%", "Volveré seguro"],
  otro: ["Excelente atención", "Muy buen servicio", "Ambiente increíble", "Rápido y eficiente", "Lo recomiendo 100%", "Volveré seguro"],
};
const TODAS_LAS_FRASES_VALIDAS = new Set(Object.values(FRASES_POR_CATEGORIA).flat());

// ---------- Rutas ----------

// Esta es la URL que va en el QR o se programa en el chip NFC de la tarjeta Tapin.
// En vez de redirigir directo a Google, primero muestra una pantalla rápida
// de "¿cómo te fue?" — si la respuesta es positiva, lo manda a Google;
// si es negativa, lo manda a un formulario privado en vez de exponerlo en público.
// Ejemplo: https://tu-dominio.com/r/mi-negocio
app.get("/r/:slug", (req, res) => {
  const { slug: slugTocado } = req.params;

  // Una tarjeta "vinculada" (agregada como repuesto/extra, o puesta en una
  // mesa/silla específica desde el panel de un negocio ya existente) no
  // tiene su propio negocio — solo apunta al slug real. Cualquier toque de
  // esa tarjeta física se cuenta como un toque más del negocio al que está
  // vinculada (sin crear una sede aparte), pero guardamos su etiqueta para
  // poder ver la actividad de cada mesa/silla por separado en el panel.
  const codigosRaw = leerCodigos();
  const entradaVinculada = codigosRaw[slugTocado];
  const slug = entradaVinculada && entradaVinculada.alias ? entradaVinculada.alias : slugTocado;
  const origen = entradaVinculada && entradaVinculada.alias ? (entradaVinculada.etiqueta || slugTocado) : null;

  const negocio = obtenerNegocio(slug);

  if (!negocio) {
    const codigos = leerCodigos();
    if (codigos[slug] && !codigos[slug].activado) {
      return res.redirect(302, `/mis-negocios?codigo=${slug}`);
    }
    return res.status(404).send("Negocio no encontrado. Revisa el enlace de la tarjeta NFC.");
  }

  // Restaurante recién registrado que aún no pone su enlace de Google.
  if (!negocio.googleUrl) {
    return res.status(404).send(`<p style="font-family:sans-serif;padding:40px;text-align:center;">Este negocio todavía no tiene su enlace de reseñas de Google.</p>`);
  }

  registrarToque(slug, req, negocio, origen);

  // Sin filtro de calificación — todos los negocios mandan al cliente
  // directo a dejar su reseña en Google.
  return res.redirect(302, negocio.googleUrl);
});


// Panel visual: una tarjeta por negocio con totales de hoy, semana, y mini gráfica.
// Visítalo así: https://tu-dominio.com/stats?key=TU_CLAVE
// Panel de generación y administración de códigos de activación.
// Genera un código por cada tarjeta física ANTES de saber a qué negocio va.
// Visítalo así: https://tu-dominio.com/codigos?key=TU_CLAVE
// Página para crear y editar negocios directamente desde el navegador,
// sin tener que tocar el código ni redesplegar en Render.
// Visítalo así: https://tu-dominio.com/editar?key=TU_CLAVE
// Claves de negocios recién creados, para mostrarlas una vez (solo en memoria).
const avisosClaveNueva = new Map();
app.get("/editar", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  // Nunca se copia ?key= de la URL al HTML: solo vale la clave real.
  const key = ADMIN_KEY;
  const todos = todosLosNegocios();
  const avisoNuevo = avisosClaveNueva.get(String(req.query.aviso || ""));
  if (avisoNuevo) avisosClaveNueva.delete(String(req.query.aviso));
  if (avisoNuevo && avisoNuevo.hasta < Date.now()) avisoNuevo.clave = "(ya venció: cámbiala desde Editar)";

  const filas = Object.entries(todos)
    .map(([slug, n]) => {
      return `<tr>
        <td><b>${escaparHtml(n.nombre)}</b></td>
        <td><code class="codigo">/r/${slug}</code></td>
        <td>${escaparHtml(n.categoria || "—")}</td>
        <td><a href="/editar/${slug}?key=${key}">Editar</a> &nbsp;·&nbsp; <a href="/editar/${slug}/quitar?key=${key}" style="color:${MARCA.rojo};">Quitar</a></td>
      </tr>`;
    })
    .join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Editar negocios — Tapin</title>
        <style>
          ${ESTILO_BASE}
          table{border-collapse:collapse;width:100%;background:#fff;border-radius:12px;overflow:hidden;border:1px solid ${MARCA.borde};}
          th,td{padding:12px 16px;text-align:left;font-size:0.86rem;border-bottom:1px solid ${MARCA.borde};}
          th{background:${MARCA.verdeOscuro};color:#fff;font-size:0.74rem;text-transform:uppercase;letter-spacing:0.04em;}
          .codigo{background:${MARCA.verdeClaro};padding:3px 8px;border-radius:6px;font-family:monospace;}
          a{font-weight:600;text-decoration:none;}
          .btn-nuevo{display:inline-block;background:${MARCA.verdeOscuro};color:#fff;padding:11px 20px;border-radius:9px;
                     font-weight:700;font-size:0.88rem;text-decoration:none;margin-bottom:20px;}
          .btn-nuevo:hover{background:${MARCA.verde};}
        </style>
      </head>
      <body>
        <div class="topbar">
          <div>${logoSvg("#FFFFFF", 30)}</div>
          <a class="back" href="/stats?key=${key}">&larr; Volver al panel</a>
        </div>
        <div class="content">
          <div class="eyebrow">Administración</div>
          <h1 class="titulo-pagina">Negocios</h1>
          <div class="subtitulo">Crea o edita negocios directamente, sin tocar código.</div>
          <ul style="list-style:none;padding:14px 16px;margin:0 0 18px;border:1px solid ${MARCA.borde};border-radius:12px;background:#fff;">
            ${estadoServidor().map((x) => `<li style="padding:4px 0;color:${x.ok ? MARCA.verdeOscuro : MARCA.rojo};font-weight:${x.ok ? 500 : 700};">${x.ok ? "✓" : "✗"} ${escaparHtml(x.ok ? x.si : x.no)}</li>`).join("")}
          </ul>

          <a class="btn-nuevo" href="/editar/nuevo?key=${key}">+ Agregar negocio nuevo</a>

          ${avisoNuevo ? `
          <div style="background:${MARCA.verdeClaro};color:${MARCA.verdeOscuro};border-radius:10px;padding:14px 18px;margin-bottom:20px;font-size:0.86rem;">
            <b>Negocio "${escaparHtml(avisoNuevo.slug)}" creado.</b> Su clave de panel es: <code style="background:#fff;padding:2px 8px;border-radius:6px;">${escaparHtml(avisoNuevo.clave)}</code>
            — apúntala ahora, no se vuelve a mostrar (queda cifrada de aquí en adelante).
          </div>
          ` : ""}

          <table>
            <tr><th>Nombre</th><th>Enlace de toque</th><th>Categoría</th><th></th></tr>
            ${filas || "<tr><td colspan='4'>Todavía no hay negocios.</td></tr>"}
          </table>
        </div>
      </body>
    </html>
  `);
});

// Formulario para crear un negocio nuevo directamente (sin pasar por código de activación).
app.get("/editar/nuevo", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  // Nunca se copia ?key= de la URL al HTML: solo vale la clave real.
  const key = ADMIN_KEY;
  res.send(formularioNegocio({ titulo: "Agregar negocio nuevo", accion: `/editar/nuevo?key=${key}`, key }));
});

app.post("/editar/nuevo", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const { nombre, googleUrl, categoria, pais, email, plan, direccion, lat, lng } = req.body;
  if (!nombre || !googleUrl) {
    return res.status(400).send("Faltan datos: nombre y enlace de Google son obligatorios.");
  }

  const codigos = leerCodigos();
  let slug;
  do {
    slug = generarCodigo();
  } while (codigos[slug] || NEGOCIOS[slug]);

  // Aleatoria: el código del negocio es público (va en el QR), así que no puede ser la base de la clave.
  const claveGenerada = `${slug.toLowerCase()}-${crypto.randomBytes(6).toString("hex")}`;
  const { salt: saltNuevo, hash: hashNuevo } = hashClaveNegocio(claveGenerada);
  codigos[slug] = {
    activado: true,
    creado: new Date().toISOString(),
    activadoEl: new Date().toISOString(),
    negocio: {
      nombre,
      googleUrl,
      categoria: categoria || "otro",
      pais: pais || "colombia",
      claveAccesoHash: hashNuevo,
      claveAccesoSalt: saltNuevo,
      email: email || "",
      plan: plan === "pro" ? "pro" : "basico",
      direccion: direccion || "",
      lat: lat ? parseFloat(lat) : null,
      lng: lng ? parseFloat(lng) : null,
    },
  };
  guardarCodigos(codigos);
  registrarAuditoriaGlobal("crear_negocio", `Negocio "${nombre}" (${slug}) creado directamente desde /editar/nuevo`, req);

  // La clave se muestra una sola vez, sin pasar por la dirección de la página.
  const aviso = generarToken();
  avisosClaveNueva.set(aviso, { slug, clave: claveGenerada, hasta: Date.now() + 10 * 60 * 1000 });
  res.redirect(`/editar?aviso=${aviso}`);
});

// Editar un negocio dinámico existente (creado por código de activación o desde /editar/nuevo).
app.get("/editar/:slug", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) {
    return res.status(404).send("Negocio no encontrado.");
  }
  // Nunca se copia ?key= de la URL al HTML: solo vale la clave real.
  const key = ADMIN_KEY;
  res.send(formularioNegocio({
    titulo: `Editar — ${negocio.nombre}`,
    accion: `/editar/${slug}?key=${key}`,
    key,
    valores: negocio,
    slug,
  }));
});

app.post("/editar/:slug", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const { slug } = req.params;
  const negocioActual = obtenerNegocio(slug);
  if (!negocioActual) {
    return res.status(404).send("Negocio no encontrado.");
  }
  const { nombre, googleUrl, categoria, pais, email, plan, direccion, lat, lng } = req.body;
  if (!nombre || !googleUrl) {
    return res.status(400).send("Faltan datos: nombre y enlace de Google son obligatorios.");
  }

  // Si el negocio venía del código (NEGOCIOS) y aún no tiene override, lo creamos ahora.
  // Esto sobreescribe esa entrada sin tocar server.js ni redesplegar.
  const codigos = leerCodigos();
  if (!codigos[slug]) {
    codigos[slug] = { activado: true, creado: new Date().toISOString() };
  }
  codigos[slug].activado = true;
  codigos[slug].activadoEl = new Date().toISOString();
  // Preserva la clave de acceso tal cual estaba (cifrada o, si es una cuenta
  // vieja, en texto plano) — este formulario no la toca. Solo si el negocio
  // NUNCA tuvo ninguna clave configurada le generamos una por defecto.
  const claveExistente = (codigos[slug].negocio && codigos[slug].negocio.claveAccesoHash) ? {
    claveAccesoHash: codigos[slug].negocio.claveAccesoHash,
    claveAccesoSalt: codigos[slug].negocio.claveAccesoSalt,
  } : negocioActual.claveAccesoHash ? {
    claveAccesoHash: negocioActual.claveAccesoHash,
    claveAccesoSalt: negocioActual.claveAccesoSalt,
  } : (codigos[slug].negocio && codigos[slug].negocio.claveAcceso) ? {
    claveAcceso: codigos[slug].negocio.claveAcceso,
  } : negocioActual.claveAcceso ? {
    claveAcceso: negocioActual.claveAcceso,
  } : (() => {
    const { salt, hash } = hashClaveNegocio(crypto.randomBytes(24).toString("hex"));
    return { claveAccesoHash: hash, claveAccesoSalt: salt };
  })();
  // Se conserva todo lo demás del negocio (tarjeta, plan, precio, dueño...): solo cambian estos campos.
  codigos[slug].negocio = {
    ...(codigos[slug].negocio || {}),
    nombre,
    googleUrl,
    categoria: categoria || "otro",
    pais: pais || negocioActual.pais || "colombia",
    ...claveExistente,
    email: email || negocioActual.email || "",
    plan: plan === "pro" ? "pro" : "basico",
    direccion: direccion || "",
    lat: lat ? parseFloat(lat) : null,
    lng: lng ? parseFloat(lng) : null,
  };
  guardarCodigos(codigos);
  const planCambio = negocioActual.plan !== (plan === "pro" ? "pro" : "basico");
  registrarAuditoriaGlobal(
    "editar_negocio",
    `Negocio "${nombre}" (${slug}) editado desde /editar${planCambio ? ` — plan cambiado de "${negocioActual.plan}" a "${plan === "pro" ? "pro" : "basico"}"` : ""}`,
    req
  );

  res.redirect(`/editar?key=${req.query.key}`);
});
// Pantalla de confirmación antes de quitar una tarjeta (para evitar borrados accidentales).
app.get("/editar/:slug/quitar", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  // Nunca se copia ?key= de la URL al HTML: solo vale la clave real.
  const key = ADMIN_KEY;

  res.send(`
    <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Quitar tarjeta — Tapin</title>
      <style>
        ${ESTILO_BASE}
        .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;}
        .btn-peligro{background:${MARCA.rojo};color:#fff;border:none;border-radius:9px;padding:13px;
                     font-size:0.95rem;font-weight:700;cursor:pointer;width:100%;margin-top:10px;}
        .btn-cancelar{display:block;text-align:center;margin-top:14px;color:${MARCA.textoSuave};font-size:0.85rem;}
      </style></head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Atención</div>
          <h1 class="titulo-pagina">¿Quitar esta tarjeta?</h1>
          <div class="subtitulo">Vas a quitar <b>${escaparHtml(negocio.nombre)}</b> del panel.</div>
          <div class="form-card">
            <p style="font-size:0.88rem;color:${MARCA.textoSuave};line-height:1.5;">
              La tarjeta deja de redirigir a Google y desaparece del panel. El historial de toques que ya tiene
              <b>no se borra</b> — si más adelante reactivas este código o creas otro negocio con el mismo slug,
              ese historial sigue ahí.
            </p>
            <form method="POST" action="/editar/${slug}/quitar?key=${key}">
              <button type="submit" class="btn-peligro">Sí, quitar esta tarjeta</button>
            </form>
            <a class="btn-cancelar" href="/editar?key=${key}">Cancelar</a>
          </div>
        </div>
      </body>
    </html>
  `);
});

// Procesa la desactivación: la tarjeta deja de funcionar y desaparece del panel,
// pero el historial de toques queda guardado en data.json por si se reactiva después.
app.post("/editar/:slug/quitar", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const codigos = leerCodigos();
  if (!codigos[slug]) {
    codigos[slug] = { creado: new Date().toISOString() };
  }
  codigos[slug].activado = false;
  codigos[slug].desactivado = true;
  codigos[slug].desactivadoEl = new Date().toISOString();
  guardarCodigos(codigos);
  registrarAuditoriaGlobal("quitar_negocio", `Negocio "${negocio.nombre}" (${slug}) desactivado desde /editar`, req);

  res.redirect(`/editar?key=${req.query.key}`);
});

// Plantilla reutilizable del formulario de crear/editar negocio.
function formularioNegocio({ titulo, accion, key, valores = {}, slug = null }) {
  const categorias = ["restaurante", "peluqueria", "tienda", "clinica", "otro"];
  const opciones = categorias
    .map((c) => `<option value="${c}" ${valores.categoria === c ? "selected" : ""}>${c.charAt(0).toUpperCase() + c.slice(1)}</option>`)
    .join("");

  const paises = {
    colombia: "Colombia",
    panama: "Panamá",
    paraguay: "Paraguay",
    miami: "Estados Unidos (Miami)",
  };
  const opcionesPais = Object.entries(paises)
    .map(([valor, etiqueta]) => `<option value="${valor}" ${valores.pais === valor ? "selected" : ""}>${etiqueta}</option>`)
    .join("");

  return `
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${escaparHtml(titulo)} — Tapin</title>
        <style>
          ${ESTILO_BASE}
          .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;
                     box-shadow:0 8px 24px rgba(11,61,44,0.06);}
          label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin:14px 0 6px;}
          label:first-of-type{margin-top:0;}
          input,select{width:100%;padding:11px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.92rem;font-family:inherit;}
          button{margin-top:22px;width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;
                 padding:13px;font-size:0.95rem;font-weight:700;cursor:pointer;}
          button:hover{background:${MARCA.verde};}
          .quitar-link{display:block;text-align:center;margin-top:16px;color:${MARCA.rojo};font-size:0.84rem;font-weight:600;text-decoration:none;}
        </style>
      </head>
      <body>
        <div class="topbar">
          <div>${logoSvg("#FFFFFF", 30)}</div>
          <a class="back" href="/editar?key=${key}">&larr; Volver</a>
        </div>
        <div class="content">
          <div class="eyebrow">Negocio</div>
          <h1 class="titulo-pagina">${escaparHtml(titulo)}</h1>
          <div class="subtitulo">Los cambios quedan activos de inmediato, sin redesplegar nada.</div>

          <div class="form-card">
            <form method="POST" action="${accion}">
              <label>Nombre del negocio</label>
              <input type="text" name="nombre" required value="${escaparHtml(valores.nombre || "")}" placeholder="Ej: Restaurante La 21">

              <label>Enlace de reseñas de Google</label>
              <input type="url" name="googleUrl" required value="${escaparHtml(valores.googleUrl || "")}" placeholder="https://g.page/r/.../review">

              <label>Email del negocio (alertas y reportes llegan aquí)</label>
              <input type="email" name="email" required value="${escaparHtml(valores.email || "")}" placeholder="dueno@negocio.com">

              <label>Plan</label>
              <select name="plan">
                <option value="basico" ${valores.plan !== "pro" ? "selected" : ""}>Básico ($${PRECIO_BASICO_COP.toLocaleString("es-CO")} — envío incluido, todas las estadísticas)</option>
                <option value="pro" ${valores.plan === "pro" ? "selected" : ""}>Pro ($${PRECIO_PRO_COP.toLocaleString("es-CO")}/mes — retroalimentación privada + alertas + reporte mensual)</option>
              </select>

              <label>Dirección (aparece en el mapa público de /descubre)</label>
              <input type="text" name="direccion" value="${escaparHtml(valores.direccion || "")}" placeholder="Cra 7 # 12-34, Chía">

              <label>Latitud (opcional, para el mapa)</label>
              <input type="text" name="lat" value="${escaparHtml(valores.lat)}" placeholder="4.8617">

              <label>Longitud (opcional, para el mapa)</label>
              <input type="text" name="lng" value="${escaparHtml(valores.lng)}" placeholder="-74.0397">

              <label>Categoría</label>
              <select name="categoria">${opciones}</select>

              <label>País (define la hora local de los reportes)</label>
              <select name="pais">${opcionesPais}</select>

              <button type="submit">Guardar</button>
            </form>
            ${slug ? `<a class="quitar-link" href="/editar/${slug}/quitar?key=${key}">Quitar esta tarjeta</a>` : ""}
          </div>
        </div>
      </body>
    </html>
  `;
}


// Panel de generación y administración de códigos de activación.
// Genera un código por cada tarjeta física ANTES de saber a qué negocio va.
// Visítalo así: https://tu-dominio.com/codigos?key=TU_CLAVE
app.get("/codigos", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }

  const codigos = leerCodigos();
  // Nunca se copia ?key= de la URL al HTML: solo vale la clave real.
  const key = ADMIN_KEY;
  const negociosTodos = todosLosNegocios();

  const filas = Object.entries(codigos)
    .sort((a, b) => new Date(b[1].creado) - new Date(a[1].creado))
    .map(([codigo, info]) => {
      const nombreMostrado = info.alias
        ? `${(negociosTodos[info.alias] || {}).nombre || info.alias} (tarjeta vinculada)`
        : info.negocio && info.negocio.nombre;
      const estado = info.activado
        ? `<span class="pill pill-on">Activado — ${escaparHtml(nombreMostrado || "?")}</span>`
        : `<span class="pill pill-off">Sin activar</span>`;
      const accion = info.activado
        ? `<a href="/stats?key=${key}">Ver en el panel</a>`
        : `<a href="/activar/${codigo}" target="_blank">Activar ahora</a>`;
      const urlTarjeta = `${req.protocol}://${req.get("host")}/r/${codigo}`;
      return `<tr>
        <td><code class="codigo">${codigo}</code></td>
        <td>${estado}</td>
        <td class="url-cell">${urlTarjeta}</td>
        <td>${accion}</td>
      </tr>`;
    })
    .join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Códigos de activación — Tapin</title>
        <style>
          ${ESTILO_BASE}
          .panel-generar{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:22px 24px;margin-bottom:28px;max-width:480px;}
          .panel-generar label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin-bottom:6px;}
          .panel-generar input{width:90px;padding:9px 12px;border:1px solid ${MARCA.borde};border-radius:8px;font-size:0.92rem;margin-right:10px;}
          .panel-generar button{background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:8px;padding:10px 18px;font-weight:600;font-size:0.88rem;cursor:pointer;}
          .panel-generar button:hover{background:${MARCA.verde};}
          table{border-collapse:collapse;width:100%;background:#fff;border-radius:12px;overflow:hidden;border:1px solid ${MARCA.borde};}
          th,td{padding:12px 16px;text-align:left;font-size:0.86rem;border-bottom:1px solid ${MARCA.borde};}
          th{background:${MARCA.verdeOscuro};color:#fff;font-size:0.74rem;text-transform:uppercase;letter-spacing:0.04em;}
          .codigo{background:${MARCA.verdeClaro};padding:4px 10px;border-radius:6px;font-weight:700;letter-spacing:0.05em;}
          .pill{font-size:0.72rem;font-weight:700;padding:4px 10px;border-radius:100px;}
          .pill-on{background:${MARCA.verdeClaro};color:${MARCA.verdeOscuro};}
          .pill-off{background:#FBEFE9;color:${MARCA.rojo};}
          .url-cell{font-family:monospace;font-size:0.78rem;color:${MARCA.textoSuave};}
          a{font-weight:600;text-decoration:none;}
        </style>
      </head>
      <body>
        <div class="topbar">
          <div>${logoSvg("#FFFFFF", 30)}</div>
          <a class="back" href="/stats?key=${key}">&larr; Volver al panel</a>
        </div>
        <div class="content">
          <div class="eyebrow">Aprovisionamiento</div>
          <h1 class="titulo-pagina">Códigos de activación</h1>
          <div class="subtitulo">Genera un código por cada tarjeta física antes de tener el cliente, prográmala con esa URL, y actívala después con los datos reales. Estos códigos son para las tarjetas de reseñas. Para las placas "Pide aquí", usa <a href="/admin/placas">Placas Pide aquí</a>.</div>

          <div class="panel-generar">
            <form method="POST" action="/codigos/generar?key=${key}">
              <label>¿Cuántos códigos nuevos quieres generar?</label>
              <input type="number" name="cantidad" value="10" min="1" max="200">
              <button type="submit">Generar códigos</button>
              <div style="margin-top:16px;padding-top:16px;border-top:1px solid ${MARCA.borde};">
                <label>Correo del negocio (opcional — si lo pones, le mandamos los códigos nuevos por correo)</label>
                <input type="email" name="email" placeholder="dueno@negocio.com" style="width:100%;box-sizing:border-box;">
              </div>
              <div style="margin-top:16px;padding-top:16px;border-top:1px solid ${MARCA.borde};">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;">
                  <input type="checkbox" name="proIncluido" value="si" id="check-admin-pro" style="width:auto;"
                         onchange="document.getElementById('admin-plan-pro-tipo').style.display=this.checked?'block':'none';">
                  Marcar como Plan Pro incluido (cortesía, sin cobro)
                </label>
                <div id="admin-plan-pro-tipo" style="display:none;margin-top:10px;">
                  <label style="display:flex;align-items:center;gap:8px;font-weight:400;cursor:pointer;">
                    <input type="radio" name="planProTipo" value="mensual" checked style="width:auto;"> Mensual
                  </label>
                  <label style="display:flex;align-items:center;gap:8px;font-weight:400;cursor:pointer;">
                    <input type="radio" name="planProTipo" value="anual" style="width:auto;"> Anual (1 año desde la activación)
                  </label>
                </div>
              </div>
            </form>
          </div>

          <table>
            <tr><th>Código</th><th>Estado</th><th>URL para la tarjeta NFC</th><th></th></tr>
            ${filas || "<tr><td colspan='4'>Todavía no has generado ningún código.</td></tr>"}
          </table>
        </div>
      </body>
    </html>
  `);
});

// Genera N códigos nuevos y los guarda. Si viene un correo, se los manda de una
// vez — un código en el correo si generaste 1, o todos los que hayan sido
// necesarios si generaste varios (ej: un negocio con varias sedes).
app.post("/codigos/generar", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const cantidad = Math.min(200, Math.max(1, parseInt(req.body.cantidad, 10) || 1));
  const email = (req.body.email || "").trim().toLowerCase();
  const proIncluido = req.body.proIncluido === "si";
  const planProTipo = req.body.planProTipo === "anual" ? "anual" : "mensual";
  const codigos = leerCodigos();
  const nuevos = [];

  for (let i = 0; i < cantidad; i++) {
    let nuevo;
    do {
      nuevo = generarCodigo();
    } while (codigos[nuevo]); // evita colisiones, aunque son muy improbables
    codigos[nuevo] = {
      activado: false,
      creado: new Date().toISOString(),
      proIncluido,
      planProTipo: proIncluido ? planProTipo : null,
    };
    nuevos.push(nuevo);
  }

  guardarCodigos(codigos);
  registrarAuditoriaGlobal("generar_codigos", `${cantidad} código(s) generado(s)${proIncluido ? ` con Plan Pro ${planProTipo} incluido` : ""}${email ? ` — enviados a ${email}` : ""}`, req);

  if (email && nuevos.length > 0) {
    const base = `${req.protocol}://${req.get("host")}`;
    const filas = nuevos
      .map((c) => `<li style="margin-bottom:8px;">
          <b style="letter-spacing:0.05em;">${c}</b> —
          <a href="${base}/activar/${c}">Activar esta tarjeta</a>
        </li>`)
      .join("");
    await enviarEmail(
      email,
      nuevos.length === 1 ? "Tu código de activación Tapin" : `Tus ${nuevos.length} códigos de activación Tapin`,
      `<div style="font-family:-apple-system,Arial,sans-serif;max-width:460px;">
         <h2 style="color:${MARCA.verdeOscuro};">¡Ya casi! Activa tu${nuevos.length > 1 ? "s" : ""} tarjeta${nuevos.length > 1 ? "s" : ""} Tapin</h2>
         <p>Toca el enlace de cada tarjeta para configurarla con los datos de tu negocio (una por cada local, si tienes varios).</p>
         <ul style="padding-left:18px;">${filas}</ul>
         <p style="font-size:0.8rem;color:#888;">Si ya activaste una tarjeta antes, usa el mismo correo al activar las demás para verlas todas juntas en <a href="${base}/mis-negocios">tu panel</a>.</p>
       </div>`
    ).catch((err) => console.error("[codigos] Error enviando correo:", err.message));
  }

  res.redirect(`/codigos?key=${req.query.key}`);
});

// Formulario para activar una tarjeta: el negocio (o tú, en su nombre) llena sus datos reales.
// Visítalo así: https://tu-dominio.com/activar/7K9P2M
// Redirección simple para poder activar una tarjeta escribiendo el código
// desde un formulario normal (GET con query, no con parámetro de ruta) —
// usado por el pequeño formulario "Activar otra tarjeta" dentro del panel
// del negocio, así el dueño no tiene que salir a buscar el enlace de
// activación por otro lado.
app.get("/activar", (req, res) => {
  const codigo = (typeof req.query.codigo === "string" ? req.query.codigo : "").trim();
  if (!codigo) return res.redirect(302, "/mis-negocios");
  res.redirect(302, `/activar/${encodeURIComponent(codigo)}`);
});

// Vincula una tarjeta física adicional a un negocio que YA existe — para
// cuando el dueño pide una tarjeta de repuesto o una segunda tarjeta para el
// mismo local (no una sede distinta). No crea un negocio nuevo: la tarjeta
// vinculada no tiene datos propios, solo apunta al slug real, así que
// cualquier toque suyo se suma directamente a las estadísticas del negocio
// existente. Requiere la clave completa del panel (no la de solo lectura).
app.get("/mi-panel/:slug/agregar-tarjeta", limitarIntentos(10, 15), (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const claveUsada = claveEfectiva(req, slug);
  const autorizado = claveNegocioValida(negocio, slug, claveUsada) && claveUsada !== negocio.claveSoloLectura;
  if (!tieneClaveConfigurada(negocio) || !autorizado) {
    return res.status(401).send("No autorizado.");
  }

  const codigoNuevo = (typeof req.query.codigo === "string" ? req.query.codigo : "").trim();
  const etiqueta = (typeof req.query.etiqueta === "string" ? req.query.etiqueta : "").trim().slice(0, 40);
  const volver = (estado) => res.redirect(302, `/mi-panel/${slug}?key=${encodeURIComponent(claveUsada)}&tarjeta=${estado}#mi-negocio`);

  if (!codigoNuevo) return volver("vacio");
  if (codigoNuevo === slug) return volver("mismo");

  const codigos = leerCodigos();
  if (!Object.hasOwn(codigos, codigoNuevo)) return volver("noexiste");
  if (codigos[codigoNuevo].activado) return volver("yaactiva");

  codigos[codigoNuevo] = {
    activado: true,
    alias: slug,
    etiqueta: etiqueta || null,
    creado: new Date().toISOString(),
  };
  guardarCodigos(codigos);

  return volver("ok");
});

// Cambia el nombre de una tarjeta ya vinculada (Mesa 2 → Terraza, etc.) sin
// tener que desvincularla y volver a vincularla.
app.post("/mi-panel/:slug/tarjeta/:codigo/renombrar", limitarIntentos(20, 15), (req, res) => {
  const { slug, codigo } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const claveUsada = claveEfectiva(req, slug);
  const autorizado = claveNegocioValida(negocio, slug, claveUsada) && claveUsada !== negocio.claveSoloLectura;
  if (!tieneClaveConfigurada(negocio) || !autorizado) {
    return res.status(401).send("No autorizado.");
  }

  const codigos = leerCodigos();
  const volver = (estado) => res.redirect(302, `/mi-panel/${slug}?key=${encodeURIComponent(claveUsada)}&tarjeta=${estado}#mi-negocio`);

  if (!Object.hasOwn(codigos, codigo) || codigos[codigo].alias !== slug) return volver("noexiste");

  const nuevaEtiqueta = (req.body.etiqueta || "").trim().slice(0, 40);
  codigos[codigo].etiqueta = nuevaEtiqueta || null;
  guardarCodigos(codigos);

  return volver("renombrada");
});

// Nadie puede probar códigos de tarjeta sin parar: 15 códigos inexistentes
// en 15 minutos y esa conexión queda en pausa. Un código real nunca cuenta.
const codigosMalosPorIP = new Map();
function limitarCodigosMalos(req, res, next) {
  const ahora = Date.now();
  for (const [ip, f] of codigosMalosPorIP) if (f.hasta < ahora) codigosMalosPorIP.delete(ip);
  const f = codigosMalosPorIP.get(req.ip);
  if (f && f.n >= 15) return res.status(429).send("Demasiados códigos que no existen. Espera 15 minutos y revisa el código de tu tarjeta.");
  const codigo = req.params.codigo || String((req.body && req.body.codigo) || "").trim().toUpperCase();
  if (!codigo || !Object.hasOwn(leerCodigos(), codigo)) codigosMalosPorIP.set(req.ip, { n: (f ? f.n : 0) + 1, hasta: ahora + 15 * 60 * 1000 });
  next();
}
app.get("/activar/:codigo", limitarCodigosMalos, (req, res) => {
  const { codigo } = req.params;
  const codigos = leerCodigos();
  const entrada = Object.hasOwn(codigos, codigo) ? codigos[codigo] : null;

  if (!entrada) {
    return res.status(404).send("Código no válido. Verifica que lo escribiste bien.");
  }
  if (entrada.activado) {
    const nombreDueno = entrada.alias ? (todosLosNegocios()[entrada.alias] || {}).nombre : entrada.negocio && entrada.negocio.nombre;
    return res.send(`
      <html><body style="font-family:sans-serif;padding:40px;text-align:center;">
        <h2>Esta tarjeta ya está activada</h2>
        <p>Pertenece a: <b>${escaparHtml(nombreDueno || "un negocio existente")}</b></p>
      </body></html>
    `);
  }

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Configurar tarjeta — Tapin</title>
        <style>
          ${ESTILO_BASE}
          .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:480px;
                     box-shadow:0 8px 24px rgba(11,61,44,0.06);}
          label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin:14px 0 6px;}
          label:first-of-type{margin-top:0;}
          input,select{width:100%;padding:11px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.92rem;font-family:inherit;}
          button{margin-top:22px;width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;
                 padding:13px;font-size:0.95rem;font-weight:700;cursor:pointer;}
          button:hover{background:${MARCA.verde};}

          .direccion-wrap{position:relative;}
          .sugerencias{position:absolute;top:100%;left:0;right:0;background:#fff;border:1px solid ${MARCA.borde};
                       border-top:none;border-radius:0 0 9px 9px;max-height:220px;overflow-y:auto;z-index:20;
                       box-shadow:0 8px 20px rgba(0,0,0,0.08);display:none;}
          .sugerencias.activo{display:block;}
          .sugerencia-item{padding:10px 13px;font-size:0.85rem;cursor:pointer;border-bottom:1px solid ${MARCA.crema};}
          .sugerencia-item:last-child{border-bottom:none;}
          .sugerencia-item:hover, .sugerencia-item.resaltada{background:${MARCA.verdeClaro};}
          .direccion-estado{font-size:0.74rem;color:${MARCA.textoSuave};margin-top:4px;min-height:14px;}
          .direccion-ok{color:${MARCA.verde};font-weight:600;}

          .categorias{display:flex;flex-wrap:wrap;gap:8px;}
          .cat-chip{border:1.5px solid ${MARCA.borde};border-radius:100px;padding:9px 16px;font-size:0.84rem;
                    font-weight:600;color:${MARCA.textoSuave};cursor:pointer;background:#fff;transition:all 0.12s;}
          .cat-chip.activo{background:${MARCA.verde};border-color:${MARCA.verde};color:#fff;}
        </style>
      </head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Código ${codigo}</div>
          <h1 class="titulo-pagina">Configura tu tarjeta Tapin</h1>
          <div class="subtitulo">Completa los datos del negocio para dejar la tarjeta lista para usar.</div>

          <div class="form-card">
            <form method="POST" action="/activar/${codigo}" id="form-activar">
              ${process.env.GOOGLE_PLACES_API_KEY ? `
              <label>Busca tu negocio en Google (opcional — te llena los datos solo)</label>
              <input type="text" id="buscador-places" placeholder="Escribe el nombre de tu negocio..."
                     style="margin-bottom:6px;">
              <p class="nota" style="margin:-4px 0 16px;font-size:0.76rem;color:${MARCA.textoSuave};">
                Si tu negocio no aparece en la búsqueda, no hay problema — llena los campos de abajo a mano.
              </p>
              ` : ""}

              <label>Nombre del negocio</label>
              <input type="text" name="nombre" id="input-nombre" required placeholder="Ej: Restaurante La 21">

              <label>Enlace de reseñas de Google</label>
              <input type="url" name="googleUrl" id="input-google-url" required placeholder="https://g.page/r/.../review">

              <label>Email del negocio (alertas y reportes llegan aquí)</label>
              <input type="email" name="email" required placeholder="dueno@negocio.com">

              <label>Crea la clave de acceso a tu panel</label>
              <input type="text" name="claveAcceso" required minlength="8"
                     placeholder="Mínimo 8 caracteres — la vas a necesitar para entrar a tu panel">

              <label>Departamento</label>
              <select name="departamento" id="sel-departamento" required>
                <option value="">Selecciona un departamento...</option>
              </select>

              <label>Ciudad</label>
              <input type="text" name="ciudad" id="input-ciudad" list="lista-ciudades" required
                     placeholder="Primero elige el departamento" autocomplete="off" disabled>
              <datalist id="lista-ciudades"></datalist>

              <label>Dirección exacta</label>
              <input type="text" name="direccion" id="input-direccion" required placeholder="Ej: Cra 7 # 12-34, local 2">

              <label>Categoría</label>
              <div class="categorias" id="categorias">
                <div class="cat-chip activo" data-valor="restaurante">Restaurante</div>
                <div class="cat-chip" data-valor="peluqueria">Peluquería / Barbería</div>
                <div class="cat-chip" data-valor="tienda">Tienda</div>
                <div class="cat-chip" data-valor="clinica">Clínica / Consultorio</div>
                <div class="cat-chip" data-valor="otro">Otro</div>
              </div>
              <input type="hidden" name="categoria" id="input-categoria" value="restaurante">

              <label>País (define la hora local de los reportes)</label>
              <select name="pais" id="input-pais">
                <option value="colombia" data-codigo="co">Colombia</option>
                <option value="panama" data-codigo="pa">Panamá</option>
                <option value="paraguay" data-codigo="py">Paraguay</option>
                <option value="miami" data-codigo="us">Estados Unidos (Miami)</option>
              </select>

              <button type="submit">Activar tarjeta</button>
            </form>
          </div>
        </div>

        <script>
          // ---------- Selección de categoría por chips ----------
          document.querySelectorAll('.cat-chip').forEach((chip) => {
            chip.addEventListener('click', () => {
              document.querySelectorAll('.cat-chip').forEach((c) => c.classList.remove('activo'));
              chip.classList.add('activo');
              document.getElementById('input-categoria').value = chip.dataset.valor;
            });
          });

          // ---------- Departamento y ciudad (igual que en /pedido) ----------
          const COLOMBIA_CIUDADES = ${JSON.stringify(COLOMBIA_CIUDADES)};
          const selDepto = document.getElementById('sel-departamento');
          const inputCiudadActivar = document.getElementById('input-ciudad');
          const listaCiudadesActivar = document.getElementById('lista-ciudades');

          Object.keys(COLOMBIA_CIUDADES).forEach((depto) => {
            const opt = document.createElement('option');
            opt.value = depto;
            opt.textContent = depto;
            selDepto.appendChild(opt);
          });

          selDepto.addEventListener('change', () => {
            listaCiudadesActivar.innerHTML = '';
            inputCiudadActivar.value = '';
            const ciudades = COLOMBIA_CIUDADES[selDepto.value] || [];
            if (ciudades.length) {
              inputCiudadActivar.disabled = false;
              inputCiudadActivar.placeholder = 'Escribe para buscar tu ciudad...';
              ciudades.forEach((c) => {
                const opt = document.createElement('option');
                opt.value = c;
                listaCiudadesActivar.appendChild(opt);
              });
            } else {
              inputCiudadActivar.disabled = true;
              inputCiudadActivar.placeholder = 'Primero elige el departamento';
            }
          });
        </script>
        ${process.env.GOOGLE_PLACES_API_KEY ? `
        <script>
          function iniciarPlaces() {
            const buscador = document.getElementById('buscador-places');
            if (!buscador || !window.google) return;
            const autocomplete = new google.maps.places.Autocomplete(buscador, {
              fields: ['place_id', 'name', 'formatted_address'],
            });
            autocomplete.addListener('place_changed', () => {
              const lugar = autocomplete.getPlace();
              if (!lugar.place_id) return;
              if (lugar.name) document.getElementById('input-nombre').value = lugar.name;
              if (lugar.formatted_address) document.getElementById('input-direccion').value = lugar.formatted_address;
              document.getElementById('input-google-url').value =
                'https://search.google.com/local/writereview?placeid=' + lugar.place_id;
            });
          }
        </script>
        <script async src="https://maps.googleapis.com/maps/api/js?key=${process.env.GOOGLE_PLACES_API_KEY}&libraries=places&callback=iniciarPlaces"></script>
        ` : ""}
      </body>
    </html>
  `);
});

// Procesa la activación: guarda los datos del negocio y marca el código como usado.
app.post("/activar/:codigo", limitarCodigosMalos, (req, res) => {
  const { codigo } = req.params;
  const codigos = leerCodigos();
  const entrada = Object.hasOwn(codigos, codigo) ? codigos[codigo] : null;

  if (!entrada) return res.status(404).send("Código no válido.");
  if (entrada.activado) return res.status(400).send("Esta tarjeta ya fue activada antes.");

  const { nombre, googleUrl, categoria, pais, email, plan, direccion, departamento, ciudad, claveAcceso } = req.body;
  if (!nombre || !googleUrl) {
    return res.status(400).send("Faltan datos: nombre y enlace de Google son obligatorios.");
  }
  if (!esLinkGoogleValido(googleUrl)) {
    return res.status(400).send(
      "Ese enlace no parece ser de Google Maps/Reseñas. Verifica que hayas copiado el link correcto " +
      "(debe empezar por algo como https://g.page/... o https://maps.app.goo.gl/... o https://www.google.com/maps/...) y vuelve a intentarlo."
    );
  }
  const claveLimpia = (claveAcceso || "").trim();
  if (claveLimpia.length < 8 || claveFacil(codigo, claveLimpia)) {
    return res.status(400).send("La clave de acceso debe tener al menos 8 caracteres y no puede ser el código de la tarjeta. Regresa e inténtalo de nuevo.");
  }
  entrada.activado = true;
  entrada.activadoEl = new Date().toISOString();
  // El plan Pro NO se decide por lo que venga en el formulario (eso se
  // podría manipular) — se decide por lo que la tarjeta tenga guardado desde
  // que se pagó el pedido. Si no vino de un pedido con Pro, siempre básico.
  const planReal = entrada.proIncluido ? "pro" : "basico";
  const { salt: saltActivacion, hash: hashActivacion } = hashClaveNegocio(claveLimpia);
  entrada.negocio = {
    nombre,
    googleUrl,
    categoria: categoria || "otro",
    pais: pais || "colombia",
    claveAccesoHash: hashActivacion,
    claveAccesoSalt: saltActivacion,
    email: email || "",
    plan: planReal,
    direccion: direccion || "",
    departamento: departamento || "",
    ciudad: ciudad || "",
  };
  if (planReal === "pro" && entrada.planProTipo === "anual") {
    const unAnioDespues = new Date();
    unAnioDespues.setFullYear(unAnioDespues.getFullYear() + 1);
    entrada.negocio.billingType = "anual";
    entrada.negocio.proAnualHasta = unAnioDespues.toISOString();
  } else if (planReal === "pro") {
    entrada.negocio.billingType = "mensual";
  }

  guardarCodigos(codigos);

  res.send(`
    <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${ESTILO_BASE}
        .ok-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;}
        .ok-card code{background:${MARCA.verdeClaro};padding:3px 8px;border-radius:6px;}
      </style></head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Listo</div>
          <h1 class="titulo-pagina">¡Tarjeta activada!</h1>
          <div class="ok-card">
            <p><b>${escaparHtml(nombre)}</b> ya está conectado a esta tarjeta Tapin.</p>
            <p>Panel de este negocio:<br><code>${req.protocol}://${req.get("host")}/mi-panel/${codigo}?key=${encodeURIComponent(claveLimpia)}</code></p>
            <p>Esta tarjeta ya está lista — el cliente puede empezar a usarla de inmediato.</p>
          </div>
        </div>
      </body>
    </html>
  `);
});

app.get("/stats", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  iniciarSesionAdmin(res);

  const datos = leerDatos();
  // Nunca se copia ?key= de la URL al HTML: solo vale la clave real.
  const key = ADMIN_KEY;
  const NEGOCIOS_TOTAL = todosLosNegocios();

  // Totales agregados de TODAS las tarjetas juntas (sección de resumen general)
  let totalNegocios = 0;
  let totalToquesGlobal = 0;
  let totalHoyGlobal = 0;
  let totalSemanaGlobal = 0;
  const estrellasGlobales = [];
  const dias7Global = new Array(7).fill(0);
  for (const slug in NEGOCIOS_TOTAL) {
    const eventos = (datos[slug] && datos[slug].eventos) || [];
    const testimonios = (datos[slug] && datos[slug].testimonios) || [];
    const quejas = (datos[slug] && datos[slug].quejas) || [];
    testimonios.forEach((t) => estrellasGlobales.push(t));
    quejas.forEach((q) => estrellasGlobales.push(q));
    const r = calcularResumen(eventos);
    totalNegocios++;
    totalToquesGlobal += r.total;
    totalHoyGlobal += r.hoy;
    totalSemanaGlobal += r.semana;
    r.dias7.forEach((v, i) => { dias7Global[i] += v; });
  }
  const promedioEstrellas = promedioEstrellasFiltradas(estrellasGlobales);
  const testimonios = estrellasGlobales;

  const PAISES_INFO = {
    colombia: { nombre: "Colombia", bandera: "🇨🇴" },
    panama: { nombre: "Panamá", bandera: "🇵🇦" },
    paraguay: { nombre: "Paraguay", bandera: "🇵🇾" },
    miami: { nombre: "Estados Unidos (Miami)", bandera: "🇺🇸" },
  };

  // Agrupamos los negocios por país antes de armar el HTML.
  const negociosPorPais = {};
  for (const slug in NEGOCIOS_TOTAL) {
    const paisSlug = NEGOCIOS_TOTAL[slug].pais || "colombia";
    if (!negociosPorPais[paisSlug]) negociosPorPais[paisSlug] = [];
    negociosPorPais[paisSlug].push(slug);
  }

  const mesActual = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;

  function tarjetaHtml(slug) {
    const eventos = (datos[slug] && datos[slug].eventos) || [];
    const testimonios = (datos[slug] && datos[slug].testimonios) || [];
    const quejas = (datos[slug] && datos[slug].quejas) || [];
    const promedioEstrellasNegocio = promedioEstrellasFiltradas(testimonios, quejas);
    const r = calcularResumen(eventos);
    const ultimoTexto = r.ultimo ? r.ultimo.fechaLegible : "Sin toques todavía";

    // Indicador de reporte mensual — solo aplica a negocios Pro.
    let reporteBadge = "";
    if (esPro(NEGOCIOS_TOTAL[slug])) {
      const reportes = (datos[slug] && datos[slug].reportesEnviados) || [];
      const yaEnviado = reportes.some((rp) => rp.mes === mesActual && rp.exitoso);
      const ultimoFallido = !yaEnviado && reportes.length > 0 ? reportes[reportes.length - 1] : null;
      reporteBadge = yaEnviado
        ? `<div class="reporte-badge ok">✅ Reporte de este mes enviado</div>`
        : ultimoFallido && ultimoFallido.mes === mesActual
          ? `<div class="reporte-badge fail">⚠️ Falló el envío este mes (${escaparHtml(ultimoFallido.motivo || "error")})</div>`
          : `<div class="reporte-badge pendiente">— Reporte de este mes aún no enviado</div>`;
    }

    // El administrador ya fue autenticado en /stats. Como las claves de los
    // negocios ahora se guardan cifradas, no se imprime negocio.claveAcceso.
    // Se crea un token temporal limitado exclusivamente a este negocio para
    // abrir su panel sin pedir otra clave ni exponer la clave real.
    const tokenPanelAdmin = tieneClaveConfigurada(NEGOCIOS_TOTAL[slug])
      ? generarLinkAccesoNegocio(slug, 1)
      : null;

    return `
      <div class="card">
        <div class="card-top">
          <div>
            <div class="card-nombre">${escaparHtml(NEGOCIOS_TOTAL[slug].nombre)} ${esPro(NEGOCIOS_TOTAL[slug]) ? `<span class="badge-pro">PRO</span>` : `<span class="badge-basico">BÁSICO</span>`}</div>
            <div class="card-slug">/r/${slug}</div>
          </div>
          ${tokenPanelAdmin ? `<a class="btn-panel-negocio" href="/mi-panel/${slug}?key=${encodeURIComponent(tokenPanelAdmin)}" target="_blank">Abrir panel ↗</a>` : `<span class="sin-panel">Sin panel activado</span>`}
        </div>

        <div class="card-metrics">
          <div class="metric"><div class="metric-num">${r.hoy}</div><div class="metric-lbl">Hoy</div></div>
          <div class="metric"><div class="metric-num">${r.semana}</div><div class="metric-lbl">7 días</div></div>
          <div class="metric"><div class="metric-num">${r.total}</div><div class="metric-lbl">Total</div></div>
          <div class="metric"><div class="metric-num">${promedioEstrellasNegocio !== null ? String(promedioEstrellasNegocio).replace(".", ",") + " ★" : "—"}</div><div class="metric-lbl">Estrellas</div></div>
        </div>

        <div class="sparkline">${barraSemana(r.dias7)}</div>
        ${reporteBadge}

        <div class="card-ultimo">Último toque: <b>${ultimoTexto}</b></div>

        <div class="card-actions">
          <span class="acciones-grupo">Datos</span>
          <a href="/historial/${slug}?key=${key}">Historial</a>
          <a href="/reporte/${slug}?key=${key}">Reporte</a>
          <a href="/export/${slug}.csv?key=${key}">CSV</a>
          <a href="/export/${slug}.pdf?key=${key}">PDF</a>
          <a href="/export/${slug}.docx?key=${key}">Word</a>
        </div>
        <div class="card-actions" style="margin-top:8px;">
          <span class="acciones-grupo">Entrega</span>
          <a href="/entrega/${slug}.pdf?key=${key}">Acta</a>
          <a href="/entrega/${slug}/firmar?key=${key}">Firmar acta</a>
          <a href="/notificar/${slug}?key=${key}">Enviar reporte</a>
          <a href="/reportes-guardados/${slug}?key=${key}">Guardados</a>
        </div>
      </div>`;
  }

  // Una sección completa por país, solo para los que tengan al menos un negocio.
  let seccionesPaises = "";
  for (const codigoPais of Object.keys(PAISES_INFO)) {
    const slugs = negociosPorPais[codigoPais];
    if (!slugs || slugs.length === 0) continue;

    const totalPais = slugs.reduce((acc, slug) => {
      const eventos = (datos[slug] && datos[slug].eventos) || [];
      return acc + calcularResumen(eventos).total;
    }, 0);

    seccionesPaises += `
      <div class="seccion-pais" id="pais-${codigoPais}">
        <div class="pais-header">
          <div class="pais-titulo">${PAISES_INFO[codigoPais].bandera} ${PAISES_INFO[codigoPais].nombre}</div>
          <div class="pais-conteo">${slugs.length} ${slugs.length === 1 ? "negocio" : "negocios"} · ${totalPais} toques totales</div>
        </div>
        <div class="lista-negocios">
          ${slugs.map(tarjetaHtml).join("")}
        </div>
      </div>`;
  }

  // Botones de acceso rápido arriba: uno por cada país que tenga negocios, saltan directo a su sección.
  let botonesPaises = "";
  for (const codigoPais of Object.keys(PAISES_INFO)) {
    const slugs = negociosPorPais[codigoPais];
    if (!slugs || slugs.length === 0) continue;
    botonesPaises += `<a href="#pais-${codigoPais}" class="btn-pais">${PAISES_INFO[codigoPais].bandera} ${PAISES_INFO[codigoPais].nombre}</a>`;
  }

  if (!seccionesPaises) {
    seccionesPaises = `<p style="color:${MARCA.textoSuave}">No hay negocios configurados todavía en NEGOCIOS dentro de server.js.</p>`;
  }

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Panel — Tapin</title>
        <link rel="preconnect" href="https://fonts.googleapis.com">
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
        <style>
          ${ESTILO_BASE}
          .content{max-width:880px;}
          .seccion{margin-bottom:48px;}
          .seccion-header{text-align:center;margin-bottom:24px;}
          .seccion-header .eyebrow{justify-content:center;}
          .seccion-header h2{font-size:1.15rem;font-weight:700;margin:0 0 4px;}
          .seccion-header p{color:${MARCA.textoSuave};font-size:0.86rem;margin:0;}

          /* Resumen global */
          .resumen-grid{display:flex;gap:14px;flex-wrap:wrap;}
          .resumen-box{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:22px 16px;text-align:center;
                       box-shadow:0 1px 2px rgba(11,61,44,0.04);flex:1;min-width:140px;}
          .resumen-num{font-size:2rem;font-weight:700;color:${MARCA.verdeOscuro};line-height:1;}
          .resumen-lbl{font-size:0.74rem;color:${MARCA.textoSuave};margin-top:8px;font-weight:600;text-transform:uppercase;letter-spacing:0.03em;}
          .chart-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:22px 24px;margin-top:16px;
                      box-shadow:0 1px 2px rgba(11,61,44,0.04);}
          .chart-card-titulo{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};margin-bottom:18px;text-align:center;}
          .sparkline-grande{height:120px;max-width:520px;margin:0 auto;}

          /* Lista de negocios */
          .lista-negocios{display:flex;flex-direction:column;gap:16px;}
          .card{background:#fff;border-radius:16px;padding:24px;box-shadow:0 1px 2px rgba(11,61,44,0.04), 0 8px 24px rgba(11,61,44,0.06);border:1px solid ${MARCA.borde};transition:box-shadow .2s;}
          .card:hover{box-shadow:0 1px 2px rgba(11,61,44,0.05), 0 12px 32px rgba(11,61,44,0.10);}
          .card-top{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:18px;}
          .card-nombre{font-weight:700;font-size:1.08rem;letter-spacing:-0.01em;}
          .badge-pro{background:${MARCA.oro};color:#fff;font-size:0.62rem;font-weight:800;padding:2px 7px;border-radius:100px;letter-spacing:0.04em;vertical-align:middle;}
          .badge-basico{background:${MARCA.borde};color:${MARCA.textoSuave};font-size:0.62rem;font-weight:800;padding:2px 7px;border-radius:100px;letter-spacing:0.04em;vertical-align:middle;}
          .card-slug{font-size:0.76rem;color:${MARCA.textoSuave};margin-top:2px;font-family:monospace;}
          .card-total{text-align:right;font-size:1.7rem;font-weight:700;color:${MARCA.verde};line-height:1;}
          .card-total span{display:block;font-size:0.6rem;font-weight:600;color:${MARCA.textoSuave};margin-top:4px;letter-spacing:0.04em;text-transform:uppercase;}
          .card-metrics{display:flex;gap:12px;margin-bottom:26px;max-width:340px;}
          .metric{background:${MARCA.verdeClaro};border-radius:12px;padding:12px 14px;flex:1;text-align:center;}
          .metric-num{font-size:1.3rem;font-weight:700;color:${MARCA.verdeOscuro};}
          .metric-lbl{font-size:0.68rem;color:${MARCA.verde};margin-top:2px;font-weight:600;text-transform:uppercase;letter-spacing:0.03em;}
          .sparkline{display:flex;align-items:flex-end;gap:5px;height:92px;margin-bottom:16px;max-width:300px;}
          .sector-badge{font-size:0.74rem;font-weight:700;margin-bottom:14px;}
          .reporte-badge{font-size:0.74rem;font-weight:700;margin-bottom:14px;padding:6px 10px;border-radius:8px;display:inline-block;}
          .reporte-badge.ok{background:${MARCA.verdeClaro};color:${MARCA.verdeOscuro};}
          .reporte-badge.fail{background:#FBEFE9;color:#993C1D;}
          .reporte-badge.pendiente{background:#F3F1EC;color:${MARCA.textoSuave};}
          .card-ultimo{font-size:0.82rem;color:${MARCA.textoSuave};margin-bottom:16px;padding-top:14px;border-top:1px solid ${MARCA.borde};}
          .card-ultimo b{color:${MARCA.texto};}
          .card-actions{display:flex;flex-wrap:wrap;gap:8px;}
          .card-actions a{color:${MARCA.verdeOscuro};font-weight:600;text-decoration:none;font-size:0.74rem;
                          white-space:nowrap;background:${MARCA.verdeClaro};padding:6px 12px;border-radius:100px;}
          .card-actions a:hover{background:${MARCA.verde};color:#fff;}
          a.btn-panel-negocio{flex:none;background:${MARCA.verdeOscuro};color:#fff;font-weight:800;font-size:0.8rem;text-decoration:none;white-space:nowrap;padding:9px 16px;border-radius:100px;}
          a.btn-panel-negocio:hover{background:${MARCA.verde};color:#fff;}
          .sin-panel{flex:none;font-size:0.74rem;color:${MARCA.textoSuave};padding:8px 10px;}
          .acciones-grupo{font-size:0.66rem;font-weight:800;text-transform:uppercase;letter-spacing:.05em;color:${MARCA.textoSuave};min-width:58px;align-self:center;}
          .card-actions{align-items:center;}
          /* Tablero: 4 cifras iguales por negocio y los negocios en 2 columnas en pantallas anchas. */
          .content{max-width:1120px;}
          .card-metrics{display:grid!important;grid-template-columns:repeat(4,minmax(0,1fr));max-width:none!important;margin-bottom:18px!important;}
          .card-metrics .metric{padding:12px 8px;}
          .card-metrics .metric-num{white-space:nowrap;}
          .card-top{gap:12px;align-items:center!important;}
          .sparkline{max-width:none!important;}
          .resumen-grid{display:grid!important;grid-template-columns:repeat(4,minmax(0,1fr));}
          @media(min-width:980px){.lista-negocios{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start;}}
          @media(max-width:640px){.resumen-grid{grid-template-columns:repeat(2,minmax(0,1fr));}.card-metrics .metric-num{font-size:1.05rem;}}
          .seccion-pais{margin-bottom:36px;}
          .pais-header{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:8px;
                       border-bottom:2px solid ${MARCA.verdeOscuro};padding-bottom:10px;margin-bottom:18px;}
          .pais-titulo{font-size:1.15rem;font-weight:800;color:${MARCA.verdeOscuro};}
          .pais-conteo{font-size:0.78rem;color:${MARCA.textoSuave};font-weight:600;}
          .botones-paises{display:flex;flex-wrap:wrap;justify-content:center;margin-bottom:28px;}
          .btn-pais{background:#fff;border:1px solid ${MARCA.borde};color:${MARCA.texto};font-weight:700;
                    font-size:0.82rem;padding:9px 18px;border-radius:100px;text-decoration:none;
                    margin:0 8px 8px 0;display:inline-block;}
          .btn-pais:hover{border-color:${MARCA.verdeOscuro};background:${MARCA.verdeClaro};}
          .topbar-nav{display:flex;flex-wrap:wrap;gap:6px 16px;justify-content:flex-end;}
          .topbar-nav a{color:#CFE3D8;font-size:0.78rem;font-weight:600;text-decoration:none;white-space:nowrap;}
          .topbar-nav a:hover{color:#fff;text-decoration:underline;}
          @media (max-width:640px){
            .topbar{flex-direction:column;align-items:flex-start;gap:10px;padding:16px 20px;}
            .topbar-nav{justify-content:flex-start;width:100%;}
            .content{padding:20px 16px 50px;}
            .card{padding:18px;}
            .card-top{flex-wrap:wrap;gap:10px;}
          }
        </style>
      </head>
      <body>
        <div class="topbar">
          <div style="display:flex;align-items:center;gap:0;">${logoSvg("#FFFFFF", 30)}</div>
          <div class="topbar-nav">
            <a href="/descubre" target="_blank">Mapa público</a>
            <a href="/editar?key=${key}">Editar negocios</a>
            <a href="/codigos?key=${key}">+ Generar tarjetas</a>
            <a href="/auditoria?key=${key}">Auditoría</a>
            <a href="/respaldo?key=${key}">Respaldo</a>
            <form method="POST" action="/admin/salir" style="display:inline;margin:0;"><button type="submit" style="background:none;border:0;padding:0;color:#CFE3D8;font:inherit;font-size:0.78rem;font-weight:600;white-space:nowrap;cursor:pointer;">Cerrar sesión</button></form>
          </div>
        </div>
        <div class="content">

          <div class="seccion">
            <div class="seccion-header">
              <div class="eyebrow">Resumen general</div>
              <h2>Todas tus tarjetas Tapin</h2>
              <p>Suma de actividad de todos los negocios activos.</p>
            </div>
            <div class="resumen-grid">
              <div class="resumen-box"><div class="resumen-num">${totalNegocios}</div><div class="resumen-lbl">Tarjetas activas</div></div>
              <div class="resumen-box"><div class="resumen-num">${totalToquesGlobal}</div><div class="resumen-lbl">Toques totales</div></div>
              <div class="resumen-box"><div class="resumen-num">${totalHoyGlobal}</div><div class="resumen-lbl">Toques hoy</div></div>
              <div class="resumen-box"><div class="resumen-num">${totalSemanaGlobal}</div><div class="resumen-lbl">Últimos 7 días</div></div>
            </div>

            <div class="chart-card" style="margin-top:10px;text-align:center;">
              <div class="chart-card-titulo">Promedio de estrellas recibidas</div>
              <div style="font-size:1.5rem;font-weight:800;color:${MARCA.oro};">${promedioEstrellas !== null ? promedioEstrellas + " / 5 ★" : "Sin calificaciones registradas"}</div>
              <div class="suave" style="font-size:0.72rem;margin-top:4px;">Calificaciones registradas históricamente${estrellasGlobales.length ? " · " + estrellasGlobales.length + " evaluaciones" : ""}.</div>
            </div>
            <div class="chart-card">
              <div class="chart-card-titulo">Toques combinados de todos los negocios — últimos 7 días</div>
              <div class="sparkline sparkline-grande">${barraSemana(dias7Global)}</div>
            </div>
          </div>

          <div class="seccion">
            <div class="seccion-header">
              <div class="eyebrow">Por país</div>
              <h2>Negocios por país</h2>
              <p>Cada país con su propia sección y sus negocios uno por uno.</p>
            </div>
            <div class="botones-paises">${botonesPaises}</div>
            ${seccionesPaises}
          </div>

        </div>
      </body>
    </html>
  `);
});


// Historial detallado de un negocio: fecha y hora exacta de cada toque.
// Esto es lo que le puedes mostrar o entregar a tu cliente para justificar la suscripción.
// Visítalo así: https://tu-dominio.com/historial/mi-negocio?key=TU_CLAVE
app.get("/historial/:slug", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }

  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  // El registro detallado toque por toque (fecha, hora, dispositivo) es
  // exclusivo de Plan Pro — el panel básico solo muestra totales/resumen.
  if (!esPro(negocio)) {
    return res.status(402).send(
      `El registro detallado de cada toque es exclusivo del Plan Pro. ` +
      `Súbele el plan a "${escaparHtml(negocio.nombre)}" desde /editar/${slug}?key=${req.query.key} para activarlo.`
    );
  }

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];

  // Mostramos los más recientes primero
  const filas = eventos
    .slice()
    .reverse()
    .map(
      (e, i) => `<tr><td>${eventos.length - i}</td><td>${e.fechaLegible}</td><td>${e.dispositivo}</td></tr>`
    )
    .join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <title>Historial — ${escaparHtml(negocio.nombre)}</title>
        <style>
          body{font-family:sans-serif;background:#F8F4EC;padding:40px;color:#16201C;}
          table{border-collapse:collapse;width:100%;max-width:600px;background:#fff;border-radius:10px;overflow:hidden;}
          th,td{padding:10px 16px;text-align:left;border-bottom:1px solid #eee;font-size:0.92rem;}
          th{background:#16201C;color:#F8F4EC;}
          a{color:#1F6E4E;font-weight:600;}
        </style>
      </head>
      <body>
        <p><a href="/stats?key=${req.query.key}">&larr; Volver al panel</a></p>
        <h1>Historial de toques</h1>
        <p>${escaparHtml(negocio.nombre)}</p>
        <p>Total: <b>${eventos.length}</b> toques registrados</p>
        <table>
          <tr><th>#</th><th>Fecha y hora</th><th>Dispositivo</th></tr>
          ${filas || "<tr><td colspan='3'>Sin toques registrados todavía</td></tr>"}
        </table>
      </body>
    </html>
  `);
});

// Demostración pública del panel — sin clave, sin negocio real, para que
// puedas mandarle el link a cualquier prospecto y vea cómo se vería SU
// panel. Genera datos de ejemplo en memoria en cada visita (nunca toca
// data.json ni codigos.json) y reutiliza las mismas funciones de cálculo y
// el mismo CSS que el panel real, para que la vista sea 100% fiel.
// Visítalo así: https://tu-dominio.com/demo
function generarDatosDemo() {
  const ahora = Date.now();
  const eventos = [];
  for (let dia = 44; dia >= 0; dia--) {
    const fechaBase = new Date(ahora - dia * 86400000);
    const esFinDeSemana = fechaBase.getDay() === 5 || fechaBase.getDay() === 6;
    const base = esFinDeSemana ? 14 : 8;
    const cantidadHoy = Math.max(0, Math.round(base + (Math.sin(dia / 3) * 3) + (Math.random() * 5 - 2)));
    for (let i = 0; i < cantidadHoy; i++) {
      // Concentra los toques en horas de almuerzo (12-14) y cena (19-21),
      // con algo de actividad dispersa el resto del día.
      const franjas = [12, 13, 13, 14, 19, 19, 20, 20, 21];
      const hora = Math.random() < 0.75 ? franjas[Math.floor(Math.random() * franjas.length)] : Math.floor(Math.random() * 24);
      const minuto = Math.floor(Math.random() * 60);
      const f = new Date(fechaBase);
      f.setHours(hora, minuto, Math.floor(Math.random() * 60), 0);
      const dispositivos = ["iPhone/iPad", "iPhone/iPad", "Android", "Android", "Mac"];
      eventos.push({
        fechaISO: f.toISOString(),
        fechaLegible: f.toLocaleString("es-CO"),
        dispositivo: dispositivos[Math.floor(Math.random() * dispositivos.length)],
      });
    }
  }
  eventos.sort((a, b) => new Date(a.fechaISO) - new Date(b.fechaISO));

  const testimonios = [];
  const quejas = [];
  const frasesPositivas = ["Excelente atención", "Muy buena experiencia", "Todo delicioso", "Rápido y amable", "Recomendado 100%"];
  for (let i = 0; i < 34; i++) {
    testimonios.push({ fechaISO: new Date(ahora - Math.random() * 40 * 86400000).toISOString(), frase: frasesPositivas[i % frasesPositivas.length], valor: Math.random() < 0.7 ? 5 : 4 });
  }
  for (let i = 0; i < 6; i++) {
    quejas.push({ fechaISO: new Date(ahora - Math.random() * 40 * 86400000).toISOString(), comentario: "Demora en la atención", valor: Math.random() < 0.5 ? 2 : 3, estado: i < 4 ? "resuelto" : "pendiente" });
  }

  return { eventos, testimonios, quejas };
}

app.get("/demo", (req, res) => {
  const negocio = {
    nombre: "Tu Negocio",
    categoria: "restaurante",
    pais: "colombia",
    plan: "pro",
    metaMensual: 350,
  };
  const slug = "demo";
  const { eventos, testimonios, quejas } = generarDatosDemo();

  const r = calcularResumen(eventos);
  const horas = analizarHoras(eventos, negocio);
  const recomendaciones = generarRecomendaciones(eventos, r, negocio);
  const recomendacionesHtml = recomendaciones.map((texto) => `<div class="reco">${texto}</div>`).join("");
  const calendario = calendarioMes(eventos, negocio);
  const meta = progresoMeta(eventos, negocio.metaMensual);
  const comparativoMes = compararMesAnterior(eventos, negocio);
  const diaFlojo = diaMasFlojo(eventos, negocio);
  const caida = alertaCaidaPropia(eventos, r.semana);
  const totalCalificado = testimonios.length + quejas.length;
  const promedioEstrellas = promedioEstrellasFiltradas(testimonios, quejas);
  const pctPositivas = Math.round((testimonios.length / totalCalificado) * 100);
  const pctNegativas = 100 - pctPositivas;
  const quejasResueltas = quejas.filter((q) => q.estado === "resuelto").length;
  const tasaRecuperacion = Math.round((quejasResueltas / quejas.length) * 100);
  const clientesRecurrentes = 9;
  const ayerToques = r.dias7[5] || 0;
  const cambioVsAyer = ayerToques > 0 ? Math.round(((r.hoy - ayerToques) / ayerToques) * 100) : 12;
  const cambioVsSemanaAnterior = 18;
  const periodoProyeccion = ["dia", "semana", "mes", "semestre", "anio"].includes(req.query.proyeccion) ? req.query.proyeccion : "mes";
  const proyeccion = proyeccionPeriodo(eventos, negocio, periodoProyeccion);
  const actividadReciente = eventos.slice(-8).reverse().map((e) => `<tr><td>${e.fechaLegible}</td><td>${e.dispositivo}</td></tr>`).join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Demostración — así se ve tu panel con Tapin</title>
        <link rel="preconnect" href="https://fonts.googleapis.com">
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
        <style>
          ${ESTILO_BASE}
          ${ESTILO_PANEL_NEGOCIO}
          .banner-demo{background:${MARCA.oro};color:#fff;text-align:center;padding:10px 16px;font-size:0.82rem;font-weight:700;}
          .banner-demo a{color:#fff;text-decoration:underline;}
        </style>
      </head>
      <body>
        <div class="banner-demo">Estás viendo una demostración con datos de ejemplo — <a href="https://wa.me/573003489609" target="_blank">escríbenos</a> para activar el tuyo.</div>
        <div class="dashboard-layout">
          <aside class="sidebar">
            <div class="sidebar-logo">${logoSvg("#FFFFFF", 26)}</div>
            <nav class="sidebar-nav">
              <a href="/demo" class="activo">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/></svg>
                Resumen
              </a>
              <a href="/demo#actividad">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg>
                Actividad
              </a>
            </nav>
            <div class="sidebar-pie">
              <a href="https://wa.me/573003489609" target="_blank">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/></svg>
                Quiero esto
              </a>
            </div>
          </aside>
          <main class="dashboard-main">
        <div class="content" style="padding:0;max-width:none;">

          <div class="dash-header">
            <div>
              <div class="eyebrow" style="margin-bottom:2px;">${escaparHtml(negocio.nombre)}</div>
              <h1>Resumen</h1>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <span class="dash-header-chip" style="font-weight:500;color:${MARCA.textoSuave};">Actualizado al ${new Date().toLocaleDateString("es-CO")}</span>
            </div>
          </div>

          <div class="dash-cards" style="grid-template-columns:repeat(2,1fr);">
            <div class="dash-card">
              <div class="dash-card-lbl">Hoy</div>
              <div class="dash-card-num">${r.hoy}</div>
              <div class="dash-card-sub">interacciones</div>
              <div class="dash-card-delta up">▲ +${cambioVsAyer}% vs. ayer</div>
            </div>
            <div class="dash-card">
              <div class="dash-card-lbl">Últimos 7 días</div>
              <div class="dash-card-num">${r.semana}</div>
              <div class="dash-card-sub">interacciones</div>
              <div class="dash-card-delta up">▲ +${cambioVsSemanaAnterior}% vs. semana anterior</div>
            </div>
          </div>

          <div class="dash-charts" id="actividad">
            <div class="dash-panel">
              <div class="dash-panel-top">
                <div><div class="dash-panel-titulo">Actividad</div><div class="dash-panel-sub">Últimos 7 días</div></div>
                <div><div class="dash-panel-num">${r.semana}</div><div class="dash-panel-numlbl">interacciones</div></div>
              </div>
              <div class="dash-actividad-bars sparkline">${barraSemana(r.dias7)}</div>
              <div class="ultimo-toque" style="margin-top:12px;">Total histórico: <b>${r.total}</b> · Último toque: <b>${r.ultimo.fechaLegible}</b></div>
            </div>
            <div class="dash-panel">
              <div class="dash-panel-top">
                <div><div class="dash-panel-titulo">Proyección</div><div class="dash-panel-sub">Proyectas ${proyeccion.etiqueta}</div></div>
                <div>
                  <div class="dash-panel-num">${proyeccion.suficiente ? proyeccion.proyectado : "—"}</div>
                  ${comparativoMes.disponible ? `<div class="dash-panel-numlbl" style="color:${MARCA.verde};font-weight:700;">+${comparativoMes.cambioPct}% vs. mes anterior</div>` : `<div class="dash-panel-numlbl">interacciones</div>`}
                </div>
              </div>
              ${graficaLinea(calendario.dias, { alto: 90, color: MARCA.verde })}
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:14px;">
                ${[["dia","1 día"],["semana","1 semana"],["mes","1 mes"],["semestre","6 meses"],["anio","1 año"]].map(([valor, texto]) => `<a href="/demo?proyeccion=${valor}#actividad" style="text-decoration:none;font-size:0.68rem;font-weight:700;padding:6px 10px;border-radius:999px;border:1px solid ${periodoProyeccion === valor ? MARCA.verde : MARCA.borde};background:${periodoProyeccion === valor ? MARCA.verdeClaro : "#fff"};color:${MARCA.verdeOscuro};">${texto}</a>`).join("")}
              </div>
              ${proyeccion.suficiente ? `<div class="ultimo-toque" style="margin-top:12px;">Rango orientativo: <b>${proyeccion.minimo}–${proyeccion.maximo}</b> toques · promedio actual <b>${proyeccion.promedio}/día</b></div>` : ""}
            </div>
          </div>

          <div class="seccion grid-2">
            <div>
              <div class="card-titulo">Meta del mes</div>
              <div class="chart-card" style="margin-top:0;">
                <div style="display:flex;justify-content:space-between;font-size:0.82rem;margin-bottom:6px;"><span>${meta.toquesMes} de ${meta.metaMensual} toques</span><b>${meta.pct}%</b></div>
                <div style="height:10px;border-radius:100px;background:${MARCA.borde};overflow:hidden;"><div style="height:100%;border-radius:100px;background:${meta.pct >= 100 ? MARCA.oro : MARCA.verde};width:${meta.pct}%;"></div></div>
              </div>
            </div>
            <div>
              <div class="card-titulo">Este mes vs. el anterior</div>
              <div class="chart-card" style="margin-top:0;display:flex;gap:10px;align-items:center;">
                <div style="text-align:center;flex:1;"><div style="font-size:1.2rem;font-weight:800;color:${MARCA.verdeOscuro};">${comparativoMes.mesActual}</div><div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Este mes</div></div>
                <div style="text-align:center;flex:1;"><div style="font-size:1.2rem;font-weight:800;color:${MARCA.textoSuave};">${comparativoMes.mesAnterior}</div><div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Mes anterior</div></div>
                <div style="text-align:center;flex:1;"><div style="font-size:1rem;font-weight:800;color:${MARCA.verde};">+${comparativoMes.cambioPct}%</div><div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Cambio</div></div>
              </div>
            </div>
          </div>

          <div class="seccion seccion-datos">
            <div class="card-titulo">Lo que dicen tus datos</div>
            <div class="grid-3">
              <div class="reco" style="border-left-color:${MARCA.verde};"><b>Resumen (30 días):</b> ${r.semana} toques esta semana · pico ${horas.picoHora}:00 · ${pctPositivas}% positivas</div>
              ${caida ? `<div class="reco" style="border-left-color:${MARCA.rojo};background:#FBEFE9;color:#993C1D;"><b>⚠ Caída esta semana</b> — ${caida.pctCaida}% por debajo de tu propio promedio.</div>` : ""}
              <div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;">Tu día más flojo históricamente es el <b>${diaFlojo.dia}</b> — considera una promo esos días.</div>
              <div class="reco" style="border-left-color:${MARCA.verde};">Tienes <b>${clientesRecurrentes} clientes</b> que ya te calificaron 3 veces o más — son tus más fieles.</div>
            </div>
          </div>

          <div class="panel-analitica-grid">
          <div class="seccion grid-2 analitica-principal">
            <div>
              <div class="card-titulo">Calendario del mes</div>
              <div class="chart-card" style="margin-top:0;">
                <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:5px;max-width:290px;margin:0 auto;">
                  ${Array.from({ length: calendario.primerDiaSemana }, () => `<div></div>`).join("")}
                  ${calendario.dias.map((v, i) => {
                    const intensidad = v === 0 ? 0 : Math.max(0.15, v / calendario.max);
                    const nivel = v === 0 ? 0 : Math.max(1, Math.ceil(intensidad * 4));
                    return `<div class="cal-dia ${v === 0 ? "cal-vacio" : `cal-activo cal-nivel-${nivel}`}" style="aspect-ratio:1;border-radius:6px;background:${v === 0 ? MARCA.borde : `rgba(15,81,50,${intensidad})`};display:flex;align-items:center;justify-content:center;font-size:0.62rem;font-weight:600;color:${intensidad > 0.5 ? "#fff" : MARCA.textoSuave};">${i + 1}</div>`;
                  }).join("")}
                </div>
                <div class="cal-leyenda" style="text-align:center;font-size:0.72rem;color:${MARCA.textoSuave};margin-top:14px;">Más oscuro = más toques</div>
              </div>
            </div>
            <div>
              <div class="card-titulo">Tus horas pico <span class="suave">últimos 30 días</span></div>
              <div class="chart-card" style="margin-top:0;">
                <div class="horas-chart">${barraHoras(horas.porHora, horas.picoHora)}</div>
                <div class="horas-labels"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>
                <div class="horas-nota">Pico: <b>${horas.picoHora}:00</b> (${horas.maxToques} toques)</div>
              </div>
            </div>
          </div>

          <div class="seccion seccion-actividad">
            <div class="card-titulo">Actividad reciente</div>
            <div class="chart-card" style="margin-top:0;">
              <table class="tabla-actividad">
                <tr><th>Fecha</th><th>Dispositivo</th></tr>
                ${actividadReciente}
              </table>
            </div>
          </div>
          </div>

          <div class="seccion">
            <div class="card-titulo">Recomendaciones para ti</div>
            ${recomendacionesHtml}
          </div>

          <div class="seccion" style="text-align:center;padding:30px 20px;background:${MARCA.verdeOscuro};border-radius:16px;">
            <div style="color:#fff;font-size:1.1rem;font-weight:800;margin-bottom:8px;">¿Te gustó lo que viste?</div>
            <div style="color:#CFE3D8;font-size:0.88rem;margin-bottom:16px;">Esto es exactamente lo que tendrías con tu propio negocio — activamos tu tarjeta en minutos.</div>
            <a href="https://wa.me/573003489609" target="_blank" style="display:inline-block;background:${MARCA.oro};color:#fff;text-decoration:none;padding:12px 26px;border-radius:10px;font-weight:700;font-size:0.9rem;">Escríbenos por WhatsApp</a>
          </div>

        </div>
          </main>
        </div>
      </body>
    </html>
  `);
});


// Panel individual de UN SOLO negocio, usando su propia clave (no la clave maestra).
// Así puedes darle este enlace al dueño sin que vea los datos de tus otros negocios.
// Incluye recomendaciones automáticas generadas a partir de sus propios datos.
// Visítalo así: https://tu-dominio.com/mi-panel/mi-negocio?key=CLAVE_DE_ESE_NEGOCIO
// Barra lateral única de los dos paneles del negocio. Pedidos va primero
// (es el trabajo del día); Reseñas después. `activo`: "pedidos" | "resenas" | "actividad".
// En el panel de pedidos sus enlaces son "#seccion"; desde reseñas son URL completas.
// A dónde vuelve el dueño desde Datos del negocio y Cuenta y seguridad.
function urlAjustesNegocio(req, slug) {
  const k = encodeURIComponent(req.query.key || "");
  return pedidosRestaurante.habilitado(slug) || adminSesionValida(req) ? `/mi-panel/${slug}/restaurante?key=${k}#ajustes` : `/mi-panel/${slug}?key=${k}`;
}
function htmlSidebarNegocio({ slug, clave, nombre, activo, pedidos, soloLectura }) {
  const k = encodeURIComponent(clave || "");
  const s = encodeURIComponent(slug);
  const ico = {
    vivo: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`,
    resenas: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.8 5.8 21 7 14.1 2 9.3 8.9 8.3"/></svg>`,
    actividad: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg>`,
    ajustes: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></svg>`,
    editar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21h18"/><path d="M5 21V8l7-5 7 5v13"/><path d="M9 21v-6h6v6"/></svg>`,
    salir: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
  };
  const enPedidos = activo === "pedidos";
  const pedidosUrl = (h) => (enPedidos ? `#${h}` : `/mi-panel/${s}/restaurante?key=${k}#${h}`);
  const sub = (h, txt) => `<a class="sb-sub" href="${pedidosUrl(h)}">${txt}</a>`;
  const resenasUrl = `/mi-panel/${s}?key=${k}&amp;ver=resenas`;
  const verPedidos = pedidos && !soloLectura;
  return `
          <aside class="sidebar">
            <div class="sidebar-logo">${logoSvg("#FFFFFF", 26)}</div>
            ${nombre ? `<div class="sb-negocio">${escaparHtml(nombre)}</div>` : ""}
            <nav class="sidebar-nav" aria-label="Panel del negocio">
              ${verPedidos ? `
              <div class="sb-grupo">Hoy</div>
              <a href="${pedidosUrl("en-vivo")}" class="sb-principal${enPedidos ? " activo" : ""}" data-sb="en-vivo">${ico.vivo}<span class="sb-txt">Pedidos en vivo</span><span class="sb-movil">Pedidos</span></a>
              ${sub("resumen", "Ventas")}
              <div class="sb-grupo">Tu negocio</div>
              ${sub("menu", pedidosRestaurante.palabras ? pedidosRestaurante.palabras(slug, "Menú") : "Menú")}
              ${sub("inventario", "Inventario")}
              ${(obtenerNegocio(slug) || {}).sedeDe ? "" : `<a class="sb-sub" href="/mi-panel/${s}/restaurante/sedes?key=${k}">Sedes</a>`}
              <div class="sb-grupo">Clientes</div>
              <a href="${resenasUrl}" class="sb-principal${activo === "resenas" ? " activo" : ""}">${ico.resenas}<span class="sb-txt">Reseñas</span><span class="sb-movil">Reseñas</span></a>
              <a href="${resenasUrl}#actividad" class="sb-sub${activo === "actividad" ? " activo" : ""}">Actividad de reseñas</a>
              ${sub("puntos", "Puntos")}
              ${sub("asistente", "Asistente")}
              ${sub("clientes", "Clientes que vuelven")}
              ${sub("enlace", "Tu enlace")}
              <div class="sb-grupo">Ajustes</div>
              <a href="${pedidosUrl("ajustes")}" class="sb-principal" data-sb="ajustes">${ico.ajustes}<span class="sb-txt">Ajustes del servicio</span><span class="sb-movil">Ajustes</span></a>
              <a href="/mi-panel/${s}/editar?key=${k}" class="sb-sub${activo === "editar" ? " activo" : ""}">Datos del negocio</a>
              <a href="/mi-panel/${s}/configuracion?key=${k}" class="sb-sub${activo === "configuracion" ? " activo" : ""}">Cuenta y seguridad</a>` : `
              <a href="${resenasUrl}" class="sb-principal${activo === "resenas" ? " activo" : ""}">${ico.resenas}<span class="sb-txt">Reseñas</span><span class="sb-movil">Reseñas</span></a>
              <a href="${resenasUrl}#actividad" class="sb-principal${activo === "actividad" ? " activo" : ""}">${ico.actividad}Actividad</a>
              ${!soloLectura ? `
              <a href="/mi-panel/${s}/editar?key=${k}" class="sb-principal">${ico.editar}<span class="sb-txt">Datos del negocio</span><span class="sb-movil">Negocio</span></a>
              <a href="/mi-panel/${s}/configuracion?key=${k}" class="sb-principal">${ico.ajustes}<span class="sb-txt">Cuenta y seguridad</span><span class="sb-movil">Cuenta</span></a>` : ""}`}
            </nav>
            <div class="sidebar-pie">
              <form method="POST" action="/mi-panel/${s}/salir"><button type="submit">${ico.salir}Cerrar sesión</button></form>
            </div>
          </aside>`;
}

app.get("/mi-panel/:slug", limitarIntentos(20, 15), (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  // Acepta la clave completa, la clave de solo lectura (idea 5), o la cookie
  // de sesión que se guarda la primera vez. Usa el mismo verificador cifrado
  // (scrypt + tiempo constante) que el resto del panel de negocio, en vez de
  // comparar la clave en texto plano — así un negocio ya migrado a clave
  // cifrada puede seguir entrando a su panel principal sin quedar bloqueado.
  // También aceptamos el ADMIN_KEY en enlaces antiguos del panel admin para
  // que no se rompan los accesos ya generados. Los enlaces nuevos usan la
  // cookie de sesión y no exponen esa clave.
  const adminAutorizado = adminSesionValida(req) || req.query.key === ADMIN_KEY;
  const claveUsada = adminAutorizado
    ? generarLinkAccesoNegocio(slug, 1)
    : claveEfectiva(req, slug);
  const escritaAMano = typeof claveUsada === "string" && claveUsada && !claveUsada.startsWith("tok_");
  if (!adminAutorizado && escritaAMano && negocioBloqueado(slug)) {
    return res.status(429).send("Por seguridad, este panel está en pausa 15 minutos por muchos intentos con clave equivocada.");
  }
  const autorizado = adminAutorizado || claveNegocioValida(negocio, slug, claveUsada) ||
    (negocio.claveSoloLectura && claveUsada === negocio.claveSoloLectura);
  if (!autorizado && escritaAMano) anotarFalloClave(slug, negocio);
  if (!tieneClaveConfigurada(negocio) || !autorizado) {
    return res.status(401).send("No autorizado. Verifica el enlace que te dio Tapin, debe incluir tu clave personal (?key=...).");
  }
  // Los botones del panel necesitan conservar una autorización; para el
  // administrador usamos un token temporal por negocio, nunca su clave.
  if (adminAutorizado) req.query.key = claveUsada;
  if (req.query.key && autorizado && claveUsada !== negocio.claveSoloLectura && !String(claveUsada).startsWith("tok_")) ponerCookieSesion(res, slug, req.query.key);
  req.query.key = claveUsada;

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];
  const r = calcularResumen(eventos);
  const ultimoTexto = r.ultimo ? r.ultimo.fechaLegible : "Sin toques todavía";
  const recomendaciones = generarRecomendaciones(eventos, r, negocio);
  const horas = analizarHoras(eventos, negocio);

  // Variación real vs. ayer y vs. la semana anterior — usa r.dias7 (que ya
  // trae [hace 6 días, ..., ayer, hoy]) y el mismo cálculo de "semana
  // anterior" que ya usa generarRecomendaciones más abajo, solo que aquí se
  // expone como número para mostrarlo junto a las tarjetas del resumen.
  const ayerToques = r.dias7[5] || 0;
  const cambioVsAyer = ayerToques > 0 ? Math.round(((r.hoy - ayerToques) / ayerToques) * 100) : null;
  const inicioHoyCmp = new Date();
  inicioHoyCmp.setHours(0, 0, 0, 0);
  const inicioSemanaAnteriorCmp = new Date(inicioHoyCmp);
  inicioSemanaAnteriorCmp.setDate(inicioSemanaAnteriorCmp.getDate() - 13);
  const finSemanaAnteriorCmp = new Date(inicioHoyCmp);
  finSemanaAnteriorCmp.setDate(finSemanaAnteriorCmp.getDate() - 6);
  const semanaAnteriorToques = eventos.filter((e) => {
    const f = new Date(e.fechaISO);
    return f >= inicioSemanaAnteriorCmp && f < finSemanaAnteriorCmp;
  }).length;
  const cambioVsSemanaAnterior = semanaAnteriorToques > 0
    ? Math.round(((r.semana - semanaAnteriorToques) / semanaAnteriorToques) * 100)
    : null;

  const testimonios = (datos[slug] && datos[slug].testimonios) || [];
  const quejas = (datos[slug] && datos[slug].quejas) || [];
  const totalCalificado = testimonios.length + quejas.length;
  const promedioEstrellas = promedioEstrellasFiltradas(testimonios, quejas);
  const pctPositivas = totalCalificado ? Math.round((testimonios.length / totalCalificado) * 100) : 0;
  const pctNegativas = totalCalificado ? 100 - pctPositivas : 0;
  const quejasResueltas = quejas.filter((q) => q.estado === "resuelto").length;
  const tasaRecuperacion = quejas.length ? Math.round((quejasResueltas / quejas.length) * 100) : null;

  // Si el mismo correo tiene otras tarjetas activadas, se las mostramos aquí
  // para que un negocio con varias sedes no tenga que ir sede por sede.
  const todosNegocios = todosLosNegocios();
  const otrasSedes = negocio.email
    ? Object.keys(todosNegocios).filter(
        (s) => s !== slug && String(todosNegocios[s].email || "").trim().toLowerCase() === String(negocio.email).trim().toLowerCase()
      )
    : [];

  // Tarjetas físicas extra vinculadas a ESTE negocio (repuestos, otras mesas,
  // sillas, etc.) — no son sedes aparte, solo apuntan aquí.
  const codigosTodos = leerCodigos();
  const tarjetasVinculadas = Object.keys(codigosTodos)
    .filter((c) => codigosTodos[c].alias === slug)
    .map((c) => ({ codigo: c, etiqueta: codigosTodos[c].etiqueta || null }));
  const sugerenciaTarjeta = sugerenciaEtiquetaTarjeta(negocio.categoria);
  const actividadPorOrigen = tarjetasVinculadas.length > 0 ? calcularActividadPorOrigen(eventos) : [];

  const opcionesTarjeta = actividadPorOrigen.map((g) => g.etiqueta);
  const hoyLocalStr = new Date().toLocaleDateString("en-CA", { timeZone: zonaDe(negocio) });
  const verTarjeta = opcionesTarjeta.includes(req.query.verTarjeta) ? req.query.verTarjeta : opcionesTarjeta[0];
  const verFecha = /^\d{4}-\d{2}-\d{2}$/.test(req.query.verFecha || "") ? req.query.verFecha : hoyLocalStr;
  const horaDetalle = verTarjeta
    ? horasPorTarjetaYFecha(eventos, verTarjeta === "Tarjeta principal" ? null : verTarjeta, verFecha, negocio)
    : null;

  const actividadReciente = eventos
    .slice(-8)
    .reverse()
    .map((e) => `<tr><td>${e.fechaLegible}</td><td>${e.dispositivo}</td></tr>`)
    .join("");

  const recomendacionesHtml = recomendaciones
    .map((texto) => `<div class="reco">${texto}</div>`)
    .join("");

  // El plan Gratis puede ver esta comparación como vista previa, pero sus
  // controles permanecen desactivados hasta mejorar a Pro.
  const promSector = promedioSector(negocio.categoria, slug, datos);

  // Ideas 5-9: solo tienen sentido para negocios Pro (van en esa sección del panel).
  const diaFlojo = esPro(negocio) ? diaMasFlojo(eventos, negocio) : null;
  const caida = esPro(negocio) && !negocio.pausado ? alertaCaidaPropia(eventos, r.semana) : null;
  const clientesRecurrentes = esPro(negocio) ? contarClientesRecurrentes(slug) : 0;
  const percentil = esPro(negocio) ? percentilCategoria(negocio, slug, todosNegocios, datos) : null;

  // Idea 9: resumen de los últimos 30 días en una sola frase, combinando lo
  // que ya calculamos (mejor no repetir cálculos: reutiliza horas y r).
  let resumenFrase = null;
  if (esPro(negocio) && r.total > 0) {
    const partes = [`${r.semana} toques esta semana`];
    if (horas.totalMes > 0) partes.push(`pico ${horas.picoHora}:00`);
    if (totalCalificado > 0) partes.push(`${pctPositivas}% positivas`);
    resumenFrase = partes.join(" · ");
  }

  // Ideas 1, 4, 20, 21: comparación mensual, calendario, meta y año anterior.
  const comparativoMes = compararMesAnterior(eventos, negocio);
  const calendario = calendarioMes(eventos, negocio);
  const meta = progresoMeta(eventos, negocio.metaMensual);
  const comparativoAnio = compararAnioAnterior(eventos, negocio);
  const opcionesProyeccion = ["dia", "semana", "mes", "semestre", "anio"];
  const periodoProyeccion = opcionesProyeccion.includes(req.query.proyeccion) ? req.query.proyeccion : "mes";
  const proyeccion = proyeccionPeriodo(eventos, negocio, periodoProyeccion);
  const soloLectura = req.query.key === negocio.claveSoloLectura && negocio.claveSoloLectura;

  // Si el negocio tiene pedidos, su panel principal es el de pedidos (mesas en
  // vivo). Las reseñas siguen aquí con ?ver=resenas, o con los filtros de
  // esta página. 303, nunca 301: si se apaga el servicio, vuelve a reseñas.
  const fuerzaResenas = req.query.ver === "resenas" || req.query.tarjeta || req.query.proyeccion ||
    req.query.verTarjeta || req.query.verFecha;
  if (!soloLectura && !fuerzaResenas && pedidosRestaurante.habilitado(slug)) {
    return res.redirect(303, `/mi-panel/${encodeURIComponent(slug)}/restaurante?key=${encodeURIComponent(req.query.key)}`);
  }

  // Segundo servicio: menús y pedidos desde la mesa. Si está activado, se ven
  // sus cifras aquí mismo; si no, se cuenta que existe. La clave de solo
  // lectura no abre el panel de pedidos, así que tampoco ve el acceso.
  const verPedidos = !soloLectura && (adminSesionValida(req) || pedidosRestaurante.habilitado(slug));
  const pedidosResumen = verPedidos ? pedidosRestaurante.resumen(slug, zonaDe(negocio)) : null;
  const enlacePedidos = `/mi-panel/${slug}/restaurante?key=${encodeURIComponent(req.query.key)}`;
  const cop = (v) => `$${Number(v || 0).toLocaleString("es-CO")}`;
  const deltaPedidos = (actual, antes, texto) => {
    if (!antes) return "";
    const pct = Math.round(((actual - antes) / antes) * 100);
    return `<div class="dash-card-delta ${pct >= 0 ? "up" : "down"}">${pct >= 0 ? "▲ +" : "▼ "}${pct}% ${texto}</div>`;
  };
  const p = pedidosResumen;
  const tarjetaPedidos = verPedidos ? `
          <div class="seccion" id="pedidos">
            <div class="card-titulo">Menú y pedidos desde la mesa
              <span class="suave">${!p ? "" : p.abierto ? "Recibiendo pedidos" : p.soloMenu ? "Solo menú" : "Cerrado"}</span></div>
            ${p ? `
            <div class="dash-cards" style="grid-template-columns:repeat(3,1fr);margin-top:0;">
              <div class="dash-card">
                <div class="dash-card-lbl">Ventas de hoy</div>
                <div class="dash-card-num">${cop(p.hoy.ventas)}</div>
                <div class="dash-card-sub">${p.hoy.pedidos} ${p.hoy.pedidos === 1 ? "pedido" : "pedidos"}</div>
                ${deltaPedidos(p.hoy.ventas, p.ayer.ventas, "vs. ayer")}
              </div>
              <div class="dash-card">
                <div class="dash-card-lbl">Últimos 7 días</div>
                <div class="dash-card-num">${cop(p.ventas7)}</div>
                <div class="dash-card-sub">${p.pedidos7} ${p.pedidos7 === 1 ? "pedido" : "pedidos"}</div>
                ${deltaPedidos(p.ventas7, p.ventasAnterior, "vs. semana anterior")}
              </div>
              <div class="dash-card">
                <div class="dash-card-lbl">En curso ahora</div>
                <div class="dash-card-num">${p.enCurso}</div>
                <div class="dash-card-sub">${p.productos[0] ? `Lo más vendido: ${escaparHtml(p.productos[0].nombre)}` : `${p.productos} en el menú · ${p.mesas} mesas`}</div>
              </div>
            </div>` : ""}
            <a href="${enlacePedidos}" class="pedidos-boton">Abrir mi panel de pedidos →</a>
          </div>` : !soloLectura ? `
          <div class="seccion" id="pedidos">
            <div class="chart-card pedidos-promo">
              <div>
                <div class="card-titulo" style="margin:0 0 4px;">Nuevo: menú o catálogo y pedidos desde el celular</div>
                <div class="suave" style="font-size:0.84rem;">Tus clientes ven lo que vendes en su celular, piden y te pagan directo a ti. Aquí verías tus ventas, lo más vendido y tus horas pico.</div>
              </div>
              <a href="https://wa.me/573003489609?text=${encodeURIComponent(`Hola, quiero activar el catálogo y los pedidos en Tapin para ${negocio.nombre}`)}" target="_blank" rel="noopener noreferrer" class="pedidos-boton">Quiero activarlo</a>
            </div>
          </div>` : "";

  // Quien ya paga el servicio de menú tiene su panel grande en Pedidos (ventas,
  // horas pico, días más concurridos). Aquí, de las tarjetas de reseñas, solo
  // ve lo esencial. Con ?ver=completo se ve todo, como antes.
  const compacto = pedidosRestaurante.habilitado(slug) && req.query.vista !== "completa";
  const bloqueActividad = `          <div class="dash-charts" id="actividad">
            <div class="dash-panel">
              <div class="dash-panel-top">
                <div>
                  <div class="dash-panel-titulo">Actividad</div>
                  <div class="dash-panel-sub">Últimos 7 días</div>
                </div>
                <div>
                  <div class="dash-panel-num">${r.semana}</div>
                  <div class="dash-panel-numlbl">interacciones</div>
                </div>
              </div>
              <div class="actividad-visual">
                <div class="dash-actividad-bars">${barraSemana(r.dias7)}</div>
                <div class="actividad-leyenda"><i></i><span>La barra dorada indica tu día con más actividad</span></div>
              </div>
              <div class="actividad-resumen">
                <div class="actividad-metrica"><b>${r.semana}</b><span>Total semanal</span></div>
                <div class="actividad-metrica"><b>${Math.round((r.semana / 7) * 10) / 10}</b><span>Promedio diario</span></div>
                <div class="actividad-metrica"><b>${Math.max(0, ...r.dias7)}</b><span>Mejor día</span></div>
              </div>
              <div class="ultimo-toque" style="margin-top:12px;">Total histórico: <b>${r.total}</b> · Último toque: <b>${ultimoTexto}</b></div>
            </div>

            <div class="dash-panel proyeccion-panel ${esPro(negocio) ? "" : "tarjeta-bloqueada"}">
              <div class="dash-panel-top">
                <div>
                  <div class="dash-panel-titulo">Proyección</div>
                  <div class="dash-panel-sub">Estimación para ${proyeccion.etiqueta}</div>
                </div>
                <div>
                  <div class="dash-panel-num">${proyeccion.suficiente ? proyeccion.proyectado : "—"}</div>
                  ${comparativoMes.disponible
                    ? `<div class="dash-panel-numlbl" style="color:${comparativoMes.cambioPct >= 0 ? MARCA.verde : MARCA.rojo};font-weight:700;">${comparativoMes.cambioPct >= 0 ? "+" : ""}${comparativoMes.cambioPct}% vs. mes anterior</div>`
                    : `<div class="dash-panel-numlbl">interacciones</div>`}
                </div>
              </div>
              <div class="proyeccion-grafica">
                ${calendario.dias.some((v) => v > 0)
                  ? graficaLinea(calendario.dias, { alto: 112, color: MARCA.verde })
                  : `<div style="text-align:center;color:${MARCA.textoSuave};font-size:0.8rem;padding:35px 0;">Todavía no hay suficientes datos este mes.</div>`}
                <div class="proyeccion-eje"><span>Inicio del mes</span><span>Hoy</span><span>Fin del mes</span></div>
              </div>
              <div class="proyeccion-periodos">
                ${[["dia","1 día"],["semana","1 semana"],["mes","1 mes"],["semestre","6 meses"],["anio","1 año"]].map(([valor, texto]) => `<a class="proyeccion-periodo ${periodoProyeccion === valor ? "activo" : ""}" href="/mi-panel/${slug}?key=${encodeURIComponent(req.query.key)}&proyeccion=${valor}#actividad">${texto}</a>`).join("")}
              </div>
              ${proyeccion.suficiente
                ? `<div class="proyeccion-metricas"><div class="proyeccion-metrica"><b>${proyeccion.minimo}–${proyeccion.maximo}</b><span>Rango</span></div><div class="proyeccion-metrica"><b>${proyeccion.promedio}/día</b><span>Promedio</span></div><div class="proyeccion-metrica"><b>${proyeccion.restantes}</b><span>Días restantes</span></div></div>`
                : `<div class="ultimo-toque" style="margin-top:12px;">Estamos reuniendo datos — necesitas al menos 3 días y 3 toques para calcular la estimación.</div>`}
            </div>
          </div>`;
  // Tablero de reseñas: 4 cifras iguales arriba de todo, en las dos vistas.
  const deltaToques = (pct, texto) => pct === null || pct === undefined ? "" :
    `<div class="dash-card-delta ${pct >= 0 ? "up" : "down"}">${pct >= 0 ? "▲ +" : "▼ "}${pct}% ${texto}</div>`;
  const tableroResenas = `
          <div class="dash-cards kpi-resenas">
            <div class="dash-card">
              <div class="dash-card-lbl">Hoy</div>
              <div class="dash-card-num">${r.hoy}</div>
              <div class="dash-card-sub">toques en tus tarjetas</div>
              ${deltaToques(cambioVsAyer, "vs. ayer")}
            </div>
            <div class="dash-card">
              <div class="dash-card-lbl">Últimos 7 días</div>
              <div class="dash-card-num">${r.semana}</div>
              <div class="dash-card-sub">toques</div>
              ${deltaToques(cambioVsSemanaAnterior, "vs. semana anterior")}
            </div>
            <div class="dash-card">
              <div class="dash-card-lbl">Este mes</div>
              <div class="dash-card-num">${comparativoMes.mesActual}</div>
              <div class="dash-card-sub">${meta ? `meta: ${meta.metaMensual} (${meta.pct}%)` : `total histórico: ${r.total}`}</div>
              ${comparativoMes.disponible ? deltaToques(comparativoMes.cambioPct, "vs. mes anterior") : ""}
            </div>
            <div class="dash-card">
              <div class="dash-card-lbl">Opiniones</div>
              <div class="dash-card-num">${promedioEstrellas !== null ? `${String(promedioEstrellas).replace(".", ",")} ★` : "—"}</div>
              <div class="dash-card-sub">${totalCalificado ? `${totalCalificado} ${totalCalificado === 1 ? "opinión" : "opiniones"} · ${pctPositivas}% positivas` : "todavía sin opiniones"}</div>
            </div>
          </div>`;
  const claveUrl = encodeURIComponent(req.query.key || "");
  const vistaCompacta = `
          <div class="reco" style="border-left-color:${MARCA.verde};margin-bottom:18px;">
            Tus ventas, horas pico y días más concurridos están en <a href="${enlacePedidos}" style="color:${MARCA.verdeOscuro};font-weight:700;">tu panel de pedidos</a>. Aquí ves solo tus tarjetas de reseñas.
          </div>
          ${bloqueActividad}
          <div class="seccion">
            <div class="card-titulo">Meta de toques del mes</div>
            <div class="chart-card" style="margin-top:0;">
              ${meta ? `
              <div style="display:flex;justify-content:space-between;font-size:0.82rem;margin-bottom:6px;">
                <span>${meta.toquesMes} de ${meta.metaMensual} toques en tus tarjetas</span><b>${meta.pct}%</b>
              </div>
              <div style="height:10px;border-radius:100px;background:${MARCA.borde};overflow:hidden;">
                <div style="height:100%;border-radius:100px;background:${meta.pct >= 100 ? MARCA.oro : MARCA.verde};width:${meta.pct}%;"></div>
              </div>` : `<div class="suave" style="font-size:0.84rem;margin-bottom:10px;">Ponte una meta de toques al mes y aquí verás cuánto llevas.</div>`}
              ${soloLectura ? "" : `
              <form method="POST" action="/mi-panel/${slug}/configuracion/meta?key=${claveUrl}" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px;">
                <label for="meta-toques" class="suave" style="font-size:0.78rem;">Meta del mes</label>
                <input id="meta-toques" type="number" name="metaMensual" min="1" value="${escaparHtml(negocio.metaMensual || "")}" placeholder="Ej: 150"
                       style="width:120px;padding:9px 12px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.86rem;font-family:inherit;">
                <button type="submit" style="background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;padding:9px 16px;font-size:0.82rem;font-weight:700;cursor:pointer;">Guardar meta</button>
              </form>`}
            </div>
          </div>
          <div class="seccion seccion-actividad">
            <div class="card-titulo">Registro de actividad <span class="suave">últimos toques</span></div>
            <div class="chart-card" style="margin-top:0;">
              <table class="tabla-actividad">
                <tr><th>Fecha</th><th>Dispositivo</th></tr>
                ${actividadReciente || `<tr><td colspan="2" style="text-align:center;color:${MARCA.textoSuave};">Sin toques todavía</td></tr>`}
              </table>
            </div>
          </div>
          <p class="suave" style="font-size:0.74rem;margin-top:14px;"><a href="/mi-panel/${slug}?key=${claveUrl}&ver=resenas&vista=completa" style="color:${MARCA.textoSuave};">Ver el panel de reseñas completo</a></p>`;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Mi Panel — ${escaparHtml(negocio.nombre)}</title>
        <link rel="preconnect" href="https://fonts.googleapis.com">
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
        <style>
          ${ESTILO_BASE}
          ${ESTILO_PANEL_NEGOCIO}
          .pedidos-boton{display:inline-block;margin-top:12px;background:${MARCA.verdeOscuro};color:#fff;border-radius:100px;padding:10px 18px;font-size:0.82rem;font-weight:700;text-decoration:none;white-space:nowrap;}
          .pedidos-promo{display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-top:0;border-left:4px solid ${MARCA.oro};}
          .pedidos-promo .pedidos-boton{margin-top:0;}
          .servicio-titulo{font-size:0.72rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${MARCA.textoSuave};margin:26px 0 10px;}
          @media(max-width:640px){#pedidos .dash-cards{grid-template-columns:1fr!important;}}
          .kpi-resenas{grid-template-columns:repeat(4,minmax(0,1fr));}
          .kpi-resenas .dash-card-num{font-size:1.7rem;white-space:nowrap;}
          @media(max-width:1000px){.kpi-resenas{grid-template-columns:repeat(2,minmax(0,1fr));}}
        </style>
      </head>
      <body>
        <div class="dashboard-layout">
          ${htmlSidebarNegocio({ slug, clave: req.query.key, nombre: negocio.nombre, activo: "resenas", pedidos: verPedidos, soloLectura })}
          <main class="dashboard-main">
        <div class="content" style="padding:0;max-width:none;">

          <div class="dash-header">
            <div>
              <div class="eyebrow" style="margin-bottom:2px;">${escaparHtml(negocio.nombre)}</div>
              <h1>Resumen</h1>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              ${negocio.pausado ? `<span class="dash-header-chip" style="background:#FBEFE9;color:#993C1D;border-color:#F0D5C8;">Pausado</span>` : ""}
              ${soloLectura ? `<span class="dash-header-chip">Solo lectura</span>` : ""}
              <span class="dash-header-chip" style="font-weight:500;color:${MARCA.textoSuave};">Actualizado al ${new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio) })}</span>
            </div>
          </div>

          ${!soloLectura ? `
          <div style="margin:0 0 22px;display:flex;gap:10px;flex-wrap:wrap;">
            <a href="/mi-panel/${slug}/editar?key=${req.query.key}"
               style="font-size:0.76rem;font-weight:700;color:${MARCA.verdeOscuro};background:#fff;
                      border:1.5px solid ${MARCA.borde};border-radius:100px;padding:8px 16px;text-decoration:none;">
              Editar mi negocio
            </a>
            <a href="/mi-panel/${slug}/clave?key=${req.query.key}"
               style="font-size:0.76rem;font-weight:700;color:${MARCA.verdeOscuro};background:#fff;
                      border:1.5px solid ${MARCA.borde};border-radius:100px;padding:8px 16px;text-decoration:none;">
              Cambiar mi clave
            </a>
            ${adminSesionValida(req) || pedidosRestaurante.habilitado(slug) ? `
            <a href="/mi-panel/${slug}/restaurante?key=${req.query.key}"
               style="font-size:0.76rem;font-weight:700;color:${MARCA.verdeOscuro};background:#fff;
                      border:1.5px solid ${MARCA.borde};border-radius:100px;padding:8px 16px;text-decoration:none;">
              Menú y pedidos
            </a>
            ` : ""}
            ${fs.existsSync(path.join(ACTAS_FIRMADAS_DIR, `${slug}.pdf`)) ? `
            <a href="/entrega/${slug}/firmada.pdf?key=${req.query.key}"
               style="font-size:0.76rem;font-weight:700;color:${MARCA.verdeOscuro};background:#fff;
                      border:1.5px solid ${MARCA.borde};border-radius:100px;padding:8px 16px;text-decoration:none;">
              Ver mi acta firmada
            </a>
            ` : ""}
          </div>
          ` : ""}

          ${tableroResenas}

          ${compacto ? vistaCompacta : `
          ${tarjetaPedidos}
          ${verPedidos ? `<div class="servicio-titulo">Tarjetas de reseñas</div>` : ""}

          ${otrasSedes.length > 0 ? `
          <div class="seccion">
            <div class="card-titulo">Tus otras sedes <span class="suave">${otrasSedes.length + 1} en total</span></div>
            <div class="chart-card" style="margin-top:0;padding:8px;">
              ${otrasSedes
                .map((s) => {
                  const otroNegocio = todosNegocios[s];
                  const rOtro = calcularResumen((datos[s] && datos[s].eventos) || []);
                  const yaEntro = adminSesionValida(req) || claveNegocioValida(otroNegocio, s, leerCookie(req, `tapin_sesion_${s}`));
                  return `<a href="${yaEntro ? `/mi-panel/${s}` : "/mis-negocios"}"
                             style="display:flex;justify-content:space-between;align-items:center;text-decoration:none;
                                    color:${MARCA.texto};padding:10px 10px;border-radius:8px;">
                            <span style="font-size:0.85rem;font-weight:600;">${escaparHtml(otroNegocio.nombre)}</span>
                            <span style="font-size:0.76rem;color:${MARCA.textoSuave};">${yaEntro ? `${rOtro.total} toques` : "Entrar"} →</span>
                          </a>`;
                })
                .join("")}
            </div>
          </div>
          ` : ""}

          ${!soloLectura ? `
          <div class="seccion">
            <div class="card-titulo">Vincular otra tarjeta</div>
            ${req.query.tarjeta === "ok" ? `<div class="reco" style="border-left-color:${MARCA.verde};margin-bottom:10px;">✓ Tarjeta vinculada — sus toques ya se suman a este negocio.</div>` : ""}
            ${req.query.tarjeta === "yaactiva" ? `<div class="reco" style="border-left-color:${MARCA.rojo};background:#FBEFE9;color:#993C1D;margin-bottom:10px;">Ese código ya está en uso por otra tarjeta activa.</div>` : ""}
            ${req.query.tarjeta === "noexiste" ? `<div class="reco" style="border-left-color:${MARCA.rojo};background:#FBEFE9;color:#993C1D;margin-bottom:10px;">Ese código no existe. Revisa que esté bien escrito.</div>` : ""}
            ${req.query.tarjeta === "mismo" ? `<div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;margin-bottom:10px;">Esa es la tarjeta que ya estás usando.</div>` : ""}
            ${req.query.tarjeta === "vacio" ? `<div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;margin-bottom:10px;">Escribe el código de la tarjeta.</div>` : ""}
            ${req.query.tarjeta === "renombrada" ? `<div class="reco" style="border-left-color:${MARCA.verde};margin-bottom:10px;">✓ Nombre actualizado.</div>` : ""}
            ${tarjetasVinculadas.length > 0 ? `
            <div class="chart-card" style="margin-top:0;padding:8px;">
              ${tarjetasVinculadas
                .map((t) => `<form action="/mi-panel/${slug}/tarjeta/${encodeURIComponent(t.codigo)}/renombrar?key=${encodeURIComponent(req.query.key)}" method="POST"
                                    style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;flex-wrap:wrap;">
                            <input type="text" name="etiqueta" value="${t.etiqueta ? escaparHtml(t.etiqueta) : ""}" placeholder="Sin nombre"
                                   style="flex:1;min-width:110px;border:1px solid transparent;background:transparent;font-size:0.85rem;font-weight:600;padding:4px 6px;border-radius:6px;font-family:inherit;"
                                   onfocus="this.style.borderColor='${MARCA.borde}';this.style.background='#fff';" onblur="this.style.borderColor='transparent';this.style.background='transparent';">
                            <span style="font-size:0.72rem;color:${MARCA.textoSuave};font-family:monospace;">${t.codigo}</span>
                            <button type="submit" style="background:none;border:none;color:${MARCA.verde};font-size:0.76rem;font-weight:700;cursor:pointer;padding:4px 8px;">Guardar</button>
                          </form>`)
                .join("")}
            </div>
            ` : ""}
            <div class="chart-card" style="margin-top:${tarjetasVinculadas.length > 0 ? "10px" : "0"};">
              <form action="/mi-panel/${slug}/agregar-tarjeta" method="GET" style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                <input type="hidden" name="key" value="${req.query.key}">
                <input type="text" name="codigo" placeholder="Código de la tarjeta"
                       style="flex:1;min-width:140px;padding:10px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.86rem;font-family:inherit;" required>
                <input type="text" name="etiqueta" placeholder="Ej: ${sugerenciaTarjeta} ${tarjetasVinculadas.length + 2}"
                       style="flex:1;min-width:140px;padding:10px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.86rem;font-family:inherit;">
                <button type="submit"
                        style="background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;padding:10px 18px;
                               font-size:0.84rem;font-weight:700;cursor:pointer;white-space:nowrap;">
                  Vincular
                </button>
              </form>
              <div class="suave" style="font-size:0.72rem;margin-top:8px;">¿Pediste una tarjeta de repuesto, o quieres poner una en cada ${sugerenciaTarjeta.toLowerCase()}? Escribe su código y, si quieres, un nombre para reconocerla — sus toques se suman aquí mismo, no crea un negocio aparte.</div>
            </div>
          </div>
          ` : ""}

          ${bloqueActividad}

          ${tarjetasVinculadas.length > 0 ? `
          <div class="seccion">
            <div class="card-titulo">Actividad por tarjeta <span class="suave">${sugerenciaTarjeta.toLowerCase()}, repuesto, etc.</span></div>
            ${actividadPorOrigen.length > 0 ? `
            <div class="chart-card" style="margin-top:0;">
              <div class="chart-card-titulo" style="text-align:left;margin-bottom:14px;">Últimos 7 días, por tarjeta</div>
              ${(() => {
                const maxSemana = Math.max(1, ...actividadPorOrigen.map((g) => g.semana));
                return actividadPorOrigen.map((g) => `
                <div style="margin-bottom:12px;">
                  <div style="display:flex;justify-content:space-between;font-size:0.78rem;margin-bottom:4px;">
                    <span style="font-weight:600;">${escaparHtml(g.etiqueta)}</span><b>${g.semana}</b>
                  </div>
                  <div style="height:9px;border-radius:100px;background:${MARCA.borde};overflow:hidden;">
                    <div style="height:100%;border-radius:100px;background:${MARCA.verde};width:${Math.max(3, Math.round((g.semana / maxSemana) * 100))}%;"></div>
                  </div>
                </div>`).join("");
              })()}
            </div>
            ` : ""}
            <div class="chart-card" style="margin-top:10px;padding:8px;">
              ${actividadPorOrigen.length > 0 ? actividadPorOrigen.map((g, i) => `
                <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 12px;${i < actividadPorOrigen.length - 1 ? `border-bottom:1px solid ${MARCA.borde};` : ""}">
                  <span style="font-size:0.86rem;font-weight:600;">${escaparHtml(g.etiqueta)}</span>
                  <div style="display:flex;gap:18px;text-align:right;">
                    <div><div style="font-size:1rem;font-weight:800;color:${MARCA.texto};">${g.hoy}</div><div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Hoy</div></div>
                    <div><div style="font-size:1rem;font-weight:800;color:${MARCA.texto};">${g.semana}</div><div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">7 días</div></div>
                    <div><div style="font-size:1rem;font-weight:800;color:${MARCA.verde};">${g.total}</div><div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Total</div></div>
                  </div>
                </div>
              `).join("")
                : `<div class="sentimiento-vacio">Todavía no hay toques registrados en ninguna tarjeta.</div>`}
            </div>

            ${horaDetalle ? `
            <div class="chart-card" style="margin-top:10px;">
              <div class="chart-card-titulo" style="text-align:left;margin-bottom:10px;">Ver el día de una tarjeta</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
                ${opcionesTarjeta.map((etq) => `<a href="/mi-panel/${slug}?key=${encodeURIComponent(req.query.key)}&verTarjeta=${encodeURIComponent(etq)}&verFecha=${verFecha}#mi-negocio" style="text-decoration:none;font-size:0.72rem;font-weight:700;padding:6px 12px;border-radius:999px;border:1px solid ${verTarjeta === etq ? MARCA.verde : MARCA.borde};background:${verTarjeta === etq ? MARCA.verdeClaro : "#fff"};color:${MARCA.verdeOscuro};">${escaparHtml(etq)}</a>`).join("")}
              </div>
              <form method="GET" action="/mi-panel/${slug}" style="display:flex;gap:8px;align-items:center;margin-bottom:14px;">
                <input type="hidden" name="key" value="${req.query.key}">
                <input type="hidden" name="verTarjeta" value="${escaparHtml(verTarjeta)}">
                <input type="date" name="verFecha" value="${verFecha}" max="${hoyLocalStr}"
                       style="padding:8px 10px;border:1px solid ${MARCA.borde};border-radius:8px;font-size:0.8rem;font-family:inherit;">
                <button type="submit" style="background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:8px;padding:8px 14px;font-size:0.78rem;font-weight:700;cursor:pointer;">Ver</button>
              </form>
              ${horaDetalle.total > 0 ? `
                <div class="horas-chart">${barraHoras(horaDetalle.porHora, horaDetalle.picoHora)}</div>
                <div class="horas-labels"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>
                <div class="horas-nota">${escaparHtml(verTarjeta)} el ${verFecha}: <b>${horaDetalle.total} toques</b> · pico <b>${horaDetalle.picoHora}:00</b> (${horaDetalle.maxToques})</div>
              ` : `<div class="sentimiento-vacio">${escaparHtml(verTarjeta)} no tuvo toques ese día.</div>`}
            </div>
            ` : ""}

            <div class="suave" style="font-size:0.72rem;margin-top:8px;">"Tarjeta principal" es la que activaste primero — las demás son las que vinculaste después.</div>
          </div>
          ` : ""}

          <div class="seccion grid-2">
            ${meta ? `
            <div>
              <div class="card-titulo">Meta del mes</div>
              <div class="chart-card" style="margin-top:0;">
                <div style="display:flex;justify-content:space-between;font-size:0.82rem;margin-bottom:6px;">
                  <span>${meta.toquesMes} de ${meta.metaMensual} toques</span><b>${meta.pct}%</b>
                </div>
                <div style="height:10px;border-radius:100px;background:${MARCA.borde};overflow:hidden;">
                  <div style="height:100%;border-radius:100px;background:${meta.pct >= 100 ? MARCA.oro : MARCA.verde};width:${meta.pct}%;"></div>
                </div>
              </div>
            </div>
            ` : ""}
            ${comparativoMes.disponible ? `
            <div>
              <div class="card-titulo">Este mes vs. el anterior</div>
              <div class="chart-card" style="margin-top:0;display:flex;gap:10px;align-items:center;">
                <div style="text-align:center;flex:1;">
                  <div style="font-size:1.2rem;font-weight:800;color:${MARCA.verdeOscuro};">${comparativoMes.mesActual}</div>
                  <div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Este mes</div>
                </div>
                <div style="text-align:center;flex:1;">
                  <div style="font-size:1.2rem;font-weight:800;color:${MARCA.textoSuave};">${comparativoMes.mesAnterior}</div>
                  <div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Mes anterior</div>
                </div>
                <div style="text-align:center;flex:1;">
                  <div style="font-size:1rem;font-weight:800;color:${comparativoMes.cambioPct >= 0 ? MARCA.verde : MARCA.rojo};">
                    ${comparativoMes.cambioPct >= 0 ? "+" : ""}${comparativoMes.cambioPct}%
                  </div>
                  <div style="font-size:0.64rem;color:${MARCA.textoSuave};text-transform:uppercase;">Cambio</div>
                </div>
              </div>
              ${comparativoAnio ? `<div class="ultimo-toque" style="margin-top:8px;font-size:0.72rem;">Vs. año pasado: <b>${comparativoAnio.cambioPct >= 0 ? "+" : ""}${comparativoAnio.cambioPct}%</b></div>` : ""}
            </div>
            ` : ""}
          </div>

          <div class="seccion pro-original">
            <div class="card-titulo">Calendario del mes</div>
            <div class="chart-card" style="margin-top:0;">
              <div style="display:flex;gap:24px;align-items:center;flex-wrap:wrap;">
                <div style="flex-shrink:0;">
                  <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:5px;max-width:260px;">
                    ${Array.from({ length: calendario.primerDiaSemana }, () => `<div></div>`).join("")}
                    ${calendario.dias.map((v, i) => {
                      const intensidad = v === 0 ? 0 : Math.max(0.15, v / calendario.max);
                      const nivel = v === 0 ? 0 : Math.max(1, Math.ceil(intensidad * 4));
                      return `<div class="cal-dia ${v === 0 ? "cal-vacio" : `cal-activo cal-nivel-${nivel}`}" title="${i + 1}: ${v} toques" style="aspect-ratio:1;border-radius:6px;
                              background:${v === 0 ? MARCA.borde : `rgba(15,81,50,${intensidad})`};
                              display:flex;align-items:center;justify-content:center;font-size:0.66rem;font-weight:600;
                              color:${intensidad > 0.5 ? "#fff" : MARCA.textoSuave};">${i + 1}</div>`;
                    }).join("")}
                  </div>
                  <div class="cal-leyenda" style="text-align:left;font-size:0.7rem;color:${MARCA.textoSuave};margin-top:12px;">Más oscuro = más toques</div>
                </div>
                ${totalCalificado > 0 ? `
                <div style="display:flex;gap:14px;align-items:flex-end;height:150px;flex-shrink:0;border-left:1px solid ${MARCA.borde};padding-left:24px;">
                  <div style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;">
                    <div style="font-size:0.8rem;font-weight:800;color:${MARCA.verde};margin-bottom:6px;">${pctPositivas}%</div>
                    <div style="width:38px;border-radius:7px 7px 3px 3px;background:${MARCA.verde};height:${Math.max(6, pctPositivas)}%;"></div>
                    <div style="font-size:0.68rem;color:${MARCA.textoSuave};margin-top:8px;text-align:center;">Positivas<br><b style="color:${MARCA.texto};">${testimonios.length}</b></div>
                  </div>
                  <div style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;">
                    <div style="font-size:0.8rem;font-weight:800;color:${MARCA.rojo};margin-bottom:6px;">${pctNegativas}%</div>
                    <div style="width:38px;border-radius:7px 7px 3px 3px;background:${MARCA.rojo};height:${Math.max(6, pctNegativas)}%;"></div>
                    <div style="font-size:0.68rem;color:${MARCA.textoSuave};margin-top:8px;text-align:center;">Quejas<br><b style="color:${MARCA.texto};">${quejas.length}</b></div>
                  </div>
                </div>
                ` : ""}
              </div>
            </div>
          </div>

          ${r.total === 0 ? `
          <div class="seccion">
            <div class="card-titulo">Primeros pasos</div>
            <div class="grid-3">
              <div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;">
                Comparte el link de tu tarjeta con tus primeros clientes: <b>${req.protocol}://${req.get("host")}/r/${slug}</b>
              </div>
              <div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;">
                Verifica que tu <a href="/mi-panel/${slug}/editar?key=${req.query.key}" style="color:#3F4A3D;">enlace de reseñas de Google</a> sea el correcto antes del primer toque.
              </div>
              <div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;">
                Invita a un cliente frecuente a dejar tu primera reseña — así pruebas que todo el flujo funciona.
              </div>
            </div>
          </div>
          ` : ""}

          ${esPro(negocio) ? `
          <section class="panel-boceto panel-pro" aria-label="Resumen detallado del negocio">
            <div class="boceto-fila-superior">
              <div class="boceto-bloque">
                <div class="card-titulo">Calendario del mes</div>
                <div class="chart-card">
                  <div class="boceto-calendario">
                    ${Array.from({ length: calendario.primerDiaSemana }, () => `<div></div>`).join("")}
                    ${calendario.dias.map((v, i) => {
                      const intensidad = v === 0 ? 0 : Math.max(0.15, v / calendario.max);
                      const nivel = v === 0 ? 0 : Math.max(1, Math.ceil(intensidad * 4));
                      return `<div class="cal-dia ${v === 0 ? "cal-vacio" : `cal-activo cal-nivel-${nivel}`}" title="${i + 1}: ${v} toques" style="aspect-ratio:1;border-radius:6px;background:${v === 0 ? MARCA.borde : `rgba(15,81,50,${intensidad})`};display:flex;align-items:center;justify-content:center;font-size:.66rem;font-weight:600;color:${intensidad > .5 ? "#fff" : MARCA.textoSuave};">${i + 1}</div>`;
                    }).join("")}
                  </div>
                  <div class="cal-leyenda" style="text-align:center;font-size:.7rem;color:${MARCA.textoSuave};margin-top:12px;">Más oscuro = más toques</div>
                </div>
              </div>

            </div>

            <div class="boceto-fila-media" id="actividad">
              <div class="boceto-bloque">
                <div class="card-titulo">Tus horas pico <span class="suave">30 días</span></div>
                <div class="chart-card">
                  <div class="horas-visual">
                    <div class="horas-visual-top"><span>Actividad por hora</span>${horas.totalMes > 0 ? `<span class="hora-pico-badge">Pico ${horas.picoHora}:00</span>` : `<span class="hora-pico-badge">Sin datos</span>`}</div>
                    <div class="horas-chart">${barraHoras(horas.porHora, horas.picoHora)}</div>
                    <div class="horas-labels"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>
                  </div>
                  ${horas.totalMes > 0 ? `<div class="horas-nota">La barra dorada marca tu hora con mayor actividad · <b>${horas.maxToques} toques</b></div>` : `<div class="horas-nota">Aún no hay suficientes datos para identificar tu hora pico.</div>`}
                </div>
              </div>
              <div class="boceto-bloque">
                <div class="card-titulo">Actividad reciente</div>
                <div class="chart-card"><table class="tabla-actividad"><tr><th>Fecha</th><th>Dispositivo</th></tr>${actividadReciente || `<tr><td colspan="2" style="text-align:center;color:${MARCA.textoSuave};">Sin toques todavía</td></tr>`}</table></div>
              </div>
            </div>

            <div class="boceto-botones" aria-label="Herramientas">
              <a class="boceto-boton" href="/reportes-guardados/${slug}?key=${req.query.key}">Reportes guardados <span>→</span></a>
            </div>

            <div class="boceto-contenidos">
              <div class="boceto-contenido"><div class="boceto-contenido-titulo">Recomendaciones</div>${recomendacionesHtml || `<div class="reco">Sigue reuniendo toques para conocer el comportamiento general de tu negocio.</div>`}</div>
            </div>
          </section>

          <div class="pro-original" aria-hidden="true">
          ${resumenFrase || caida || diaFlojo || clientesRecurrentes > 0 || percentil !== null ? `
          <div class="seccion">
            <div class="card-titulo">Lo que dicen tus datos</div>
            <div class="grid-3">
              ${resumenFrase ? `<div class="reco" style="border-left-color:${MARCA.verde};"><b>Resumen (30 días):</b> ${resumenFrase}</div>` : ""}
              ${caida ? `<div class="reco" style="border-left-color:${MARCA.rojo};background:#FBEFE9;color:#993C1D;">
                <b>⚠ Caída esta semana</b> — ${caida.pctCaida}% por debajo de tu propio promedio (~${caida.promedioSemanal} toques/semana).
              </div>` : ""}
              ${diaFlojo ? `<div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;">
                Tu día más flojo históricamente es el <b>${diaFlojo.dia}</b> — considera una promo esos días.
              </div>` : ""}
              ${clientesRecurrentes > 0 ? `<div class="reco" style="border-left-color:${MARCA.verde};">
                Tienes <b>${clientesRecurrentes} ${clientesRecurrentes === 1 ? "cliente" : "clientes"}</b> que ya te calificaron 3 veces o más — son tus más fieles.
              </div>` : ""}
              ${percentil !== null ? `<div class="reco" style="border-left-color:${MARCA.verde};">
                Estás en el <b>${percentil >= 50 ? "top " + (100 - percentil + 1) + "%" : "resto"}</b> de los negocios de tu categoría en toques esta semana.
              </div>` : ""}
            </div>
          </div>
          ` : ""}
          <div class="seccion grid-3">
            <div>
              <div class="card-titulo">Tus horas pico <span class="suave">30 días</span></div>
              <div class="chart-card" style="margin-top:0;">
                <div class="horas-chart">${barraHoras(horas.porHora, horas.picoHora)}</div>
                <div class="horas-labels"><span>12am</span><span>12pm</span><span>11pm</span></div>
                ${horas.totalMes > 0
                  ? `<div class="horas-nota">Pico: <b>${horas.picoHora}:00</b> (${horas.maxToques})</div>`
                  : `<div class="horas-nota">Sin suficientes datos.</div>`}
              </div>
            </div>
          </div>

          <div class="seccion seccion-actividad">
            <div class="card-titulo">Actividad reciente</div>
            <div class="chart-card" style="margin-top:0;">
              <table class="tabla-actividad">
                <tr><th>Fecha</th><th>Dispositivo</th></tr>
                ${actividadReciente || `<tr><td colspan="2" style="text-align:center;color:${MARCA.textoSuave};">Sin toques todavía</td></tr>`}
              </table>
            </div>
          </div>

          <div class="seccion grid-2">
            <div>
              <div class="card-titulo">Más de tu plan Pro</div>
              <div class="reco" style="border-left-color:${MARCA.verde};">
                <b>Reporte PDF mensual</b> — a fin de mes te llega por correo el análisis completo de tu negocio, automáticamente.
              </div>
              <div class="fila-herramientas">
                <a href="/reportes-guardados/${slug}?key=${req.query.key}" class="btn-herramienta">Reportes guardados</a>
              </div>
            </div>
            <div>
              <div class="card-titulo">Recomendaciones para ti</div>
              ${recomendacionesHtml}
            </div>
          </div>
          </div>
          ` : `
          <div class="seccion">
            <div class="seccion-header">
              <div class="eyebrow">Plan Básico</div>
              <h2>Mejora a Pro y desbloquea todo esto</h2>
              <p>${horas.totalMes > 0
                ? `Con Pro verías, por ejemplo, que tu hora pico real es <b>${horas.picoHora}:00</b> — información que hoy tenemos calculada pero no te podemos mostrar.`
                : `Tu plan actual muestra lo esencial. Con Pro tienes mucho más detalle para tomar decisiones.`}</p>
            </div>
            <div class="chart-card" style="opacity:0.55;filter:grayscale(0.4);pointer-events:none;">
              <div class="horas-chart">${barraHoras(horas.porHora, horas.picoHora)}</div>
              <div class="horas-labels"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>11pm</span></div>
              <div class="horas-nota">Tus horas pico — bloqueado en el plan Básico.</div>
            </div>
            <div class="chart-card" style="opacity:0.55;filter:grayscale(0.4);pointer-events:none;margin-top:10px;">
              ${totalCalificado > 0
                ? `<div class="sentimiento-barra">
                     <div style="width:${pctPositivas}%;background:${MARCA.verde};"></div>
                     <div style="width:${pctNegativas}%;background:${MARCA.rojo};"></div>
                   </div>
                   <div class="sentimiento-leyenda">
                     <span><i style="background:${MARCA.verde};"></i>Positivas: ${testimonios.length} (${pctPositivas}%)</span>
                     <span><i style="background:${MARCA.rojo};"></i>Quejas: ${quejas.length} (${pctNegativas}%)</span>
                   </div>`
                : `<div class="sentimiento-vacio">Todavía no hay calificaciones registradas.</div>`}
              <div class="horas-nota">Cómo te calificaron — bloqueado en el plan Básico.</div>
            </div>
            <div class="reco" style="border-left-color:${MARCA.oro};background:#EEF1EC;color:#3F4A3D;">
              Con <b>Plan Pro</b> ($${PRECIO_PRO_COP.toLocaleString("es-CO")} COP/mes) obtienes:
              <ul style="margin:8px 0 0;padding-left:18px;">
                <li>Gráfica de horas pico (cuándo te tocan más)</li>
                <li>Desglose de reputación: positivas vs. quejas privadas</li>
                <li>Tabla de actividad reciente con cada toque</li>
                <li>Recomendaciones automáticas para tu negocio</li>
                <li>Reporte PDF mensual por correo</li>
                <li>Comparación con tu sector</li>
              </ul>
            </div>
            <div style="text-align:center;margin-top:18px;">
              <a href="/mejorar-a-pro/${slug}?key=${req.query.key}"
                 style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;
                        padding:13px 26px;border-radius:10px;font-weight:700;font-size:0.9rem;">
                Pagar y activar Plan Pro
              </a>
              <div style="margin-top:10px;font-size:0.78rem;color:${MARCA.textoSuave};">
                $${PRECIO_PRO_COP.toLocaleString("es-CO")} COP/mes · se activa al instante
              </div>
            </div>
          </div>
          `}
          `}

        </div>
          </main>
        </div>
      </body>
    </html>
  `);
});


// ---------- Autogestión del negocio (sin necesitar al admin) ----------

// El negocio edita sus propios datos básicos (no el plan ni el código —
// eso lo sigue controlando Tapin desde /editar).
app.get("/mi-panel/:slug/editar", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  const claveUsada = claveEfectiva(req, slug);
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, claveUsada)) {
    return res.status(401).send("No autorizado.");
  }
  req.query.key = claveUsada;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Editar negocio — ${escaparHtml(negocio.nombre)}</title>
        <style>
          ${ESTILO_BASE}
          .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:480px;
                     box-shadow:0 8px 24px rgba(11,61,44,0.06);}
          label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin:14px 0 6px;}
          label:first-of-type{margin-top:0;}
          input,select{width:100%;padding:11px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.92rem;font-family:inherit;box-sizing:border-box;}
          button{margin-top:22px;width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;
                 padding:13px;font-size:0.95rem;font-weight:700;cursor:pointer;}
          .volver{display:inline-block;margin-top:14px;font-size:0.82rem;color:${MARCA.textoSuave};}
          ${ESTILO_SIDEBAR_NEGOCIO}
        </style>
      </head>
      <body>
        <div class="dashboard-layout">
        ${htmlSidebarNegocio({ slug, clave: req.query.key, nombre: negocio.nombre, activo: "editar", pedidos: adminSesionValida(req) || pedidosRestaurante.habilitado(slug), soloLectura: false })}
        <main class="dashboard-main">
        <div class="content">
          <div class="eyebrow">Ajustes · ${escaparHtml(negocio.nombre)}</div>
          <h1 class="titulo-pagina">Datos del negocio</h1>
          <div class="form-card">
            <form method="POST" action="/mi-panel/${slug}/editar?key=${req.query.key}">
              <label>Nombre del negocio</label>
              <input type="text" name="nombre" required value="${escaparHtml(negocio.nombre || "")}">

              <label>Enlace de reseñas de Google</label>
              <input type="url" name="googleUrl" required value="${escaparHtml(negocio.googleUrl || "")}">

              <label>Email (alertas y reportes)</label>
              <input type="email" name="email" required value="${escaparHtml(negocio.email || "")}">

              <label>Dirección</label>
              <input type="text" name="direccion" value="${escaparHtml(negocio.direccion || "")}">

              <label>Ciudad</label>
              <input type="text" name="ciudad" value="${escaparHtml(negocio.ciudad || "")}">

              <label>Categoría</label>
              <select name="categoria">
                ${["restaurante", "peluqueria", "tienda", "clinica", "otro"]
                  .map((c) => `<option value="${c}" ${negocio.categoria === c ? "selected" : ""}>${c.charAt(0).toUpperCase() + c.slice(1)}</option>`)
                  .join("")}
              </select>

              <button type="submit">Guardar cambios</button>
            </form>
          </div>
          <a class="volver" href="${urlAjustesNegocio(req, slug)}">&larr; Volver a Ajustes</a>
        </div>
        </main>
        </div>
      </body>
    </html>
  `);
});

// Abrir el enlace solo muestra un botón: algunos correos abren los enlaces solos.
function cambioDeCorreo(slug, token) {
  const entrada = leerTokensAccesoNegocio()[huellaToken(String(token || ""))];
  const negocio = obtenerNegocio(slug);
  if (!entrada || !negocio || entrada.tipo !== "cambio-correo" || entrada.slug !== slug || !(new Date(entrada.expiraEl) > new Date())) return null;
  // Si el correo ya cambió por otro lado, este enlace viejo no vale.
  if (String(negocio.email || "").trim() !== entrada.correoActual) return null;
  return { entrada, negocio };
}
const correoVencido = (res) => res.status(400).send(paginaRegistro("Enlace vencido", `<div class="reg" style="text-align:center;"><h1 class="titulo-pagina">Este enlace ya no sirve</h1><p>Pide el cambio de correo otra vez desde tu panel.</p><a class="boton" href="/mis-negocios">Entrar a mi panel</a></div>`));
app.get("/mi-panel/:slug/correo/confirmar", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const c = cambioDeCorreo(req.params.slug, req.query.token);
  if (!c) return correoVencido(res);
  res.send(paginaRegistro("Confirma tu correo", `<form class="reg" method="POST" action="/mi-panel/${encodeURIComponent(req.params.slug)}/correo/confirmar" style="text-align:center;">
    <h1 class="titulo-pagina">Cambiar el correo</h1>
    <p>El correo de <b>${escaparHtml(c.negocio.nombre)}</b> pasará a ser <b>${escaparHtml(c.entrada.correoNuevo)}</b>.</p>
    <input type="hidden" name="token" value="${escaparHtml(String(req.query.token))}">
    <button type="submit">Sí, cambiar el correo</button>
    <p class="nota" style="margin-top:14px;">Si no fuiste tú, cierra esta página.</p></form>`));
});
app.post("/mi-panel/:slug/correo/confirmar", limitarIntentos(10, 15), (req, res) => {
  const { slug } = req.params;
  const c = cambioDeCorreo(slug, (req.body || {}).token);
  if (!c) return correoVencido(res);
  const tokens = leerTokensAccesoNegocio();
  delete tokens[huellaToken(String(req.body.token))];
  guardarTokensAccesoNegocio(tokens);
  guardarCambiosNegocio(slug, c.negocio, { email: c.entrada.correoNuevo });
  registrarAuditoria(slug, c.negocio, "Confirmó el cambio de correo del negocio");
  res.send(paginaRegistro("Correo cambiado", `<div class="reg" style="text-align:center;"><h1 class="titulo-pagina">Correo cambiado</h1><p>Desde ahora los avisos y la recuperación de la clave llegan a <b>${escaparHtml(c.entrada.correoNuevo)}</b>.</p><a class="boton" href="/mis-negocios">Entrar a mi panel</a></div>`));
});

// Cerrar sesión del dueño: borra la sesión en el servidor, no solo en el
// navegador. Así una copia de la sesión tampoco sirve después.
app.post("/mi-panel/:slug/salir", (req, res) => {
  const { slug } = req.params;
  const guardada = leerCookies(req)[`tapin_sesion_${slug}`];
  if (guardada && obtenerNegocio(slug)) {
    const tokens = leerTokensAccesoNegocio();
    const entrada = tokens[huellaToken(guardada)];
    if (entrada && entrada.slug === slug && !entrada.tipo) {
      delete tokens[huellaToken(guardada)];
      guardarTokensAccesoNegocio(tokens);
    }
    res.append("Set-Cookie", `tapin_sesion_${slug}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
  }
  res.setHeader("Cache-Control", "no-store");
  res.redirect(303, "/mis-negocios");
});

app.post("/mi-panel/:slug/editar", limitarIntentos(20, 15), async (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  const { nombre, googleUrl, email, direccion, ciudad, categoria } = req.body;
  if (!nombre || !googleUrl || !email) {
    return res.status(400).send("Nombre, enlace de Google y correo son obligatorios.");
  }
  if (!esLinkGoogleValido(googleUrl)) {
    return res.status(400).send(
      "Ese enlace no parece ser de Google Maps/Reseñas. Verifica el link e inténtalo de nuevo."
    );
  }
  const corto = (x, max) => (x === undefined ? undefined : String(x).trim().slice(0, max));
  // Con el correo se recupera la clave: por eso una sesión abierta no basta para
  // cambiarlo. Lo confirma quien recibe el correo que ya estaba guardado.
  const correoActual = String(negocio.email || "").trim();
  const correoNuevo = corto(email, 120);
  const cambiaCorreo = !!correoActual && correoNuevo.toLowerCase() !== correoActual.toLowerCase();
  if ((cambiaCorreo || !correoActual) && !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/.test(correoNuevo)) {
    return res.status(400).send("Ese correo no parece válido. Revísalo e inténtalo de nuevo.");
  }
  guardarCambiosNegocio(slug, negocio, {
    nombre: corto(nombre, 80), googleUrl: corto(googleUrl, 1000), email: cambiaCorreo ? correoActual : correoNuevo, direccion: corto(direccion, 160), ciudad: corto(ciudad, 60),
    categoria: /^[a-z0-9_-]{1,30}$/i.test(categoria || "") ? categoria : negocio.categoria,
  });
  if (cambiaCorreo) {
    const tokens = leerTokensAccesoNegocio();
    const ahora = Date.now();
    // Solo vale el último cambio pedido.
    for (const k in tokens) if (new Date(tokens[k].expiraEl).getTime() < ahora || (tokens[k].tipo === "cambio-correo" && tokens[k].slug === slug)) delete tokens[k];
    const token = "ccorreo_" + generarToken();
    tokens[huellaToken(token)] = { tipo: "cambio-correo", slug, correoNuevo, correoActual, expiraEl: new Date(ahora + 24 * 60 * 60 * 1000).toISOString() };
    guardarTokensAccesoNegocio(tokens);
    const link = `${req.protocol}://${req.get("host")}/mi-panel/${encodeURIComponent(slug)}/correo/confirmar?token=${token}`;
    const envio = await enviarEmail(correoActual, `Confirma el cambio de correo — ${negocio.nombre}`,
      `<div style="font-family:-apple-system,Arial,sans-serif;max-width:480px;">
        <h2 style="color:${MARCA.verdeOscuro};">¿Quieres cambiar tu correo?</h2>
        <p>Desde el panel de <b>${escaparHtml(negocio.nombre)}</b> pidieron cambiar este correo por <b>${escaparHtml(correoNuevo)}</b>. Ese correo podrá recuperar la clave del negocio.</p>
        <a href="${link}" style="display:inline-block;background:${MARCA.verdeOscuro};color:#fff;text-decoration:none;padding:13px 22px;border-radius:9px;font-weight:700;margin:12px 0;">Confirmar el cambio</a>
        <p style="font-size:0.85rem;color:#888;">El enlace sirve por 24 horas. <b>Si no fuiste tú, no lo toques</b> y cambia tu clave: alguien tiene abierto tu panel.</p>
      </div>`).catch(() => ({ ok: false }));
    registrarAuditoria(slug, negocio, "Pidió cambiar el correo del negocio (falta confirmarlo)");
    return res.send(paginaRegistro("Confirma tu correo", `<div class="reg" style="text-align:center;">
      <h1 class="titulo-pagina">${envio && envio.ok ? "Falta confirmar el correo" : "No pudimos mandar el correo"}</h1>
      <p>${envio && envio.ok ? `Lo demás quedó guardado. Para cambiar el correo, toca el enlace que te mandamos a <b>${escaparHtml(correoActual)}</b>.` : `Lo demás quedó guardado, pero tu correo sigue siendo <b>${escaparHtml(correoActual)}</b>. Inténtalo más tarde.`}</p>
      <p class="nota">¿Ya no usas ese correo? <a href="https://wa.me/573003489609" target="_blank" rel="noopener">Escríbenos por WhatsApp</a> y te ayudamos.</p>
      <a class="boton" href="/mi-panel/${encodeURIComponent(slug)}">Volver a mi panel</a></div>`));
  }
  res.redirect(`/mi-panel/${slug}?key=${req.query.key}`);
});

// El negocio cambia su propia clave de acceso (por si la olvidan, la
// comparten de más, o simplemente quieren una nueva). Pide la clave actual
// para poder cambiarla — como cualquier cambio de contraseña normal.
app.get("/mi-panel/:slug/clave", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  const claveUsada = claveEfectiva(req, slug);
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, claveUsada)) {
    return res.status(401).send("No autorizado.");
  }
  req.query.key = claveUsada;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Cambiar clave — ${escaparHtml(negocio.nombre)}</title>
        <style>
          ${ESTILO_BASE}
          .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:420px;
                     box-shadow:0 8px 24px rgba(11,61,44,0.06);}
          label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin:14px 0 6px;}
          label:first-of-type{margin-top:0;}
          input{width:100%;padding:11px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.92rem;font-family:inherit;box-sizing:border-box;}
          button{margin-top:22px;width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;
                 padding:13px;font-size:0.95rem;font-weight:700;cursor:pointer;}
          .volver{display:inline-block;margin-top:14px;font-size:0.82rem;color:${MARCA.textoSuave};}
        </style>
      </head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Seguridad</div>
          <h1 class="titulo-pagina">Cambiar mi clave de acceso</h1>
          <div class="form-card">
            <form method="POST" action="/mi-panel/${slug}/clave?key=${req.query.key}">
              <label>Nueva clave (mínimo 8 caracteres)</label>
              <input type="text" name="claveNueva" required minlength="8">
              <button type="submit">Enviarme la confirmación por correo</button>
            </form>
          </div>
          <p style="font-size:0.78rem;color:${MARCA.textoSuave};max-width:420px;">
            Por seguridad, te mandamos un correo a <b>${escaparHtml(negocio.email || "tu correo registrado")}</b> para confirmar el cambio —
            la clave no se actualiza hasta que hagas clic en ese link. Así, si alguien más entró con tu link viejo,
            no puede cambiarte la clave sin que te enteres.
          </p>
          <a class="volver" href="/mi-panel/${slug}?key=${req.query.key}">&larr; Volver a mi panel</a>
        </div>
      </body>
    </html>
  `);
});

app.post("/mi-panel/:slug/clave", limitarIntentos(6, 15), async (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  const claveNueva = (req.body.claveNueva || "").trim();
  if (claveNueva.length < 8 || claveFacil(slug, claveNueva)) {
    return res.status(400).send("La clave debe tener al menos 8 caracteres y no puede ser el código de tu tarjeta.");
  }
  if (!negocio.email) {
    return res.status(400).send("Este negocio no tiene correo registrado — no podemos mandarte la confirmación. Agrega un correo en \"Editar mi negocio\" primero.");
  }

  // Guarda la clave nueva PENDIENTE de confirmar (30 minutos), no la aplica
  // todavía — solo se activa cuando el dueño hace clic en el link del correo.
  const tokens = leerTokensAccesoNegocio();
  const ahora = Date.now();
  for (const t in tokens) {
    if (new Date(tokens[t].expiraEl).getTime() < ahora) delete tokens[t];
  }
  const token = "cclave_" + generarToken();
  const pendiente = hashClaveNegocio(claveNueva); // la clave nueva tampoco se guarda tal cual
  tokens[huellaToken(token)] = {
    tipo: "cambio-clave",
    slug,
    claveNuevaHash: pendiente.hash,
    claveNuevaSalt: pendiente.salt,
    expiraEl: new Date(ahora + 30 * 60 * 1000).toISOString(),
  };
  guardarTokensAccesoNegocio(tokens);

  const linkConfirmacion = `${req.protocol}://${req.get("host")}/mi-panel/${slug}/clave/confirmar?token=${token}`;
  await enviarEmail(
    negocio.email,
    `Confirma el cambio de clave en tu panel — ${negocio.nombre}`,
    `
      <div style="font-family:-apple-system,Arial,sans-serif;max-width:480px;">
        <h2 style="color:${MARCA.verdeOscuro};margin-bottom:4px;">¿Pediste cambiar tu clave?</h2>
        <p style="color:#666;">Alguien con acceso a tu panel de <b>${escaparHtml(negocio.nombre)}</b> pidió cambiar la clave de acceso. Si fuiste tú, confirma aquí:</p>
        <a href="${linkConfirmacion}" style="display:inline-block;background:${MARCA.verdeOscuro};color:#fff;text-decoration:none;
           padding:13px 22px;border-radius:9px;font-weight:700;margin:12px 0;">Confirmar cambio de clave</a>
        <p style="font-size:0.85rem;color:#888;">Este link expira en 30 minutos. Si no pediste este cambio, ignora este correo — tu clave actual sigue funcionando igual.</p>
      </div>
    `
  ).catch(() => {});

  res.send(`
    <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${ESTILO_BASE}
        .ok-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;}
      </style></head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Revisa tu correo</div>
          <h1 class="titulo-pagina">Te mandamos un link de confirmación</h1>
          <div class="ok-card">
            <p>Te escribimos a <b>${escaparHtml(negocio.email)}</b> — abre ese correo y haz clic en el link para que la clave nueva quede activa. Tu clave actual sigue funcionando mientras tanto.</p>
            <p style="font-size:0.8rem;color:${MARCA.textoSuave};margin-top:12px;">El link expira en 30 minutos.</p>
          </div>
          <a class="volver" href="/mi-panel/${slug}?key=${req.query.key}" style="display:inline-block;margin-top:14px;font-size:0.82rem;color:${MARCA.textoSuave};">&larr; Volver a mi panel</a>
        </div>
      </body>
    </html>
  `);
});

// Paso 2: el dueño hace clic en el link del correo — ahí sí se aplica la
// clave nueva de verdad.
app.get("/mi-panel/:slug/clave/confirmar", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const token = String(req.query.token || "");
  const tokens = leerTokensAccesoNegocio();
  const entrada = tokens[huellaToken(token)];
  if (!entrada || entrada.tipo !== "cambio-clave" || entrada.slug !== slug) {
    return res.status(400).send("Este link de confirmación no es válido o ya se usó.");
  }
  if (new Date(entrada.expiraEl).getTime() < Date.now()) {
    delete tokens[huellaToken(token)];
    guardarTokensAccesoNegocio(tokens);
    return res.status(400).send("Este link de confirmación ya expiró — pide el cambio de clave de nuevo desde tu panel.");
  }

  // Ojo: esta página SOLO muestra la confirmación — no cambia nada todavía.
  // El cambio real se hace con el botón de abajo (POST). Si fuera al revés
  // (cambiar la clave con solo visitar este link), algunos correos como
  // Outlook o filtros de seguridad "escanean" los links automáticamente
  // antes de que la persona los abra, lo que consumiría el token sin que el
  // dueño realmente haya hecho clic.
  res.send(`
    <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${ESTILO_BASE}
        .ok-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;}
        button{width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;padding:13px;
               font-size:0.95rem;font-weight:700;cursor:pointer;margin-top:8px;}
      </style></head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Último paso</div>
          <h1 class="titulo-pagina">Confirma el cambio de tu clave</h1>
          <div class="ok-card">
            <p>Vas a cambiar la clave de acceso de <b>${escaparHtml(negocio.nombre)}</b>. Si fuiste tú quien lo pidió, confirma aquí abajo.</p>
            <form method="POST" action="/mi-panel/${slug}/clave/confirmar">
              <input type="hidden" name="token" value="${escaparHtml(token)}">
              <button type="submit">Sí, confirmar cambio de clave</button>
            </form>
          </div>
        </div>
      </body>
    </html>
  `);
});

app.post("/mi-panel/:slug/clave/confirmar", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const token = String(req.body.token || "");
  const tokens = leerTokensAccesoNegocio();
  const entrada = tokens[huellaToken(token)];
  if (!entrada || entrada.tipo !== "cambio-clave" || entrada.slug !== slug) {
    return res.status(400).send("Este link de confirmación no es válido o ya se usó.");
  }
  if (new Date(entrada.expiraEl).getTime() < Date.now()) {
    delete tokens[huellaToken(token)];
    guardarTokensAccesoNegocio(tokens);
    return res.status(400).send("Este link de confirmación ya expiró — pide el cambio de clave de nuevo desde tu panel.");
  }

  delete tokens[huellaToken(token)];
  guardarTokensAccesoNegocio(tokens);

  // Pedidos viejos (antes de este cambio) guardaban la clave tal cual.
  const cambio = entrada.claveNuevaHash
    ? { hash: entrada.claveNuevaHash, salt: entrada.claveNuevaSalt }
    : hashClaveNegocio(entrada.claveNuevaPendiente || "");
  guardarCambiosNegocio(slug, negocio, { claveAccesoHash: cambio.hash, claveAccesoSalt: cambio.salt, claveAcceso: undefined });
  cerrarSesionesNegocio(slug);
  ponerCookieSesion(res, slug);
  registrarAuditoria(slug, negocio, "Confirmó el cambio de su clave de acceso por correo");

  res.send(`
    <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>${ESTILO_BASE}
        .ok-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;}
        .ok-card code{background:${MARCA.verdeClaro};padding:3px 8px;border-radius:6px;word-break:break-all;}
      </style></head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Listo</div>
          <h1 class="titulo-pagina">Clave actualizada</h1>
          <div class="ok-card">
            <p>Tu clave nueva ya funciona. La anterior dejó de servir.</p>
            <a href="/mi-panel/${slug}" style="display:inline-block;margin-top:16px;background:${MARCA.verdeOscuro};
               color:#fff;text-decoration:none;padding:12px 22px;border-radius:9px;font-weight:700;">Ir a mi panel →</a>
          </div>
        </div>
      </body>
    </html>
  `);
});

// ---------- Configuración (ideas 3, 5, 12->no, 13, 14, 20, 22) ----------
// Un solo lugar para todos los ajustes, para no llenar el panel principal
// de botones — mantiene lo del día a día simple, y lo de configurar aparte.
app.get("/mi-panel/:slug/configuracion", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  const claveUsada = claveEfectiva(req, slug);
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, claveUsada)) {
    return res.status(401).send("No autorizado. La configuración solo la puede tocar la clave completa, no la de solo lectura.");
  }
  req.query.key = claveUsada;

  const alertas = negocio.alertas || { quejas: true, reporteMensual: true };
  const datos = leerDatos();
  const auditoria = ((datos[slug] && datos[slug].auditoria) || []).slice().reverse().slice(0, 15);

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Configuración — ${escaparHtml(negocio.nombre)}</title>
        <style>
          ${ESTILO_BASE}
          .content{max-width:1120px;}
          .config-header{display:flex;flex-direction:column;gap:6px;margin-bottom:24px;}
          .config-header .titulo-pagina{margin-bottom:0;}
          .config-subtitulo{max-width:560px;color:${MARCA.textoSuave};font-size:.88rem;line-height:1.5;}
          .config-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:stretch;
                       grid-template-areas:"clave clave" "read alert" "meta pause" "audit audit";}
          .config-grid>.form-card:not(.config-auditoria){display:flex;flex-direction:column;height:100%;}
          .config-grid>.form-card:not(.config-auditoria)>form{margin-top:auto;}
          .config-suscripcion{grid-area:sus}.config-meta{grid-area:meta}.config-alertas{grid-area:alert}
          .config-pausar{grid-area:pause}.config-lectura{grid-area:read}.config-clave{grid-area:clave}.config-auditoria{grid-area:audit}
          .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:22px;max-width:none;margin:0;
                     box-shadow:0 1px 3px rgba(11,61,44,.05);box-sizing:border-box;min-width:0;}
          .form-card h3{margin:0 0 5px;font-size:0.98rem;color:${MARCA.texto};}
          .form-card p.nota{color:${MARCA.textoSuave};font-size:0.78rem;line-height:1.5;margin:0 0 16px;}
          .form-card form{margin:0;}
          input[type=number], input[type=text]{width:100%;padding:11px 13px;border:1px solid ${MARCA.borde};border-radius:9px;
                font-size:0.92rem;box-sizing:border-box;margin-bottom:12px;}
          label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin-bottom:6px;}
          .fila-check{display:flex;align-items:center;gap:10px;margin-bottom:12px;cursor:pointer;}
          .fila-check input{width:auto;margin:0;}
          button{background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;padding:11px 18px;font-weight:700;cursor:pointer;font-size:0.88rem;}
          button.secundario{background:#fff;color:${MARCA.texto};border:1px solid ${MARCA.borde};}
          button.peligro{background:#fff;color:${MARCA.rojo};border:1px solid #F0D0C8;}
          .codigo-caja{background:${MARCA.crema};border-radius:8px;padding:10px 12px;font-size:0.82rem;word-break:break-all;margin:10px 0;}
          .linea-audit{display:flex;justify-content:space-between;font-size:0.8rem;padding:8px 0;border-bottom:1px solid ${MARCA.borde};color:${MARCA.textoSuave};}
          .linea-audit b{color:${MARCA.texto};font-weight:600;}
          .config-auditoria .linea-audit:last-child{border-bottom:none;}
          @media(max-width:980px){
            .config-grid{grid-template-areas:"clave clave" "read alert" "meta pause" "audit audit";}
          }
          ${ESTILO_SIDEBAR_NEGOCIO}
          @media(max-width:760px){
            .config-header{align-items:flex-start;flex-direction:column;}
            .config-subtitulo{text-align:left;}
            .config-grid{grid-template-columns:1fr;grid-template-areas:none;}
            .config-grid>*{grid-area:auto!important;}
            .linea-audit{align-items:flex-start;flex-direction:column;gap:3px;}
          }
        </style>
      </head>
      <body>
        <div class="dashboard-layout">
        ${htmlSidebarNegocio({ slug, clave: claveUsada, nombre: negocio.nombre, activo: "configuracion", pedidos: adminSesionValida(req) || pedidosRestaurante.habilitado(slug), soloLectura: false })}
        <main class="dashboard-main">
        <div class="content">
          <div class="config-header">
            <div><div class="eyebrow">Ajustes · ${escaparHtml(negocio.nombre)}</div><h1 class="titulo-pagina">Cuenta y seguridad</h1></div>
            <div class="config-subtitulo">Tu clave, quién más puede ver el panel, tus reportes y la pausa del negocio.</div>
          </div>

          <div class="config-grid">

          <div class="form-card config-meta">
            <h3>Meta de toques en tu tarjeta de reseñas</h3>
            <p class="nota">Te ponemos una barra de progreso en el panel hacia esta meta.</p>
            <form method="POST" action="/mi-panel/${slug}/configuracion/meta?key=${claveUsada}">
              <label>¿Cuántos toques quieres este mes?</label>
              <input type="number" name="metaMensual" min="1" value="${escaparHtml(negocio.metaMensual || "")}" placeholder="Ej: 150">
              <button type="submit">Guardar meta</button>
            </form>
          </div>

          <div class="form-card config-alertas">
            <h3>Reporte mensual</h3>
            <p class="nota">Un PDF automático cada mes con el análisis completo de tu negocio.</p>
            <form method="POST" action="/mi-panel/${slug}/configuracion/alertas?key=${claveUsada}">
              <label class="fila-check"><input type="checkbox" name="reporteMensual" ${alertas.reporteMensual !== false ? "checked" : ""}> Reporte mensual automático</label>
              <label>WhatsApp para alertas (opcional)</label>
              <input type="text" name="whatsapp" value="${escaparHtml(negocio.whatsappAlertas || "")}" placeholder="Ej: 3001234567">
              <p class="nota" style="margin:-6px 0 12px;">Por ahora solo guardamos el número — el envío automático por WhatsApp llega en una próxima actualización.</p>
              <button type="submit">Guardar preferencias</button>
            </form>
          </div>

          <div class="form-card config-pausar">
            <h3>Pausar negocio</h3>
            <p class="nota">${negocio.pausado
              ? "Tu negocio está pausado — no vamos a marcar caídas raras en tus estadísticas mientras tanto."
              : "Útil para vacaciones o remodelación, sin desactivar la tarjeta ni perder tu historial."}</p>
            <form method="POST" action="/mi-panel/${slug}/configuracion/pausar?key=${claveUsada}">
              <input type="hidden" name="pausar" value="${negocio.pausado ? "no" : "si"}">
              <button type="submit" class="${negocio.pausado ? "secundario" : "peligro"}">${negocio.pausado ? "Reanudar negocio" : "Pausar negocio"}</button>
            </form>
          </div>

          <div class="form-card config-lectura">
            <h3>Acceso de solo lectura</h3>
            <p class="nota">Comparte este link con un encargado — puede ver el panel, pero no cambiar nada (ni clave, ni configuración, ni negocio).</p>
            ${negocio.claveSoloLectura
              ? `<div class="codigo-caja">${req.protocol}://${req.get("host")}/mi-panel/${slug}?key=${negocio.claveSoloLectura}</div>
                 <form method="POST" action="/mi-panel/${slug}/configuracion/solo-lectura?key=${claveUsada}">
                   <button type="submit" class="secundario">Generar uno nuevo (invalida el anterior)</button>
                 </form>`
              : `<form method="POST" action="/mi-panel/${slug}/configuracion/solo-lectura?key=${claveUsada}">
                   <button type="submit">Generar acceso de solo lectura</button>
                 </form>`}
          </div>

          <div class="form-card config-clave">
            <h3>Clave de acceso</h3>
            <p class="nota">Por seguridad, el cambio se confirma por correo antes de quedar activo — nunca se aplica al instante.</p>
            <a href="/mi-panel/${slug}/clave?key=${claveUsada}" style="display:inline-block;background:${MARCA.verdeOscuro};color:#fff;
               text-decoration:none;border-radius:9px;padding:11px 18px;font-weight:700;font-size:0.88rem;">
              Cambiar mi clave
            </a>
            <form method="POST" action="/mi-panel/${slug}/salir" style="margin-top:14px;"><button type="submit" class="secundario">Cerrar sesión en este equipo</button></form>
          </div>

          <div class="form-card config-auditoria">
            <h3>Historial de cambios de tu cuenta</h3>
            <p class="nota">Solo tuyo, para tener orden — no es visible para nadie más.</p>
            ${auditoria.length
              ? auditoria.map((a) => `<div class="linea-audit"><b>${escaparHtml(a.texto)}</b><span>${a.fechaLegible}</span></div>`).join("")
              : `<p class="nota" style="margin:0;">Todavía no hay cambios registrados.</p>`}
          </div>
          </div>
        </div>
      </body>
    </html>
  `);
});

app.post("/mi-panel/:slug/configuracion/meta", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) return res.status(401).send("No autorizado.");
  const metaMensual = parseInt(req.body.metaMensual, 10) || null;
  guardarCambiosNegocio(slug, negocio, { metaMensual });
  registrarAuditoria(slug, negocio, metaMensual ? `Configuraste una meta mensual de ${metaMensual} toques` : "Quitaste tu meta mensual");
  res.redirect(`/mi-panel/${slug}/configuracion?key=${req.query.key}`);
});

app.post("/mi-panel/:slug/configuracion/alertas", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) return res.status(401).send("No autorizado.");
  const alertas = { reporteMensual: req.body.reporteMensual === "on" };
  const whatsappAlertas = (req.body.whatsapp || "").trim();
  guardarCambiosNegocio(slug, negocio, { alertas, whatsappAlertas });
  res.redirect(`/mi-panel/${slug}/configuracion?key=${req.query.key}`);
});

app.post("/mi-panel/:slug/configuracion/pausar", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) return res.status(401).send("No autorizado.");
  const pausado = req.body.pausar === "si";
  guardarCambiosNegocio(slug, negocio, { pausado });
  registrarAuditoria(slug, negocio, pausado ? "Pausaste tu negocio" : "Reanudaste tu negocio");
  res.redirect(`/mi-panel/${slug}/configuracion?key=${req.query.key}`);
});

app.post("/mi-panel/:slug/configuracion/solo-lectura", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) return res.status(401).send("No autorizado.");
  const claveSoloLectura = generarToken();
  guardarCambiosNegocio(slug, negocio, { claveSoloLectura });
  registrarAuditoria(slug, negocio, "Generaste un nuevo acceso de solo lectura");
  res.redirect(`/mi-panel/${slug}/configuracion?key=${req.query.key}`);
});



function normalizarIdentificador(valor) {
  return (valor || "").trim().toLowerCase();
}


// Mismo reporte que el PDF, pero para ver directo en el navegador sin descargar nada.
// Visítalo así: https://tu-dominio.com/reporte/mi-negocio?key=TU_CLAVE
app.get("/reporte/:slug", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];
  const r = calcularResumen(eventos);
  const ultimoTexto = r.ultimo ? r.ultimo.fechaLegible : "Sin toques todavía";
  const recomendaciones = generarRecomendaciones(eventos, r, negocio);
  const recomendacionesHtml = recomendaciones.map((texto) => `<div class="reco">${texto}</div>`).join("");

  const recientes = eventos
    .slice(-20)
    .reverse()
    .map((e) => `<tr><td>${e.fechaLegible}</td><td>${e.dispositivo}</td></tr>`)
    .join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Reporte — ${escaparHtml(negocio.nombre)}</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:-apple-system,Segoe UI,Arial,sans-serif;background:#F8F4EC;padding:28px 20px;color:#16201C;margin:0;}
          .back{color:#1F6E4E;font-weight:600;text-decoration:none;font-size:0.88rem;}
          .card{background:#fff;border-radius:14px;padding:24px;box-shadow:0 2px 10px rgba(0,0,0,0.05);
                border:1px solid #eee;max-width:520px;margin-top:16px;}
          h1{font-size:1.3rem;margin:0 0 2px;}
          .fecha{color:#999;font-size:0.8rem;margin-bottom:20px;}
          .metrics{display:flex;gap:14px;margin-bottom:18px;}
          .metric{background:#F8F4EC;border-radius:10px;padding:14px;flex:1;text-align:center;}
          .metric-num{font-size:1.5rem;font-weight:700;color:#1F6E4E;}
          .metric-lbl{font-size:0.72rem;color:#888;margin-top:4px;}
          .sparkline{display:flex;align-items:flex-end;gap:6px;height:90px;margin-bottom:20px;
                     border-top:1px solid #f0f0f0;padding-top:10px;}
          .reco{background:#F1F7F4;border-left:3px solid #1F6E4E;border-radius:8px;padding:12px 14px;
                font-size:0.85rem;margin-bottom:10px;color:#1F3D2E;}
          table{border-collapse:collapse;width:100%;margin-top:10px;}
          th,td{padding:8px 10px;text-align:left;border-bottom:1px solid #eee;font-size:0.85rem;}
          th{background:#16201C;color:#F8F4EC;}
        </style>
      </head>
      <body>
        <a class="back" href="/stats?key=${req.query.key}">&larr; Volver al panel</a>
        <div class="card">
          <h1>${escaparHtml(negocio.nombre)}</h1>
          <div class="fecha">Reporte generado el ${new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio) })}</div>
          <div class="metrics">
            <div class="metric"><div class="metric-num">${r.total}</div><div class="metric-lbl">Total</div></div>
            <div class="metric"><div class="metric-num">${r.hoy}</div><div class="metric-lbl">Hoy</div></div>
            <div class="metric"><div class="metric-num">${r.semana}</div><div class="metric-lbl">Últimos 7 días</div></div>
          </div>
          <div class="sparkline">${barraSemana(r.dias7)}</div>
          <div style="font-size:0.85rem;color:#666;margin-bottom:10px;">Último toque: <b>${ultimoTexto}</b></div>
          <h3 style="font-size:0.95rem;margin-bottom:10px;">Recomendaciones</h3>
          ${recomendacionesHtml}
          <h3 style="font-size:0.95rem;margin:18px 0 6px;">Últimas interacciones</h3>
          <table>
            <tr><th>Fecha y hora</th><th>Dispositivo</th></tr>
            ${recientes || "<tr><td colspan='2'>Sin toques todavía</td></tr>"}
          </table>
        </div>
      </body>
    </html>
  `);
});

// Reporte mensual en PDF, con diseño profesional de 3 páginas (portada, resumen
// ejecutivo con gráfica y recomendaciones, y detalle de interacciones) — pensado
// para entregar formalmente al cliente, no un volante de una sola hoja.
// Visítalo así: https://tu-dominio.com/export/mi-negocio.pdf?key=TU_CLAVE
app.get("/export/:slug.pdf", async (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!autorizadoProNegocio(req, negocio)) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  // La exportación de reportes (CSV/PDF/Word) es exclusiva de Plan Pro.
  if (!esPro(negocio)) {
    return res.status(402).send(
      `La exportación de reportes es exclusiva del Plan Pro. ` +
      `Súbele el plan a "${escaparHtml(negocio.nombre)}" desde /editar/${slug}?key=${req.query.key} para activarla.`
    );
  }

  const pdfBytes = await generarInformePDF(negocio, slug);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="informe-tapin-${slug}.pdf"`);
  res.send(Buffer.from(pdfBytes));
});

// Genera el informe completo en PDF (4 páginas: portada, resumen ejecutivo,
// análisis por horas con picos/caídas, y detalle de interacciones). Reutilizado
// tanto por la descarga manual (/export/:slug.pdf) como por el correo mensual
// automático, para que el adjunto del correo sea el mismo informe completo.
async function generarInformePDF(negocio, slug) {
  const { PDFDocument, rgb, StandardFonts } = require("pdf-lib");

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];
  const r = calcularResumen(eventos);
  const recomendaciones = generarRecomendaciones(eventos, r, negocio);
  const promSector = promedioSector(negocio.categoria, slug, datos);
  const horas = analizarHoras(eventos, negocio);
  const fechaGenerado = new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio), day: "numeric", month: "long", year: "numeric" });

  const pdfDoc = await PDFDocument.create();
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const verdeOscuro = rgb(0.043, 0.239, 0.173); // #0B3D2C
  const verde = rgb(0.059, 0.318, 0.196);       // #0F5132
  const verdeClaro = rgb(0.906, 0.941, 0.918);  // #E7F0EA
  const oro = rgb(0.788, 0.635, 0.294);         // #C9A24B
  const rojo = rgb(0.753, 0.224, 0.169);        // similar a MARCA.rojo
  const crema = rgb(0.980, 0.980, 0.973);       // #FAFAF8
  const oscuro = rgb(0.086, 0.125, 0.109);      // #16201C
  const gris = rgb(0.42, 0.46, 0.44);
  const blanco = rgb(1, 1, 1);

  const ANCHO = 595, ALTO = 842; // A4
  let numeroPagina = 0;

  function piePagina(page) {
    numeroPagina++;
    page.drawLine({ start: { x: 50, y: 56 }, end: { x: ANCHO - 50, y: 56 }, thickness: 0.5, color: verdeClaro });
    page.drawText("Tapin", { x: 50, y: 38, size: 9, font: fontBold, color: verde });
    page.drawText(`Informe de desempeño · ${negocio.nombre}`, { x: 90, y: 38, size: 8, font, color: gris });
    page.drawText(`${numeroPagina}`, { x: ANCHO - 60, y: 38, size: 8, font, color: gris });
  }

  function encabezadoSeccion(page, titulo) {
    page.drawRectangle({ x: 0, y: ALTO - 70, width: ANCHO, height: 70, color: verdeOscuro });
    page.drawText(titulo, { x: 50, y: ALTO - 44, size: 16, font: fontBold, color: blanco });
    page.drawText(negocio.nombre, { x: 50, y: ALTO - 60, size: 9, font, color: rgb(0.81, 0.89, 0.85) });
  }

  // ---------- Página 1: Portada ----------
  const portada = pdfDoc.addPage([ANCHO, ALTO]);
  portada.drawRectangle({ x: 0, y: 0, width: ANCHO, height: ALTO, color: verdeOscuro });
  portada.drawRectangle({ x: 0, y: ALTO - 8, width: ANCHO, height: 8, color: oro });
  portada.drawText("TAPIN", { x: 50, y: ALTO - 120, size: 34, font: fontBold, color: blanco });
  portada.drawText("Informe de desempeño", { x: 50, y: ALTO - 150, size: 14, font, color: rgb(0.81, 0.89, 0.85) });

  portada.drawLine({ start: { x: 50, y: ALTO - 200 }, end: { x: 250, y: ALTO - 200 }, thickness: 1.5, color: oro });
  portada.drawText(negocio.nombre, { x: 50, y: ALTO - 240, size: 26, font: fontBold, color: blanco });
  portada.drawText(`Categoría: ${negocio.categoria || "—"}`, { x: 50, y: ALTO - 264, size: 11, font, color: rgb(0.81, 0.89, 0.85) });
  portada.drawText(`Generado el ${fechaGenerado}`, { x: 50, y: ALTO - 282, size: 11, font, color: rgb(0.81, 0.89, 0.85) });

  portada.drawRectangle({ x: 50, y: 120, width: ANCHO - 100, height: 1, color: rgb(0.3, 0.45, 0.38) });
  portada.drawText("Preparado automáticamente a partir de la actividad real registrada en la tarjeta Tapin de este negocio.", {
    x: 50, y: 95, size: 9, font, color: rgb(0.7, 0.8, 0.75), maxWidth: ANCHO - 100, lineHeight: 13,
  });
  portada.drawText("Tapin", { x: 50, y: 50, size: 9, font: fontBold, color: oro });

  // ---------- Página 2: Resumen ejecutivo ----------
  const resumen = pdfDoc.addPage([ANCHO, ALTO]);
  encabezadoSeccion(resumen, "Resumen ejecutivo");

  let y = ALTO - 110;
  resumen.drawText("Métricas clave", { x: 50, y, size: 11, font: fontBold, color: oscuro });
  y -= 16;

  const metrics = [
    ["Toques totales", r.total],
    ["Toques hoy", r.hoy],
    ["Últimos 7 días", r.semana],
  ];
  let x = 50;
  metrics.forEach(([label, val]) => {
    resumen.drawRectangle({ x, y: y - 58, width: 158, height: 58, color: crema });
    resumen.drawRectangle({ x, y: y - 58, width: 4, height: 58, color: verde });
    resumen.drawText(String(val), { x: x + 16, y: y - 24, size: 22, font: fontBold, color: verde });
    resumen.drawText(label, { x: x + 16, y: y - 42, size: 8.5, font, color: gris });
    x += 168;
  });
  y -= 90;

  if (esPro(negocio) && promSector !== null) {
    const diferencia = r.semana - promSector;
    const texto = diferencia >= 0
      ? `Por encima del promedio de tu categoría (+${diferencia} toques/semana vs. ${promSector})`
      : `Por debajo del promedio de tu categoría (${diferencia} toques/semana vs. ${promSector})`;
    resumen.drawRectangle({ x: 50, y: y - 26, width: ANCHO - 100, height: 26, color: verdeClaro });
    resumen.drawText(texto, { x: 60, y: y - 17, size: 9, font: fontBold, color: verdeOscuro });
    y -= 46;
  }

  resumen.drawText("Toques por día (últimos 7 días)", { x: 50, y, size: 11, font: fontBold, color: oscuro });
  y -= 16;

  const max = Math.max(1, ...r.dias7);
  const nombresDias = [];
  const ahoraD = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(ahoraD);
    d.setDate(d.getDate() - i);
    nombresDias.push(d.toLocaleDateString("es-CO", { weekday: "short" }));
  }
  const barAreaTop = y;
  const barAreaHeight = 90;
  r.dias7.forEach((v, i) => {
    const barHeight = (v / max) * barAreaHeight;
    const bx = 50 + i * 70;
    resumen.drawRectangle({ x: bx, y: barAreaTop - barAreaHeight, width: 36, height: barHeight || 1, color: verde });
    resumen.drawText(String(v), { x: bx + 12, y: barAreaTop - barAreaHeight - 14, size: 9, font, color: gris });
    resumen.drawText(nombresDias[i], { x: bx, y: barAreaTop - barAreaHeight - 28, size: 9, font, color: oscuro });
  });

  y = barAreaTop - barAreaHeight - 60;
  resumen.drawText("Recomendaciones", { x: 50, y, size: 11, font: fontBold, color: oscuro });
  y -= 18;
  recomendaciones.forEach((texto) => {
    if (y < 90) return;
    resumen.drawRectangle({ x: 50, y: y - 28, width: ANCHO - 100, height: 28, color: crema });
    resumen.drawRectangle({ x: 50, y: y - 28, width: 3, height: 28, color: oro });
    resumen.drawText(texto, { x: 62, y: y - 18, size: 8.5, font, color: oscuro, maxWidth: ANCHO - 130, lineHeight: 11 });
    y -= 36;
  });
  piePagina(resumen);

  // ---------- Página 3: Análisis por horas — picos y caídas ----------
  const paginaHoras = pdfDoc.addPage([ANCHO, ALTO]);
  encabezadoSeccion(paginaHoras, "Picos y caídas por hora");

  y = ALTO - 108;
  paginaHoras.drawText("Basado en los últimos 30 días de actividad", { x: 50, y, size: 9, font, color: gris });
  y -= 24;

  // Tarjetas de pico y caída
  const horaTexto = (h) => `${h}:00 - ${(h + 1) % 24}:00`;
  const tarjetasHora = [
    ["Hora pico", horaTexto(horas.picoHora), `${horas.maxToques} toques`, verde],
    ["Hora más floja", horas.horaCaida != null ? horaTexto(horas.horaCaida) : "—", `${horas.minToques} toques`, rojo],
  ];
  x = 50;
  tarjetasHora.forEach(([label, hora, sub, color]) => {
    paginaHoras.drawRectangle({ x, y: y - 66, width: 246, height: 66, color: crema });
    paginaHoras.drawRectangle({ x, y: y - 66, width: 4, height: 66, color });
    paginaHoras.drawText(label, { x: x + 16, y: y - 20, size: 8.5, font, color: gris });
    paginaHoras.drawText(hora, { x: x + 16, y: y - 42, size: 18, font: fontBold, color: oscuro });
    paginaHoras.drawText(sub, { x: x + 16, y: y - 56, size: 8.5, font, color: gris });
    x += 256;
  });
  y -= 90;

  if (horas.totalMes > 0) {
    let textoTendencia;
    if (horas.tendenciaPico > 0) {
      textoTendencia = `La hora pico (${horaTexto(horas.picoHora)}) tuvo ${horas.tendenciaPico} toques más esta semana que la anterior — la actividad está subiendo.`;
    } else if (horas.tendenciaPico < 0) {
      textoTendencia = `La hora pico (${horaTexto(horas.picoHora)}) tuvo ${Math.abs(horas.tendenciaPico)} toques menos esta semana que la anterior — vale la pena revisar qué cambió.`;
    } else {
      textoTendencia = `La hora pico (${horaTexto(horas.picoHora)}) se mantuvo estable esta semana comparada con la anterior.`;
    }
    paginaHoras.drawRectangle({ x: 50, y: y - 30, width: ANCHO - 100, height: 30, color: verdeClaro });
    paginaHoras.drawText(textoTendencia, { x: 60, y: y - 20, size: 8.5, font: fontBold, color: verdeOscuro, maxWidth: ANCHO - 120, lineHeight: 11 });
    y -= 50;
  }

  paginaHoras.drawText("Distribución de toques por hora del día", { x: 50, y, size: 11, font: fontBold, color: oscuro });
  y -= 14;

  if (horas.totalMes === 0) {
    paginaHoras.drawText("Todavía no hay suficientes datos este mes para este análisis.", { x: 50, y: y - 20, size: 9, font, color: gris });
  } else {
    const graficoTop = y - 10;
    const graficoAltura = 180;
    const maxHora = Math.max(1, horas.maxToques);
    const anchoBarra = (ANCHO - 100) / 24;
    horas.porHora.forEach((v, h) => {
      const alturaBarra = (v / maxHora) * graficoAltura;
      const bx = 50 + h * anchoBarra;
      const esPico = h === horas.picoHora && v > 0;
      paginaHoras.drawRectangle({
        x: bx + 1, y: graficoTop - graficoAltura, width: anchoBarra - 2, height: alturaBarra || 0.5,
        color: esPico ? oro : verde,
      });
      // Etiqueta de hora cada 3 horas para no saturar
      if (h % 3 === 0) {
        paginaHoras.drawText(String(h), { x: bx + 1, y: graficoTop - graficoAltura - 12, size: 6.5, font, color: gris });
      }
    });
    paginaHoras.drawLine({
      start: { x: 50, y: graficoTop - graficoAltura }, end: { x: ANCHO - 50, y: graficoTop - graficoAltura },
      thickness: 0.5, color: gris,
    });
  }
  piePagina(paginaHoras);

  // ---------- Página 4: Detalle de interacciones ----------
  const detalle = pdfDoc.addPage([ANCHO, ALTO]);
  encabezadoSeccion(detalle, "Detalle de interacciones");

  y = ALTO - 110;
  detalle.drawText("Últimas interacciones registradas", { x: 50, y, size: 11, font: fontBold, color: oscuro });
  y -= 22;

  detalle.drawRectangle({ x: 50, y: y - 18, width: ANCHO - 100, height: 18, color: verdeOscuro });
  detalle.drawText("Fecha y hora", { x: 58, y: y - 13, size: 8.5, font: fontBold, color: blanco });
  detalle.drawText("Dispositivo", { x: 320, y: y - 13, size: 8.5, font: fontBold, color: blanco });
  y -= 18;

  const recientes = eventos.slice(-30).reverse();
  recientes.forEach((e, i) => {
    if (y < 90) return;
    if (i % 2 === 0) detalle.drawRectangle({ x: 50, y: y - 16, width: ANCHO - 100, height: 16, color: crema });
    detalle.drawText(e.fechaLegible, { x: 58, y: y - 12, size: 8.5, font, color: oscuro });
    detalle.drawText(e.dispositivo, { x: 320, y: y - 12, size: 8.5, font, color: oscuro });
    y -= 16;
  });
  if (recientes.length === 0) {
    detalle.drawText("Sin interacciones registradas todavía.", { x: 58, y: y - 12, size: 9, font, color: gris });
  }
  piePagina(detalle);

  return pdfDoc.save();
}

// Informe de entrega en Word (.docx) — editable, para que tú o el cliente lo
// personalicen, lo peguen en una propuesta, o lo usen como acta formal.
// Visítalo así: https://tu-dominio.com/export/mi-negocio.docx?key=TU_CLAVE
app.get("/export/:slug.docx", async (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!autorizadoProNegocio(req, negocio)) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  if (!esPro(negocio)) {
    return res.status(402).send(
      `La exportación de reportes es exclusiva del Plan Pro. ` +
      `Súbele el plan a "${escaparHtml(negocio.nombre)}" desde /editar/${slug}?key=${req.query.key} para activarla.`
    );
  }

  const {
    Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType,
    Table, TableRow, TableCell, WidthType, BorderStyle, ShadingType,
  } = require("docx");

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];
  const r = calcularResumen(eventos);
  const recomendaciones = generarRecomendaciones(eventos, r, negocio);
  const promSector = promedioSector(negocio.categoria, slug, datos);
  const fechaGenerado = new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio), day: "numeric", month: "long", year: "numeric" });

  const VERDE = "0F5132";
  const ORO = "C9A24B";
  const GRIS = "6B726F";

  function celda(texto, opciones = {}) {
    return new TableCell({
      width: { size: opciones.width || 50, type: WidthType.PERCENTAGE },
      shading: opciones.fondo ? { type: ShadingType.CLEAR, fill: opciones.fondo } : undefined,
      children: [new Paragraph({
        children: [new TextRun({ text: texto, bold: !!opciones.bold, color: opciones.color || "16201C", size: opciones.size || 20 })],
      })],
    });
  }

  const tablaMetricas = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ children: [
        celda("Métrica", { bold: true, fondo: VERDE, color: "FFFFFF" }),
        celda("Valor", { bold: true, fondo: VERDE, color: "FFFFFF" }),
      ]}),
      new TableRow({ children: [celda("Toques totales"), celda(String(r.total))] }),
      new TableRow({ children: [celda("Toques hoy"), celda(String(r.hoy))] }),
      new TableRow({ children: [celda("Últimos 7 días"), celda(String(r.semana))] }),
    ],
  });

  const filasInteracciones = eventos.slice(-20).reverse().map((e) =>
    new TableRow({ children: [celda(e.fechaLegible, { size: 18 }), celda(e.dispositivo, { size: 18 })] })
  );

  const tablaInteracciones = new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [
      new TableRow({ children: [
        celda("Fecha y hora", { bold: true, fondo: "E7F0EA" }),
        celda("Dispositivo", { bold: true, fondo: "E7F0EA" }),
      ]}),
      ...filasInteracciones,
    ],
  });

  const doc = new Document({
    sections: [{
      properties: {},
      children: [
        new Paragraph({
          children: [new TextRun({ text: "TAPIN", bold: true, size: 48, color: VERDE })],
        }),
        new Paragraph({
          children: [new TextRun({ text: "Informe de desempeño", size: 26, color: GRIS })],
          spacing: { after: 200 },
        }),
        new Paragraph({
          children: [new TextRun({ text: negocio.nombre, bold: true, size: 32 })],
        }),
        new Paragraph({
          children: [new TextRun({ text: `Categoría: ${negocio.categoria || "—"}  ·  Generado el ${fechaGenerado}`, size: 20, color: GRIS })],
          spacing: { after: 400 },
        }),

        new Paragraph({ text: "Resumen ejecutivo", heading: HeadingLevel.HEADING_1, spacing: { after: 200 } }),
        tablaMetricas,

        new Paragraph({ text: "", spacing: { after: 200 } }),
        ...(promSector !== null ? [
          new Paragraph({
            children: [new TextRun({
              text: r.semana >= promSector
                ? `Este negocio está por encima del promedio de su categoría (${r.semana} vs. ${promSector} toques/semana).`
                : `Este negocio está por debajo del promedio de su categoría (${r.semana} vs. ${promSector} toques/semana).`,
              italics: true, color: VERDE, size: 20,
            })],
            spacing: { after: 300 },
          }),
        ] : []),

        new Paragraph({ text: "Recomendaciones", heading: HeadingLevel.HEADING_1, spacing: { before: 200, after: 200 } }),
        ...recomendaciones.map((texto) => new Paragraph({
          bullet: { level: 0 },
          children: [new TextRun({ text: texto, size: 20 })],
          spacing: { after: 100 },
        })),

        new Paragraph({ text: "Detalle de interacciones recientes", heading: HeadingLevel.HEADING_1, spacing: { before: 300, after: 200 } }),
        tablaInteracciones,

        new Paragraph({
          children: [new TextRun({ text: "Preparado automáticamente por Tapin a partir de la actividad real registrada en la tarjeta de este negocio.", italics: true, size: 16, color: GRIS })],
          spacing: { before: 400 },
        }),
      ],
    }],
  });

  const buffer = await Packer.toBuffer(doc);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  res.setHeader("Content-Disposition", `attachment; filename="informe-tapin-${slug}.docx"`);
  res.send(buffer);
});

// Acta de entrega / certificado de instalación — documento formal de una página
// que respalda el cobro inicial y deja constancia de la fecha de activación
// y las condiciones del servicio. Útil como soporte comercial con el cliente.
// Visítalo así: https://tu-dominio.com/entrega/mi-negocio.pdf?key=TU_CLAVE
// Genera el PDF del acta de entrega — reutilizable con o sin firmas. Si se
// pasan firmaTapinPng/firmaClientePng (bytes de una imagen PNG), se dibujan
// sobre las líneas de firma correspondientes.
async function generarActaPdfBuffer(negocio, slug, { firmaTapinPng = null, firmaClientePng = null } = {}) {
  const { PDFDocument, rgb, StandardFonts } = require("pdf-lib");

  const codigos = leerCodigos();
  const entrada = codigos[slug];
  const fechaActivacion = (entrada && entrada.activadoEl)
    ? new Date(entrada.activadoEl).toLocaleDateString("es-CO", { timeZone: zonaDe(negocio), day: "numeric", month: "long", year: "numeric" })
    : new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio), day: "numeric", month: "long", year: "numeric" });

  // Todas las tarjetas físicas de este negocio: la principal + las que se
  // hayan vinculado después (mesas, sillas, repuestos, etc.) — el acta debe
  // reflejar TODO lo entregado, no solo la primera tarjeta.
  const sugerenciaTarjeta = sugerenciaEtiquetaTarjeta(negocio.categoria);
  const tarjetasVinculadas = Object.keys(codigos).filter((c) => codigos[c].alias === slug);
  const tarjetasEntregadas = [
    { codigo: slug, etiqueta: `Tarjeta principal` },
    ...tarjetasVinculadas.map((c) => ({ codigo: c, etiqueta: codigos[c].etiqueta || `${sugerenciaTarjeta} adicional` })),
  ];
  const totalTarjetas = tarjetasEntregadas.length;

  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const verdeOscuro = rgb(0.043, 0.239, 0.173);
  const verde = rgb(0.059, 0.318, 0.196);
  const oro = rgb(0.788, 0.635, 0.294);
  const oscuro = rgb(0.086, 0.125, 0.109);
  const gris = rgb(0.42, 0.46, 0.44);
  const blanco = rgb(1, 1, 1);
  const crema = rgb(0.980, 0.980, 0.973);
  const ANCHO = 595, ALTO = 842;

  page.drawRectangle({ x: 0, y: ALTO - 90, width: ANCHO, height: 90, color: verdeOscuro });
  page.drawRectangle({ x: 0, y: ALTO - 90, width: ANCHO, height: 4, color: oro });
  page.drawText("TAPIN", { x: 50, y: ALTO - 45, size: 22, font: fontBold, color: blanco });
  page.drawText("Acta de entrega e instalación", { x: 50, y: ALTO - 68, size: 12, font, color: rgb(0.81, 0.89, 0.85) });

  let y = ALTO - 140;
  page.drawText("Datos del servicio", { x: 50, y, size: 12, font: fontBold, color: oscuro });
  y -= 24;

  const filas = [
    ["Negocio", negocio.nombre],
    ["Categoría", negocio.categoria || "—"],
    ["Fecha de activación", fechaActivacion],
    ["Enlace de reseñas configurado", "Sí"],
    ["Plan contratado", "Tarjeta Tapin (pago único, todo incluido)"],
    ["Tarjetas entregadas", `${totalTarjetas} (ver detalle abajo)`],
  ];
  filas.forEach(([label, val], i) => {
    if (i % 2 === 0) page.drawRectangle({ x: 50, y: y - 20, width: ANCHO - 100, height: 20, color: crema });
    page.drawText(label, { x: 58, y: y - 15, size: 10, font: fontBold, color: oscuro });
    page.drawText(String(val), { x: 280, y: y - 15, size: 10, font, color: oscuro });
    y -= 20;
  });

  y -= 30;
  page.drawText(`Tarjetas físicas entregadas e instaladas (${totalTarjetas})`, { x: 50, y, size: 12, font: fontBold, color: oscuro });
  y -= 20;
  tarjetasEntregadas.forEach(({ codigo, etiqueta }, i) => {
    if (i % 2 === 0) page.drawRectangle({ x: 50, y: y - 16, width: ANCHO - 100, height: 16, color: crema });
    page.drawText(etiqueta, { x: 58, y: y - 12, size: 9.5, font: fontBold, color: oscuro });
    page.drawText(codigo, { x: 280, y: y - 12, size: 9, font, color: gris });
    y -= 16;
  });

  y -= 30;
  page.drawText("Alcance del servicio entregado", { x: 50, y, size: 12, font: fontBold, color: oscuro });
  y -= 20;
  const alcance = [
    totalTarjetas > 1
      ? `${totalTarjetas} tarjetas físicas con tecnología NFC, configuradas y activadas (ver detalle arriba).`
      : "Tarjeta física con tecnología NFC, configurada y activada.",
    "Redirección automática a la página de reseñas de Google del negocio.",
    "Panel con todas las estadísticas incluidas: historial de toques, horas pico, calendario de actividad.",
    "Reporte mensual automático y exportación de reportes en CSV, PDF y Word.",
  ];
  alcance.forEach((linea) => {
    page.drawText(`•  ${linea}`, { x: 58, y, size: 9.5, font, color: oscuro, maxWidth: ANCHO - 116, lineHeight: 13 });
    y -= 18;
  });

  y -= 20;
  page.drawRectangle({ x: 50, y: y - 60, width: ANCHO - 100, height: 60, color: rgb(0.906, 0.941, 0.918) });
  page.drawText("Este documento certifica que el servicio Tapin fue entregado, instalado y", {
    x: 62, y: y - 22, size: 9.5, font, color: verdeOscuro,
  });
  page.drawText("puesto en funcionamiento en la fecha indicada, quedando activo y operativo.", {
    x: 62, y: y - 36, size: 9.5, font, color: verdeOscuro,
  });

  y -= 110;

  // Firma de Tapin — si hay una imagen dibujada/subida, se pega encima de la
  // línea; si no, queda la línea en blanco para firmar a mano en papel.
  if (firmaTapinPng) {
    const img = await pdfDoc.embedPng(firmaTapinPng);
    const escala = Math.min(190 / img.width, 55 / img.height);
    page.drawImage(img, { x: 60, y: y + 4, width: img.width * escala, height: img.height * escala });
  }
  page.drawLine({ start: { x: 60, y }, end: { x: 260, y }, thickness: 1, color: gris });
  page.drawText("Firma - Tapin", { x: 60, y: y - 14, size: 9, font, color: gris });

  if (firmaClientePng) {
    const img = await pdfDoc.embedPng(firmaClientePng);
    const escala = Math.min(190 / img.width, 55 / img.height);
    page.drawImage(img, { x: 340, y: y + 4, width: img.width * escala, height: img.height * escala });
  }
  page.drawLine({ start: { x: 340, y }, end: { x: 540, y }, thickness: 1, color: gris });
  page.drawText("Firma - Cliente", { x: 340, y: y - 14, size: 9, font, color: gris });

  page.drawText(`Generado el ${new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio) })}`, {
    x: 50, y: 40, size: 8, font, color: gris,
  });

  return Buffer.from(await pdfDoc.save());
}

// Carpeta donde se guardan las actas ya firmadas (una por negocio, se
// sobreescribe si se vuelve a firmar).
const ACTAS_FIRMADAS_DIR = path.join(DATA_DIR, "actas-firmadas");
if (!fs.existsSync(ACTAS_FIRMADAS_DIR)) fs.mkdirSync(ACTAS_FIRMADAS_DIR, { recursive: true });

app.get("/entrega/:slug.pdf", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const pdfBytes = await generarActaPdfBuffer(negocio, slug);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="acta-entrega-tapin-${slug}.pdf"`);
  res.send(pdfBytes);
});

// Página para firmar el acta en el momento de la entrega — pensada para
// abrirla en el iPad y que el dueño firme con el dedo directo en la
// pantalla. Al generar, el PDF queda con las firmas incrustadas y se
// descarga solo; además se guarda una copia para poder verla después.
app.get("/entrega/:slug/firmar", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Firmar acta — ${escaparHtml(negocio.nombre)}</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:-apple-system,Arial,sans-serif;background:${MARCA.crema};margin:0;padding:20px;color:${MARCA.texto};}
          h1{font-size:1.2rem;color:${MARCA.verdeOscuro};margin:0 0 4px;}
          .sub{color:${MARCA.textoSuave};font-size:0.85rem;margin:0 0 20px;}
          .bloque-firma{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:16px;margin-bottom:16px;}
          .bloque-firma h3{margin:0 0 10px;font-size:0.9rem;color:${MARCA.verdeOscuro};}
          canvas{width:100%;height:160px;border:2px dashed ${MARCA.borde};border-radius:10px;background:#fafafa;touch-action:none;display:block;}
          .fila-botones{display:flex;gap:8px;margin-top:8px;}
          .fila-botones button{flex:1;padding:9px;border-radius:8px;border:1px solid ${MARCA.borde};background:#fff;
                                font-size:0.82rem;font-weight:600;cursor:pointer;color:${MARCA.textoSuave};}
          .btn-generar{width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:12px;
                       padding:16px;font-size:1rem;font-weight:700;cursor:pointer;margin-top:10px;}
          .btn-generar:disabled{opacity:0.5;}
          .o-subir{margin-top:10px;font-size:0.8rem;color:${MARCA.textoSuave};}
          .o-subir input{margin-top:6px;}
          .aviso{font-size:0.78rem;color:${MARCA.textoSuave};text-align:center;margin-top:12px;}
        </style>
      </head>
      <body>
        <h1>Firmar acta — ${escaparHtml(negocio.nombre)}</h1>
        <div class="sub">Firmen directo en la pantalla con el dedo o el Apple Pencil. Al generar, el PDF queda con las dos firmas y se descarga automáticamente.</div>

        <div class="bloque-firma">
          <h3>Firma — Tapin</h3>
          <canvas id="firmaTapin"></canvas>
          <div class="fila-botones">
            <button type="button" onclick="limpiar('firmaTapin')">Borrar y firmar de nuevo</button>
          </div>
          <div class="o-subir">
            ¿Prefieres subir una foto de la firma en papel en vez de dibujarla?
            <input type="file" accept="image/*" id="archivoTapin" onchange="cargarFoto('firmaTapin', this)">
          </div>
        </div>

        <div class="bloque-firma">
          <h3>Firma — Cliente</h3>
          <canvas id="firmaCliente"></canvas>
          <div class="fila-botones">
            <button type="button" onclick="limpiar('firmaCliente')">Borrar y firmar de nuevo</button>
          </div>
          <div class="o-subir">
            ¿Prefieres subir una foto de la firma en papel en vez de dibujarla?
            <input type="file" accept="image/*" id="archivoCliente" onchange="cargarFoto('firmaCliente', this)">
          </div>
        </div>

        <form id="formFirma" method="POST" action="/entrega/${slug}/firmar?key=${req.query.key}">
          <input type="hidden" name="firmaTapin" id="inputFirmaTapin">
          <input type="hidden" name="firmaCliente" id="inputFirmaCliente">
          <button type="submit" class="btn-generar" id="btnGenerar">Generar y descargar acta firmada</button>
        </form>
        <div class="aviso">Se guarda una copia — el negocio podrá verla después desde su panel.</div>

        <script>
          const lienzos = {};
          function prepararLienzo(id) {
            const canvas = document.getElementById(id);
            const ctx = canvas.getContext("2d");
            const dpr = window.devicePixelRatio || 1;
            const rect = canvas.getBoundingClientRect();
            canvas.width = rect.width * dpr;
            canvas.height = rect.height * dpr;
            ctx.scale(dpr, dpr);
            ctx.strokeStyle = "#0d2318";
            ctx.lineWidth = 2.2;
            ctx.lineCap = "round";
            ctx.lineJoin = "round";
            let dibujando = false;
            let x0 = 0, y0 = 0;

            function pos(e) {
              const r = canvas.getBoundingClientRect();
              const punto = e.touches ? e.touches[0] : e;
              return { x: punto.clientX - r.left, y: punto.clientY - r.top };
            }
            function empezar(e) {
              e.preventDefault();
              dibujando = true;
              const p = pos(e);
              x0 = p.x; y0 = p.y;
            }
            function mover(e) {
              if (!dibujando) return;
              e.preventDefault();
              const p = pos(e);
              ctx.beginPath();
              ctx.moveTo(x0, y0);
              ctx.lineTo(p.x, p.y);
              ctx.stroke();
              x0 = p.x; y0 = p.y;
              lienzos[id].tieneTrazo = true;
            }
            function terminar() { dibujando = false; }

            canvas.addEventListener("mousedown", empezar);
            canvas.addEventListener("mousemove", mover);
            window.addEventListener("mouseup", terminar);
            canvas.addEventListener("touchstart", empezar, { passive: false });
            canvas.addEventListener("touchmove", mover, { passive: false });
            canvas.addEventListener("touchend", terminar);

            lienzos[id] = { canvas, ctx, tieneTrazo: false };
          }
          function limpiar(id) {
            const l = lienzos[id];
            l.ctx.clearRect(0, 0, l.canvas.width, l.canvas.height);
            l.tieneTrazo = false;
            document.getElementById("archivo" + id.replace("firma", "")).value = "";
          }
          function cargarFoto(id, input) {
            const archivo = input.files[0];
            if (!archivo) return;
            const lector = new FileReader();
            lector.onload = (e) => {
              lienzos[id].fotoBase64 = e.target.result;
            };
            lector.readAsDataURL(archivo);
          }
          prepararLienzo("firmaTapin");
          prepararLienzo("firmaCliente");

          document.getElementById("formFirma").addEventListener("submit", (e) => {
            e.preventDefault();
            document.getElementById("btnGenerar").disabled = true;
            document.getElementById("btnGenerar").textContent = "Generando...";

            ["firmaTapin", "firmaCliente"].forEach((id) => {
              const l = lienzos[id];
              let dataUrl = "";
              if (l.fotoBase64) {
                dataUrl = l.fotoBase64;
              } else if (l.tieneTrazo) {
                dataUrl = l.canvas.toDataURL("image/png");
              }
              document.getElementById("input" + id.charAt(0).toUpperCase() + id.slice(1)).value = dataUrl;
            });

            e.target.submit();
          });
        </script>
      </body>
    </html>
  `);
});

app.post("/entrega/:slug/firmar", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const dataUrlABuffer = (dataUrl) => {
    if (!dataUrl || !dataUrl.startsWith("data:image")) return null;
    const base64 = dataUrl.split(",")[1];
    return base64 ? Buffer.from(base64, "base64") : null;
  };

  const firmaTapinPng = dataUrlABuffer(req.body.firmaTapin);
  const firmaClientePng = dataUrlABuffer(req.body.firmaCliente);

  const pdfBytes = await generarActaPdfBuffer(negocio, slug, { firmaTapinPng, firmaClientePng });

  // Guarda una copia — así el negocio la puede ver después desde su panel,
  // sin depender de que tú se la reenvíes.
  fs.writeFileSync(path.join(ACTAS_FIRMADAS_DIR, `${slug}.pdf`), pdfBytes);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="acta-firmada-tapin-${slug}.pdf"`);
  res.send(pdfBytes);
});

// El negocio (o el admin) puede ver/descargar la última acta firmada.
app.get("/entrega/:slug/firmada.pdf", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  const autorizado = req.query.key === ADMIN_KEY || claveNegocioValida(negocio, slug, req.query.key);
  if (!autorizado) return res.status(401).send("No autorizado.");

  const ruta = path.join(ACTAS_FIRMADAS_DIR, `${slug}.pdf`);
  if (!fs.existsSync(ruta)) return res.status(404).send("Todavía no hay un acta firmada para este negocio.");

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="acta-firmada-tapin-${slug}.pdf"`);
  res.send(fs.readFileSync(ruta));
});
// Ideal para entregarle el reporte a tu cliente (Excel/Google Sheets lo abre directo).
// Visítalo así: https://tu-dominio.com/export/mi-negocio.csv?key=TU_CLAVE
app.get("/export/:slug.csv", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!autorizadoProNegocio(req, negocio)) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  if (!esPro(negocio)) {
    return res.status(402).send(
      `La exportación de reportes es exclusiva del Plan Pro. ` +
      `Súbele el plan a "${escaparHtml(negocio.nombre)}" desde /editar/${slug}?key=${req.query.key} para activarla.`
    );
  }

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];

  let csv = "Numero,Fecha y hora,Dispositivo\n";
  eventos.forEach((e, i) => {
    csv += `${i + 1},"${e.fechaLegible}",${e.dispositivo}\n`;
  });

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="tapin-${slug}.csv"`);
  res.send(csv);
});

// Envía (y registra) el reporte mensual de un negocio. Se usa tanto desde la
// ruta individual /notificar/:slug como desde el envío masivo a todos los
// negocios Pro. Cada intento queda guardado en datos[slug].reportesEnviados
// con fecha y si fue exitoso — así queda un historial consultable, no solo
// un envío silencioso que nadie puede confirmar después.
async function enviarReporteMensualNegocio(slug, negocio, baseUrl) {
  if (!esPro(negocio)) {
    return { ok: false, motivo: "Este negocio no es Plan Pro." };
  }
  if (!negocio.email) {
    return { ok: false, motivo: "Este negocio no tiene 'email' configurado." };
  }
  if (negocio.alertas && negocio.alertas.reporteMensual === false) {
    return { ok: false, motivo: "El negocio desactivó el reporte mensual en su configuración." };
  }

  const datos = leerDatos();
  const eventos = (datos[slug] && datos[slug].eventos) || [];
  const r = calcularResumen(eventos);
  const recomendaciones = generarRecomendaciones(eventos, r, negocio);
  const promedio = promedioSector(negocio.categoria, slug, datos);
  const horas = analizarHoras(eventos, negocio);

  let comparativo = "";
  if (promedio !== null) {
    if (r.semana > promedio) {
      comparativo = `Estás <b>por encima</b> del promedio de negocios de tu categoría (${r.semana} vs ${promedio} toques/semana).`;
    } else if (r.semana < promedio) {
      comparativo = `Estás <b>por debajo</b> del promedio de tu categoría (${r.semana} vs ${promedio} toques/semana). Hay espacio para mejorar.`;
    } else {
      comparativo = `Estás justo en el promedio de tu categoría (${promedio} toques/semana).`;
    }
  }

  const horaTexto = (h) => `${h}:00 - ${(h + 1) % 24}:00`;
  let picosHtml = "";
  if (horas.totalMes > 0) {
    let tendenciaTexto;
    if (horas.tendenciaPico > 0) {
      tendenciaTexto = `subiendo (+${horas.tendenciaPico} toques esta semana vs. la anterior en esa hora)`;
    } else if (horas.tendenciaPico < 0) {
      tendenciaTexto = `bajando (${horas.tendenciaPico} toques esta semana vs. la anterior en esa hora)`;
    } else {
      tendenciaTexto = `estable comparado con la semana anterior`;
    }
    picosHtml = `
      <h3 style="font-size:0.95rem;margin:20px 0 8px;">Picos y caídas por hora</h3>
      <div style="display:flex;gap:10px;margin-bottom:10px;">
        <div style="background:${MARCA.crema};border-radius:10px;padding:12px;flex:1;">
          <div style="font-size:0.7rem;color:#888;">Hora pico</div>
          <div style="font-size:1.1rem;font-weight:700;color:${MARCA.verde};">${horaTexto(horas.picoHora)}</div>
          <div style="font-size:0.72rem;color:#888;">${horas.maxToques} toques</div>
        </div>
        <div style="background:${MARCA.crema};border-radius:10px;padding:12px;flex:1;">
          <div style="font-size:0.7rem;color:#888;">Hora más floja</div>
          <div style="font-size:1.1rem;font-weight:700;color:${MARCA.rojo};">${horas.horaCaida != null ? horaTexto(horas.horaCaida) : "—"}</div>
          <div style="font-size:0.72rem;color:#888;">${horas.minToques} toques</div>
        </div>
      </div>
      <p style="font-size:0.85rem;color:#555;">Tu hora pico está <b>${tendenciaTexto}</b>.</p>
    `;
  }

  const recosHtml = recomendaciones
    .map((texto) => `<div style="background:#F1F7F4;border-left:3px solid ${MARCA.verde};border-radius:8px;padding:12px 14px;font-size:0.88rem;margin-bottom:8px;color:#1F3D2E;">${texto}</div>`)
    .join("");

  const pdfBytes = await generarInformePDF(negocio, slug);

  // Guardamos una copia del PDF en el disco persistente, organizada por
  // negocio y mes — así queda un archivo histórico consultable después,
  // no solo un correo que se manda y se olvida.
  const mesArchivo = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;
  const carpetaReportes = path.join(DATA_DIR, "reportes", slug);
  try {
    fs.mkdirSync(carpetaReportes, { recursive: true });
    fs.writeFileSync(path.join(carpetaReportes, `${mesArchivo}.pdf`), Buffer.from(pdfBytes));
  } catch (err) {
    console.error(`[reportes] No se pudo guardar el PDF de ${slug}:`, err.message);
  }

  const resultado = await enviarEmail(
    negocio.email,
    `📊 Reporte mensual de Tapin — ${negocio.nombre}`,
    `
      <div style="font-family:-apple-system,Arial,sans-serif;max-width:520px;">
        <h2 style="color:${MARCA.verdeOscuro};margin-bottom:2px;">${escaparHtml(negocio.nombre)}</h2>
        <p style="color:#888;font-size:0.85rem;margin-top:0;">Reporte generado el ${new Date().toLocaleDateString("es-CO", { timeZone: zonaDe(negocio) })}</p>
        <div style="display:flex;gap:10px;margin:18px 0;">
          <div style="background:${MARCA.crema};border-radius:10px;padding:14px;flex:1;text-align:center;">
            <div style="font-size:1.4rem;font-weight:700;color:${MARCA.verde};">${r.total}</div>
            <div style="font-size:0.7rem;color:#888;">Total</div>
          </div>
          <div style="background:${MARCA.crema};border-radius:10px;padding:14px;flex:1;text-align:center;">
            <div style="font-size:1.4rem;font-weight:700;color:${MARCA.verde};">${r.hoy}</div>
            <div style="font-size:0.7rem;color:#888;">Hoy</div>
          </div>
          <div style="background:${MARCA.crema};border-radius:10px;padding:14px;flex:1;text-align:center;">
            <div style="font-size:1.4rem;font-weight:700;color:${MARCA.verde};">${r.semana}</div>
            <div style="font-size:0.7rem;color:#888;">7 días</div>
          </div>
        </div>
        ${comparativo ? `<p style="font-size:0.9rem;background:${MARCA.verdeClaro};padding:12px 14px;border-radius:8px;color:${MARCA.verdeOscuro};">📈 ${comparativo}</p>` : ""}
        ${picosHtml}
        <h3 style="font-size:0.95rem;margin:20px 0 8px;">Recomendaciones</h3>
        ${recosHtml}
        <p style="font-size:0.82rem;color:#555;margin-top:20px;">📎 Adjunto va el informe completo en PDF, con el detalle de la gráfica por hora y todas tus interacciones recientes.</p>
        <p style="font-size:0.78rem;color:#999;margin-top:12px;">Ver panel completo: ${baseUrl}/mi-panel/${slug}?key=${negocio.claveAcceso || ""}</p>
      </div>
    `,
    [{ filename: `informe-tapin-${slug}.pdf`, content: Buffer.from(pdfBytes) }]
  );

  // Registramos el intento (exitoso o no) para que quede historial consultable.
  const ahora = new Date();
  const datosLog = leerDatos();
  if (!datosLog[slug]) datosLog[slug] = { total: 0, eventos: [] };
  if (!datosLog[slug].reportesEnviados) datosLog[slug].reportesEnviados = [];
  datosLog[slug].reportesEnviados.push({
    fechaISO: ahora.toISOString(),
    fechaLegible: ahora.toLocaleDateString("es-CO", { timeZone: zonaDe(negocio) }),
    mes: `${ahora.getFullYear()}-${String(ahora.getMonth() + 1).padStart(2, "0")}`,
    exitoso: !!resultado.ok,
    motivo: resultado.ok ? null : resultado.motivo,
  });
  guardarDatos(datosLog);

  return resultado.ok ? { ok: true } : { ok: false, motivo: resultado.motivo };
}

// Envía el reporte mensual de un solo negocio. Puedes seguir usando esto
// individualmente, pero /enviar-reportes-mensuales (más abajo) ya manda a
// TODOS los Pro de una sola vez — ya no necesitas un cron por cada negocio.
// Visítalo así: https://tu-dominio.com/notificar/mi-negocio?key=TU_CLAVE
app.get("/notificar/:slug", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");

  const baseUrl = `${req.protocol}://${req.get("host")}`;
  const resultado = await enviarReporteMensualNegocio(slug, negocio, baseUrl);

  if (resultado.ok) {
    res.send(`Reporte mensual enviado a ${escaparHtml(negocio.email)}.`);
  } else {
    res.status(500).send("No se pudo enviar: " + resultado.motivo);
  }
});

// Envía el reporte mensual a TODOS los negocios Pro de una sola vez, y deja
// registrado quién sí y quién no. Un solo cron mensual (día 1 de cada mes,
// por ejemplo) apuntando aquí reemplaza tener que acordarte de mandar cada
// reporte a mano o configurar un cron por cada negocio.
// Visítalo así: https://tu-dominio.com/enviar-reportes-mensuales?key=TU_CLAVE
app.get("/enviar-reportes-mensuales", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }

  const baseUrl = `${req.protocol}://${req.get("host")}`;
  const negocios = todosLosNegocios();
  const resultado = [];

  for (const slug in negocios) {
    const negocio = negocios[slug];
    if (!esPro(negocio)) continue;
    try {
      const r = await enviarReporteMensualNegocio(slug, negocio, baseUrl);
      resultado.push({ slug, nombre: negocio.nombre, ok: r.ok, motivo: r.motivo || null });
    } catch (err) {
      resultado.push({ slug, nombre: negocio.nombre, ok: false, motivo: err.message });
    }
  }

  res.json({
    ok: true,
    enviados: resultado.filter((r) => r.ok).length,
    fallidos: resultado.filter((r) => !r.ok).length,
    detalle: resultado,
  });
});

// Idea 14/23: revisa que el link de Google de cada negocio siga respondiendo
// (a veces Google cambia o borra fichas). Corre por cron, igual que los
// otros procesos automáticos — no bloquea nada, solo te avisa por correo si
// algo quedó roto, para arreglarlo antes de que un cliente se tope con el error.
// Visítalo así: https://tu-dominio.com/verificar-links-google?key=TU_CLAVE
app.get("/verificar-links-google", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado.");
  }
  const negocios = todosLosNegocios();
  const rotos = [];

  for (const slug in negocios) {
    const negocio = negocios[slug];
    if (!negocio.googleUrl) continue;
    try {
      const resp = await fetch(negocio.googleUrl, { method: "GET", redirect: "follow" });
      if (!resp.ok) {
        rotos.push({ slug, nombre: negocio.nombre, url: negocio.googleUrl, estado: resp.status });
      }
    } catch (err) {
      rotos.push({ slug, nombre: negocio.nombre, url: negocio.googleUrl, estado: "sin respuesta" });
    }
  }

  if (rotos.length > 0 && process.env.EMAIL_USER) {
    const filas = rotos
      .map((r) => `<li><b>${escaparHtml(r.nombre)}</b> (${r.slug}) — estado: ${r.estado}<br><span style="font-size:0.8rem;color:#888;">${escaparHtml(r.url)}</span></li>`)
      .join("");
    await enviarEmail(
      process.env.EMAIL_USER,
      `⚠ ${rotos.length} link${rotos.length > 1 ? "s" : ""} de Google roto${rotos.length > 1 ? "s" : ""} en Tapin`,
      `<p>Estos negocios tienen un link de Google que no está respondiendo bien:</p><ul>${filas}</ul>`
    ).catch((err) => console.error("[verificar-links-google] Error enviando correo:", err.message));
  }

  res.json({ ok: true, revisados: Object.keys(negocios).length, rotos: rotos.length, detalle: rotos });
});

// Manda los resúmenes agrupados de quejas (diario/semanal) a los negocios
// que eligieron esa frecuencia en vez de "al instante" — visítala con un
// cron diario (revisa sola si a cada negocio ya le toca según su frecuencia).
// Visítala así: https://tu-dominio.com/enviar-resumenes-quejas?key=TU_CLAVE
app.get("/enviar-resumenes-quejas", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) return res.status(401).send("No autorizado.");

  const negocios = todosLosNegocios();
  const datos = leerDatos();
  const ahora = new Date();
  const resultado = [];

  for (const slug in negocios) {
    const negocio = negocios[slug];
    if (!esPro(negocio) || !negocio.email) continue;
    const alertas = negocio.alertas || {};
    if (alertas.quejas === false) continue;
    const frecuencia = alertas.frecuenciaQuejas;
    if (frecuencia !== "diario" && frecuencia !== "semanal") continue;

    const horasEspera = frecuencia === "diario" ? 24 : 24 * 7;
    const ultimoEnvio = negocio.ultimoResumenQuejas ? new Date(negocio.ultimoResumenQuejas) : null;
    const yaToca = !ultimoEnvio || (ahora - ultimoEnvio) >= horasEspera * 60 * 60 * 1000;
    if (!yaToca) continue;

    const desde = ultimoEnvio || new Date(ahora.getTime() - horasEspera * 60 * 60 * 1000);
    const quejas = ((datos[slug] && datos[slug].quejas) || []).filter((q) => new Date(q.fechaISO) >= desde);

    // Se actualiza la fecha de "último resumen" así no haya quejas nuevas —
    // para que el reloj de "cada cuánto" se mantenga estable, no se recorra.
    guardarCambiosNegocio(slug, negocio, { ultimoResumenQuejas: ahora.toISOString() });

    if (quejas.length === 0) {
      resultado.push({ slug, enviado: false, motivo: "sin quejas nuevas" });
      continue;
    }

    const filas = quejas
      .map((q) => `<li style="margin-bottom:10px;"><b>${q.fechaLegible}</b><br>"${escaparHtml(q.comentario)}"${q.telefono ? `<br>Tel: ${escaparHtml(q.telefono)}` : ""}</li>`)
      .join("");
    try {
      await enviarEmail(
        negocio.email,
        `Resumen ${frecuencia === "diario" ? "diario" : "semanal"} de retroalimentación — ${negocio.nombre}`,
        `<p>Tuviste <b>${quejas.length}</b> comentario${quejas.length > 1 ? "s" : ""} privado${quejas.length > 1 ? "s" : ""} ${frecuencia === "diario" ? "hoy" : "esta semana"}:</p>
         <ul>${filas}</ul>
         <p>Puedes verlas y marcarlas en tu panel Pro.</p>`
      );
      resultado.push({ slug, enviado: true, cantidad: quejas.length });
    } catch (err) {
      console.error("[enviar-resumenes-quejas] Error:", err.message);
      resultado.push({ slug, enviado: false, motivo: "error de envío" });
    }
  }

  res.json({ ok: true, procesados: resultado.length, detalle: resultado });
});

// Avisa por correo a los negocios con Plan Pro anual cuando les quedan 7 días
// para vencer — para que renueven a tiempo y no se les caiga el plan sin
// darse cuenta. Visítala con un cron diario, solo manda un correo por negocio
// (usa "avisoVencimientoEnviado" para no repetirlo cada día que corra el cron).
app.get("/avisar-vencimiento-anual", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) return res.status(401).send("No autorizado.");

  const negocios = todosLosNegocios();
  const ahora = new Date();
  const EN_7_DIAS = new Date(ahora.getTime() + 7 * 24 * 60 * 60 * 1000);
  const resultado = [];

  for (const slug in negocios) {
    const negocio = negocios[slug];
    if (negocio.plan !== "pro" || negocio.billingType !== "anual" || !negocio.proAnualHasta) continue;
    const vence = new Date(negocio.proAnualHasta);
    if (vence > EN_7_DIAS || vence < ahora) continue; // todavía falta más de 7 días, o ya venció (no insistir)
    if (negocio.avisoVencimientoEnviado === negocio.proAnualHasta) continue; // ya se avisó para esta fecha de vencimiento

    if (negocio.email) {
      try {
        const tokenRenovar = generarLinkAccesoNegocio(slug, 14);
        await enviarEmail(
          negocio.email,
          `Tu Plan Pro anual vence pronto — ${negocio.nombre}`,
          `<p>Tu Plan Pro anual de <b>${escaparHtml(negocio.nombre)}</b> vence el <b>${vence.toLocaleDateString("es-CO")}</b>.</p>
           <p>Para no perder el acceso a las funciones Pro, renueva desde tu panel antes de esa fecha.</p>
           <p><a href="${req.protocol}://${req.get("host")}/mejorar-a-pro/${slug}?key=${tokenRenovar}&plan=anual">Renovar mi Plan Pro anual</a></p>`
        );
        guardarCambiosNegocio(slug, negocio, { avisoVencimientoEnviado: negocio.proAnualHasta });
        resultado.push({ slug, avisado: true });
      } catch (err) {
        console.error("[avisar-vencimiento-anual] Error:", err.message);
        resultado.push({ slug, avisado: false, motivo: "error de envío" });
      }
    }
  }

  res.json({ ok: true, revisados: resultado.length, detalle: resultado });
});

// ---------- Historial de reportes mensuales guardados ----------
// Lista los PDFs de reportes que se han guardado en disco para un negocio,
// con link de descarga para cada mes. Accesible por el admin o por el propio
// negocio con su clave.
app.get("/reportes-guardados/:slug", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!autorizadoProNegocio(req, negocio, slug)) {
    return res.status(401).send("No autorizado.");
  }

  const carpeta = path.join(DATA_DIR, "reportes", slug);
  let archivos = [];
  try {
    archivos = fs.readdirSync(carpeta)
      .filter((f) => f.endsWith(".pdf"))
      .sort()
      .reverse();
  } catch {
    archivos = [];
  }

  const filas = archivos
    .map((f) => {
      const mes = f.replace(".pdf", "");
      const [anio, mesNum] = mes.split("-");
      const nombreMes = new Date(`${anio}-${mesNum}-01`).toLocaleDateString("es-CO", { month: "long", year: "numeric" });
      return `<tr>
        <td style="text-transform:capitalize;">${nombreMes}</td>
        <td><a href="/reportes-guardados/${slug}/${mes}.pdf?key=${req.query.key}">Descargar PDF</a></td>
      </tr>`;
    })
    .join("");

  res.send(`
    <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Reportes guardados — ${escaparHtml(negocio.nombre)}</title>
      <style>
        ${ESTILO_BASE}
        table{border-collapse:collapse;width:100%;max-width:500px;background:#fff;border-radius:10px;overflow:hidden;border:1px solid ${MARCA.borde};}
        th,td{padding:12px 16px;text-align:left;border-bottom:1px solid ${MARCA.borde};font-size:0.88rem;}
        th{background:${MARCA.verdeOscuro};color:#fff;font-size:0.72rem;text-transform:uppercase;}
        a{color:${MARCA.verde};font-weight:600;text-decoration:none;}
      </style></head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">Historial · ${escaparHtml(negocio.nombre)}</div>
          <h1 class="titulo-pagina">Reportes mensuales</h1>
          <div class="subtitulo">Cada reporte mensual queda guardado aquí, no solo enviado por correo.</div>
          <table>
            <tr><th>Mes</th><th>Descarga</th></tr>
            ${filas || `<tr><td colspan="2">Todavía no hay reportes guardados para este negocio.</td></tr>`}
          </table>
        </div>
      </body>
    </html>
  `);
});

// Descarga un PDF de reporte guardado específico.
app.get("/reportes-guardados/:slug/:mes.pdf", (req, res) => {
  const { slug, mes } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!autorizadoProNegocio(req, negocio, slug)) {
    return res.status(401).send("No autorizado.");
  }
  // Valida que "mes" tenga exactamente el formato AAAA-MM esperado — sin esto,
  // alguien podría meter "../../../algo" en la URL e intentar leer archivos
  // fuera de la carpeta de reportes (path traversal).
  if (!/^\d{4}-\d{2}$/.test(mes)) {
    return res.status(400).send("Formato de mes inválido.");
  }

  const archivo = path.join(DATA_DIR, "reportes", slug, `${mes}.pdf`);
  if (!fs.existsSync(archivo)) {
    return res.status(404).send("Ese reporte no existe.");
  }
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="reporte-${slug}-${mes}.pdf"`);
  res.send(fs.readFileSync(archivo));
});

// Misma información en JSON, útil si luego quieres conectar esto a un dashboard propio.
// Misma información en JSON, útil para conectar la app móvil o un dashboard propio.
// Incluye nombre y categoría de cada negocio (no solo los eventos), para que
// la app no tenga que adivinar esa parte.
app.get("/stats.json", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).json({ error: "No autorizado" });
  }
  const datos = leerDatos();
  const negociosTotal = todosLosNegocios();
  const resultado = {};
  for (const slug in negociosTotal) {
    resultado[slug] = {
      nombre: negociosTotal[slug].nombre,
      categoria: negociosTotal[slug].categoria || null,
      total: (datos[slug] && datos[slug].total) || 0,
      eventos: (datos[slug] && datos[slug].eventos) || [],
    };
  }
  res.json(resultado);
});

// ---------- Respaldo manual de todos los datos ----------
// No hay backup automático de los archivos JSON (viven solo en el disco de
// Render) — esto te da un botón para descargar TODO en un solo archivo
// cuando quieras, sin depender de ninguna librería nueva que instalar.
// Recomendado: descárgalo a mano cada tanto, o prográmalo en cron-job.org
// para que te lo mande por correo cada semana (ver /respaldo-correo abajo).
// Visítalo así: https://tu-dominio.com/respaldo?key=TU_CLAVE
// Muestra el registro de acciones administrativas sensibles (crear/editar/
// quitar negocios, generar códigos) — quién hizo qué y cuándo, para tener
// rastro si algo raro pasa o simplemente para acordarte de tus propios cambios.
// Visítalo así: https://tu-dominio.com/auditoria?key=TU_CLAVE
app.get("/auditoria", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  let registros = [];
  try {
    if (fs.existsSync(AUDITORIA_GLOBAL_FILE)) registros = leerJsonSeguro(AUDITORIA_GLOBAL_FILE, []);
  } catch {
    registros = [];
  }
  const filas = registros
    .slice()
    .reverse()
    .slice(0, 300)
    .map((r) => `<tr>
        <td>${escaparHtml(r.fechaLegible)}</td>
        <td><span class="pill">${escaparHtml(r.accion)}</span></td>
        <td>${escaparHtml(r.detalle)}</td>
        <td class="ip">${escaparHtml(r.ip || "—")}</td>
      </tr>`)
    .join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Auditoría — Tapin</title>
        <style>
          ${ESTILO_BASE}
          table{border-collapse:collapse;width:100%;background:#fff;border-radius:12px;overflow:hidden;border:1px solid ${MARCA.borde};}
          th,td{padding:11px 16px;text-align:left;font-size:0.84rem;border-bottom:1px solid ${MARCA.borde};}
          th{background:${MARCA.verdeOscuro};color:#fff;font-size:0.72rem;text-transform:uppercase;letter-spacing:0.04em;}
          .pill{background:${MARCA.verdeClaro};color:${MARCA.verdeOscuro};padding:3px 10px;border-radius:100px;font-size:0.72rem;font-weight:700;}
          .ip{font-family:monospace;font-size:0.76rem;color:${MARCA.textoSuave};}
        </style>
      </head>
      <body>
        <div class="topbar">
          <div>${logoSvg("#FFFFFF", 30)}</div>
          <a class="back" href="/stats?key=${req.query.key}">&larr; Volver al panel</a>
        </div>
        <div class="content">
          <div class="eyebrow">Seguridad</div>
          <h1 class="titulo-pagina">Auditoría del sistema</h1>
          <div class="subtitulo">Las últimas ${Math.min(300, registros.length)} acciones administrativas registradas (de ${registros.length} en total).</div>
          <table>
            <tr><th>Fecha</th><th>Acción</th><th>Detalle</th><th>IP</th></tr>
            ${filas || "<tr><td colspan='4'>Todavía no hay acciones registradas.</td></tr>"}
          </table>
        </div>
      </body>
    </html>
  `);
});

app.get("/respaldo", limitarIntentosAdmin, (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const respaldo = armarRespaldo();
  const nombreArchivo = `respaldo-tapin-${new Date().toISOString().slice(0, 10)}.json`;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${nombreArchivo}"`);
  res.send(JSON.stringify(respaldo, null, 2));
});

// Todo lo que hay que guardar para poder reconstruir Tapin. Las comandas ya
// no están en un solo archivo (una por negocio), pero aquí salen juntas como antes.
function armarRespaldo() {
  // Sin sesiones ni enlaces de acceso: un respaldo no debe servir para entrar.
  const archivos = ["data.json", "codigos.json", "clientes.json", "pedidos.json", "restaurantes.json", "enlaces.json", "auditoria-global.json"];
  const respaldo = { generadoEl: new Date().toISOString() };
  for (const archivo of archivos) {
    const ruta = path.join(DATA_DIR, archivo);
    try {
      respaldo[archivo] = fs.existsSync(ruta) ? JSON.parse(fs.readFileSync(ruta, "utf8")) : null;
    } catch (err) {
      respaldo[archivo] = { errorLeyendo: err.message };
    }
  }
  try { // placas y puntos de los clientes también hacen falta para recuperar todo
    const placas = path.join(DATA_DIR, "placas.json");
    respaldo["placas.json"] = fs.existsSync(placas) ? JSON.parse(fs.readFileSync(placas, "utf8")) : null;
    const carpeta = path.join(DATA_DIR, "puntos");
    respaldo.puntos = {};
    if (fs.existsSync(carpeta)) for (const a of fs.readdirSync(carpeta)) if (a.endsWith(".json")) respaldo.puntos[a] = JSON.parse(fs.readFileSync(path.join(carpeta, a), "utf8"));
    const deAsistente = path.join(DATA_DIR, "asistente"); // horario, preguntas y reservas de cada negocio
    respaldo.asistente = {};
    if (fs.existsSync(deAsistente)) for (const a of fs.readdirSync(deAsistente)) if (a.endsWith(".json")) respaldo.asistente[a] = JSON.parse(fs.readFileSync(path.join(deAsistente, a), "utf8"));
  } catch (err) {
    respaldo.puntosOPlacasError = err.message;
  }
  try {
    respaldo["comandas.json"] = pedidosRestaurante.todasLasComandas();
  } catch (err) {
    respaldo["comandas.json"] = { errorLeyendo: err.message };
  }
  try {
    respaldo["inventarios.json"] = pedidosRestaurante.todosLosInventarios();
  } catch (err) {
    respaldo["inventarios.json"] = { errorLeyendo: err.message };
  }
  return respaldo;
}

// Una copia diaria en el mismo disco, guardando las últimas 7. Sirve si un
// archivo se daña o alguien borra algo por error; si se pierde el disco entero,
// solo sirve un respaldo descargado. Para volver: node restaurar.js <copia> <carpeta>
const CARPETA_COPIAS = path.join(DATA_DIR, "copias");
function copiaDiaria() {
  try {
    fs.mkdirSync(CARPETA_COPIAS, { recursive: true });
    const archivo = path.join(CARPETA_COPIAS, `copia-${new Date().toISOString().slice(0, 10)}.json`);
    if (fs.existsSync(archivo)) return;
    const copia = armarRespaldo();
    if (copia.puntosOPlacasError || Object.values(copia).some((x) => x && x.errorLeyendo)) throw new Error("la copia salió incompleta: no se guarda");
    fs.writeFileSync(archivo + ".tmp", JSON.stringify(copia), { mode: 0o600 });
    fs.renameSync(archivo + ".tmp", archivo);
    const todas = fs.readdirSync(CARPETA_COPIAS).filter((f) => /^copia-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    for (const vieja of todas.slice(0, -7)) fs.unlinkSync(path.join(CARPETA_COPIAS, vieja));
  } catch (err) {
    avisarErrorCritico("copia diaria", err);
  }
}
setTimeout(copiaDiaria, 30 * 1000).unref();
setInterval(copiaDiaria, 60 * 60 * 1000).unref();

// Igual que /respaldo, pero te lo manda por correo en vez de descargarlo —
// pensado para programarlo en cron-job.org una vez a la semana, así el
// respaldo te llega solo sin que tengas que acordarte de entrar a bajarlo.
// Visítalo así: https://tu-dominio.com/respaldo-correo?key=TU_CLAVE
// Seguridad: solo con la clave (no basta la sesión del navegador, así un enlace
// trampa no puede dispararlo) y solo al correo del administrador en Render.
app.get("/respaldo-correo", limitarIntentosAdmin, async (req, res) => {
  if (!esClaveAdmin(req.claveEscrita)) {
    return res.status(401).send("No autorizado.");
  }
  const destino = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  if (!destino) {
    return res.status(400).send("Falta a quién mandarlo: configura ADMIN_EMAIL en Render.");
  }
  const respaldo = armarRespaldo();
  const contenido = Buffer.from(JSON.stringify(respaldo, null, 2), "utf8");
  const nombreArchivo = `respaldo-tapin-${new Date().toISOString().slice(0, 10)}.json`;
  const resultado = await enviarEmail(
    destino,
    `Respaldo de datos Tapin — ${new Date().toLocaleDateString("es-CO")}`,
    `<p>Adjunto va el respaldo completo de todos tus datos (negocios, códigos, clientes, pedidos) en formato JSON.</p>
     <p style="font-size:0.82rem;color:#888;">Guárdalo en un lugar seguro — tiene información sensible de tus negocios y clientes.</p>`,
    [{ filename: nombreArchivo, content: contenido }]
  );
  if (resultado.ok) {
    res.send(`Respaldo enviado a ${destino}.`);
  } else {
    res.status(500).send("No se pudo enviar: " + resultado.motivo);
  }
});
// ---------- Dashboard de clientes: mapa de calor público ----------
// Calcula una "reputación" aproximada de un negocio a partir de sus quejas
// privadas vs. su total de toques (no tenemos un conteo directo de "positivos",
// así que la aproximamos: total - quejas = toques que no terminaron en queja).
function reputacionNegocio(slug, datos) {
  const info = datos[slug] || { total: 0 };
  const quejas = (info.quejas || []).length;
  const total = info.total || 0;
  const positivos = Math.max(0, total - quejas);
  const porcentaje = total > 0 ? Math.round((positivos / total) * 100) : 100;
  const estrellas = total > 0 ? Math.max(1, Math.round((positivos / total) * 5)) : 5;
  return { total, quejas, porcentaje, estrellas };
}

// Página pública para clientes: mapa de calor con todos los negocios Tapin
// que tengan ubicación configurada, mostrando su reputación al tocarlos.
// Visítalo así: https://tu-dominio.com/descubre
// Página pública "Conoce Tapin" — explica cómo funciona la tarjeta y qué
// incluye cada plan, para cualquiera que quiera entender el producto antes
// de comprarlo (o para mandarle el link a un cliente potencial).
app.get("/conoce", (req, res) => {
  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Cómo conseguir más reseñas en Google — Tarjeta NFC Tapin | Colombia</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               margin:0;color:${MARCA.texto};}
          .hero{background:${MARCA.verdeOscuro};color:#fff;padding:64px 24px 40px;text-align:center;position:relative;overflow:hidden;}
          .hero h1{font-size:2rem;margin:14px 0 10px;}
          .hero p{color:#CFE3D8;font-size:1rem;max-width:480px;margin:0 auto;}

          .tarjeta-wrap{margin:44px auto 8px;height:220px;display:flex;align-items:center;justify-content:center;perspective:800px;}
          .tarjeta-nfc{width:210px;height:210px;border-radius:22px;position:relative;
                       background:#FFFFFF;
                       box-shadow:0 30px 60px rgba(0,0,0,0.4), 0 0 0 1px rgba(255,255,255,0.08);
                       animation:flotar 4.5s ease-in-out infinite;
                       display:flex;flex-direction:column;align-items:center;justify-content:center;
                       padding:20px;}
          .tarjeta-logo{position:absolute;top:18px;left:22px;font-size:1.05rem;font-weight:800;letter-spacing:-0.02em;color:${MARCA.texto};}
          .tarjeta-nfc-icono{position:absolute;top:18px;right:20px;width:22px;height:22px;opacity:0.7;}
          .tarjeta-google{font-size:1.6rem;font-weight:700;letter-spacing:-0.01em;margin-top:6px;}
          .tarjeta-google span:nth-child(1){color:#4285F4;}
          .tarjeta-google span:nth-child(2){color:#EA4335;}
          .tarjeta-google span:nth-child(3){color:#FBBC05;}
          .tarjeta-google span:nth-child(4){color:#4285F4;}
          .tarjeta-google span:nth-child(5){color:#34A853;}
          .tarjeta-google span:nth-child(6){color:#EA4335;}
          .tarjeta-estrellas{color:${MARCA.oro};font-size:1.05rem;letter-spacing:2px;margin:6px 0 8px;}
          .tarjeta-texto{font-size:0.68rem;color:${MARCA.textoSuave};text-align:center;line-height:1.3;margin-bottom:10px;}
          .tarjeta-mano{width:26px;height:26px;opacity:0.75;}

          @keyframes flotar {
            0%   { transform: translateY(0) rotate(-4deg); }
            50%  { transform: translateY(-16px) rotate(2deg); }
            100% { transform: translateY(0) rotate(-4deg); }
          }
          @media (prefers-reduced-motion: reduce) {
            .tarjeta-nfc{ animation:none; }
          }

          .contenido{max-width:720px;margin:0 auto;padding:48px 24px 80px;}
          .paso{display:flex;gap:18px;margin-bottom:28px;align-items:flex-start;}
          .paso-num{width:36px;height:36px;border-radius:50%;background:${MARCA.verde};color:#fff;
                    display:flex;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;}
          .paso h3{margin:0 0 4px;font-size:1.05rem;}
          .paso p{margin:0;color:${MARCA.textoSuave};font-size:0.9rem;line-height:1.5;}
          .seccion-titulo{font-size:1.3rem;font-weight:700;margin:56px 0 22px;text-align:center;}
          .planes{display:flex;gap:20px;flex-wrap:wrap;}
          .plan{flex:1;min-width:260px;background:#fff;border-radius:18px;padding:28px;border:1px solid ${MARCA.borde};}
          .plan.pro{border:2px solid ${MARCA.oro};position:relative;}
          .plan-badge{position:absolute;top:-12px;right:20px;background:${MARCA.oro};color:#fff;font-size:0.68rem;
                      font-weight:800;padding:4px 12px;border-radius:100px;}
          .plan-nombre{font-size:0.85rem;font-weight:700;color:${MARCA.textoSuave};text-transform:uppercase;letter-spacing:0.03em;}
          .plan-precio{font-size:1.8rem;font-weight:800;margin:6px 0 4px;}
          .plan-precio span{font-size:0.85rem;font-weight:500;color:${MARCA.textoSuave};}
          .plan ul{list-style:none;padding:0;margin:18px 0 0;}
          .plan li{padding:8px 0;border-top:1px solid ${MARCA.borde};font-size:0.88rem;display:flex;gap:8px;}
          .plan li:first-child{border-top:none;}

          .precios-grid{display:flex;gap:24px;flex-wrap:wrap;margin-top:14px;}
          .precio-card{flex:1;min-width:280px;background:#fff;border-radius:14px;border:1px solid ${MARCA.borde};
                       padding:0;overflow:hidden;box-shadow:0 1px 3px rgba(11,61,44,0.04);}
          .precio-card-titulo{font-size:0.78rem;font-weight:700;color:#fff;background:${MARCA.verdeOscuro};
                               padding:14px 20px;text-transform:uppercase;letter-spacing:0.04em;}
          .tabla-precios{width:100%;border-collapse:collapse;font-size:0.88rem;}
          .tabla-precios th{text-align:left;padding:10px 20px;font-size:0.68rem;text-transform:uppercase;
                             letter-spacing:0.03em;color:${MARCA.textoSuave};font-weight:600;border-bottom:1px solid ${MARCA.borde};}
          .tabla-precios td{padding:11px 20px;border-bottom:1px solid ${MARCA.borde};color:${MARCA.texto};}
          .tabla-precios tr:last-child td{border-bottom:none;font-weight:700;color:${MARCA.verdeOscuro};background:${MARCA.verdeClaro};}

          .plan-anual{display:flex;align-items:center;justify-content:space-between;gap:12px;
                      background:${MARCA.verdeOscuro};border-radius:12px;padding:14px 18px;margin:16px 0;}
          .plan-anual-etiqueta{font-size:0.66rem;text-transform:uppercase;letter-spacing:0.04em;color:#CFE3D8;}
          .plan-anual-precio{font-size:1.15rem;font-weight:800;color:#fff;margin-top:2px;}
          .plan-anual-precio span{font-size:0.72rem;font-weight:500;color:#CFE3D8;}
          .plan-anual-badge{background:${MARCA.oro};color:#fff;font-size:0.72rem;font-weight:800;
                             padding:6px 12px;border-radius:100px;white-space:nowrap;}
          .check{color:${MARCA.verde};font-weight:800;flex-shrink:0;}
          .cta{display:block;text-align:center;background:${MARCA.oro};color:#fff;text-decoration:none;
               padding:16px;border-radius:12px;font-weight:700;margin-top:60px;}
          .nota{background:${MARCA.verdeClaro};border-radius:12px;padding:18px 20px;margin-top:40px;font-size:0.86rem;color:${MARCA.verdeOscuro};}

          /* Landing visual: conserva el contenido de Tapin, con una presentación editorial. */
          @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Playfair+Display:ital,wght@0,600;0,700;1,600;1,700&display=swap');
          :root{--ink:#062e1e;--forest:#0d432b;--cream:#fbf6e9;--paper:#fffefd;--muted:#50695b;--line:#dedccc;--gold:#e8a623;}
          body{font-family:'DM Sans','Segoe UI',sans-serif;background:var(--cream);color:var(--ink);line-height:1.48;}
          .site-header{height:74px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:0 max(24px,calc((100vw - 1120px)/2));background:rgba(251,246,233,.94);position:sticky;top:0;z-index:10;backdrop-filter:blur(10px);}
          .site-brand{display:flex;align-items:center;}
          .site-nav{display:flex;gap:34px;align-items:center;}
          .site-nav a{font-size:.98rem;color:var(--ink);text-decoration:none;font-weight:500;}
          .site-order{background:var(--forest)!important;color:#fff!important;padding:12px 20px;border-radius:999px;font-weight:700!important;}
          .hero{background:var(--cream);color:var(--ink);padding:92px max(24px,calc((100vw - 1120px)/2)) 84px;text-align:left;min-height:590px;overflow:hidden;display:grid;grid-template-columns:minmax(0,1fr) minmax(320px,.8fr);grid-template-rows:auto auto auto auto;column-gap:74px;align-items:center;position:relative;}
          .hero>div:first-child{grid-column:1;grid-row:1;display:none;}
          .hero h1{grid-column:1;grid-row:2;font-family:'Playfair Display',Georgia,serif;font-size:clamp(3rem,5.5vw,5.4rem);letter-spacing:-.065em;line-height:.96;max-width:580px;margin:0 0 24px;color:var(--ink);}
          .hero h1::before{content:'HECHO EN COLOMBIA · SIN APPS · SIN FRICCIÓN';display:block;font-family:'DM Sans',sans-serif;color:#456c58;font-size:.72rem;letter-spacing:.08em;font-weight:700;margin-bottom:28px;}
          .hero p{grid-column:1;grid-row:3;max-width:520px;color:var(--muted);font-size:1.06rem;line-height:1.65;margin:0;}
          .tarjeta-wrap{grid-column:2;grid-row:1 / span 4;margin:0;height:420px;justify-content:center;align-self:center;position:relative;}
          .tarjeta-wrap::before{content:'';position:absolute;width:335px;height:335px;border-radius:50%;background:radial-gradient(circle,#f3d576 0%,rgba(243,213,118,.2) 38%,transparent 72%);filter:blur(8px);}
          .tarjeta-nfc{z-index:1;width:238px;height:310px;border-radius:30px;box-shadow:0 25px 48px rgba(4,41,25,.26),inset 0 0 0 8px #092e20;animation:flotar 5s ease-in-out infinite;padding:26px;}
          .tarjeta-logo{top:30px;left:30px;}.tarjeta-nfc-icono{top:30px;right:28px;}.tarjeta-google{font-size:1.85rem}.tarjeta-estrellas{font-size:1.2rem;margin:11px 0}.tarjeta-texto{font-size:.78rem}.tarjeta-mano{width:31px;height:31px;}
          .contenido{max-width:1120px;padding:96px 0 102px;}
          .contenido>.paso{display:inline-flex;vertical-align:top;width:calc(33.333% - 18px);min-height:244px;background:var(--paper);border:1px solid #e1e2db;border-radius:24px;padding:34px 28px;margin:0 12px 24px 0;box-shadow:0 12px 22px rgba(9,49,30,.07);flex-direction:column;gap:20px;position:relative;overflow:hidden;}
          .contenido>.paso:nth-of-type(4){width:calc(33.333% - 18px);}
          .paso-num{background:#edf1ed;color:var(--forest);font-size:.76rem;width:45px;height:45px;}.paso h3{font-family:'Playfair Display',Georgia,serif;font-size:1.3rem;line-height:1.12;color:var(--ink);}.paso p{font-size:.92rem;color:var(--muted);line-height:1.55;}
          .seccion-titulo{font-family:'Playfair Display',Georgia,serif;font-size:clamp(2.3rem,4vw,3.7rem);line-height:1.02;letter-spacing:-.055em;text-align:left;margin:102px 0 32px;color:var(--ink);}
          .planes{gap:24px;align-items:stretch;}.plan{border:1px solid #dde1db;border-radius:28px;padding:38px 40px;box-shadow:0 12px 24px rgba(9,49,30,.06);}.plan.pro{border:1px solid #dde1db;background:linear-gradient(135deg,#fff 40%,#f9f1dd);}.plan-badge{background:var(--forest);top:26px;right:28px;}.plan-nombre{color:#526f5e;}.plan-precio{font-family:'Playfair Display',Georgia,serif;color:var(--ink);font-size:2.8rem;letter-spacing:-.05em;}.plan li{border-color:#e9e9e2;padding:9px 0;}.plan-anual{background:#f4f6ef;border:2px solid var(--forest);color:var(--ink);}.plan-anual-etiqueta,.plan-anual-precio{color:var(--ink);}.plan-anual-precio span{color:var(--muted);}.plan-anual-badge{background:var(--gold);color:var(--ink);}
          .precios-grid{gap:24px;}.precio-card{border-radius:22px;box-shadow:0 10px 22px rgba(9,49,30,.05);}.precio-card-titulo{background:var(--forest);padding:17px 22px;}.nota{background:#edf2ed;border-radius:20px;padding:24px 28px;color:var(--forest);line-height:1.6;}.cta{background:var(--forest);border-radius:999px;max-width:260px;margin:58px auto 0;padding:15px 22px;box-shadow:0 10px 22px rgba(9,67,43,.16);}
          .site-footer{border-top:1px solid var(--line);padding:26px max(24px,calc((100vw - 1120px)/2));display:flex;justify-content:space-between;gap:20px;color:#486454;font-size:.95rem;}.site-footer a{color:#345c46;text-decoration:none;}
          @media(max-width:760px){.site-header{height:64px}.site-nav a:not(.site-order){display:none}.site-order{padding:10px 15px}.hero{display:flex;flex-direction:column;padding:62px 24px 50px;min-height:auto}.hero h1{font-size:3.35rem}.hero p{font-size:1rem}.tarjeta-wrap{height:350px;width:100%;margin-top:34px}.tarjeta-nfc{transform:scale(.86)}.contenido{padding:64px 24px}.contenido>.paso,.contenido>.paso:nth-of-type(4){width:100%;min-height:0;margin-right:0}.seccion-titulo{margin-top:68px}.plan{padding:31px 26px}.site-footer{flex-direction:column;}.site-footer span:last-child{display:flex;gap:18px}.precios-grid{display:block}.precio-card{margin-bottom:20px}}
        </style>
      </head>
      <body>
        <header class="site-header">
          <a class="site-brand" href="/" aria-label="Tapin inicio">${logoSvg(MARCA.verdeOscuro, 25)}</a>
          <nav class="site-nav" aria-label="Navegación principal">
            <a href="#como-funciona">Cómo funciona</a>
            <a href="#beneficios">Beneficios</a>
            <a href="#precios">Precios</a>
            <a href="/#menus">Menús y pedidos</a>
            <a class="site-order" href="/pedido">Pedir tarjeta</a>
          </nav>
        </header>
        <div class="hero">
          <div>${logoSvg("#FFFFFF", 34)}</div>
          <h1>Así funcionan las reseñas con Tapin</h1>
          <p>Tarjeta NFC para negocios en Colombia que convierte cada visita en una reseña de Google en segundos — la forma más simple de aumentar las reseñas de Google de tu negocio y conocer mejor tu actividad.</p>

          <div class="tarjeta-wrap">
            <div class="tarjeta-nfc">
              <div class="tarjeta-logo">${logoSvg(MARCA.texto, 16)}</div>
              <svg class="tarjeta-nfc-icono" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M6 9C7.5 10.2 8.4 11.9 8.4 13.8C8.4 15.7 7.5 17.4 6 18.6" stroke="${MARCA.textoSuave}" stroke-width="1.6" stroke-linecap="round"/>
                <path d="M9.5 6.5C11.8 8.4 13.2 11 13.2 14C13.2 17 11.8 19.6 9.5 21.5" stroke="${MARCA.textoSuave}" stroke-width="1.6" stroke-linecap="round" opacity="0.7"/>
              </svg>
              <div class="tarjeta-google"><span>G</span><span>o</span><span>o</span><span>g</span><span>l</span><span>e</span></div>
              <div class="tarjeta-estrellas">★★★★★</div>
              <div class="tarjeta-texto">Déjanos una reseña<br>en Google</div>
              <svg class="tarjeta-mano" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M9 12V6.5C9 5.67 9.67 5 10.5 5C11.33 5 12 5.67 12 6.5V11" stroke="${MARCA.texto}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M12 11V5.5C12 4.67 12.67 4 13.5 4C14.33 4 15 4.67 15 5.5V11" stroke="${MARCA.texto}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M15 11V6.5C15 5.67 15.67 5 16.5 5C17.33 5 18 5.67 18 6.5V13C18 16.87 14.87 20 11 20C9 20 7.5 19 6.3 17.3L4 13.5C3.6 12.8 3.9 11.9 4.7 11.6C5.3 11.4 6 11.6 6.4 12.1L8 14" stroke="${MARCA.texto}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                <path d="M20 5C21 6 21.5 7.3 21.5 8.5" stroke="${MARCA.oro}" stroke-width="1.4" stroke-linecap="round"/>
                <path d="M22 3C23.5 4.5 24.3 6.4 24.3 8.5" stroke="${MARCA.oro}" stroke-width="1.4" stroke-linecap="round" opacity="0.5"/>
              </svg>
            </div>
          </div>
        </div>

        <main class="contenido" id="como-funciona">
          <div class="paso">
            <div class="paso-num">1</div>
            <div><h3>El cliente toca la tarjeta</h3><p>Con el celular pegado a la tarjeta, se abre el enlace directo a tu perfil de Google.</p></div>
          </div>
          <div class="paso">
            <div class="paso-num">2</div>
            <div><h3>Va directo a dejar su reseña en Google</h3><p>Sin pasos extra, sin fricción — el cliente llega directo a publicar su reseña pública.</p></div>
          </div>
          <div class="paso">
            <div class="paso-num">3</div>
            <div><h3>Todo queda registrado</h3><p>Cada toque queda guardado con fecha, hora y dispositivo — tu propio historial de actividad, disponible en tu panel cuando quieras verlo.</p></div>
          </div>

          <div class="nota">
            <b>Consejo clave:</b> los datos de Tapin son tan buenos como la cantidad de gente que use la tarjeta. Si solo la usa 1 de cada 10 clientes, lo que ves en tu panel no representa lo que realmente pasa en tu negocio. Anímala con todos — en caja, en la mesa, al despedirte — para que tus estadísticas reflejen la realidad, no solo a los clientes más entusiastas.
          </div>

          <div class="seccion-titulo" id="beneficios">Qué incluye tu tarjeta de reseñas</div>
          <div class="planes">
            <div class="plan pro" style="max-width:420px;margin:0 auto;">
              <div class="plan-nombre">Pago único</div>
              <div class="plan-precio">$${PRECIO_BASICO_COP.toLocaleString("es-CO")} <span>COP</span></div>
              <p style="font-size:0.78rem;color:${MARCA.verde};font-weight:700;margin:-6px 0 14px;">Envío incluido</p>
              <ul>
                <li><span class="check">✓</span> Tarjeta NFC física + envío incluido</li>
                <li><span class="check">✓</span> Redirección automática a tus reseñas de Google</li>
                <li><span class="check">✓</span> Panel con TODAS las estadísticas incluidas</li>
                <li><span class="check">✓</span> Horas pico, calendario de actividad y comparativos</li>
                <li><span class="check">✓</span> Reporte PDF mensual automático</li>
                <li><span class="check">✓</span> Exportación de reportes en CSV, PDF y Word</li>
                <li><span class="check">✓</span> Recomendaciones automáticas para tu negocio</li>
                <li><span class="check">✓</span> Acta de entrega formal</li>
              </ul>
            </div>
          </div>

          <div class="seccion-titulo" id="precios">Precios por cantidad</div>
          <div class="precios-grid">
            <div class="precio-card">
              <div class="precio-card-titulo">Compra de tarjetas</div>
              <table class="tabla-precios">
                <tr><th>Cantidad</th><th>Precio c/u</th><th>Ahorro</th></tr>
                ${ESCALONES_DESCUENTO.slice().reverse().map((e, i, arr) => {
                  const siguiente = arr[i + 1];
                  const rango = siguiente ? `${e.minimo}-${siguiente.minimo - 1}` : `${e.minimo}+`;
                  return `<tr><td>${rango}</td><td>$${e.precio.toLocaleString("es-CO")}</td><td>${e.descuento || "—"}</td></tr>`;
                }).join("")}
              </table>
            </div>
          </div>

          <div class="nota">
            <b>Sobre las reseñas:</b> más volumen de reseñas totales, buenas y malas, es lo que Google y tus clientes realmente valoran — un perfil con solo reseñas positivas suele generar desconfianza. Tapin te ayuda a que más clientes lleguen a dejar su reseña, y tu panel te da las estadísticas para saber cuándo y por qué sube o baja tu actividad.
          </div>

          <div class="nota"><b>¿Tienes un restaurante o cafetería?</b> Tapin también ofrece menús digitales y pedidos desde la mesa. <a href="/#menus">Conoce los menús y pedidos →</a></div>

          <a class="cta" href="/pedido">Pedir mi tarjeta Tapin →</a>
        </main>
        <footer class="site-footer">
          <span>© ${new Date().getFullYear()} Tapin. Hecho en Colombia.</span>
          <span><a href="mailto:tapin.notificaciones@gmail.com">tapin.notificaciones@gmail.com</a><a href="https://wa.me/573003489609" target="_blank">WhatsApp</a></span>
          <span><a href="/terminos">Terminos</a> · <a href="/privacidad">Privacidad</a> · <a href="/cookies">Cookies</a> · <a href="/retracto">Retracto y reembolsos</a></span>
        </footer>
      </body>
    </html>
  `);
});


app.get("/descubre", (req, res) => {
  const todos = todosLosNegocios();
  const datos = leerDatos();
  const cliente = clienteActual(req);
  const misFavoritos = cliente ? (cliente.favoritos || []) : [];

  const ICONOS_CATEGORIA = {
    restaurante: "🍽", peluqueria: "💇", tienda: "🛍", clinica: "🩺", otro: "📍",
  };
  const NOMBRES_CATEGORIA = {
    restaurante: "Restaurantes", peluqueria: "Peluquerías", tienda: "Tiendas", clinica: "Clínicas", otro: "Otros",
  };

  const puntos = Object.keys(todos)
    .map((slug) => ({ slug, negocio: todos[slug] }))
    .filter(({ negocio }) => negocio.lat != null && negocio.lng != null)
    .map(({ slug, negocio }) => {
      const rep = reputacionNegocio(slug, datos);
      const categoria = negocio.categoria || "otro";
      return {
        slug,
        nombre: negocio.nombre,
        categoria,
        icono: ICONOS_CATEGORIA[categoria] || ICONOS_CATEGORIA.otro,
        direccion: negocio.direccion || "",
        lat: negocio.lat,
        lng: negocio.lng,
        googleUrl: negocio.googleUrl,
        esFavorito: misFavoritos.includes(slug),
        ...rep,
      };
    });

  const categoriasPresentes = [...new Set(puntos.map((p) => p.categoria))];
  const chipsCategoria = categoriasPresentes
    .map((c) => `<button class="chip-cat" data-cat="${escaparHtml(c)}" onclick="filtrar(this.dataset.cat, this)">${ICONOS_CATEGORIA[c] || "📍"} ${escaparHtml(NOMBRES_CATEGORIA[c] || c)}</button>`)
    .join("");

  const puntosJSON = JSON.stringify(puntos).replace(/</g, "\\u003c"); // va dentro de un <script>
  const centroLat = puntos.length ? puntos.reduce((s, p) => s + p.lat, 0) / puntos.length : 4.8617;
  const centroLng = puntos.length ? puntos.reduce((s, p) => s + p.lng, 0) / puntos.length : -74.0397;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Descubre negocios Tapin</title>
        <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H" crossorigin="anonymous" />
        <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH" crossorigin="anonymous"></script>
        <script src="https://unpkg.com/leaflet.heat@0.2.0/dist/leaflet-heat.js" integrity="sha384-mFKkGiGvT5vo1fEyGCD3hshDdKmW3wzXW/x+fWriYJArD0R3gawT6lMvLboM22c0" crossorigin="anonymous"></script>
        <style>
          ${ESTILO_BASE}
          html, body { height: 100%; }
          .content{padding:0;max-width:none;}
          .topbar{position:relative;z-index:1000;}
          #mapa{height:calc(100vh - 68px);width:100%;}

          .barra-filtros{position:absolute;top:84px;left:16px;right:16px;z-index:900;display:flex;gap:8px;
                          overflow-x:auto;padding-bottom:4px;-ms-overflow-style:none;scrollbar-width:none;}
          .barra-filtros::-webkit-scrollbar{display:none;}
          .chip-cat{flex-shrink:0;background:#fff;border:1.5px solid ${MARCA.borde};color:${MARCA.texto};
                    padding:8px 14px;border-radius:100px;font-size:0.8rem;font-weight:700;cursor:pointer;
                    box-shadow:0 2px 10px rgba(0,0,0,0.08);white-space:nowrap;}
          .chip-cat.activo{background:${MARCA.verdeOscuro};color:#fff;border-color:${MARCA.verdeOscuro};}

          .leyenda{position:absolute;bottom:20px;left:16px;z-index:900;background:#fff;border-radius:14px;
                   padding:12px 16px;box-shadow:0 4px 20px rgba(0,0,0,0.12);font-size:0.78rem;max-width:220px;}
          .leyenda-titulo{font-weight:800;margin-bottom:4px;color:${MARCA.texto};}
          .leyenda-num{color:${MARCA.verde};font-weight:800;}

          .pin-tapin{display:flex;align-items:center;justify-content:center;width:34px;height:34px;
                     border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:${MARCA.verdeOscuro};
                     border:2.5px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.3);}
          .pin-tapin span{transform:rotate(45deg);font-size:1rem;}
          .pin-tapin.favorito{background:${MARCA.oro};}

          .popup-card{min-width:200px;}
          .popup-nombre{font-weight:800;font-size:1rem;margin-bottom:1px;}
          .popup-cat{color:${MARCA.textoSuave};font-size:0.74rem;text-transform:capitalize;margin-bottom:8px;}
          .popup-estrellas{color:${MARCA.oro};font-size:0.95rem;margin-bottom:2px;}
          .popup-pct{color:${MARCA.textoSuave};font-size:0.76rem;}
          .popup-dir{font-size:0.76rem;color:#888;margin-top:4px;}
          .popup-botones{display:flex;gap:6px;margin-top:10px;}
          .popup-link{flex:1;text-align:center;background:${MARCA.verde};color:#fff;text-decoration:none;
                      padding:8px 10px;border-radius:9px;font-size:0.78rem;font-weight:700;}
          .popup-fav{width:36px;background:${MARCA.crema};color:${MARCA.texto};text-decoration:none;
                     padding:8px;border-radius:9px;font-size:0.9rem;border:1px solid ${MARCA.borde};cursor:pointer;}
          .popup-fav.activo{background:${MARCA.oro};color:#fff;border-color:${MARCA.oro};}
          .vacio{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);z-index:900;text-align:center;
                 background:#fff;padding:24px 30px;border-radius:14px;box-shadow:0 4px 20px rgba(0,0,0,0.12);}
        </style>
      </head>
      <body>
        <div class="topbar"><a class="back" href="/">&larr; Inicio</a><div>${logoSvg("#FFFFFF", 30)}</div><div style="width:60px;"></div></div>
        <div id="mapa"></div>
        ${chipsCategoria ? `<div class="barra-filtros">${chipsCategoria}</div>` : ""}
        <div class="leyenda">
          <div class="leyenda-titulo"><span class="leyenda-num">${puntos.length}</span> negocio${puntos.length === 1 ? "" : "s"} en el mapa</div>
          Entre más intenso el color de fondo, más actividad de clientes.
        </div>
        <script>
          const puntos = ${puntosJSON};
          const hayCliente = ${cliente ? "true" : "false"};
          const mapa = L.map('mapa').setView([${centroLat}, ${centroLng}], 12);
          L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          }).addTo(mapa);

          let capaCalor = null;
          let marcadores = [];
          let filtroActivo = null;

          async function alternarFavorito(slug, boton) {
            if (!hayCliente) { window.location.href = '/cliente'; return; }
            const esFav = boton.classList.contains('activo');
            const ruta = esFav ? 'quitar' : 'guardar';
            await fetch('/favoritos/' + slug + '/' + ruta, { method: 'POST' });
            boton.classList.toggle('activo');
            boton.textContent = boton.classList.contains('activo') ? '★' : '☆';
          }

          function dibujarPin(p) {
            const icono = L.divIcon({
              className: '',
              html: '<div class="pin-tapin' + (p.esFavorito ? ' favorito' : '') + '"><span>' + p.icono + '</span></div>',
              iconSize: [34, 34],
              iconAnchor: [17, 32],
              popupAnchor: [0, -30],
            });
            const marker = L.marker([p.lat, p.lng], { icon: icono }).addTo(mapa);

            const estrellasHtml = '★'.repeat(p.estrellas) + '☆'.repeat(5 - p.estrellas);
            const contenedor = document.createElement('div');
            contenedor.className = 'popup-card';
            const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
            contenedor.innerHTML =
              '<div class="popup-nombre">' + esc(p.nombre) + '</div>' +
              '<div class="popup-cat">' + esc(p.categoria) + '</div>' +
              '<div class="popup-estrellas">' + estrellasHtml + '</div>' +
              '<div class="popup-pct">' + p.porcentaje + '% de reseñas positivas</div>' +
              (p.direccion ? '<div class="popup-dir">' + esc(p.direccion) + '</div>' : '') +
              '<div class="popup-botones"></div>';

            const botones = contenedor.querySelector('.popup-botones');
            const link = document.createElement('a');
            link.className = 'popup-link';
            const gUrl = String(p.googleUrl || '');
            link.href = (gUrl.indexOf('https:') === 0 || gUrl.indexOf('http:') === 0) ? gUrl : '#';
            link.target = '_blank';
            link.textContent = 'Ver en Google';
            botones.appendChild(link);

            const botonFav = document.createElement('button');
            botonFav.className = 'popup-fav' + (p.esFavorito ? ' activo' : '');
            botonFav.textContent = p.esFavorito ? '★' : '☆';
            botonFav.onclick = function () { alternarFavorito(p.slug, botonFav); };
            botones.appendChild(botonFav);

            marker.bindPopup(contenedor);
            return marker;
          }

          function pintarMapa(lista) {
            marcadores.forEach((m) => mapa.removeLayer(m));
            marcadores = lista.map(dibujarPin);
            if (capaCalor) mapa.removeLayer(capaCalor);
            const heatData = lista.map(p => [p.lat, p.lng, Math.max(0.3, Math.min(1, p.total / 50))]);
            if (heatData.length) {
              capaCalor = L.heatLayer(heatData, { radius: 45, blur: 35, maxZoom: 15 });
              capaCalor.addTo(mapa);
              capaCalor.bringToBack();
            }
          }

          function filtrar(categoria, boton) {
            const chips = document.querySelectorAll('.chip-cat');
            if (filtroActivo === categoria) {
              filtroActivo = null;
              chips.forEach((c) => c.classList.remove('activo'));
              pintarMapa(puntos);
            } else {
              filtroActivo = categoria;
              chips.forEach((c) => c.classList.toggle('activo', c === boton));
              pintarMapa(puntos.filter((p) => p.categoria === categoria));
            }
          }

          if (puntos.length === 0) {
            document.querySelector('.leyenda').style.display = 'none';
            const div = document.createElement('div');
            div.className = 'vacio';
            div.innerHTML = '<b>Todavía no hay negocios con ubicación configurada.</b>';
            document.getElementById('mapa').parentElement.appendChild(div);
          } else {
            pintarMapa(puntos);
          }
        </script>
      </body>
    </html>
  `);
});

// Recibe el negocio y la clave escritos en el formulario de /mis-negocios y
// entra directo al panel — así el navegador puede guardar la clave como
// cualquier contraseña normal (el campo es type="password" con
// autocomplete), en vez de depender de un link mágico por correo.
// El formulario manda la clave oculta (POST); el GET queda para enlaces viejos.
// Al acertar se abre una sesión y se entra al panel sin la clave en la dirección.
app.all("/mi-panel-entrar", limitarIntentos(15, 15), (req, res) => {
  if (req.method !== "GET" && req.method !== "POST") return res.status(405).end();
  const datos = req.method === "POST" ? req.body || {} : req.query;
  const entrada = String(datos.slug || "").trim().toLowerCase().replace(/^https?:\/\/[^/]+\//, "").replace(/\/.*$/, "");
  const key = String(datos.key || "");
  if (!entrada || !key) return res.redirect(303, "/mis-negocios");
  const entrarA = (slug) => {
    ponerCookieSesion(res, slug);
    res.redirect(303, `/mi-panel/${encodeURIComponent(slug)}`);
  };

  // Si lo que escribieron es un correo (en vez del nombre del negocio),
  // buscamos entre TODOS sus negocios cuál abre con esa clave — así no
  // hace falta que sepan el slug exacto de memoria.
  if (entrada.includes("@")) {
    const todos = todosLosNegocios();
    const susSlugs = Object.keys(todos).filter(
      (s) => String(todos[s].email || "").trim().toLowerCase() === entrada
    );
    const abiertos = susSlugs.filter((s) => !negocioBloqueado(s));
    if (susSlugs.length && !abiertos.length) return res.redirect(303, "/mis-negocios?error=bloqueado");
    const slugQueAbre = abiertos.find((s) => claveNegocioValida(todos[s], s, key));
    if (slugQueAbre) return entrarA(slugQueAbre);
    if (susSlugs.length > 0) {
      for (const s of abiertos) anotarFalloClave(s, todos[s]);
      return res.redirect(303, "/mis-negocios?error=clave");
    }
    return res.redirect(303, "/mis-negocios?error=correo");
  }

  // El código puede estar en mayúsculas (CAFE7X) o en minúsculas (cafe-la-esquina).
  const escrito = String(datos.slug || "").trim().replace(/^https?:\/\/[^/]+\//, "").replace(/\/.*$/, "");
  const slug = [escrito, entrada, entrada.toUpperCase()].find((s) => s && obtenerNegocio(s));
  const negocio = slug ? obtenerNegocio(slug) : null;
  if (negocio && negocioBloqueado(slug)) return res.redirect(303, "/mis-negocios?error=bloqueado");
  if (negocio && tieneClaveConfigurada(negocio) && claveNegocioValida(negocio, slug, key)) return entrarA(slug);
  // La clave de solo lectura sigue entrando como antes.
  if (negocio && negocio.claveSoloLectura && key === negocio.claveSoloLectura) {
    return res.redirect(303, `/mi-panel/${encodeURIComponent(slug)}?key=${encodeURIComponent(key)}`);
  }
  if (negocio) anotarFalloClave(slug, negocio);
  res.redirect(303, "/mis-negocios?error=negocio");
});

// ---------- Dashboard de dueños: login mágico por correo, sin contraseña ----------
// Un dueño puede tener varios locales (varios slugs) — se agrupan por email.
app.get("/mis-negocios", (req, res) => {
  const codigo = (typeof req.query.codigo === "string" ? req.query.codigo : "").trim().toUpperCase();
  const codigos = leerCodigos();
  const esTarjetaNueva = codigo && codigos[codigo] && !codigos[codigo].activado;

  // Íconos de línea (sin emojis), del mismo grosor.
  const ic = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICONO = {
    tienda: ic('<path d="M4 10v10h16V10"/><path d="M3 10l2-6h14l2 6"/><path d="M3 10c0 1.7 1.3 3 3 3s3-1.3 3-3c0 1.7 1.3 3 3 3s3-1.3 3-3c0 1.7 1.3 3 3 3s3-1.3 3-3"/><path d="M10 20v-5h4v5"/>'),
    cocina: ic('<path d="M6 13.9A4 4 0 0 1 7 6a5 5 0 0 1 10 0 4 4 0 0 1 1 7.9V20H6z"/><path d="M6 17h12"/>'),
    mesero: ic('<path d="M3 18h18"/><path d="M5 18a7 7 0 0 1 14 0"/><path d="M12 8V6"/><path d="M10 6h4"/>'),
    cliente: ic('<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M10.5 18.5h3"/>'),
    pedidos: ic('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>'),
    menu: ic('<path d="M4 5h16M4 12h16M4 19h10"/>'),
    equipo: ic('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c1.8.6 3 2.4 3.5 5.2"/>'),
    estrella: ic('<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>'),
  };
  const LOGO_G = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6c4.5-4.2 6.9-10.3 6.9-17.7z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.6 10.7l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.7-6c-2.2 1.5-5 2.3-8.2 2.3-6.3 0-11.6-4.2-13.5-9.9l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>`;
  const botonGoogle = (para) => googleListo() ? `
              <a class="google-login" href="/auth/google?para=${para}">${LOGO_G}<span>Continuar con Google</span></a>
              <div class="separador"><span>o con tu ${para === "cliente" ? "correo" : "clave"}</span></div>` : "";
  const botonRol = (rol, icono, titulo, detalle, activo) => `
              <button type="button" role="tab" class="rol" data-rol="${rol}" aria-selected="${activo}">
                <span class="rol-icono">${icono}</span>
                <span class="rol-texto"><strong>${titulo}</strong><small>${detalle}</small></span>
              </button>`;

  const error =
    req.query.error === "clave" ? "Ese correo sí lo tenemos, pero la clave no coincide con ninguno de tus negocios."
    : req.query.error === "correo" ? "No encontramos ningún negocio con ese correo. Revisa que esté bien escrito, o escribe el nombre de tu negocio."
    : req.query.error === "negocio" ? "El nombre del negocio o la clave no coinciden. Revisa e inténtalo de nuevo."
    : req.query.error === "bloqueado" ? "Por seguridad, este panel tuvo muchos intentos con clave equivocada y está en pausa 15 minutos. Si olvidaste tu clave, usa \"¿Olvidaste tu clave?\"."
    : "";

  res.send(`
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Entrar — Tapin</title>
        <link rel="preconnect" href="https://fonts.googleapis.com">
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Playfair+Display:wght@600;700&display=swap">
        <style>
          *{box-sizing:border-box;}
          body{font-family:'DM Sans','Segoe UI',-apple-system,Arial,sans-serif;margin:0;background:#FBF6E9;color:#12291D;}
          .pagina{min-height:100vh;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);}
          .lado{background:linear-gradient(155deg,#0F5135 0%,${MARCA.verdeOscuro} 55%,#072a1b 100%);color:#fff;padding:48px 56px;display:flex;flex-direction:column;justify-content:space-between;position:relative;overflow:hidden;}
          .lado::after{content:'';position:absolute;width:460px;height:460px;right:-160px;bottom:-160px;border-radius:50%;background:radial-gradient(circle,rgba(240,168,28,.28),transparent 68%);}
          .lado a{color:#fff;}
          .lado h2{font-family:'Playfair Display',Georgia,serif;font-size:clamp(2rem,3.4vw,3rem);line-height:1.05;letter-spacing:-.02em;margin:0 0 18px;max-width:440px;}
          .lado p{color:#CFE3D8;font-size:1.02rem;line-height:1.6;max-width:420px;margin:0 0 28px;}
          .lista{list-style:none;padding:0;margin:0;display:grid;gap:14px;position:relative;z-index:1;}
          .lista li{display:flex;align-items:center;gap:12px;font-weight:600;font-size:.98rem;}
          .lista span{width:34px;height:34px;border-radius:10px;background:rgba(255,255,255,.12);display:flex;align-items:center;justify-content:center;flex:none;color:#F3D576;}
          .lista svg{width:18px;height:18px;}
          .volver{color:#CFE3D8!important;text-decoration:none;font-size:.88rem;position:relative;z-index:1;}
          .principal{display:flex;align-items:center;justify-content:center;padding:40px 24px;}
          .caja{width:100%;max-width:420px;}
          .caja .logo-movil{display:none;margin-bottom:26px;}
          h1{font-family:'Playfair Display',Georgia,serif;font-size:2.3rem;letter-spacing:-.02em;margin:0 0 8px;color:#0D3B26;}
          .sub{color:#4F6B5C;margin:0 0 28px;font-size:1rem;line-height:1.5;}
          label{display:block;font-weight:700;font-size:.88rem;margin:0 0 7px;color:#12291D;}
          input{width:100%;padding:15px 16px;border:1.5px solid #D9DED6;border-radius:12px;font-size:1rem;font-family:inherit;background:#fff;margin-bottom:18px;transition:border-color .15s,box-shadow .15s;}
          input:focus{outline:none;border-color:${MARCA.verde};box-shadow:0 0 0 4px rgba(13,90,46,.12);}
          .campo-clave{position:relative;}
          .campo-clave input{padding-right:50px;}
          .ver-clave{position:absolute;right:6px;top:6px;height:42px;width:40px;background:none;border:none;cursor:pointer;color:#6B8275;display:flex;align-items:center;justify-content:center;}
          .boton{width:100%;background:${MARCA.verde};color:#fff;border:none;padding:16px;border-radius:12px;font-weight:700;font-size:1.02rem;cursor:pointer;font-family:inherit;box-shadow:0 10px 22px rgba(13,90,46,.22);}
          .boton:hover{filter:brightness(1.08);}
          .boton.claro{background:#fff;color:${MARCA.verde};border:1.5px solid ${MARCA.verde};box-shadow:none;}
          .boton.oro{background:${MARCA.oro};color:#12291D;box-shadow:none;}
          details{margin-top:14px;border:1px solid #E3E5DD;border-radius:12px;background:#fff;}
          summary{cursor:pointer;padding:14px 16px;font-weight:600;font-size:.93rem;color:#0D3B26;list-style:none;display:flex;justify-content:space-between;align-items:center;}
          summary::-webkit-details-marker{display:none;}
          summary::after{content:'+';font-size:1.2rem;color:#6B8275;}
          details[open] summary::after{content:'–';}
          details form{padding:0 16px 16px;}
          details p{margin:0 0 12px;color:#4F6B5C;font-size:.88rem;line-height:1.5;}
          .paso{font-size:.74rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#6B8275;margin:0 0 10px;}
          .roles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:0 0 28px;}
          .rol{font-family:inherit;cursor:pointer;text-align:left;background:#fff;border:1.5px solid #E1E4DC;border-radius:14px;padding:14px 30px 14px 14px;display:flex;align-items:flex-start;gap:12px;color:#12291D;transition:border-color .15s,background .15s,box-shadow .15s;position:relative;}
          .rol:hover{border-color:#9DB7A6;}
          .rol-icono{width:38px;height:38px;border-radius:10px;background:#EEF3EC;color:${MARCA.verde};display:flex;align-items:center;justify-content:center;flex:none;}
          .rol-icono svg{width:20px;height:20px;}
          .rol-texto{display:flex;flex-direction:column;gap:2px;min-width:0;}
          .rol-texto strong{font-size:.93rem;line-height:1.25;}
          .rol-texto small{font-size:.78rem;color:#6B8275;line-height:1.35;}
          .rol[aria-selected="true"]{border-color:${MARCA.verde};background:#F2F7F3;box-shadow:0 0 0 3px rgba(13,90,46,.1);}
          .rol[aria-selected="true"] .rol-icono{background:${MARCA.verde};color:#fff;}
          .rol[aria-selected="true"]::after{content:'';position:absolute;top:12px;right:12px;width:16px;height:16px;border-radius:50%;background:${MARCA.verde} url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='3.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12l5 5 9-10'/%3E%3C/svg%3E") center/10px no-repeat;}
          .panel-rol{border-top:1px solid #E3E5DD;padding-top:24px;}
          .panel-rol h3{font-size:1.15rem;margin:0 0 4px;color:#0D3B26;}
          .explica{margin:0 0 20px;color:#4F6B5C;font-size:.93rem;line-height:1.5;}
          .nota{margin:14px 0 0;color:#6B8275;font-size:.86rem;line-height:1.5;}
          .enlace{color:${MARCA.verde};font-weight:700;}
          .google-login{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:14px;border:1.5px solid #D9DED6;border-radius:12px;background:#fff;color:#1f2a24;font-weight:700;font-size:.98rem;text-decoration:none;transition:border-color .15s,box-shadow .15s;}
          .google-login:hover{border-color:#9DB7A6;box-shadow:0 4px 12px rgba(0,0,0,.06);}
          .separador{display:flex;align-items:center;gap:12px;margin:18px 0;color:#6B8275;font-size:.82rem;}
          .separador::before,.separador::after{content:'';flex:1;height:1px;background:#E3E5DD;}
          .check{display:flex;align-items:center;gap:8px;font-weight:500;font-size:.88rem;margin:-6px 0 18px;cursor:pointer;}
          .check input{width:auto;margin:0;}
          .aviso{border-radius:12px;padding:12px 16px;font-size:.9rem;font-weight:600;margin-bottom:20px;}
          .aviso.error{background:#FBEFE9;color:${MARCA.rojo};}
          .aviso.nueva{background:${MARCA.verdeClaro};color:${MARCA.verdeOscuro};}
          @media(max-width:860px){
            .pagina{grid-template-columns:1fr;}
            .lado{display:none;}
            .caja .logo-movil{display:block;}
            .principal{align-items:flex-start;padding:36px 22px;}
            h1{font-size:2rem;}
            .roles{gap:8px;}
            .rol{padding:12px 26px 12px 12px;gap:10px;align-items:center;}
            .rol[aria-selected="true"]::after{top:8px;right:8px;}
            .rol-icono{width:34px;height:34px;}
            .rol-texto small{display:none;}
          }
        </style>
      </head>
      <body>
        <div class="pagina">
        <aside class="lado">
          <a href="/" aria-label="Tapin inicio">${logoSvg("#FFFFFF", 30)}</a>
          <div style="position:relative;z-index:1;">
            <h2>Tu negocio, en un solo lugar.</h2>
            <p>Restaurante, bar, tienda u hotel. El dueño, el equipo y los clientes entran cada uno a lo suyo.</p>
            <ul class="lista">
              <li><span>${ICONO.pedidos}</span>Pedidos y ventas en vivo</li>
              <li><span>${ICONO.menu}</span>Tus productos, precios e inventario</li>
              <li><span>${ICONO.equipo}</span>Tu equipo, cada uno desde su celular</li>
              <li><span>${ICONO.estrella}</span>Cobros y reseñas en Google</li>
            </ul>
          </div>
          <a class="volver" href="/">← Volver al inicio</a>
        </aside>


        <main class="principal">
          <div class="caja">
            <a class="logo-movil" href="/" aria-label="Tapin inicio">${logoSvg(MARCA.verdeOscuro, 30)}</a>
            ${error ? `<div class="aviso error">${error}</div>` : ""}
            ${esTarjetaNueva ? `<div class="aviso nueva">Detectamos tu tarjeta Tapin nueva. Actívala abajo.</div>` : ""}
            <h1>Entrar a Tapin</h1>
            <p class="sub">Elige quién eres y te mostramos tu entrada.</p>

            <p class="paso">¿Quién eres?</p>
            <div class="roles" role="tablist" aria-label="¿Quién eres?">
              ${botonRol("dueno", ICONO.tienda, "Dueño o encargado", "Panel del negocio", true)}
              ${botonRol("cocina", ICONO.cocina, "Preparación o caja", "Preparar y cobrar", false)}
              ${botonRol("mesero", ICONO.mesero, "Atención", "Mesero, vendedor o recepción", false)}
              ${botonRol("cliente", ICONO.cliente, "Cliente", "Mi cuenta personal", false)}
            </div>

            <section class="panel-rol" data-panel="cliente" hidden>
              <h3>Mi cuenta</h3>
              <p class="explica">Guarda tus lugares favoritos y tu historial de reseñas. Para ver lo que ofrecen, pedir y pagar no necesitas cuenta.</p>
              ${botonGoogle("cliente")}
              <form method="POST" action="/cliente/login">
                <label for="correo-cliente">Correo</label>
                <input type="email" id="correo-cliente" name="email" required autocomplete="email" placeholder="tu@correo.com">
                <label for="clave-cliente">Contraseña</label>
                <div class="campo-clave">
                  <input type="password" id="clave-cliente" name="password" required autocomplete="current-password" placeholder="Tu contraseña">
                  <button type="button" class="ver-clave" aria-label="Ver u ocultar la contraseña" onclick="alternarClave('clave-cliente')">${ICONO_OJO_ABIERTO}</button>
                </div>
                <label class="check"><input type="checkbox" name="recordar" value="si" checked> Mantener mi sesión iniciada</label>
                <button class="boton" type="submit">Entrar</button>
              </form>
              <p class="nota">¿No tienes cuenta? <a class="enlace" href="/cliente#registro">Crear una cuenta</a></p>
            </section>

            <section class="panel-rol" data-panel="cocina" hidden>
              <h3>Preparación o caja</h3>
              <p class="explica">Ves los pedidos que llegan, los preparas o los alistas, y marcas los pagos. En un restaurante es la cocina; en un bar, la barra.</p>
              <form method="GET" action="/equipo">
                <input type="hidden" name="rol" value="cocina">
                <label for="negocio-cocina">Código del negocio</label>
                <input type="text" id="negocio-cocina" name="negocio" required maxlength="200" autocomplete="off" placeholder="Te lo da el dueño">
                <button class="boton" type="submit">Entrar</button>
              </form>
              <p class="nota">La primera vez, el dueño o encargado activa tu celular con su PIN.</p>
            </section>

            <section class="panel-rol" data-panel="mesero" hidden>
              <h3>Atención</h3>
              <p class="explica">Entregas los pedidos listos, atiendes a los clientes cuando piden ayuda o la cuenta, y cobras. Sirve para meseros, vendedores y recepción.</p>
              <form method="GET" action="/equipo">
                <input type="hidden" name="rol" value="mesero">
                <label for="negocio-mesero">Código del negocio</label>
                <input type="text" id="negocio-mesero" name="negocio" required maxlength="200" autocomplete="off" placeholder="Te lo da el dueño">
                <button class="boton" type="submit">Entrar</button>
              </form>
              <p class="nota">La primera vez, el dueño o encargado activa tu celular con su PIN.</p>
            </section>

            <section class="panel-rol" data-panel="dueno">
            <h3>Panel del negocio</h3>
            <p class="explica">Pedidos, ventas, productos, inventario, equipo, cobros y reseñas.</p>
            ${botonGoogle("dueno")}
            <form method="POST" action="/mi-panel-entrar">
              <label for="negocio">Nombre de tu negocio o tu correo</label>
              <input type="text" id="negocio" name="slug" required autocomplete="username" placeholder="Ej: la-esquina">
              <label for="clave-negocio">Clave</label>
              <div class="campo-clave">
                <input type="password" id="clave-negocio" name="key" required placeholder="Tu clave" autocomplete="current-password">
                <button type="button" class="ver-clave" aria-label="Ver u ocultar la clave" onclick="alternarClave('clave-negocio')">${ICONO_OJO_ABIERTO}</button>
              </div>
              <button class="boton" type="submit">Entrar</button>
            </form>

            <details>
              <summary>¿Olvidaste tu clave?</summary>
              <form method="POST" action="/mis-negocios/solicitar">
                <p>Escribe el correo de tu negocio y te mandamos un enlace para entrar.</p>
                <input type="email" name="email" required placeholder="tu@negocio.com" style="margin-bottom:12px;">
                <button class="boton claro" type="submit">Enviarme el acceso por correo</button>
              </form>
            </details>

            <details${esTarjetaNueva ? " open" : ""}>
              <summary>¿Tienes un código de activación?</summary>
              <form method="POST" action="/mis-negocios/ir-a-codigo">
                <p>Viene con tu tarjeta o placa Tapin nueva.</p>
                <input type="text" name="codigo" required placeholder="CÓDIGO" style="text-transform:uppercase;margin-bottom:12px;" value="${esTarjetaNueva ? codigo : ""}">
                <button class="boton oro" type="submit">Activar</button>
              </form>
            </details>

            </section>
          </div>
        </main>
        </div>
        <script>
          function alternarClave(id) {
            const campo = document.getElementById(id);
            campo.type = campo.type === "password" ? "text" : "password";
          }
          function elegirRol(rol, enfocar) {
            document.querySelectorAll(".rol").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.rol === rol)));
            document.querySelectorAll(".panel-rol").forEach((p) => { p.hidden = p.dataset.panel !== rol; });
            if (enfocar) { const c = document.querySelector('.panel-rol[data-panel="' + rol + '"] input:not([type=hidden])'); if (c) c.focus(); }
          }
          document.querySelectorAll(".rol").forEach((b) => b.addEventListener("click", () => {
            elegirRol(b.dataset.rol, true);
            history.replaceState(null, "", b.dataset.rol === "dueno" ? location.pathname + location.search : "#" + b.dataset.rol);
          }));
          function rolDelEnlace() {
            const r = (location.hash || "").slice(1);
            if (r === "cocina" || r === "mesero" || r === "cliente") elegirRol(r, false);
          }
          rolDelEnlace();
          window.addEventListener("hashchange", rolDelEnlace);
        </script>
      </body>
    </html>
  `);
});

// Valida el código antes de mandarlo a /activar/:codigo, para dar un mensaje
// claro si lo escribieron mal en vez de un 404 genérico.
app.post("/mis-negocios/ir-a-codigo", limitarCodigosMalos, (req, res) => {
  const codigo = (req.body.codigo || "").trim().toUpperCase();
  const codigos = leerCodigos();
  if (!codigo || !Object.hasOwn(codigos, codigo)) {
    return res.status(404).send(
      `<p style="font-family:sans-serif;padding:40px;">Ese código no existe o está mal escrito. ` +
      `<a href="/mis-negocios">Volver a intentar</a></p>`
    );
  }
  res.redirect(`/activar/${codigo}`);
});

// Pocas solicitudes por conexión, y un solo correo por dueño cada 10 minutos:
// así nadie puede llenarle el correo a un restaurante.
const ultimoEnlacePorCorreo = new Map();
app.post("/mis-negocios/solicitar", limitarIntentos(5, 15), async (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  if (!email) return res.status(400).send("Falta el correo.");

  const todos = todosLosNegocios();
  const misSlugs = Object.keys(todos).filter(
    (slug) => String(todos[slug].email || "").trim().toLowerCase() === email
  );

  // Por seguridad, respondemos igual exista o no el correo (no revelamos si un
  // email está o no registrado) — pero solo mandamos el link si sí hay negocios.
  if (misSlugs.length > 0) {
    const tokens = leerTokens();

    // Limpieza: aprovechamos este momento para borrar tokens vencidos (24h)
    // de cualquier usuario, así tokens.json no crece sin control.
    const VEINTICUATRO_HORAS_MS = 24 * 60 * 60 * 1000;
    for (const t in tokens) {
      if (Date.now() - new Date(tokens[t].creado).getTime() > VEINTICUATRO_HORAS_MS) {
        delete tokens[t];
      }
    }

    const token = generarToken();
    tokens[huellaToken(token)] = { email, creado: new Date().toISOString() };
    guardarTokens(tokens);

    const link = `${req.protocol}://${req.get("host")}/mis-negocios/${token}`;
    await enviarEmail(
      email,
      "Tu acceso a Tapin",
      `
        <div style="font-family:-apple-system,Arial,sans-serif;max-width:420px;">
          <h2 style="color:${MARCA.verdeOscuro};">Tu panel de Tapin</h2>
          <p>Toca el botón para entrar a tu panel — puedes ver todos tus negocios registrados con este correo.</p>
          <a href="${link}" style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;padding:14px 24px;border-radius:10px;font-weight:700;margin:16px 0;">Entrar a mi panel</a>
          <p style="font-size:0.8rem;color:#888;">Este link funciona por 24 horas. Si no pediste este acceso, ignora este correo.</p>
        </div>
      `
    ).catch(() => {});
  }

  res.send(`
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
    <body style="font-family:-apple-system,Arial,sans-serif;background:${MARCA.verdeOscuro};min-height:100vh;
                 display:flex;align-items:center;justify-content:center;padding:24px;margin:0;">
      <div style="background:#fff;border-radius:18px;padding:36px 30px;max-width:380px;text-align:center;">
        <h2 style="color:${MARCA.texto};">Revisa tu correo</h2>
        <p style="color:${MARCA.textoSuave};font-size:0.88rem;">Si ese correo tiene negocios registrados en Tapin, te llegó un link de acceso.</p>
      </div>
    </body></html>
  `);
});

// El link mágico en sí — muestra todos los negocios del dueño, cada uno como
// una tarjeta bonita, con acceso directo a su panel individual.
// Arma la página "Tus negocios" a partir de un correo ya verificado (por
// magic link o por Google) — reutilizada por /mis-negocios/:token y por el
// login con Google.
function renderizarPaginaNegocios(email) {
  const todos = todosLosNegocios();
  const datos = leerDatos();
  const misSlugs = Object.keys(todos).filter(
    (slug) => String(todos[slug].email || "").trim().toLowerCase() === email
  );

  const tarjetas = misSlugs.map((slug) => {
    const negocio = todos[slug];
    const r = calcularResumen((datos[slug] && datos[slug].eventos) || []);
    const tokenPanel = generarLinkAccesoNegocio(slug, 7);
    return `
      <div class="card">
        <a href="/mi-panel/${slug}?key=${tokenPanel}" style="text-decoration:none;color:inherit;">
          <div class="card-top">
            <div class="card-nombre">${escaparHtml(negocio.nombre)} ${esPro(negocio) ? `<span class="badge-pro">PRO</span>` : `<span class="badge-basico">BÁSICO</span>`}</div>
            <div class="card-total">${r.total}<span>toques totales</span></div>
          </div>
          <div class="card-meta">${escaparHtml(negocio.categoria || "—")} ${negocio.direccion ? "· " + escaparHtml(negocio.direccion) : ""}</div>
          <div class="card-cta">Ver panel completo &rarr;</div>
        </a>
        <div style="margin-top:10px;padding-top:10px;border-top:1px solid ${MARCA.borde};font-size:0.76rem;">
          <a href="/restablecer-clave/${slug}?token=${generarTokenRestablecer(slug)}" style="color:${MARCA.verde};font-weight:600;">¿Olvidaste tu clave? Restablécela aquí →</a>
        </div>
      </div>`;
  }).join("");

  return `
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Mis negocios — Tapin</title>
        <style>
          ${ESTILO_BASE}
          .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px;}
          .card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:22px;text-decoration:none;
                display:block;box-shadow:0 2px 10px rgba(0,0,0,0.03);transition:transform 0.15s;}
          .card:active{transform:scale(0.98);}
          .card-top{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px;}
          .card-nombre{font-weight:700;font-size:1.05rem;color:${MARCA.texto};}
          .badge-pro{background:${MARCA.oro};color:#fff;font-size:0.6rem;font-weight:800;padding:2px 7px;border-radius:100px;vertical-align:middle;margin-left:4px;}
          .badge-basico{background:${MARCA.borde};color:${MARCA.textoSuave};font-size:0.6rem;font-weight:800;padding:2px 7px;border-radius:100px;vertical-align:middle;margin-left:4px;}
          .card-total{font-size:1.3rem;font-weight:700;color:${MARCA.verde};text-align:right;}
          .card-total span{display:block;font-size:0.65rem;font-weight:500;color:${MARCA.textoSuave};}
          .card-meta{color:${MARCA.textoSuave};font-size:0.8rem;margin-bottom:14px;text-transform:capitalize;}
          .card-cta{color:${MARCA.verde};font-size:0.82rem;font-weight:700;}
        </style>
      </head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div><a class="back" href="/">Inicio</a></div>
        <div class="content">
          <div class="eyebrow">Panel de dueño</div>
          <h1 class="titulo-pagina">Tus negocios</h1>
          <div class="subtitulo">${misSlugs.length} ${misSlugs.length === 1 ? "local registrado" : "locales registrados"} con este correo.</div>
          <div class="grid">${tarjetas}</div>
          ${misSlugs.length === 0 ? `
          <div class="card" style="max-width:420px;">
            <div class="card-nombre" style="margin-bottom:6px;">Todavía no tienes ningún negocio activado con este correo</div>
            <p style="color:${MARCA.textoSuave};font-size:0.85rem;margin:0 0 16px;">Si ya tienes una tarjeta física, escribe su código aquí para activarla (ahí vas a poner el nombre de tu negocio y el link de tus reseñas de Google):</p>
            <form method="POST" action="/mis-negocios/ir-a-codigo">
              <input type="text" name="codigo" required placeholder="Código de tu tarjeta"
                     style="width:100%;box-sizing:border-box;padding:12px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.9rem;text-transform:uppercase;margin-bottom:10px;">
              <button type="submit" style="width:100%;background:${MARCA.oro};color:#fff;border:none;border-radius:9px;padding:12px;font-weight:700;font-size:0.9rem;cursor:pointer;">Activar tarjeta</button>
            </form>
          </div>
          ` : ""}
        </div>
      </body>
    </html>`;
}


// El link "¿Olvidaste tu clave?" que sale en el correo del login mágico —
// como ya se probó dueño del correo (así llegó hasta acá), el cambio se
// aplica directo, sin pedir una SEGUNDA confirmación por correo.
// Antes servía cualquier sesión abierta (y hasta la clave misma). Ahora hace
// falta un permiso aparte, que solo se entrega a quien ya probó que es dueño del
// correo: dura 2 horas y sirve una vez.
function generarTokenRestablecer(slug) {
  const tokens = leerTokensAccesoNegocio();
  const token = "clave_" + generarToken();
  tokens[huellaToken(token)] = { tipo: "restablecer", slug, expiraEl: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() };
  guardarTokensAccesoNegocio(tokens);
  return token;
}
function permisoRestablecer(slug, token) {
  if (typeof token !== "string" || !token) return false;
  const entrada = leerTokensAccesoNegocio()[huellaToken(token)];
  return !!(entrada && entrada.tipo === "restablecer" && entrada.slug === slug && new Date(entrada.expiraEl) > new Date());
}
app.get("/restablecer-clave/:slug", limitarIntentos(10, 15), (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  res.setHeader("Cache-Control", "no-store");
  if (!permisoRestablecer(slug, req.query.token)) {
    return res.status(401).send("Este link no es válido o ya expiró. Pide uno nuevo en /mis-negocios.");
  }

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Restablecer clave — ${escaparHtml(negocio.nombre)}</title>
        <style>
          ${ESTILO_BASE}
          .form-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:420px;
                     box-shadow:0 8px 24px rgba(11,61,44,0.06);}
          label{font-size:0.82rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin:14px 0 6px;}
          label:first-of-type{margin-top:0;}
          input{width:100%;padding:11px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:0.92rem;font-family:inherit;box-sizing:border-box;}
          button{margin-top:22px;width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;
                 padding:13px;font-size:0.95rem;font-weight:700;cursor:pointer;}
        </style>
      </head>
      <body>
        <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
        <div class="content">
          <div class="eyebrow">${escaparHtml(negocio.nombre)}</div>
          <h1 class="titulo-pagina">Elige tu nueva clave</h1>
          <div class="form-card">
            <form method="POST" action="/restablecer-clave/${slug}">
              <input type="hidden" name="token" value="${escaparHtml(req.query.token)}">
              <label>Nueva clave (mínimo 8 caracteres)</label>
              <input type="password" name="claveNueva" required minlength="8" autocomplete="new-password">
              <button type="submit">Guardar y entrar a mi panel</button>
            </form>
          </div>
        </div>
      </body>
    </html>
  `);
});

app.post("/restablecer-clave/:slug", limitarIntentos(10, 15), (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!permisoRestablecer(slug, req.body.token)) {
    return res.status(401).send("Este link no es válido o ya expiró. Pide uno nuevo en /mis-negocios.");
  }
  const claveNueva = (req.body.claveNueva || "").trim();
  if (claveNueva.length < 8 || claveFacil(slug, claveNueva)) {
    return res.status(400).send("La clave debe tener al menos 8 caracteres y no puede ser el código de tu tarjeta.");
  }

  const permisos = leerTokensAccesoNegocio();
  for (const k in permisos) if (permisos[k].slug === slug && permisos[k].tipo) delete permisos[k]; // el enlace usado y los cambios a medias
  guardarTokensAccesoNegocio(permisos);
  const { salt, hash } = hashClaveNegocio(claveNueva);
  guardarCambiosNegocio(slug, negocio, { claveAccesoHash: hash, claveAccesoSalt: salt, claveAcceso: undefined });
  cerrarSesionesNegocio(slug); // y cierra lo que estuviera abierto en otros equipos
  ponerCookieSesion(res, slug);
  registrarAuditoria(slug, negocio, "Restableció su clave desde el link de \"olvidé mi clave\"");

  res.redirect(302, `/mi-panel/${encodeURIComponent(slug)}`);
});

app.get("/mis-negocios/:token", (req, res) => {
  const tokens = leerTokens();
  const entrada = tokens[huellaToken(req.params.token)];
  if (!entrada) {
    return res.status(401).send("Este link no es válido o ya expiró. Solicita uno nuevo en /mis-negocios.");
  }

  // Expiración de 24 horas — un link mágico viejo ya no debe funcionar.
  const VEINTICUATRO_HORAS_MS = 24 * 60 * 60 * 1000;
  const antiguedad = Date.now() - new Date(entrada.creado).getTime();
  if (antiguedad > VEINTICUATRO_HORAS_MS) {
    delete tokens[huellaToken(req.params.token)];
    guardarTokens(tokens);
    return res.status(401).send(
      `Este link expiró (los links de acceso duran 24 horas por seguridad). ` +
      `<a href="/mis-negocios">Solicita uno nuevo aquí</a>.`
    );
  }

  res.send(renderizarPaginaNegocios(entrada.email));
});

// ---------- Entrar con Google (dueños y clientes) ----------
// Usa el cliente OAuth "Aplicación web" que el dueño de Tapin ya creó en Google
// Cloud: variables GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET en Render, con estas
// direcciones de regreso autorizadas:
//   https://tapincol.com/auth/google/callback
//   https://tapin.page/auth/google/callback
// Sin las dos variables el botón no aparece.
const LOGIN_GOOGLE = {
  id: process.env.GOOGLE_CLIENT_ID || "",
  secreto: process.env.GOOGLE_CLIENT_SECRET || "",
};
const googleListo = () => !!(LOGIN_GOOGLE.id && LOGIN_GOOGLE.secreto);
const DOMINIOS_GOOGLE = ["tapincol.com", "tapin.page"];
// La dirección de regreso debe ser una de las registradas en Google; nunca se
// arma con un Host cualquiera que mande el navegador.
function volverGoogle(req) {
  const host = String(req.get("host") || "").toLowerCase();
  let base;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) base = `http://${host}`;
  else if (DOMINIOS_GOOGLE.includes(host)) base = `https://${host}`;
  else base = process.env.TAPIN_URL || "https://tapincol.com";
  return base.replace(/\/+$/, "") + "/auth/google/callback";
}
const COOKIE_GOOGLE = "tapin_google";
const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

app.get("/auth/google", (req, res) => {
  if (!googleListo()) return res.redirect(302, "/mis-negocios");
  const para = req.query.para === "cliente" ? "cliente" : "dueno";
  const estado = b64url(crypto.randomBytes(24));
  const verificador = b64url(crypto.randomBytes(32));
  const reto = b64url(crypto.createHash("sha256").update(verificador).digest());
  const seguro = req.secure ? " Secure;" : "";
  res.setHeader("Set-Cookie", `${COOKIE_GOOGLE}=${estado}.${para}.${verificador}; HttpOnly;${seguro} Path=/auth/google; Max-Age=600; SameSite=Lax`);
  const p = new URLSearchParams({
    client_id: LOGIN_GOOGLE.id,
    redirect_uri: volverGoogle(req),
    response_type: "code",
    scope: "openid email profile",
    state: estado,
    code_challenge: reto,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  res.redirect(302, "https://accounts.google.com/o/oauth2/v2/auth?" + p.toString());
});

function paginaErrorGoogle(res, titulo, texto, volver = "/mis-negocios") {
  res.status(400).send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${titulo} — Tapin</title></head>
  <body style="margin:0;font-family:'DM Sans','Segoe UI',Arial,sans-serif;background:#FBF6E9;color:#12291D;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;">
  <div style="background:#fff;border:1px solid #E3E5DD;border-radius:18px;padding:32px 28px;max-width:420px;">
  <h1 style="font-size:1.3rem;margin:0 0 10px;color:#0D3B26;">${titulo}</h1><p style="color:#4F6B5C;line-height:1.55;margin:0 0 20px;">${texto}</p>
  <a href="${volver}" style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;padding:13px 20px;border-radius:12px;font-weight:700;">Volver a Entrar</a></div></body></html>`);
}

// Enlace de la versión anterior (/auth/google/iniciar?tipo=cliente|negocio).
app.get("/auth/google/iniciar", (req, res) =>
  res.redirect(302, "/auth/google?para=" + (req.query.tipo === "cliente" ? "cliente" : "dueno")));

app.get("/auth/google/callback", limitarIntentos(20, 15), async (req, res) => {
  const galleta = (leerCookies(req)[COOKIE_GOOGLE] || "").split(".");
  const seguro = req.secure ? " Secure;" : "";
  res.setHeader("Set-Cookie", `${COOKIE_GOOGLE}=; HttpOnly;${seguro} Path=/auth/google; Max-Age=0; SameSite=Lax`);
  const [estado, para, verificador] = galleta;
  const volverA = para === "cliente" ? "/mis-negocios#cliente" : "/mis-negocios";
  if (!googleListo()) return res.redirect(302, "/mis-negocios");
  if (req.query.error) return res.redirect(302, volverA); // la persona canceló en Google
  const code = String(req.query.code || "");
  if (!estado || !verificador || !code || typeof req.query.state !== "string" ||
      req.query.state.length !== estado.length ||
      !crypto.timingSafeEqual(Buffer.from(req.query.state), Buffer.from(estado))) {
    return paginaErrorGoogle(res, "No pudimos confirmar tu entrada", "Pasó mucho tiempo o se abrió en otra pestaña. Vuelve a tocar «Continuar con Google».", volverA);
  }

  let datos;
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: LOGIN_GOOGLE.id, client_secret: LOGIN_GOOGLE.secreto,
        redirect_uri: volverGoogle(req), grant_type: "authorization_code", code_verifier: verificador,
      }).toString(),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error("token " + r.status);
    const cuerpo = await r.json();
    // El id_token llega directo de Google por HTTPS, así que basta revisar sus datos.
    datos = JSON.parse(Buffer.from(String(cuerpo.id_token || "").split(".")[1] || "", "base64url").toString("utf8"));
  } catch (e) {
    console.error("Entrar con Google falló:", e.message);
    return paginaErrorGoogle(res, "Google no respondió", "Intenta de nuevo en un momento, o entra con tu clave.", volverA);
  }
  const ahora = Math.floor(Date.now() / 1000);
  const valido = datos && datos.aud === LOGIN_GOOGLE.id &&
    ["https://accounts.google.com", "accounts.google.com"].includes(datos.iss) &&
    Number(datos.exp) > ahora && datos.email_verified === true && typeof datos.email === "string";
  if (!valido) {
    return paginaErrorGoogle(res, "No pudimos confirmar tu cuenta de Google", "Tu correo de Google debe estar verificado. Intenta con otra cuenta o entra con tu clave.", volverA);
  }
  const email = datos.email.trim().toLowerCase();

  if (para === "cliente") {
    const clientes = leerClientes();
    let id = Object.keys(clientes).find((k) => (clientes[k].email || "") === email);
    if (!id) {
      id = generarToken();
      clientes[id] = {
        nombre: String(datos.name || email.split("@")[0]).slice(0, 80),
        email, salt: null, hash: null, google: true, correoConfirmado: true,
        favoritos: [], historial: [], creado: new Date().toISOString(),
      };
      guardarClientes(clientes);
    } else if (!clientes[id].correoConfirmado) {
      // Google prueba que el correo es de esta persona. Si la contraseña se puso
      // antes sin confirmar el correo, pudo ponerla otra persona: deja de servir.
      if (clientes[id].hash) cerrarSesionesCliente(id);
      Object.assign(clientes[id], { salt: null, hash: null, correoConfirmado: true });
      guardarClientes(clientes);
    }
    iniciarSesionCliente(res, id, true);
    res.append("Set-Cookie", `${COOKIE_GOOGLE}=; HttpOnly;${seguro} Path=/auth/google; Max-Age=0; SameSite=Lax`);
    return res.redirect(302, "/cuenta");
  }

  const todos = todosLosNegocios();
  const tiene = Object.keys(todos).some((s) => String(todos[s].email || "").trim().toLowerCase() === email);
  if (!tiene) {
    return paginaErrorGoogle(res, "No encontramos tu negocio",
      `Ningún negocio de Tapin está registrado con <b>${email.replace(/[<>&"]/g, "")}</b>. Entra con el nombre de tu negocio y tu clave, o escríbenos para cambiar el correo del negocio.`);
  }
  res.send(renderizarPaginaNegocios(email));
});

// ---------- Páginas de cliente: registro / login / cuenta ----------

// Página combinada de registro e inicio de sesión para clientes (personas normales).
app.get("/cliente", (req, res) => {
  const error = req.query.error;
  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Mi cuenta — Tapin</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.verdeOscuro};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:18px;padding:32px 30px;max-width:380px;width:100%;}
          .logo{text-align:center;margin-bottom:20px;}
          .tabs{display:flex;background:${MARCA.crema};border-radius:100px;padding:4px;margin-bottom:22px;}
          .tab{flex:1;text-align:center;padding:10px;border-radius:100px;font-size:0.85rem;font-weight:700;
               cursor:pointer;color:${MARCA.textoSuave};}
          .tab.activo{background:${MARCA.verde};color:#fff;}
          .panel{display:none;}
          .panel.activo{display:block;}
          input{width:100%;padding:13px;border:1px solid ${MARCA.borde};border-radius:10px;font-size:0.92rem;
                margin-bottom:12px;font-family:inherit;}
          .campo-clave{position:relative;}
          .campo-clave input{padding-right:44px;}
          .ver-clave{position:absolute;right:4px;top:4px;bottom:4px;width:36px;background:none;border:none;
                     cursor:pointer;color:${MARCA.textoSuave};padding:0;display:flex;align-items:center;justify-content:center;}
          .ver-clave:hover{color:${MARCA.texto};}
          button{width:100%;background:${MARCA.verde};color:#fff;border:none;padding:13px;border-radius:10px;
                 font-weight:700;font-size:0.92rem;cursor:pointer;}
          .error{background:#FBEFE9;color:${MARCA.rojo};padding:10px 14px;border-radius:8px;font-size:0.82rem;margin-bottom:14px;}
          h2{font-size:1.05rem;margin:0 0 4px;color:${MARCA.texto};}
          p{color:${MARCA.textoSuave};font-size:0.82rem;margin:0 0 18px;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 36)}</div>
          <div class="tabs">
            <div class="tab activo" id="tab-login" onclick="mostrar('login')">Iniciar sesión</div>
            <div class="tab" id="tab-registro" onclick="mostrar('registro')">Crear cuenta</div>
          </div>
          ${error ? `<div class="error">${error === "credenciales" ? "Correo o contraseña incorrectos." : error === "existe" ? "Ya existe una cuenta con ese correo." : error === "acepta" ? "Debes aceptar los Términos y la Política de Privacidad." : "Faltan datos."}</div>` : ""}

          <div class="panel activo" id="panel-login">
            <h2>Bienvenido de vuelta</h2>
            <p>Entra para ver tus favoritos y tu historial de reseñas.</p>
            <form method="POST" action="/cliente/login">
              <input type="email" name="email" required placeholder="Correo electrónico">
              <div class="campo-clave">
                <input type="password" id="clave-login" name="password" required placeholder="Contraseña">
                <button type="button" class="ver-clave" id="boton-clave-login" onclick="alternarClave('clave-login')">${ICONO_OJO_ABIERTO}</button>
              </div>
              <label style="display:flex;align-items:center;gap:8px;font-size:0.82rem;font-weight:400;margin:-6px 0 14px;cursor:pointer;">
                <input type="checkbox" name="recordar" value="si" checked style="width:auto;margin:0;">
                Mantener mi sesión iniciada
              </label>
              <button type="submit">Entrar</button>
            </form>
            <p style="margin-top:14px;"><a href="/cliente/recuperar" style="color:${MARCA.verdeOscuro};font-size:0.88rem;">¿Olvidaste tu contraseña?</a></p>
          </div>

          <div class="panel" id="panel-registro">
            <h2>Crea tu cuenta</h2>
            <p>Guarda tus negocios favoritos y lleva el registro de tus reseñas.</p>
            <form method="POST" action="/cliente/registro">
              <input type="text" name="nombre" required placeholder="Tu nombre">
              <input type="email" name="email" required placeholder="Correo electrónico">
              <div class="campo-clave">
                <input type="password" id="clave-registro" name="password" required minlength="8" placeholder="Contraseña (mínimo 8 caracteres)">
                <button type="button" class="ver-clave" id="boton-clave-registro" onclick="alternarClave('clave-registro')">${ICONO_OJO_ABIERTO}</button>
              </div>
              <label style="display:flex;gap:8px;align-items:flex-start;font-size:0.78rem;font-weight:400;margin:-2px 0 8px;text-align:left;"><input type="checkbox" name="acepto_terminos" value="si" required style="width:auto;margin:3px 0 0;"> <span>Acepto los <a href="/terminos" target="_blank" style="color:${MARCA.verdeOscuro};">Términos y Condiciones</a>.</span></label>
              <label style="display:flex;gap:8px;align-items:flex-start;font-size:0.78rem;font-weight:400;margin:0 0 12px;text-align:left;"><input type="checkbox" name="acepto_privacidad" value="si" required style="width:auto;margin:3px 0 0;"> <span>Acepto la <a href="/privacidad" target="_blank" style="color:${MARCA.verdeOscuro};">Política de Privacidad</a>.</span></label>
              <button type="submit">Crear cuenta</button>
            </form>
          </div>
        </div>
        <script>
          function mostrar(cual) {
            document.getElementById('tab-login').className = 'tab' + (cual === 'login' ? ' activo' : '');
            document.getElementById('tab-registro').className = 'tab' + (cual === 'registro' ? ' activo' : '');
            document.getElementById('panel-login').className = 'panel' + (cual === 'login' ? ' activo' : '');
            document.getElementById('panel-registro').className = 'panel' + (cual === 'registro' ? ' activo' : '');
          }
          if (location.hash === '#registro') mostrar('registro');
          function alternarClave(id) {
            const campo = document.getElementById(id);
            const boton = document.getElementById('boton-clave-' + id.replace('clave-', ''));
            const oculto = campo.type === 'password';
            campo.type = oculto ? 'text' : 'password';
            boton.innerHTML = oculto ? ${JSON.stringify(ICONO_OJO_CERRADO)} : ${JSON.stringify(ICONO_OJO_ABIERTO)};
          }
        </script>
      </body>
    </html>
  `);
});

app.post("/cliente/registro", limitarIntentos(10, 15), (req, res) => {
  const nombre = (req.body.nombre || "").trim();
  const email = (req.body.email || "").trim().toLowerCase();
  const password = req.body.password || "";
  if (!nombre || !email || password.length < 8) {
    return res.redirect("/cliente?error=faltan");
  }

  if (nombre.length > 80 || password.length > 200 || !CORREO_CLIENTE.test(email)) return res.redirect("/cliente?error=faltan");

  // La cuenta se crea cuando la persona confirma que el correo es suyo. La
  // respuesta es igual exista o no la cuenta, para no revelar quién está.
  if (req.body.acepto_terminos !== "si" || req.body.acepto_privacidad !== "si") {
    return res.redirect("/cliente?error=acepta#registro");
  }
  registrarConsentimiento({ email, origen: "registro-cliente", ip: req.ip });

  const existe = Object.values(leerClientes()).some((c) => c.email === email);
  const { salt, hash } = crearHashConSal(password);
  const link = pedirCorreoCliente(req, existe ? null : { tipo: "nueva", nombre, email, salt, hash }, email);
  if (link !== null) {
    enviarEmail(email, existe ? "Ya tienes cuenta en Tapin" : "Confirma tu cuenta de Tapin", correoCliente(existe
      ? `<p>Alguien quiso crear una cuenta con este correo, pero ya tienes una. Si fuiste tú, <a href="${req.protocol}://${req.get("host")}/cliente">entra aquí</a>. Si olvidaste tu contraseña, ahí mismo la puedes cambiar.</p>`
      : `<p>Hola, ${escaparHtml(nombre)}. Toca el botón para confirmar tu cuenta.</p>`, link, "Confirmar mi cuenta")).catch(() => {});
  }
  res.send(paginaRevisaCorreo(email, link));
});

const CORREO_CLIENTE = /^[^\s@<>"']{1,64}@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const CLIENTES_PENDIENTES_FILE = path.join(DATA_DIR, "clientes-pendientes.json");
function leerPendientesCliente() {
  const todos = leerJsonSeguro(CLIENTES_PENDIENTES_FILE, {});
  for (const k of Object.keys(todos)) if (!(new Date(todos[k].expiraEl) > new Date())) delete todos[k];
  return todos;
}
// Guarda el permiso y devuelve el enlace. Máximo 3 por correo (al día para crear
// cuenta, por hora para la contraseña): nadie puede llenarle el buzón a otro.
const correosCliente = new Map();
function pedirCorreoCliente(req, datos, email) {
  const ahora = Date.now();
  for (const [k, f] of correosCliente) if (f.hasta < ahora) correosCliente.delete(k);
  const cuenta = (datos && datos.tipo === "clave" ? "clave:" : "nueva:") + email;
  const f = correosCliente.get(cuenta) || { n: 0, hasta: ahora + (cuenta.startsWith("clave:") ? 1 : 24) * 60 * 60 * 1000 };
  if (f.n >= 3) return null;
  correosCliente.set(cuenta, { ...f, n: f.n + 1 });
  if (!datos) return "";
  const pendientes = leerPendientesCliente();
  const token = generarToken();
  pendientes[huellaToken(token)] = { ...datos, expiraEl: new Date(ahora + (datos.tipo === "nueva" ? 24 : 1) * 60 * 60 * 1000).toISOString() };
  escribirJsonSeguro(CLIENTES_PENDIENTES_FILE, pendientes);
  return `${req.protocol}://${req.get("host")}/cliente/${datos.tipo === "nueva" ? "confirmar" : "clave"}/${token}`;
}
function pendienteCliente(token, tipo) {
  const p = leerPendientesCliente()[huellaToken(String(token || ""))];
  return p && p.tipo === tipo ? p : null;
}
function gastarPendienteCliente(token) {
  const pendientes = leerPendientesCliente();
  delete pendientes[huellaToken(String(token))];
  escribirJsonSeguro(CLIENTES_PENDIENTES_FILE, pendientes);
}
const correoCliente = (texto, link, boton) => `<div style="font-family:-apple-system,Arial,sans-serif;max-width:440px;">${texto}${link ? `
  <a href="${link}" style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;padding:14px 24px;border-radius:10px;font-weight:700;margin:16px 0;">${boton}</a>` : ""}
  <p style="font-size:0.8rem;color:#888;">Si no fuiste tú, ignora este correo.</p></div>`;
const paginaRevisaCorreo = (email, link) => paginaRegistro("Revisa tu correo", `<div class="reg" style="text-align:center;">
  <h1 class="titulo-pagina">Revisa tu correo</h1><p>Te mandamos un mensaje a <b>${escaparHtml(email)}</b> con el siguiente paso.</p>
  <p class="nota">Si no lo ves, busca en "Spam" o "Promociones".</p>
  ${process.env.TAPIN_SOLO_PRUEBAS === "si" && link ? `<p class="nota"><b>Solo en pruebas</b> (aquí no se mandan correos): <a href="${escaparHtml(link)}">abrir el enlace del correo</a></p>` : ""}</div>`);
const enlaceClienteVencido = (res) => res.status(404).send(paginaRegistro("Enlace vencido", `<div class="reg" style="text-align:center;"><h1 class="titulo-pagina">Este enlace ya no sirve</h1><p>Puede que ya lo hayas usado o que haya vencido.</p><a class="boton" href="/cliente">Entrar o pedir otro</a></div>`));

// Confirmar pide la contraseña que se eligió: así, si otra persona registró tu
// correo, tocar el enlace por error no le abre una cuenta a tu nombre.
const formConfirmarCliente = (token, p, error) => paginaRegistro("Confirma tu cuenta", `<form class="reg" method="POST" action="/cliente/confirmar/${encodeURIComponent(token)}">
  <h1 class="titulo-pagina">Confirma tu cuenta</h1>${error ? `<p class="error">${escaparHtml(error)}</p>` : ""}
  <p>Vas a activar la cuenta de <b>${escaparHtml(p.email)}</b>.</p>
  <label for="clave">Escribe la contraseña que elegiste</label><input type="password" id="clave" name="password" required autocomplete="current-password">
  <button type="submit">Activar mi cuenta</button><p class="nota">Si tú no creaste esta cuenta, cierra esta página.</p></form>`);
app.get("/cliente/confirmar/:token", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const p = pendienteCliente(req.params.token, "nueva");
  if (!p) return enlaceClienteVencido(res);
  res.send(formConfirmarCliente(req.params.token, p));
});
app.post("/cliente/confirmar/:token", limitarIntentos(8, 15), (req, res) => {
  const p = pendienteCliente(req.params.token, "nueva");
  if (!p) return enlaceClienteVencido(res);
  if (!verificarPassword(String(req.body.password || ""), p.salt, p.hash)) return res.status(400).send(formConfirmarCliente(req.params.token, p, "Esa no es la contraseña que elegiste."));
  gastarPendienteCliente(req.params.token);
  const clientes = leerClientes();
  if (Object.values(clientes).some((c) => c.email === p.email)) return res.redirect(303, "/cliente");
  const clienteId = generarToken();
  clientes[clienteId] = { nombre: p.nombre, email: p.email, salt: p.salt, hash: p.hash, correoConfirmado: true, favoritos: [], historial: [], creado: new Date().toISOString() };
  guardarClientes(clientes);
  iniciarSesionCliente(res, clienteId);
  res.redirect(303, "/cuenta");
});

// Olvidé mi contraseña.
app.get("/cliente/recuperar", (req, res) => res.send(paginaRegistro("Recuperar contraseña", `<form class="reg" method="POST" action="/cliente/recuperar">
  <h1 class="titulo-pagina">Cambiar mi contraseña</h1><p>Escribe tu correo y te mandamos un enlace.</p>
  <label for="correo">Correo</label><input type="email" id="correo" name="email" required autocomplete="email">
  <button type="submit">Enviarme el enlace</button></form>`)));
app.post("/cliente/recuperar", limitarIntentos(5, 15), (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!CORREO_CLIENTE.test(email)) return res.redirect(303, "/cliente/recuperar");
  const entrada = Object.entries(leerClientes()).find(([, c]) => c.email === email);
  const link = entrada ? pedirCorreoCliente(req, { tipo: "clave", clienteId: entrada[0], email }, email) : "";
  if (link) enviarEmail(email, "Cambia tu contraseña de Tapin", correoCliente("<p>Toca el botón para elegir una contraseña nueva. El enlace sirve por 1 hora.</p>", link, "Cambiar mi contraseña")).catch(() => {});
  res.send(paginaRevisaCorreo(email, link)); // igual exista o no la cuenta
});
const formClaveCliente = (token, error) => paginaRegistro("Contraseña nueva", `<form class="reg" method="POST" action="/cliente/clave/${encodeURIComponent(token)}">
  <h1 class="titulo-pagina">Elige tu contraseña nueva</h1>${error ? `<p class="error">${escaparHtml(error)}</p>` : ""}
  <label for="nueva">Contraseña nueva (mínimo 8 caracteres)</label><input type="password" id="nueva" name="password" required minlength="8" maxlength="200" autocomplete="new-password">
  <button type="submit">Guardar y entrar</button></form>`);
app.get("/cliente/clave/:token", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!pendienteCliente(req.params.token, "clave")) return enlaceClienteVencido(res);
  res.send(formClaveCliente(req.params.token));
});
app.post("/cliente/clave/:token", limitarIntentos(8, 15), (req, res) => {
  const p = pendienteCliente(req.params.token, "clave");
  if (!p) return enlaceClienteVencido(res);
  const password = String(req.body.password || "");
  if (password.length < 8 || password.length > 200) return res.status(400).send(formClaveCliente(req.params.token, "Debe tener entre 8 y 200 caracteres."));
  gastarPendienteCliente(req.params.token);
  const clientes = leerClientes();
  if (!clientes[p.clienteId] || clientes[p.clienteId].email !== p.email) return enlaceClienteVencido(res);
  const { salt, hash } = crearHashConSal(password);
  Object.assign(clientes[p.clienteId], { salt, hash, correoConfirmado: true });
  guardarClientes(clientes);
  cerrarSesionesCliente(p.clienteId); // cierra lo que estuviera abierto en otros equipos
  iniciarSesionCliente(res, p.clienteId);
  res.redirect(303, "/cuenta");
});

// Borrar la cuenta y todo lo que tiene (Ley 1581).
app.post("/cuenta/borrar", limitarIntentos(10, 15), (req, res) => {
  const cliente = clienteActual(req);
  if (!cliente) return res.redirect(303, "/cliente");
  if (String(req.body.confirmar || "").trim().toUpperCase() !== "BORRAR") return res.status(400).send(paginaRegistro("Falta confirmar", `<div class="reg" style="text-align:center;"><h1 class="titulo-pagina">No se borró nada</h1><p>Para borrar tu cuenta tienes que escribir la palabra BORRAR.</p><a class="boton" href="/cuenta">Volver a mi cuenta</a></div>`));
  const clientes = leerClientes();
  delete clientes[cliente.id];
  guardarClientes(clientes);
  cerrarSesionesCliente(cliente.id);
  res.append("Set-Cookie", "tapin_sesion=; HttpOnly; Secure; Path=/; Max-Age=0; SameSite=Lax");
  res.send(paginaRegistro("Cuenta borrada", `<div class="reg" style="text-align:center;"><h1 class="titulo-pagina">Tu cuenta se borró</h1><p>Ya no guardamos tu nombre, tu correo, tus favoritos ni tu historial. Pueden quedar unos días en las copias de seguridad.</p><a class="boton" href="/">Ir al inicio</a></div>`));
});

app.post("/cliente/login", limitarIntentos(8, 15), (req, res) => {
  const email = (req.body.email || "").trim().toLowerCase();
  const password = req.body.password || "";
  const recordar = req.body.recordar === "si";
  if (negocioBloqueado("cliente:" + email)) return res.redirect("/cliente?error=credenciales");

  const clientes = leerClientes();
  const entrada = Object.entries(clientes).find(([, c]) => c.email === email);
  if (!entrada || !entrada[1].hash || !verificarPassword(password, entrada[1].salt, entrada[1].hash)) {
    if (entrada) anotarFalloClave("cliente:" + email, null); // 20 en una hora: 15 minutos de pausa
    return res.redirect("/cliente?error=credenciales");
  }

  iniciarSesionCliente(res, entrada[0], recordar);
  res.redirect("/cuenta");
});

// Cerrar sesión es un envío (POST) con el código anti-CSRF: un enlace o una
// imagen de otro sitio ya no puede cerrar la sesión del cliente.
app.post("/cliente/salir", (req, res) => {
  const cookies = leerCookies(req);
  if (cookies.tapin_sesion) {
    const sesiones = leerSesionesClientes();
    delete sesiones[huellaToken(cookies.tapin_sesion)];
    guardarSesionesClientes(sesiones);
  }
  res.setHeader("Set-Cookie", "tapin_sesion=; HttpOnly; Secure; Path=/; Max-Age=0; SameSite=Lax");
  res.redirect(303, "/");
});
// Enlaces viejos a /cliente/salir: muestran un botón para confirmar.
app.get("/cliente/salir", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cerrar sesión · Tapin</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:60px auto;padding:0 20px;color:#14261d;text-align:center"><h1 style="font-size:1.3rem">¿Cerrar tu sesión en Tapin?</h1><form method="POST" action="/cliente/salir"><button type="submit" style="background:#1F6E4E;color:#fff;border:0;border-radius:10px;padding:12px 22px;font-size:1rem;font-weight:700;cursor:pointer">Cerrar sesión</button></form><p><a href="/cuenta" style="color:#1F6E4E">Volver a mi cuenta</a></p></body></html>`);
});

// Panel del cliente: sus favoritos y su historial de reseñas.
app.get("/cuenta", (req, res) => {
  const cliente = clienteActual(req);
  if (!cliente) return res.redirect("/cliente");

  const todos = todosLosNegocios();
  const svgCategoria = (tipo, color) => {
    const trazos = {
      restaurante: '<path d="M6 2v8M4 2v4a2 2 0 004 0V2M6 10v10M16 2c-2 2-2 5-2 7 0 1.5 1 2 2 2s2-.5 2-2c0-2 0-5-2-7zM16 21v-8"/>',
      peluqueria: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.5 8.5L20 20M8.5 15.5L20 4"/>',
      tienda: '<path d="M4 8l1-5h14l1 5M4 8h16M4 8v11a1 1 0 001 1h14a1 1 0 001-1V8M9 12a3 3 0 006 0"/>',
      clinica: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M12 8v8M8 12h8"/>',
      otro: '<path d="M12 21s-7-6.5-7-11a7 7 0 0114 0c0 4.5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    };
    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.7"
                 stroke-linecap="round" stroke-linejoin="round">${trazos[tipo] || trazos.otro}</svg>`;
  };

  const favoritos = (cliente.favoritos || []).filter((slug) => todos[slug]);
  const historial = (cliente.historial || []).slice().reverse();
  const promedioDado = historial.length
    ? (historial.reduce((s, h) => s + h.valor, 0) / historial.length).toFixed(1)
    : null;

  // Idea 15: insignias simples — solo reconocimiento personal, sin competir con nadie.
  const negociosDistintos = new Set(historial.map((h) => h.slug || h.negocioNombre)).size;
  const insignias = [];
  if (historial.length >= 1) insignias.push({ texto: "Primera reseña", icono: "★" });
  if (historial.length >= 5) insignias.push({ texto: "5+ reseñas dejadas", icono: "★" });
  if (historial.length >= 20) insignias.push({ texto: "20+ reseñas dejadas", icono: "★" });
  if (favoritos.length >= 3) insignias.push({ texto: "3+ negocios favoritos", icono: "♥" });

  // Idea 24: favoritos donde hace tiempo no deja reseña (o nunca) — recordatorio suave.
  const HOY_MS = Date.now();
  const favoritosConAviso = favoritos.map((slug) => {
    const ultimaVisita = historial.find((h) => h.slug === slug);
    let diasSinVisitar = null;
    if (ultimaVisita && ultimaVisita.fechaISO) {
      diasSinVisitar = Math.floor((HOY_MS - new Date(ultimaVisita.fechaISO).getTime()) / 86400000);
    }
    return { slug, diasSinVisitar, nunca: !ultimaVisita };
  });

  // Idea 17: recomienda negocios de la misma categoría que tus favoritos, que todavía no tienes guardados.
  const categoriasFavoritas = new Set(favoritos.map((slug) => todos[slug].categoria).filter(Boolean));
  const recomendados = Object.keys(todos)
    .filter((slug) => !favoritos.includes(slug) && categoriasFavoritas.has(todos[slug].categoria))
    .slice(0, 3);


  const favoritosHtml = favoritos
    .map((slug) => {
      const n = todos[slug];
      const icono = svgCategoria(n.categoria, MARCA.verdeOscuro);
      const aviso = favoritosConAviso.find((f) => f.slug === slug);
      let textoAviso = "";
      if (aviso && aviso.nunca) textoAviso = "Todavía no lo has calificado";
      else if (aviso && aviso.diasSinVisitar !== null && aviso.diasSinVisitar >= 30) textoAviso = `Hace ${aviso.diasSinVisitar} días no lo calificas`;
      return `
        <div class="fav-card">
          <div class="fav-icono">${icono}</div>
          <div class="fav-info">
            <div class="fav-nombre">${escaparHtml(n.nombre)}</div>
            <div class="fav-cat">${escaparHtml(n.categoria || "negocio")} ${n.direccion ? "· " + escaparHtml(n.direccion) : ""}</div>
            ${textoAviso ? `<div class="fav-aviso">${textoAviso}</div>` : ""}
          </div>
          <div class="fav-acciones">
            <a href="#" onclick="compartir(${escaparHtml(JSON.stringify(String(n.nombre || "")))},${escaparHtml(JSON.stringify(String(n.googleUrl || "")))});return false;" title="Compartir">⤴</a>
            <a href="${urlSegura(n.googleUrl)}" target="_blank" rel="noopener" title="Ver en Google">↗</a>
            <a href="#" onclick="quitar(${escaparHtml(JSON.stringify(String(slug)))});return false;" class="quitar" title="Quitar de favoritos">✕</a>
          </div>
        </div>`;
    }).join("");

  const recomendadosHtml = recomendados
    .map((slug) => {
      const n = todos[slug];
      return `<div class="reco-card">
        <div class="reco-nombre">${escaparHtml(n.nombre)}</div>
        <div class="reco-cat">${escaparHtml(n.categoria || "negocio")}</div>
        <a href="/descubre">Ver en el mapa →</a>
      </div>`;
    }).join("");

  const insigniasHtml = insignias
    .map((ins) => `<div class="insignia"><span>${ins.icono}</span>${ins.texto}</div>`)
    .join("");

  // Idea 9: mini-mapa — solo los favoritos que tengan ubicación configurada.
  const favoritosConMapa = favoritos
    .filter((slug) => todos[slug].lat != null && todos[slug].lng != null)
    .map((slug) => ({ nombre: todos[slug].nombre, lat: todos[slug].lat, lng: todos[slug].lng }));

  // Idea 25: lista de favoritos compartible públicamente (opt-in).
  const compartirActivo = !!cliente.compartirFavoritos;



  const historialHtml = historial
    .map((h, i) => {
      const color = h.valor >= 4 ? MARCA.verde : h.valor === 3 ? MARCA.oro : MARCA.rojo;
      const indiceOriginal = historial.length - 1 - i; // historial ya está invertido; esto lo devuelve al índice real
      return `
        <div class="linea-item" data-nombre="${escaparHtml(String(h.negocioNombre || "").toLowerCase())}">
          <div class="linea-punto" style="background:${color};"></div>
          <div class="linea-contenido">
            <div class="linea-top">
              <b>${escaparHtml(h.negocioNombre || "")}</b>
              <span class="linea-estrellas" style="color:${MARCA.oro};">${"★".repeat(h.valor)}${"☆".repeat(5 - h.valor)}</span>
            </div>
            <div class="linea-fecha">${escaparHtml(h.fecha || "")}
              <a href="#" onclick="borrarHistorial(${indiceOriginal});return false;" style="color:${MARCA.rojo};font-weight:600;margin-left:8px;">Borrar</a>
            </div>
          </div>
        </div>`;
    }).join("");

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Mi cuenta — Tapin</title>
        <style>
          ${ESTILO_BASE}
          .content{max-width:640px;}
          .hero-cuenta{background:linear-gradient(135deg, ${MARCA.verdeOscuro} 0%, #0F5132 100%);
                       border-radius:20px;padding:32px 28px;color:#fff;margin-bottom:28px;position:relative;overflow:hidden;}
          .hero-cuenta::before{content:"";position:absolute;top:-40%;right:-15%;width:220px;height:220px;
                                border-radius:50%;background:radial-gradient(circle, rgba(201,162,75,0.35), transparent 70%);}
          .hero-saludo{font-size:1.5rem;font-weight:800;position:relative;}
          .hero-email{color:#CFE3D8;font-size:0.85rem;margin-top:2px;position:relative;}
          .hero-stats{display:flex;gap:12px;margin-top:22px;position:relative;flex-wrap:wrap;}
          .hero-stat{background:rgba(255,255,255,0.12);border-radius:14px;padding:12px 16px;flex:1;min-width:96px;}
          .hero-stat-num{font-size:1.4rem;font-weight:800;}
          .hero-stat-lbl{font-size:0.66rem;color:#CFE3D8;text-transform:uppercase;letter-spacing:0.04em;margin-top:2px;}

          .seccion-titulo{font-size:1.05rem;font-weight:800;margin:32px 0 14px;color:${MARCA.texto};
                           display:flex;align-items:center;gap:8px;}

          .fav-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:16px;
                    display:flex;align-items:center;gap:14px;margin-bottom:10px;transition:box-shadow .15s,transform .15s;}
          .fav-card:hover{box-shadow:0 6px 18px rgba(11,61,44,0.08);transform:translateY(-1px);}
          .fav-icono{width:42px;height:42px;border-radius:11px;background:${MARCA.verdeClaro};display:flex;
                     align-items:center;justify-content:center;font-size:1.2rem;flex-shrink:0;}
          .fav-info{flex:1;min-width:0;}
          .fav-nombre{font-weight:700;font-size:0.95rem;}
          .fav-cat{color:${MARCA.textoSuave};font-size:0.78rem;text-transform:capitalize;}
          .fav-acciones{display:flex;gap:6px;flex-shrink:0;}
          .fav-acciones a{width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;
                          text-decoration:none;font-size:0.9rem;background:${MARCA.crema};color:${MARCA.texto};}
          .fav-acciones .quitar{color:${MARCA.rojo};}
          .fav-acciones a:hover{background:${MARCA.verdeClaro};}

          .linea{position:relative;padding-left:6px;}
          .linea-item{position:relative;padding:0 0 20px 26px;}
          .linea-item::before{content:"";position:absolute;left:5px;top:14px;bottom:-6px;width:1.5px;background:${MARCA.borde};}
          .linea-item:last-child::before{display:none;}
          .linea-punto{position:absolute;left:0;top:3px;width:11px;height:11px;border-radius:50%;box-shadow:0 0 0 3px #fff;}
          .linea-contenido{background:#fff;border:1px solid ${MARCA.borde};border-radius:12px;padding:12px 16px;}
          .linea-top{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;}
          .linea-estrellas{font-size:0.85rem;white-space:nowrap;}
          .linea-fecha{color:${MARCA.textoSuave};font-size:0.74rem;margin-top:2px;}

          .vacio-msg{color:${MARCA.textoSuave};font-size:0.86rem;background:#fff;padding:26px 22px;border-radius:14px;
                     border:1.5px dashed ${MARCA.borde};text-align:center;}
          .vacio-msg .vacio-icono{font-size:1.8rem;margin-bottom:8px;display:block;}
          .vacio-msg a{color:${MARCA.verde};font-weight:700;}

          .fid-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px;}
          .fid-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:16px;
                    cursor:pointer;transition:border-color .15s,box-shadow .15s;}
          .fid-card:hover{box-shadow:0 4px 16px rgba(11,61,44,0.07);}
          .fid-card.fid-lista{border-color:${MARCA.oro};border-width:1.5px;}
          .fid-fila{display:flex;align-items:center;gap:14px;}
          .fid-anillo-wrap{position:relative;width:56px;height:56px;flex-shrink:0;}
          .fid-anillo-centro{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:1.1rem;}
          .fid-info{min-width:0;flex:1;}
          .fid-nombre{font-weight:700;font-size:0.9rem;color:${MARCA.texto};}
          .fid-progreso{font-size:0.74rem;color:${MARCA.textoSuave};margin-top:1px;}
          .fid-estado{font-size:0.72rem;color:${MARCA.verdeOscuro};font-weight:600;margin-top:4px;}
          .fid-estado-listo{color:#8A6300;}
          .fid-flecha{color:${MARCA.textoSuave};font-size:0.9rem;transition:transform .2s;flex-shrink:0;}
          .fid-card.abierta .fid-flecha{transform:rotate(180deg);}
          .fid-detalle{max-height:0;overflow:hidden;transition:max-height .25s ease;}
          .fid-card.abierta .fid-detalle{max-height:120px;margin-top:14px;padding-top:14px;border-top:1px solid ${MARCA.borde};}
          .fid-detalle-linea{display:flex;justify-content:space-between;font-size:0.78rem;color:${MARCA.textoSuave};padding:3px 0;}
          .fid-detalle-linea b{color:${MARCA.texto};}
          .fid-detalle-nota{font-size:0.74rem;color:#8A6300;margin-top:8px;font-weight:600;}

          .top-acciones{display:flex;justify-content:flex-end;gap:8px;margin-bottom:10px;}
          .icono-toggle{width:34px;height:34px;border-radius:50%;background:#fff;border:1px solid ${MARCA.borde};
                        display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:0.95rem;}

          .insignias-fila{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:26px;}
          .insignia{background:#fff;border:1px solid ${MARCA.borde};border-radius:100px;padding:6px 14px;
                    font-size:0.76rem;font-weight:600;color:${MARCA.texto};display:flex;align-items:center;gap:6px;}
          .insignia span{color:${MARCA.oro};}

          .fav-aviso{font-size:0.7rem;color:${MARCA.oro};font-weight:600;margin-top:3px;}

          .buscar-caja{margin-bottom:14px;}
          .buscar-caja input{width:100%;box-sizing:border-box;padding:10px 14px;border:1px solid ${MARCA.borde};
                              border-radius:10px;font-size:0.85rem;}

          .reco-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin-bottom:26px;}
          .reco-card{background:#fff;border:1px dashed ${MARCA.borde};border-radius:12px;padding:14px;}
          .reco-nombre{font-weight:700;font-size:0.85rem;}
          .reco-cat{color:${MARCA.textoSuave};font-size:0.72rem;text-transform:capitalize;margin-bottom:6px;}
          .reco-card a{font-size:0.76rem;color:${MARCA.verde};font-weight:700;text-decoration:none;}

          #mini-mapa{height:180px;border-radius:14px;margin-bottom:26px;border:1px solid ${MARCA.borde};}

          .compartir-caja{background:#fff;border:1px solid ${MARCA.borde};border-radius:12px;padding:16px;
                          margin-bottom:26px;font-size:0.82rem;}
          .compartir-caja label{display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;}
          .compartir-caja input{width:auto;}
          .compartir-link{margin-top:8px;font-size:0.78rem;color:${MARCA.verde};word-break:break-all;}

          /* Idea 18: modo oscuro — solo afecta esta página, no el resto del sitio. */
          body.modo-oscuro{background:#15201B;}
          body.modo-oscuro .hero-cuenta{background:linear-gradient(135deg,#0A2A1E,#0F3325);}
          body.modo-oscuro .seccion-titulo{color:#E9EDE9;}
          body.modo-oscuro .fav-card, body.modo-oscuro .fid-card, body.modo-oscuro .linea-contenido,
          body.modo-oscuro .reco-card, body.modo-oscuro .compartir-caja, body.modo-oscuro .insignia,
          body.modo-oscuro .icono-toggle, body.modo-oscuro .vacio-msg, body.modo-oscuro .buscar-caja input{
            background:#1E2B24;border-color:#324137;color:#D8E0DA;}
          body.modo-oscuro .fav-nombre, body.modo-oscuro .fid-nombre, body.modo-oscuro .linea-top b,
          body.modo-oscuro .reco-nombre{color:#F2F5F2;}
          body.modo-oscuro .hero-stat{background:rgba(255,255,255,0.08);}

          /* Idea 26: accesibilidad — texto más grande y más contraste. */
          body.accesible{font-size:112%;}
          body.accesible .fav-cat, body.accesible .linea-fecha, body.accesible .fid-progreso{color:${MARCA.texto} !important;}
        </style>
      </head>
      <body id="body-cuenta">
        <div class="topbar">
          <div>${logoSvg("#FFFFFF", 30)}</div>
          <form method="POST" action="/cliente/salir" style="margin:0"><button type="submit" class="back" style="background:none;border:0;padding:0;cursor:pointer;font-family:inherit">Cerrar sesión</button></form>
        </div>
        <div class="content">
          <div class="top-acciones">
            <div class="icono-toggle" id="btn-oscuro" onclick="alternarOscuro()" title="Modo oscuro">◐</div>
            <div class="icono-toggle" id="btn-accesible" onclick="alternarAccesible()" title="Texto más grande">A+</div>
          </div>

          <div class="hero-cuenta">
            <div class="hero-saludo">Hola, ${escaparHtml(cliente.nombre.split(" ")[0])}</div>
            <div class="hero-email">${escaparHtml(cliente.email)}</div>
            <div class="hero-stats">
              <div class="hero-stat"><div class="hero-stat-num">${favoritos.length}</div><div class="hero-stat-lbl">Favoritos</div></div>
              <div class="hero-stat"><div class="hero-stat-num">${historial.length}</div><div class="hero-stat-lbl">Reseñas</div></div>
              ${promedioDado ? `<div class="hero-stat"><div class="hero-stat-num">${promedioDado}★</div><div class="hero-stat-lbl">Promedio dado</div></div>` : ""}
            </div>
          </div>

          ${insigniasHtml ? `<div class="insignias-fila">${insigniasHtml}</div>` : ""}

          <div class="seccion-titulo">Tus negocios favoritos</div>
          ${favoritosConMapa.length > 0 ? `<div id="mini-mapa"></div>` : ""}
          ${favoritosHtml || `<div class="vacio-msg">Todavía no has guardado ningún negocio.<br><a href="/descubre">Explora el mapa de negocios →</a></div>`}

          ${recomendadosHtml ? `
          <div class="seccion-titulo">Basado en tus favoritos</div>
          <div class="reco-grid">${recomendadosHtml}</div>
          ` : ""}

          ${favoritos.length > 0 ? `
          <div class="compartir-caja">
            <label><input type="checkbox" id="check-compartir" ${compartirActivo ? "checked" : ""} onchange="alternarCompartir(this.checked)"> Hacer pública mi lista de favoritos (link para compartir)</label>
            ${compartirActivo ? `<div class="compartir-link">${req.protocol}://${req.get("host")}/perfil/${cliente.id}</div>` : ""}
          </div>
          ` : ""}

          <div class="seccion-titulo">Tu historial de reseñas</div>
          ${historial.length ? `
          <div class="buscar-caja"><input type="text" id="buscar-historial" placeholder="Buscar en tu historial..." oninput="filtrarHistorial(this.value)"></div>
          <div class="linea" id="lista-historial">${historialHtml}</div>
          ` : `<div class="vacio-msg">Todavía no has calificado ningún negocio con Tapin.</div>`}
          <details style="margin-top:28px;font-size:0.85rem;color:${MARCA.textoSuave};">
            <summary style="cursor:pointer;">Borrar mi cuenta</summary>
            <form method="POST" action="/cuenta/borrar" style="margin-top:12px;">
              <p>Se borran tu nombre, tu correo, tus favoritos y tu historial. No se puede deshacer. Los puntos de cada negocio van aparte, con tu celular.</p>
              <label>Escribe BORRAR para confirmar<br><input type="text" name="confirmar" required autocomplete="off" style="margin:8px 0;padding:10px;border:1px solid ${MARCA.borde};border-radius:9px;font:inherit;"></label><br>
              <button type="submit" style="background:${MARCA.rojo};color:#fff;border:0;border-radius:9px;padding:10px 18px;font:inherit;font-weight:700;cursor:pointer;">Borrar mi cuenta</button>
            </form>
          </details>
        </div>
        <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H" crossorigin="anonymous" />
        <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH" crossorigin="anonymous"></script>
        <script>
          async function quitar(slug) {
            await fetch('/favoritos/' + slug + '/quitar', { method: 'POST' });
            location.reload();
          }
          function alternarFid(i) {
            document.getElementById('fid-detalle-' + i).parentElement.classList.toggle('abierta');
          }

          // Idea 7: borrar una entrada de tu historial personal.
          async function borrarHistorial(i) {
            if (!confirm('¿Borrar esta reseña de tu historial? Esto no borra tu reseña real en Google, solo tu registro en Tapin.')) return;
            await fetch('/historial/' + i + '/borrar', { method: 'POST' });
            location.reload();
          }

          // Idea 6: buscar dentro de tu historial, sin recargar la página.
          function filtrarHistorial(texto) {
            const t = texto.toLowerCase();
            document.querySelectorAll('#lista-historial .linea-item').forEach((el) => {
              el.style.display = el.dataset.nombre.includes(t) ? '' : 'none';
            });
          }

          // Idea 10: compartir un favorito (usa el share nativo del celular si existe).
          function compartir(nombre, url) {
            if (navigator.share) {
              navigator.share({ title: nombre, text: 'Mira este lugar en Tapin: ' + nombre, url: url });
            } else {
              navigator.clipboard.writeText(url);
              alert('Link copiado — pégalo donde quieras compartirlo.');
            }
          }

          // Idea 25: activar/desactivar la lista pública de favoritos.
          async function alternarCompartir(activo) {
            await fetch('/cuenta/compartir-favoritos', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ activo }),
            });
            location.reload();
          }

          // Idea 18: modo oscuro, guardado en este mismo navegador.
          function alternarOscuro() {
            document.body.classList.toggle('modo-oscuro');
            localStorage.setItem('tapin_oscuro', document.body.classList.contains('modo-oscuro') ? '1' : '0');
          }
          if (localStorage.getItem('tapin_oscuro') === '1') document.body.classList.add('modo-oscuro');

          // Idea 26: accesibilidad — texto más grande, guardado en este navegador.
          function alternarAccesible() {
            document.body.classList.toggle('accesible');
            localStorage.setItem('tapin_accesible', document.body.classList.contains('accesible') ? '1' : '0');
          }
          if (localStorage.getItem('tapin_accesible') === '1') document.body.classList.add('accesible');

          // Idea 9: mini-mapa de tus favoritos con ubicación configurada.
          const favoritosMapa = ${JSON.stringify(favoritosConMapa).replace(/</g, "\\u003c")};
          if (favoritosMapa.length > 0) {
            const centro = favoritosMapa[0];
            const mm = L.map('mini-mapa', { zoomControl: false, dragging: true, scrollWheelZoom: false })
              .setView([centro.lat, centro.lng], 12);
            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(mm);
            favoritosMapa.forEach((p) => L.marker([p.lat, p.lng]).addTo(mm).bindPopup(document.createTextNode(String(p.nombre))));
          }
        </script>
      </body>
    </html>
  `);
});

// Idea 7: borra una entrada de TU historial personal en Tapin (el registro
// interno que ves en tu cuenta) — no borra ni modifica la reseña real que
// quedó publicada en Google, eso Tapin no lo puede tocar.
app.post("/historial/:i/borrar", (req, res) => {
  const cliente = clienteActual(req);
  if (!cliente) return res.status(401).json({ ok: false });
  const i = parseInt(req.params.i, 10);
  const clientes = leerClientes();
  if (clientes[cliente.id] && clientes[cliente.id].historial && clientes[cliente.id].historial[i]) {
    clientes[cliente.id].historial.splice(i, 1);
    guardarClientes(clientes);
  }
  res.json({ ok: true });
});

// Idea 25: activa o desactiva que tu lista de favoritos sea visible en un link público.
app.post("/cuenta/compartir-favoritos", (req, res) => {
  const cliente = clienteActual(req);
  if (!cliente) return res.status(401).json({ ok: false });
  const clientes = leerClientes();
  if (clientes[cliente.id]) {
    clientes[cliente.id].compartirFavoritos = !!req.body.activo;
    guardarClientes(clientes);
  }
  res.json({ ok: true });
});

// Página pública (solo si el cliente activó "compartir mi lista") con sus
// favoritos — para mandarle el link a un amigo.
app.get("/perfil/:clienteId", (req, res) => {
  const clientes = leerClientes();
  const cliente = clientes[req.params.clienteId];
  if (!cliente || !cliente.compartirFavoritos) {
    return res.status(404).send("Este perfil no existe o no está compartido públicamente.");
  }
  const todos = todosLosNegocios();
  const favoritos = (cliente.favoritos || []).filter((slug) => todos[slug]);

  const filas = favoritos
    .map((slug) => {
      const n = todos[slug];
      return `<div class="fav-card">
        <div class="fav-info">
          <div class="fav-nombre">${escaparHtml(n.nombre)}</div>
          <div class="fav-cat">${escaparHtml(n.categoria || "negocio")} ${n.direccion ? "· " + escaparHtml(n.direccion) : ""}</div>
        </div>
        <a href="${urlSegura(n.googleUrl)}" target="_blank" rel="noopener" style="color:${MARCA.verde};font-weight:700;font-size:0.8rem;">Ver en Google →</a>
      </div>`;
    }).join("");

  res.send(`
    <html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Favoritos de ${escaparHtml(cliente.nombre.split(" ")[0])} — Tapin</title>
    <style>
      ${ESTILO_BASE}
      .fav-card{background:#fff;border:1px solid ${MARCA.borde};border-radius:14px;padding:16px;
                display:flex;justify-content:space-between;align-items:center;gap:14px;margin-bottom:10px;}
      .fav-nombre{font-weight:700;font-size:0.95rem;}
      .fav-cat{color:${MARCA.textoSuave};font-size:0.78rem;text-transform:capitalize;}
    </style></head>
    <body>
      <div class="topbar"><div>${logoSvg("#FFFFFF", 30)}</div></div>
      <div class="content">
        <div class="eyebrow">Lista pública</div>
        <h1 class="titulo-pagina">Favoritos de ${escaparHtml(cliente.nombre.split(" ")[0])}</h1>
        <div class="subtitulo">Negocios recomendados en Tapin</div>
        ${filas || "<p>Todavía no tiene negocios favoritos guardados.</p>"}
      </div>
    </body></html>
  `);
});

// Guarda o quita un negocio de favoritos — requiere sesión de cliente.
app.post("/favoritos/:slug/guardar", (req, res) => {
  const cliente = clienteActual(req);
  if (!cliente) return res.status(401).json({ ok: false, motivo: "No has iniciado sesión." });

  const clientes = leerClientes();
  if (!clientes[cliente.id].favoritos) clientes[cliente.id].favoritos = [];
  if (!clientes[cliente.id].favoritos.includes(req.params.slug)) {
    clientes[cliente.id].favoritos.push(req.params.slug);
    guardarClientes(clientes);
  }
  res.json({ ok: true });
});

app.post("/favoritos/:slug/quitar", (req, res) => {
  const cliente = clienteActual(req);
  if (!cliente) return res.status(401).json({ ok: false, motivo: "No has iniciado sesión." });

  const clientes = leerClientes();
  clientes[cliente.id].favoritos = (clientes[cliente.id].favoritos || []).filter((s) => s !== req.params.slug);
  guardarClientes(clientes);
  res.json({ ok: true });
});


// algo falla (antes era difícil saber por qué un correo no llegaba). Bórrala o
// no la uses en producción si te preocupa que alguien la descubra — está protegida
// con ADMIN_KEY de todas formas.
// Visítalo así: https://tu-dominio.com/test-email?key=TU_CLAVE&to=tu@correo.com
app.get("/test-email", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.status(401).send("No autorizado. Agrega ?key=TU_CLAVE a la URL.");
  }
  const destino = req.query.to;
  if (!destino) return res.status(400).send("Agrega &to=tu@correo.com a la URL.");

  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    return res.status(400).send(
      "Faltan las variables de entorno EMAIL_USER y/o EMAIL_PASS en Render. " +
      "Ve a tu servicio en Render → Environment → agrégalas, y vuelve a intentar."
    );
  }

  const resultado = await enviarEmail(
    destino,
    "Correo de prueba — Tapin",
    `<p>Si ves esto, el envío de correos está funcionando correctamente.</p>
     <p style="color:#888;font-size:0.85rem;">Enviado desde /test-email el ${new Date().toLocaleString("es-CO")}</p>`
  );

  if (resultado.ok) {
    res.send(`Correo enviado a ${escaparHtml(destino)}. Revisa la bandeja de entrada (y spam).`);
  } else {
    res.status(500).send(`❌ Falló el envío. Motivo exacto: ${escaparHtml(resultado.motivo)}`);
  }
});

app.get("/", (req, res) => {
  res.send(`<!doctype html>
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Tapin — Pedidos desde el celular para cualquier negocio</title>
        <meta name="description" content="Tapin ayuda a restaurantes, tiendas, hoteles y otros negocios en Colombia a mostrar su menú o catálogo, recibir pedidos desde el celular y conseguir más reseñas en Google.">
        <meta name="google-site-verification" content="H7LUjIzom1urhBIS-T8yWBsUl1T2-o6NBbVAiEZf-Nw" />
        <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%230d432b'/%3E%3Ctext x='32' y='46' text-anchor='middle' font-family='Arial,sans-serif' font-size='42' font-weight='700' fill='%23fbf6e9'%3ET%3C/text%3E%3C/svg%3E">
        <meta property="og:title" content="Tapin — Pedidos desde el celular para cualquier negocio">
        <meta property="og:description" content="Tapin ayuda a restaurantes, tiendas, hoteles y otros negocios en Colombia a mostrar su menú o catálogo, recibir pedidos desde el celular y conseguir más reseñas en Google.">
        <meta property="og:type" content="website">
        <meta property="og:url" content="https://tapincol.com">
        <meta property="og:locale" content="es_CO">
        <meta property="og:site_name" content="Tapin">
        <meta property="og:image" content="https://tapincol.com/img/compartir.png">
        <meta property="og:image:width" content="1200">
        <meta property="og:image:height" content="630">
        <meta property="og:image:alt" content="Tapin: tus clientes piden desde su celular">
        <meta name="twitter:card" content="summary_large_image">
        <meta name="twitter:image" content="https://tapincol.com/img/compartir.png">
        <meta name="twitter:title" content="Tapin — Pedidos desde el celular para cualquier negocio">
        <meta name="twitter:description" content="Muestra tu menú o catálogo, recibe pedidos desde el celular y consigue más reseñas en Google.">
        <link rel="canonical" href="https://tapincol.com">
        <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Playfair+Display:ital,wght@0,600;0,700;1,600;1,700&display=swap" rel="stylesheet">
        <style>
          *{box-sizing:border-box;}
          :root{--ink:#062e1e;--verde:#0d432b;--verde2:#146542;--crema:#fbf6e9;--papel:#fffefd;--banda:#e8efe6;--suave:#50695b;--linea:#d9d8c8;--oro:#e8a623;--enlace:#0d432b;}
          html.tapin-dark{--ink:#f4faf6;--crema:#071f16;--papel:#123a29;--banda:#0d2f21;--suave:#c2d1c7;--linea:#3f6a54;--enlace:#ffdc7a;}
          html{scroll-behavior:smooth;}
          body{font-family:'DM Sans','Segoe UI',sans-serif;font-size:1.0625rem;line-height:1.6;background:var(--crema);color:var(--ink);margin:0;}
          a{color:inherit;}
          h1,h2{font-family:'Playfair Display',Georgia,serif;letter-spacing:-.02em;font-variant-numeric:lining-nums;text-wrap:balance;margin:0;}
          h2{font-size:clamp(1.95rem,3.4vw,2.75rem);line-height:1.12;}
          h3{font-size:1.25rem;line-height:1.3;margin:0 0 6px;}
          :is(a,summary):focus-visible{outline:3px solid var(--oro);outline-offset:3px;}
          .ancho{max-width:1120px;margin:0 auto;}
          .seccion-p{padding:88px 24px;scroll-margin-top:60px;}
          .bajada{color:var(--suave);font-size:1.15rem;max-width:56ch;margin:12px 0 0;}
          .boton{display:inline-block;border-radius:999px;padding:16px 30px;font-weight:700;font-size:1.05rem;line-height:1.3;text-decoration:none;text-align:center;}
          .boton.oro,html.tapin-dark body .boton.oro{background:var(--oro);color:#062e1e!important;}
          .boton.oro:hover{background:#f3b840;}
          .boton.linea{border:1.5px solid currentColor;color:var(--enlace);}

          .site-header{height:72px;border-bottom:1px solid var(--linea);display:flex;align-items:center;justify-content:space-between;padding:0 max(24px,calc((100vw - 1120px)/2));background:var(--crema);position:sticky;top:0;z-index:10;}
          html.tapin-dark body .site-header{background:#0b2a1d!important;border:0!important;border-bottom:1px solid var(--linea)!important;box-shadow:none;}
          .site-brand{display:flex;align-items:center;}
          .site-nav{display:flex;gap:30px;align-items:center;}
          .site-nav a{text-decoration:none;font-weight:500;color:var(--ink);font-size:1rem;}
          .site-nav .entrar{font-weight:700;display:inline-flex;align-items:center;gap:7px;border:2px solid currentColor;border-radius:999px;padding:9px 18px;white-space:nowrap;}
          .site-nav .entrar:hover{background:var(--banda);}
          .portada .ya{margin:22px 0 0;font-size:1.08rem;}
          .portada .ya a,html.tapin-dark body .portada .ya a{color:#fff;font-weight:700;text-underline-offset:4px;display:inline-block;padding:6px 0;}
          .site-nav .probar{background:var(--verde2);color:#fff;border-radius:999px;padding:11px 20px;font-weight:700;}

          .portada{background:#0d432b;color:#fff;padding:76px 24px 64px;text-align:center;}
          html.tapin-dark .portada{background:#0f4a30;}
          .portada h1{font-size:clamp(2.2rem,5vw,3.9rem);line-height:1.1;margin:0 auto;}
          .portada h1 span{display:block;text-wrap:balance;}
          html.tapin-dark body .portada :is(h1,p){color:#fff!important;}
          .portada .bajo{font-size:1.2rem;color:#e3efe8;max-width:52ch;margin:20px auto 30px;}
          .portada .sin{font-size:1rem;color:#cfe3d8;margin:16px 0 0;}
          .heroe{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:56px;align-items:center;text-align:left;}
          .portada .heroe h1{font-size:clamp(2.1rem,4.300vw,3.6rem);margin:0;}
          .portada .heroe .bajo{margin:20px 0 28px;}
          .escena{position:relative;min-height:430px;}
          .cel{position:absolute;left:0;top:0;width:258px;background:#fbf6e9;color:#062e1e;border:8px solid #062e1e;border-radius:34px;overflow:hidden;font-size:.92rem;line-height:1.35;}
          .cel-c{background:#146542;color:#fff;padding:20px 16px 14px;} .cel-c small{display:block;color:#cfe3d8;} .cel-c b{font:700 1.35rem/1.2 'Playfair Display',Georgia,serif;}
          .cel-p{display:flex;justify-content:space-between;align-items:center;gap:8px;margin:10px 10px 0;padding:11px 12px;border-radius:14px;background:#fff;}
          .cel-p b{display:block;} .cel-p em{display:block;font-style:normal;color:#50695b;}
          .cel-p i{font-style:normal;font-weight:700;min-width:32px;height:32px;border-radius:50%;display:grid;place-items:center;background:#0d432b;color:#fff;flex:none;} .cel-p .mas{background:none;color:#0d432b;border:1.5px solid #0d432b;}
          .cel-b{display:flex;justify-content:space-between;margin:14px 10px 12px;padding:14px 16px;border-radius:14px;background:#0d432b;color:#fff;font-weight:700;}
          .com{position:absolute;right:0;bottom:0;width:272px;background:#fff;color:#062e1e;border-radius:16px;overflow:hidden;box-shadow:0 18px 40px rgba(2,24,14,.45);}
          .com-t{height:7px;background:#e8efe6;} .com-t i{display:block;height:100%;width:6%;background:#146542;}
          .com-c{display:flex;justify-content:space-between;padding:12px 16px 10px;border-bottom:1px solid #d9d8c8;color:#50695b;line-height:1.3;} .com-c b{display:block;font-size:1.5rem;color:#062e1e;} .com-c strong{font-size:1.35rem;color:#062e1e;font-variant-numeric:tabular-nums;}
          .portada .com p{display:flex;gap:10px;align-items:center;margin:10px 16px 0;font-weight:700;font-size:1.08rem;color:#062e1e!important;} .com p i{font-style:normal;display:grid;place-items:center;width:30px;height:30px;border-radius:8px;background:#0d432b;color:#fff;flex:none;}
          .portada .com .nota{display:inline-block;margin:4px 16px 0 56px;background:#ffe08a;border-radius:6px;padding:1px 9px;font-size:1rem;}
          .com-b{margin:14px 16px 16px;padding:13px;text-align:center;border-radius:12px;background:#0d432b;color:#fff;font-weight:700;}
          @media(prefers-reduced-motion:no-preference){.com{animation:llega .7s cubic-bezier(.2,.8,.2,1) .5s both;}@keyframes llega{from{opacity:0;transform:translate(-60px,20px);}}}
          @media(max-width:960px){.heroe{grid-template-columns:minmax(0,1fr);gap:36px;}.escena{width:100%;max-width:560px;margin:0 auto;}}
          body #tapin-theme-toggle{position:absolute;top:84px;bottom:auto;right:16px;}@media(max-width:760px){body #tapin-theme-toggle{display:none;}}.escena .paso{display:none;}
          @media(max-width:620px){
            .escena{min-height:0;display:flex;flex-direction:column;align-items:center;max-width:340px;}
            .cel,.com{position:static;width:100%;} .cel{border-width:7px;border-radius:30px;} .cel-p:nth-of-type(4){display:none;}
            .portada .escena .paso{display:block;font-weight:700;font-size:1.05rem;margin:0 0 10px;} .portada .escena .com{margin-top:0;} .portada .escena .cel{margin-bottom:26px;}
            .com{animation:none!important;}
          }
          @media(max-width:520px){.rubros .rubro:last-child{grid-column:1/-1;}}
          .rubros-t{font-weight:700;font-size:1.1rem;margin:54px 0 16px!important;}
          .rubros{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;}
          .rubro{display:flex;flex-direction:column;align-items:center;gap:12px;padding:24px 10px 18px;border-radius:20px;background:#fbf6e9;text-decoration:none;line-height:1.3;}
          .rubro,html.tapin-dark body .rubro{color:#062e1e;}
          .rubro b{font-size:1.08rem;}
          .rubro span{font-size:1rem;color:#146542;text-decoration:underline;text-underline-offset:3px;margin-top:auto;}
          .rubro svg{width:46px;height:46px;stroke:#146542;}
          .rubro:hover{background:#fff;}
          .rubro:hover span{text-decoration-thickness:2px;}

          .pasos-p{display:grid;grid-template-columns:repeat(3,1fr);gap:40px;list-style:none;padding:0;margin:44px 0 0;counter-reset:paso;}
          .pasos-p li{counter-increment:paso;border-top:2px solid var(--verde2);padding-top:18px;}
          .pasos-p li::before{content:counter(paso);font:700 2.2rem/1 'Playfair Display',Georgia,serif;font-variant-numeric:lining-nums;color:var(--enlace);display:block;margin-bottom:10px;}
          .pasos-p p,.modos p,.donde-p p{margin:0;color:var(--suave);}

          .llega{background:var(--banda);}
          .tiquetes{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;margin-top:40px;align-items:start;}
          .tiquete{background:#fffefd;color:#062e1e;padding:24px 24px 34px;font-size:1.05rem;--z:conic-gradient(from -45deg at bottom,#0000,#000 1deg 89deg,#0000 90deg) 50%/16px 100%;-webkit-mask:var(--z);mask:var(--z);}
          .tiquete .lugar{font-weight:700;font-size:1.45rem;line-height:1.2;}
          .tiquete .num{color:#50695b;margin-bottom:14px;}
          .tiquete .fila{display:flex;justify-content:space-between;gap:14px;padding:8px 0;border-top:1px dashed #c9cabb;font-variant-numeric:tabular-nums;}
          .tiquete .total{font-weight:700;border-top:2px solid #062e1e;margin-top:4px;}
          .tiquete .pago{margin-top:10px;font-weight:700;color:#146542;}

          .dos{display:grid;grid-template-columns:1.15fr .85fr;gap:72px;align-items:center;}
          .modos{margin-top:30px;}
          .modos>div{padding:18px 0;border-top:1px solid var(--linea);}
          .donde-p{display:grid;grid-template-columns:150px 1fr;gap:24px;align-items:center;}
          .donde-p img{display:block;width:100%;height:auto;border-radius:10px;}
          .montamos{background:var(--banda);}
          .montamos .ancho{display:flex;justify-content:space-between;align-items:center;gap:40px;}
          .montamos .boton{flex:none;}

          .precio-p{background:#0d432b;color:#fff;}
          html.tapin-dark .precio-p{background:#0f4a30;}
          html.tapin-dark body .precio-p :is(h2,p){color:#fff!important;}
          .precio-p .dos{align-items:start;grid-template-columns:minmax(0,1fr) minmax(0,1fr);}
          .cifra{font:700 clamp(2.9rem,6vw,4.2rem)/1 'DM Sans','Segoe UI',sans-serif;letter-spacing:-.03em;font-variant-numeric:lining-nums;margin:26px 0 10px;white-space:nowrap;}
          .cifra span{font:500 1.15rem 'DM Sans',sans-serif;letter-spacing:0;}
          .precio-p p{margin:0 0 22px;color:#e3efe8;max-width:44ch;}
          .precio-p .sin{margin:16px 0 0;}
          .incluye{list-style:none;margin:0;padding:0;}
          .incluye li{padding:14px 0 14px 34px;border-top:1px solid #3c6f56;position:relative;}
          .incluye li:first-child{border-top:0;}
          .incluye li::before{content:"";position:absolute;left:4px;top:21px;width:14px;height:7px;border-left:2.5px solid #f3d576;border-bottom:2.5px solid #f3d576;transform:rotate(-45deg);}

          .preguntas{max-width:760px;margin:0 auto;}
          .preguntas .lista{margin-top:30px;border-bottom:1px solid var(--linea);}
          .preguntas details{border-top:1px solid var(--linea);}
          .preguntas summary{list-style:none;cursor:pointer;padding:20px 44px 20px 0;font-weight:700;font-size:1.12rem;position:relative;}
          .preguntas summary::-webkit-details-marker{display:none;}
          .preguntas summary::after{content:"+";position:absolute;right:6px;top:14px;font-size:1.7rem;font-weight:500;line-height:1.2;color:var(--enlace);}
          .preguntas details[open] summary::after{content:"−";}
          .preguntas details p{margin:0;padding:0 44px 22px 0;color:var(--suave);}
          .cierre{text-align:center;padding-top:20px;}
          .cierre .bajada{margin:12px auto 28px;}
          .botones{display:flex;gap:14px;justify-content:center;flex-wrap:wrap;}
          .correo{margin:22px 0 0;}
          .correo a{color:var(--enlace);}

          .wa-flotante{position:fixed;left:16px;bottom:16px;z-index:50;background:#17733f;color:#fff!important;text-decoration:none;font-weight:700;font-size:1rem;padding:12px 20px;border-radius:999px;box-shadow:0 6px 16px rgba(0,0,0,.2);}
          .wa-flotante.en-portada{visibility:hidden;}
          .site-footer{border-top:1px solid var(--linea);padding:28px max(24px,calc((100vw - 1120px)/2)) 90px;display:flex;justify-content:space-between;gap:20px;color:var(--suave);font-size:1rem;}
          .site-footer nav{display:flex;flex-wrap:wrap;gap:8px 20px;}

          @media(max-width:960px){.rubros{grid-template-columns:repeat(3,1fr);}.dos{grid-template-columns:minmax(0,1fr)!important;gap:44px;}.cifra{white-space:normal;}.cifra span{display:block;margin-top:8px;}}
          @media(max-width:760px){
            .site-header{height:64px;padding:0 20px;}
            .site-nav{gap:8px;}
            .site-nav .solo-ancho{display:none;}
            .site-nav .probar{padding:11px 15px;white-space:nowrap;}
            .site-nav .entrar{padding:9px 13px;}
            .seccion-p{padding:56px 20px;}
            .portada{padding:42px 20px 44px;}
            .portada .bajo{font-size:1.1rem;margin:16px auto 24px;}
            .rubros-t{margin-top:36px!important;}
            .pasos-p{grid-template-columns:1fr;gap:26px;margin-top:30px;}
            .pasos-p li{display:grid;grid-template-columns:46px 1fr;}
            .pasos-p li::before{grid-row:1/3;margin:0;}
            .tiquetes{grid-template-columns:1fr;gap:18px;margin-top:28px;}
            .montamos .ancho{flex-direction:column;align-items:flex-start;gap:24px;}
            .site-footer{flex-direction:column;}
          }
          @media(max-width:520px){.rubros{grid-template-columns:repeat(2,1fr);}.donde-p{grid-template-columns:104px 1fr;gap:18px;}.portada .boton,.precio-p .boton{display:block;}}
          @media(max-width:365px){.site-header{padding:0 14px;}.site-nav{gap:6px;}.site-nav .entrar svg{display:none;}.site-nav .entrar,.site-nav .probar{padding-left:12px;padding-right:12px;}}
          @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto;}}
        </style>
      </head>
      <body>
        <header class="site-header">
          <a class="site-brand" href="/" aria-label="Tapin inicio">${logoSvg(MARCA.verdeOscuro, 25)}</a>
          <nav class="site-nav" aria-label="Navegación principal">
            <a class="solo-ancho" href="#como-funciona">Cómo funciona</a>
            <a class="solo-ancho" href="#precios">Precio</a>
            <a class="solo-ancho" href="#preguntas">Preguntas</a>
            <a class="entrar" href="/mis-negocios"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.500-6 8-6s6.500 2 8 6"/></svg>Entrar</a>
            <a class="probar" href="/registro">Probar gratis</a>
          </nav>
        </header>

        <main>
          <section class="portada" id="empezar">
            <div class="ancho" id="negocios">
             <div class="heroe"><div>
              <h1>Tus clientes piden desde su celular y a ti te llega el pedido.</h1>
              <p class="bajo">Ven tus precios, piden y te pagan directo a ti, sin comisión. Nadie instala nada.</p>
              <a class="boton oro" href="/registro">Probar 30 días gratis</a>
              <p class="sin">Sin tarjeta de crédito para empezar. Después, $${PRECIO_RESTAURANTE_COP.toLocaleString("es-CO")} al mes, IVA incluido.</p>
             </div>
             <div class="escena" role="img" aria-label="Un cliente pide desde su celular en la Mesa 4 y el pedido aparece en la cocina">
              <p class="paso" aria-hidden="true">Tu cliente pide desde la mesa</p><div class="cel" aria-hidden="true"><div class="cel-c"><small>Mesa 4</small><b>Café La Plaza</b></div>
                <div class="cel-p"><span><b>Hamburguesa clásica</b>$24.000<em>Sin cebolla</em></span><i>2</i></div>
                <div class="cel-p"><span><b>Limonada de coco</b>$11.000</span><i>2</i></div>
                <div class="cel-p"><span><b>Torta de tres leches</b>$12.000</span><i class="mas">+</i></div>
                <div class="cel-b"><span>Pedir</span><span>$70.000</span></div></div>
              <p class="paso" aria-hidden="true">Y a ti te llega así</p><div class="com" aria-hidden="true"><div class="com-t"><i></i></div><div class="com-c"><span><b>Mesa 4</b>#15, Camila</span><strong>0:04</strong></div>
                <p><i>2</i>Hamburguesa clásica</p><p class="nota">Sin cebolla</p><p><i>2</i>Limonada de coco</p><div class="com-b">Empezar a preparar</div></div>
             </div></div>
              <p class="rubros-t">¿Qué negocio tienes? Toca el tuyo y haz un pedido de prueba.</p>
              <div class="rubros">
                ${NEGOCIOS_PORTADA.map(([tipo, nombre, dibujo]) => `<a class="rubro" href="/demo-menu?tipo=${tipo}"><svg viewBox="0 0 48 48" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${dibujo}</svg><b>${nombre}</b><span>Ver ejemplo</span></a>`).join("")}
              </div>
            </div>
          </section>

          <section class="seccion-p" id="como-funciona">
            <div class="ancho">
              <h2>Así funciona</h2>
              <ol class="pasos-p">
                <li><h3>Abre tu menú o catálogo</h3><p>Tu cliente apunta la cámara a tu código QR o abre el enlace que le envías.</p></li>
                <li><h3>Pide y te paga a ti</h3><p>En tu caja, o desde el celular si conectas tu cuenta de pagos. Tapin no cobra comisión.</p></li>
                <li><h3>Te califica en Google</h3><p>Al terminar, Tapin lo invita a dejarte una reseña.</p></li>
              </ol>
            </div>
          </section>

          <section class="seccion-p llega">
            <div class="ancho">
              <h2>Así te llega cada pedido</h2>
              <p class="bajada">Lo ves en el celular, tablet o computador que ya tienes. Sabes qué pidieron, dónde están y si ya pagaron.</p>
              <div class="tiquetes">
                <div class="tiquete"><div class="lugar">Mesa 4</div><div class="num">Pedido 14, restaurante</div><div class="fila"><span>2 Limonadas de coco</span><span>$22.000</span></div><div class="fila"><span>1 Sándwich de pollo</span><span>$18.500</span></div><div class="fila total"><span>Total</span><span>$40.500</span></div><div class="pago">Paga al final</div></div>
                <div class="tiquete"><div class="lugar">Para recoger</div><div class="num">Pedido 21, tienda</div><div class="fila"><span>1 Arroz 1 kg</span><span>$5.200</span></div><div class="fila"><span>2 Leches 1 L</span><span>$9.600</span></div><div class="fila total"><span>Total</span><span>$14.800</span></div><div class="pago">Pagado desde el celular</div></div>
                <div class="tiquete"><div class="lugar">Habitación 204</div><div class="num">Pedido 8, hotel</div><div class="fila"><span>1 Desayuno americano</span><span>$28.000</span></div><div class="fila"><span>1 Kit de aseo</span><span>$15.000</span></div><div class="fila total"><span>Total</span><span>$43.000</span></div><div class="pago">Pagado desde el celular</div></div>
              </div>
            </div>
          </section>

          <section class="seccion-p" id="menus">
            <div class="ancho dos">
              <div>
                <h2>Úsalo como trabajas tú</h2>
                <div class="modos">
                  <div><h3>Solo mostrar</h3><p>Tus clientes ven tus productos y precios en su celular.</p></div>
                  <div><h3>Pedir y recoger</h3><p>Piden, y pasan a recoger cuando está listo. Para tiendas, cafeterías y comida rápida.</p></div>
                  <div><h3>Pedir y que se lo lleves</h3><p>A la mesa, a la barra o a la habitación. Para restaurantes, bares y hoteles.</p></div>
                </div>
              </div>
              <div class="donde-p" id="donde">
                <img src="${FOTO_PLACA_PLANA}" alt="Placa Tapin que dice Pide aquí: acerca tu celular al punto verde o escanea el código" width="560" height="734" loading="lazy">
                <div><h3>Placa para tu mesa o mostrador</h3><p>Es opcional y cuesta $${PRECIO_MESA_COP.toLocaleString("es-CO")} cada una. El cliente acerca el celular o apunta la cámara.</p><p style="margin-top:12px;">¿Ya tienes un código QR? En la mayoría de los casos te sirve.</p></div>
              </div>
            </div>
          </section>

          <section class="seccion-p montamos">
            <div class="ancho">
              <div><h2>Nosotros montamos tu menú o catálogo</h2><p class="bajada">Envíanos fotos o el PDF de tu lista de precios y lo dejamos listo. Después cambias productos y precios cuando quieras.</p></div>
              <a class="boton linea" href="https://wa.me/573003489609?text=${encodeURIComponent("Hola, quiero que me monten el menú o catálogo en Tapin.")}" target="_blank" rel="noopener">Enviarlo por WhatsApp</a>
            </div>
          </section>

          <section class="seccion-p precio-p" id="precios">
            <div class="ancho dos">
              <div>
                <h2>Un solo precio, todo incluido</h2>
                <div class="cifra">$${PRECIO_RESTAURANTE_COP.toLocaleString("es-CO")}<span> al mes · IVA incluido</span></div>
                <p>Son unos $${(Math.round(PRECIO_RESTAURANTE_COP / 30 / 100) * 100).toLocaleString("es-CO")} al día. Pagas lo mismo aunque vendas más, y cancelas cuando quieras.</p>
                <a class="boton oro" href="/registro">Probar 30 días gratis</a>
                <p class="sin">Sin tarjeta de crédito para empezar.</p>
              </div>
              <ul class="incluye">
                <li><b>Nuevo:</b> asistente que contesta y toma reservas a cualquier hora</li><li><b>Nuevo:</b> un enlace tuyo para Instagram</li><li>Menú o catálogo con tus códigos QR</li>
                <li>Pedidos para recoger o para llevar a la mesa o habitación</li>
                <li>Pedidos en vivo para quien prepara y avisos para quien atiende</li>
                <li>Tus clientes te pagan directo a ti, sin comisión de Tapin</li>
                <li>Invitación a dejarte una reseña en Google</li>
                <li>Puntos para que tus clientes vuelvan</li>
                <li>Conexión con tu programa de factura electrónica</li>
                <li>Pantalla de cocina, cuenta abierta y dividir la cuenta</li>
                <li>Panel para ver todas tus sedes juntas</li>
              </ul>
              <p class="extra-inv" style="grid-column:1/-1;margin:6px 0 0;"><b>Extra opcional:</b> inventario que se descuenta solo con cada venta, por $${PRECIO_INVENTARIO_COP.toLocaleString("es-CO")} más al mes, IVA incluido. Solo lo pagas si lo activas, y lo pruebas gratis en tus 30 días.</p>
            </div>
          </section>

          <section class="seccion-p" id="preguntas">
            <div class="preguntas">
              <h2>Preguntas frecuentes</h2>
              <div class="lista">
                <details><summary>¿Sirve para mi negocio?</summary><p>Sí, si vendes productos o servicios con precio. Al registrarte eliges tu tipo de negocio y Tapin cambia las palabras: en un hotel dice "habitación" y en una tienda, "catálogo".</p></details>
                <details><summary>¿Lleva el inventario?</summary><p>Sí, como extra opcional de $${PRECIO_INVENTARIO_COP.toLocaleString("es-CO")} al mes, IVA incluido: solo lo pagas si lo activas, y en tu prueba gratis no se cobra. Cuentas lo que tienes y se descuenta con cada pedido desde el celular y con cada venta que registres en la caja de Tapin. Si ya usas otro programa de caja, se puede conectar cuando su proveedor lo permita. Para contar, Tapin te muestra una cosa a la vez y al final ves las diferencias antes de guardar.</p></details>
                <details><summary>Tengo varias sedes. ¿Sirve?</summary><p>Sí. Cada sede tiene su panel, sus mesas, su equipo y sus pagos. Desde la principal ves las ventas de todas, abres una sede nueva con el menú ya copiado y mandas los cambios de menú y precios a las que elijas. Cada sede paga su mensualidad y empieza con 30 días gratis.</p></details>
                <details><summary>¿Puedo dar puntos a mis clientes?</summary><p>Sí. Tú decides cuántos puntos da cada compra y qué premios hay. El cliente suma con su celular, si acepta, y si deja su correo le llega un aviso cada vez que gana puntos. Para cambiar un premio da su código de 4 números.</p></details>
                <details><summary>¿Sirve con mi factura electrónica?</summary><p>Tapin no hace la factura: se conecta con el programa de facturación que ya usas, si su proveedor acepta conectarse. Cuando el programa la hace, el cliente la ve en su pedido y, si dejó su correo, también le llega allí.</p></details>
                <details><summary>¿Maneja citas o domicilios?</summary><p>Todavía no. Tus clientes pueden pedir para recoger o para que se lo lleves a su lugar dentro del negocio.</p></details>
                <details><summary>¿Cómo paga el cliente?</summary><p>Tú eliges si paga al pedir o al final. Puede pagar en tu caja o, si conectas tu cuenta de pagos, desde su celular. Si son varios, pueden dividir la cuenta y cada uno paga su parte.</p></details>
                <details><summary>¿Cobran comisión por cada pedido?</summary><p>No. El dinero llega directamente a tu caja o a tu cuenta de pagos. Tapin no lo recibe ni lo retiene. Si cobras en línea, tu sistema de pagos te cobra sus propias tarifas.</p></details>
                <details><summary>¿Necesito comprar equipos o instalar algo?</summary><p>No. Tapin funciona en el navegador del celular, tablet o computador que ya tienes. Tus clientes tampoco instalan nada.</p></details>
                <details><summary>Ya tengo un código QR. ¿Puedo seguir usándolo?</summary><p>En la mayoría de los casos, sí. Si tu QR permite cambiar el enlace, lo conectamos a Tapin sin que tengas que imprimirlo de nuevo.</p></details>
                <details><summary>¿Hay contrato de permanencia?</summary><p>No. El plan mensual lo cancelas cuando quieras.</p></details>
                <details><summary>¿Hay plan anual?</summary><p>Sí, cuesta $${(PRECIO_RESTAURANTE_COP * 10).toLocaleString("es-CO")}, IVA incluido: pagas 10 meses y usas 12. Para activarlo, escríbenos por WhatsApp y te enviamos el enlace de pago.</p></details>
                <details><summary>¿Funciona con todos los celulares?</summary><p>Sirve en cualquier celular con cámara e internet. Si usas la placa, la mayoría de los celulares actuales, incluidos los iPhone, también la abren con solo acercarse.</p></details>
              </div>
            </div>
          </section>

          <section class="seccion-p cierre">
            <h2>¿Tienes otra pregunta?</h2>
            <p class="bajada">Escríbenos y te respondemos pronto.</p>
            <div class="botones"><a class="boton oro" href="/registro">Probar 30 días gratis</a><a class="boton linea" href="https://wa.me/573003489609" target="_blank" rel="noopener">Escribir por WhatsApp</a></div>
            <p class="correo"><a href="mailto:tapin.notificaciones@gmail.com">tapin.notificaciones@gmail.com</a> · <a href="https://www.instagram.com/tapin.col/" target="_blank" rel="noopener">Instagram @tapin.col</a></p>
          </section>
        </main>
        <a class="wa-flotante" href="https://wa.me/573003489609" target="_blank" rel="noopener" aria-label="Escríbenos por WhatsApp">WhatsApp</a>

        <footer class="site-footer">
          <span>© ${new Date().getFullYear()} Tapin. Hecho en Colombia.</span>
          <nav aria-label="Enlaces del pie"><a href="/mis-negocios">Entrar a mi panel</a><a href="/como-funciona">Recorrido paso a paso</a><a href="https://www.instagram.com/tapin.col/" target="_blank" rel="noopener">Instagram</a><a href="/privacidad">Privacidad</a><a href="/terminos">Términos</a></nav>
        </footer>
        <script>
          // WhatsApp aparece al pasar la portada para no tapar los ejemplos.
          (function () {
            var boton = document.querySelector(".wa-flotante");
            if (!("IntersectionObserver" in window)) return;
            new IntersectionObserver(function (vistas) { boton.classList.toggle("en-portada", vistas[0].isIntersecting); }).observe(document.querySelector(".portada"));
          })();
        </script>
      </body>
    </html>
  `);
});
app.get("/admin", (req, res) => {
  const error = req.query.error;
  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Administrador — Tapin</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.verdeOscuro};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:16px;padding:30px 28px;max-width:340px;width:100%;text-align:center;}
          .logo{margin-bottom:18px;display:flex;justify-content:center;}
          h1{font-size:1rem;color:${MARCA.texto};margin:0 0 18px;}
          input{width:100%;padding:13px;border:1px solid ${MARCA.borde};border-radius:10px;font-size:0.92rem;
                margin-bottom:12px;font-family:inherit;}
          .campo-clave{position:relative;}
          .campo-clave input{padding-right:44px;}
          .ver-clave{position:absolute;right:4px;top:4px;bottom:4px;width:36px;background:none;border:none;
                     cursor:pointer;color:${MARCA.textoSuave};padding:0;display:flex;align-items:center;justify-content:center;}
          .ver-clave:hover{color:${MARCA.texto};}
          button{width:100%;background:${MARCA.verdeOscuro};color:#fff;border:none;padding:13px;border-radius:10px;
                 font-weight:700;font-size:0.92rem;cursor:pointer;}
          .error{background:#FBEFE9;color:${MARCA.rojo};padding:10px 14px;border-radius:8px;font-size:0.8rem;margin-bottom:14px;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 34)}</div>
          <h1>Acceso de administrador</h1>
          ${error ? `<div class="error">Clave incorrecta.</div>` : ""}
          <form method="POST" action="/admin/entrar">
            <div class="campo-clave">
              <input type="password" id="clave-admin" name="key" required placeholder="Clave de administrador">
              <button type="button" class="ver-clave" id="boton-clave-admin" onclick="alternarClave('clave-admin')">${ICONO_OJO_ABIERTO}</button>
            </div>
            <button type="submit">Entrar</button>
          </form>
        </div>
        <script>
          function alternarClave(id) {
            const campo = document.getElementById(id);
            const boton = document.getElementById('boton-clave-' + id.replace('clave-', ''));
            const oculto = campo.type === 'password';
            campo.type = oculto ? 'text' : 'password';
            boton.innerHTML = oculto ? ${JSON.stringify(ICONO_OJO_CERRADO)} : ${JSON.stringify(ICONO_OJO_ABIERTO)};
          }
        </script>
      </body>
    </html>
  `);
});

app.get("/admin/entrar", limitarIntentos(6, 15), (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) {
    return res.redirect("/admin?error=1");
  }
  res.redirect("/stats");
});
app.post("/admin/salir", (req, res) => {
  cerrarSesionAdmin(req, res);
  res.setHeader("Cache-Control", "no-store");
  res.redirect(303, "/admin");
});

// Para comprobar que Tapin ve la conexión real de cada persona (de eso dependen
// los límites de intentos). Solo el administrador, y solo ve la suya.
app.get("/admin/conexion", (req, res) => {
  if (!adminSesionValida(req)) return res.status(401).send("No autorizado.");
  res.setHeader("Cache-Control", "no-store");
  res.json({ conexionQueVeTapin: req.ip, pasos: String(req.get("x-forwarded-for") || "").split(",").filter(Boolean).length });
});

// El formulario manda la clave oculta (POST), no en la dirección.
app.post("/admin/entrar", limitarIntentos(6, 15), (req, res) => {
  if (!esClaveAdmin(req.body && req.body.key)) {
    anotarFalloAdmin(req);
    return res.redirect(303, "/admin?error=1");
  }
  iniciarSesionAdmin(res);
  registrarAuditoriaGlobal("entrar_admin", "Entró al panel de administrador", req);
  res.redirect(303, "/stats");
});

// ---------- Flujo de compra: pedido → pago con Wompi → confirmación ----------
// Esto es para el Plan Básico ($119.900 COP, pago único, incluye la tarjeta física y el envío
// y el envío). El Plan Pro (mensual) necesita una integración distinta — ver nota
// al final del archivo README sobre pagos recurrentes.
const PRECIO_BASICO_COP = 90000;
// Plan único de restaurantes (menú + pedidos + cocina + meseros), mensual.
// Plan único con todo incluido: $149.900 al mes, IVA incluido (decidido el 2026-12-26).
const PRECIO_RESTAURANTE_COP = 149900;
const PRECIO_DESDE = "2026-12-26"; // se guarda en cada negocio nuevo, junto con su precio
// Único extra: inventario, $30.000 + IVA 19% = $35.700 al mes. Se cobra solo
// mientras el inventario esté activo (en la prueba gratis no se cobra nada).
const PRECIO_INVENTARIO_COP = 35700;
let extrasMensualesDe = () => 0; // lo conecta restaurante.js al montarse
// Quien se registró antes de esa fecha (no tiene precioDesde guardado) pagaba
// $142.800 y lo sigue pagando: a nadie se le sube el precio sin avisarle.
const PRECIO_RESTAURANTE_ANTERIOR_COP = 142800;
// Placa Tapin con NFC + QR para cada mesa (opcional, precio por unidad).
const PRECIO_MESA_COP = 30000;
// Foto de la placa en la sección de precios ("" = sin foto todavía).
const FOTO_PLACA = "/img/placa-mesa.webp?v=11";
const FOTO_PLACA_PLANA = "/img/placa-pide-aqui.png?v=1";
const WA_PRUEBA = "https://wa.me/573003489609?text=" + encodeURIComponent("Hola, quiero probar Tapin 30 días gratis en mi restaurante. Mi negocio se llama: ");const PRECIO_PRO_COP = 60000;
const PRECIO_PRO_ANUAL_COP = 648000; // pago único, cubre 12 meses (~10% más barato que mes a mes)
// Mientras más locales activos en Plan Pro tenga el mismo negocio, más paga
// por cada uno — al contrario que las tarjetas: un negocio grande saca más
// valor de comparar entre sus propias sedes, así que tiene sentido que pague
// más por local, no menos. Ya anunciado en /conoce.
const ESCALONES_PRO = [
  { minimo: 50, precio: 200000 },
  { minimo: 25, precio: 160000 },
  { minimo: 10, precio: 120000 },
  { minimo: 4, precio: 90000 },
  { minimo: 1, precio: PRECIO_PRO_COP },
];

// Filas comerciales de la tabla pública. A partir de 100 tarjetas se prepara
// una cotización empresarial en lugar de publicar una tarifa automática.
const FILAS_TABLA_PRO = [
  { rango: "1–3", precio: 60000 },
  { rango: "4–9", precio: 90000 },
  { rango: "10–24", precio: 120000 },
  { rango: "25–49", precio: 160000 },
  { rango: "50–99", precio: 200000 },
  { rango: "100+", cotizacion: true },
];

function filasTablaProHtml() {
  return FILAS_TABLA_PRO.map((fila) => `
    <tr class="${fila.cotizacion ? "fila-empresa" : ""}">
      <td>${fila.rango}</td>
      <td>${fila.cotizacion ? "Cotización empresarial" : `$${fila.precio.toLocaleString("es-CO")}`}</td>
    </tr>`).join("");
}

// Descuento por volumen — Plan D (Redondos: 10/20/30/35/40%). El precio por
// tarjeta baja según cuántas se pidan de una vez, pero nunca por debajo de
// un margen saludable.
const ESCALONES_DESCUENTO = [
  { minimo: 10, precio: 50000, descuento: "44%" },
  { minimo: 8, precio: 60000, descuento: "33%" },
  { minimo: 4, precio: 70000, descuento: "22%" },
  { minimo: 1, precio: PRECIO_BASICO_COP, descuento: null },
];
function precioTarjetaPorCantidad(cantidad) {
  const escalon = ESCALONES_DESCUENTO.find((e) => cantidad >= e.minimo);
  return escalon || ESCALONES_DESCUENTO[ESCALONES_DESCUENTO.length - 1];
}

// Departamentos y municipios de Colombia, para el selector de ciudad en /pedido.
const COLOMBIA_CIUDADES = {"Amazonas":["Leticia","Puerto Nariño"],"Antioquia":["Abejorral","Abriaquí","Alejandría","Amagá","Amalfi","Andes","Angelópolis","Angostura","Anorí","Anzá","Apartadó","Arboletes","Argelia","Armenia","Barbosa","Bello","Belmira","Betania","Betulia","Briceño","Buriticá","Cáceres","Caicedo","Caldas","Campamento","Cañasgordas","Caracolí","Caramanta","Carepa","Carolina del Príncipe","Caucasia","Chigorodó","Cisneros","Ciudad Bolívar","Cocorná","Concepción","Concordia","Copacabana","Dabeiba","Donmatías","Ebéjico","El Bagre","El Carmen de Viboral","El Peñol","El Retiro","El Santuario","Entrerríos","Envigado","Fredonia","Frontino","Giraldo","Girardota","Gómez Plata","Granada","Guadalupe","Guarne","Guatapé","Heliconia","Hispania","Itagüí","Ituango","Jardín","Jericó","La Ceja","La Estrella","La Pintada","La Unión","Liborina","Maceo","Marinilla","Medellín","Montebello","Murindó","Mutatá","Nariño","Nechí","Necoclí","Olaya","Peque","Pueblorrico","Puerto Berrío","Puerto Nare","Puerto Triunfo","Remedios","Rionegro","Sabanalarga","Sabaneta","Salgar","San Andrés de Cuerquia","San Carlos","San Francisco","San Jerónimo","San José de la Montaña","San Juan de Urabá","San Luis","San Pedro de los Milagros","San Pedro de Urabá","San Rafael","San Roque","San Vicente","Santa Bárbara","Santa Fe de Antioquia","Santa Rosa de Osos","Santo Domingo","Segovia","Sonsón","Sopetrán","Támesis","Tarazá","Tarso","Titiribí","Toledo","Turbo","Uramita","Urrao","Valdivia","Valparaíso","Vegachí","Venecia","Vigía del Fuerte","Yalí","Yarumal","Yolombó","Yondó","Zaragoza"],"Arauca":["Arauca","Arauquita","Cravo Norte","Fortul","Puerto Rondón","Saravena","Tame"],"Atlántico":["Baranoa","Barranquilla","Campo de la Cruz","Candelaria","Galapa","Juan de Acosta","Luruaco","Malambo","Manatí","Palmar de Varela","Piojó","Polonuevo","Ponedera","Puerto Colombia","Repelón","Sabanagrande","Sabanalarga","Santa Lucía","Santo Tomás","Soledad","Suán","Tubará","Usiacurí"],"Bolívar":["Achí","Altos del Rosario","Arenal","Arjona","Arroyohondo","Barranco de Loba","Brazuelo de Papayal","Calamar","Cantagallo","Cartagena de Indias","Cicuco","Clemencia","Córdoba","El Carmen de Bolívar","El Guamo","El Peñón","Hatillo de Loba","Magangué","Mahates","Margarita","María la Baja","Mompós","Montecristo","Morales","Norosí","Pinillos","Regidor","Río Viejo","San Cristóbal","San Estanislao","San Fernando","San Jacinto","San Jacinto del Cauca","San Juan Nepomuceno","San Martín de Loba","San Pablo","Santa Catalina","Santa Rosa","Santa Rosa del Sur","Simití","Soplaviento","Talaigua Nuevo","Tiquisio","Turbaco","Turbaná","Villanueva","Zambrano"],"Boyacá":["Almeida","Aquitania","Arcabuco","Belén","Berbeo","Betéitiva","Boavita","Boyacá","Briceño","Buenavista","Busbanzá","Caldas","Campohermoso","Cerinza","Chinavita","Chiquinquirá","Chíquiza","Chiscas","Chita","Chitaraque","Chivatá","Chivor","Ciénega","Cómbita","Coper","Corrales","Covarachía","Cubará","Cucaita","Cuítiva","Duitama","El Cocuy","El Espino","Firavitoba","Floresta","Gachantivá","Gámeza","Garagoa","Guacamayas","Guateque","Guayatá","Güicán","Iza","Jenesano","Jericó","La Capilla","La Uvita","La Victoria","Labranzagrande","Macanal","Maripí","Miraflores","Mongua","Monguí","Moniquirá","Motavita","Muzo","Nobsa","Nuevo Colón","Oicatá","Otanche","Pachavita","Páez","Paipa","Pajarito","Panqueba","Pauna","Paya","Paz del Río","Pesca","Pisba","Puerto Boyacá","Quípama","Ramiriquí","Ráquira","Rondón","Saboyá","Sáchica","Samacá","San Eduardo","San José de Pare","San Luis de Gaceno","San Mateo","San Miguel de Sema","San Pablo de Borbur","Santa María","Santa Rosa de Viterbo","Santa Sofía","Santana","Sativanorte","Sativasur","Siachoque","Soatá","Socha","Socotá","Sogamoso","Somondoco","Sora","Soracá","Sotaquirá","Susacón","Sutamarchán","Sutatenza","Tasco","Tenza","Tibaná","Tibasosa","Tinjacá","Tipacoque","Toca","Togüí","Tópaga","Tota","Tunja","Tununguá","Turmequé","Tuta","Tutazá","Úmbita","Ventaquemada","Villa de Leyva","Viracachá","Zetaquira"],"Caldas":["Aguadas","Anserma","Aranzazu","Belalcázar","Chinchiná","Filadelfia","La Dorada","La Merced","Manizales","Manzanares","Marmato","Marquetalia","Marulanda","Neira","Norcasia","Pácora","Palestina","Pensilvania","Riosucio","Risaralda","Salamina","Samaná","San José","Supía","Victoria","Villamaría","Viterbo"],"Caquetá":["Albania","Belén de los Andaquíes","Cartagena del Chairá","Curillo","El Doncello","El Paujil","Florencia","La Montañita","Milán","Morelia","Puerto Rico","San José del Fragua","San Vicente del Caguán","Solano","Solita","Valparaíso"],"Casanare":["Aguazul","Chámeza","Hato Corozal","La Salina","Maní","Monterrey","Nunchía","Orocué","Paz de Ariporo","Pore","Recetor","Sabanalarga","Sácama","San Luis de Palenque","Támara","Tauramena","Trinidad","Villanueva","Yopal"],"Cauca":["Almaguer","Argelia","Balboa","Bolívar","Buenos Aires","Cajibío","Caldono","Caloto","Corinto","El Tambo","Florencia","Guachené","Guapí","Inzá","Jambaló","La Sierra","La Vega","López de Micay","Mercaderes","Miranda","Morales","Padilla","Páez","Patía","Piamonte","Piendamó","Popayán","Puerto Tejada","Puracé","Rosas","San Sebastián","Santa Rosa","Santander de Quilichao","Silvia","Sotará","Suárez","Sucre","Timbío","Timbiquí","Toribío","Totoró","Villa Rica"],"Cesar":["Aguachica","Agustín Codazzi","Astrea","Becerril","Bosconia","Chimichagua","Chiriguaná","Curumaní","El Copey","El Paso","Gamarra","González","La Gloria (Cesar)","La Jagua de Ibirico","La Paz","Manaure Balcón del Cesar","Pailitas","Pelaya","Pueblo Bello","Río de Oro","San Alberto","San Diego","San Martín","Tamalameque","Valledupar"],"Chocó":["Acandí","Alto Baudó","Bagadó","Bahía Solano","Bajo Baudó","Bojayá","Cantón de San Pablo","Cértegui","Condoto","El Atrato","El Carmen de Atrato","El Carmen del Darién","Istmina","Juradó","Litoral de San Juan","Lloró","Medio Atrato","Medio Baudó","Medio San Juan","Nóvita","Nuquí","Quibdó","Río Iró","Río Quito","Riosucio","San José del Palmar","Sipí","Tadó","Unguía","Unión Panamericana"],"Córdoba":["Ayapel","Buenavista","Canalete","Cereté","Chimá","Chinú","Ciénaga de Oro","Cotorra","La Apartada","Lorica","Los Córdobas","Momil","Montelíbano","Montería","Moñitos","Planeta Rica","Pueblo Nuevo","Puerto Escondido","Puerto Libertador","Purísima","Sahagún","San Andrés de Sotavento","San Antero","San Bernardo del Viento","San Carlos","San José de Uré","San Pelayo","Tierralta","Tuchín","Valencia"],"Cundinamarca":["Agua de Dios","Albán","Anapoima","Anolaima","Apulo","Arbeláez","Beltrán","Bituima","Bogotá","Bojacá","Cabrera","Cachipay","Cajicá","Caparrapí","Cáqueza","Carmen de Carupa","Chaguaní","Chía","Chipaque","Choachí","Chocontá","Cogua","Cota","Cucunubá","El Colegio","El Peñón","El Rosal","Facatativá","Fómeque","Fosca","Funza","Fúquene","Fusagasugá","Gachalá","Gachancipá","Gachetá","Gama","Girardot","Granada","Guachetá","Guaduas","Guasca","Guataquí","Guatavita","Guayabal de Síquima","Guayabetal","Gutiérrez","Jerusalén","Junín","La Calera","La Mesa","La Palma","La Peña","La Vega","Lenguazaque","Machetá","Madrid","Manta","Medina","Mosquera","Nariño","Nemocón","Nilo","Nimaima","Nocaima","Pacho","Paime","Pandi","Paratebueno","Pasca","Puerto Salgar","Pulí","Quebradanegra","Quetame","Quipile","Ricaurte","San Antonio del Tequendama","San Bernardo","San Cayetano","San Francisco","San Juan de Rioseco","Sasaima","Sesquilé","Sibaté","Silvania","Simijaca","Soacha","Sopó","Subachoque","Suesca","Supatá","Susa","Sutatausa","Tabio","Tausa","Tena","Tenjo","Tibacuy","Tibirita","Tocaima","Tocancipá","Topaipí","Ubalá","Ubaque","Ubaté","Une","Útica","Venecia","Vergara","Vianí","Villagómez","Villapinzón","Villeta","Viotá","Yacopí","Zipacón","Zipaquirá"],"Guainía":["Inírida"],"Guaviare":["Calamar","El Retorno","Miraflores","San José del Guaviare"],"Huila":["Acevedo","Agrado","Aipe","Algeciras","Altamira","Baraya","Campoalegre","Colombia","El Pital","Elías","Garzón","Gigante","Guadalupe","Hobo","Íquira","Isnos","La Argentina","La Plata","Nátaga","Neiva","Oporapa","Paicol","Palermo","Palestina","Pitalito","Rivera","Saladoblanco","San Agustín","Santa María","Suaza","Tarqui","Tello","Teruel","Tesalia","Timaná","Villavieja","Yaguará"],"La Guajira":["Albania","Barrancas","Dibulla","Distracción","El Molino","Fonseca","Hatonuevo","La Jagua del Pilar","Maicao","Manaure","Riohacha","San Juan del Cesar","Uribia","Urumita","Villanueva"],"Magdalena":["Algarrobo","Aracataca","Ariguaní","Cerro de San Antonio","Chibolo","Chibolo","Ciénaga","Concordia","El Banco","El Piñón","El Retén","Fundación","Guamal","Nueva Granada","Pedraza","Pijiño del Carmen","Pivijay","Plato","Pueblo Viejo","Remolino","Sabanas de San Ángel","Salamina","San Sebastián de Buenavista","San Zenón","Santa Ana","Santa Bárbara de Pinto","Santa Marta","Sitionuevo","Tenerife","Zapayán","Zona Bananera"],"Meta":["Acacías","Barranca de Upía","Cabuyaro","Castilla la Nueva","Cubarral","Cumaral","El Calvario","El Castillo","El Dorado","Fuente de Oro","Granada","Guamal","La Macarena","La Uribe","Lejanías","Mapiripán","Mesetas","Puerto Concordia","Puerto Gaitán","Puerto Lleras","Puerto López","Puerto Rico","Restrepo","San Carlos de Guaroa","San Juan de Arama","San Juanito","San Martín","Villavicencio","Vista Hermosa"],"Nariño":["Aldana","Ancuyá","Arboleda","Barbacoas","Belén","Buesaco","Chachagüí","Colón","Consacá","Contadero","Córdoba","Cuaspud","Cumbal","Cumbitara","El Charco","El Peñol","El Rosario","El Tablón","El Tambo","Francisco Pizarro","Funes","Guachucal","Guaitarilla","Gualmatán","Iles","Imués","Ipiales","La Cruz","La Florida","La Llanada","La Tola","La Unión","Leiva","Linares","Los Andes","Magüí Payán","Mallama","Mosquera","Nariño","Olaya Herrera","Ospina","Pasto","Policarpa","Potosí","Providencia","Puerres","Pupiales","Ricaurte","Roberto Payán","Samaniego","San Bernardo","San José de Albán","San Lorenzo","San Pablo","San Pedro de Cartago","Sandoná","Santa Bárbara","Santacruz","Sapuyes","Taminango","Tangua","Tumaco","Túquerres","Yacuanquer"],"Norte de Santander":["Ábrego","Arboledas","Bochalema","Bucarasica","Cáchira","Cácota","Chinácota","Chitagá","Convención","Cúcuta","Cucutilla","Duranía","El Carmen","El Tarra","El Zulia","Gramalote","Hacarí","Herrán","La Esperanza","La Playa de Belén","Labateca","Los Patios","Lourdes","Mutiscua","Ocaña","Pamplona","Pamplonita","Puerto Santander","Ragonvalia","Salazar de Las Palmas","San Calixto","San Cayetano","Santiago","Santo Domingo de Silos","Sardinata","Teorama","Tibú","Toledo","Villa Caro","Villa del Rosario"],"Putumayo":["Colón","Mocoa","Orito","Puerto Asís","Puerto Caicedo","Puerto Guzmán","Puerto Leguízamo","San Francisco","San Miguel","Santiago","Sibundoy","Valle del Guamuez","Villagarzón"],"Quindío":["Armenia","Buenavista","Calarcá","Circasia","Córdoba","Filandia","Génova","La Tebaida","Montenegro","Pijao","Quimbaya","Salento"],"Risaralda":["Apía","Balboa","Belén de Umbría","Dosquebradas","Guática","La Celia","La Virginia","Marsella","Mistrató","Pereira","Pueblo Rico","Quinchía","Santa Rosa de Cabal","Santuario"],"San Andrés y Providencia":["Providencia y Santa Catalina Islas","San Andrés"],"Santander":["Aguada","Albania","Aratoca","Barbosa","Barichara","Barrancabermeja","Betulia","Bolívar","Bucaramanga","Cabrera","California","Capitanejo","Carcasí","Cepitá","Cerrito","Charalá","Charta","Chima","Chipatá","Cimitarra","Concepción","Confines","Contratación","Coromoro","Curití","El Carmen de Chucurí","El Guacamayo","El Peñón","El Playón","El Socorro","Encino","Enciso","Florián","Floridablanca","Galán","Gámbita","Girón","Guaca","Guadalupe","Guapotá","Guavatá","Güepsa","Hato","Jesús María","Jordán","La Belleza","La Paz","Landázuri","Lebrija","Los Santos","Macaravita","Málaga","Matanza","Mogotes","Molagavita","Ocamonte","Oiba","Onzaga","Palmar","Palmas del Socorro","Páramo","Piedecuesta","Pinchote","Puente Nacional","Puerto Parra","Puerto Wilches","Rionegro","Sabana de Torres","San Andrés","San Benito","San Gil","San Joaquín","San José de Miranda","San Miguel","San Vicente de Chucurí","Santa Bárbara","Santa Helena del Opón","Simacota","Suaita","Sucre","Suratá","Tona","Valle de San José","Vélez","Vetas","Villanueva","Zapatoca"],"Sucre":["Buenavista","Caimito","Chalán","Colosó","Corozal","Coveñas","El Roble","Galeras","Guaranda","La Unión","Los Palmitos","Majagual","Morroa","Ovejas","Sampués","San Antonio de Palmito","San Benito Abad","San Juan de Betulia","San Marcos","San Onofre","San Pedro","Sincé","Sincelejo","Sucre","Tolú","Tolú Viejo"],"Tolima":["Alpujarra","Alvarado","Ambalema","Anzoátegui","Armero","Ataco","Cajamarca","Carmen de Apicalá","Casabianca","Chaparral","Coello","Coyaima","Cunday","Dolores","El Espinal","Falán","Flandes","Fresno","Guamo","Herveo","Honda","Ibagué","Icononzo","Lérida","Líbano","Mariquita","Melgar","Murillo","Natagaima","Ortega","Palocabildo","Piedras","Planadas","Prado","Purificación","Rioblanco","Roncesvalles","Rovira","Saldaña","San Antonio","San Luis","Santa Isabel","Suárez","Valle de San Juan","Venadillo","Villahermosa","Villarrica"],"Valle del Cauca":["Alcalá","Andalucía","Ansermanuevo","Argelia","Bolívar","Buenaventura","Buga","Bugalagrande","Caicedonia","Cali","Calima","Candelaria","Cartago","Dagua","El Águila","El Cairo","El Cerrito","El Dovio","Florida","Ginebra","Guacarí","Jamundí","La Cumbre","La Unión","La Victoria","Obando","Palmira","Pradera","Restrepo","Riofrío","Roldanillo","San Pedro","Sevilla","Toro","Trujillo","Tuluá","Ulloa","Versalles","Vijes","Yotoco","Yumbo","Zarzal"],"Vaupés":["Carurú","Mitú","Taraira"],"Vichada":["Cumaribo","La Primavera","Puerto Carreño","Santa Rosalía"]};

// Formulario público donde alguien pide su tarjeta Tapin.
app.get("/pedido", (req, res) => {
  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Pedir mi tarjeta Tapin</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:14px;}
          .box{background:#fff;border-radius:16px;padding:24px 26px;max-width:min(820px,100%);width:100%;
               box-shadow:0 10px 40px rgba(0,0,0,0.08);}
          form{max-width:720px;margin:0 auto;}
          form > label,form > input,form > select{display:block;width:100%;}
          form > label{margin-top:0;font-size:0.72rem;}
          form > input,form > select{margin-bottom:9px;padding:10px;font-size:0.84rem;}
          h1{font-size:1.08rem;margin:9px 0 3px;}
          p{font-size:0.78rem;margin-bottom:14px;}
          .precio{padding:10px 12px;margin-bottom:13px;font-size:0.84rem;}
          .descuento-info{padding:9px 11px;margin:-3px 0 12px;font-size:0.74rem;}
          .pro-opcion{padding:9px 11px;margin-bottom:12px;font-size:0.76rem;}
          .pro-opcion .txt{font-size:0.74rem;}
          button{padding:11px;font-size:0.88rem;}
          .pro-opcion{max-width:100%;}
          @media (max-width:640px){body{padding:8px;align-items:flex-start;}.box{padding:18px 16px;}.logo svg{max-width:74px;height:auto;}}
          .logo{margin-bottom:6px;}
          h1{font-size:1.2rem;color:${MARCA.texto};margin:14px 0 4px;}
          p{color:${MARCA.textoSuave};font-size:0.85rem;margin:0 0 22px;}
          label{display:block;font-size:0.78rem;font-weight:700;color:${MARCA.texto};margin:0 0 5px;}
          input,select{width:100%;padding:12px;border:1px solid ${MARCA.borde};border-radius:10px;font-size:0.9rem;
                margin-bottom:14px;font-family:inherit;}
          .precio{background:${MARCA.verdeClaro};color:${MARCA.verdeOscuro};padding:14px 16px;border-radius:10px;
                   font-weight:700;text-align:center;margin-bottom:18px;}
          .descuento-info{background:#EEF1EC;border:1px solid #F0E2B8;border-radius:10px;padding:12px 14px;
                           margin:-6px 0 18px;font-size:0.82rem;color:#3F4A3D;display:none;}
          .descuento-info.activo{display:block;}
          .descuento-info b{display:block;font-size:0.95rem;margin-bottom:2px;}
          .pro-opcion{display:flex;align-items:flex-start;gap:10px;background:${MARCA.crema};border:1px solid ${MARCA.borde};
                   border-radius:10px;padding:12px 14px;margin-bottom:18px;}
          .pro-opcion input{width:auto;margin:3px 0 0;}
          .pro-opcion .txt{font-size:0.82rem;color:${MARCA.texto};}
          .pro-opcion .txt b{display:block;font-size:0.85rem;margin-bottom:2px;}
          button{width:100%;background:${MARCA.verde};color:#fff;border:none;padding:14px;border-radius:10px;
                 font-weight:700;font-size:0.95rem;cursor:pointer;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 26)}</div>
          <h1>Pide tu tarjeta Tapin</h1>
          <p>Llena tus datos, paga en línea con Wompi, y te enviamos la tarjeta a tu negocio.</p>
          <div class="precio">Tarjeta de reseñas NFC — $${PRECIO_BASICO_COP.toLocaleString("es-CO")} COP c/u (incluye envío)</div>
          <form method="POST" action="/pedido">
            <label>¿Cuántas tarjetas necesitas?</label>
            <input type="number" name="cantidad" id="input-cantidad" min="1" max="500" value="1" required>
            <div class="descuento-info" id="descuento-info"></div>

            <label>Nombre del negocio</label>
            <input type="text" name="nombreNegocio" required>

            <label>Tu correo</label>
            <input type="email" name="email" required>

            <label>Teléfono</label>
            <input type="tel" name="telefono" required placeholder="300 000 0000">

            <label>Dirección de envío</label>
            <input type="text" name="direccion" required placeholder="Calle/Carrera, número, barrio">

            <label>Departamento</label>
            <select name="departamento" id="sel-departamento" required>
              <option value="">Selecciona un departamento...</option>
            </select>

            <label>Ciudad</label>
            <input type="text" name="ciudad" id="input-ciudad" list="lista-ciudades" required
                   placeholder="Primero elige el departamento" autocomplete="off" disabled>
            <datalist id="lista-ciudades"></datalist>

            <button type="submit">Continuar al pago</button>
          </form>
        </div>

        <script>
          // Precio escalonado por volumen (Plan B) — mismos tramos que en el servidor.
          const ESCALONES = ${JSON.stringify(ESCALONES_DESCUENTO)};
          const PRECIO_BASE = ${PRECIO_BASICO_COP};
          const inputCantidad = document.getElementById("input-cantidad");
          const descuentoInfo = document.getElementById("descuento-info");

          function actualizarDescuento() {
            const cantidad = Math.max(1, parseInt(inputCantidad.value, 10) || 1);
            const escalon = ESCALONES.find((e) => cantidad >= e.minimo);
            const total = escalon.precio * cantidad;
            if (escalon.descuento) {
              descuentoInfo.innerHTML =
                "<b>¡Descuento por volumen aplicado! " + escalon.descuento + " off</b>" +
                "$" + escalon.precio.toLocaleString("es-CO") + " COP por tarjeta × " + cantidad +
                " = $" + total.toLocaleString("es-CO") + " COP total (antes $" +
                (PRECIO_BASE * cantidad).toLocaleString("es-CO") + ")";
              descuentoInfo.classList.add("activo");
            } else {
              descuentoInfo.classList.remove("activo");
            }
          }
          inputCantidad.addEventListener("input", actualizarDescuento);
          actualizarDescuento();

          // Departamentos y ciudades de Colombia — el usuario elige primero el
          // departamento, y la ciudad se autocompleta filtrando solo las de ese
          // departamento (igual que en cualquier formulario de dirección).
          const COLOMBIA_CIUDADES = ${JSON.stringify(COLOMBIA_CIUDADES)};

          const selDepto = document.getElementById("sel-departamento");
          const inputCiudad = document.getElementById("input-ciudad");
          const listaCiudades = document.getElementById("lista-ciudades");

          Object.keys(COLOMBIA_CIUDADES).forEach((depto) => {
            const opt = document.createElement("option");
            opt.value = depto;
            opt.textContent = depto;
            selDepto.appendChild(opt);
          });

          selDepto.addEventListener("change", () => {
            listaCiudades.innerHTML = "";
            inputCiudad.value = "";
            const ciudades = COLOMBIA_CIUDADES[selDepto.value] || [];
            if (ciudades.length) {
              inputCiudad.disabled = false;
              inputCiudad.placeholder = "Escribe para buscar tu ciudad...";
              ciudades.forEach((c) => {
                const opt = document.createElement("option");
                opt.value = c;
                listaCiudades.appendChild(opt);
              });
            } else {
              inputCiudad.disabled = true;
              inputCiudad.placeholder = "Primero elige el departamento";
            }
          });
        </script>
      </body>
    </html>
  `);
});

app.post("/pedido", limitarIntentos(20, 15), (req, res) => {
  const { incluirPro, planProTipo, cantidad } = req.body;
  const [nombreNegocio, email, telefono, direccion, ciudad, departamento] = [["nombreNegocio", 80], ["email", 120], ["telefono", 20], ["direccion", 160], ["ciudad", 60], ["departamento", 60]]
    .map(([campo, max]) => String(req.body[campo] || "").trim().slice(0, max));
  if (!nombreNegocio || !email || !telefono || !direccion || !ciudad || !departamento) {
    return res.status(400).send("Faltan datos del pedido.");
  }

  const cantidadLimpia = Math.min(500, Math.max(1, parseInt(cantidad, 10) || 1));
  const escalon = precioTarjetaPorCantidad(cantidadLimpia);
  const proIncluido = incluirPro === "si";
  const tipoProElegido = planProTipo === "anual" ? "anual" : "mensual";
  const precioProElegido = tipoProElegido === "anual" ? PRECIO_PRO_ANUAL_COP : PRECIO_PRO_COP;
  const monto = escalon.precio * cantidadLimpia + (proIncluido ? precioProElegido : 0);

  const pedidos = leerPedidos();
  const id = generarToken();
  pedidos[id] = {
    nombreNegocio, email, telefono, direccion, ciudad, departamento,
    cantidad: cantidadLimpia,
    precioUnidad: escalon.precio,
    descuentoAplicado: escalon.descuento,
    proIncluido,
    planProTipo: proIncluido ? tipoProElegido : null,
    monto,
    estado: "pendiente", // pendiente | aprobado | rechazado
    creado: new Date().toISOString(),
  };
  guardarPedidos(pedidos);

  res.redirect(`/pagar/${id}`);
});

// Página de pago — embebe el widget oficial de Wompi con la firma de integridad
// calculada en el servidor (nunca se expone el secreto al navegador).
app.get("/pagar/:id", (req, res) => {
  const pedidos = leerPedidos();
  const pedido = pedidos[req.params.id];
  if (!pedido) return res.status(404).send("Pedido no encontrado.");

  if (!process.env.WOMPI_PUBLIC_KEY || !process.env.WOMPI_INTEGRITY_SECRET) {
    return res.status(500).send(
      "Los pagos todavía no están configurados. Faltan WOMPI_PUBLIC_KEY y/o " +
      "WOMPI_INTEGRITY_SECRET como variables de entorno en Render."
    );
  }

  const referencia = `tapin-${req.params.id}`;
  const montoCentavos = pedido.monto * 100;
  const moneda = "COP";
  const firma = firmaIntegridadWompi(referencia, montoCentavos, moneda);
  const redirectUrl = `${req.protocol}://${req.get("host")}/pago-confirmado?pedido=${req.params.id}`;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Pagar — Tapin</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:18px;padding:34px 30px;max-width:420px;width:100%;text-align:center;
               box-shadow:0 10px 40px rgba(0,0,0,0.08);}
          h1{font-size:1.1rem;color:${MARCA.texto};margin:14px 0 6px;}
          .resumen{background:${MARCA.crema};border-radius:10px;padding:16px;margin:18px 0;text-align:left;font-size:0.85rem;color:${MARCA.textoSuave};}
          .resumen b{color:${MARCA.texto};}
          .monto{font-size:1.6rem;font-weight:800;color:${MARCA.verde};margin:12px 0;}
          button{width:100%;background:${MARCA.verde};color:#fff;border:none;padding:14px;border-radius:10px;
                 font-weight:700;font-size:0.95rem;cursor:pointer;margin-top:6px;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 26)}</div>
          <h1>Confirma tu pago</h1>
          <div class="resumen">
            <div><b>Negocio:</b> ${escaparHtml(pedido.nombreNegocio)}</div>
            <div><b>Envío a:</b> ${escaparHtml(pedido.direccion)}, ${escaparHtml(pedido.ciudad)}, ${escaparHtml(pedido.departamento)}</div>
            <div style="margin-top:8px;">
              <b>Tarjeta de reseñas NFC:</b> ${Number(pedido.cantidad) || 1} tarjeta${(pedido.cantidad || 1) > 1 ? "s" : ""}
              × $${(pedido.precioUnidad || PRECIO_BASICO_COP).toLocaleString("es-CO")} COP c/u
            </div>
            ${pedido.descuentoAplicado ? `<div style="color:#3F4A3D;">✓ Descuento por volumen aplicado: ${pedido.descuentoAplicado} off por tarjeta</div>` : ""}
            ${pedido.proIncluido ? `<div><b>Plan Pro ${pedido.planProTipo === "anual" ? "anual" : "primer mes"}:</b> $${(pedido.planProTipo === "anual" ? PRECIO_PRO_ANUAL_COP : PRECIO_PRO_COP).toLocaleString("es-CO")} COP</div>` : ""}
          </div>
          <div class="monto">$${pedido.monto.toLocaleString("es-CO")} COP</div>

          <form action="https://checkout.wompi.co/p/" method="GET">
            <input type="hidden" name="public-key" value="${process.env.WOMPI_PUBLIC_KEY}" />
            <input type="hidden" name="currency" value="${moneda}" />
            <input type="hidden" name="amount-in-cents" value="${montoCentavos}" />
            <input type="hidden" name="reference" value="${referencia}" />
            <input type="hidden" name="signature:integrity" value="${firma}" />
            <input type="hidden" name="redirect-url" value="${redirectUrl}" />
            <input type="hidden" name="shipping-address:address-line-1" value="${escaparHtml(pedido.direccion)}" />
            <input type="hidden" name="shipping-address:city" value="${escaparHtml(pedido.ciudad)}" />
            <input type="hidden" name="shipping-address:region" value="${escaparHtml(pedido.departamento)}" />
            <input type="hidden" name="shipping-address:phone-number" value="${escaparHtml(pedido.telefono)}" />
            <input type="hidden" name="shipping-address:country" value="CO" />
            <button type="submit">Pagar con Wompi</button>
          </form>
        </div>
      </body>
    </html>
  `);
});

// Wompi redirige aquí después del pago, con ?id=TRANSACTION_ID en la URL.
// Consultamos el estado real de la transacción contra la API de Wompi (nunca
// confiamos solo en lo que diga la URL, porque se podría manipular).
// Verifica que un aviso de webhook realmente venga de Wompi (y no de cualquiera
// que le pegue a la URL). Compara un checksum SHA256 calculado con el "Secreto
// de Eventos" (distinto del Secreto de Integridad) que Wompi te da en su panel.
// Basado en el algoritmo documentado por Wompi — si algo no cuadra, revisa su
// documentación oficial de eventos antes de confiar ciegamente en producción.
function verificarChecksumWompi(payload) {
  if (!process.env.WOMPI_EVENTS_SECRET) return false;
  const firmados = payload?.signature?.properties;
  if (!Array.isArray(firmados)) return false;
  // El aviso aprueba pedidos y entrega códigos: estos datos deben venir firmados.
  if (!["transaction.id", "transaction.status", "transaction.amount_in_cents"].every((p) => firmados.includes(p))) return false;

  try {
    const valores = payload.signature.properties.map((ruta) => {
      // Cada "ruta" es algo como "transaction.id" o "transaction.status" —
      // navegamos el objeto payload.data siguiendo esos nombres.
      return ruta.split(".").reduce((obj, key) => (obj ? obj[key] : undefined), payload.data);
    });
    const cadena = valores.join("") + payload.timestamp + process.env.WOMPI_EVENTS_SECRET;
    const checksumCalculado = crypto.createHash("sha256").update(cadena).digest("hex").toUpperCase();
    return checksumCalculado === String(payload.signature.checksum).toUpperCase();
  } catch (err) {
    console.error("Error verificando checksum de Wompi:", err.message);
    return false;
  }
}

// ---------- Verificación de pagos con Wompi ----------
// Wompi exige la llave PRIVADA (solo en el servidor) para consultar una
// transacción; sin ella responde 404. Todas las llaves deben ser del mismo
// ambiente: "test" (pruebas) o "prod" (real).
function ambienteLlaveWompi(llave) {
  const partes = /^(?:(?:pub|prv)_(test|prod)_|(test|prod)_events_)/.exec(llave || "");
  return partes ? partes[1] || partes[2] : null;
}
function idTransaccionWompiValido(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

// Devuelve la transacción, o null si no se pudo consultar. null significa
// "no sabemos": nunca se debe tomar como pago aprobado ni como rechazado.
async function consultarTransaccionWompi(id) {
  if (!idTransaccionWompiValido(id)) return null;
  const ambiente = ambienteLlaveWompi(process.env.WOMPI_PUBLIC_KEY);
  const privada = process.env.WOMPI_PRIVATE_KEY || "";
  if (!ambiente || !privada.startsWith(`prv_${ambiente}_`)) {
    console.error("[Wompi] Falta WOMPI_PRIVATE_KEY o no es del mismo ambiente que WOMPI_PUBLIC_KEY.");
    return null;
  }
  try {
    const resp = await fetch(`${baseWompi()}/transactions/${id}`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${privada}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      console.error(`[Wompi] La consulta de la transacción respondió ${resp.status}.`);
      return null;
    }
    const tx = (await resp.json())?.data;
    return tx?.id === id ? tx : null;
  } catch (err) {
    console.error("[Wompi] Error consultando transacción:", err.message);
    return null;
  }
}

// Aplica una transacción ya verificada (por el webhook o por la consulta con
// llave privada) a su pedido. Devuelve false si no corresponde a ese pedido.
// No tiene ningún "await" entre leer y guardar: así el webhook y la página no
// se pisan, y los códigos y el correo salen una sola vez.
function aplicarPagoPedido(pedidoId, tx, baseUrl) {
  const pedidos = leerPedidos();
  if (!Object.hasOwn(pedidos, pedidoId)) return false;
  const pedido = pedidos[pedidoId];
  if (
    !idTransaccionWompiValido(tx.id) ||
    tx.reference !== `tapin-${pedidoId}` ||
    tx.amount_in_cents !== pedido.monto * 100 ||
    tx.currency !== "COP"
  ) {
    console.error(`[pago Wompi] La transacción no corresponde al pedido ${pedidoId}: no se aplicó.`);
    return false;
  }

  if (tx.status === "APPROVED" && pedido.codigosGenerados) {
    // Ya se entregaron los códigos: no se repiten ni los códigos ni el correo.
    if (pedido.estado !== "aprobado") {
      pedido.estado = "aprobado";
      guardarPedidos(pedidos);
    }
  } else if (tx.status === "APPROVED") {
    const cantidadComprada = pedido.cantidad || 1;
    const codigos = leerCodigos();
    const nuevosCodigos = [];
    for (let i = 0; i < cantidadComprada; i++) {
      let nuevo;
      do {
        nuevo = generarCodigo();
      } while (codigos[nuevo]);
      codigos[nuevo] = {
        activado: false,
        creado: new Date().toISOString(),
        proIncluido: pedido.proIncluido || false,
        planProTipo: pedido.planProTipo || null,
      };
      nuevosCodigos.push(nuevo);
    }
    guardarCodigos(codigos);
    pedido.codigosGenerados = nuevosCodigos;

    pedido.estado = "aprobado";
    guardarPedidos(pedidos);

    const filasCodigos = nuevosCodigos
      .map((c) => `<li style="margin-bottom:8px;"><b style="letter-spacing:0.05em;">${c}</b> — <a href="${baseUrl}/activar/${c}">Activar esta tarjeta</a></li>`)
      .join("");
    enviarEmail(
      pedido.email,
      nuevosCodigos.length === 1 ? "Tu código de activación Tapin" : `Tus ${nuevosCodigos.length} códigos de activación Tapin`,
      `<div style="font-family:-apple-system,Arial,sans-serif;max-width:460px;">
         <h2 style="color:${MARCA.verdeOscuro};">¡Gracias por tu compra, ${escaparHtml(pedido.nombreNegocio)}!</h2>
         <p>Tu pago fue aprobado. Cuando te llegue${nuevosCodigos.length > 1 ? "n" : ""} la${nuevosCodigos.length > 1 ? "s" : ""} tarjeta${nuevosCodigos.length > 1 ? "s" : ""} física${nuevosCodigos.length > 1 ? "s" : ""}, activa cada una con su link:</p>
         <ul style="padding-left:18px;">${filasCodigos}</ul>
         <p style="font-size:0.8rem;color:#888;">Si tienes más de una tarjeta, usa el mismo correo al activarlas para verlas todas juntas en <a href="${baseUrl}/mis-negocios">tu panel</a>.</p>
       </div>`
    ).catch((err) => console.error("[pago Wompi] Error enviando códigos:", err.message));
  } else if ((tx.status === "DECLINED" || tx.status === "ERROR") && pedido.estado !== "aprobado") {
    // Un intento fallido que llega tarde nunca quita un pago ya aprobado.
    pedido.estado = "rechazado";
    guardarPedidos(pedidos);
  }
  return true;
}

// Wompi le pega a esta URL automáticamente cada vez que cambia el estado de una
// transacción — así el pedido se marca como pagado aunque el cliente cierre el
// navegador antes de volver a /pago-confirmado.
// Configúrala en Wompi: Desarrollo → "URL de Eventos" → pega esta URL completa:
// https://tu-dominio.com/webhook/wompi
app.post("/webhook/wompi", (req, res) => {
  const payload = req.body;

  if (!verificarChecksumWompi(payload)) {
    console.error("[webhook Wompi] checksum inválido o secreto no configurado — aviso ignorado.");
    return res.status(400).json({ ok: false, motivo: "Checksum inválido." });
  }

  const ambiente = ambienteLlaveWompi(process.env.WOMPI_PUBLIC_KEY);
  const ambienteSecreto = ambienteLlaveWompi(process.env.WOMPI_EVENTS_SECRET) || ambiente;
  if (!ambiente || payload.environment !== ambiente || ambienteSecreto !== ambiente) {
    console.error("[webhook Wompi] el aviso o las llaves son de ambientes distintos — aviso ignorado.");
    return res.status(400).json({ ok: false, motivo: "Ambiente incorrecto." });
  }

  const transaccion = payload?.data?.transaction;
  if (!transaccion) return res.status(400).json({ ok: false, motivo: "Sin datos de transacción." });

  // La referencia que generamos al crear el pedido tiene el formato "tapin-ID".
  const referencia = transaccion.reference || "";
  const pedidoId = referencia.startsWith("tapin-") ? referencia.slice("tapin-".length) : null;

  if (pedidoId && aplicarPagoPedido(pedidoId, transaccion, `${req.protocol}://${req.get("host")}`)) {
    console.log(`[webhook Wompi] pedido ${pedidoId}: aviso "${transaccion.status}" procesado`);
  }

  // Wompi solo necesita un 200 OK para saber que el aviso llegó bien.
  res.status(200).json({ ok: true });
});

app.get("/pago-confirmado", async (req, res) => {
  const pedidoId = typeof req.query.pedido === "string" ? req.query.pedido : "";
  const tx = await consultarTransaccionWompi(req.query.id);
  const baseUrl = `${req.protocol}://${req.get("host")}`;
  const estado = tx && aplicarPagoPedido(pedidoId, tx, baseUrl) ? tx.status : "desconocido";

  // Se lee DESPUÉS de la consulta, para incluir lo que haya guardado el webhook.
  const pedidos = leerPedidos();
  const pedido = Object.hasOwn(pedidos, pedidoId) ? pedidos[pedidoId] : null;
  let mensaje = "Estamos confirmando tu pago. No pagues de nuevo: espera unos minutos y recarga esta página.";
  if (estado === "VOIDED") {
    mensaje = "Este pago fue anulado.";
  } else if (pedido?.estado === "aprobado") {
    mensaje = pedido.proIncluido
      ? "¡Pago aprobado! Tu tarjeta Tapin va en camino, con tu primer mes de Plan Pro ya incluido."
      : "¡Pago aprobado! Tu tarjeta Tapin va en camino.";
  } else if (estado === "DECLINED" || estado === "ERROR") {
    mensaje = "El pago no pudo procesarse. Puedes intentar de nuevo.";
  } else if (estado === "PENDING") {
    mensaje = "Tu pago está siendo procesado. Te avisamos por correo cuando se confirme.";
  } else if (pedido?.estado === "rechazado") {
    // No se pudo consultar, pero el aviso firmado de Wompi ya dijo que no pasó.
    mensaje = "Wompi nos avisó que el pago no pasó. Si ves el cobro en tu cuenta, no pagues de nuevo: escríbenos.";
  }

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Confirmación de pago — Tapin</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:18px;padding:34px 30px;max-width:400px;width:100%;text-align:center;
               box-shadow:0 10px 40px rgba(0,0,0,0.08);}
          h1{font-size:1.15rem;color:${MARCA.texto};margin:16px 0 8px;}
          p{color:${MARCA.textoSuave};font-size:0.88rem;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 26)}</div>
          <h1>${mensaje}</h1>
          <p>Si tienes dudas sobre tu pedido, contáctanos con tu correo de referencia.</p>
        </div>
      </body>
    </html>
  `);
});

// ---------- Mejorar a Pro pagando directamente desde el panel ----------
// Un negocio en Plan Básico puede pagar su primer mes de Pro sin que Samuel
// tenga que activarlo a mano. Usa el mismo Web Checkout que /pagar/:id.
app.get("/mejorar-a-pro/:slug", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  // El plan de Tapin ya trae todo: el Plan Pro viejo no aplica (y su anual era más barato).
  if (negocio.planRestaurante) return res.status(409).send("Tu plan de Tapin ya incluye todo. Tu mensualidad se maneja en la sección Suscripción de tu panel.");
  // Si ya es Pro, normalmente lo mandamos a su panel — pero si está pidiendo
  // renovar el anual explícitamente (?plan=anual), lo dejamos pasar, para que
  // pueda renovar antes de que venza sin tener que esperar a quedarse sin Pro.
  if (esPro(negocio) && req.query.plan !== "anual") {
    return res.redirect(`/mi-panel/${slug}?key=${req.query.key}`);
  }
  if (!process.env.WOMPI_PUBLIC_KEY) {
    return res.status(500).send("Los pagos todavía no están configurados. Contacta a Tapin.");
  }

  const moneda = "COP";
  const esAnual = req.query.plan === "anual";

  // El precio MENSUAL depende de cuántas tarjetas en Pro va a tener el
  // negocio DESPUÉS de esta mejora (los que ya tiene + este nuevo). El
  // ANUAL es un precio fijo, pago único, sin importar cuántas tarjetas tenga.
  const todosNegociosUpgrade = todosLosNegocios();
  const correoUpgrade = String(negocio.email || "").trim().toLowerCase();
  const localesProExistentes = Object.values(todosNegociosUpgrade).filter(
    (n) => esPro(n) && String(n.email || "").trim().toLowerCase() === correoUpgrade
  ).length;
  const totalLocalesTrasUpgrade = localesProExistentes + 1;
  const escalonUpgrade = ESCALONES_PRO.find((e) => totalLocalesTrasUpgrade >= e.minimo) || ESCALONES_PRO[ESCALONES_PRO.length - 1];
  const precioProAplicable = esAnual ? PRECIO_PRO_ANUAL_COP : escalonUpgrade.precio;
  const montoCentavos = precioProAplicable * 100;
  const referencia = `tapin-upgrade-${esAnual ? "anual-" : ""}${slug}-${Date.now()}`;
  const firma = firmaIntegridadWompi(referencia, montoCentavos, moneda);
  const redirectUrl = `${req.protocol}://${req.get("host")}/mejorar-a-pro/${slug}/confirmar?key=${req.query.key}`;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Mejorar a Pro — ${escaparHtml(negocio.nombre)}</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:18px;padding:34px 30px;max-width:420px;width:100%;text-align:center;
               box-shadow:0 10px 40px rgba(0,0,0,0.08);}
          h1{font-size:1.1rem;color:${MARCA.texto};margin:14px 0 10px;}
          p{color:${MARCA.textoSuave};font-size:0.85rem;}
          ul{text-align:left;font-size:0.85rem;color:${MARCA.texto};margin:16px 0;padding-left:20px;line-height:1.7;}
          .monto{font-size:1.6rem;font-weight:800;color:${MARCA.verde};margin:14px 0;}
          button{width:100%;background:${MARCA.verde};color:#fff;border:none;padding:14px;border-radius:10px;
                 font-weight:700;font-size:0.95rem;cursor:pointer;margin-top:6px;}
          .volver{display:inline-block;margin-top:16px;font-size:0.8rem;color:${MARCA.textoSuave};}
          .toggle-plan{display:flex;background:${MARCA.crema};border-radius:10px;padding:4px;margin:16px 0;}
          .toggle-plan a{flex:1;text-align:center;padding:9px 0;border-radius:8px;font-size:0.82rem;font-weight:700;
                         text-decoration:none;color:${MARCA.textoSuave};}
          .toggle-plan a.activo{background:${MARCA.verdeOscuro};color:#fff;}
          .ahorro-badge{display:inline-block;background:${MARCA.oro};color:#fff;font-size:0.68rem;font-weight:800;
                        padding:3px 10px;border-radius:100px;margin-left:6px;vertical-align:middle;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 26)}</div>
          <h1>Mejora ${escaparHtml(negocio.nombre)} a Plan Pro</h1>

          <div class="toggle-plan">
            <a href="/mejorar-a-pro/${slug}?key=${req.query.key}" class="${!esAnual ? "activo" : ""}">Mensual</a>
            <a href="/mejorar-a-pro/${slug}?key=${req.query.key}&plan=anual" class="${esAnual ? "activo" : ""}">Anual</a>
          </div>

          ${esAnual
            ? `<p>Pagas una sola vez y quedas activo los próximos 12 meses — sin cobros automáticos ni tarjeta que registrar.</p>`
            : `<p>Pagas el primer mes ahora y queda activo de inmediato. Los meses siguientes se cobran automáticamente a la tarjeta que registres después de este pago.</p>`}
          <ul>
            <li>Gráfica de horas pico</li>
            <li>Reputación: positivas vs. quejas privadas</li>
            <li>Actividad reciente al detalle</li>
            <li>Recomendaciones automáticas</li>
            <li>Alertas instantáneas y exportes</li>
          </ul>
          <div class="monto">
            $${precioProAplicable.toLocaleString("es-CO")} COP<span style="font-size:0.9rem;font-weight:600;color:${MARCA.textoSuave};">${esAnual ? "/año" : "/mes"}</span>
            ${esAnual ? `<span class="ahorro-badge">10% más barato</span>` : ""}
          </div>
          ${!esAnual && totalLocalesTrasUpgrade >= 4 ? `<p style="font-size:0.78rem;color:${MARCA.oro};">Esta es tu ${totalLocalesTrasUpgrade}ª tarjeta en Plan Pro — aplica la tarifa de ${totalLocalesTrasUpgrade} o más tarjetas.</p>` : ""}

          <form action="https://checkout.wompi.co/p/" method="GET">
            <input type="hidden" name="public-key" value="${process.env.WOMPI_PUBLIC_KEY}" />
            <input type="hidden" name="currency" value="${moneda}" />
            <input type="hidden" name="amount-in-cents" value="${montoCentavos}" />
            <input type="hidden" name="reference" value="${referencia}" />
            <input type="hidden" name="signature:integrity" value="${firma}" />
            <input type="hidden" name="redirect-url" value="${redirectUrl}" />
            <input type="hidden" name="customer-data:email" value="${escaparHtml(negocio.email || "")}" />
            <button type="submit">Pagar y activar Pro</button>
          </form>
          <a class="volver" href="/mi-panel/${slug}?key=${req.query.key}">&larr; Volver a mi panel</a>
        </div>
      </body>
    </html>
  `);
});

// Confirma el pago de la mejora a Pro: consulta el estado real en Wompi (nunca
// confía en el query string por sí solo), y si fue aprobado, activa el plan
// Pro del negocio y lo manda a registrar su tarjeta para el cobro mensual.
app.get("/mejorar-a-pro/:slug/confirmar", async (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  if (negocio.planRestaurante) return res.status(409).send("Tu plan de Tapin ya incluye todo.");

  const tx = await consultarTransaccionWompi(req.query.id);
  // Se vuelve a leer DESPUÉS de la consulta, para no pisar cambios recientes.
  const negocioActual = obtenerNegocio(slug);
  if (!negocioActual) return res.status(404).send("Negocio no encontrado.");

  // La referencia debe ser exactamente "tapin-upgrade-[anual-]SLUG-FECHA".
  const referencia = String(tx?.reference || "");
  const esDe = (prefijo) => referencia.startsWith(prefijo) && /^\d+$/.test(referencia.slice(prefijo.length));
  const esAnual = esDe(`tapin-upgrade-anual-${slug}-`);
  const montoOk = esAnual
    ? tx?.amount_in_cents === PRECIO_PRO_ANUAL_COP * 100
    : ESCALONES_PRO.some((e) => tx?.amount_in_cents === e.precio * 100);
  const corresponde = (esAnual || esDe(`tapin-upgrade-${slug}-`)) && montoOk && tx?.currency === "COP";
  const estado = corresponde ? tx.status : "desconocido";

  // Cada transacción se aplica una sola vez: recargar no suma otro año.
  const yaAplicadas = negocioActual.transaccionesPro || [];
  if (estado === "APPROVED" && !yaAplicadas.includes(tx.id)) {
    const transaccionesPro = [...yaAplicadas, tx.id];
    if (esAnual) {
      const unAnioDespues = new Date();
      unAnioDespues.setFullYear(unAnioDespues.getFullYear() + 1);
      guardarCambiosNegocio(slug, negocioActual, {
        plan: "pro",
        billingType: "anual",
        proAnualHasta: unAnioDespues.toISOString(),
        transaccionesPro,
      });
      registrarAuditoria(slug, negocioActual, `Mejoraste a Plan Pro anual (vence ${unAnioDespues.toLocaleDateString("es-CO")})`);
    } else {
      guardarCambiosNegocio(slug, negocioActual, { plan: "pro", billingType: "mensual", transaccionesPro });
      registrarAuditoria(slug, negocioActual, "Mejoraste a Plan Pro");
    }
  }

  const negocioActualizado = obtenerNegocio(slug);
  // Se decide por ESTE pago, no con esPro(): esPro() siempre devuelve true.
  const pagoAprobado = estado === "APPROVED";

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Confirmación — ${escaparHtml(negocio.nombre)}</title>
        <style>
          *{box-sizing:border-box;}
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:18px;padding:34px 30px;max-width:400px;width:100%;text-align:center;
               box-shadow:0 10px 40px rgba(0,0,0,0.08);}
          h1{font-size:1.15rem;color:${MARCA.texto};margin:16px 0 8px;}
          p{color:${MARCA.textoSuave};font-size:0.88rem;}
          a.boton{display:inline-block;margin-top:16px;background:${MARCA.verde};color:#fff;text-decoration:none;
                  padding:12px 20px;border-radius:10px;font-weight:700;font-size:0.88rem;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 26)}</div>
          ${pagoAprobado
            ? (negocioActualizado.billingType === "anual"
                ? `<h1>¡Listo! ${escaparHtml(negocio.nombre)} ya está en Plan Pro.</h1>
                   <p>Pagaste el año completo — queda activo hasta el ${new Date(negocioActualizado.proAnualHasta).toLocaleDateString("es-CO")}, sin cobros automáticos ni tarjeta que registrar.</p>
                   <a class="boton" href="/mi-panel/${slug}?key=${req.query.key}">Ir a mi panel</a>`
                : `<h1>¡Listo! ${escaparHtml(negocio.nombre)} ya está en Plan Pro.</h1>
                   <p>Ahora registra tu tarjeta para que el cobro de los próximos meses sea automático.</p>
                   <a class="boton" href="/suscripcion/${slug}?key=${req.query.key}">Registrar tarjeta para el cobro mensual</a>`)
            : estado === "PENDING"
              ? `<h1>Tu pago está siendo procesado</h1><p>No pagues de nuevo. Espera unos minutos y recarga esta página para activar el plan.</p>`
              : ["DECLINED", "ERROR", "VOIDED"].includes(estado)
                ? `<h1>${estado === "VOIDED" ? "Este pago fue anulado" : "El pago no pudo procesarse"}</h1><p>Puedes intentarlo de nuevo.</p>
                   <a class="boton" href="/mejorar-a-pro/${slug}?key=${req.query.key}${esAnual ? "&plan=anual" : ""}">Intentar de nuevo</a>`
                : `<h1>Estamos confirmando tu pago</h1><p>No pagues de nuevo. Espera unos minutos y recarga esta página.</p>`}
        </div>
      </body>
    </html>
  `);
});


// Wompi maneja suscripciones así: el dueño del negocio registra su tarjeta UNA
// sola vez (se tokeniza, nunca guardamos el número real), Wompi nos da un
// "payment_source_id" reutilizable, y luego cada mes el SERVIDOR le cobra a esa
// fuente de pago directamente vía API — sin que el dueño tenga que volver a
// ingresar nada. Necesitas UNA variable de entorno nueva en Render:
//   WOMPI_PRIVATE_KEY → tu "Llave privada" (prv_test_... o prv_prod_...),
//   distinta de la pública y de los secretos de integridad/eventos. Se usa
//   SOLO aquí en el servidor — nunca se envía al navegador.

function baseWompi() {
  return (process.env.WOMPI_PUBLIC_KEY || "").startsWith("pub_prod_")
    ? "https://production.wompi.co/v1"
    : "https://sandbox.wompi.co/v1";
}
function sumarUnMes(fechaISO) {
  const f = fechaISO ? new Date(fechaISO) : new Date();
  f.setMonth(f.getMonth() + 1);
  return f.toISOString();
}
// Guarda cambios sobre un negocio siguiendo el mismo patrón que /editar/:slug:
// si el negocio venía fijo en NEGOCIOS (no en codigos.json), crea el override
// ahí para poder persistir el dato sin tocar server.js ni redesplegar.
function guardarCambiosNegocio(slug, negocio, cambios) {
  const codigos = leerCodigos();
  if (!codigos[slug]) codigos[slug] = { activado: true, creado: new Date().toISOString() };
  codigos[slug].activado = true;
  codigos[slug].negocio = { ...negocio, ...cambios };
  guardarCodigos(codigos);
}

// Idea 22: registro simple de cambios importantes en tu propia cuenta — no
// es auditoría de nadie más, solo tu propio historial para tener orden.
function registrarAuditoria(slug, negocio, texto) {
  const datos = leerDatos();
  if (!datos[slug]) datos[slug] = { total: 0, eventos: [] };
  if (!datos[slug].auditoria) datos[slug].auditoria = [];
  datos[slug].auditoria.push({
    texto,
    fechaLegible: new Date().toLocaleString("es-CO", { timeZone: zonaDe(negocio), day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }),
  });
  guardarDatos(datos);
}

// Auditoría a nivel de TODO el sistema (no de un solo negocio) — para
// acciones que solo el administrador puede hacer: crear/quitar negocios,
// generar códigos, cambiar planes a mano. Antes no quedaba ningún rastro de
// quién hizo qué cambio administrativo ni cuándo.
const AUDITORIA_GLOBAL_FILE = path.join(DATA_DIR, "auditoria-global.json");
function registrarAuditoriaGlobal(accion, detalle, req) {
  let registros = [];
  try {
    if (fs.existsSync(AUDITORIA_GLOBAL_FILE)) registros = leerJsonSeguro(AUDITORIA_GLOBAL_FILE, []);
  } catch {
    registros = [];
  }
  registros.push({
    accion,
    detalle,
    ip: req ? req.ip : null,
    fechaISO: new Date().toISOString(),
    fechaLegible: new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" }),
  });
  if (registros.length > 5000) registros = registros.slice(-5000); // no crece sin control
  escribirJsonSeguro(AUDITORIA_GLOBAL_FILE, registros);
}

// Página donde el dueño de un negocio Pro registra su tarjeta una sola vez,
// usando el Widget de Wompi en modo "tokenize" (no cobra nada en este paso).
app.get("/suscripcion/:slug", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  if (!esPro(negocio)) {
    return res.status(402).send("Esta página es solo para negocios en Plan Pro.");
  }

  const sus = negocio.suscripcion;
  const activa = !!(sus && sus.activa && sus.paymentSourceId);
  const cancelada = !!(sus && !sus.activa && sus.vigenteHasta);
  const esAnual = negocio.billingType === "anual";
  const precioProAplicable = precioMensualDe(slug, negocio);
  const prueba = pedidosRestaurante.estadoPrueba(slug);
  const esRestaurante = !!negocio.planRestaurante;

  res.send(`
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${esRestaurante ? "Tu plan Tapin" : "Suscripción Pro"} — ${escaparHtml(negocio.nombre)}</title>
        <style>
          *{box-sizing:border-box;}
          @import url('https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Playfair+Display:ital,wght@0,600;0,700;1,600;1,700&display=swap');
          :root{--ink:#062e1e;--forest:#0d432b;--cream:#fbf6e9;--muted:#50695b;--line:#dedccc;--gold:#e8a623;}
          body{font-family:'DM Sans','Segoe UI',-apple-system,Arial,sans-serif;background:var(--cream);
               margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;}
          .box{background:#fff;border-radius:24px;padding:38px 34px;max-width:440px;width:100%;text-align:center;
               box-shadow:0 20px 50px rgba(9,49,30,.1);border:1px solid var(--line);}
          h1{font-family:'Playfair Display',Georgia,serif;font-size:1.5rem;color:var(--ink);margin:16px 0 4px;letter-spacing:-.02em;}
          p{color:var(--muted);font-size:0.9rem;line-height:1.55;}
          .estado{padding:14px 18px;border-radius:14px;font-weight:700;margin:18px 0;font-size:0.85rem;}
          .estado.ok{background:#e7f0ea;color:var(--forest);}
          .estado.cancelada{background:#fff4e0;color:#8a5a00;}
          .btn{display:inline-block;width:100%;border-radius:999px;padding:14px 20px;font-weight:700;font-size:.9rem;
               text-decoration:none;cursor:pointer;border:none;box-sizing:border-box;margin-top:10px;}
          .btn-principal{background:var(--gold);color:var(--ink);box-shadow:0 10px 20px rgba(232,166,35,.28);}
          .btn-secundario{background:#fff;color:var(--ink);border:1.5px solid var(--line);}
          .btn-peligro{background:#fff;color:#a83a2b;border:1.5px solid #f0d0c8;}
          .divisor{height:1px;background:var(--line);margin:22px 0;}
        </style>
      </head>
      <body>
        <div class="box">
          <div class="logo">${logoSvg(MARCA.verdeOscuro, 34)}</div>
          <h1>${esRestaurante ? "Tu plan Tapin" : "Suscripción Plan Pro"}</h1>
          <p style="margin-top:-6px;">${escaparHtml(negocio.nombre)}</p>
          ${prueba && !prueba.vencida ? `<div class="estado ok">Estás en tu prueba gratis hasta el <b>${new Date(prueba.hasta).toLocaleDateString("es-CO", { timeZone: "America/Bogota" })}</b>. El primer cobro se hace ese día, no antes.</div>` : ""}
          ${prueba && prueba.vencida ? `<div class="estado cancelada">${cobroFallido(slug) ? "No pudimos cobrar con tu tarjeta. Pon otra para volver a usar Tapin." : "Tu prueba gratis terminó. Agrega tu tarjeta para volver a usar Tapin."}</div>` : ""}
          ${sus && sus.activa && sus.ultimoError && !cobroFallido(slug) ? `<div class="estado cancelada">Tu último cobro fue rechazado. Lo volvemos a intentar en unos días; si quieres, pon otra tarjeta abajo.</div>` : ""}

          ${esAnual ? `
            <div class="estado ok">Plan Pro anual — pago único, sin cobros automáticos.</div>
            <p>Vence el <b>${negocio.proAnualHasta ? new Date(negocio.proAnualHasta).toLocaleDateString("es-CO") : "—"}</b>. Como ya pagaste el año completo, no hay nada que cobrar ni cancelar — simplemente no se renueva sola cuando termine, a menos que vuelvas a pagar.</p>
            <p style="font-size:0.78rem;">¿Quieres bajar a Plan Básico antes de esa fecha de todas formas?</p>
            <form method="POST" action="/suscripcion/${slug}/bajar-anticipado?key=${req.query.key}" onsubmit="return confirm('¿Seguro que quieres bajar a Plan Básico ahora? Pierdes el resto de tu Plan Pro anual ya pagado, no se reembolsa.');">
              <button type="submit" class="btn btn-peligro">Bajar a Plan Básico ahora</button>
            </form>
          ` : activa ? `
            <div class="estado ok">Tarjeta registrada. Se cobra automáticamente $${precioProAplicable.toLocaleString("es-CO")} COP cada mes.</div>
            <p>Próximo cobro: <b>${sus.proximoCobro ? new Date(sus.proximoCobro).toLocaleDateString("es-CO") : "pendiente"}</b></p>
            <p style="font-size:0.8rem;">¿Cambiaste de tarjeta? Registra una nueva abajo y reemplaza la anterior.</p>
            <form method="POST" action="/suscripcion/${slug}/registrar?key=${req.query.key}">
              <script src="https://checkout.wompi.co/widget.js" data-render="button" data-widget-operation="tokenize" data-public-key="${process.env.WOMPI_PUBLIC_KEY || ""}"></script>
            </form>
            <div class="divisor"></div>
            <form method="POST" action="/suscripcion/${slug}/cancelar?key=${req.query.key}" onsubmit="return confirm('¿Seguro que quieres cancelar? Sigues teniendo Pro hasta el ${sus.proximoCobro ? new Date(sus.proximoCobro).toLocaleDateString("es-CO") : "final del período ya pagado"}, después bajas a Básico automáticamente, sin cobros nuevos.');">
              <button type="submit" class="btn btn-peligro">Cancelar suscripción</button>
            </form>
          ` : cancelada ? `
            <div class="estado cancelada">Cancelada — sigues en Pro hasta el <b>${new Date(sus.vigenteHasta).toLocaleDateString("es-CO")}</b>, después bajas a Básico sola, sin que hagas nada más.</div>
            <p>¿Cambiaste de opinión? Vuelve a registrar tu tarjeta para seguir en Pro sin interrupción.</p>
            <form method="POST" action="/suscripcion/${slug}/registrar?key=${req.query.key}">
              <script src="https://checkout.wompi.co/widget.js" data-render="button" data-widget-operation="tokenize" data-public-key="${process.env.WOMPI_PUBLIC_KEY || ""}"></script>
            </form>
          ` : `
            <p>Registra tu tarjeta una sola vez. <b>No se te cobra nada en este paso</b> — solo queda guardada para el cobro automático de $${precioProAplicable.toLocaleString("es-CO")} COP/mes.</p>
            <form method="POST" action="/suscripcion/${slug}/registrar?key=${req.query.key}">
              <script src="https://checkout.wompi.co/widget.js" data-render="button" data-widget-operation="tokenize" data-public-key="${process.env.WOMPI_PUBLIC_KEY || ""}"></script>
            </form>
          `}

          <a class="btn btn-secundario" href="/mi-panel/${slug}?key=${req.query.key}" style="margin-top:18px;">&larr; Volver a mi panel</a>
        </div>
      </body>
    </html>
  `);
});

// Recibe el token de la tarjeta (nunca el número en sí) y crea una "fuente de
// pago" (payment source) en Wompi: un identificador reutilizable para cobrar
// esa tarjeta después, sin volver a pedirle los datos al dueño del negocio.
app.post("/suscripcion/:slug/registrar", async (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  if (!process.env.WOMPI_PRIVATE_KEY) {
    return res.status(500).send("Falta configurar WOMPI_PRIVATE_KEY en Render (tu Llave privada de Wompi, no la pública).");
  }
  const wompiToken = req.body["wompi-token"];
  if (!wompiToken) {
    return res.status(400).send("No llegó el token de la tarjeta desde Wompi. Intenta de nuevo.");
  }

  try {
    const base = baseWompi();
    // 1. Pedimos los tokens de aceptación de términos y tratamiento de datos
    //    (Wompi los exige para crear una fuente de pago).
    const infoComercio = await fetch(`${base}/merchants/${process.env.WOMPI_PUBLIC_KEY}`).then((r) => r.json());
    const acceptanceToken = infoComercio?.data?.presigned_acceptance?.acceptance_token;
    const authToken = infoComercio?.data?.presigned_personal_data_auth?.acceptance_token;

    // 2. Creamos la fuente de pago con el token de la tarjeta.
    const resp = await fetch(`${base}/payment_sources`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.WOMPI_PRIVATE_KEY}` },
      body: JSON.stringify({
        type: "CARD",
        token: wompiToken,
        customer_email: negocio.email,
        acceptance_token: acceptanceToken,
        accept_personal_auth: authToken,
      }),
    });
    const data = await resp.json();
    const paymentSourceId = data?.data?.id;
    if (!paymentSourceId) {
      console.error("[suscripción] Wompi no devolvió payment_source:", JSON.stringify(data));
      return res.status(502).send("Wompi no pudo guardar la tarjeta. Intenta de nuevo o revisa que la tarjeta sea válida.");
    }

    // En prueba: el primer cobro es el día que termina la prueba. Si ya
    // terminó: se cobra en la próxima pasada del cobro mensual (hoy mismo).
    // Si cambia de tarjeta estando al día, se mantiene la fecha que ya tenía.
    const prueba = pedidosRestaurante.estadoPrueba(slug);
    const anterior = negocio.suscripcion;
    const proximoCobro = prueba
      ? (prueba.vencida ? new Date().toISOString() : prueba.hasta)
      : (anterior && anterior.activa && anterior.proximoCobro) || sumarUnMes();
    guardarCambiosNegocio(slug, negocio, {
      suscripcion: { paymentSourceId, activa: true, proximoCobro, ultimoCobro: (anterior && anterior.ultimoCobro) || null, ultimoError: null },
    });

    res.redirect(`/suscripcion/${slug}?key=${req.query.key}`);
  } catch (err) {
    console.error("[suscripción] Error registrando tarjeta:", err.message);
    res.status(500).send("Ocurrió un error guardando la tarjeta. Intenta de nuevo.");
  }
});

// Cancela la suscripción mensual: deja de cobrar en el futuro, pero el
// negocio sigue en Pro hasta el final de lo que ya pagó (vigenteHasta =
// la fecha del próximo cobro que ya no va a pasar). Después de esa fecha,
// esPro() lo baja a Básico solo, sin que nadie tenga que hacer nada más.
app.post("/suscripcion/:slug/cancelar", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  const sus = negocio.suscripcion;
  if (!sus || !sus.activa) {
    return res.redirect(`/suscripcion/${slug}?key=${req.query.key}`);
  }
  guardarCambiosNegocio(slug, negocio, {
    suscripcion: { ...sus, activa: false, vigenteHasta: sus.proximoCobro || new Date().toISOString() },
  });
  registrarAuditoria(slug, negocio, `Cancelaste tu suscripción Pro (sigues activo hasta ${sus.proximoCobro ? new Date(sus.proximoCobro).toLocaleDateString("es-CO") : "hoy"})`);
  res.redirect(`/suscripcion/${slug}?key=${req.query.key}`);
});

// Baja a Básico de inmediato a un negocio con Plan Pro anual, antes de que
// se cumpla el año que ya pagó — sin reembolso (ya se explica en el botón).
// Es la excepción: en todo lo demás, el anual no tiene nada que "cancelar"
// porque no cobra solo, es un pago único que ya se hizo.
app.post("/suscripcion/:slug/bajar-anticipado", (req, res) => {
  const { slug } = req.params;
  const negocio = obtenerNegocio(slug);
  if (!negocio) return res.status(404).send("Negocio no encontrado.");
  if (!tieneClaveConfigurada(negocio) || !claveNegocioValida(negocio, slug, req.query.key)) {
    return res.status(401).send("No autorizado.");
  }
  if (negocio.billingType !== "anual") {
    return res.status(400).send("Esto es solo para negocios con Plan Pro anual.");
  }
  guardarCambiosNegocio(slug, negocio, { plan: "basico" });
  registrarAuditoria(slug, negocio, "Bajaste a Plan Básico antes de que terminara tu Plan Pro anual");
  res.redirect(`/mi-panel/${slug}?key=${req.query.key}`);
});


// próximo cobro ya llegó. Visítala con un cron diario o mensual (igual que
// /notificar/:slug) — solo cobra a quien realmente le toque ese día:
// https://tu-dominio.com/cobrar-suscripciones?key=TU_CLAVE
// Cuenta cuántos negocios Pro activos tiene el mismo correo, y devuelve el
// precio que le corresponde a CADA local, según la tabla de escalones.
function precioProSegunLocales(email, todosNegocios) {
  if (!email) return PRECIO_PRO_COP;
  const correo = email.trim().toLowerCase();
  const totalLocalesPro = Object.values(todosNegocios).filter(
    (n) => esPro(n) && String(n.email || "").trim().toLowerCase() === correo
  ).length;
  const escalon = ESCALONES_PRO.find((e) => totalLocalesPro >= e.minimo);
  return (escalon || ESCALONES_PRO[ESCALONES_PRO.length - 1]).precio;
}

// Restaurantes que se registraron con la prueba gratis: plan único de
// restaurantes. Los negocios de antes siguen con su precio de siempre.
function precioMensualDe(slug, negocio, todos) {
  // Nadie paga más que el precio vigente: quien se registró a $224.900 baja al precio nuevo.
  if (negocio.planRestaurante) {
    const tope = negocio.precioDesde ? PRECIO_RESTAURANTE_COP : PRECIO_RESTAURANTE_ANTERIOR_COP;
    const base = Math.min(Number(negocio.precioMensual) > 0 ? Number(negocio.precioMensual) : tope, tope);
    let extras = 0;
    try { extras = Number(extrasMensualesDe(slug)) || 0; } catch { extras = 0; }
    return base + extras;
  }
  return precioProSegunLocales(negocio.email, todos || todosLosNegocios());
}

// ---------- Cobro mensual automático ----------
// Tapin cobra solo, una vez al día (desde las 9 a. m. de Colombia), a quien
// le toque ese día, con la tarjeta que dejó guardada en Wompi.
// Para no cobrar nunca dos veces:
//  - cada cobro lleva una referencia fija por período (negocio + fecha del
//    cobro). Si algo se cae justo después de cobrar y se vuelve a intentar,
//    Wompi rechaza la referencia repetida en vez de cobrar otra vez;
//  - el día ya revisado queda anotado en el disco, así un reinicio no repite.
// Si la tarjeta es rechazada (no se cobró nada): se reintenta a los 3 y a los
// 6 días con una referencia nueva; al dueño y a ti les llega UN aviso.
// Después de 7 días sin poder cobrar, el restaurante queda en pausa hasta que
// ponga otra tarjeta (ver pagoAlDia).
const COBROS_ESTADO_FILE = path.join(DATA_DIR, "cobros-estado.json");
const REINTENTOS_COBRO_DIAS = [3, 6];
let cobroCorriendo = false;

const fechaBogota = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/Bogota" }); // AAAA-MM-DD
const horaBogota = (d = new Date()) => Number(d.toLocaleString("en-US", { timeZone: "America/Bogota", hour: "numeric", hour12: false })) % 24;

// soloPrueba: el reloj diario solo cobra a los restaurantes que entraron por
// la prueba gratis (planRestaurante). Los negocios de antes se cobran como
// siempre: solo cuando el administrador abre /cobrar-suscripciones.
async function cobrarSuscripcionesDelDia({ soloPrueba = false } = {}) {
  if (!process.env.WOMPI_PRIVATE_KEY) return { ok: false, motivo: "Falta WOMPI_PRIVATE_KEY en Render." };
  if (cobroCorriendo) return { ok: false, motivo: "Ya hay un cobro corriendo." };
  cobroCorriendo = true;
  const resultado = [];
  try {
    const negocios = todosLosNegocios();
    const base = baseWompi();
    const ahora = new Date();
    const sitio = (process.env.TAPIN_URL || "https://tapincol.com").replace(/\/$/, "");

    for (const slug in negocios) {
      const negocio = negocios[slug];
      const sus = negocio.suscripcion;
      if (soloPrueba && !negocio.planRestaurante) continue;
      if (!sus || !sus.activa || !sus.paymentSourceId || !sus.proximoCobro) continue;
      if (new Date(sus.proximoCobro) > ahora) continue; // todavía no toca
      if (sus.reintentarDesde && new Date(sus.reintentarDesde) > ahora) continue; // esperando el reintento
      const intento = sus.intentos || 0;
      if (intento > REINTENTOS_COBRO_DIAS.length) continue; // ya se intentó todo: espera una tarjeta nueva

      const precio = precioMensualDe(slug, negocio, negocios);
      const periodo = fechaBogota(new Date(sus.proximoCobro)).replace(/-/g, "");
      // Misma tarjeta + mismo período = misma referencia (Wompi no cobra dos
      // veces). Tarjeta nueva o reintento tras un rechazo = referencia nueva.
      const tarjeta = String(sus.paymentSourceId).replace(/[^A-Za-z0-9]/g, "").slice(-8);
      const referencia = `tapin-sub-${slug}-${periodo}-${tarjeta}${intento ? `-r${intento}` : ""}`;
      const montoCentavos = precio * 100;

      let estado = "ERROR";
      let txId = null;
      // Para guardar se vuelve a leer el negocio: si el dueño cambió algo (tarjeta,
      // clave) mientras corría el cobro, no se pierde.
      const susFresca = () => ((obtenerNegocio(slug) || negocio).suscripcion) || sus;
      const negocioFresco = () => obtenerNegocio(slug) || negocio;
      try {
        if (sus.pendienteId) {
          // Un cobro anterior quedó PENDIENTE: se consulta cómo terminó, sin cobrar otra vez.
          const r = await fetch(`${base}/transactions/${encodeURIComponent(sus.pendienteId)}`, {
            headers: { "Authorization": `Bearer ${process.env.WOMPI_PRIVATE_KEY}` }, signal: AbortSignal.timeout(20000),
          });
          const d = await r.json().catch(() => ({}));
          estado = (d && d.data && d.data.status) || "PENDING";
          txId = sus.pendienteId;
        } else {
        const resp = await fetch(`${base}/transactions`, {
          method: "POST",
          signal: AbortSignal.timeout(20000),
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${process.env.WOMPI_PRIVATE_KEY}` },
          body: JSON.stringify({
            amount_in_cents: montoCentavos,
            currency: "COP",
            customer_email: negocio.email,
            payment_method: { type: "CARD", installments: 1 },
            payment_source_id: sus.paymentSourceId,
            reference: referencia,
            signature: firmaIntegridadWompi(referencia, montoCentavos, "COP"),
          }),
        });
        const data = await resp.json().catch(() => ({}));
        estado = (data && data.data && data.data.status) || "ERROR";
        txId = (data && data.data && data.data.id) || null;
        }
      } catch (err) {
        // Sin respuesta de Wompi no sabemos si cobró: no se toca nada y se
        // vuelve a revisar mañana con la MISMA referencia (no puede cobrar doble).
        console.error(`[cobro] sin respuesta de Wompi para ${slug}:`, err.message);
        resultado.push({ slug, estado: "SIN_RESPUESTA" });
        continue;
      }

      if (estado === "PENDING") {
        // Todavía no está pagado: no se adelanta la fecha. Mañana se consulta cómo terminó.
        guardarCambiosNegocio(slug, negocioFresco(), { suscripcion: { ...susFresca(), pendienteId: txId || sus.pendienteId || null, ultimaReferencia: referencia } });
        resultado.push({ slug, estado, precio });
        continue;
      }
      if (estado === "APPROVED") {
        guardarCambiosNegocio(slug, negocioFresco(), {
          suscripcion: { ...susFresca(), ultimoCobro: ahora.toISOString(), ultimaReferencia: referencia, proximoCobro: sumarUnMes(sus.proximoCobro),
            ultimoError: null, intentos: 0, reintentarDesde: null, falloDesde: null, avisoFallo: null, pendienteId: null },
        });
        resultado.push({ slug, estado, precio });
        continue;
      }

      if (estado === "ERROR") {
        // Respuesta rara (p. ej. referencia repetida porque ya se cobró): no
        // se reintenta solo; te llega el aviso para que lo mires en Wompi.
        guardarCambiosNegocio(slug, negocioFresco(), { suscripcion: { ...susFresca(), pendienteId: null, ultimoError: "ERROR", intentos: REINTENTOS_COBRO_DIAS.length + 1, falloDesde: sus.falloDesde || ahora.toISOString() } });
        resultado.push({ slug, estado: "REVISAR_EN_WOMPI", referencia });
        continue;
      }

      // Rechazada (DECLINED / VOIDED): no se cobró nada.
      const siguiente = REINTENTOS_COBRO_DIAS[intento];
      const yaAvisado = !!sus.avisoFallo;
      guardarCambiosNegocio(slug, negocioFresco(), {
        suscripcion: { ...susFresca(), pendienteId: null, ultimoError: estado, intentos: intento + 1, falloDesde: sus.falloDesde || ahora.toISOString(),
          reintentarDesde: siguiente != null ? new Date(new Date(sus.proximoCobro).getTime() + siguiente * 86400000).toISOString() : null,
          avisoFallo: sus.avisoFallo || ahora.toISOString() },
      });
      resultado.push({ slug, estado: `RECHAZADA (${estado})`, intento: intento + 1 });
      if (!yaAvisado && negocio.email) {
        const link = `${sitio}/suscripcion/${slug}?key=${generarLinkAccesoNegocio(slug, 10)}`;
        await enviarEmail(
          negocio.email,
          "No pudimos cobrar tu mensualidad de Tapin",
          `<div style="font-family:-apple-system,Arial,sans-serif;max-width:440px;">
            <p>Intentamos cobrar la mensualidad de <b>${escaparHtml(negocio.nombre)}</b> ($${precio.toLocaleString("es-CO")}) y la tarjeta fue rechazada. No se te cobró nada.</p>
            <p>Lo volvemos a intentar en unos días. Para evitar que tu menú se pause, revisa tu tarjeta o pon otra:</p>
            <a href="${link}" style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;padding:14px 24px;border-radius:10px;font-weight:700;margin:16px 0;">Cambiar mi tarjeta</a>
          </div>`
        ).catch(() => {});
      }
    }
  } finally {
    cobroCorriendo = false;
  }

  // Resumen para ti, solo si pasó algo.
  const destino = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  if (destino && resultado.length) {
    const filas = resultado.map((r) => `<li>${escaparHtml(r.slug)}: ${escaparHtml(r.estado)}${r.precio ? ` — $${r.precio.toLocaleString("es-CO")}` : ""}${r.referencia ? ` (ref. ${escaparHtml(r.referencia)})` : ""}</li>`).join("");
    enviarEmail(destino, `Cobros de Tapin de hoy (${resultado.length})`, `<p>Esto pasó con los cobros mensuales de hoy:</p><ul>${filas}</ul>`).catch(() => {});
  }
  return { ok: true, procesados: resultado.length, detalle: resultado };
}

// Una vez al día. Se anota el día ANTES de cobrar: si el servidor se cae en
// medio, ese día no se repite (lo pendiente queda para mañana, sin duplicar).
async function revisarCobroDiario() {
  if (!process.env.WOMPI_PRIVATE_KEY) return;
  if (horaBogota() < 9) return;
  const hoy = fechaBogota();
  const estado = leerJsonSeguro(COBROS_ESTADO_FILE, {});
  if (estado.ultimoDia === hoy) return;
  escribirJsonSeguro(COBROS_ESTADO_FILE, { ...estado, ultimoDia: hoy, empezo: new Date().toISOString() });
  try {
    const r = await cobrarSuscripcionesDelDia({ soloPrueba: true });
    console.log(`[cobro] ${hoy}: ${r.ok ? `${r.procesados} revisados` : r.motivo}`);
  } catch (err) {
    avisarErrorCritico("cobro mensual automático", err);
  }
}
setTimeout(() => revisarCobroDiario().catch(() => {}), 2 * 60 * 1000);
setInterval(() => revisarCobroDiario().catch(() => {}), 30 * 60 * 1000);

// Para correrlo a mano (con tu sesión de administrador). Usa las mismas
// protecciones: nunca cobra dos veces el mismo período.
app.get("/cobrar-suscripciones", limitarIntentosAdmin, async (req, res) => {
  if (!adminSesionValida(req) && req.query.key !== ADMIN_KEY) return res.status(401).send("No autorizado.");
  const r = await cobrarSuscripcionesDelDia();
  res.status(r.ok ? 200 : 500).json(r);
});

// ---------- SEO técnico ----------
// El favicon (ícono que sale en la pestaña del navegador) — el navegador lo
// pide solo en /favicon.ico sin que haga falta ningún <link> en cada página.
// Reutiliza el mismo logo SVG oficial que ya está en todo el sitio, sobre un
// círculo verde de fondo para que se vea bien en pestañas claras y oscuras.
function faviconSvg() {
  const escala = 0.034; // ajusta el logo (945x355 aprox) a un tamaño cómodo dentro del círculo
  const anchoLogo = LOGO_ANCHO_VB * escala;
  const altoLogo = LOGO_ALTO_VB * escala;
  return `<svg width="64" height="64" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
    <circle cx="32" cy="32" r="32" fill="${MARCA.verdeOscuro}"/>
    <g transform="translate(${32 - anchoLogo / 2},${32 - altoLogo / 2}) scale(${escala})">
      <g transform="translate(-44.532706,477.996311) scale(0.100000,-0.100000)" fill="#FFFFFF" stroke="none">
        ${LOGO_PATH_DATA}
      </g>
    </g>
  </svg>`;
}
app.get("/favicon.ico", (req, res) => {
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(faviconSvg());
});
app.get("/favicon.svg", (req, res) => {
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(faviconSvg());
});

// Foto de ejemplo de la placa para mesas (sección de precios de la portada).
app.get("/img/placa-mesa.webp", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("image/webp").sendFile(path.join(__dirname, "placa-mesa.webp"), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

// Placa "Pide aquí" definitiva (punto verde y QR), para la portada.
app.get("/img/placa-pide-aqui.png", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("image/png").sendFile(path.join(__dirname, "placa-pide-aqui.png"), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});
// Imagen que muestran WhatsApp, Facebook, etc. al compartir el enlace de la portada.
app.get("/img/compartir.png", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("image/png").sendFile(path.join(__dirname, "compartir.png"), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});
// Placa de mesa sola (sin foto), para el inicio de la portada.
app.get("/img/placa-plana.webp", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.type("image/webp").sendFile(path.join(__dirname, "placa-plana.webp"), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send(
    `User-agent: *\n` +
    `Allow: /\n` +
    `Disallow: /mi-panel\n` +
    `Disallow: /editar\n` +
    `Disallow: /stats\n` +
    `Disallow: /codigos\n` +
    `Disallow: /admin\n` +
    `Disallow: /activar\n` +
    `Disallow: /cuenta\n` +
    `Disallow: /mis-negocios\n` +
    `Sitemap: https://tapincol.com/sitemap.xml\n`
  );
});

app.get("/sitemap.xml", (req, res) => {
  const paginas = ["/", "/como-funciona", "/privacidad", "/terminos", "/cookies", "/retracto"];
  const urls = paginas
    .map((p) => `<url><loc>https://tapincol.com${p}</loc></url>`)
    .join("\n  ");
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  ${urls}\n</urlset>`
  );
});

// Recorrido animado "Así funciona Tapin" (cliente y negocio). Es una página fija.
let paginaComoFunciona = null;
app.get("/como-funciona", (req, res) => {
  try {
    if (!paginaComoFunciona) paginaComoFunciona = fs.readFileSync(path.join(__dirname, "como-funciona.html"), "utf8");
    res.set("Cache-Control", "public, max-age=600").type("html").send(paginaComoFunciona);
  } catch (err) {
    console.error("No se pudo leer como-funciona.html:", err.message);
    res.redirect(302, "/");
  }
});

app.get("/privacidad", (req, res) => {
  res.send(`
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Política de Privacidad — Tapin</title>
        <style>
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               color:${MARCA.texto};margin:0;line-height:1.65;}
          .topbar{background:${MARCA.verdeOscuro};padding:18px 32px;}
          .contenido{max-width:720px;margin:0 auto;padding:48px 24px 80px;}
          h1{font-size:1.6rem;color:${MARCA.verdeOscuro};}
          h2{font-size:1.05rem;color:${MARCA.verdeOscuro};margin-top:32px;}
          p,li{font-size:0.92rem;color:${MARCA.texto};}
          .fecha{color:${MARCA.textoSuave};font-size:0.85rem;margin-bottom:32px;}
          a{color:${MARCA.verde};}
        </style>
      </head>
      <body>
        <div class="topbar">${logoSvg("#FFFFFF", 28)}</div>
        <div class="contenido">
          <h1>Política de Privacidad</h1>
          <div class="fecha">Última actualización: 21 de diciembre de 2026</div>

          <p>En Tapin ("nosotros") respetamos tu privacidad y la de tus clientes. Este documento explica qué datos personales recogemos, para qué los usamos, y qué derechos tienes sobre ellos, en cumplimiento de la Ley 1581 de 2012 (Ley de Protección de Datos Personales de Colombia) y sus decretos reglamentarios.</p>

          <h2>1. ¿Qué datos recogemos?</h2>
          <ul>
            <li><b>De los negocios:</b> nombre del negocio, correo electrónico, dirección, categoría, enlace de reseñas de Google, y datos de facturación procesados por nuestro proveedor de pagos (Wompi).</li>
            <li><b>De los clientes finales que tocan la tarjeta:</b> fecha, hora, y tipo de dispositivo. No pedimos ni guardamos nombres de clientes finales salvo que decidan crear una cuenta de usuario o hacer un pedido.</li>
            <li id="pedidos"><b>De quienes piden desde el menú de un restaurante:</b> el nombre que escriben (para llamarlos cuando el pedido esté listo), sus notas, lo que piden y cómo pagan. El nombre y las notas solo se usan para atender ese pedido y se borran automáticamente a los 30 días de cerrado; los productos y montos quedan para las cuentas del negocio. Si pagas en línea, el proveedor de pagos que elija el restaurante recibe los datos necesarios para el cobro (por ejemplo tu dirección IP y tipo de navegador). Si pides factura a tu nombre, también guardamos tu documento, nombre y correo: los usan el negocio y su programa de facturación para hacerla, y Tapin los borra a los 30 días de cerrado el pedido. Te enviamos la factura a ese correo cuando el negocio la devuelve.</li>
            <li id="puntos"><b>De quienes suman puntos en un negocio:</b> si aceptas, ese negocio guarda tu número de celular, el nombre que des, tu correo si lo escribes, los puntos que ganas y los premios que cambias. Solo se usa para tus puntos en ese negocio: al correo te llegan avisos de tus puntos y tu código para cambiar premios. No se comparte con otros negocios ni se usa para enviarte publicidad. Mientras tengas puntos, el negocio ve los últimos 4 números de tu celular. Puedes pedir que borren tu celular y tus puntos escribiéndole al negocio o a Tapin; si no usas tus puntos en 2 años, se borran.</li>
            <li id="asistente"><b>De quienes le escriben al asistente de un negocio:</b> si haces una reserva o dejas un mensaje, y aceptas, ese negocio recibe tu nombre, tu celular y los datos de la reserva o el mensaje. Solo se usan para atenderte. Las reservas se borran 30 días después de su fecha y los mensajes a los 30 días. No guardamos la conversación: solo las preguntas que el asistente no supo contestar, sin números de teléfono ni correos, para que el negocio las responda; también se borran a los 30 días. <b>Que te recuerden es opcional:</b> si marcas esa casilla, el negocio guarda tu nombre, tu celular y las fechas de tus visitas para reconocerte cuando vuelvas, y nosotros guardamos cuándo lo aceptaste. Solo te escribe con promociones si marcas también la segunda casilla. No marcar ninguna no afecta tu reserva. Puedes borrar esos datos tú mismo en el enlace de tu reserva, o pidiéndoselo al negocio o a Tapin. Si pasas 2 años sin ir, se borran. Las respuestas las arma Tapin en su propio servidor, sin enviarle lo que escribes a empresas de inteligencia artificial.</li>
            <li><b>De usuarios registrados (clientes con cuenta):</b> nombre, correo, y contraseña (guardada de forma cifrada, nunca en texto plano).</li>
          </ul>

          <h2>2. ¿Para qué usamos estos datos?</h2>
          <ul>
            <li>Operar el servicio: redirigir al cliente a dejar su reseña en Google.</li>
            <li>Generar estadísticas y reportes para el negocio (horas pico, tendencias, comparación con su categoría).</li>
            <li>Enviar alertas y reportes por correo a los negocios.</li>
            <li>Procesar pagos y suscripciones a través de Wompi.</li>
            <li>Mejorar el servicio y dar soporte.</li>
          </ul>

          <h2>3. ¿Con quién compartimos tus datos?</h2>
          <p>No vendemos ni compartimos tus datos personales con terceros para fines de mercadeo. Compartimos información únicamente con proveedores necesarios para operar el servicio: los procesadores de pago (Wompi y, en los pedidos de restaurantes, el que el negocio haya conectado), y proveedores de infraestructura (hosting de correo y servidores). Estos proveedores solo acceden a lo estrictamente necesario para prestar su servicio.</p>

          <h2>4. ¿Cómo protegemos tus datos?</h2>
          <p>Los datos se almacenan en servidores con acceso restringido. Las contraseñas se guardan cifradas. Las transacciones de pago se procesan directamente por Wompi — Tapin nunca almacena números de tarjeta completos.</p>

          <h2>5. ¿Cuáles son tus derechos?</h2>
          <p>Como titular de tus datos, tienes derecho a conocer, actualizar, rectificar y solicitar la eliminación de tus datos personales, así como a revocar la autorización otorgada para su tratamiento. Para ejercer estos derechos, escríbenos al correo <a href="mailto:tapin.notificaciones@gmail.com">tapin.notificaciones@gmail.com</a> o por <a href="https://wa.me/573003489609">WhatsApp al +57 300 348 9609</a>.</p>

          <h2>6. Retención de datos</h2>
          <p>Conservamos tus datos mientras exista una relación activa con Tapin (mientras tu tarjeta esté activa o tu cuenta exista). Los nombres y notas de los pedidos en restaurantes se borran a los 30 días. Las reservas y mensajes del asistente, también a los 30 días. El celular y los puntos de un cliente se borran si pasan 2 años sin que gane ni cambie puntos. Puedes solicitar la eliminación de tus datos en cualquier momento.</p>

          <h2>7. Cambios a esta política</h2>
          <p>Podemos actualizar esta política ocasionalmente. Los cambios importantes se notificarán a través de nuestros canales habituales.</p>

          <p style="margin-top:32px;"><a href="/terminos">Ver Términos y Condiciones →</a></p>
        </div>
      </body>
    </html>
  `);
});

app.get("/terminos", (req, res) => {
  res.send(`
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Términos y Condiciones — Tapin</title>
        <style>
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};
               color:${MARCA.texto};margin:0;line-height:1.65;}
          .topbar{background:${MARCA.verdeOscuro};padding:18px 32px;}
          .contenido{max-width:720px;margin:0 auto;padding:48px 24px 80px;}
          h1{font-size:1.6rem;color:${MARCA.verdeOscuro};}
          h2{font-size:1.05rem;color:${MARCA.verdeOscuro};margin-top:32px;}
          p,li{font-size:0.92rem;color:${MARCA.texto};}
          .fecha{color:${MARCA.textoSuave};font-size:0.85rem;margin-bottom:32px;}
          a{color:${MARCA.verde};}
        </style>
      </head>
      <body>
        <div class="topbar">${logoSvg("#FFFFFF", 28)}</div>
        <div class="contenido">
          <h1>Términos y Condiciones</h1>
          <div class="fecha">Última actualización: 21 de diciembre de 2026</div>

          <h2>1. Qué es Tapin</h2>
          <p>Tapin es un sistema para negocios en Colombia (restaurantes, cafeterías, tiendas, hoteles y otros). Permite mostrar el menú o catálogo, recibir pedidos desde el celular del cliente, ver los pedidos en vivo, cobrar con el sistema de pagos del propio negocio, llevar inventario, dar puntos a los clientes, conectarse con un programa de facturación electrónica e invitar a los clientes a dejar su reseña en Google. Tapin también vende tarjetas con chip NFC que llevan al cliente a la página de reseñas de Google del negocio.</p>

          <h2>2. Plan mensual y prueba gratis</h2>
          <p>Los negocios nuevos pueden probar Tapin gratis durante 30 días, sin dar una tarjeta. Al terminar la prueba, el plan cuesta $${PRECIO_RESTAURANTE_COP.toLocaleString("es-CO")} COP al mes, sin permanencia mínima. Si el negocio no registra un medio de pago al terminar la prueba, su menú se pausa hasta que lo haga. El cobro mensual es automático en la tarjeta que registre el negocio y lo procesa Wompi. Si un cobro es rechazado, lo intentamos de nuevo y avisamos por correo; si sigue sin pagarse después de 7 días, el servicio se puede pausar.</p>
          <p>También hay un plan anual de $${(PRECIO_RESTAURANTE_COP * 10).toLocaleString("es-CO")} COP (pagas 10 meses y usas 12), que se paga de una vez y se activa escribiéndonos. El plan anual no se reembolsa por meses no usados, salvo que Tapin deje de prestar el servicio.</p>
          <p>El inventario es un extra opcional de $${PRECIO_INVENTARIO_COP.toLocaleString("es-CO")} COP al mes que se suma al plan solo mientras el negocio lo tenga activado; durante la prueba gratis no se cobra.</p>
          <p>Todos los precios de Tapin están en pesos colombianos e incluyen el IVA. Los negocios que se registraron con un precio anterior conservan ese precio. Si el precio cambia, avisamos con al menos 30 días de anticipación.</p>

          <h2>3. Placas y tarjetas</h2>
          <p>Las placas para mesas (opcionales, $${PRECIO_MESA_COP.toLocaleString("es-CO")} COP cada una) y las tarjetas NFC de reseñas se pagan una sola vez, sin mensualidad. No son reembolsables una vez entregadas, salvo defectos de fabricación.</p>

          <h2>4. Pagos de los clientes del negocio</h2>
          <p>Cuando un cliente paga un pedido en línea, el pago lo procesa el sistema de pagos que el negocio conectó (por ejemplo Wompi, Mercado Pago, Bold u otro) y el dinero llega directo a la cuenta del negocio. Tapin no recibe ese dinero ni cobra comisión por las ventas. Las devoluciones, contracargos y comisiones de ese sistema de pagos son responsabilidad del negocio y se manejan con ese proveedor. Los pagos en efectivo, transferencia o datáfono se confirman a mano en el negocio.</p>

          <h2>5. Responsabilidades del negocio</h2>
          <p>El negocio es responsable de los productos, precios, impuestos, disponibilidad y facturas que publica o emite con Tapin, y de atender a sus clientes. Tapin no es parte de la venta entre el negocio y su cliente. Las facturas electrónicas las emite el programa de facturación que el negocio conecte; Tapin solo le envía los datos del pedido.</p>

          <h2>6. Reseñas en Google</h2>
          <p>Tapin invita a todos los clientes por igual a dejar su reseña en Google y los lleva a la página de reseñas del negocio. No filtra ni oculta opiniones según la calificación, no publica reseñas en nombre de nadie y no controla lo que los clientes escriben en Google. El negocio se compromete a no ofrecer premios ni descuentos a cambio de reseñas y a no pedir reseñas falsas, como lo exigen las políticas de Google.</p>

          <h2>7. Uso aceptable</h2>
          <p>El negocio se compromete a usar Tapin de buena fe, a no publicar contenido ilegal o engañoso, y a cuidar las claves y los PIN de su cuenta y de su equipo.</p>

          <h2>8. Cancelación</h2>
          <p>El plan mensual se puede cancelar en cualquier momento desde el panel o escribiéndonos; el servicio sigue activo hasta el final del período ya pagado y no se hacen más cobros.</p>

          <h2>9. Contacto</h2>
          <p>Para preguntas, soporte o cancelaciones escríbenos por <a href="https://wa.me/573003489609">WhatsApp al +57 300 348 9609</a> o al correo <a href="mailto:tapin.notificaciones@gmail.com">tapin.notificaciones@gmail.com</a>.</p>

          <h2>10. Disponibilidad del servicio</h2>
          <p>Hacemos nuestro mejor esfuerzo por mantener el servicio disponible de forma continua, pero no garantizamos disponibilidad ininterrumpida. No somos responsables por pérdidas derivadas de interrupciones del servicio fuera de nuestro control razonable.</p>

          <h2>11. Modificaciones</h2>
          <p>Podemos actualizar estos términos ocasionalmente. El uso continuado del servicio después de un cambio implica la aceptación de los nuevos términos.</p>

          <p style="margin-top:32px;"><a href="/privacidad">Ver Política de Privacidad →</a></p>
        </div>
      </body>
    </html>
  `);
});

app.get("/cookies", (req, res) => {
  res.send(`
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Politica de Cookies — Tapin</title>
        <style>
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};color:${MARCA.texto};margin:0;line-height:1.65;}
          .topbar{background:${MARCA.verdeOscuro};padding:18px 32px;}
          .contenido{max-width:720px;margin:0 auto;padding:48px 24px 80px;}
          h1{font-size:1.6rem;color:${MARCA.verdeOscuro};}
          h2{font-size:1.05rem;color:${MARCA.verdeOscuro};margin-top:32px;}
          p,li{font-size:0.92rem;color:${MARCA.texto};}
          .fecha{color:${MARCA.textoSuave};font-size:0.85rem;margin-bottom:32px;}
          a{color:${MARCA.verde};}
        </style>
      </head>
      <body>
        <div class="topbar">${logoSvg("#FFFFFF", 28)}</div>
        <div class="contenido">
          <h1>Politica de Cookies</h1>
          <div class="fecha">Ultima actualizacion: ${new Date().toLocaleDateString("es-CO", { day: "numeric", month: "long", year: "numeric" })}</div>
          <p>Esta politica explica que son las cookies y cuales usa Tapin, en linea con la Ley 1581 de 2012 de proteccion de datos personales de Colombia.</p>
          <h2>1. ¿Que son las cookies?</h2>
          <p>Son pequenos archivos que una pagina guarda en tu dispositivo para que funcione o para recordar tus preferencias.</p>
          <h2>2. ¿Que cookies usa Tapin?</h2>
          <ul>
            <li><b>Necesarias (siempre activas):</b> mantienen tu sesion iniciada, protegen los formularios (seguridad), recuerdan si el tema es claro u oscuro y guardan tu eleccion sobre estas cookies. Sin ellas la pagina no funciona.</li>
            <li><b>Analiticas o de publicidad:</b> hoy Tapin no las usa ni comparte tus datos con terceros con fines publicitarios. Si en el futuro se agregan, se pediran por separado antes de activarlas.</li>
          </ul>
          <h2>3. ¿Como las controlas?</h2>
          <p>Cuando entras, puedes elegir "Aceptar todas" o "Solo necesarias". Tambien puedes borrar o bloquear cookies desde la configuracion de tu navegador; si bloqueas las necesarias, algunas funciones dejaran de servir.</p>
          <p style="margin-top:32px;"><a href="/privacidad">Ver Politica de Privacidad →</a> · <a href="/terminos">Ver Terminos y Condiciones →</a></p>
        </div>
      </body>
    </html>
  `);
});

app.get("/retracto", (req, res) => {
  res.send(`
    <html lang="es">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Retracto y reembolsos — Tapin</title>
        <style>
          body{font-family:'Inter','Segoe UI',-apple-system,Arial,sans-serif;background:${MARCA.crema};color:${MARCA.texto};margin:0;line-height:1.65;}
          .topbar{background:${MARCA.verdeOscuro};padding:18px 32px;}
          .contenido{max-width:720px;margin:0 auto;padding:48px 24px 80px;}
          h1{font-size:1.6rem;color:${MARCA.verdeOscuro};}
          h2{font-size:1.05rem;color:${MARCA.verdeOscuro};margin-top:32px;}
          p,li{font-size:0.92rem;color:${MARCA.texto};}
          .fecha{color:${MARCA.textoSuave};font-size:0.85rem;margin-bottom:32px;}
          a{color:${MARCA.verde};}
        </style>
      </head>
      <body>
        <div class="topbar">${logoSvg("#FFFFFF", 28)}</div>
        <div class="contenido">
          <h1>Derecho de retracto y reembolsos</h1>
          <div class="fecha">Ultima actualizacion: ${new Date().toLocaleDateString("es-CO", { day: "numeric", month: "long", year: "numeric" })}</div>
          <p>Esta politica se rige por el Estatuto del Consumidor de Colombia (Ley 1480 de 2011).</p>
          <h2>1. Derecho de retracto</h2>
          <p>En las compras hechas a distancia (por internet), tienes derecho a retractarte dentro de los <b>cinco (5) dias habiles</b> siguientes a recibir el producto o a contratar el servicio, sin necesidad de justificarlo, segun el articulo 47 de la Ley 1480 de 2011.</p>
          <h2>2. ¿Como pides el retracto o un reembolso?</h2>
          <p>Escribenos por WhatsApp al <a href="https://wa.me/573003489609">+57 300 348 9609</a> o al correo <a href="mailto:tapin.notificaciones@gmail.com">tapin.notificaciones@gmail.com</a> con el nombre del negocio y el correo con el que te registraste.</p>
          <h2>3. Devolucion del dinero</h2>
          <p>Cuando aplique el retracto, se devuelve el dinero pagado a mas tardar dentro de los <b>treinta (30) dias calendario</b> siguientes. Si recibiste la tarjeta fisica, debes devolverla en buen estado; el costo de ese envio corre por tu cuenta, como permite la ley.</p>
          <h2>4. Pagos a los negocios</h2>
          <p>Los pagos que un cliente hace dentro del sistema de un negocio (su menu o catalogo) van directo a ese negocio. Las devoluciones de esas compras las maneja cada negocio segun su propia politica; Tapin solo las registra.</p>
          <p style="margin-top:32px;"><a href="/terminos">Ver Terminos y Condiciones →</a> · <a href="/privacidad">Ver Politica de Privacidad →</a></p>
        </div>
      </body>
    </html>
  `);
});

// ---------- Monitoreo básico de errores ----------
// Antes, un error en cualquier ruta simplemente aparecía en la consola de
// Render y se perdía ahí — nadie se enteraba hasta que un negocio se quejara.
// Esto captura cualquier error no manejado y (a) lo deja bien registrado en
// consola con fecha y ruta, y (b) le manda un correo al admin — pero como
// máximo uno cada 30 minutos, para no llenarte el correo si algo falla muchas
// veces seguidas.
let ultimaAlertaError = 0;
function avisarErrorCritico(origen, err) {
  console.error(`[ERROR ${new Date().toISOString()}] ${origen}:`, err && err.stack ? err.stack : err);
  const ahora = Date.now();
  if (ahora - ultimaAlertaError < 30 * 60 * 1000) return; // ya se avisó hace poco
  if (!process.env.EMAIL_USER && !process.env.SENDGRID_API_KEY) return;
  ultimaAlertaError = ahora;
  const destino = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  if (!destino) return;
  enviarEmail(
    destino,
    "⚠️ Error en el servidor de Tapin",
    `<p>Ocurrió un error en <b>${escaparHtml(origen)}</b>.</p>
     <pre style="background:#f4f4f4;padding:12px;border-radius:8px;white-space:pre-wrap;font-size:0.82rem;">${escaparHtml(String(err && err.stack ? err.stack : err)).slice(0, 2000)}</pre>
     <p style="font-size:0.8rem;color:#888;">No se te va a avisar de nuevo por 30 minutos, aunque el error se repita, para no saturarte el correo.</p>`
  ).catch(() => {});
}

// Captura errores que ninguna ruta atrapó (por ejemplo, algo que truena dentro
// de un `.then()` sin `.catch()`) — sin esto, el servidor entero se podía
// caer en silencio por un error suelto en cualquier parte del código.
process.on("uncaughtException", (err) => avisarErrorCritico("uncaughtException", err));
process.on("unhandledRejection", (err) => avisarErrorCritico("unhandledRejection", err));

// ---------- Prueba gratis de 30 días (registro sin WhatsApp) ----------
const TIPOS_NEGOCIO = require("./vocabulario").TIPOS;
const esTipoNegocio = (x) => Object.prototype.hasOwnProperty.call(TIPOS_NEGOCIO, x);
// Categoría del panel de reseñas (esa lista es más corta que la de tipos).
const CATEGORIA_DE_TIPO = { restaurante: "restaurante", bar: "restaurante", tienda: "tienda", servicios: "peluqueria" };
// 1. El dueño llena /registro. 2. Le llega un correo para confirmar (así nadie
// crea negocios con correos ajenos ni llena Tapin de negocios falsos).
// 3. Al confirmar se crea su restaurante con 30 días gratis y entra directo a
// su panel. 4. Antes de que termine le llega un aviso; al terminar, el panel
// le pide la tarjeta para seguir. No se pide tarjeta para empezar.
const DIAS_PRUEBA = 30;
const REGISTROS_FILE = path.join(DATA_DIR, "registros-pendientes.json");
const VIGENCIA_REGISTRO_MS = 24 * 60 * 60 * 1000;

// true si la mensualidad lleva más de 7 días sin poder cobrarse.
function cobroFallido(slug) {
  const n = obtenerNegocio(slug);
  const sus = n && n.suscripcion;
  return !!(sus && sus.falloDesde && Date.now() - Date.parse(sus.falloDesde) > 7 * 24 * 60 * 60 * 1000);
}

// true si ya dejó su tarjeta (o pagó el año): la prueba deja de importar.
function pagoAlDia(slug) {
  const n = obtenerNegocio(slug);
  if (!n) return false;
  const sus = n.suscripcion;
  // Tarjeta guardada: al día, salvo que lleve más de 7 días sin poder cobrarse.
  if (sus && sus.activa && sus.paymentSourceId) return !cobroFallido(slug);
  if (sus && sus.vigenteHasta && Date.parse(sus.vigenteHasta) > Date.now()) return true;
  // El Pro anual viejo no cuenta para el plan de Tapin (no se puede pagar el plan con él).
  if (!n.planRestaurante && n.billingType === "anual" && n.proAnualHasta && Date.parse(n.proAnualHasta) > Date.now()) return true;
  return false;
}

function leerRegistrosPendientes() {
  const todos = leerJsonSeguro(REGISTROS_FILE, {});
  const ahora = Date.now();
  for (const k of Object.keys(todos)) {
    if (!(ahora - Date.parse(todos[k].creado) < VIGENCIA_REGISTRO_MS)) delete todos[k];
  }
  return todos;
}

function paginaRegistro(titulo, cuerpo) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex"><title>${escaparHtml(titulo)} — Tapin</title>
    <style>${ESTILO_BASE}
      .reg{background:#fff;border:1px solid ${MARCA.borde};border-radius:16px;padding:28px;max-width:460px;margin:0 auto;box-shadow:0 8px 24px rgba(11,61,44,0.06);}
      .reg label{font-size:0.85rem;font-weight:600;color:${MARCA.textoSuave};display:block;margin:14px 0 6px;}
      .reg input,.reg select{width:100%;box-sizing:border-box;background:#fff;color:#1c2b22;padding:12px 13px;border:1px solid ${MARCA.borde};border-radius:9px;font-size:1rem;font-family:inherit;}
      .reg button,.reg .boton{display:block;text-align:center;text-decoration:none;margin-top:22px;width:100%;box-sizing:border-box;background:${MARCA.verdeOscuro};color:#fff;border:none;border-radius:9px;padding:14px;font-size:1rem;font-weight:700;cursor:pointer;}
      .reg .nota{font-size:0.82rem;color:${MARCA.textoSuave};}
      .reg .error{background:#fdecea;color:#a83a2b;border-radius:9px;padding:10px 12px;font-size:0.88rem;}
      .reg .trampa{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;}
    </style></head><body>
    <div class="topbar"><a href="/" aria-label="Inicio de Tapin">${logoSvg("#FFFFFF", 30)}</a></div>
    <div class="content">${cuerpo}</div></body></html>`;
}

function formularioRegistro(error, v = {}) {
  const e = escaparHtml;
  return paginaRegistro("Prueba gratis", `
    <div class="eyebrow" style="text-align:center;">30 días gratis · sin tarjeta</div>
    <h1 class="titulo-pagina" style="text-align:center;">Prueba Tapin en tu negocio</h1>
    <div class="subtitulo" style="text-align:center;">Tu menú o catálogo con fotos y pedidos desde el celular. Llenas esto y entras ya.</div>
    <form class="reg" method="POST" action="/registro">
      ${error ? `<p class="error" role="alert">${e(error)}</p>` : ""}
      <label for="r-tipo">¿Qué tipo de negocio tienes?</label>
      <select id="r-tipo" name="tipo" required>
        <option value="">Elige uno</option>
        ${Object.entries(TIPOS_NEGOCIO).map(([k, x]) => `<option value="${k}"${v.tipo === k ? " selected" : ""}>${e(x.nombre)}</option>`).join("")}
      </select>
      <label for="r-nombre">Nombre del negocio</label>
      <input id="r-nombre" name="nombre" required maxlength="80" placeholder="Ej: La 21" value="${e(v.nombre || "")}">
      <label for="r-dueno">Tu nombre</label>
      <input id="r-dueno" name="dueno" required maxlength="80" autocomplete="name" value="${e(v.dueno || "")}">
      <label for="r-email">Tu correo</label>
      <input id="r-email" name="email" type="email" required maxlength="120" autocomplete="email" placeholder="tu@correo.com" value="${e(v.email || "")}">
      <label for="r-tel">Tu celular (WhatsApp)</label>
      <input id="r-tel" name="telefono" type="tel" required maxlength="20" autocomplete="tel" inputmode="tel" placeholder="300 123 4567" value="${e(v.telefono || "")}">
      <label for="r-ciudad">Ciudad</label>
      <input id="r-ciudad" name="ciudad" required maxlength="60" value="${e(v.ciudad || "")}">
      <div class="trampa" aria-hidden="true"><label>No llenar<input name="sitio" tabindex="-1" autocomplete="off"></label></div>
      <label style="display:flex;gap:8px;align-items:flex-start;font-size:.85rem;font-weight:400;margin:4px 0;"><input type="checkbox" name="acepto_terminos" value="si" required style="width:auto;margin-top:3px;"> <span>He leido y acepto los <a href="/terminos" target="_blank">Terminos y Condiciones</a>.</span></label>
      <label style="display:flex;gap:8px;align-items:flex-start;font-size:.85rem;font-weight:400;margin:4px 0 10px;"><input type="checkbox" name="acepto_privacidad" value="si" required style="width:auto;margin-top:3px;"> <span>He leido y acepto la <a href="/privacidad" target="_blank">Politica de Privacidad</a> y autorizo el tratamiento de mis datos.</span></label>
      <button type="submit">Empezar mis 30 días gratis</button>
      <p class="nota" style="margin-top:14px;">Te llega un correo para confirmar. No pedimos tarjeta para empezar. Después de los 30 días cuesta $${PRECIO_RESTAURANTE_COP.toLocaleString("es-CO")} al mes, IVA incluido, sin permanencia. Al registrarte aceptas los <a href="/terminos" target="_blank" rel="noopener">términos</a> y la <a href="/privacidad" target="_blank" rel="noopener">política de privacidad</a>.</p>
    </form>
    <p class="nota" style="text-align:center;margin-top:18px;">¿Ya tienes cuenta? <a href="/mis-negocios">Entrar</a></p>`);
}

app.get("/registro", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.send(formularioRegistro("", { tipo: String(req.query.tipo || "") }));
});

app.post("/registro", limitarIntentos(5, 60), async (req, res) => {
  const limpio = (x, max) => String(x || "").replace(/\s+/g, " ").trim().slice(0, max);
  const v = {
    nombre: limpio(req.body.nombre, 80),
    dueno: limpio(req.body.dueno, 80),
    email: limpio(req.body.email, 120).toLowerCase(),
    telefono: limpio(req.body.telefono, 20),
    ciudad: limpio(req.body.ciudad, 60),
    tipo: limpio(req.body.tipo, 20),
  };
  // Solo en el servicio de pruebas (que no manda correos): el enlace se
  // muestra en pantalla. En el sitio real nunca, porque cualquiera podría
  // registrarse con un correo ajeno.
  const enPantalla = (link) => (process.env.TAPIN_SOLO_PRUEBAS === "si" && link
    ? `<p class="nota" style="margin-top:16px;"><b>Solo en pruebas</b> (aquí no se mandan correos): <a href="${escaparHtml(link)}">abrir el enlace del correo</a></p>` : "");
  const listo = (link) => res.send(paginaRegistro("Revisa tu correo", `
    <div class="reg" style="text-align:center;">
      <h1 class="titulo-pagina">Revisa tu correo</h1>
      <p>Te mandamos un enlace a <b>${escaparHtml(v.email)}</b> para confirmar y entrar a tu panel.</p>
      <p class="nota">El enlace sirve por 24 horas. Si no lo ves, busca en "Spam" o "Promociones".</p>
      ${enPantalla(link)}
    </div>`));

  // Los robots llenan el campo escondido: se les responde igual, sin crear nada.
  if (req.body.sitio) return listo();
  if (!v.nombre || !v.dueno || !v.email || !v.telefono || !v.ciudad) {
    return res.status(400).send(formularioRegistro("Llena todos los datos.", v));
  }
  if (!esTipoNegocio(v.tipo)) {
    return res.status(400).send(formularioRegistro("Elige qué tipo de negocio tienes.", v));
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.email)) {
    return res.status(400).send(formularioRegistro("Ese correo no parece válido. Revísalo.", v));
  }
  if (v.telefono.replace(/\D/g, "").length < 7) {
    return res.status(400).send(formularioRegistro("Escribe un número de celular válido.", v));
  }

  if (req.body.acepto_terminos !== "si" || req.body.acepto_privacidad !== "si") {
    return res.status(400).send(formularioRegistro("Para continuar, acepta los Términos y la Política de Privacidad.", v));
  }
  registrarConsentimiento({ email: v.email, origen: "registro-negocio", ip: req.ip });

  const pendientes = leerRegistrosPendientes();
  // Máximo 3 correos de confirmación al día para el mismo correo.
  const delMismo = Object.values(pendientes).filter((p) => p.email === v.email).length;
  if (delMismo >= 3) return listo();

  const token = generarToken();
  pendientes[huellaToken(token)] = { ...v, ip: req.ip, creado: new Date().toISOString() };
  escribirJsonSeguro(REGISTROS_FILE, pendientes);

  const link = `${req.protocol}://${req.get("host")}/registro/confirmar/${token}`;
  await enviarEmail(
    v.email,
    "Confirma tu prueba gratis de Tapin",
    `<div style="font-family:-apple-system,Arial,sans-serif;max-width:440px;">
      <h2 style="color:${MARCA.verdeOscuro};">Hola ${escaparHtml(v.dueno)}</h2>
      <p>Toca el botón para activar los 30 días gratis de <b>${escaparHtml(v.nombre)}</b> en Tapin.</p>
      <a href="${link}" style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;padding:14px 24px;border-radius:10px;font-weight:700;margin:16px 0;">Activar mi prueba gratis</a>
      <p style="font-size:0.8rem;color:#888;">El enlace sirve por 24 horas. Si no pediste esto, ignora este correo.</p>
    </div>`
  ).catch((err) => console.error("[registro] no se pudo mandar el correo:", err.message));
  listo(`/registro/confirmar/${token}`);
});

// El GET solo muestra un botón: algunos correos abren los enlaces solos para
// revisarlos, y eso no debe crear el negocio.
app.get("/registro/confirmar/:token", (req, res) => {
  res.set("Cache-Control", "no-store");
  const p = leerRegistrosPendientes()[huellaToken(req.params.token)];
  if (!p) {
    return res.status(404).send(paginaRegistro("Enlace vencido", `
      <div class="reg" style="text-align:center;">
        <h1 class="titulo-pagina">Este enlace ya no sirve</h1>
        <p>Puede que ya lo hayas usado o que hayan pasado más de 24 horas.</p>
        <a class="boton" href="/registro">Registrarme de nuevo</a>
        <p class="nota" style="margin-top:14px;">¿Ya lo activaste? <a href="/mis-negocios">Entra aquí</a>.</p>
      </div>`));
  }
  res.send(paginaRegistro("Activar prueba", `
    <form class="reg" method="POST" action="/registro/confirmar/${encodeURIComponent(req.params.token)}" style="text-align:center;">
      <h1 class="titulo-pagina">${escaparHtml(p.nombre)}</h1>
      <p>Todo listo para empezar tus ${DIAS_PRUEBA} días gratis.</p>
      <button type="submit">Activar y entrar a mi panel</button>
    </form>`));
});

app.post("/registro/confirmar/:token", limitarIntentos(10, 15), async (req, res) => {
  const pendientes = leerRegistrosPendientes();
  const huella = huellaToken(req.params.token);
  const p = pendientes[huella];
  if (!p) return res.redirect(303, `/registro/confirmar/${encodeURIComponent(req.params.token)}`);
  // Se borra antes de crear: el mismo enlace no crea dos negocios.
  delete pendientes[huella];
  escribirJsonSeguro(REGISTROS_FILE, pendientes);

  const codigos = leerCodigos();
  let slug;
  do { slug = generarCodigo(); } while (codigos[slug] || NEGOCIOS[slug]);
  // Clave larga al azar que nadie ve: el dueño entra con su correo (enlace o
  // Google) y puede ponerse una clave propia desde su panel.
  const { salt, hash } = hashClaveNegocio(crypto.randomBytes(24).toString("hex"));
  const ahora = new Date().toISOString();
  codigos[slug] = {
    activado: true,
    creado: ahora,
    activadoEl: ahora,
    origen: "registro-web",
    negocio: {
      nombre: p.nombre,
      googleUrl: "",
      categoria: CATEGORIA_DE_TIPO[p.tipo || "restaurante"] || "otro",
      pais: "colombia",
      claveAccesoHash: hash,
      claveAccesoSalt: salt,
      email: p.email,
      dueno: p.dueno,
      telefono: p.telefono,
      ciudad: p.ciudad,
      plan: "basico",
      planRestaurante: true,
      precioMensual: PRECIO_RESTAURANTE_COP, precioDesde: PRECIO_DESDE,
      direccion: "",
    },
  };
  guardarCodigos(codigos);
  const hasta = pedidosRestaurante.iniciarPrueba(slug, DIAS_PRUEBA, p.tipo);
  registrarAuditoriaGlobal("registro_prueba", `"${p.nombre}" (${slug}) se registró solo con ${DIAS_PRUEBA} días gratis`, req);

  const destino = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  if (destino) {
    enviarEmail(
      destino,
      `🎉 Nuevo negocio en prueba: ${p.nombre}`,
      `<p><b>${escaparHtml(p.nombre)}</b> (${escaparHtml(slug)}) empezó su prueba gratis. Tipo: ${escaparHtml((TIPOS_NEGOCIO[p.tipo] || TIPOS_NEGOCIO.restaurante).nombre)}.</p>
       <p>Dueño: ${escaparHtml(p.dueno)}<br>Correo: ${escaparHtml(p.email)}<br>Celular: ${escaparHtml(p.telefono)}<br>Ciudad: ${escaparHtml(p.ciudad)}</p>
       <p>La prueba termina el ${new Date(hasta).toLocaleDateString("es-CO", { timeZone: "America/Bogota" })}.</p>`
    ).catch(() => {});
  }

  ponerCookieSesion(res, slug);
  res.set("Cache-Control", "no-store");
  res.redirect(303, `/mi-panel/${encodeURIComponent(slug)}/restaurante?bienvenida=1`);
});

// Avisos por correo: 5 días antes de que termine la prueba, y el día que termina.
// Se revisa cada 6 horas; cada aviso se manda una sola vez.
async function avisarPruebasPorVencer() {
  for (const slug of pedidosRestaurante.enPrueba()) {
    try {
      const pr = pedidosRestaurante.estadoPrueba(slug);
      const negocio = obtenerNegocio(slug);
      if (!pr || !negocio || !negocio.email) continue;
      const avisos = negocio.avisosPrueba || {};
      const tipo = pr.vencida ? "fin" : pr.dias <= 5 ? "cinco" : null;
      if (!tipo || avisos[tipo]) continue;
      guardarCambiosNegocio(slug, negocio, { avisosPrueba: { ...avisos, [tipo]: new Date().toISOString() } });
      const base = process.env.TAPIN_URL || "https://tapincol.com";
      const link = `${base.replace(/\/$/, "")}/suscripcion/${slug}?key=${generarLinkAccesoNegocio(slug, 10)}`;
      const asunto = tipo === "fin" ? "Tu prueba gratis de Tapin terminó" : `Te quedan ${pr.dias} días de prueba en Tapin`;
      const texto = tipo === "fin"
        ? `Tus 30 días gratis de <b>${escaparHtml(negocio.nombre)}</b> terminaron. Tu menú y tus pedidos siguen guardados: agrega tu tarjeta para seguir usando Tapin.`
        : `A <b>${escaparHtml(negocio.nombre)}</b> le quedan ${pr.dias} días de prueba gratis. Si quieres seguir sin cortes, agrega tu tarjeta ahora: no se cobra nada hasta que termine la prueba.`;
      await enviarEmail(negocio.email, asunto, `
        <div style="font-family:-apple-system,Arial,sans-serif;max-width:440px;">
          <p>${texto}</p>
          <p>Precio: $${precioMensualDe(slug, negocio).toLocaleString("es-CO")} al mes, sin permanencia.</p>
          <a href="${link}" style="display:inline-block;background:${MARCA.verde};color:#fff;text-decoration:none;padding:14px 24px;border-radius:10px;font-weight:700;margin:16px 0;">Agregar mi tarjeta</a>
        </div>`);
    } catch (err) {
      console.error(`[prueba] aviso de ${slug}:`, err.message);
    }
  }
}

// ---------- Varias sedes ----------
// Una sede nueva es un negocio aparte (sedes.js), con su prueba gratis y su
// mensualidad. La clave es al azar: el dueño entra desde la sede principal o con su correo.
function crearSede(principal, n, { nombre, ciudad, direccion, tipoLocal }, req) {
  const codigos = leerCodigos();
  let slug;
  do { slug = generarCodigo(); } while (codigos[slug] || NEGOCIOS[slug]);
  const { salt, hash } = hashClaveNegocio(crypto.randomBytes(24).toString("hex"));
  const ahora = new Date().toISOString();
  codigos[slug] = {
    activado: true, creado: ahora, activadoEl: ahora, origen: "sede",
    negocio: {
      nombre, googleUrl: "", categoria: n.categoria || "otro", pais: n.pais || "colombia",
      claveAccesoHash: hash, claveAccesoSalt: salt,
      email: n.email || "", dueno: n.dueno || "", telefono: n.telefono || "", ciudad, direccion,
      plan: "basico", planRestaurante: true, precioMensual: PRECIO_RESTAURANTE_COP, precioDesde: PRECIO_DESDE, sedeDe: principal,
    },
  };
  guardarCodigos(codigos);
  pedidosRestaurante.iniciarPrueba(slug, DIAS_PRUEBA, tipoLocal);
  registrarAuditoriaGlobal("sede_nueva", `"${nombre}" (${slug}) se creó como sede de "${n.nombre}" (${principal})`, req);
  return slug;
}

// ---------- Menús y pedidos desde la mesa ----------
// Todo vive en restaurante.js; aquí solo le pasamos lo que necesita.
const pedidosRestaurante = require("./restaurante")(app, {
  DATA_DIR, MARCA, ESTILO_BASE, logoSvg, escaparHtml, obtenerNegocio, zonaDe,
  claveEfectiva, claveNegocioValida, tieneClaveConfigurada, adminSesionValida,
  generarLinkAccesoNegocio, limitarIntentos, htmlSidebarNegocio, ESTILO_SIDEBAR_NEGOCIO,
  anotarFalloClave, negocioBloqueado, pagoAlDia, cobroFallido, precioMensualDe, enviarEmail,
  PRECIO_INVENTARIO_COP, PRECIO_RESTAURANTE_COP, DIAS_PRUEBA,
  todosLosNegocios, guardarCambiosNegocio, leerCookie, ponerCookieSesion, crearSede,
});
if (typeof pedidosRestaurante.extrasMensuales === "function") extrasMensualesDe = pedidosRestaurante.extrasMensuales;
setTimeout(() => avisarPruebasPorVencer().catch(() => {}), 60 * 1000);
setInterval(() => avisarPruebasPorVencer().catch(() => {}), 6 * 60 * 60 * 1000);

// Debe ir DESPUÉS de todas las rutas — Express solo la usa cuando algo
// lanza un error dentro de una ruta y nadie lo atrapó explícitamente.
app.use((err, req, res, next) => {
  // Un envío dañado o demasiado grande es culpa de quien lo manda: no es una
  // falla de Tapin y no debe llenar de alertas el correo.
  const estado = Number(err && (err.status || err.statusCode));
  if (estado >= 400 && estado < 500 && !res.headersSent) {
    const mensaje = estado === 413 ? "Lo que enviaste es demasiado grande." : "No pudimos leer lo que enviaste. Recarga la página e inténtalo de nuevo.";
    return /json/.test(req.get("accept") || "") ? res.status(estado).json({ ok: false, error: mensaje }) : res.status(estado).send(mensaje);
  }
  avisarErrorCritico(`${req.method} ${req.path}`, err);
  if (res.headersSent) return next(err);
  res.status(500).send("Ocurrió un error inesperado. Ya quedó registrado para revisarlo.");
});

app.listen(PORT, () => {
  console.log(`Tapin backend corriendo en el puerto ${PORT}`);
  if (!process.env.ADMIN_KEY) {
    console.warn(
      "\n⚠️  ADVERTENCIA DE SEGURIDAD: no configuraste ADMIN_KEY en las variables de " +
      "entorno de Render. El panel de administrador está usando la clave por defecto " +
      "'cambia-esta-clave', que cualquiera puede ver en el código público. Ve a Render " +
      "→ Environment → agrega ADMIN_KEY con una clave larga y difícil de adivinar.\n"
    );
  }
});
