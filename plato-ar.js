// Ver el plato sobre la mesa, en tamaño real, con la cámara del celular.
//
// Con la foto del plato (vista desde arriba) y su tamaño en centímetros, arma un
// disco del tamaño real con la foto encima. Lo entrega en los dos formatos que
// abren los celulares sin instalar nada:
//   - GLB (glTF): Android, con "Scene Viewer" de Google.
//   - USDZ: iPhone y iPad, con "Vista rápida" (Quick Look) de Apple.
// No usa librerías: los dos formatos se escriben aquí a mano.
"use strict";

const zlib = require("zlib");

const LADOS = 64; // el borde del disco: 64 tramos se ven redondos
const ALTURA = 0.003; // 3 mm sobre la mesa, para que no se mezcle con ella
const MIN_CM = 8;
const MAX_CM = 60;

// Tamaño en centímetros que escribió el dueño: entero entre 8 y 60, o null.
function tamanoValido(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Math.round(Number(String(v).replace(",", ".").trim()));
  return Number.isFinite(n) && n >= MIN_CM && n <= MAX_CM ? n : null;
}

// Ancho y alto de un JPEG, leyendo su encabezado (SOF). null si no se puede.
function medidasJpeg(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marca = buf[i + 1];
    if (marca === 0xd8 || marca === 0x01 || (marca >= 0xd0 && marca <= 0xd7)) { i += 2; continue; }
    const largo = buf.readUInt16BE(i + 2);
    const esSof = marca >= 0xc0 && marca <= 0xcf && marca !== 0xc4 && marca !== 0xc8 && marca !== 0xcc;
    if (esSof) {
      const alto = buf.readUInt16BE(i + 5);
      const ancho = buf.readUInt16BE(i + 7);
      return ancho && alto ? { ancho, alto } : null;
    }
    if (largo < 2) return null;
    i += 2 + largo;
  }
  return null;
}

// El disco: un punto en el centro y LADOS puntos en el borde. La foto se recorta
// al cuadrado del centro, para que el plato quede completo y sin estirarse.
function disco(diametroM, medidas) {
  const r = diametroM / 2;
  const lado = Math.min(medidas.ancho, medidas.alto);
  const su = lado / medidas.ancho;
  const sv = lado / medidas.alto;
  const puntos = [0, ALTURA, 0];
  const uv = [0.5, 0.5];
  for (let k = 0; k < LADOS; k++) {
    const a = (2 * Math.PI * k) / LADOS;
    const x = Math.cos(a), z = Math.sin(a);
    puntos.push(x * r, ALTURA, z * r);
    // Arriba de la foto = lejos del celular (-z); abajo = cerca (+z).
    uv.push(0.5 + x * 0.5 * su, 0.5 + z * 0.5 * sv);
  }
  const caras = [];
  // Vistos desde arriba, en sentido contrario al reloj: la cara mira hacia arriba.
  for (let k = 0; k < LADOS; k++) caras.push(0, 1 + ((k + 1) % LADOS), 1 + k);
  return { puntos, uv, caras, r };
}

const relleno4 = (n) => (4 - (n % 4)) % 4;

// ---------- GLB (glTF 2.0 binario) ----------
function crearGlb(jpeg, cm, nombre) {
  const medidas = medidasJpeg(jpeg);
  if (!medidas) throw new Error("foto no válida");
  const d = disco(cm / 100, medidas);
  const n = d.puntos.length / 3;
  const pos = Buffer.from(new Float32Array(d.puntos).buffer);
  const normales = Buffer.from(new Float32Array(Array.from({ length: n }, () => [0, 1, 0]).flat()).buffer);
  const tex = Buffer.from(new Float32Array(d.uv).buffer);
  const idx = Buffer.from(new Uint16Array(d.caras).buffer);
  const partes = [];
  const vistas = [];
  let corrido = 0;
  const agregar = (buf, extra) => {
    vistas.push({ buffer: 0, byteOffset: corrido, byteLength: buf.length, ...extra });
    partes.push(buf);
    corrido += buf.length;
    const p = relleno4(corrido);
    if (p) { partes.push(Buffer.alloc(p)); corrido += p; }
    return vistas.length - 1;
  };
  const vPos = agregar(pos, { target: 34962 });
  const vNor = agregar(normales, { target: 34962 });
  const vTex = agregar(tex, { target: 34962 });
  const vIdx = agregar(idx, { target: 34963 });
  const vImg = agregar(jpeg);
  const bin = Buffer.concat(partes);
  const json = {
    asset: { version: "2.0", generator: "Tapin" },
    extensionsUsed: ["KHR_materials_unlit"],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: String(nombre || "Plato").slice(0, 80) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
    materials: [{
      name: "Foto",
      doubleSided: true,
      pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 1 },
      extensions: { KHR_materials_unlit: {} },
    }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }],
    images: [{ bufferView: vImg, mimeType: "image/jpeg" }],
    accessors: [
      { bufferView: vPos, componentType: 5126, count: n, type: "VEC3", min: [-d.r, ALTURA, -d.r], max: [d.r, ALTURA, d.r] },
      { bufferView: vNor, componentType: 5126, count: n, type: "VEC3" },
      { bufferView: vTex, componentType: 5126, count: n, type: "VEC2" },
      { bufferView: vIdx, componentType: 5123, count: d.caras.length, type: "SCALAR" },
    ],
    bufferViews: vistas,
    buffers: [{ byteLength: bin.length }],
  };
  let texto = Buffer.from(JSON.stringify(json), "utf8");
  texto = Buffer.concat([texto, Buffer.alloc(relleno4(texto.length), 0x20)]);
  const total = 12 + 8 + texto.length + 8 + bin.length;
  const cab = Buffer.alloc(12);
  cab.writeUInt32LE(0x46546c67, 0); // "glTF"
  cab.writeUInt32LE(2, 4);
  cab.writeUInt32LE(total, 8);
  const trozo = (tipo, datos) => {
    const c = Buffer.alloc(8);
    c.writeUInt32LE(datos.length, 0);
    c.writeUInt32LE(tipo, 4);
    return Buffer.concat([c, datos]);
  };
  return Buffer.concat([cab, trozo(0x4e4f534a, texto), trozo(0x004e4942, bin)]);
}

