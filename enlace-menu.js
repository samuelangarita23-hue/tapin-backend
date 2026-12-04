// Baja el menú desde un enlace que pega el dueño: PDF, foto, Word, Google Drive,
// Google Docs, Dropbox o una página web con el menú. Canva, Instagram y Facebook
// no se pueden leer desde un servidor: se explica qué hacer.
//
// Seguridad: el servidor solo se conecta a direcciones públicas de internet (nunca
// a la red interna de Render ni a 127.0.0.1), revisa cada redirección, corta las
// descargas grandes y se rinde a los 20 segundos.
const dns = require("dns");
const net = require("net");
const http = require("http");
const https = require("https");
const { tipoDe } = require("./lector-menu");

const MAX_ARCHIVO = 20 * 1024 * 1024;
const MAX_FOTO = 5 * 1024 * 1024;
const MAX_FOTOS_WEB = 12;
const TIEMPO = 20 * 1000;
const AGENTE = "Mozilla/5.0 (compatible; TapinMenu/1.0; +https://tapincol.com)";

// ---------- Direcciones que nunca se visitan ----------
function ipv4Privada(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);
}
function ipPrivada(ip) {
  if (net.isIPv4(ip)) return ipv4Privada(ip);
  if (!net.isIPv6(ip)) return true;
  const x = ip.toLowerCase();
  const v4 = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (v4) return ipv4Privada(v4[1]);
  if (/^::ffff:/.test(x) || /^64:ff9b:/.test(x)) return true;
  return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || /^2001:db8:/.test(x) || /^2001:0?:/.test(x) || /^100::/.test(x);
}
// Se usa como "lookup" de la conexión: así se revisa la dirección que de verdad se usa.
function buscarSegura(host, opciones, cb) {
  if (typeof opciones === "function") { cb = opciones; opciones = {}; }
  dns.lookup(host, { all: true, verbatim: true }, (err, lista) => {
    if (err) return cb(err);
    const buenas = (lista || []).filter((x) => !ipPrivada(x.address));
    if (!buenas.length || buenas.length !== lista.length) {
      const e = new Error("direccion-privada");
      e.code = "TAPIN_PRIVADA";
      return cb(e);
    }
    if (opciones && opciones.all) return cb(null, buenas);
    cb(null, buenas[0].address, buenas[0].family);
  });
}

// ---------- Enlaces conocidos ----------
function prepararUrl(texto) {
  let u;
  try { u = new URL(String(texto || "").trim()); } catch (_) { return { error: "Ese enlace no se ve completo. Cópialo de nuevo; debe empezar por https://" }; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "Ese enlace no se puede abrir. Debe empezar por https://" };
  if (u.username || u.password) return { error: "Ese enlace no se puede abrir." };
  if (u.port && u.port !== "80" && u.port !== "443") return { error: "Ese enlace no se puede abrir." };
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (net.isIP(host.replace(/^\[|\]$/g, "")) && ipPrivada(host.replace(/^\[|\]$/g, ""))) return { error: "Ese enlace no se puede abrir." };
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return { error: "Ese enlace no se puede abrir." };

  const es = (d) => host === d || host.endsWith("." + d);
  if (es("canva.com") || es("canva.site") || es("canva.link")) {
    return { error: "Canva no deja leer sus diseños desde un enlace. En Canva toca Compartir → Descargar → PDF, y sube ese PDF aquí: así también salen las fotos de tus platos.", canva: true };
  }
  if (es("instagram.com") || es("facebook.com") || es("fb.com") || es("tiktok.com")) {
    return { error: "Instagram, Facebook y TikTok no dejan leer sus publicaciones sin iniciar sesión. Guarda las fotos del menú en tu celular y súbelas aquí." };
  }
  // Google Drive: enlace para ver → enlace de descarga.
  if (es("drive.google.com")) {
    const id = (/\/file\/d\/([\w-]{10,})/.exec(u.pathname) || [])[1] || u.searchParams.get("id");
    if (id && /^[\w-]{10,}$/.test(id)) u = new URL(`https://drive.google.com/uc?export=download&id=${id}`);
  }
  // Google Docs, Hojas y Presentaciones: se piden como PDF.
  if (es("docs.google.com")) {
    const m = /^\/(document|spreadsheets|presentation)\/d\/([\w-]{10,})/.exec(u.pathname);
    if (m) u = new URL(m[1] === "presentation" ? `https://docs.google.com/presentation/d/${m[2]}/export/pdf` : `https://docs.google.com/${m[1]}/d/${m[2]}/export?format=pdf`);
  }
  if (es("dropbox.com")) u.searchParams.set("dl", "1");
  return { url: u };
}

