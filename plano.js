"use strict";
// Mapa de la tienda y camino más corto para recoger la compra.
//
// El dueño dice tres cosas: dónde está la entrada, dónde está la caja y en qué
// orden van los pasillos, de izquierda a derecha. Los pasillos van de frente
// (junto a la entrada y la caja) hacia el fondo, y se puede pasar de uno a otro
// por delante o por atrás. Si además marca en qué parte del pasillo está un
// producto, el camino no entra más de lo necesario.

const LADOS = ["izquierda", "centro", "derecha"];
const PARTES = { principio: "Al principio", mitad: "En la mitad", fondo: "Al fondo" };
const MAX_PASILLOS = 30;
const NOMBRE = /^[\p{L}\p{N} .#-]{1,20}$/u;

// Lo que manda el formulario: devuelve { plano } o { error }.
function leerPlano(cuerpo) {
  const { entrada, caja, orden } = cuerpo || {};
  if (!LADOS.includes(entrada) || !LADOS.includes(caja)) return { error: "Elige dónde están la entrada y la caja." };
  if (typeof orden !== "string" || orden.length > 800) return { error: "Revisa los pasillos." };
  const lista = [], vistos = new Set();
  for (const x of orden.split(/[,;\n]/).map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean)) {
    if (!NOMBRE.test(x)) return { error: "Los pasillos solo pueden tener letras y números, separados por comas." };
    if (vistos.has(x.toLowerCase())) continue;
    vistos.add(x.toLowerCase());
    lista.push(x);
  }
  if (lista.length < 1 || lista.length > MAX_PASILLOS) return { error: `Escribe entre 1 y ${MAX_PASILLOS} pasillos.` };
  return { plano: { entrada, caja, orden: lista } };
}

// ==================== CÓDIGO DEL NAVEGADOR ====================
// No corre en el servidor: se inserta con .toString().

// Primero los pasillos con número (1, 2, 10), luego los demás por nombre.
function ordenPasillos(a, b) {
  const na = parseInt(a, 10), nb = parseInt(b, 10);
  if (!isNaN(na) || !isNaN(nb)) return isNaN(na) ? 1 : isNaN(nb) ? -1 : na - nb || a.localeCompare(b, "es");
  return a.localeCompare(b, "es");
}

// Los pasillos en el orden del dueño; los que no puso van al final.
function columnasDe(plano, usados) {
  const igual = (a, b) => a.toLowerCase() === b.toLowerCase();
  const faltan = [...new Set(usados)].filter((k) => k && !plano.orden.some((o) => igual(o, k))).sort(ordenPasillos);
  return [...plano.orden, ...faltan];
}

// paradas: [{ col, a, b }]: columna, y el producto más cercano y el más lejano del
// frente (0 = frente, 1 = fondo). Devuelve en qué orden ir y por qué lado entrar
// y salir de cada pasillo (0 = por delante, 1 = por atrás), entrando una sola vez
// a cada uno: así es más fácil de seguir que volver a un pasillo ya visitado.
function rutaCorta(paradas, xEntrada, xCaja) {
  const LARGO = 4; // un pasillo mide cerca de 4 veces lo que hay entre pasillo y pasillo
  const n = paradas.length, exacta = n <= 11;
  const dentro = (p, s, t) => (s !== t ? LARGO : 2 * LARGO * (s ? 1 - p.a : p.b) + 0.001); // si da igual, mejor no devolverse
  let orden = null, largo = Infinity;
  if (exacta) {
    // Compara todos los órdenes posibles. c[conjunto][último pasillo y lado de salida]
    const T = 1 << n, c = new Float64Array(T * n * 2).fill(Infinity), de = new Int32Array(T * n * 2).fill(-1);
    const en = (m, k, t) => (m * n + k) * 2 + t;
    for (let k = 0; k < n; k++) for (const t of [0, 1]) c[en(1 << k, k, t)] = Math.abs(xEntrada - paradas[k].col) + dentro(paradas[k], 0, t);
    for (let m = 1; m < T; m++) for (let k = 0; k < n; k++) for (const s of [0, 1]) {
      const v = c[en(m, k, s)];
      if (v === Infinity) continue;
      for (let q = 0; q < n; q++) if (!(m & (1 << q))) for (const t of [0, 1]) {
        const d = en(m | (1 << q), q, t), w = v + Math.abs(paradas[k].col - paradas[q].col) + dentro(paradas[q], s, t);
        if (w < c[d] - 1e-9) { c[d] = w; de[d] = en(m, k, s); }
      }
    }
    let fin = -1;
    for (let k = 0; k < n; k++) {
      const w = c[en(T - 1, k, 0)] + Math.abs(paradas[k].col - xCaja);
      if (w < largo - 1e-9) { largo = w; fin = en(T - 1, k, 0); }
    }
    orden = [];
    for (let d = fin; d >= 0; d = de[d]) orden.unshift((d >> 1) % n);
  }
  // Para un orden fijo, el mejor lado de entrada y salida de cada pasillo.
  const lados = (o) => {
    let v = [0, Infinity], x = xEntrada;
    const de = [];
    for (const k of o) {
      const p = paradas[k], paso = Math.abs(x - p.col), w = [Infinity, Infinity], d = [0, 0];
      for (const s of [0, 1]) for (const t of [0, 1]) {
        const y = v[s] + paso + dentro(p, s, t);
        if (y < w[t] - 1e-9) { w[t] = y; d[t] = s; }
      }
      de.push(d); v = w; x = p.col;
    }
    const pasos = [];
    for (let q = o.length - 1, t = 0; q >= 0; q--) { const s = de[q][t]; pasos.unshift({ ...paradas[o[q]], s, t }); t = s; }
    return { largo: v[0] + Math.abs(x - xCaja), pasos };
  };
  if (!exacta) {
    // Son demasiados para compararlos todos: parte de un recorrido en fila y lo
    // mejora moviendo o volteando tramos mientras el camino se acorte.
    const fila = paradas.map((_, k) => k).sort((a, b) => paradas[a].col - paradas[b].col);
    for (const inicio of [fila, fila.slice().reverse()]) {
      let o = inicio, v = lados(o).largo;
      for (let sigue = true, vueltas = 0; sigue && vueltas < 40; vueltas++) {
        sigue = false;
        for (let a = 0; a < n; a++) for (let b = a; b < n; b++) for (const otro of [
          [...o.slice(0, a), ...o.slice(a, b + 1).reverse(), ...o.slice(b + 1)],
          [...o.slice(0, a), ...o.slice(a + 1, b + 1), o[a], ...o.slice(b + 1)],
          [...o.slice(0, a), o[b], ...o.slice(a, b), ...o.slice(b + 1)]]) {
          const w = lados(otro).largo;
          if (w < v - 1e-9) { v = w; o = otro; sigue = true; }
        }
      }
      if (v < largo) { largo = v; orden = o; }
    }
  }
  return { ...lados(orden), exacta };
}

