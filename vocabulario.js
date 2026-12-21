"use strict";
// Palabras según el tipo de negocio.
//
// Tapin nació para restaurantes: todas las pantallas dicen "mesa", "menú",
// "cocina" y "mesero". Aquí se cambian esas palabras por las de cada negocio
// (en una tienda, "mesa" pasa a ser "caja"; en un hotel, "habitación"), sin
// tocar lo que escribe el dueño (nombres de productos, categorías, mesas).
//
// Cómo se protege lo que escribe el dueño: en restaurante.js, todo dato del
// dueño pasa por escaparHtml o jsonScript, que lo encierran entre dos marcas
// invisibles (DATO). Lo que está entre marcas no se traduce, y al final las
// marcas se quitan siempre, antes de mandar la página.
//
// Cada palabra se cambia por otra del mismo género (mesa → caja, mesero →
// vendedor), para que "la mesa", "una mesa lista" sigan bien escritas.

const DATO = "⁣"; // separador invisible: nunca llega al navegador

const TIPOS = {
  restaurante: { nombre: "Restaurante, cafetería o comidas rápidas", corto: "Restaurante", palabras: null },
  bar: {
    nombre: "Bar o discoteca", corto: "Bar",
    palabras: { cocina: "barra", cocinas: "barras", restaurante: "bar", restaurantes: "bares" },
  },
  hotel: {
    nombre: "Hotel u hostal", corto: "Hotel",
    palabras: {
      mesa: "habitación", mesas: "habitaciones", mesero: "camarero", meseros: "camareros",
      mesera: "camarera", meseras: "camareras", restaurante: "hotel", restaurantes: "hoteles", barra: "recepción",
    },
  },
  tienda: {
    nombre: "Tienda, minimercado o droguería", corto: "Tienda",
    palabras: {
      mesa: "caja", mesas: "cajas", barra: "caja", cocina: "bodega", cocinas: "bodegas",
      mesero: "vendedor", meseros: "vendedores", mesera: "vendedora", meseras: "vendedoras",
      "menú": "catálogo", "menús": "catálogos", plato: "producto", platos: "productos",
      restaurante: "negocio", restaurantes: "negocios", comensal: "cliente", comensales: "clientes",
    },
  },
  servicios: {
    nombre: "Peluquería, barbería, spa o servicios", corto: "Servicios",
    palabras: {
      mesa: "estación", mesas: "estaciones", barra: "recepción", cocina: "recepción", cocinas: "recepciones",
      mesero: "asistente", meseros: "asistentes", mesera: "asistente", meseras: "asistentes",
      "menú": "catálogo", "menús": "catálogos", plato: "servicio", platos: "servicios",
      restaurante: "negocio", restaurantes: "negocios", comensal: "cliente", comensales: "clientes",
    },
  },
  otro: {
    nombre: "Otro tipo de negocio", corto: "Otro",
    palabras: {
      mesa: "ubicación", mesas: "ubicaciones", barra: "caja", cocina: "preparación", cocinas: "preparaciones",
      mesero: "asistente", meseros: "asistentes", mesera: "asistente", meseras: "asistentes",
      "menú": "catálogo", "menús": "catálogos", plato: "producto", platos: "productos",
      restaurante: "negocio", restaurantes: "negocios", comensal: "cliente", comensales: "clientes",
    },
  },
};

const tipoValido = (t) => (Object.prototype.hasOwnProperty.call(TIPOS, t) ? t : "restaurante");

// Letra o número (con tildes y ñ).
const LETRA = "\\p{L}\\p{N}_";
const reglas = new Map();
function regla(tipo) {
  if (reglas.has(tipo)) return reglas.get(tipo);
  const p = TIPOS[tipo] && TIPOS[tipo].palabras;
  let r = null;
  if (p) {
    const claves = Object.keys(p).sort((a, b) => b.length - a.length);
    // No se cambia si la palabra es parte de una dirección, una clase o un
    // valor de atributo (/mesa/, m-mesa, .mesa, data-x="mesa", o.mesa).
    r = new RegExp(`(?<![${LETRA}\\-/.#@$=])(?<!=["'])(${claves.join("|")})(?![${LETRA}\\-/])(?!\\.[${LETRA}])`, "giu");
  }
  reglas.set(tipo, r);
  return r;
}
function conMayusculas(original, nueva) {
  if (original.length > 1 && original === original.toUpperCase()) return nueva.toUpperCase();
  if (original[0] !== original[0].toLowerCase()) return nueva[0].toUpperCase() + nueva.slice(1);
  return nueva;
}
// Cambia las palabras de un texto corrido.
function cambiarTexto(texto, tipo) {
  const r = regla(tipo);
  if (!r || !texto) return texto;
  const p = TIPOS[tipo].palabras;
  return texto.replace(r, (m) => conMayusculas(m, p[m.toLowerCase()]));
}

// ---------- Código de las pantallas (JavaScript) ----------
// Solo se cambia el texto dentro de comillas que se lee como frase: tiene un
// espacio o empieza en mayúscula. Así "mesa" como valor ("entrega === 'mesa'")
// no se toca, pero "Llevar a la mesa" sí.
function esFrase(s) {
  return /\s/.test(s) || /^\p{Lu}/u.test(s);
}
const PALABRAS_ANTES_DE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "do", "else", "instanceof", "yield", "await"]);