// ---------- USDZ (zip sin comprimir, cada archivo alineado a 64 bytes) ----------
const TABLA_CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = TABLA_CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipAlineado(archivos) {
  const locales = [];
  const centrales = [];
  let corrido = 0;
  for (const { nombre, datos } of archivos) {
    const nom = Buffer.from(nombre, "utf8");
    const crc = crc32(datos);
    // Relleno en el campo "extra" para que los datos empiecen en un múltiplo de 64.
    let extra = (64 - ((corrido + 30 + nom.length + 4) % 64)) % 64;
    const campoExtra = Buffer.alloc(4 + extra);
    campoExtra.writeUInt16LE(0x1986, 0); // id propio, ignorado por los lectores
    campoExtra.writeUInt16LE(extra, 2);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0, 6);
    loc.writeUInt16LE(0, 8); // sin comprimir
    loc.writeUInt16LE(0, 10);
    loc.writeUInt16LE(0x21, 12);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(datos.length, 18);
    loc.writeUInt32LE(datos.length, 22);
    loc.writeUInt16LE(nom.length, 26);
    loc.writeUInt16LE(campoExtra.length, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(datos.length, 20);
    cen.writeUInt32LE(datos.length, 24);
    cen.writeUInt16LE(nom.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(corrido, 42);
    locales.push(loc, nom, campoExtra, datos);
    centrales.push(cen, nom);
    corrido += 30 + nom.length + campoExtra.length + datos.length;
  }
  const dir = Buffer.concat(centrales);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(archivos.length, 8);
  fin.writeUInt16LE(archivos.length, 10);
  fin.writeUInt32LE(dir.length, 12);
  fin.writeUInt32LE(corrido, 16);
  return Buffer.concat([...locales, dir, fin]);
}

const num = (x) => (Math.abs(x) < 1e-9 ? "0" : Number(x.toFixed(6)).toString());

function crearUsdz(jpeg, cm) {
  const medidas = medidasJpeg(jpeg);
  if (!medidas) throw new Error("foto no válida");
  const d = disco(cm / 100, medidas);
  const n = d.puntos.length / 3;
  const tripletas = [];
  for (let i = 0; i < n; i++) tripletas.push(`(${num(d.puntos[3 * i])}, ${num(d.puntos[3 * i + 1])}, ${num(d.puntos[3 * i + 2])})`);
  // En USD la textura se cuenta desde abajo: t = 1 - v. La foto va como luz propia
// (emissive) y no como color que recibe luz: ya trae su iluminación, así se ve igual.
  const st = [];
  for (let i = 0; i < n; i++) st.push(`(${num(d.uv[2 * i])}, ${num(1 - d.uv[2 * i + 1])})`);
  const r = num(d.r);
  const usda = `#usda 1.0
(
    defaultPrim = "Plato"
    metersPerUnit = 1
    upAxis = "Y"
)

def Xform "Plato" (
    assetInfo = {
        string name = "Plato"
    }
    kind = "component"
)
{
    def Mesh "Disco"
    {
        float3[] extent = [(-${r}, ${num(ALTURA)}, -${r}), (${r}, ${num(ALTURA)}, ${r})]
        int[] faceVertexCounts = [${new Array(d.caras.length / 3).fill(3).join(", ")}]
        int[] faceVertexIndices = [${d.caras.join(", ")}]
        rel material:binding = </Plato/Materiales/Foto>
        normal3f[] normals = [${new Array(n).fill("(0, 1, 0)").join(", ")}] (
            interpolation = "vertex"
        )
        point3f[] points = [${tripletas.join(", ")}]
        texCoord2f[] primvars:st = [${st.join(", ")}] (
            interpolation = "vertex"
        )
        uniform bool doubleSided = 1
        uniform token subdivisionScheme = "none"
    }

    def Scope "Materiales"
    {
        def Material "Foto"
        {
            token outputs:surface.connect = </Plato/Materiales/Foto/Superficie.outputs:surface>

            def Shader "Superficie"
            {
                uniform token info:id = "UsdPreviewSurface"
                color3f inputs:diffuseColor = (0, 0, 0)
                color3f inputs:emissiveColor.connect = </Plato/Materiales/Foto/Textura.outputs:rgb>
                float inputs:metallic = 0
                float inputs:roughness = 1
                token outputs:surface
            }

            def Shader "Lector"
            {
                uniform token info:id = "UsdPrimvarReader_float2"
                float2 inputs:fallback = (0, 0)
                token inputs:varname = "st"
                float2 outputs:result
            }

            def Shader "Textura"
            {
                uniform token info:id = "UsdUVTexture"
                asset inputs:file = @foto.jpg@
                float2 inputs:st.connect = </Plato/Materiales/Foto/Lector.outputs:result>
                token inputs:wrapS = "clamp"
                token inputs:wrapT = "clamp"
                float3 outputs:rgb
            }
        }
    }
}
`;
  return zipAlineado([
    { nombre: "plato.usda", datos: Buffer.from(usda, "utf8") },
    { nombre: "foto.jpg", datos: jpeg },
  ]);
}

module.exports = { tamanoValido, medidasJpeg, crearGlb, crearUsdz, MIN_CM, MAX_CM };