// Dónde quedan la entrada y la caja, contando en pasillos.
function xLado(lado, n) { return lado === "izquierda" ? 0 : lado === "derecha" ? n - 1 : (n - 1) / 2; }

// El dibujo. pasos puede ir vacío (solo la tienda). estado(i): "listo", "sigue" o "".
function dibujarPlano(plano, columnas, pasos, estado) {
  const NS = "http://www.w3.org/2000/svg", n = columnas.length, ANCHO = 340, FRENTE = 212, FONDO = 44;
  const el = (tag, at, texto) => {
    const x = document.createElementNS(NS, tag);
    for (const k in at) x.setAttribute(k, at[k]);
    if (texto != null) x.textContent = texto;
    return x;
  };
  const paso = Math.min(76, (ANCHO - 16) / n), izq = (ANCHO - paso * n) / 2;
  const X = (c) => izq + paso * (c + 0.5), Y = (f) => 190 - f * 124;
  const svg = el("svg", { viewBox: "0 0 " + ANCHO + " 262", class: "plano", role: "img" });
  svg.setAttribute("aria-label", pasos.length
    ? "Mapa: entra por la " + plano.entrada + ", ve a " + pasos.map((p) => (/^\d/.test(columnas[p.col]) ? "pasillo " : "") + columnas[p.col]).join(", ") + " y termina en la caja"
    : "Mapa de la tienda con " + n + (n === 1 ? " pasillo" : " pasillos"));
  svg.append(el("rect", { x: 1, y: 24, width: ANCHO - 2, height: 206, rx: 14, class: "pl-piso" }));
  // Estantes: uno a cada lado de cada pasillo.
  const grueso = Math.max(4, Math.min(22, paso * 0.36));
  for (let i = 0; i <= n; i++) {
    const x = izq + paso * i, media = i === 0 || i === n ? grueso / 2 : grueso;
    svg.append(el("rect", { x: i === 0 ? x : i === n ? x - media : x - media / 2, y: 60, width: media, height: 136, rx: 3, class: "pl-estante" }));
  }
  columnas.forEach((k, i) => {
    const va = pasos.some((p) => p.col === i), letra = Math.min(14, paso / (k.length * 0.6));
    // Un nombre que no cabe encima de su pasillo va escrito en el estante de su izquierda.
    if (letra >= 8.5) svg.append(el("text", { x: X(i), y: 16, "font-size": letra.toFixed(1), class: "pl-nombre" + (va ? " si" : "") }, k));
    else {
      const x = X(i) - paso / 2 + (i ? 0 : grueso / 4);
      svg.append(el("text", { x, y: 128, class: "pl-largo" + (va ? " si" : ""), transform: "rotate(-90 " + x + " 128)", dy: "3.5" }, k));
    }
  });
  // Entrada y caja, por fuera del frente.
  const borde = (x) => Math.max(34, Math.min(ANCHO - 34, x));
  let xe = borde(X(xLado(plano.entrada, n))), xc = borde(X(xLado(plano.caja, n)));
  if (Math.abs(xe - xc) < 66) {
    const m = Math.max(68, Math.min(ANCHO - 68, (xe + xc) / 2)), signo = xe <= xc ? 1 : -1;
    xe = m - 34 * signo; xc = m + 34 * signo;
  }
  for (const [x, t, c] of [[xe, "Entrada", ""], [xc, "Caja", " caja"]]) {
    svg.append(el("rect", { x: x - 31, y: 236, width: 62, height: 24, rx: 12, class: "pl-puerta" + c }), el("text", { x, y: 252.5, class: "pl-puerta-t" + c }, t));
  }
  if (!pasos.length) return svg;
  // El camino: ida y vuelta van por carriles distintos para que no se tapen.
  const pts = [[xe, 236]], flechas = [];
  let x = xe, lado = 0;
  const mover = (a, s) => {
    if (Math.abs(a - x) > 0.5) {
      const y = (s ? FONDO : FRENTE) + (a > x ? -4 : 4);
      pts.push([x, y], [a, y]);
      if (Math.abs(a - x) > 26) flechas.push([(a + x) / 2, y, a > x ? 1 : -1]);
    }
    x = a;
  };
  const bolas = [];
  pasos.forEach((p, i) => {
    const cx = X(p.col), vuelta = p.s === p.t;
    if (vuelta) {
      const y = Y(p.s ? p.a : p.b), d = Math.min(5, paso * 0.12) * (cx >= x ? 1 : -1);
      mover(cx - d, p.s);
      pts.push([x, y], [cx + d, y]);
      x = cx + d;
      bolas.push([cx, y]);
    } else {
      mover(cx, p.s);
      bolas.push([cx, Y((p.a + p.b) / 2)]);
    }
    lado = p.t;
  });
  mover(xc, lado);
  pts.push([xc, 233]);
  svg.append(el("path", { d: "M" + pts.map((p) => p[0].toFixed(1) + " " + p[1].toFixed(1)).join("L"), class: "pl-camino" }));
  for (const [fx, fy, d] of flechas) svg.append(el("path", { d: "M" + (fx - 4 * d) + " " + (fy - 5) + "l" + 7 * d + " 5l" + -7 * d + " 5", class: "pl-flecha" }));
  svg.append(el("path", { d: "M" + (xc - 5) + " 228l5 6l5 -6", class: "pl-flecha" }));
  const radio = Math.max(8, Math.min(13, paso * 0.4));
  bolas.forEach(([bx, by], i) => {
    const e = estado(i);
    svg.append(el("circle", { cx: bx, cy: by, r: radio, class: "pl-bola " + e }), el("text", { x: bx, y: by + radio * 0.38, "font-size": radio * 1.1, class: "pl-num " + e }, e === "listo" ? "✓" : String(i + 1)));
  });
  return svg;
}

