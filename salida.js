"use strict";
// Revisión a la salida (tiendas y minimercados).
//
//   - El cliente paga desde su celular y su pedido muestra un QR.
//   - Un empleado con su equipo activado lo escanea: ve qué se pagó y lo compara
//     con lo que lleva el cliente. Si coincide, marca la salida.
//   - Cada QR sirve una sola vez. Al segundo escaneo avisa que ese pedido ya salió.
//
// El QR solo lleva la dirección del pedido. Si está pagado o no, y qué trae, lo
// dice siempre el servidor: una foto o un QR cambiado no sirven para pasar.

const RUTA = "/salida";
const ID = /^[a-f0-9]{32}$/;
const DOS_DIAS = 2 * 864e5;

// Qué hacer con un pedido en la salida. Un solo lugar para la regla.
function estadoSalida(o) {
  if (o.salida) return "salio";
  if (o.estado === "cancelado") return "cancelado";
  if (o.devolver) return "devolver";
  if (!o.pagado) return "sinpagar";
  // Un QR de hace días no sirve para sacar mercancía hoy.
  if (!(Date.now() - Date.parse(o.creadaEl) < DOS_DIAS)) return "vencido";
  return "bien";
}
// Lo que ve el cliente en su pedido.
const paraCliente = (o) => ({ salio: "hecha", bien: "lista" }[estadoSalida(o)] || "");

