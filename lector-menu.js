// Lee el menú de un restaurante desde fotos, PDF o Word con Claude (Anthropic).
// Nunca guarda nada: devuelve una lista que el dueño revisa antes de guardar.
// Necesita ANTHROPIC_API_KEY en Render. Sin ella, Word y texto se leen con el
// lector simple de siempre, y fotos/PDF avisan que todavía no está activo.
const zlib = require("zlib");

let Anthropic = null;
try {
  const sdk = require("@anthropic-ai/sdk");
  Anthropic = sdk.default || sdk.Anthropic || sdk;
} catch (_) {
  Anthropic = null; // sin el paquete instalado, solo funciona el lector simple
}

const MODELO = "claude-opus-5-5";
const MAX_PRODUCTOS_LEIDOS = 300;

const disponible = () => !!(Anthropic && process.env.ANTHROPIC_API_KEY);

let cliente = null;
function clienteIA() {
  // Una sola instancia; lee ANTHROPIC_API_KEY (y ANTHROPIC_BASE_URL en pruebas).
  if (!cliente) cliente = new Anthropic({ timeout: 150 * 1000, maxRetries: 1 });
  return cliente;
}

// ---------- Qué tipo de archivo es (por su contenido, no por su nombre) ----------
function tipoDe(buf) {
  if (buf.length < 8) return "";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buf.toString("ascii", 0, 3) === "GIF") return "image/gif";
  if (buf.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  if (buf.readUInt32LE(0) === 0x04034b50) return "zip";
  if (buf.readUInt32BE(0) === 0xd0cf11e0) return "doc-viejo";
  return "texto";
}

// ---------- ZIP mínimo (un .docx es un ZIP) ----------
// Devuelve [{ nombre, leer() }] o null si no es un ZIP válido.
function entradasZip(buf) {
  let fin = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { fin = i; break; }
  }
  if (fin < 0) return null;
  const total = buf.readUInt16LE(fin + 10);
  let p = buf.readUInt32LE(fin + 16);
  const lista = [];
  for (let n = 0; n < total && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const metodo = buf.readUInt16LE(p + 10);
    const comprimido = buf.readUInt32LE(p + 20);
    const largoNombre = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comentario = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nombre = buf.toString("utf8", p + 46, p + 46 + largoNombre);
    lista.push({
      nombre,
      leer() {
        if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) return null;
        const desde = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const datos = buf.subarray(desde, desde + comprimido);
        if (metodo === 8) return zlib.inflateRawSync(datos, { maxOutputLength: 30 * 1024 * 1024 });
        if (metodo === 0) return datos;
        return null;
      },
    });
    p += 46 + largoNombre + extra + comentario;
  }
  return lista;
}

// ---------- Texto de un Word (.docx): word/document.xml ----------
function textoDeDocx(buf) {
  const lista = entradasZip(buf);
  const doc = lista && lista.find((x) => x.nombre === "word/document.xml");
  if (!doc) return null;
  try {
    const xml = doc.leer();
    return xml ? xmlATexto(xml.toString("utf8")) : null;
  } catch (_) {
    return null;
  }
}
// Fotos pegadas en el Word (word/media/*.jpg|png).
function fotosDeDocx(buf) {
  const lista = entradasZip(buf) || [];
  const fotos = [];
  for (const x of lista) {
    if (!/^word\/media\/[^/]+\.(jpe?g|png)$/i.test(x.nombre)) continue;
    try {
      const datos = x.leer();
      const tipo = datos && tipoDe(datos);
      // Íconos diminutos y fotos enormes (la IA no las acepta) se dejan por fuera.
      if ((tipo === "image/jpeg" || tipo === "image/png") && datos.length >= 8000 && datos.length <= 3.7 * 1024 * 1024) fotos.push({ tipo, buf: datos });
    } catch (_) { /* foto dañada: se ignora */ }
  }
  return fotos;
}

