// Lector del menú SIN IA. Corre en el celular o computador del dueño:
//   - PDF con texto: se saca el texto con pdf.js (de Mozilla), respetando columnas.
//   - Fotos y PDF escaneados: se leen las letras con Tesseract (OCR gratuito).
// Nada sale a otras empresas: las librerías se sirven desde este mismo servidor.
// El texto leído pasa por el lector simple de siempre (leerMenuPegado), y el
// dueño revisa todo antes de guardar. No pone fotos de platos: sin IA no se
// sabe a qué producto corresponde cada foto.
const fs = require("fs");
const path = require("path");

// ---------- Archivos que necesita el navegador ----------
function carpeta(paquete) {
  try { return path.dirname(require.resolve(`${paquete}/package.json`)); } catch (_) { return null; }
}
const TIPOS = { ".mjs": "text/javascript; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm", ".gz": "application/octet-stream" };

// Lista cerrada: solo se sirven estos archivos, nunca una ruta que pida el navegador.
function armarLista() {
  const lista = new Map();
  const pdf = carpeta("pdfjs-dist");
  const tes = carpeta("tesseract.js");
  const nucleo = carpeta("tesseract.js-core");
  const idioma = carpeta("@tesseract.js-data/spa");
  if (pdf) {
    lista.set("pdf.min.mjs", path.join(pdf, "legacy", "build", "pdf.min.mjs"));
    lista.set("pdf.worker.min.mjs", path.join(pdf, "legacy", "build", "pdf.worker.min.mjs"));
    for (const f of ["openjpeg.wasm", "jbig2.wasm", "qcms_bg.wasm", "openjpeg_nowasm_fallback.js", "jbig2_nowasm_fallback.js"]) {
      lista.set(`pdfwasm/${f}`, path.join(pdf, "wasm", f));
    }
  }
  if (tes) {
    lista.set("tesseract.min.js", path.join(tes, "dist", "tesseract.min.js"));
    lista.set("worker.min.js", path.join(tes, "dist", "worker.min.js"));
  }
  if (nucleo) {
    try {
      for (const f of fs.readdirSync(nucleo)) {
        if (/^tesseract-core[\w-]*\.(js|wasm)$|^tesseract-core[\w-]*\.wasm\.js$/.test(f)) lista.set(`core/${f}`, path.join(nucleo, f));
      }
    } catch (_) { /* sin núcleo: no hay OCR */ }
  }
  if (idioma) lista.set("idioma/spa.traineddata.gz", path.join(idioma, "4.0.0_best_int", "spa.traineddata.gz"));
  for (const [k, v] of lista) if (!fs.existsSync(v)) lista.delete(k);
  return lista;
}
const ARCHIVOS = armarLista();
const leePdf = ARCHIVOS.has("pdf.min.mjs") && ARCHIVOS.has("pdf.worker.min.mjs");
const leeFotos = ARCHIVOS.has("tesseract.min.js") && ARCHIVOS.has("worker.min.js") && ARCHIVOS.has("idioma/spa.traineddata.gz") && [...ARCHIVOS.keys()].some((k) => k.startsWith("core/"));

function montar(app, base = "/lector-local") {
  app.get(`${base}/*`, (req, res) => {
    const nombre = req.params[0];
    const archivo = ARCHIVOS.get(nombre);
    if (!archivo) return res.status(404).send("No encontrado.");
    res.setHeader("Content-Type", TIPOS[path.extname(archivo)] || "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=604800");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.sendFile(archivo);
  });
}

// ---------- Funciones que corren en el navegador ----------
// Se insertan en la página con .toString(): no pueden usar nada de este archivo.