const ESTILO = `
  .plano{display:block;width:100%;max-width:460px;height:auto;margin:4px auto 10px;font-family:inherit;color:var(--r-texto,inherit);}
  .plano text{text-anchor:middle;fill:currentColor;}
  .pl-piso{fill:var(--r-tenue);stroke:var(--r-borde);stroke-width:1.5;}
  .pl-estante{fill:#b9c7bf;}
  .pl-nombre{font-weight:700;opacity:.6;}
  .plano .pl-largo{font-size:10px;font-weight:700;opacity:.75;fill:#14261d;}
  .pl-nombre.si,.plano .pl-largo.si{font-weight:800;opacity:1;}
  .pl-puerta{fill:#fff;stroke:#0d432b;stroke-width:1.5;}
  .pl-puerta.caja{fill:#0d432b;}
  .plano .pl-puerta-t{font-size:12.5px;font-weight:700;fill:#0d432b;}
  .plano .pl-puerta-t.caja{fill:#fff;}
  .pl-camino,.pl-flecha{fill:none;stroke:#1e8a35;stroke-width:4;stroke-linecap:round;stroke-linejoin:round;}
  .pl-flecha{stroke-width:3;}
  .pl-bola{fill:#0d432b;stroke:#fff;stroke-width:2;}
  .pl-bola.sigue{fill:#e8a623;}
  .pl-bola.listo{fill:#7d8f85;}
  .plano .pl-num{fill:#fff;font-weight:800;}
  .plano .pl-num.sigue{fill:#14261d;}
  .tapin-dark .pl-camino,.tapin-dark .pl-flecha{stroke:#6fd58a;}
  .tapin-dark .pl-estante{fill:#7f9a8b;}`;

module.exports = {
  LADOS, PARTES, leerPlano, ordenPasillos, columnasDe, rutaCorta, xLado, ESTILO,
  CODIGO: [ordenPasillos, columnasDe, rutaCorta, xLado, dibujarPlano].map(String).join("\n"),
};