// ---------- Fotos dentro de un PDF ----------
// Lector mínimo, sin dependencias: busca los objetos de imagen. Toma las JPEG tal
// cual (DCTDecode) y convierte a PNG las comprimidas con Flate en RGB o gris de 8 bits.
// Lo demás (CMYK, paletas, máscaras, PDF cifrados) se ignora: el menú se lee igual.
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function png(ancho, alto, tipoColor, idat) {
  const trozo = (tipo, datos) => {
    const largo = Buffer.alloc(4); largo.writeUInt32BE(datos.length);
    const cuerpo = Buffer.concat([Buffer.from(tipo, "ascii"), datos]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(cuerpo));
    return Buffer.concat([largo, cuerpo, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ancho, 0); ihdr.writeUInt32BE(alto, 4);
  ihdr[8] = 8; ihdr[9] = tipoColor; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), trozo("IHDR", ihdr), trozo("IDAT", idat), trozo("IEND", Buffer.alloc(0))]);
}
const MAX_FOTOS_LEIDAS = 20;
function fotosDePdf(buf) {
  const s = buf.toString("latin1");
  if (/\/Encrypt\s/.test(s.slice(-4096)) || /\/Encrypt\s*\d+\s+\d+\s+R/.test(s)) return [];
  let indice = null; // dónde empieza cada objeto; se arma una sola vez y solo si hace falta
  const objeto = (n) => {
    if (!indice) {
      indice = new Map();
      const re = /(?:^|[\r\n\s])(\d+)\s+0\s+obj\b/g;
      let o;
      while ((o = re.exec(s))) if (!indice.has(o[1])) indice.set(o[1], o.index);
    }
    const ini = indice.get(String(n));
    if (ini === undefined) return "";
    const fin = s.indexOf("endobj", ini);
    return fin < 0 ? "" : s.slice(ini, Math.min(fin, ini + 4000));
  };
  const numero = (dict, clave) => {
    const m = new RegExp(`/${clave}\\s+(\\d+)(\\s+0\\s+R)?`).exec(dict);
    if (!m) return null;
    if (!m[2]) return Number(m[1]);
    const ref = /obj\s*(\d+)\s*endobj/.exec(objeto(m[1]) + "endobj");
    return ref ? Number(ref[1]) : null;
  };
  const fotos = [];
  const vistas = new Set();
  const crudasVistas = new Set();
  // Las máscaras de transparencia (SMask) también son "imágenes", pero no son fotos.
  const mascaras = new Set();
  for (const x of s.matchAll(/\/(?:SMask|Mask)\s+(\d+)\s+0\s+R/g)) mascaras.add(x[1]);
  const marcador = /\/Subtype\s*\/Image\b/g;
  let m;
  while ((m = marcador.exec(s)) && fotos.length < MAX_FOTOS_LEIDAS * 2) {
    const inicioObj = s.lastIndexOf(" obj", m.index);
    const inicioStream = s.indexOf("stream", m.index);
    if (inicioObj < 0 || inicioStream < 0 || inicioStream - inicioObj > 6000) continue;
    const dict = s.slice(inicioObj, inicioStream);
    if (/\/ImageMask\s*true/.test(dict)) continue;
    const num = /(\d+)\s+0$/.exec(s.slice(Math.max(0, inicioObj - 24), inicioObj));
    if (num && mascaras.has(num[1])) continue;
    const ancho = numero(dict, "Width"), alto = numero(dict, "Height");
    if (!ancho || !alto || ancho < 200 || alto < 150 || ancho / alto > 4 || alto / ancho > 4) continue;
    const f = /\/Filter\s*(?:\[\s*\/(\w+)\s*(\/\w+)?[^\]]*\]|\/(\w+))/.exec(dict) || [];
    if (f[2]) continue; // dos filtros seguidos: no vale la pena
    const filtro = [null, f[1] || f[3]];
    let desde = inicioStream + 6;
    if (s[desde] === "\r") desde++;
    if (s[desde] === "\n") desde++;
    const largo = numero(dict, "Length");
    let hasta = largo && desde + largo <= buf.length && /^\s*endstream/.test(s.slice(desde + largo, desde + largo + 16)) ? desde + largo : -1;
    if (hasta < 0) {
      hasta = s.indexOf("endstream", desde);
      if (hasta < 0) continue;
      if (s[hasta - 1] === "\n") hasta--;
      if (s[hasta - 1] === "\r") hasta--;
    }
    const datos = buf.subarray(desde, hasta);
    if (datos.length < 2000 || datos.length > 24 * 1024 * 1024) continue;
    // La misma imagen repetida (fondos de diapositiva, logos) se procesa una sola vez.
    const huellaCruda = require("crypto").createHash("sha1").update(datos).digest("hex");
    if (crudasVistas.has(huellaCruda)) continue;
    crudasVistas.add(huellaCruda);
    // Espacio de color: RGB (3) o gris (1). ICCBased dice cuántos canales tiene.
    let canales = 0;
    const cs = /\/ColorSpace\s*(\/\w+|\[\s*\/ICCBased\s+(\d+)\s+0\s+R\s*\]|(\d+)\s+0\s+R)/.exec(dict);
    if (cs) {
      if (cs[1] === "/DeviceRGB") canales = 3;
      else if (cs[1] === "/DeviceGray") canales = 1;
      else if (cs[2]) canales = numero(objeto(cs[2]), "N") || 0;
      else if (cs[3]) {
        const ref = objeto(cs[3]);
        const icc = /\/ICCBased\s+(\d+)\s+0\s+R/.exec(ref);
        canales = /\/DeviceRGB/.test(ref) ? 3 : /\/DeviceGray/.test(ref) ? 1 : icc ? numero(objeto(icc[1]), "N") || 0 : 0;
      }
    }
    let foto = null;
    try {
      if (filtro[1] === "DCTDecode" && tipoDe(datos) === "image/jpeg" && canales !== 4) {
        if (datos.length <= 3.7 * 1024 * 1024) foto = { tipo: "image/jpeg", buf: Buffer.from(datos) };
      } else if (filtro[1] === "FlateDecode" && (canales === 3 || canales === 1) && (numero(dict, "BitsPerComponent") || 8) === 8) {
        const predictor = numero(dict, "Predictor") || 1;
        const tipoColor = canales === 3 ? 2 : 0;
        const fila = ancho * canales;
        if (predictor >= 10) {
          if (datos.length <= 3.7 * 1024 * 1024) foto = { tipo: "image/png", buf: png(ancho, alto, tipoColor, Buffer.from(datos)) };
        } else if (predictor === 1) {
          const crudo = zlib.inflateSync(datos, { maxOutputLength: 96 * 1024 * 1024 });
          if (crudo.length >= fila * alto) {
            // Fotos muy grandes se achican (tomando 1 de cada k píxeles): la IA no necesita más de ~1600 px.
            const k = Math.max(1, Math.ceil(Math.max(ancho, alto) / 1600));
            const an = Math.floor(ancho / k), al = Math.floor(alto / k);
            const filaNueva = an * canales;
            const filas = Buffer.alloc((filaNueva + 1) * al);
            for (let y = 0; y < al; y++) {
              const origen = y * k * fila, destino = y * (filaNueva + 1) + 1;
              if (k === 1) crudo.copy(filas, destino, origen, origen + fila);
              else for (let x = 0; x < an; x++) for (let c = 0; c < canales; c++) filas[destino + x * canales + c] = crudo[origen + x * k * canales + c];
            }
            const comprimido = zlib.deflateSync(filas, { level: 6 });
            if (comprimido.length <= 3.7 * 1024 * 1024) foto = { tipo: "image/png", buf: png(an, al, tipoColor, comprimido) };
          }
        }
      }
    } catch (_) {
      foto = null; // imagen rara: se ignora
    }
    if (!foto || foto.buf.length < 8000) continue; // casi vacía: color plano, no es foto
    const huella = require("crypto").createHash("sha1").update(foto.buf).digest("hex");
    if (vistas.has(huella)) continue;
    vistas.add(huella);
    fotos.push(foto);
  }
  return fotos.slice(0, MAX_FOTOS_LEIDAS);
}
function xmlATexto(xml) {
  return xml
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<\/w:tc>/g, "\t")
    .replace(/<w:br\/>|<w:cr\/>|<\/w:p>|<\/w:tr>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/[  ]+/g, " ")
    .replace(/\t+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Convierte lo que subió el dueño en partes listas para leer.
// archivos: [{ nombre, datos (base64) }]. Devuelve { partes, error }.
function prepararArchivos(archivos) {
  return prepararBuffers(archivos.map((a, indice) => {
    let buf;
    try { buf = Buffer.from(String(a.datos || ""), "base64"); } catch (_) { buf = Buffer.alloc(0); }
    return { nombre: a.nombre, buf, indice };
  }));
}
// Igual, pero con los archivos ya en memoria (por ejemplo, bajados de un enlace).
// indice: el número del archivo que subió el dueño (para recortar sus fotos en el celular).
function prepararBuffers(archivos) {
  const partes = [];
  for (const a of archivos) {
    const nombre = String(a.nombre || "archivo").slice(0, 80);
    const buf = a.buf || Buffer.alloc(0);
    const indice = a.indice === undefined ? -1 : a.indice;
    if (!buf.length) return { error: `No pudimos abrir “${nombre}”. Vuelve a elegirlo.` };
    const tipo = tipoDe(buf);
    if (tipo.startsWith("image/")) {
      if (buf.length > 5 * 1024 * 1024) return { error: `La foto “${nombre}” es muy pesada. Tómala de nuevo o súbela más pequeña.` };
      partes.push({ clase: "imagen", tipo, buf, nombre, indice });
    } else if (tipo === "application/pdf") {
      if (buf.length > 20 * 1024 * 1024) return { error: `El PDF “${nombre}” es muy pesado (máximo 20 MB).` };
      let fotos = [];
      try { fotos = fotosDePdf(buf); } catch (_) { fotos = []; }
      partes.push({ clase: "pdf", buf, nombre, fotos });
    } else if (tipo === "zip") {
      const texto = textoDeDocx(buf);
      if (texto === null) return { error: `“${nombre}” no parece un documento de Word (.docx). Súbelo como PDF o toma fotos del menú.` };
      if (!texto.trim()) return { error: `“${nombre}” no tiene texto. Si el menú es una imagen dentro del Word, súbelo como PDF o toma fotos.` };
      let fotos = [];
      try { fotos = fotosDeDocx(buf).slice(0, MAX_FOTOS_LEIDAS); } catch (_) { fotos = []; }
      partes.push({ clase: "texto", texto: texto.slice(0, 60000), nombre, fotos });
    } else if (tipo === "doc-viejo") {
      return { error: `“${nombre}” es un Word antiguo (.doc). Ábrelo y guárdalo como .docx o PDF, y vuelve a subirlo.` };
    } else {
      const texto = buf.toString("utf8");
      if (/\u0000/.test(texto) || /�{3,}/.test(texto)) {
        return { error: `No reconocemos el formato de “${nombre}”. Sube fotos, un PDF o un Word (.docx).` };
      }
      partes.push({ clase: "texto", texto: texto.slice(0, 60000), nombre });
    }
  }
  return { partes };
}

// ---------- Lectura con Claude ----------
const ESQUEMA = {
  type: "object",
  additionalProperties: false,
  required: ["legible", "problema", "productos", "fotos"],
  properties: {
    legible: { type: "boolean" },
    problema: { type: "string" },
    fotos: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["imagen", "caja", "producto", "categoria"],
        properties: {
          imagen: { type: "integer" },
          caja: { type: "array", items: { type: "integer" } },
          producto: { type: "string" },
          categoria: { type: "string" },
        },
      },
    },
    productos: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["categoria", "nombre", "descripcion", "precio", "dudoso", "motivo"],
        properties: {
          categoria: { type: "string" },
          nombre: { type: "string" },
          descripcion: { type: "string" },
          precio: { type: "integer" },
          dudoso: { type: "boolean" },
          motivo: { type: "string" },
        },
      },
    },
  },
};