// Arma el texto de una página de PDF con los trozos que da pdf.js, fila por fila
// y columna por columna (las cartas suelen venir en dos o tres columnas).
// items: [{ str, transform: [a, b, c, d, x, y], width, height }].
function textoDePaginaPdf(items, anchoPagina) {
  const SOLO_PRECIO = /^[\s$.:·…\-–—|]*\$?\s*\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?\s*(?:k|mil|cop)?\s*$/i;
  const trozos = [];
  for (const it of items || []) {
    const s = String((it && it.str) || "");
    if (!s.trim()) continue;
    const t = it.transform || [1, 0, 0, 1, 0, 0];
    const alto = Math.abs(it.height || t[3] || t[0] || 10) || 10;
    trozos.push({ s, x: t[4], y: t[5], w: Math.max(0, it.width || s.length * alto * 0.5), h: alto });
  }
  if (!trozos.length) return "";
  // 1) Filas: trozos con casi la misma altura en la página (y crece hacia arriba).
  trozos.sort((a, b) => b.y - a.y || a.x - b.x);
  const filas = [];
  for (const t of trozos) {
    const f = filas[filas.length - 1];
    if (f && Math.abs(f.y - t.y) <= Math.min(f.h, t.h) * 0.45) { f.trozos.push(t); f.h = Math.max(f.h, t.h); }
    else filas.push({ y: t.y, h: t.h, trozos: [t] });
  }
  // 2) Dentro de cada fila, segmentos: trozos separados por un espacio grande.
  const segmentos = [];
  filas.forEach((f, fila) => {
    f.trozos.sort((a, b) => a.x - b.x);
    let seg = null;
    for (const t of f.trozos) {
      if (seg && t.x - (seg.x1) <= f.h * 1.6) {
        seg.s += (t.x - seg.x1 > f.h * 0.15 && !/\s$/.test(seg.s) && !/^\s/.test(t.s) ? " " : "") + t.s;
        seg.x1 = Math.max(seg.x1, t.x + t.w);
      } else {
        seg = { s: t.s, x0: t.x, x1: t.x + t.w, fila };
        segmentos.push(seg);
      }
    }
  });
  // 3) Columnas: franjas verticales vacías. Si lo que queda a la derecha son casi
  // solo precios, no es otra columna: son los precios de la misma.
  const ancho = anchoPagina > 0 ? anchoPagina : Math.max(...segmentos.map((s) => s.x1));
  const N = 200;
  const ocupado = new Array(N).fill(0);
  // Solo cuentan las filas con varias partes: un título o un pie de página que
  // cruza toda la hoja no debe tapar el espacio entre columnas.
  const partesPorFila = new Map();
  for (const s of segmentos) partesPorFila.set(s.fila, (partesPorFila.get(s.fila) || 0) + 1);
  for (const s of segmentos) {
    if (partesPorFila.get(s.fila) < 2) continue;
    const a = Math.max(0, Math.floor((s.x0 / ancho) * N)), b = Math.min(N - 1, Math.floor((s.x1 / ancho) * N));
    for (let k = a; k <= b; k++) ocupado[k]++;
  }
  const candidatos = [];
  let k = Math.floor(N * 0.15);
  while (k < N * 0.85) {
    if (ocupado[k] > 0) { k++; continue; }
    let fin = k;
    while (fin < N && ocupado[fin] === 0) fin++;
    if (fin - k >= 2) candidatos.push(((k + fin) / 2 / N) * ancho);
    k = fin;
  }
  // Cada franja vale como columna solo si lo que hay hasta la siguiente franja
  // no son casi solo precios (esos son los precios de la columna de la izquierda).
  const enFilas = segmentos.filter((s) => partesPorFila.get(s.fila) >= 2);
  const centro = (s) => (s.x0 + s.x1) / 2;
  const cortes = candidatos.filter((x, i) => {
    const hasta = i + 1 < candidatos.length ? candidatos[i + 1] : Infinity;
    const izquierda = enFilas.filter((s) => centro(s) < x).length;
    const region = enFilas.filter((s) => centro(s) > x && centro(s) < hasta);
    const precios = region.filter((s) => SOLO_PRECIO.test(s.s)).length;
    return izquierda >= 3 && region.length >= 3 && precios / region.length < 0.6;
  });
  const columna = (s) => cortes.filter((x) => (s.x0 + s.x1) / 2 > x).length;
  // 4) Texto: columna por columna, de arriba abajo; los segmentos de una fila se unen.
  const bloques = [];
  for (let c = 0; c <= cortes.length; c++) {
    const lineas = [];
    let filaActual = -1;
    for (const s of segmentos) {
      if (columna(s) !== c) continue;
      if (s.fila === filaActual) lineas[lineas.length - 1] += "  " + s.s.trim();
      else { lineas.push(s.s.trim()); filaActual = s.fila; }
    }
    if (lineas.length) bloques.push(lineas.join("\n"));
  }
  return bloques.join("\n\n");
}