function cambiarCodigo(src, tipo) {
  const r = regla(tipo);
  if (!r) return src;
  let i = 0;
  const n = src.length;
  let salida = "";
  let ultimo = ""; // último carácter significativo del código (para saber si "/" abre una regex)
  let ultimaPalabra = "";
  const texto = (s) => (esFrase(s) ? cambiarTexto(s, tipo) : s);

  function codigo(hastaLlave) {
    let profundidad = 0;
    while (i < n) {
      const c = src[i];
      const d = src[i + 1];
      if (hastaLlave && c === "}" && profundidad === 0) return;
      if (c === "/" && d === "/") {
        const fin = src.indexOf("\n", i);
        const j = fin === -1 ? n : fin;
        salida += src.slice(i, j); i = j; continue;
      }
      if (c === "/" && d === "*") {
        const fin = src.indexOf("*/", i + 2);
        const j = fin === -1 ? n : fin + 2;
        salida += src.slice(i, j); i = j; continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
        salida += c + texto(src.slice(i + 1, j)) + (src[j] === c ? c : "");
        i = src[j] === c ? j + 1 : j; ultimo = "a"; ultimaPalabra = ""; continue;
      }
      if (c === "`") {
        salida += "`"; i++;
        let trozo = "";
        while (i < n && src[i] !== "`") {
          if (src[i] === "\\") { trozo += src.slice(i, i + 2); i += 2; continue; }
          if (src[i] === "$" && src[i + 1] === "{") {
            salida += texto(trozo) + "${"; trozo = ""; i += 2;
            const antes = [ultimo, ultimaPalabra];
            ultimo = "("; ultimaPalabra = "";
            codigo(true);
            if (src[i] === "}") { salida += "}"; i++; }
            [ultimo, ultimaPalabra] = antes;
            continue;
          }
          trozo += src[i]; i++;
        }
        salida += texto(trozo) + (src[i] === "`" ? "`" : "");
        if (src[i] === "`") i++;
        ultimo = "a"; ultimaPalabra = ""; continue;
      }
      if (c === "/") {
        const abreRegex = ultimo === "" || "(,=:[!&|?{};+-*%<>~^".includes(ultimo) || PALABRAS_ANTES_DE_REGEX.has(ultimaPalabra);
        if (abreRegex) {
          let j = i + 1;
          let clase = false;
          while (j < n && src[j] !== "\n") {
            if (src[j] === "\\") { j += 2; continue; }
            if (src[j] === "[") clase = true;
            else if (src[j] === "]") clase = false;
            else if (src[j] === "/" && !clase) break;
            j++;
          }
          j++;
          while (j < n && /[a-z]/i.test(src[j])) j++;
          salida += src.slice(i, j); i = j; ultimo = "a"; ultimaPalabra = ""; continue;
        }
      }
      if (/[\p{L}\p{N}_$]/u.test(c)) {
        let j = i;
        while (j < n && /[\p{L}\p{N}_$]/u.test(src[j])) j++;
        ultimaPalabra = src.slice(i, j);
        salida += ultimaPalabra; i = j; ultimo = "a"; continue;
      }
      if (c === "{") profundidad++;
      if (c === "}") profundidad--;
      if (!/\s/.test(c)) { ultimo = c; ultimaPalabra = ""; }
      salida += c; i++;
    }
  }
  codigo(false);
  return salida;
}

// ---------- Páginas (HTML) ----------
const ATRIBUTOS = /(\s(?:placeholder|title|aria-label|alt|data-confirmar)\s*=\s*)(["'])([^"']*)\2/gi;
const guardadas = new Map(); // el código de las pantallas es casi siempre el mismo
function codigoGuardado(trozo, tipo) {
  const k = tipo + "\0" + trozo;
  if (guardadas.has(k)) return guardadas.get(k);
  let r = cambiarCodigo(trozo, tipo);
  // Si algo saliera mal, mejor el texto de restaurante que una pantalla rota.
  try { new Function(r); } catch (_) { try { new Function(trozo); r = trozo; } catch (__) { /* no era código suelto */ } }
  if (guardadas.size > 400) guardadas.clear();
  guardadas.set(k, r);
  return r;
}
function cambiarEtiquetas(html, tipo) {
  // Texto entre etiquetas, y atributos que se leen.
  return html
    .replace(/>([^<]+)</g, (m, t) => ">" + cambiarTexto(t, tipo) + "<")
    .replace(ATRIBUTOS, (m, a, q, v) => a + q + cambiarTexto(v, tipo) + q);
}
// Cambia las palabras de una página completa, saltando los datos del dueño.
function cambiarPagina(html, tipo) {
  if (!regla(tipo) || typeof html !== "string") return html;
  const partes = html.split(/(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>)/i);
  return partes.map((parte, k) => {
    if (k % 2 === 1) {
      if (/^<style/i.test(parte)) return parte;
      const m = parte.match(/^(<script\b[^>]*>)([\s\S]*?)(<\/script>)$/i);
      if (!m || /\bsrc\s*=/.test(m[1]) || /type\s*=\s*["']?application\/(ld\+)?json/i.test(m[1])) return parte;
      // Entre marcas DATO van los datos del dueño: no se tocan.
      const cuerpo = m[2].split(DATO).map((t, j) => (j % 2 === 1 ? t : codigoGuardado(t, tipo))).join(DATO);
      return m[1] + cuerpo + m[3];
    }
    // Los datos del dueño se apartan (quedan como DATO+número+DATO), se cambia
    // el resto y se devuelven tal cual.
    const datos = [];
    const sin = parte.replace(/⁣([^⁣]*)⁣/g, (m, t) => { datos.push(t); return DATO + (datos.length - 1) + DATO; });
    return cambiarEtiquetas(sin, tipo).replace(/⁣(\d+)⁣/g, (m, k) => DATO + datos[k] + DATO);
  }).join("");
}
const quitarMarcas = (s) => (typeof s === "string" && s.includes(DATO) ? s.split(DATO).join("") : s);

module.exports = { DATO, TIPOS, tipoValido, cambiarTexto, cambiarCodigo, cambiarPagina, quitarMarcas };