const INSTRUCCIONES = `Lees cartas y menús de restaurantes de Colombia para pasarlos a una tienda en línea. El dueño revisará tu lista antes de publicarla, así que prefiere marcar una duda antes que adivinar.

Cómo leer:
- Un producto por cada cosa que se vende, con la categoría bajo la que aparece (el título de la sección, por ejemplo "Bebidas calientes"). Si no hay títulos, usa "Menú".
- Copia el nombre tal como está escrito, sin traducir ni corregir el estilo. La descripción es el texto que acompaña al producto (ingredientes, acompañamientos); si no hay, déjala vacía.
- Los precios son pesos colombianos enteros. En las cartas los miles se abrevian: "18.5", "18,5" o "18.5 mil" son 18500; "8" junto a otros precios de dos cifras es 8000; "$12.000" es 12000. Si un precio no se ve, está tapado, borroso o no estás seguro de cómo leerlo, pon precio 0, dudoso true y en motivo explica en pocas palabras qué revisar.
- Si un producto tiene varios tamaños o variantes con precio distinto (personal/mediana/grande, copa/botella), crea un producto por cada uno, con el tamaño en el nombre: "Pizza hawaiana mediana".
- No inventes productos, precios ni descripciones. No incluyas textos que no se venden (horarios, direcciones, redes sociales, avisos de propina, "precios incluyen IVA").
- Si varias imágenes son páginas del mismo menú, junta todo en una sola lista sin repetir productos.

Cuándo no se puede leer:
- legible es false si no se alcanza a leer la mayor parte del menú (foto borrosa, muy oscura, con reflejos, muy lejos, cortada) o si no es un menú. Entonces en problema explica al dueño, en una frase corta y amable en español, qué hacer para tomar una mejor foto, por ejemplo: "La foto está borrosa: tómala de nuevo con buena luz, de frente y sin moverte."
- Si se lee casi todo pero una parte no (por ejemplo, el borde derecho está cortado), legible es true, devuelve lo que sí se lee y en problema di qué parte falta. Si todo se lee bien, problema es "".

Fotos de los platos (lista fotos):
- Cada imagen viene antes con su número: "Imagen 3 (...)". Algunas son fotos del menú completo que tomó el dueño; otras son fotos que venían dentro del PDF, del Word o de la página web.
- Si el menú trae fotografías reales de comida o bebida, agrega una entrada por cada una. imagen es el número de la imagen donde está. caja es el recuadro de esa fotografía dentro de la imagen, en milésimas del ancho y del alto: [izquierda, arriba, derecha, abajo], de 0 a 1000. Si toda la imagen es la fotografía del plato, caja es [0, 0, 1000, 1000]. El recuadro debe tener solo la fotografía, sin títulos, precios ni bordes del papel.
- producto es el nombre del plato que muestra, escrito exactamente igual que en productos, solo si es claro cuál es (tiene su nombre al lado, o el plato se reconoce sin duda y aparece en esa sección). Si la foto ilustra una sección en general (por ejemplo, una foto de pasta al final de "Pastas"), deja producto vacío y pon en categoria el nombre de esa categoría, igual que en productos. Si no sabes a qué corresponde, no la incluyas.
- Nunca pongas la misma foto en dos productos ni dos fotos en el mismo producto.
- No incluyas logos, fondos, texturas, marcos, íconos, fotos del local, de personas o de paisajes, ni dibujos decorativos. Si no hay fotos de platos, fotos es [].`;