function montar(app, d) {
  const { obtenerNegocio, leerRestaurante, guardarRestaurante, leerComandas, guardarComandas, anotar, personalAutorizado,
    revisarPendientes, limitarIntentos, pagina, paginaMensaje, escaparHtml: e, jsonScript, logoSvg, pesos, MARCA, zonaDe, esTienda, camara } = d;

  const rutaDe = (slug) => `${RUTA}/${encodeURIComponent(slug)}`;
  // Solo el enlace directo de la bodega lleva clave; los equipos activados usan su pase.
  const claveDe = (req) => (req.quien.id ? "" : `?k=${encodeURIComponent(String(req.query.k || ""))}`);

  app.use(RUTA, (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  function exigirEquipo(req, res, next) {
    const { slug } = req.params;
    const existe = !(slug in Object.prototype) && obtenerNegocio(slug);
    if (!existe || !esTienda(leerRestaurante(slug))) return paginaMensaje(res, 404, "Página no encontrada", "Revisa el enlace.");
    req.quien = personalAutorizado(req, "mesero") || personalAutorizado(req, "cocina");
    if (!req.quien) {
      return paginaMensaje(res, 401, "Este código es para la salida",
        "Si eres cliente, muéstraselo a un empleado antes de salir. Si trabajas aquí, pídele al dueño que active este celular.");
    }
    if (!req.quien.id) req.quien = { id: "", nombre: "Enlace de la bodega" };
    next();
  }
  const limite = limitarIntentos(600, 10);
  const buscar = (slug, id) => {
    const comandas = leerComandas(slug);
    return { comandas, orden: ID.test(id) ? comandas.ordenes.find((o) => o.id === id) : null };
  };
  const cuandoFue = (slug, iso) => new Date(iso).toLocaleString("es-CO", { timeZone: zonaDe(obtenerNegocio(slug)), weekday: "long", hour: "numeric", minute: "2-digit" });

  const ESTILO = `
    .content{max-width:560px;padding:18px 16px 60px;}
    .s-aviso{border-radius:18px;padding:18px 20px;margin:0 0 14px;color:#fff;background:${MARCA.verdeOscuro};}
    .s-aviso.mal{background:${MARCA.rojo};}
    .s-aviso b{display:block;font-size:1.7rem;line-height:1.15;}
    .s-aviso span{display:block;margin-top:6px;font-size:1.02rem;}
    .s-lista{list-style:none;margin:0;padding:0;}
    .s-lista li+li{border-top:1px solid var(--r-borde);}
    .s-lista label{display:flex;align-items:center;gap:14px;min-height:60px;margin:0;font-size:1.15rem;font-weight:600;cursor:pointer;}
    .s-lista input{width:28px;height:28px;flex:none;accent-color:${MARCA.verdeOscuro};}
    .s-lista .n{font-weight:800;font-size:1.3rem;min-width:2.2em;text-align:center;border-radius:10px;padding:4px 6px;background:var(--r-tenue);}
    .s-lista .p{overflow-wrap:anywhere;min-width:0;}
    .s-lista label:has(input:checked) .p{color:var(--r-suave);}
    .s-botones{display:grid;gap:10px;margin-top:16px;}
    .s-botones form{margin:0;}
    .s-botones .r-btn{width:100%;min-height:58px;font-size:1.12rem;display:flex;align-items:center;justify-content:center;text-decoration:none;}
    .s-total{display:flex;justify-content:space-between;gap:12px;border-top:2px solid var(--r-borde);padding-top:12px;margin-top:4px;font-weight:800;font-size:1.15rem;}
    ${camara.ESTILO_CAMARA}`;
  const armar = (req, titulo, cuerpo) => pagina(titulo, ESTILO, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <div class="content">
        <h1 class="titulo-pagina">Revisar salida</h1>
        <p class="r-suave">${e(obtenerNegocio(req.params.slug).nombre)} · ${e(req.quien.nombre)}</p>
        ${cuerpo}
      </div>`);

  // Pantalla para escanear, o escribir el número si la cámara no lee.
  app.get(`${RUTA}/:slug`, exigirEquipo, (req, res) => {
    const { slug } = req.params;
    const clave = claveDe(req);
    const ok = /^\d{1,6}$/.test(String(req.query.ok || "")) ? req.query.ok : "", no = /^\d{1,6}$/.test(String(req.query.no || "")) ? req.query.no : "";
    res.send(armar(req, "Revisar salida", `
        ${ok ? `<div class="s-aviso" role="status"><b>Pedido #${ok}: puede salir</b><span>Quedó anotado.</span></div>` : ""}
        ${no ? `<div class="s-aviso mal" role="status"><b>Pedido #${no}: no coincide</b><span>Quedó anotado. Llévalo a la caja para arreglarlo y vuelve a escanear.</span></div>` : ""}
        <div class="r-caja">
          <p>Pídele al cliente el QR de su pedido pagado y escanéalo.</p>
          <div class="s-botones"><button type="button" class="r-btn" id="escanear">Escanear el QR</button></div>
          <p class="r-suave" id="sin-lector" hidden>Este celular no lee el QR desde aquí. Abre la cámara normal del celular y apunta al QR, o escribe el número del pedido.</p>
        </div>
        <form class="r-caja" method="GET" action="${e(rutaDe(slug))}/buscar">
          ${clave ? `<input type="hidden" name="k" value="${e(String(req.query.k || ""))}">` : ""}
          <label>¿No lee? Escribe el número del pedido<input class="r-campo" name="n" inputmode="numeric" pattern="[0-9]{1,6}" maxlength="6" required placeholder="Ej: 48"></label>
          <button type="submit" class="r-btn claro">Buscar pedido</button>
        </form>
      <script>${camara.CODIGO_CAMARA}(${clienteSalida.toString()})(${jsonScript({ base: rutaDe(slug), clave })});</script>`));
  });

  app.get(`${RUTA}/:slug/buscar`, limite, exigirEquipo, (req, res) => {
    const { slug } = req.params;
    const n = Number(req.query.n);
    // Los números empiezan de nuevo cada día: vale el pedido más reciente.
    const orden = Number.isInteger(n) && leerComandas(slug).ordenes
      .filter((o) => o.numero === n && Date.now() - Date.parse(o.creadaEl) < DOS_DIAS)
      .sort((a, b) => Date.parse(b.creadaEl) - Date.parse(a.creadaEl))[0];
    if (!orden) return paginaMensaje(res, 404, "No encontramos ese pedido", "Revisa el número en el celular del cliente y vuelve a intentarlo.");
    res.redirect(303, `${rutaDe(slug)}/${orden.id}${claveDe(req)}`);
  });

  const MALOS = {
    sinpagar: () => ["Todavía no está pagado", "No puede salir. Llévalo a la caja. Si acaba de pagar, espera unos segundos y toca «Revisar otra vez»."],
    cancelado: () => ["Pedido cancelado", "No puede salir con este pedido. Llévalo a la caja."],
    vencido: () => ["Este QR ya venció", "Es de un pedido de hace más de 2 días. No puede salir con él. Llévalo a la caja."],
    devolver: () => ["Este pago está por devolver", "No puede salir con este pedido. Llévalo a la caja."],
    salio: (o, slug) => ["Este pedido ya salió", `Se revisó el ${cuandoFue(slug, o.salida.cuando)} (${o.salida.quien}). Este QR no sirve otra vez.`],
  };
  function verPedido(req, res, orden, codigo = 200) {
    const { slug } = req.params;
    const estado = estadoSalida(orden), bien = estado === "bien", clave = claveDe(req);
    const unidades = orden.items.reduce((s, i) => s + i.cantidad, 0);
    const [titulo, detalle] = bien
      ? ["Pagado", `Compara la lista con lo que lleva: ${unidades === 1 ? "1 producto" : unidades + " productos"}.`]
      : MALOS[estado](orden, slug);
    const accion = e(`${rutaDe(slug)}/${orden.id}${clave}`), volver = e(rutaDe(slug) + clave);
    res.status(codigo).send(armar(req, `Pedido ${orden.numero}`, `
        <div class="s-aviso${bien ? "" : " mal"}" role="status"><b>${titulo}</b><span>${e(detalle)}</span></div>
        <div class="r-caja">
          <p><b>Pedido #${orden.numero}</b>${orden.nombre ? ` · ${e(orden.nombre)}` : ""}</p>
          <ul class="s-lista">${orden.items.map((i) => `<li><label>${bien ? '<input type="checkbox">' : ""}<span class="n">${i.cantidad}</span><span class="p">${e(i.nombre)}</span></label></li>`).join("")}</ul>
          <div class="s-total"><span>Total</span><span>${pesos(orden.total)}</span></div>
        </div>
        <div class="s-botones">
          ${bien ? `<form method="POST" action="${accion}"><input type="hidden" name="resultado" value="si"><button type="submit" class="r-btn">Coincide: puede salir</button></form>
          <form method="POST" action="${accion}"><input type="hidden" name="resultado" value="no"><button type="submit" class="r-btn claro">No coincide</button></form>` : ""}
          ${estado === "sinpagar" ? `<a class="r-btn" href="${accion}">Revisar otra vez</a>` : ""}
          <a class="r-btn claro" href="${volver}">Escanear otro</a>
        </div>`));
  }

  app.get(`${RUTA}/:slug/:id`, limite, exigirEquipo, (req, res) => {
    const { orden } = buscar(req.params.slug, req.params.id);
    if (!orden) return paginaMensaje(res, 404, "Este QR no es de un pedido", "Pídele al cliente que abra su pedido en Tapin y muestre el QR.");
    revisarPendientes(req.params.slug, [orden]);
    verPedido(req, res, orden);
  });

  app.post(`${RUTA}/:slug/:id`, limite, exigirEquipo, (req, res) => {
    const { slug, id } = req.params;
    const resultado = (req.body || {}).resultado;
    if (resultado !== "si" && resultado !== "no") return paginaMensaje(res, 400, "Acción no válida", "Vuelve a escanear el QR.");
    const { comandas, orden } = buscar(slug, id);
    if (!orden) return paginaMensaje(res, 404, "Este QR no es de un pedido", "Pídele al cliente que abra su pedido en Tapin y muestre el QR.");
    // Se mira otra vez aquí: pudo cambiar mientras el empleado comparaba.
    if (estadoSalida(orden) !== "bien") return verPedido(req, res, orden, 409);
    const quien = req.quien.nombre, cuando = new Date().toISOString();
    if (resultado === "si") {
      orden.salida = { cuando, quien };
      orden.estado = "entregado";
    }
    const que = resultado === "si" ? "Revisó la salida" : "La salida no coincidió";
    orden.actualizadaEl = cuando;
    orden.historial = [...(orden.historial || []), { cuando, quien, que }].slice(-20);
    guardarComandas(slug, comandas);
    if (resultado === "no") {
      const rest = leerRestaurante(slug);
      anotar(rest, quien, `Lo que llevaba el cliente no coincidió con el pedido #${orden.numero} (${pesos(orden.total)})`);
      guardarRestaurante(slug, rest);
    }
    const clave = claveDe(req);
    res.redirect(303, `${rutaDe(slug)}${clave}${clave ? "&" : "?"}${resultado === "si" ? "ok" : "no"}=${orden.numero}`);
  });
}