// Limpia el texto leído (PDF u OCR) para que el lector simple lo entienda:
// arregla errores típicos del OCR en los precios, pasa "18 mil" o "18k" a 18.000,
// y junta el precio que quedó solo en su línea con el producto de arriba.
function prepararTextoLeido(texto) {
  const miles = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const normal = (l) => {
    let s = String(l).replace(/[|_¦]+/g, " ").replace(/\s+/g, " ").trim();
    // En cifras, el OCR confunde la O con el 0 y la l o la I con el 1.
    s = s.replace(/\d[\dOoIl.,']*[\dOo]/g, (m) => m.replace(/[Oo]/g, "0").replace(/[Il]/g, "1"));
    s = s.replace(/(\d)'(\d{3})/g, "$1.$2");
    // Un signo $ leído como S: "S12.000".
    s = s.replace(/(^|\s)S\s?(?=\d{1,3}[.,]\d{3}\b)/g, "$1$");
    // "18 mil", "18k", "18.5k" -> 18.000 / 18.500
    s = s.replace(/(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:k|mil)\b\.?/gi, (_, n) => miles(Math.round(parseFloat(n.replace(",", ".")) * 1000)));
    return s;
  };
  const SOLO_PRECIO = /^[\s.:·…\-–—]*(\$?\s*(?:\d{1,3}(?:[.,]\d{3})+|\d{4,7}|\d{1,3}[.,]\d{1,2}))\s*(?:cop|pesos)?$/i;
  const CON_PRECIO = /^(.*?)[\s.:·…\-–—|]*\$?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]00)?|\d+(?:[.,]\d{1,2})?)\s*(?:cop|pesos)?$/i;
  const esDescripcion = (l) => l.length > 40 || /^[a-záéíóúñ(,+]/.test(l) || /[.,;]$/.test(l);
  const salida = [];
  let pendiente = []; // líneas sin precio desde el último producto
  for (const original of String(texto || "").split(/\r?\n/)) {
    const l = normal(original);
    if (!l) { if (pendiente.length) { salida.push(...pendiente); pendiente = []; } salida.push(""); continue; }
    // Ruido del OCR: un solo carácter o nada legible.
    if (l.length < 2 || !/[A-Za-zÁÉÍÓÚÑáéíóúñ0-9]/.test(l)) continue;
    const solo = l.match(SOLO_PRECIO);
    if (solo) {
      const precio = solo[1].replace(/\s+/g, "");
      if (pendiente.length) {
        // El nombre es la última línea que no parece descripción; lo de antes son títulos.
        let i = pendiente.length - 1;
        while (i > 0 && esDescripcion(pendiente[i])) i--;
        const nombre = pendiente[i];
        const descripcion = pendiente.slice(i + 1).join(" ");
        salida.push(...pendiente.slice(0, i));
        salida.push(descripcion ? `${nombre} - ${descripcion} ${precio}` : `${nombre} ${precio}`);
        pendiente = [];
      } else salida.push(l);
      continue;
    }
    const conPrecio = l.match(CON_PRECIO);
    if (conPrecio && conPrecio[1].trim()) {
      salida.push(...pendiente, l);
      pendiente = [];
      continue;
    }
    pendiente.push(l);
  }
  salida.push(...pendiente);
  return salida.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

module.exports = { montar, leePdf, leeFotos, textoDePaginaPdf, prepararTextoLeido, ARCHIVOS };