// Devuelve { productos, problema } o { error } (mensaje para el dueño).
async function leerConIA(partes) {
  const contenido = [];
  // Cada imagen lleva un número para que Claude diga en cuál está cada foto de plato.
  // imagenes[n] = { archivo: i } (foto que subió el dueño: la recorta su celular)
  //            o { tipo, buf } (foto sacada del PDF, Word o página web).
  const imagenes = [null];
  let extra = 0;
  // Con más de 20 imágenes la IA exige fotos pequeñas, y el pedido entero tiene un tope:
  // las fotos sacadas de los archivos solo llenan el espacio que queda.
  const subidas = partes.filter((p) => p.clase === "imagen").length;
  const maxExtra = Math.max(0, Math.min(MAX_FOTOS_LEIDAS, 20 - subidas));
  let bytes = partes.reduce((t, p) => t + (p.buf ? p.buf.length : 0) + (p.texto ? Buffer.byteLength(p.texto) : 0), 0);
  const agregarFotos = (fotos, deDonde) => {
    for (const f of fotos || []) {
      if (extra >= maxExtra) break;
      if (bytes + f.buf.length > 20 * 1024 * 1024) continue;
      bytes += f.buf.length;
      extra++;
      imagenes.push({ tipo: f.tipo, buf: f.buf });
      contenido.push({ type: "text", text: `Imagen ${imagenes.length - 1} (foto que venía dentro ${deDonde}):` });
      contenido.push({ type: "image", source: { type: "base64", media_type: f.tipo, data: f.buf.toString("base64") } });
    }
  };
  for (const p of partes) {
    if (p.clase === "imagen") {
      imagenes.push({ archivo: p.indice, tipo: p.tipo, buf: p.buf });
      contenido.push({ type: "text", text: `Imagen ${imagenes.length - 1} (${p.indice >= 0 ? "foto del menú que tomó o subió el dueño" : `imagen "${p.nombre}"`}):` });
      contenido.push({ type: "image", source: { type: "base64", media_type: p.tipo, data: p.buf.toString("base64") } });
    } else if (p.clase === "pdf") {
      contenido.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: p.buf.toString("base64") } });
      agregarFotos(p.fotos, `del PDF "${p.nombre}"`);
    } else {
      contenido.push({ type: "text", text: `Texto ${p.web ? "de la página web" : "del archivo"} "${p.nombre}":\n\n${p.texto}` });
      agregarFotos(p.fotos, p.web ? "de la página web" : `del archivo "${p.nombre}"`);
    }
  }
  contenido.push({ type: "text", text: partes.length > 1 ? `Lee este menú (${partes.length} archivos o páginas del mismo menú).` : "Lee este menú." });

  let respuesta;
  try {
    respuesta = await clienteIA().beta.messages.create({
      model: MODELO,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: INSTRUCCIONES,
      output_config: { effort: "medium", format: { type: "json_schema", schema: ESQUEMA } },
      messages: [{ role: "user", content: contenido }],
    });
  } catch (err) {
    const estado = err && err.status;
    console.error(`[lector-menu] la lectura falló (${estado || "sin conexión"}): ${err && err.message}`);
    if (estado === 401 || estado === 403) return { error: "La lectura automática no está bien configurada. Avísale a Tapin; mientras tanto, pega el texto del menú." };
    if (estado === 413 || estado === 400) return { error: "Los archivos son muy grandes o no se pudieron leer. Prueba con menos fotos a la vez, o con el PDF." };
    if (estado === 429 || estado === 529 || (estado && estado >= 500)) return { error: "El lector está muy ocupado en este momento. Inténtalo de nuevo en un minuto." };
    return { error: "No pudimos conectarnos con el lector. Revisa tu conexión e inténtalo de nuevo." };
  }

  if (respuesta.stop_reason === "refusal") return { error: "No pudimos leer ese archivo. Prueba con otra foto del menú." };
  if (respuesta.stop_reason === "max_tokens") return { error: "El menú es muy largo para leerlo de una vez. Súbelo por partes (por ejemplo, unas páginas cada vez)." };
  const textoRespuesta = (respuesta.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  let datos;
  try {
    datos = JSON.parse(textoRespuesta);
  } catch (_) {
    console.error("[lector-menu] la respuesta no era JSON válido");
    return { error: "No pudimos entender la lectura. Inténtalo de nuevo." };
  }
  return normalizar(datos, imagenes);
}