// ---------- Descarga con límites ----------
function bajar(url, maximo, saltos = 0) {
  return new Promise((ok) => {
    if (saltos > 5) return ok({ error: "El enlace redirige demasiadas veces." });
    const modulo = url.protocol === "https:" ? https : http;
    let terminado = false;
    const fin = (x) => { if (!terminado) { terminado = true; clearTimeout(reloj); ok(x); } };
    const req = modulo.get(url, {
      lookup: buscarSegura,
      headers: { "User-Agent": AGENTE, Accept: "application/pdf,image/*,text/html;q=0.9,*/*;q=0.5", "Accept-Language": "es-CO,es;q=0.9" },
    }, (res) => {
      const estado = res.statusCode || 0;
      if (estado >= 300 && estado < 400 && res.headers.location) {
        res.resume();
        let otra;
        try { otra = new URL(res.headers.location, url); } catch (_) { return fin({ error: "El enlace redirige a una dirección rara." }); }
        const revisada = prepararUrl(otra.href);
        if (revisada.error) return fin(revisada);
        return bajar(revisada.url, maximo, saltos + 1).then(fin);
      }
      if (estado === 401 || estado === 403) { res.resume(); return fin({ error: "Ese enlace es privado. Compártelo como \"cualquier persona con el enlace\" o descarga el archivo y súbelo aquí." }); }
      if (estado === 404 || estado === 410) { res.resume(); return fin({ error: "Ese enlace ya no existe. Revisa que esté bien copiado." }); }
      if (estado < 200 || estado >= 300) { res.resume(); return fin({ error: "La página del enlace no respondió bien. Inténtalo más tarde o sube el archivo." }); }
      const declarado = Number(res.headers["content-length"] || 0);
      if (declarado > maximo) { res.destroy(); return fin({ error: "El archivo del enlace es muy pesado (máximo 20 MB)." }); }
      const trozos = [];
      let total = 0;
      res.on("data", (d) => {
        total += d.length;
        if (total > maximo) { res.destroy(); return fin({ error: "El archivo del enlace es muy pesado (máximo 20 MB)." }); }
        trozos.push(d);
      });
      res.on("end", () => fin({ buf: Buffer.concat(trozos), tipo: String(res.headers["content-type"] || "").toLowerCase(), url }));
      res.on("error", () => fin({ error: "Se cortó la descarga. Inténtalo de nuevo." }));
    });
    const reloj = setTimeout(() => { req.destroy(); fin({ error: "El enlace tardó demasiado en abrir. Inténtalo de nuevo o sube el archivo." }); }, TIEMPO);
    req.on("error", (err) => fin({ error: err && err.code === "TAPIN_PRIVADA" ? "Ese enlace no se puede abrir." : err && err.code === "ENOTFOUND" ? "No encontramos esa página. Revisa el enlace." : "No pudimos abrir el enlace. Revisa que esté bien copiado." }));
  });
}

// ---------- Página web con el menú ----------
const ENTIDADES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ", uuml: "ü", iexcl: "¡", iquest: "¿", deg: "°", middot: "·", bull: "•", ndash: "–", mdash: "—" };
function decodificar(t) {
  return t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, x) => {
    if (x[0] === "#") {
      const n = x[1] === "x" || x[1] === "X" ? parseInt(x.slice(2), 16) : Number(x.slice(1));
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    }
    return ENTIDADES[x] !== undefined ? ENTIDADES[x] : m;
  });
}
function textoDeHtml(html) {
  return decodificar(html
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(td|th)\s*>/gi, "\t")
    .replace(/<(br|hr)\b[^>]*>|<\/(p|div|li|tr|h[1-6]|section|article|header|footer|dt|dd|table|ul|ol)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \u00a0]{2,}/g, " ")
    .replace(/[ \u00a0]*\t[ \u00a0]*/g, "\t")
    .replace(/[ \t\u00a0]+\n/g, "\n")
    .replace(/\n[ \u00a0]+/g, "\n")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}