// ==================== CÓDIGO DEL NAVEGADOR ====================
// No corre en el servidor: se inserta con .toString().

function clienteSalida(D) {
  const puede = "BarcodeDetector" in window && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;
  const boton = document.getElementById("escanear");
  if (!puede) {
    boton.hidden = true;
    document.getElementById("sin-lector").hidden = false;
    return;
  }
  boton.onclick = () => abrirCamara((texto) => {
    // Solo sirve el QR de un pedido de este negocio. La dirección que traiga el
    // QR no se abre nunca: se arma aquí con el número del pedido.
    const m = /\/salida\/([^/?#]+)\/([a-f0-9]{32})$/.exec(texto);
    if (!m || "/salida/" + m[1] !== D.base) return "Ese QR no es de un pedido de este negocio.";
    location.href = D.base + "/" + m[2] + D.clave;
    return "Abriendo el pedido…";
  }, "No pudimos abrir la cámara. Escribe el número del pedido.", true);
}

// Dibuja un QR (letras y números, hasta 134 caracteres) sin librerías ni
// servicios de afuera. Devuelve { n, camino }: lado en cuadros y trazo para un <path>.
function dibujarQr(texto) {
  const datos = [...new TextEncoder().encode(texto)];
  // [versión, bytes de datos, bloques, bytes de corrección por bloque] (nivel L)
  const v = [[3, 55, 1, 15], [4, 80, 1, 20], [5, 108, 1, 26], [6, 136, 2, 18]].find((x) => datos.length + 2 <= x[1]);
  if (!v) return null;
  const [version, cabe, bloques, ec] = v, n = 17 + 4 * version;
  // Datos: modo de bytes (0100), largo, contenido, cierre y relleno.
  const bytes = [0x40 | (datos.length >> 4)];
  let resto = datos.length & 15;
  for (const b of datos) { bytes.push((resto << 4) | (b >> 4)); resto = b & 15; }
  bytes.push(resto << 4);
  for (let k = 0; bytes.length < cabe; k++) bytes.push(k % 2 ? 0x11 : 0xec);
  // Corrección de errores (Reed-Solomon).
  const por = (a, b) => { let r = 0; for (let i = 7; i >= 0; i--) { r = (r << 1) ^ ((r >> 7) * 0x11d); if ((b >> i) & 1) r ^= a; } return r; };
  const gen = Array(ec).fill(0);
  gen[ec - 1] = 1;
  for (let i = 0, raiz = 1; i < ec; i++, raiz = por(raiz, 2)) {
    for (let j = 0; j < ec; j++) gen[j] = por(gen[j], raiz) ^ (j + 1 < ec ? gen[j + 1] : 0);
  }
  const largo = cabe / bloques, partes = [], corr = [];
  for (let b = 0; b < bloques; b++) {
    const parte = bytes.slice(b * largo, (b + 1) * largo), r = Array(ec).fill(0);
    for (const x of parte) { const f = x ^ r.shift(); r.push(0); gen.forEach((g, i) => { r[i] ^= por(g, f); }); }
    partes.push(parte); corr.push(r);
  }
  const todo = [];
  for (let i = 0; i < largo; i++) for (const p of partes) todo.push(p[i]);
  for (let i = 0; i < ec; i++) for (const c of corr) todo.push(c[i]);
  // Partes fijas del dibujo.
  const m = Array.from({ length: n }, () => Array(n).fill(false)), fijo = Array.from({ length: n }, () => Array(n).fill(false));
  const pon = (x, y, on) => { if (x >= 0 && y >= 0 && x < n && y < n) { m[y][x] = !!on; fijo[y][x] = true; } };
  for (let i = 0; i < n; i++) { pon(6, i, i % 2 === 0); pon(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [n - 4, 3], [3, n - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const k = Math.max(Math.abs(dx), Math.abs(dy)); pon(cx + dx, cy + dy, k !== 2 && k !== 4); }
  }
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) pon(n - 7 + dx, n - 7 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  const formato = (mascara) => {
    let r = 8 | mascara;
    for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >> 9) * 0x537);
    const f = (((8 | mascara) << 10) | r) ^ 0x5412, bit = (i) => (f >> i) & 1;
    for (let i = 0; i < 6; i++) pon(8, i, bit(i));
    pon(8, 7, bit(6)); pon(8, 8, bit(7)); pon(7, 8, bit(8));
    for (let i = 9; i < 15; i++) pon(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) pon(n - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) pon(8, n - 15 + i, bit(i));
    pon(8, n - 8, true);
  };
  formato(0);
  // Los datos suben y bajan en columnas de a dos, desde la esquina de abajo.
  let k = 0;
  for (let der = n - 1; der >= 1; der -= 2) {
    if (der === 6) der = 5;
    for (let i = 0; i < n; i++) for (let j = 0; j < 2; j++) {
      const x = der - j, y = ((der + 1) & 2) === 0 ? n - 1 - i : i;
      if (!fijo[y][x]) { m[y][x] = k < todo.length * 8 && ((todo[k >> 3] >> (7 - (k & 7))) & 1) === 1; k++; }
    }
  }
  const MASCARAS = [(x, y) => (x + y) % 2, (x, y) => y % 2, (x) => x % 3, (x, y) => (x + y) % 3, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
    (x, y) => ((x * y) % 2) + ((x * y) % 3), (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2];
  const aplicar = (q) => { for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!fijo[y][x] && MASCARAS[q](x, y) === 0) m[y][x] = !m[y][x]; };
  // Se escoge la variante más fácil de leer.
  const costo = () => {
    let c = 0, negros = 0;
    for (const lado of [0, 1]) for (let a = 0; a < n; a++) {
      let linea = "";
      for (let b = 0; b < n; b++) linea += (lado ? m[b][a] : m[a][b]) ? "1" : "0";
      for (const t of linea.match(/0{5,}|1{5,}/g) || []) c += t.length - 2;
      for (let b = 0; b + 11 <= n; b++) { const t = linea.slice(b, b + 11); if (t === "10111010000" || t === "00001011101") c += 40; }
      if (!lado) negros += linea.split("1").length - 1;
    }
    for (let y = 0; y + 1 < n; y++) for (let x = 0; x + 1 < n; x++) if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) c += 3;
    return c + Math.floor(Math.abs((negros * 20) / (n * n) - 10)) * 10;
  };
  let mejor = 0, menor = Infinity;
  for (let q = 0; q < 8; q++) { formato(q); aplicar(q); const c = costo(); if (c < menor) { menor = c; mejor = q; } aplicar(q); }
  formato(mejor); aplicar(mejor);
  let camino = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) camino += "M" + x + " " + y + "h1v1h-1z";
  return { n, camino };
}

module.exports = { montar, paraCliente, estadoSalida, rutaDe: (slug) => `${RUTA}/${encodeURIComponent(slug)}`, dibujarQr, CODIGO_QR: dibujarQr.toString() };