// Valida las fotos que señaló Claude y las une a sus productos o categorías.
// Devuelve { porProducto: Map(índice -> ref), categorias: [...], imagenes: [...] }.
function unirFotos(datos, productos, imagenes) {
  const lista = Array.isArray(datos && datos.fotos) ? datos.fotos : [];
  const clave = (t) => String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
  const porNombre = new Map();
  productos.forEach((p, i) => { if (!porNombre.has(clave(p.nombre))) porNombre.set(clave(p.nombre), i); });
  const categoriasValidas = new Map(productos.map((p) => [clave(p.categoria), p.categoria]));
  const usadas = new Set();
  const usadasCat = new Set();
  const porProducto = new Map();
  const categorias = [];
  const referidas = new Set();
  for (const f of lista.slice(0, 60)) {
    const n = f && f.imagen;
    if (!Number.isInteger(n) || n < 1 || n >= imagenes.length || !imagenes[n]) continue;
    const c = Array.isArray(f.caja) && f.caja.length === 4 && f.caja.every((v) => Number.isInteger(v)) ? f.caja.map((v) => Math.max(0, Math.min(1000, v))) : null;
    if (!c || c[2] - c[0] < 60 || c[3] - c[1] < 60) continue; // recuadro roto o diminuto
    const huella = `${n}:${c.join(",")}`;
    if (usadas.has(huella)) continue;
    const ref = { imagen: n, caja: c };
    const i = f.producto ? porNombre.get(clave(f.producto)) : undefined;
    if (i !== undefined && !porProducto.has(i)) {
      porProducto.set(i, ref);
    } else if (!f.producto && categoriasValidas.has(clave(f.categoria)) && !usadasCat.has(clave(f.categoria))) {
      usadasCat.add(clave(f.categoria));
      categorias.push({ categoria: categoriasValidas.get(clave(f.categoria)), ...ref });
    } else continue;
    usadas.add(huella);
    referidas.add(n);
  }
  // Solo se devuelven las imágenes que se usan. Las del dueño ya están en su celular.
  const salida = [...referidas].sort((a, b) => a - b).map((n) => {
    const x = imagenes[n];
    return x.archivo !== undefined && x.archivo >= 0 ? { imagen: n, archivo: x.archivo } : { imagen: n, tipo: x.tipo, datos: x.buf.toString("base64") };
  });
  return { porProducto, categorias, imagenes: salida };
}

