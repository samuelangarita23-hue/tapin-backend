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

// ---------- Texto de un Word (.docx): es un ZIP con word/document.xml ----------
function textoDeDocx(buf) {
  let fin = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { fin = i; break; }
  }
  if (fin < 0) return null;
  const total = buf.readUInt16LE(fin + 10);
  let p = buf.readUInt32LE(fin + 16);
  for (let n = 0; n < total && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const metodo = buf.readUInt16LE(p + 10);
    const comprimido = buf.readUInt32LE(p + 20);
    const largoNombre = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comentario = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nombre = buf.toString("utf8", p + 46, p + 46 + largoNombre);
    if (nombre === "word/document.xml") {
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) return null;
      const desde = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const datos = buf.subarray(desde, desde + comprimido);
      let xml;
      if (metodo === 8) xml = zlib.inflateRawSync(datos, { maxOutputLength: 30 * 1024 * 1024 });
      else if (metodo === 0) xml = datos;
      else return null;
      return xmlATexto(xml.toString("utf8"));
    }
    p += 46 + largoNombre + extra + comentario;
  }
  return null;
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
  const partes = [];
  for (const a of archivos) {
    const nombre = String(a.nombre || "archivo").slice(0, 80);
    let buf;
    try { buf = Buffer.from(String(a.datos || ""), "base64"); } catch (_) { buf = Buffer.alloc(0); }
    if (!buf.length) return { error: `No pudimos abrir “${nombre}”. Vuelve a elegirlo.` };
    const tipo = tipoDe(buf);
    if (tipo.startsWith("image/")) {
      if (buf.length > 5 * 1024 * 1024) return { error: `La foto “${nombre}” es muy pesada. Tómala de nuevo o súbela más pequeña.` };
      partes.push({ clase: "imagen", tipo, buf, nombre });
    } else if (tipo === "application/pdf") {
      if (buf.length > 20 * 1024 * 1024) return { error: `El PDF “${nombre}” es muy pesado (máximo 20 MB).` };
      partes.push({ clase: "pdf", buf, nombre });
    } else if (tipo === "zip") {
      const texto = textoDeDocx(buf);
      if (texto === null) return { error: `“${nombre}” no parece un documento de Word (.docx). Súbelo como PDF o toma fotos del menú.` };
      if (!texto.trim()) return { error: `“${nombre}” no tiene texto. Si el menú es una imagen dentro del Word, súbelo como PDF o toma fotos.` };
      partes.push({ clase: "texto", texto: texto.slice(0, 60000), nombre });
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
  required: ["legible", "problema", "productos"],
  properties: {
    legible: { type: "boolean" },
    problema: { type: "string" },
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
- Si se lee casi todo pero una parte no (por ejemplo, el borde derecho está cortado), legible es true, devuelve lo que sí se lee y en problema di qué parte falta. Si todo se lee bien, problema es "".`;

// Devuelve { productos, problema } o { error } (mensaje para el dueño).
async function leerConIA(partes) {
  const contenido = [];
  for (const p of partes) {
    if (p.clase === "imagen") {
      contenido.push({ type: "image", source: { type: "base64", media_type: p.tipo, data: p.buf.toString("base64") } });
    } else if (p.clase === "pdf") {
      contenido.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: p.buf.toString("base64") } });
    } else {
      contenido.push({ type: "text", text: `Texto del archivo "${p.nombre}":\n\n${p.texto}` });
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
  return normalizar(datos);
}

const AYUDA_FOTO = "Toma la foto de frente, con buena luz, sin reflejos y que se vea todo el texto. También puedes subir el PDF o el Word del menú.";

// Lo que devuelve la IA nunca se usa tal cual: se limpia y se valida aquí.
function normalizar(datos) {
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
  return { productos, problema, recortado: lista.length > MAX_PRODUCTOS_LEIDOS };
}

module.exports = { disponible, prepararArchivos, leerConIA, textoDeDocx, normalizar, AYUDA_FOTO };