function fotosDeHtml(html, base) {
  const urls = [];
  const agregar = (v) => {
    if (!v) return;
    try {
      const u = new URL(decodificar(v.trim().split(/\s+/)[0]), base);
      if ((u.protocol === "https:" || u.protocol === "http:") && !/\.(svg|gif|ico)(\?|$)/i.test(u.pathname) && !/logo|icon|sprite|favicon|avatar|banner-redes|whatsapp|pixel/i.test(u.pathname)) urls.push(u.href);
    } catch (_) { /* dirección rara */ }
  };
  for (const m of html.matchAll(/<meta[^>]+property=["']og:image["'][^>]*content=["']([^"']+)["']/gi)) agregar(m[1]);
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const etiqueta = m[0];
    const src = /\s(?:data-src|data-lazy-src|src)=["']([^"']+)["']/i.exec(etiqueta);
    const srcset = /\ssrcset=["']([^"']+)["']/i.exec(etiqueta);
    if (src && !/^data:/i.test(src[1])) agregar(src[1]);
    else if (srcset) agregar(srcset[1].split(",").pop());
  }
  return [...new Set(urls)];
}
async function fotosWeb(urls) {
  const fotos = [];
  for (let i = 0; i < urls.length && fotos.length < MAX_FOTOS_WEB; i += 4) {
    const lote = await Promise.all(urls.slice(i, i + 4).map(async (href) => {
      const r = prepararUrl(href);
      if (r.error) return null;
      const b = await bajar(r.url, MAX_FOTO);
      if (b.error || !b.buf) return null;
      const tipo = tipoDe(b.buf);
      if (!["image/jpeg", "image/png", "image/webp"].includes(tipo) || b.buf.length < 15 * 1024) return null;
      return { tipo, buf: b.buf };
    }));
    for (const f of lote) if (f && fotos.length < MAX_FOTOS_WEB) fotos.push(f);
  }
  return fotos;
}

// Devuelve { archivos: [{ nombre, buf }] } o { web: { nombre, texto, fotos } } o { error }.
async function leerEnlace(texto) {
  const r = prepararUrl(texto);
  if (r.error) return r;
  const b = await bajar(r.url, MAX_ARCHIVO);
  if (b.error) return b;
  if (!b.buf.length) return { error: "El enlace no trae nada. Revisa que esté bien copiado." };
  const tipo = tipoDe(b.buf);
  const nombre = decodeURIComponent((b.url.pathname.split("/").pop() || b.url.hostname)).slice(0, 80) || b.url.hostname;
  if (tipo === "application/pdf" || tipo.startsWith("image/") || tipo === "zip") return { archivos: [{ nombre, buf: b.buf }] };
  if (tipo === "doc-viejo") return { error: "Ese enlace es un Word antiguo (.doc). Guárdalo como PDF o .docx y súbelo aquí." };
  const cuerpo = b.buf.toString("utf8");
  if (/text\/plain/.test(b.tipo)) return { web: { nombre: b.url.hostname, texto: cuerpo.slice(0, 60000), fotos: [] } };
  if (!/html/.test(b.tipo) && !/<html|<body|<div/i.test(cuerpo.slice(0, 5000))) return { error: "No reconocemos lo que trae ese enlace. Sube el menú como PDF, foto o Word." };
  if (/drive\.google\.com|docs\.google\.com/.test(b.url.hostname) && /ServiceLogin|accounts\.google\.com/.test(cuerpo)) {
    return { error: "Ese archivo de Google es privado. En Google Drive, compártelo como \"cualquier persona con el enlace\", o descárgalo y súbelo aquí." };
  }
  const textoWeb = textoDeHtml(cuerpo).slice(0, 60000);
  if (textoWeb.replace(/\s+/g, "").length < 80) {
    return { error: "Esa página no muestra el menú sin abrirla en un navegador. Descarga el menú como PDF (o toma capturas de pantalla) y súbelo aquí." };
  }
  const fotos = await fotosWeb(fotosDeHtml(cuerpo, b.url).slice(0, 30));
  return { web: { nombre: b.url.hostname, texto: textoWeb, fotos } };
}

module.exports = { leerEnlace, prepararUrl, ipPrivada, buscarSegura, textoDeHtml, fotosDeHtml };