const AYUDA_FOTO = "Toma la foto de frente, con buena luz, sin reflejos y que se vea todo el texto. También puedes subir el PDF o el Word del menú.";

// Lo que devuelve la IA nunca se usa tal cual: se limpia y se valida aquí.
function normalizar(datos, imagenes = [null]) {
  const lista = Array.isArray(datos && datos.productos) ? datos.productos : [];
  const limpio = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
  const problema = limpio(datos && datos.problema, 300);
  if (!datos || datos.legible === false || !lista.length) {
    return { error: `${problema || "No pudimos leer bien el menú."} ${AYUDA_FOTO}`, mejorarFoto: true };
  }
  const productos = [];
  for (const x of lista.slice(0, MAX_PRODUCTOS_LEIDOS)) {
    const nombre = limpio(x.nombre, 80);
    if (!nombre) continue;
    const valido = Number.isInteger(x.precio) && x.precio >= 100 && x.precio <= 10000000;
    const motivo = limpio(x.motivo, 120);
    productos.push({
      categoria: limpio(x.categoria, 40) || "Menú",
      nombre,
      descripcion: limpio(x.descripcion, 200),
      precio: valido ? x.precio : null,
      aviso: !valido ? (motivo ? `Revisa el precio: ${motivo}` : "Revisa el precio") : x.dudoso ? `Revisa: ${motivo || "no se leía bien"}` : "",
      nota: "",
    });
  }
  if (!productos.length) return { error: `${problema || "No encontramos productos en el archivo."} ${AYUDA_FOTO}`, mejorarFoto: true };
  const fotos = unirFotos(datos, productos, imagenes);
  for (const [i, ref] of fotos.porProducto) productos[i].foto = ref;
  return { productos, problema, recortado: lista.length > MAX_PRODUCTOS_LEIDOS, fotosCategoria: fotos.categorias, imagenes: fotos.imagenes };
}

module.exports = { disponible, prepararArchivos, prepararBuffers, leerConIA, textoDeDocx, fotosDePdf, fotosDeDocx, normalizar, AYUDA_FOTO, tipoDe, xmlATexto };
