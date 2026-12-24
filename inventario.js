// inventario.js
// Un solo inventario por negocio. Baja por tres lados:
//   1. Pedidos desde el celular: se descuentan solos al pedir.
//   2. Ventas en la pantalla de caja de Tapin (a mano o con lector de códigos).
//   3. Ventas del programa de caja que YA usa el negocio, por la conexión abierta:
//        Programa -> GET  /api/inventario/v1/existencias   lo que queda de cada producto
//        Programa -> POST /api/inventario/v1/existencias   { productos: [{ codigo, quedan }] }
//        Programa -> POST /api/inventario/v1/ventas        { id, productos: [{ codigo, cantidad }] }
//        Programa -> POST /api/inventario/v1/devoluciones  { id, productos: [{ codigo, cantidad }] }
//
// Cada negocio tiene su archivo en DATA_DIR/inventario. Solo se controla lo que
// el dueño contó: un producto sin cantidad se vende como siempre.
//
// Cada pedido guarda en o.inv qué descontó y si ya está hecho. conciliar() se
// llama en cada guardado de pedidos y compara "lo que debería" con "lo hecho":
// por eso un aviso de pago repetido o un doble toque nunca descuenta dos veces.

const fs = require("fs");
const plano = require("./plano"); // mapa de la tienda y camino más corto
const path = require("path");
const crypto = require("crypto");
const { montarCarga, CODIGO_CAMARA, ESTILO_CAMARA } = require("./inventario-cargar"); // lista, factura del proveedor y escáner
const { montarConteo } = require("./inventario-contar"); // contar paso a paso

const MAX_MOVIMIENTOS = 500;
const MAX_RECIBIDAS = 3000; // ventas del programa de caja que se recuerdan para no repetirlas
const AVISAR_EN = 5; // si el dueño no dice otra cosa
const MINUTOS_SIN_PAGAR = 30; // pedido en línea abandonado: sus unidades vuelven
const MAX_CANTIDAD = 1000000;
// Previsión: se mira lo vendido en los últimos días completos, en la caja y en el celular.
const DIAS_VENTAS = 28;
const DIAS_PARA_APRENDER = 7; // con menos, un solo día raro daría un mal consejo
const DIAS_COMPRA = 7; // cada cuánto compra el negocio, si no dice otra cosa
const sumarDias = (dia, n) => new Date(Date.parse(dia + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const PAGOS_CAJA = ["Efectivo", "Tarjeta", "Transferencia"];
// Por qué sale algo sin venderse.
const PERDIDAS = ["Se dañó", "Se venció", "Lo usó el equipo", "Faltante", "Otro"];
// Insumos: lo que el negocio gasta para vender (ingredientes, tintes, jabones).
// Se cuentan aparte y cada producto o servicio puede tener su receta: lo que gasta cada vez.
const MAX_INSUMOS = 300;
const MAX_LINEAS_RECETA = 30;
const UNIDADES = { u: "unidades", g: "g", kg: "kg", ml: "ml", l: "litros", porcion: "porciones" };
// Cada tipo de negocio lleva el inventario a su manera. La tienda cuenta lo que vende;
// los demás cuentan lo que gastan y escriben qué gasta cada cosa que venden.
const TIPO_INV = {
  restaurante: { insumos: "Ingredientes", uno: "ingrediente", receta: "Lo que lleva cada plato", ejemplo: "Carne de res",
    intro: "En un restaurante no se cuentan los platos: se cuentan los ingredientes. Escribe lo que lleva cada plato y cada venta los descuenta sola.",
    directo: "Lo que vendes tal cual llega (gaseosas, cervezas, postres empacados) cuéntalo por unidad." },
  bar: { insumos: "Insumos", uno: "insumo", receta: "Lo que lleva cada trago", ejemplo: "Ron, botella de 750 ml",
    intro: "Cuenta las botellas, los jugos y el hielo. Escribe lo que lleva cada trago y cada venta los descuenta sola.",
    directo: "Las cervezas, gaseosas y botellas que vendes cerradas cuéntalas por unidad." },
  hotel: { insumos: "Insumos", uno: "insumo", receta: "Lo que gasta cada servicio", ejemplo: "Jabón pequeño",
    intro: "Cuenta los artículos de aseo, la lencería y lo que gastan tus servicios. Escribe lo que gasta cada uno y cada venta lo descuenta sola.",
    directo: "Lo del minibar y lo que vendes tal cual cuéntalo por unidad." },
  servicios: { insumos: "Insumos", uno: "insumo", receta: "Lo que gasta cada servicio", ejemplo: "Tinte rubio",
    intro: "Cuenta tus insumos: tintes, cuchillas, cremas, toallas desechables. Escribe lo que gasta cada servicio y cada servicio cobrado los descuenta.",
    directo: "Lo que vendes en el mostrador (ceras, shampoo, cremas) cuéntalo por unidad." },
  otro: { insumos: "Insumos", uno: "insumo", receta: "Lo que gasta cada producto", ejemplo: "Bolsa de empaque",
    intro: "Cuenta lo que gastas para vender. Escribe lo que gasta cada producto o servicio y cada venta lo descuenta sola.",
    directo: "Lo que vendes tal cual llega cuéntalo por unidad." },
};

const huella = (x) => crypto.createHash("sha256").update(String(x)).digest("hex");
const iguales = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const texto = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const redondo = (n) => Math.round(n * 1000) / 1000; // hasta 3 decimales, para lo que va por peso
const tiene = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const copia = (v) => JSON.parse(JSON.stringify(v));
// Número entre 0 y el máximo, o null si no vale.
function cantidadValida(v) {
  if (typeof v !== "number" && !(typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()))) return null;
  const n = redondo(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= MAX_CANTIDAD ? n : null;
}

// ==================== DATOS ====================
function almacen({ DATA_DIR, leerConCache, guardarConCache, pagoEnCurso, diaDe }) {
  const DIR = path.join(DATA_DIR, "inventario");
  const archivo = (slug) =>
    path.join(DIR, `${String(slug).toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60)}-${huella(slug).slice(0, 8)}.json`);
  const VACIO = { activa: false, productos: {}, movimientos: [], recibidas: [], desconocidos: [], insumos: {}, recetas: {} };
  // ver: solo para leer (es la copia en memoria). leer: para cambiar y guardar.
  const ver = (slug) => (leerConCache(archivo(slug)) || {}).datos || VACIO;
  const leer = (slug) => copia(ver(slug));
  const negocios = new Set();
  const claves = new Map(); // id de la clave del programa de caja -> negocio
  function guardar(slug, inv) {
    inv.movimientos = inv.movimientos.slice(0, MAX_MOVIMIENTOS);
    inv.recibidas = inv.recibidas.slice(-MAX_RECIBIDAS);
    inv.desconocidos = inv.desconocidos.slice(0, 20);
    const hoy = diaDe(slug, Date.now()), viejo = sumarDias(hoy, -DIAS_VENTAS - 2);
    for (const dia of Object.keys(inv.ventas || {})) if (dia < viejo) delete inv.ventas[dia];
    for (const p of Object.values(inv.productos)) seguir(p, hoy, viejo);
    guardarConCache(archivo(slug), { slug, datos: copia(inv) }, true);
    negocios.add(slug);
    for (const [id, s] of claves) if (s === slug) claves.delete(id);
    if (inv.clave) claves.set(inv.clave.id, slug);
  }
  fs.mkdirSync(DIR, { recursive: true });
  for (const nombre of fs.readdirSync(DIR)) {
    if (!nombre.endsWith(".json")) continue;
    const x = leerConCache(path.join(DIR, nombre));
    if (!x || typeof x.slug !== "string" || !x.datos) continue;
    negocios.add(x.slug);
    if (x.datos.clave) claves.set(x.datos.clave.id, x.slug);
  }

  // Desde cuándo se cuenta un producto y qué días completos pasó agotado.
  function seguir(p, hoy, viejo) {
    if (typeof p.stock !== "number") { delete p.desde; delete p.agotadoDesde; delete p.vacios; return; }
    if (!p.desde) p.desde = hoy;
    if (p.stock < 1) { if (!p.agotadoDesde) p.agotadoDesde = hoy; return; }
    if (p.agotadoDesde) {
      const vacios = p.vacios || [];
      for (let d = sumarDias(p.agotadoDesde, 1); d < hoy; d = sumarDias(d, 1)) if (d >= viejo) vacios.push(d);
      p.vacios = vacios;
      delete p.agotadoDesde;
    }
    if (p.vacios) { p.vacios = p.vacios.filter((d) => d >= viejo); if (!p.vacios.length) delete p.vacios; }
  }
  // Al volver a encender el inventario se aprende de nuevo: mientras estuvo apagado no se contó nada.
  function aprenderDeNuevo(inv) {
    inv.ventas = {};
    for (const p of Object.values(inv.productos)) { delete p.desde; delete p.agotadoDesde; delete p.vacios; }
  }
  // { porDia, dias, vendidas, deDias } o { faltan } si todavía no hay días suficientes.
  // Hoy no cuenta (está a medias), ni el primer día, ni los días enteros sin producto.
  function prever(inv, id, hoy) {
    const p = inv.productos[id];
    let vendidas = 0, deDias = 0;
    const inicio = p.desde ? sumarDias(p.desde, 1) : hoy;
    const desde = inicio > sumarDias(hoy, -DIAS_VENTAS) ? inicio : sumarDias(hoy, -DIAS_VENTAS);
    for (let d = desde; d < hoy; d = sumarDias(d, 1)) {
      const n = ((inv.ventas || {})[d] || {})[id] || 0;
      if (n <= 0 && ((p.vacios || []).includes(d) || (p.agotadoDesde && d > p.agotadoDesde))) continue;
      vendidas += Math.max(0, n);
      deDias++;
    }
    if (deDias < DIAS_PARA_APRENDER) return { faltan: DIAS_PARA_APRENDER - deDias };
    const porDia = vendidas / deDias;
    return { porDia, vendidas: redondo(vendidas), deDias, dias: porDia ? Math.floor(Math.max(0, p.stock) / porDia) : null };
  }
  const diasCompra = (inv) => inv.diasCompra || DIAS_COMPRA;

  const activo = (slug) => !!ver(slug).activa;
  // Cuánto queda de un producto, o null si no se controla.
  const queda = (inv, id) => (inv.activa && tiene(inv.productos, id) && typeof inv.productos[id].stock === "number" ? inv.productos[id].stock : null);
  // Lo que gasta un producto cada vez que se vende (solo insumos que se cuentan), o [].
  const receta = (inv, pid) => (tiene(inv.recetas || {}, pid) ? inv.recetas[pid] : [])
    .filter((r) => tiene(inv.insumos || {}, r.id) && queda(inv, r.id) !== null);
  // Cuántos se pueden vender con los insumos que quedan, o null si no tiene receta.
  function posibles(inv, pid) {
    const r = receta(inv, pid);
    if (!r.length) return null;
    return Math.min(...r.map((x) => Math.floor(Math.max(0, queda(inv, x.id)) / x.n + 1e-9)));
  }
  // Lo que queda para vender: contado por unidad, o lo que alcanza con su receta.
  const quedaVenta = (inv, id) => { const q = queda(inv, id); return q !== null ? q : posibles(inv, id); };
  const avisarEn = (inv, id) => (tiene(inv.productos, id) && typeof inv.productos[id].minimo === "number" ? inv.productos[id].minimo : AVISAR_EN);

  // ventaDel: el día de la venta, si el movimiento es una venta (o su devolución).
  function mover(inv, { id, nombre, delta, motivo, quien, ventaDel }) {
    const p = tiene(inv.productos, id) ? inv.productos[id] : null;
    if (!p || typeof p.stock !== "number" || !delta) return false;
    p.stock = redondo(p.stock + delta);
    if (ventaDel) {
      const dia = ((inv.ventas = inv.ventas || {})[ventaDel] = inv.ventas[ventaDel] || {});
      dia[id] = redondo((dia[id] || 0) - delta);
    }
    inv.movimientos.unshift({ cuando: new Date().toISOString(), id, nombre, delta: redondo(delta), queda: p.stock, motivo, quien: quien || "" });
    return true;
  }

  // ---------- Pedidos ----------
  // Nunca empezó a pagar en línea, o no terminó: no se le guardan unidades para siempre.
  const abandonado = (o) => o.estado === "nuevo" && !o.pagado && !o.pagoPrueba && !o.cuentaId && o.pago === "En línea" && o.cobro === "antes"
    && Date.now() - Date.parse(o.creadaEl) > (Number(process.env.INVENTARIO_ABANDONO_MS) || MINUTOS_SIN_PAGAR * 60 * 1000) && !pagoEnCurso(o);
  // ¿Las unidades de este pedido deben estar descontadas? Si se fueron sin pagar, sí: se las llevaron.
  const debeDescontar = (o) => !!o.sinPagar || (o.estado !== "cancelado" && !abandonado(o));
  const porConciliar = (ordenes) => ordenes.filter((o) => o.inv && o.inv.hecho !== debeDescontar(o));
  function conciliar(slug, ordenes) {
    const lista = porConciliar(ordenes);
    if (!lista.length) return;
    const inv = leer(slug);
    for (const o of lista) {
      const descontar = !o.inv.hecho;
      for (const it of o.inv.items) {
        mover(inv, { ...it, delta: descontar ? -it.cantidad : it.cantidad, ventaDel: diaDe(slug, o.creadaEl),
          motivo: `${o.venta ? "Venta en caja" : "Pedido"} #${o.numero}${descontar ? "" : o.estado === "cancelado" ? " cancelado" : " sin pagar"}` });
      }
      o.inv.hecho = descontar;
    }
    guardar(slug, inv);
  }
  // Lo que un pedido va a descontar, o null. Lo contado por unidad se descuenta tal cual;
  // lo que tiene receta descuenta sus insumos.
  function paraPedido(slug, items) {
    const inv = ver(slug);
    const suma = new Map();
    const sumar = (id, nombre, cantidad, para, por) => {
      const x = suma.get(id) || { id, nombre, cantidad: 0, ...(para ? { para, por } : {}) };
      x.cantidad = redondo(x.cantidad + cantidad);
      suma.set(id, x);
    };
    for (const i of items) {
      if (queda(inv, i.id) !== null) { sumar(i.id, i.nombre, i.cantidad); continue; }
      for (const r of receta(inv, i.id)) sumar(r.id, inv.insumos[r.id].nombre, redondo(r.n * i.cantidad), i.nombre, r.n);
    }
    return suma.size ? { hecho: false, items: [...suma.values()] } : null;
  }
  // El primer producto que no alcanza: { nombre, quedan }, o null si alcanza todo.
  function noAlcanza(slug, inv2) {
    if (!inv2) return null;
    const inv = ver(slug);
    for (const i of inv2.items) {
      const q = queda(inv, i.id);
      if (q === null || i.cantidad <= q + 1e-9) continue;
      // Un insumo que no alcanza: se le dice al cliente cuántos del plato quedan.
      return i.para ? { nombre: i.para, quedan: Math.floor(Math.max(0, q) / i.por + 1e-9) } : { nombre: i.nombre, quedan: Math.max(0, Math.floor(q)) };
    }
    return null;
  }
  // Un pedido abandonado que alguien quiere pagar ahora: ¿todavía hay?
  const yaNoHay = (slug, o) => (o.inv && !o.inv.hecho && o.estado !== "cancelado" ? noAlcanza(slug, o.inv) : null);

  // Para el catálogo del cliente. La cantidad exacta solo se dice cuando queda poco.
  function paraCliente(slug, p) {
    const inv = ver(slug);
    const d = tiene(inv.productos, p.id) ? inv.productos[p.id] : {};
    if (d.pasillo) p = { ...p, pasillo: d.pasillo, ...(d.parte ? { parte: d.parte } : {}) };
    if (d.barras) p = { ...p, barras: d.barras };
    const q = quedaVenta(inv, p.id);
    if (q === null) return p;
    const enteras = Math.floor(q);
    return { ...p, disponible: p.disponible && enteras >= 1, ...(enteras >= 1 && enteras < 20 ? { quedan: enteras } : {}) };
  }
  const agotado = (slug, p) => { const q = quedaVenta(ver(slug), p.id); return q !== null && q < 1; };

  // Lista para el panel y la caja, en el orden del catálogo.
  function lista(slug, rest) {
    const inv = ver(slug);
    const hoy = diaDe(slug, Date.now());
    return rest.productos.map((p) => {
      const d = tiene(inv.productos, p.id) ? inv.productos[p.id] : {};
      const directo = queda(inv, p.id);
      const porReceta = directo === null ? posibles(inv, p.id) : null;
      if (porReceta !== null) {
        return { prev: null, comprar: 0, porReceta: true, id: p.id, nombre: p.nombre, categoria: p.categoria, precio: p.precio, quedan: porReceta,
          minimo: null, avisarEn: 0, barras: d.barras || "", codigo: p.codigo || "", pasillo: d.pasillo || "", parte: d.parte || "", estado: porReceta < 1 ? "agotado" : "bien" };
      }
      const q = directo;
      const minimo = avisarEn(inv, p.id);
      const prev = q === null ? null : prever(inv, p.id, hoy);
      // Para llegar a la próxima compra y que todavía quede lo del aviso.
      const comprar = prev && prev.porDia ? Math.max(0, Math.ceil(redondo(prev.porDia * diasCompra(inv) + minimo - q))) : 0;
      return {
        prev, comprar,
        id: p.id, nombre: p.nombre, categoria: p.categoria, precio: p.precio, quedan: q,
        minimo: typeof d.minimo === "number" ? d.minimo : null, avisarEn: minimo,
        barras: d.barras || "", codigo: p.codigo || "", pasillo: d.pasillo || "", parte: d.parte || "",
        estado: q === null ? "sin-contar" : q < 0 ? "revisar" : q < 1 ? "agotado" : q <= minimo ? "poco" : "bien",
      };
    });
  }
  // Los insumos, por nombre, con la misma forma que la lista de productos.
  function insumos(slug) {
    const inv = ver(slug);
    const hoy = diaDe(slug, Date.now());
    const usos = {};
    for (const [pid, r] of Object.entries(inv.recetas || {})) for (const x of r) (usos[x.id] = usos[x.id] || []).push(pid);
    return Object.entries(inv.insumos || {}).sort((a, b) => a[1].nombre.localeCompare(b[1].nombre, "es")).map(([id, x]) => {
      const d = tiene(inv.productos, id) ? inv.productos[id] : {};
      const q = queda(inv, id);
      const minimo = avisarEn(inv, id);
      const prev = q === null ? null : prever(inv, id, hoy);
      const comprar = prev && prev.porDia ? Math.max(0, Math.ceil(redondo(prev.porDia * diasCompra(inv) + minimo - q))) : 0;
      return { insumo: true, prev, comprar, id, nombre: x.nombre, unidad: x.unidad, quedan: q, minimo: typeof d.minimo === "number" ? d.minimo : null, avisarEn: minimo,
        usos: usos[id] || [], estado: q === null ? "sin-contar" : q < 0 ? "revisar" : q <= 0 ? "agotado" : q <= minimo ? "poco" : "bien" };
    });
  }
  // Lo que ya está bajo, y lo que no alcanza hasta la próxima compra. Primero lo que se acaba antes.
  const alcanza = (x) => (x.quedan < 1 || !x.prev || x.prev.dias == null ? Math.min(0, x.quedan) : x.prev.dias);
  const faltantes = (l, inv) => l.filter((x) => !x.porReceta).filter((x) => ["revisar", "agotado", "poco"].includes(x.estado) || (x.prev && x.prev.dias != null && x.prev.dias < diasCompra(inv)))
    .sort((a, b) => alcanza(a) - alcanza(b) || a.quedan - b.quedan);

  return { ver, leer, guardar, negocios, claves, activo, queda, mover, conciliar, porConciliar, paraPedido, noAlcanza, yaNoHay, paraCliente, agotado, lista, insumos, receta, faltantes, diasCompra, aprenderDeNuevo, diaDe,
    todos: () => Object.fromEntries([...negocios].map((s) => [s, leer(s)])) };
}

// ==================== RUTAS Y PANTALLAS ====================
function montar(app, alm, d) {
  const { leerRestaurante, guardarRestaurante, leerComandas, guardarComandas, siguienteNumero, facturaActiva, anotar, exigirDueno, exigirCocina,
    personalAutorizado, rutaPanel, urlPanel, quienPanel, paginaMensaje, pagina, escaparHtml: e, jsonScript, logoSvg, pesos, MARCA, nombreDe, aleatorio } = d;
  const puntosActiva = d.puntosActiva || (() => false);
  const num = (n) => Number(n).toLocaleString("es-CO", { maximumFractionDigits: 3 });

  // Devuelve a tiempo lo que guardaban los pedidos en línea abandonados.
  setInterval(() => {
    for (const slug of alm.negocios) {
      try {
        const comandas = leerComandas(slug);
        if (alm.porConciliar(comandas.ordenes).length) guardarComandas(slug, comandas);
      } catch (err) { console.error(`[inventario] ${slug}: ${err.message}`); }
    }
  }, Number(process.env.INVENTARIO_REVISION_MS) || 60 * 1000).unref();

  // ==================== CAJA DE TAPIN ====================
  // La usan el dueño (desde su panel) y los equipos de "Cocina y caja".
  // Tapin no recibe el dinero: aquí solo se anota la venta y se descuenta.
  const cajaDe = (slug) => {
    const rest = leerRestaurante(slug);
    const hoy = Date.now() - 24 * 3600 * 1000;
    return {
      puntos: puntosActiva(rest),
      productos: alm.lista(slug, rest).map(({ id, nombre, categoria, precio, quedan, estado, barras, codigo }) =>
        ({ id, nombre, categoria, precio, quedan, estado, codigos: [barras, codigo].filter(Boolean) })),
      ventas: leerComandas(slug).ordenes.filter((o) => o.venta && Date.parse(o.creadaEl) > hoy).slice(-8).reverse()
        .map((o) => ({ id: o.id, numero: o.numero, total: o.total, pago: o.pago, hora: o.creadaEl, anulada: o.estado === "cancelado", que: o.items.map((i) => `${i.cantidad} × ${i.nombre}`).join(", ") })),
    };
  };
  const conInventario = (req, res, next) => (alm.activo(req.params.slug) ? next() : res.status(409).json({ error: "Primero activa el inventario en el panel." }));
  const comoDueno = (req, res, next) => { req.quien = { nombre: quienPanel(req), id: "" }; next(); };

  function vender(req, res) {
    const { slug } = req.params;
    const body = req.body || {};
    const intento = texto(body.intento, 64);
    if (intento.length < 16) return res.status(400).json({ error: "Recarga la página e inténtalo de nuevo." });
    const comandas = leerComandas(slug);
    // Doble toque o mala señal: no se anota dos veces.
    const repetida = comandas.ordenes.find((o) => o.venta && o.intento === intento);
    if (repetida) return res.json({ ok: true, numero: repetida.numero, total: repetida.total, ...cajaDe(slug) });
    if (!PAGOS_CAJA.includes(body.pago)) return res.status(400).json({ error: "Elige cómo pagó el cliente." });
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200) return res.status(400).json({ error: "Agrega al menos un producto." });
    const rest = leerRestaurante(slug);
    // Puntos: solo si el negocio los usa y el cliente aceptó en voz alta.
    let puntosCel = null, puntosCorreo = null;
    if (body.puntos && body.puntos.celular && puntosActiva(rest)) {
      if (body.puntos.acepta !== true) return res.status(400).json({ error: "Marca que el cliente acepta sumar puntos con su celular, o borra el celular." });
      puntosCel = d.celularPuntos(body.puntos.celular);
      if (!puntosCel) return res.status(400).json({ error: "Revisa el celular para los puntos: 10 dígitos, por ejemplo 300 123 4567." });
      if (body.puntos.correo && String(body.puntos.correo).trim()) {
        puntosCorreo = d.correoPuntos(body.puntos.correo);
        if (!puntosCorreo) return res.status(400).json({ error: "Revisa el correo del cliente, o déjalo vacío." });
      }
    }
    const items = [];
    for (const it of body.items) {
      const p = it && rest.productos.find((x) => x.id === it.id);
      if (!p) return res.status(409).json({ error: "Un producto de la venta ya no existe. Recarga la página." });
      if (!Number.isInteger(it.cantidad) || it.cantidad < 1 || it.cantidad > 999) return res.status(400).json({ error: `Revisa la cantidad de ${p.nombre}.` });
      items.push({ id: p.id, nombre: p.nombre, precio: p.precio, cantidad: it.cantidad, nota: "", ...(p.codigo ? { codigo: p.codigo } : {}) });
    }
    const total = items.reduce((s, i) => s + i.precio * i.cantidad, 0);
    if (body.total !== total) return res.status(409).json({ error: "Un precio cambió. Revisa el total y vuelve a registrar.", ...cajaDe(slug) });
    const inv = alm.paraPedido(slug, items);
    const ahora = new Date().toISOString();
    const orden = {
      id: aleatorio(16), intento, numero: siguienteNumero(slug, rest), venta: true, mesaCodigo: "", mesa: "", nombre: "", pago: body.pago,
      items, total, estado: "entregado", pagado: true, entrega: "recoger", cobro: "antes", creadaEl: ahora, actualizadaEl: ahora,
      historial: [{ cuando: ahora, quien: req.quien.nombre, que: "Registró la venta en la caja" }],
      ...(facturaActiva(rest) ? { facturar: true } : {}), ...(inv ? { inv } : {}), ...(puntosCel ? { puntosCel } : {}), ...(puntosCorreo ? { puntosCorreo } : {}),
    };
    comandas.ordenes.push(orden);
    guardarComandas(slug, comandas); // aquí también se suman los puntos
    let puntos = null;
    if (puntosCel && d.puntosDePedido) {
      const p = d.puntosDePedido(slug, rest, orden);
      if (p) puntos = { n: p.dados ? p.n : 0, total: p.total, codigo: p.codigo, cel: puntosCel.slice(-4) };
    }
    // El producto ya está en la mano del cliente: no se bloquea, se avisa.
    const despues = alm.ver(slug);
    const sinCuenta = (inv ? inv.items : []).filter((i) => alm.queda(despues, i.id) < 0).map((i) => i.nombre);
    res.status(201).json({ ok: true, numero: orden.numero, total, revisar: sinCuenta, ...cajaDe(slug), puntosVenta: puntos });
  }
  function anular(req, res) {
    const { slug, id } = req.params;
    const comandas = leerComandas(slug);
    const o = comandas.ordenes.find((x) => x.id === id && x.venta);
    if (!o) return res.status(404).json({ error: "Venta no encontrada." });
    if (o.estado === "cancelado") return res.json({ ok: true, ...cajaDe(slug) });
    if (Date.now() - Date.parse(o.creadaEl) > 24 * 3600 * 1000) return res.status(409).json({ error: "Solo se anulan ventas de las últimas 24 horas. Corrige la cantidad en Inventario." });
    o.estado = "cancelado";
    o.actualizadaEl = new Date().toISOString();
    o.historial = [...(o.historial || []), { cuando: o.actualizadaEl, quien: req.quien.nombre, que: "Anuló la venta" }];
    guardarComandas(slug, comandas);
    const rest = leerRestaurante(slug);
    anotar(rest, req.quien.nombre, `Anuló la venta en caja #${o.numero} (${pesos(o.total)})`);
    guardarRestaurante(slug, rest);
    res.json({ ok: true, ...cajaDe(slug) });
  }
  function pantallaCaja(req, res, { base, clave, volver }) {
    const { slug } = req.params;
    if (!alm.activo(slug)) return paginaMensaje(res, 409, "Falta activar el inventario", "El dueño lo activa en su panel, en la sección Inventario.");
    res.send(pagina(`Caja — ${nombreDe(slug)}`, `
      .content{max-width:1180px;padding:18px 16px 60px;}
      .c-dos{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:18px;align-items:start;}
      .c-escanear{display:flex;gap:8px;margin:0 0 12px;}
      .c-buscar{font-size:1.15rem;min-height:54px;margin:0;flex:1;min-width:0;}
      .c-escanear .r-btn{margin:0;white-space:nowrap;}${ESTILO_CAMARA}
      .c-lista{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;}
      .c-prod{font:inherit;text-align:left;background:var(--r-caja);color:var(--r-texto);border:1px solid var(--r-borde);border-radius:12px;padding:12px;min-height:92px;cursor:pointer;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere;}
      .c-prod:hover{border-color:${MARCA.verde};}
      .c-prod small{margin-top:auto;color:var(--r-suave);}
      .c-prod.poco small,.c-prod.agotado small,.c-prod.revisar small{font-weight:800;color:${MARCA.rojo};}
      html.tapin-dark .c-prod.poco small,html.tapin-dark .c-prod.agotado small,html.tapin-dark .c-prod.revisar small{color:#ffb4a9;}
      .c-venta{position:sticky;top:12px;}
      .c-linea{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;align-items:center;border-top:1px solid var(--r-borde);padding:10px 0;}
      .c-linea b{overflow-wrap:anywhere;}
      .c-cant{display:flex;align-items:center;gap:6px;}
      .c-cant button{min-width:44px;padding:8px;}
      .c-cant input{width:62px;text-align:center;margin:0;padding:9px 4px;}
      .c-total{display:flex;justify-content:space-between;align-items:baseline;border-top:2px solid var(--r-texto);padding:12px 0;font-size:1.5rem;font-weight:800;}
      .c-pagos{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:12px;}
      .c-pagos label{border:1px solid var(--r-borde);border-radius:10px;padding:11px 4px;text-align:center;cursor:pointer;font-weight:700;font-size:.86rem;}
      .c-pagos label:has(input:checked){background:${MARCA.verdeOscuro};color:#fff;border-color:${MARCA.verdeOscuro};}
      .c-pagos label:has(input:focus-visible){outline:3px solid ${MARCA.oro};outline-offset:2px;}
      .c-pagos input{position:absolute;opacity:0;}
      .c-ok{background:var(--r-tenue);border-radius:10px;padding:12px;margin:0 0 12px;font-weight:700;}
      .c-anulada{opacity:.6;text-decoration:line-through;}
      .c-puntos{margin:0 0 12px;font-size:.92rem;}
      .c-puntos .r-campo{margin:4px 0 8px;}
      .c-acepta{display:flex;gap:8px;align-items:flex-start;cursor:pointer;}
      .c-acepta input{width:20px;height:20px;margin:1px 0 0;flex:none;}
      @media(max-width:860px){.c-dos{grid-template-columns:minmax(0,1fr);}.c-venta{position:static;}.c-lista{grid-template-columns:repeat(2,minmax(0,1fr));max-height:44vh;overflow:auto;}}
    `, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <main class="content">
        <div class="r-fila" style="flex-wrap:wrap;margin-bottom:12px;">
          <h1 class="titulo-pagina">Caja: ${e(nombreDe(slug))}</h1>
          <a class="r-btn claro" style="text-decoration:none;" href="${e(volver)}">Volver</a>
        </div>
        <p class="r-suave">Registra aquí lo que se vende en el mostrador. Los pedidos hechos desde el celular ya están descontados: no los pases por aquí.</p>
        <div class="c-dos">
          <section aria-label="Productos">
            <div class="c-escanear"><input class="r-campo c-buscar" id="c-buscar" autocomplete="off" maxlength="80" placeholder="Pasa el código de barras o escribe el nombre" aria-label="Código de barras o nombre del producto"><button type="button" class="r-btn claro" id="c-camara">Cámara</button></div>
            <div class="c-lista" id="c-lista"></div>
            <p class="r-suave" id="c-mas" hidden></p>
          </section>
          <section class="r-caja c-venta" aria-label="Venta">
            <div class="r-fila"><b>Venta</b><button type="button" class="r-btn claro" id="c-vaciar" hidden>Vaciar</button></div>
            <div id="c-ok" class="c-ok" role="status" hidden></div>
            <div id="c-error" class="r-error" role="alert" hidden></div>
            <div id="c-lineas"></div>
            <div class="c-total"><span>Total</span><span id="c-total">$0</span></div>
            <div class="c-pagos" role="radiogroup" aria-label="Cómo pagó">${PAGOS_CAJA.map((p, i) => `<label><input type="radio" name="c-pago" value="${p}"${i ? "" : " checked"}>${p}</label>`).join("")}</div>
            <div class="c-puntos" id="c-puntos" hidden>
              <label for="c-cel">Celular del cliente para puntos <span class="r-suave">(opcional)</span></label>
              <input class="r-campo" id="c-cel" type="tel" inputmode="tel" autocomplete="off" maxlength="16" placeholder="300 123 4567">
              <input class="r-campo" id="c-correo" type="email" autocomplete="off" maxlength="120" placeholder="Correo para avisarle sus puntos (opcional)" aria-label="Correo del cliente para sus puntos (opcional)">
              <label class="c-acepta"><input type="checkbox" id="c-acepta"> El cliente acepta sumar puntos con su celular (y su correo, si lo da)</label>
            </div>
            <button type="button" class="r-btn" id="c-registrar" style="width:100%;min-height:52px;" disabled>Registrar venta</button>
            <p class="r-suave">Tapin anota la venta y descuenta el inventario. El dinero lo recibes tú, como siempre.</p>
          </section>
        </div>
        <section class="r-caja" style="margin-top:18px;" aria-label="Últimas ventas"><b>Últimas ventas en caja</b><div id="c-ventas"></div></section>
      </main>
      <script>${CODIGO_CAMARA}(${clienteCaja.toString()})(${jsonScript({ base, clave, ...cajaDe(slug) })});</script>`));
  }

  app.get("/cocina/:slug/caja", (req, res) => {
    const quien = personalAutorizado(req, "cocina");
    if (!quien) return paginaMensaje(res, 401, "Este equipo no está activado", "Pídele al dueño o encargado que lo active.");
    const raiz = `/cocina/${encodeURIComponent(req.params.slug)}`;
    const clave = quien.id ? "" : String(req.query.k || "");
    pantallaCaja(req, res, { base: `${raiz}/caja`, clave, volver: raiz + (clave ? `?k=${encodeURIComponent(clave)}` : "") });
  });
  app.get("/cocina/:slug/caja/datos", exigirCocina, conInventario, (req, res) => res.json(cajaDe(req.params.slug)));
  app.post("/cocina/:slug/caja/venta", exigirCocina, conInventario, vender);
  app.post("/cocina/:slug/caja/venta/:id/anular", exigirCocina, conInventario, anular);

  app.get(`${rutaPanel}/caja`, exigirDueno, (req, res) =>
    pantallaCaja(req, res, { base: urlPanel(req, "/caja"), clave: "", volver: urlPanel(req) + "#inventario" }));
  app.get(`${rutaPanel}/caja/datos`, exigirDueno, conInventario, (req, res) => res.json(cajaDe(req.params.slug)));
  app.post(`${rutaPanel}/caja/venta`, exigirDueno, comoDueno, conInventario, vender);
  app.post(`${rutaPanel}/caja/venta/:id/anular`, exigirDueno, comoDueno, conInventario, anular);

  // ==================== PROGRAMA DE CAJA DEL NEGOCIO ====================
  const usos = new Map(); // freno: pedidos por clave y fallos por IP, por minuto
  function pasa(clave, max) {
    const ahora = Date.now();
    if (usos.size > 5000) for (const [k, u] of usos) if (u.hasta < ahora) usos.delete(k);
    const u = usos.get(clave);
    if (!u || u.hasta < ahora) { usos.set(clave, { n: 1, hasta: ahora + 60000 }); return true; }
    u.n += 1;
    return u.n <= max;
  }
  function exigirPrograma(req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    const u = usos.get(`ip:${req.ip}`);
    if (u && u.hasta > Date.now() && u.n >= 20) return res.status(429).json({ error: "Demasiados intentos con clave equivocada. Espera un minuto." });
    const m = /^Bearer\s+tinv_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/.exec(String(req.get("authorization") || "").trim());
    const slug = m && alm.claves.get(m[1]);
    const inv = slug && alm.ver(slug);
    if (!inv || !inv.activa || !inv.clave || !iguales(huella(m[2]), inv.clave.huella)) {
      pasa(`ip:${req.ip}`, 20);
      return res.status(401).json({ error: "Clave no válida. Pídele al negocio una clave nueva." });
    }
    if (!pasa(`clave:${m[1]}`, 240)) return res.status(429).json({ error: "Máximo 240 consultas por minuto." });
    req.slugInv = slug;
    if (!inv.clave.usada || Date.now() - Date.parse(inv.clave.usada) > 10 * 60 * 1000) {
      const x = alm.leer(slug);
      x.clave.usada = new Date().toISOString();
      alm.guardar(slug, x);
    }
    next();
  }
  const API = "/api/inventario/v1";
  // El código que manda el programa puede ser el de barras o el interno.
  const porCodigo = (slug) => {
    const m = new Map();
    const l = alm.lista(slug, leerRestaurante(slug));
    for (const p of l) if (p.codigo) m.set(p.codigo.toLowerCase(), p);
    for (const p of l) if (p.barras) m.set(p.barras.toLowerCase(), p);
    return m;
  };
  function leerLineas(body, campo) {
    const l = body && body.productos;
    if (!Array.isArray(l) || !l.length || l.length > 1000) return { error: "productos debe ser una lista de 1 a 1000." };
    const lineas = [];
    for (const [i, x] of l.entries()) {
      const codigo = x && (typeof x.codigo === "number" ? String(x.codigo) : texto(x.codigo, 40));
      const n = x && cantidadValida(x[campo]);
      if (!codigo || n === null || (campo === "cantidad" && !n)) return { error: `Revisa el producto ${i + 1}: necesita codigo y ${campo}.` };
      lineas.push({ codigo, n });
    }
    return { lineas };
  }
  app.get(`${API}/existencias`, exigirPrograma, (req, res) => {
    res.json({
      negocio: nombreDe(req.slugInv),
      productos: alm.lista(req.slugInv, leerRestaurante(req.slugInv)).map((p) =>
        ({ codigo: p.barras || p.codigo, nombre: p.nombre, quedan: p.quedan, avisarEn: p.avisarEn })),
    });
  });
  function movimientoDelPrograma(signo, motivo, letra) {
    return (req, res) => {
      const { slugInv: slug, body } = req;
      const id = body && (typeof body.id === "number" ? String(body.id) : texto(body.id, 80));
      if (!id) return res.status(400).json({ error: "Falta id: el número de la venta en tu programa." });
      const { lineas, error } = leerLineas(body, "cantidad");
      if (error) return res.status(400).json({ error });
      const inv = alm.leer(slug);
      if (inv.recibidas.includes(letra + id)) return res.json({ ok: true, repetida: true });
      const codigos = porCodigo(slug);
      const hoy = alm.diaDe(slug, Date.now());
      const desconocidos = [], sinContar = [], quedan = new Map();
      for (const l of lineas) {
        const p = codigos.get(l.codigo.toLowerCase());
        if (!p) { desconocidos.push(l.codigo); continue; }
        if (!alm.mover(inv, { id: p.id, nombre: p.nombre, delta: signo * l.n, motivo: `${motivo} ${id}`.slice(0, 80), quien: "Programa de caja", ventaDel: hoy })) { sinContar.push(l.codigo); continue; }
        quedan.set(p.id, { codigo: l.codigo, quedan: inv.productos[p.id].stock });
      }
      inv.recibidas.push(letra + id);
      inv.desconocidos = [...new Set([...desconocidos, ...inv.desconocidos])];
      alm.guardar(slug, inv);
      res.json({ ok: true, repetida: false, existencias: [...quedan.values()], desconocidos, sinContar });
    };
  }
  app.post(`${API}/ventas`, exigirPrograma, movimientoDelPrograma(-1, "Venta", "v:"));
  app.post(`${API}/devoluciones`, exigirPrograma, movimientoDelPrograma(1, "Devolución", "d:"));
  app.post(`${API}/existencias`, exigirPrograma, (req, res) => {
    const { slugInv: slug } = req;
    const { lineas, error } = leerLineas(req.body, "quedan");
    if (error) return res.status(400).json({ error });
    const inv = alm.leer(slug);
    const codigos = porCodigo(slug);
    const desconocidos = [];
    for (const l of lineas) {
      const p = codigos.get(l.codigo.toLowerCase());
      if (!p) { desconocidos.push(l.codigo); continue; }
      contar(inv, p, l.n, "Conteo", "Programa de caja");
    }
    alm.guardar(slug, inv);
    res.json({ ok: true, desconocidos });
  });
  // Deja un producto exactamente en n.
  function contar(inv, p, n, motivo, quien) {
    const x = tiene(inv.productos, p.id) ? inv.productos[p.id] : (inv.productos[p.id] = {});
    if (typeof x.stock !== "number") x.stock = 0;
    alm.mover(inv, { id: p.id, nombre: p.nombre, delta: redondo(n - x.stock), motivo, quien });
  }
  montarCarga(app, alm, { ...d, texto, cantidadValida, tiene, redondo, contar, conInventario });
  montarConteo(app, alm, { ...d, cantidadValida, tiene, redondo, conInventario, TIPO_INV, UNIDADES });

  // Instrucciones públicas para el proveedor del programa. No traen datos de nadie.
  app.get("/conectar-inventario", (req, res) => {
    const base = `${req.protocol}://${req.get("host")}${API}`;
    const cod = (x) => `<pre class="f-cod" tabindex="0">${e(x)}</pre>`;
    res.send(pagina("Conectar un programa de caja con Tapin", `
      .content{max-width:760px;padding:32px 18px 80px;} .content h2{margin:30px 0 8px;}
      .f-cod{background:#062e1e;color:#f4faf6;border-radius:12px;padding:14px;overflow:auto;font-size:.88rem;line-height:1.5;}`, `
      <main class="content">
        <h1 class="titulo-pagina">Conecta tu programa de caja con el inventario de Tapin</h1>
        <p>Para el proveedor o el soporte técnico del programa. La caja y los celulares comparten un solo inventario: tu programa avisa lo que vende y consulta lo que queda.</p>
        <h2>1. Usa la clave del negocio</h2>
        <p>El dueño la crea en su panel, en Inventario. Envíala en cada consulta, siempre desde tu servidor:</p>
        ${cod("Authorization: Bearer CLAVE_DEL_NEGOCIO")}
        <h2>2. Avisa cada venta de la caja</h2>
        ${cod(`POST ${base}/ventas\nContent-Type: application/json\n\n{ "id": "FV-1024", "productos": [{ "codigo": "7701234567897", "cantidad": 2 }] }`)}
        <ul>
          <li><b>id</b> es el número de la venta en tu programa. Si repites el mismo id, no se descuenta dos veces.</li>
          <li><b>codigo</b> es el código de barras o el código interno que el negocio escribió en Tapin.</li>
          <li><b>cantidad</b> acepta decimales, para lo que se vende por peso.</li>
          <li>La respuesta trae <b>existencias</b> (lo que queda), <b>desconocidos</b> (códigos que Tapin no tiene) y <b>sinContar</b> (productos sin control de cantidad).</li>
        </ul>
        <h2>3. Avisa las devoluciones</h2>
        ${cod(`POST ${base}/devoluciones\n\n{ "id": "NC-12", "productos": [{ "codigo": "7701234567897", "cantidad": 1 }] }`)}
        <h2>4. Consulta lo que queda</h2>
        <p>Ya incluye lo vendido desde los celulares. Puedes consultarlo cada minuto.</p>
        ${cod(`GET ${base}/existencias\n\n${JSON.stringify({ negocio: "Minimercado de ejemplo", productos: [{ codigo: "7701234567897", nombre: "Arroz 1 kg", quedan: 34, avisarEn: 5 }] }, null, 2)}`)}
        <h2>5. Envía un conteo</h2>
        <p>Sirve para cargar las cantidades la primera vez o después de contar la bodega. Reemplaza la cantidad que tenía Tapin. No lo uses después de cada venta, porque borraría lo vendido desde los celulares en ese momento.</p>
        ${cod(`POST ${base}/existencias\n\n{ "productos": [{ "codigo": "7701234567897", "quedan": 40 }] }`)}
        <p class="r-suave">Límite: 240 consultas por minuto por negocio.</p>
      </main>`));
  });

  // ==================== PANEL DEL DUEÑO ====================
  const volver = (req, res) => res.redirect(303, urlPanel(req) + "#inventario");
  const apuntar = (req, que) => {
    const rest = leerRestaurante(req.params.slug);
    anotar(rest, quienPanel(req), que);
    guardarRestaurante(req.params.slug, rest);
  };
  app.post(`${rutaPanel}/inventario/activa`, exigirDueno, (req, res) => {
    const inv = alm.leer(req.params.slug);
    if (!inv.activa && req.body.activa === "si") alm.aprenderDeNuevo(inv);
    inv.activa = req.body.activa === "si";
    if (!inv.activa) delete inv.clave; // apagar también desconecta el programa
    alm.guardar(req.params.slug, inv);
    apuntar(req, inv.activa ? "Activó el inventario" : "Apagó el inventario");
    volver(req, res);
  });
  // Solo llegan las filas que cambiaron. Todo o nada. "Quedan" se guarda como
  // diferencia con lo que el dueño vio: si alguien compró mientras contaba, no se pierde.
  app.post(`${rutaPanel}/inventario/guardar`, exigirDueno, conInventario, (req, res) => {
    const { slug } = req.params;
    const filas = req.body && req.body.filas;
    if (!Array.isArray(filas) || !filas.length || filas.length > 2000) return res.status(400).json({ error: "No hay cambios para guardar." });
    const rest = leerRestaurante(slug);
    const inv = alm.leer(slug);
    const quien = quienPanel(req);
    const vivos = new Set(rest.productos.map((p) => p.id));
    for (const id of Object.keys(inv.productos)) if (!vivos.has(id) && !tiene(inv.insumos || {}, id)) delete inv.productos[id];
    for (const f of filas) {
      const p = f && rest.productos.find((x) => x.id === f.id);
      if (!p) return res.status(409).json({ error: "Un producto ya no existe. Recarga la página." });
      const mal = (que) => res.status(400).json({ error: `${p.nombre}: ${que}` });
      const x = tiene(inv.productos, p.id) ? inv.productos[p.id] : (inv.productos[p.id] = {});
      if (f.quedan !== undefined) {
        if (f.quedan === "") delete x.stock; // ya no se controla
        else {
          const n = cantidadValida(f.quedan);
          if (n === null) return mal("revisa cuántos quedan.");
          const visto = Number(f.antes);
          if (typeof x.stock === "number" && f.antes !== "" && Number.isFinite(visto)) {
            alm.mover(inv, { id: p.id, nombre: p.nombre, delta: redondo(n - visto), motivo: "Conteo", quien });
          } else contar(inv, p, n, "Conteo", quien);
        }
      }
      if (f.llegaron !== undefined && f.llegaron !== "") {
        const n = cantidadValida(f.llegaron);
        if (!n) return mal("revisa cuántos llegaron.");
        if (typeof x.stock !== "number") x.stock = 0;
        alm.mover(inv, { id: p.id, nombre: p.nombre, delta: n, motivo: "Llegó mercancía", quien });
      }
      if (f.minimo !== undefined) {
        if (f.minimo === "") delete x.minimo;
        else {
          const n = cantidadValida(f.minimo);
          if (n === null) return mal("revisa en cuántos avisarte.");
          x.minimo = n;
        }
      }
      if (f.pasillo !== undefined) {
        const l = texto(f.pasillo, 20);
        if (l && !/^[\p{L}\p{N} .#-]+$/u.test(l)) return mal("el pasillo solo puede tener letras y números.");
        if (l) x.pasillo = l; else delete x.pasillo;
      }
      if (f.parte !== undefined) {
        if (f.parte !== "" && !(typeof f.parte === "string" && tiene(plano.PARTES, f.parte))) return mal("revisa en qué parte del pasillo está.");
        if (f.parte) x.parte = f.parte; else delete x.parte;
      }
      if (f.barras !== undefined) {
        const b = texto(f.barras, 40);
        if (b && !/^[A-Za-z0-9._/-]+$/.test(b)) return mal("el código solo puede tener letras, números y guiones.");
        if (b) x.barras = b; else delete x.barras;
      }
    }
    const vistos = new Map();
    for (const p of rest.productos) {
      const b = tiene(inv.productos, p.id) && (inv.productos[p.id].barras || "").toLowerCase();
      if (!b) continue;
      if (vistos.has(b)) return res.status(400).json({ error: `${p.nombre} y ${vistos.get(b)} tienen el mismo código.` });
      vistos.set(b, p.nombre);
      inv.desconocidos = inv.desconocidos.filter((c) => c.toLowerCase() !== b);
    }
    alm.guardar(slug, inv);
    res.json({ ok: true });
  });
  // ---------- Insumos ----------
  // Todo o nada. Cada fila: { id } para cambiar o borrar, o sin id para crear uno nuevo.
  app.post(`${rutaPanel}/inventario/insumos`, exigirDueno, conInventario, (req, res) => {
    const { slug } = req.params;
    const filas = req.body && req.body.filas;
    if (!Array.isArray(filas) || !filas.length || filas.length > MAX_INSUMOS) return res.status(400).json({ error: "No hay cambios para guardar." });
    const inv = alm.leer(slug);
    inv.insumos = inv.insumos || {};
    inv.recetas = inv.recetas || {};
    const quien = quienPanel(req);
    const cambios = [];
    for (const f of filas) {
      if (!f || typeof f !== "object") return res.status(400).json({ error: "Revisa los datos." });
      let id = typeof f.id === "string" ? f.id : "";
      if (id && !tiene(inv.insumos, id)) return res.status(409).json({ error: "Algo ya no existe. Recarga la página." });
      const mal = (que) => res.status(400).json({ error: `${(id && inv.insumos[id].nombre) || texto(f.nombre, 60) || "Nuevo"}: ${que}` });
      if (f.borrar === true) {
        if (!id) return mal("no existe.");
        cambios.push(`borró ${inv.insumos[id].nombre}`);
        delete inv.insumos[id];
        delete inv.productos[id];
        for (const [pid, r] of Object.entries(inv.recetas)) {
          const queda = r.filter((x) => x.id !== id);
          if (queda.length) inv.recetas[pid] = queda; else delete inv.recetas[pid];
        }
        continue;
      }
      if (!id) {
        if (Object.keys(inv.insumos).length >= MAX_INSUMOS) return mal(`puedes tener hasta ${MAX_INSUMOS}.`);
        id = "in_" + crypto.randomBytes(6).toString("hex");
        inv.insumos[id] = { nombre: "", unidad: "u" };
        if (f.nombre === undefined) return mal("escribe el nombre.");
        cambios.push("agregó " + texto(f.nombre, 60));
      }
      const x = inv.insumos[id];
      if (f.nombre !== undefined) {
        const n = texto(f.nombre, 60).replace(/\s+/g, " ");
        if (!n) return mal("escribe el nombre.");
        x.nombre = n;
      }
      if (f.unidad !== undefined) {
        if (!tiene(UNIDADES, f.unidad)) return mal("elige la unidad.");
        x.unidad = f.unidad;
      }
      const p = tiene(inv.productos, id) ? inv.productos[id] : (inv.productos[id] = {});
      if (f.quedan !== undefined) {
        if (f.quedan === "") delete p.stock;
        else {
          const n = cantidadValida(f.quedan);
          if (n === null) return mal("revisa cuánto queda.");
          const visto = Number(f.antes);
          if (typeof p.stock === "number" && f.antes !== undefined && f.antes !== "" && Number.isFinite(visto)) alm.mover(inv, { id, nombre: x.nombre, delta: redondo(n - visto), motivo: "Conteo", quien });
          else { if (typeof p.stock !== "number") p.stock = 0; alm.mover(inv, { id, nombre: x.nombre, delta: redondo(n - p.stock), motivo: "Conteo", quien }); }
        }
      }
      if (f.llegaron !== undefined && f.llegaron !== "") {
        const n = cantidadValida(f.llegaron);
        if (!n) return mal("revisa cuánto llegó.");
        if (typeof p.stock !== "number") p.stock = 0;
        alm.mover(inv, { id, nombre: x.nombre, delta: n, motivo: "Llegó mercancía", quien });
      }
      if (f.minimo !== undefined) {
        if (f.minimo === "") delete p.minimo;
        else {
          const n = cantidadValida(f.minimo);
          if (n === null) return mal("revisa en cuánto avisarte.");
          p.minimo = n;
        }
      }
    }
    const nombres = new Map();
    for (const [id, x] of Object.entries(inv.insumos)) {
      const k = x.nombre.toLowerCase();
      if (nombres.has(k)) return res.status(400).json({ error: `Ya tienes “${x.nombre}”. Usa otro nombre.` });
      nombres.set(k, id);
    }
    alm.guardar(slug, inv);
    if (cambios.length) apuntar(req, "Inventario: " + cambios.slice(0, 5).join(", "));
    res.json({ ok: true });
  });
  // Lo que gasta un producto cada vez que se vende. lineas vacías: quita la receta.
  app.post(`${rutaPanel}/inventario/receta`, exigirDueno, conInventario, (req, res) => {
    const { slug } = req.params;
    const body = req.body || {};
    const rest = leerRestaurante(slug);
    const p = rest.productos.find((x) => x.id === body.producto);
    if (!p) return res.status(409).json({ error: "Ese producto ya no existe. Recarga la página." });
    const lineas = body.lineas;
    if (!Array.isArray(lineas) || lineas.length > MAX_LINEAS_RECETA) return res.status(400).json({ error: `Una receta puede tener hasta ${MAX_LINEAS_RECETA} cosas.` });
    const inv = alm.leer(slug);
    inv.recetas = inv.recetas || {};
    const vistos = new Set(), r = [];
    for (const l of lineas) {
      const insumo = l && typeof l.insumo === "string" && tiene(inv.insumos || {}, l.insumo) ? inv.insumos[l.insumo] : null;
      if (!insumo) return res.status(409).json({ error: "Algo de la receta ya no existe. Recarga la página." });
      const n = cantidadValida(l.n);
      if (!n) return res.status(400).json({ error: `Revisa cuánto lleva de ${insumo.nombre}.` });
      if (vistos.has(l.insumo)) return res.status(400).json({ error: `${insumo.nombre} está dos veces.` });
      vistos.add(l.insumo);
      r.push({ id: l.insumo, n });
    }
    if (r.length) inv.recetas[p.id] = r; else delete inv.recetas[p.id];
    alm.guardar(slug, inv);
    apuntar(req, `Cambió lo que gasta ${p.nombre}`);
    res.json({ ok: true });
  });
  app.post(`${rutaPanel}/inventario/plano`, exigirDueno, conInventario, (req, res) => {
    const r = plano.leerPlano(req.body);
    if (r.error) return paginaMensaje(res, 400, "Revisa el mapa", r.error);
    const inv = alm.leer(req.params.slug);
    inv.plano = r.plano;
    alm.guardar(req.params.slug, inv);
    apuntar(req, "Cambió el mapa de la tienda");
    res.redirect(303, urlPanel(req) + "#mapa-tienda");
  });
  app.post(`${rutaPanel}/inventario/dias`, exigirDueno, (req, res) => {
    const n = Number(req.body.dias);
    if (!Number.isInteger(n) || n < 1 || n > 60) return paginaMensaje(res, 400, "Revisa los días", "Escribe un número entre 1 y 60.");
    const inv = alm.leer(req.params.slug);
    inv.diasCompra = n;
    alm.guardar(req.params.slug, inv);
    volver(req, res);
  });
  // ---------- Pérdidas: lo que sale sin venderse ----------
  app.post(`${rutaPanel}/inventario/perdida`, exigirDueno, conInventario, (req, res) => {
    const { slug } = req.params;
    const b = req.body || {};
    const motivo = PERDIDAS.includes(b.motivo) ? b.motivo : "";
    if (!motivo) return paginaMensaje(res, 400, "Elige por qué salió", "Vuelve y elige un motivo: se dañó, se venció, lo usó el equipo, faltante u otro.");
    const n = cantidadValida(b.cantidad);
    if (!n) return paginaMensaje(res, 400, "Revisa la cantidad", "Escribe cuántas salieron, por ejemplo 2.");
    const inv = alm.leer(slug), rest = leerRestaurante(slug);
    const id = texto(b.id, 80);
    const ins = tiene(inv.insumos || {}, id) ? inv.insumos[id] : null;
    const p = ins ? null : rest.productos.find((x) => x.id === id);
    if ((!ins && !p) || alm.queda(inv, id) === null) return paginaMensaje(res, 409, "Eso no se está contando", "Solo se registran pérdidas de lo que cuentas en Inventario. Recarga el panel e inténtalo de nuevo.");
    const nota = texto(b.nota, 60);
    const quien = quienPanel(req);
    alm.mover(inv, { id, nombre: ins ? ins.nombre : p.nombre, delta: -n, motivo: `Pérdida: ${motivo}${nota ? ` (${nota})` : ""}`, quien });
    alm.guardar(slug, inv);
    anotar(rest, quien, `Registró una pérdida: ${num(n)} de ${ins ? ins.nombre : p.nombre} (${motivo.toLowerCase()})`);
    guardarRestaurante(slug, rest);
    volver(req, res);
  });

  // ---------- Descargar para Excel ----------
  // Separado por punto y coma y con BOM: así lo abre bien Excel en español.
  // Las celdas que empiezan por = + - @ se protegen para que Excel no las tome como fórmulas.
  const celda = (v) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s)) s = "'" + s;
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = (filas) => "\uFEFF" + filas.map((f) => f.map(celda).join(";")).join("\r\n") + "\r\n";
  const decimal = (n) => (n == null ? "" : String(n).replace(".", ","));
  app.get(`${rutaPanel}/inventario/descargar`, exigirDueno, conInventario, (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const inv = alm.ver(slug);
    const T = TIPO_INV[rest.tipoLocal || "restaurante"] || null;
    const hoy = alm.diaDe(slug, Date.now());
    let filas, nombre;
    if (req.query.que === "movimientos") {
      nombre = `entradas-y-salidas-${hoy}.csv`;
      filas = [["Fecha", "Qué", "Cantidad", "Quedan", "Motivo", "Quién"],
        ...inv.movimientos.map((m) => [new Date(m.cuando).toLocaleString("es-CO", { timeZone: "America/Bogota" }), m.nombre, decimal(m.delta), decimal(m.queda), m.motivo, m.quien])];
    } else {
      nombre = `inventario-${hoy}.csv`;
      const prods = alm.lista(slug, rest).filter((x) => !x.porReceta && (!T || x.quedan !== null));
      filas = [["Tipo", "Nombre", "Categoría", "Código", "Código de barras", "Pasillo", "Quedan", "Unidad", "Avisar en", "Estado", "Sugerido comprar", "Precio de venta", "Valor a precio de venta"],
        ...(T ? alm.insumos(slug) : []).map((x) => [T.uno.replace(/^./, (c) => c.toUpperCase()), x.nombre, T.insumos, "", "", "", decimal(x.quedan), UNIDADES[x.unidad] || "unidades", decimal(x.avisarEn), ESTADO[x.estado] || "Bien", decimal(x.comprar || ""), "", ""]),
        ...prods.map((x) => ["Producto", x.nombre, x.categoria || "", x.codigo, x.barras, x.pasillo, decimal(x.quedan), "unidades", x.quedan === null ? "" : decimal(x.avisarEn), ESTADO[x.estado] || "Bien",
          decimal(x.comprar || ""), x.precio, x.quedan > 0 ? Math.round(x.precio * x.quedan) : ""])];
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${nombre}"`);
    res.send(csv(filas));
  });

  app.post(`${rutaPanel}/inventario/desconocidos`, exigirDueno, (req, res) => {
    const inv = alm.leer(req.params.slug);
    inv.desconocidos = [];
    alm.guardar(req.params.slug, inv);
    volver(req, res);
  });
  app.post(`${rutaPanel}/inventario/desconectar`, exigirDueno, (req, res) => {
    const inv = alm.leer(req.params.slug);
    if (inv.clave) {
      delete inv.clave;
      alm.guardar(req.params.slug, inv);
      apuntar(req, "Desconectó su programa de caja");
    }
    volver(req, res);
  });
  // La clave se muestra UNA vez, en esta respuesta. Solo se guarda su huella.
  app.post(`${rutaPanel}/inventario/clave`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const inv = alm.leer(slug);
    if (!inv.activa) return paginaMensaje(res, 409, "Primero activa el inventario", "Vuelve al panel y toca Activar.");
    const id = crypto.randomBytes(8).toString("hex"), secreto = crypto.randomBytes(32).toString("base64url");
    const programa = texto(req.body.programa, 40);
    inv.clave = { id, huella: huella(secreto), creada: new Date().toISOString(), ...(programa ? { programa } : {}) };
    alm.guardar(slug, inv);
    apuntar(req, "Creó una clave para su programa de caja");
    const mensaje = `Hola. Vendo también desde el celular con Tapin y quiero que ${programa || "el programa de caja que uso con ustedes"} y Tapin compartan el inventario.\n\n`
      + `Instrucciones para conectarlo: ${req.protocol}://${req.get("host")}/conectar-inventario\nClave de mi negocio: tinv_${id}_${secreto}\n\n¿Me ayudan a conectarlo? Gracias.`;
    res.send(pagina("Clave de inventario", ".content{max-width:560px;}", `
      <main class="content">
        <h1 class="titulo-pagina">Envíale esto a tu proveedor</h1>
        <div class="r-caja">
          <p>Copia el mensaje y mándaselo al soporte de ${programa ? `<b>${e(programa)}</b>` : "tu programa de caja"}. Ellos hacen la conexión.</p>
          <textarea class="r-campo" id="f-mensaje" rows="10" readonly aria-label="Mensaje para tu proveedor">${e(mensaje)}</textarea>
          <button type="button" class="r-btn" id="f-copiar">Copiar mensaje</button>
          <p class="r-suave" style="margin-top:14px;"><b>Cópialo ahora: la clave no se vuelve a mostrar.</b> Permite ver y cambiar tu inventario. Envíala solo a tu proveedor. Si se pierde, crea otra y la anterior deja de servir.</p>
        </div>
        <a class="r-btn claro" style="display:block;text-align:center;text-decoration:none;" href="${e(urlPanel(req))}#inventario">Volver al panel</a>
      </main>
      <script>document.getElementById("f-copiar").onclick=async function(){var t=document.getElementById("f-mensaje");try{await navigator.clipboard.writeText(t.value);}catch(_){t.select();document.execCommand("copy");}this.textContent="Copiado";};</script>`));
  });

  const ESTADO = { "sin-contar": "Sin contar", revisar: "Revisar", agotado: "Agotado", poco: "Queda poco", bien: "" };
  // Caja para anotar lo que sale sin venderse, con lo perdido en los últimos 30 días.
  function perdidas(cosas, inv, url, cant) {
    const contadas = cosas.filter((x) => x.quedan !== null);
    if (!contadas.length) return "";
    const desde = Date.now() - 30 * 864e5;
    const precio = new Map(cosas.filter((x) => !x.insumo).map((x) => [x.id, x.precio || 0]));
    const del = inv.movimientos.filter((m) => /^Pérdida/.test(m.motivo) && Date.parse(m.cuando) > desde);
    const valor = del.reduce((s, m) => s + (precio.get(m.id) || 0) * -m.delta, 0);
    return `<details class="r-caja i-perdida"><summary><b>Se dañó, se venció o lo usó el equipo</b>${del.length ? ` <span class="r-suave">${del.length === 1 ? "1 pérdida" : `${del.length} pérdidas`} en 30 días${valor ? `, ${pesos(valor)} a precio de venta` : ""}</span>` : ""}</summary>
          <p class="r-suave">Anota aquí lo que sale sin venderse. Así lo que dice Tapin sigue igual a lo que tienes, y ves cuánto se pierde.</p>
          <form method="POST" action="${url("/inventario/perdida")}" class="i-perdida-form">
            <label>Qué salió<select class="r-campo" name="id" required><option value="">Elige</option>${contadas.map((x) => `<option value="${e(x.id)}">${e(x.nombre)} (quedan ${e(cant(x, x.quedan))})</option>`).join("")}</select></label>
            <label>Cuántas<input class="r-campo" name="cantidad" type="number" min="0.001" max="${MAX_CANTIDAD}" step="any" inputmode="decimal" required autocomplete="off"></label>
            <label>Por qué<select class="r-campo" name="motivo" required>${PERDIDAS.map((m) => `<option>${m}</option>`).join("")}</select></label>
            <label>Nota <span class="r-suave">(opcional)</span><input class="r-campo" name="nota" maxlength="60" autocomplete="off" placeholder="Ej: se cayó la caja"></label>
            <button type="submit" class="r-btn claro">Registrar pérdida</button>
          </form>
          ${del.length ? `<ul class="i-falta">${del.slice(0, 8).map((m) => `<li><span>${e(m.nombre)}<small>${e(m.motivo.replace(/^Pérdida: /, ""))}</small></span><b>−${num(-m.delta)}</b></li>`).join("")}</ul>` : ""}
        </details>`;
  }
  // Sección "Inventario" del panel. `url` ya escapa la dirección.
  function seccion({ slug, rest, url, fecha, tablero }) {
    const abrir = `<section class="p-seccion" id="inventario" data-seccion><h2>Inventario</h2>
        <p class="r-suave">Una sola cuenta para lo que se vende desde el celular y en la caja.</p>`;
    const inv = alm.ver(slug);
    if (!inv.activa) {
      return `${abrir}
        <div class="r-caja">
          <p><b>Al activarlo:</b></p>
          <ul><li>Cada pedido desde el celular descuenta lo que se llevaron.</li>
            <li>Lo que vendes en el mostrador se registra en la caja de Tapin, a mano, con lector de código de barras o con la cámara del celular.</li>
            <li>Cuando algo se acaba, sale “Agotado” y nadie más lo puede pedir.</li>
            <li>Ves en una lista lo que falta comprar.</li></ul>
          <p class="r-suave">Solo se controla lo que tú cuentes. Lo demás se sigue vendiendo como siempre.</p>
          ${d.precioExtra ? `<p><b>Es un extra de ${pesos(d.precioExtra)} al mes, IVA incluido.</b> Durante tu prueba gratis no se cobra. Si lo apagas, deja de cobrarse desde el próximo cobro.</p>` : ""}
          <form method="POST" action="${url("/inventario/activa")}"><input type="hidden" name="activa" value="si"><button type="submit" class="r-btn">Activar inventario${d.precioExtra ? ` (+${pesos(d.precioExtra)} al mes)` : ""}</button></form>
        </div></section>`;
    }
    const T = TIPO_INV[rest.tipoLocal || "restaurante"] || null;
    const todos = alm.lista(slug, rest);
    const ins = T ? alm.insumos(slug) : [];
    const l = T ? todos.filter((x) => !x.porReceta) : todos; // los de receta se ven en su pestaña
    const falta = alm.faltantes(l.concat(ins), inv);
    const acabado = falta.filter((x) => x.estado === "agotado" || x.estado === "revisar").length;
    const cant = (x, n) => num(n) + (x.unidad && x.unidad !== "u" ? " " + UNIDADES[x.unidad] : "");
    const cada = alm.diasCompra(inv);
    const aprendiendo = l.filter((x) => x.prev && x.prev.faltan);
    const dias = (n) => (n < 1 ? "menos de 1 día" : n === 1 ? "1 día" : `${n} días`);
    const ritmo = (x) => {
      const v = x.prev;
      if (!v) return "";
      if (v.faltan) return `Aprendiendo cuánto se vende: ${v.faltan === 1 ? "falta 1 día" : `faltan ${v.faltan} días`} con producto.`;
      if (!v.porDia) return `No se ha vendido en los últimos ${v.deDias} días.`;
      const cuanto = v.porDia >= 1 ? `Se venden cerca de ${v.porDia.toLocaleString("es-CO", { maximumFractionDigits: 1 })} al día.` : `Se vendieron ${num(v.vendidas)} en ${v.deDias} días.`;
      return x.quedan > 0 ? `${cuanto} Alcanza para ${dias(v.dias)}.` : cuanto;
    };
    const sinContar = l.filter((x) => x.estado === "sin-contar").length;
    const conReceta = todos.filter((x) => tiene(inv.recetas || {}, x.id)).length;
    const { clave } = inv;
    const conectado = clave && clave.usada;
    const compra = `Falta comprar:\n${falta.map((x) => `- ${x.nombre}${x.comprar ? `: ${cant(x, x.comprar)} ` : " "}(quedan ${cant(x, Math.max(0, x.quedan))})`).join("\n")}`;
    const campo = (nombre, rotulo, valor, extra) => `<label><span>${rotulo}</span><input class="r-campo" data-campo="${nombre}" value="${e(valor === null ? "" : String(valor))}" data-antes="${e(valor === null ? "" : String(valor))}" ${extra}></label>`;
    const NUMERO = `type="number" min="0" max="${MAX_CANTIDAD}" step="any" inputmode="decimal" autocomplete="off"`;
    const fila = (x) => `
          <div class="i-fila${T ? "" : " con-lugar"}" data-id="${e(x.id)}" data-buscar="${e(`${x.nombre} ${x.categoria} ${x.barras}`.toLowerCase())}" role="group" aria-label="${e(x.nombre)}">
            <div class="i-nombre"><b>${e(x.nombre)}</b>${ESTADO[x.estado] ? `<span class="i-marca ${x.estado}">${ESTADO[x.estado]}</span>` : ""}${x.prev ? `<small>${ritmo(x)}</small>` : ""}</div>
            ${campo("quedan", "Quedan", x.quedan, NUMERO.replace('min="0"', x.quedan < 0 ? "" : 'min="0"'))}
            ${campo("llegaron", "Llegaron", "", NUMERO)}
            ${campo("minimo", "Avisar en", x.minimo, `${NUMERO} placeholder="${AVISAR_EN}"`)}
            ${T ? "" : campo("pasillo", "Pasillo", x.pasillo || "", `maxlength="20" autocomplete="off" placeholder="Ej: 3"`)}
            ${T ? "" : `<label><span>Parte del pasillo</span><select class="r-campo" data-campo="parte" data-antes="${e(x.parte || "")}"><option value="">Sin decir</option>${Object.entries(plano.PARTES).map(([k, n]) => `<option value="${k}"${x.parte === k ? " selected" : ""}>${n}</option>`).join("")}</select></label>`}
            ${campo("barras", "Código de barras", x.barras, `maxlength="40" autocomplete="off"`)}
          </div>`;
    return `${abrir}
        ${tablero([
    [acabado, acabado === 1 ? "agotado" : "agotados", acabado ? "t-aviso" : "t-bien"],
    [falta.length - acabado, "por agotarse", falta.length > acabado ? "t-aviso" : ""],
    ...(T ? [[ins.filter((x) => x.quedan !== null).length, T.insumos.toLowerCase() + " contados"], [conReceta, "con receta"]]
      : [[l.length - sinContar, "productos contados"], [sinContar, "sin contar"]]),
  ], "Cifras del inventario")}
        <p class="r-suave">${inv.ultimoConteo ? `Último conteo: ${e(fecha(inv.ultimoConteo.cuando))}.` : "Todavía no has hecho un conteo completo."} Toca <b>Contar inventario</b>: Tapin te muestra una cosa a la vez y tú escribes cuántas hay.</p>
        <p class="i-acciones"><a class="r-btn" href="${url("/caja")}">Abrir la caja</a><a class="r-btn claro" href="${url("/inventario/contar")}">Contar inventario</a><a class="r-btn claro" href="${url("/inventario/cargar")}">Cargar productos</a><a class="r-btn claro" href="${url("/inventario/cargar")}&amp;ver=factura">Llegó mercancía</a></p>
        ${inv.desconocidos.length ? `<div class="r-error" role="alert">Tu programa de caja vendió códigos que no están en Tapin: ${e(inv.desconocidos.join(", "))}. Escríbelos abajo en su producto y corrige cuántos quedan.
          <form method="POST" action="${url("/inventario/desconocidos")}" style="margin-top:8px;"><button type="submit" class="r-btn claro">Ya los revisé</button></form></div>` : ""}
        <h3 class="p-sub">Lo que falta</h3>
        <div class="r-caja">
          ${falta.length ? `<ul class="i-falta">${falta.map((x) => `<li><span>${e(x.nombre)}<small>${x.estado === "revisar" ? `${x.insumo ? "Se gastaron" : "Se vendieron"} ${cant(x, -x.quedan)} de más. Cuéntalo otra vez` : x.estado === "agotado" ? "Agotado" : `Quedan ${cant(x, x.quedan)}${x.prev && x.prev.dias != null ? `. Alcanza para ${dias(x.prev.dias)}` : ""}`}</small></span><b>${x.comprar ? `Compra ${cant(x, x.comprar)}` : ""}</b></li>`).join("")}</ul>
          <button type="button" class="r-btn claro" data-copiar="${e(compra)}">Copiar lista de compra</button>`
    : `<p class="r-suave">${l.length === sinContar && !ins.some((x) => x.quedan !== null) ? (T ? `Agrega abajo tus ${T.insumos.toLowerCase()} y cuántos tienes para empezar.` : "Escribe abajo cuántos tienes de cada producto para empezar.") : "Por ahora no falta nada."}</p>`}
          ${l.length > sinContar || ins.some((x) => x.quedan !== null) ? `<form class="i-cada" method="POST" action="${url("/inventario/dias")}"><label>Compro mercancía cada <input class="r-campo" name="dias" type="number" min="1" max="60" step="1" required value="${cada}"> días</label><button type="submit" class="r-btn claro">Guardar</button></form>
          <p class="r-suave">${aprendiendo.length ? `Tapin está aprendiendo cuánto se vende de ${aprendiendo.length === 1 ? "1 producto" : `${aprendiendo.length} productos`}. Necesita ${DIAS_PARA_APRENDER} días con producto para decirte cuánto comprar.` : "“Compra” es lo que necesitas para llegar a la próxima compra, según tus ventas de las últimas 4 semanas. Es una guía: súbelo si viene una fecha especial."}</p>` : ""}
        </div>
        ${perdidas(l.concat(ins), inv, url, cant)}
        ${T ? pestanas(T, ins, todos, inv, url, cant) : ""}
        ${T ? `<div class="i-panel" id="i-p-unidad" role="tabpanel" aria-labelledby="i-t-unidad" hidden><p class="r-suave">${e(T.directo)}</p>` : `<h3 class="p-sub">Tus productos</h3>`}
        ${l.length ? `<p class="r-suave">Cambia solo lo que necesites y guarda una vez. Deja “Quedan” vacío en lo que no quieras controlar.${T ? "" : " Si escribes el pasillo, tus clientes ven por dónde ir a buscar cada cosa."}</p>
        <form class="r-caja" id="i-tabla" data-url="${url("/inventario/guardar")}">
          <input class="r-campo" id="i-buscar" type="search" autocomplete="off" placeholder="Buscar por nombre o código" aria-label="Buscar en el inventario">
          ${l.map(fila).join("")}
          <p class="r-suave" id="i-nada" hidden>Ningún producto coincide.</p>
          <div class="r-error" id="i-error" role="alert" hidden></div>
          <div class="i-guardar"><button type="submit" class="r-btn" id="i-guardar" disabled>Guardar inventario</button><span class="r-suave" id="i-cuenta" role="status">Sin cambios</span></div>
        </form>` : `<div class="r-caja"><p>Todavía no tienes productos. Súbelos de una vez desde tu Excel o escaneándolos: <a href="${url("/inventario/cargar")}">Cargar productos</a>. También puedes agregarlos uno a uno en <a href="#menu">Menú</a>.</p></div>`}
        ${T ? "</div>" : mapaTienda(l, inv, url)}
        <details class="r-caja"><summary><b>Entradas y salidas</b></summary>
          ${inv.movimientos.length ? `<ul class="i-falta">${inv.movimientos.slice(0, 40).map((m) => `<li><span>${e(m.nombre)}<small>${e(fecha(m.cuando))}, ${e(m.motivo)}${m.quien ? `, ${e(m.quien)}` : ""}</small></span><b>${m.delta > 0 ? "+" : "−"}${num(Math.abs(m.delta))}<small>quedan ${num(m.queda)}</small></b></li>`).join("")}</ul>`
    : `<p class="r-suave">Aquí verás cada venta, devolución, conteo y entrada de mercancía.</p>`}
          <p class="i-acciones" style="margin-top:12px;"><a class="r-btn claro" href="${url("/inventario/descargar")}">Descargar inventario para Excel</a>${inv.movimientos.length ? `<a class="r-btn claro" href="${url("/inventario/descargar")}&amp;que=movimientos">Descargar entradas y salidas</a>` : ""}</p>
        </details>
        <details class="r-caja"${clave ? " open" : ""}>
          <summary><b>¿Ya tienes un programa de caja?</b> <span class="cobro-estado${conectado ? " si" : ""}">${conectado ? "Conectado" : clave ? "Esperando" : "Sin conectar"}</span></summary>
          <p>Si tu supermercado ya vende con otro programa, sigue usándolo. Al conectarlo, cada venta de esa caja también descuenta aquí.</p>
          <p class="r-suave">Sirve con cualquier programa cuyo proveedor acepte conectarse. Te damos un mensaje listo para enviarle. No registres la misma venta en las dos cajas.</p>
          ${conectado ? `<p class="r-suave">Última consulta: ${e(fecha(clave.usada))}.</p>` : clave ? `<p>Ya creaste la clave el ${e(fecha(clave.creada))}. Falta que tu proveedor haga la conexión.</p>` : ""}
          <form method="POST" action="${url("/inventario/clave")}"${clave ? ` data-confirmar="La clave actual dejará de servir y tu programa quedará desconectado hasta que le des la nueva. ¿Continuar?"` : ""}>
            <label>¿Qué programa usas en la caja?<input class="r-campo" name="programa" maxlength="40" autocomplete="off" placeholder="Escribe el nombre" value="${e((clave && clave.programa) || "")}"></label>
            <button type="submit" class="r-btn claro">${clave ? "Crear otra clave" : "Crear mensaje para mi proveedor"}</button></form>
          ${clave ? `<form method="POST" action="${url("/inventario/desconectar")}" data-confirmar="Las ventas de tu programa ya no descontarán aquí. ¿Desconectarlo?" style="margin-top:10px;"><button type="submit" class="r-btn rojo">Desconectar</button></form>` : ""}
        </details>
        <form method="POST" action="${url("/inventario/activa")}" data-confirmar="Las ventas dejarán de descontar y los productos agotados se podrán pedir otra vez. Tus cantidades quedan guardadas. ¿Apagar el inventario?" style="margin-top:18px;">
          <input type="hidden" name="activa" value="no"><button type="submit" class="r-btn claro">Apagar inventario</button></form>
        <script>(${clienteInventario.toString()})();</script>
        </section>`;
  }
  // Mapa de la tienda: con él, el cliente ve el camino más corto para recoger su compra.
  function mapaTienda(l, inv, url) {
    const usados = [...new Set(l.map((x) => x.pasillo).filter(Boolean))].sort(plano.ordenPasillos);
    const p = inv.plano || { entrada: "izquierda", caja: "derecha", orden: usados };
    const lado = (nombre, rotulo) => `<label>${rotulo}<select class="r-campo" name="${nombre}">${plano.LADOS.map((x) => `<option value="${x}"${p[nombre] === x ? " selected" : ""}>${x === "centro" ? "En el centro" : "A la " + x}</option>`).join("")}</select></label>`;
    return `<div class="r-caja" id="mapa-tienda">
          <h3 class="p-sub" style="margin-top:0;">Mapa de tu tienda</h3>
          <p class="r-suave">${inv.plano ? "Tus clientes ven este mapa con el camino más corto para recoger su compra." : "Tus clientes todavía no ven el mapa. Revisa estos datos y guárdalo: Tapin les dibuja el camino más corto para recoger su compra."}</p>
          ${usados.length ? "" : '<p class="r-suave">Escribe primero el pasillo de tus productos, arriba en la lista, y guarda.</p>'}
          <form method="POST" action="${url("/inventario/plano")}" id="i-mapa">
            <p class="r-suave">Párate en la entrada, mirando hacia adentro:</p>
            <div class="i-lados">${lado("entrada", "¿Dónde está la entrada?")}${lado("caja", "¿Dónde está la caja?")}</div>
            <label>Pasillos, de izquierda a derecha, separados por comas<input class="r-campo" name="orden" maxlength="800" required autocomplete="off" placeholder="Ej: 1, 2, 3, Panadería" value="${e(plano.columnasDe(p, usados).join(", "))}"></label>
            <div id="i-dibujo"></div>
            <button type="submit" class="r-btn">Guardar mapa</button>
          </form>
          <script>${plano.CODIGO}
          (${clientePlano.toString()})();</script>
        </div>`;
  }
  // Pestañas de los negocios que cuentan insumos: insumos, recetas y lo que se cuenta por unidad.
  function pestanas(T, ins, todos, inv, url, cant) {
    const UNI = Object.entries(UNIDADES).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
    const elegir = (u) => UNI.replace(`value="${u}"`, `value="${u}" selected`);
    const NUMERO = `type="number" min="0" max="${MAX_CANTIDAD}" step="any" inputmode="decimal" autocomplete="off"`;
    const campo = (nombre, rotulo, valor, extra) => `<label><span>${rotulo}</span><input class="r-campo" data-campo="${nombre}" value="${e(valor === null ? "" : String(valor))}" data-antes="${e(valor === null ? "" : String(valor))}" ${extra}></label>`;
    const fila = (x) => `
          <div class="i-fila i-fila-ins" data-id="${e(x.id)}" data-buscar="${e(x.nombre.toLowerCase())}" role="group" aria-label="${e(x.nombre)}">
            <div class="i-nombre"><b>${e(x.nombre)}</b>${ESTADO[x.estado] ? `<span class="i-marca ${x.estado}">${ESTADO[x.estado]}</span>` : ""}
              <small>${x.usos.length ? `Lo usan ${x.usos.length === 1 ? "1 producto" : x.usos.length + " productos"}.` : "Todavía no está en ninguna receta."}${x.prev && !x.prev.faltan && x.prev.porDia ? ` Se gastan cerca de ${cant(x, Math.round(x.prev.porDia * 10) / 10)} al día.` : ""}</small>
              <button type="button" class="i-quitar" data-quitar="${e(x.id)}" aria-label="Quitar ${e(x.nombre)}">Quitar</button></div>
            <label><span>Unidad</span><select class="r-campo" data-campo="unidad" data-antes="${x.unidad}">${elegir(x.unidad)}</select></label>
            ${campo("quedan", "Quedan", x.quedan, NUMERO.replace('min="0"', x.quedan < 0 ? "" : 'min="0"'))}
            ${campo("llegaron", "Llegaron", "", NUMERO)}
            ${campo("minimo", "Avisar en", x.minimo, `${NUMERO} placeholder="${AVISAR_EN}"`)}
          </div>`;
    const datos = {
      url: url("/inventario/receta"), uno: T.uno,
      unidades: UNIDADES,
      insumos: ins.map((x) => ({ id: x.id, nombre: x.nombre, unidad: x.unidad })),
      recetas: inv.recetas || {},
      productos: todos.map((x) => ({ id: x.id, nombre: x.nombre, categoria: x.categoria, directo: !x.porReceta && x.quedan !== null, alcanza: x.porReceta ? x.quedan : null })),
    };
    return `
        <div class="i-tabs" role="tablist" aria-label="Partes del inventario">
          <button type="button" role="tab" id="i-t-insumos" aria-controls="i-p-insumos" aria-selected="true">${e(T.insumos)}<small>${ins.length}</small></button>
          <button type="button" role="tab" id="i-t-recetas" aria-controls="i-p-recetas" aria-selected="false" tabindex="-1">${e(T.receta)}<small>${Object.keys(inv.recetas || {}).filter((k) => todos.some((x) => x.id === k)).length} de ${todos.length}</small></button>
          <button type="button" role="tab" id="i-t-unidad" aria-controls="i-p-unidad" aria-selected="false" tabindex="-1">Se cuentan por unidad<small>${todos.filter((x) => !x.porReceta && x.quedan !== null).length}</small></button>
        </div>
        <div class="i-panel" id="i-p-insumos" role="tabpanel" aria-labelledby="i-t-insumos">
          <p class="r-suave">${e(T.intro)}</p>
          <form class="r-caja i-nuevo" id="i-nuevo" data-url="${url("/inventario/insumos")}">
            <label class="i-n-nombre"><span>Nuevo ${e(T.uno)}</span><input class="r-campo" name="nombre" maxlength="60" required autocomplete="off" placeholder="Ej.: ${e(T.ejemplo)}"></label>
            <label><span>Unidad</span><select class="r-campo" name="unidad">${UNI}</select></label>
            <label><span>Cuánto tienes</span><input class="r-campo" name="quedan" ${NUMERO}></label>
            <button type="submit" class="r-btn">Agregar</button>
          </form>
          <div class="r-error" id="i-nuevo-error" role="alert" hidden></div>
          ${ins.length ? `<form class="r-caja" id="i-ins" data-url="${url("/inventario/insumos")}">
            ${ins.length > 8 ? `<input class="r-campo i-buscar-ins" type="search" autocomplete="off" placeholder="Buscar" aria-label="Buscar ${e(T.insumos.toLowerCase())}">` : ""}
            ${ins.map(fila).join("")}
            <div class="r-error" id="i-ins-error" role="alert" hidden></div>
            <div class="i-guardar"><button type="submit" class="r-btn" disabled>Guardar cambios</button><span class="r-suave" role="status">Sin cambios</span></div>
          </form>` : ""}
        </div>
        <div class="i-panel" id="i-p-recetas" role="tabpanel" aria-labelledby="i-t-recetas" hidden>
          ${ins.length ? `<p class="r-suave">Escribe cuánto gasta cada uno, en la unidad de cada ${e(T.uno)}. Lo que no tenga nada escrito se vende sin descontar.</p>
          <div class="r-caja" id="i-recetas"></div>` : `<div class="r-caja"><p>Primero agrega tus ${e(T.insumos.toLowerCase())} en la primera pestaña.</p></div>`}
        </div>
        <script>(${clienteRecetas.toString()})(${jsonScript(datos)});</script>`;
  }
  const ESTILO = `
      .i-tabs{display:flex;gap:4px;margin:26px 0 14px;border-bottom:1px solid var(--r-borde);overflow-x:auto;scrollbar-width:none;}
      .i-tabs button{font:inherit;font-weight:700;color:var(--r-suave);background:none;border:0;border-bottom:3px solid transparent;margin-bottom:-1px;padding:10px 12px 9px;cursor:pointer;white-space:nowrap;display:flex;gap:8px;align-items:baseline;}
      .i-tabs button:hover{color:var(--r-texto);transform:none;box-shadow:none;}
      .i-tabs button small{font-weight:600;font-size:.76rem;background:var(--r-tenue);border-radius:99px;padding:1px 8px;}
      .i-tabs button[aria-selected=true]{color:var(--r-texto);border-bottom-color:${MARCA.verdeOscuro};}
      html.tapin-dark .i-tabs button[aria-selected=true]{border-bottom-color:#8fd3ae;}
      .i-tabs button:focus-visible{outline:3px solid #f2b632;outline-offset:-3px;border-radius:6px;}
      .i-nuevo{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) minmax(0,1fr) auto;gap:10px;align-items:end;}
      .i-nuevo label span{font-size:.8rem;color:var(--r-suave);}
      .i-nuevo .r-campo{margin:2px 0 0;}
      .i-nuevo .r-btn{margin:0;}
      .i-fila-ins{grid-template-columns:repeat(4,minmax(0,1fr));}
      .i-quitar{margin-left:auto;font:inherit;font-size:.8rem;color:var(--r-suave);background:none;border:0;text-decoration:underline;cursor:pointer;padding:4px;}
      .i-quitar:hover{color:${MARCA.rojo};transform:none;box-shadow:none;}
      .i-rec{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;align-items:center;border-top:1px solid var(--r-borde);padding:12px 0;}
      .i-rec:first-of-type{border-top:0;}
      .i-rec small{display:block;color:var(--r-suave);overflow-wrap:anywhere;}
      .i-rec .r-btn{margin:0;padding:8px 14px;min-height:38px;}
      .i-rec-edit{grid-column:1/-1;background:var(--r-tenue);border-radius:12px;padding:12px;margin-top:6px;}
      .i-linea{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) auto;gap:8px;align-items:center;margin-bottom:8px;}
      .i-linea .r-campo{margin:0;}
      .i-cuanto{display:flex;align-items:center;gap:8px;}
      .i-cuanto .r-campo{flex:1;min-width:0;}
      .i-unidad{font-size:.84rem;color:var(--r-suave);min-width:62px;}
      .i-linea .i-quitar{margin:0;}
      .i-rec-botones{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;}
      .i-rec-botones .r-btn{margin:0;}
      @media(max-width:640px){.i-linea{grid-template-columns:minmax(0,1fr) auto;}.i-linea select{grid-column:1/-1;}.i-nuevo{grid-template-columns:repeat(2,minmax(0,1fr));}.i-nuevo .i-n-nombre{grid-column:1/-1;}.i-fila-ins{grid-template-columns:repeat(2,minmax(0,1fr));}}
      .i-fila{display:grid;grid-template-columns:repeat(3,minmax(0,1fr)) minmax(0,1.7fr);gap:4px 10px;border-top:1px solid var(--r-borde);padding:12px 0 4px;}
      .i-fila.con-lugar{grid-template-columns:repeat(4,minmax(0,1fr)) minmax(0,1.4fr) minmax(0,1.7fr);}
      #mapa-tienda{scroll-margin-top:90px;}
      .i-lados{display:grid;grid-template-columns:1fr 1fr;gap:0 12px;}
      ${plano.ESTILO}
      .i-nombre{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:8px;align-items:center;overflow-wrap:anywhere;}
      .i-nombre small{flex:1 1 100%;color:var(--r-suave);}
      .i-acciones{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 6px;}
      .i-perdida summary{cursor:pointer;}
      .i-perdida-form{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr) minmax(0,1.3fr);gap:0 12px;align-items:end;}
      .i-perdida-form label:nth-of-type(4){grid-column:1/3;}
      .i-perdida-form .r-btn{margin:0 0 12px;}
      @media(max-width:640px){.i-perdida-form{grid-template-columns:minmax(0,1fr);}.i-perdida-form label:nth-of-type(4){grid-column:auto;}}
      .i-acciones .r-btn{text-decoration:none;margin:0;}
      .i-cada{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:14px;}
      .i-cada .r-campo{width:76px;margin:0 4px;text-align:center;}
      .i-fila label span{font-size:.8rem;color:var(--r-suave);}
      .i-fila .r-campo{margin:2px 0 8px;padding:10px;}
      .i-fila .r-campo.cambio{border-color:${MARCA.verde};box-shadow:0 0 0 1px ${MARCA.verde} inset;}
      .i-marca{font-size:.76rem;font-weight:800;border-radius:99px;padding:2px 9px;background:var(--r-tenue);}
      .i-marca.agotado,.i-marca.revisar{background:${MARCA.rojo};color:#fff;}
      .i-marca.poco{background:#f2b632;color:#062e1e;}
      .i-falta{list-style:none;padding:0;margin:0 0 14px;}
      .i-falta li{display:flex;justify-content:space-between;gap:14px;padding:9px 0;border-top:1px solid var(--r-borde);overflow-wrap:anywhere;}
      .i-falta li:first-child{border-top:0;}
      .i-falta b{text-align:right;}
      .i-falta small{display:block;font-weight:400;color:var(--r-suave);}
      .i-guardar{display:flex;flex-wrap:wrap;align-items:center;gap:12px;position:sticky;bottom:0;background:var(--r-caja);border-top:1px solid var(--r-borde);padding:12px 0;}
      @media(max-width:560px){.i-fila{grid-template-columns:repeat(3,minmax(0,1fr));}.i-fila label:last-child{grid-column:1/-1;}.i-fila.con-lugar{grid-template-columns:repeat(3,minmax(0,1fr));}.i-fila.con-lugar label:nth-last-child(2){grid-column:span 2;}}
      @media(max-width:900px){.dashboard-main .i-guardar{bottom:calc(68px + env(safe-area-inset-bottom));}}`;
  // Texto corto para la pestaña del panel.
  function resumen(slug, rest) {
    if (!alm.activo(slug)) return "Sin activar";
    const n = alm.faltantes(alm.lista(slug, rest).concat(alm.insumos(slug)), alm.ver(slug)).length;
    return n ? `${n} por comprar` : "Al día";
  }
  return { seccion, resumen, ESTILO };
}

// ==================== CÓDIGO DEL NAVEGADOR ====================
// No corre en el servidor: se inserta con .toString(). Los textos se pintan con textContent.

// Pestañas, insumos y recetas (negocios que no son tienda).
function clienteRecetas(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, txt) => { const x = document.createElement(tag); if (clase) x.className = clase; if (txt !== undefined) x.textContent = txt; return x; };
  const num = (n) => Number(n).toLocaleString("es-CO", { maximumFractionDigits: 3 });
  const enviar = async (url, cuerpo) => {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(cuerpo) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "No se pudo guardar. Inténtalo de nuevo.");
    return j;
  };
  const recargar = () => { location.hash = "inventario"; location.reload(); };
  // Pestañas
  const tabs = [...document.querySelectorAll(".i-tabs [role=tab]")];
  const CLAVE = "tapin-inv-pestana";
  function abrir(t, foco) {
    for (const x of tabs) {
      const si = x === t;
      x.setAttribute("aria-selected", si ? "true" : "false");
      x.tabIndex = si ? 0 : -1;
      $(x.getAttribute("aria-controls")).hidden = !si;
    }
    try { sessionStorage.setItem(CLAVE, t.id); } catch (_) {}
    if (foco) t.focus();
  }
  tabs.forEach((t, k) => {
    t.onclick = () => abrir(t);
    t.onkeydown = (ev) => {
      const d = ev.key === "ArrowRight" ? 1 : ev.key === "ArrowLeft" ? -1 : 0;
      if (d) { ev.preventDefault(); abrir(tabs[(k + d + tabs.length) % tabs.length], true); }
    };
  });
  try { const g = sessionStorage.getItem(CLAVE); if (g && $(g)) abrir($(g)); } catch (_) {}

  // Nuevo insumo
  const nuevo = $("i-nuevo");
  nuevo.onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(nuevo), b = nuevo.querySelector("button");
    b.disabled = true;
    try {
      await enviar(nuevo.dataset.url, { filas: [{ nombre: f.get("nombre"), unidad: f.get("unidad"), ...(f.get("quedan") !== "" ? { quedan: f.get("quedan") } : {}) }] });
      recargar();
    } catch (err) { $("i-nuevo-error").textContent = err.message; $("i-nuevo-error").hidden = false; b.disabled = false; }
  };
  // Lista de insumos
  const tabla = $("i-ins");
  if (tabla) {
    const boton = tabla.querySelector(".i-guardar button"), cuenta = tabla.querySelector(".i-guardar span");
    const cambiados = () => [...tabla.querySelectorAll("[data-campo]")].filter((x) => x.value !== x.dataset.antes);
    const marcar = () => {
      const n = cambiados().length;
      boton.disabled = !n;
      cuenta.textContent = n ? (n === 1 ? "1 cambio sin guardar" : n + " cambios sin guardar") : "Sin cambios";
    };
    tabla.addEventListener("input", (ev) => {
      if (ev.target.classList.contains("i-buscar-ins")) {
        const q = ev.target.value.trim().toLowerCase();
        for (const f of tabla.querySelectorAll(".i-fila")) f.hidden = !f.dataset.buscar.includes(q);
        return;
      }
      ev.target.classList.toggle("cambio", ev.target.value !== ev.target.dataset.antes);
      marcar();
    });
    tabla.addEventListener("change", marcar);
    tabla.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target.tagName === "INPUT") ev.preventDefault(); });
    tabla.addEventListener("click", async (ev) => {
      const q = ev.target.closest("[data-quitar]");
      if (!q) return;
      const nombre = q.closest(".i-fila").getAttribute("aria-label");
      if (!confirm("¿Quitar " + nombre + "? También sale de las recetas que lo usan.")) return;
      try { await enviar(tabla.dataset.url, { filas: [{ id: q.dataset.quitar, borrar: true }] }); recargar(); } catch (err) { $("i-ins-error").textContent = err.message; $("i-ins-error").hidden = false; }
    });
    tabla.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const datos = new Map();
      for (const x of cambiados()) {
        const id = x.closest(".i-fila").dataset.id;
        const f = datos.get(id) || { id };
        f[x.dataset.campo] = x.value;
        if (x.dataset.campo === "quedan") f.antes = x.dataset.antes;
        datos.set(id, f);
      }
      boton.disabled = true;
      const err = $("i-ins-error");
      err.hidden = true;
      try { await enviar(tabla.dataset.url, { filas: [...datos.values()] }); recargar(); }
      catch (e2) { err.textContent = e2.message; err.hidden = false; boton.disabled = false; }
    });
  }
  // Recetas
  const caja = $("i-recetas");
  if (!caja) return;
  const insumo = (id) => D.insumos.find((x) => x.id === id);
  const unidad = (x) => (x && x.unidad !== "u" ? D.unidades[x.unidad] : x && x.unidad === "u" ? "" : "");
  const describir = (r) => r.map((l) => { const x = insumo(l.id); return x ? num(l.n) + (unidad(x) ? " " + unidad(x) + " de " : " ") + x.nombre : ""; }).filter(Boolean).join(", ");
  let abierto = null;
  function pintar() {
    caja.textContent = "";
    if (D.productos.length > 8) {
      const b = crear("input", "r-campo");
      b.type = "search"; b.placeholder = "Buscar"; b.setAttribute("aria-label", "Buscar");
      b.oninput = () => { const q = b.value.trim().toLowerCase(); for (const f of caja.querySelectorAll(".i-rec")) f.hidden = !f.dataset.buscar.includes(q); };
      caja.append(b);
    }
    for (const p of D.productos) {
      const r = D.recetas[p.id] || [];
      const fila = crear("div", "i-rec");
      fila.dataset.buscar = (p.nombre + " " + p.categoria).toLowerCase();
      const izq = crear("div");
      izq.append(crear("b", "", p.nombre));
      izq.append(crear("small", "", p.directo ? "Se cuenta por unidad: no usa receta." : r.length ? describir(r) + (p.alcanza !== null ? ". Alcanza para " + p.alcanza + "." : ". Cuenta sus " + D.uno + "s para saber cuántos alcanzan.") : "Sin receta: se vende sin descontar."));
      fila.append(izq);
      if (!p.directo) {
        const b = crear("button", "r-btn claro", r.length ? "Cambiar" : "Escribir");
        b.type = "button";
        b.onclick = () => { abierto = abierto === p.id ? null : p.id; pintar(); };
        fila.append(b);
      }
      if (abierto === p.id) fila.append(editor(p, r));
      caja.append(fila);
    }
  }
  function editor(p, r) {
    const ed = crear("div", "i-rec-edit");
    const lineas = crear("div");
    const opciones = (sel) => {
      const s = crear("select", "r-campo");
      s.setAttribute("aria-label", D.uno);
      s.append(new Option("Elige", ""));
      for (const x of D.insumos) s.append(new Option(x.nombre + (x.unidad !== "u" ? " (" + D.unidades[x.unidad] + ")" : ""), x.id, false, x.id === sel));
      return s;
    };
    const linea = (l) => {
      const fila = crear("div", "i-linea");
      const s = opciones(l && l.id);
      const n = crear("input", "r-campo");
      n.type = "number"; n.min = "0"; n.step = "any"; n.inputMode = "decimal"; n.placeholder = "Cuánto"; n.setAttribute("aria-label", "Cuánto gasta");
      if (l) n.value = l.n;
      const q = crear("button", "i-quitar", "Quitar");
      q.type = "button";
      q.onclick = () => fila.remove();
      // La cantidad va en la unidad del insumo: se muestra al lado.
      const u = crear("span", "i-unidad");
      const ponerUnidad = () => { const x = insumo(s.value); u.textContent = x ? (x.unidad === "u" ? "unidades" : D.unidades[x.unidad]) : ""; };
      s.onchange = ponerUnidad;
      ponerUnidad();
      const caja2 = crear("div", "i-cuanto");
      caja2.append(n, u);
      fila.append(s, caja2, q);
      lineas.append(fila);
    };
    (r.length ? r : [null]).forEach(linea);
    const mas = crear("button", "r-btn claro", "Agregar otro " + D.uno);
    mas.type = "button";
    mas.onclick = () => linea(null);
    const error = crear("div", "r-error");
    error.hidden = true; error.setAttribute("role", "alert");
    const guardar = crear("button", "r-btn", "Guardar");
    guardar.type = "button";
    const mandar = async (lista) => {
      guardar.disabled = true; error.hidden = true;
      try { await enviar(D.url, { producto: p.id, lineas: lista }); recargar(); }
      catch (err) { error.textContent = err.message; error.hidden = false; guardar.disabled = false; }
    };
    guardar.onclick = () => {
      const lista = [];
      for (const f of lineas.querySelectorAll(".i-linea")) {
        const s = f.querySelector("select"), n = f.querySelector("input");
        if (!s.value && !n.value) continue;
        if (!s.value) { error.textContent = "Elige qué " + D.uno + " es."; error.hidden = false; return; }
        lista.push({ insumo: s.value, n: n.value.trim() });
      }
      mandar(lista);
    };
    const botones = crear("div", "i-rec-botones");
    botones.append(guardar, mas);
    if (r.length) {
      const quitar = crear("button", "r-btn claro", "Quitar receta");
      quitar.type = "button";
      quitar.onclick = () => { if (confirm("¿Quitar la receta de " + p.nombre + "? Se venderá sin descontar.")) mandar([]); };
      botones.append(quitar);
    }
    ed.append(crear("p", "r-suave", "Lo que gasta 1 " + p.nombre + ":"), lineas, error, botones);
    return ed;
  }
  pintar();
}
// El dibujo cambia mientras el dueño escribe.
function clientePlano() {
  const f = document.getElementById("i-mapa"), dibujo = document.getElementById("i-dibujo");
  const pintar = () => {
    const orden = [...new Set(f.orden.value.split(/[,;]/).map((x) => x.trim().slice(0, 20)).filter(Boolean))].slice(0, 30);
    dibujo.replaceChildren(...(orden.length ? [dibujarPlano({ entrada: f.entrada.value, caja: f.caja.value, orden }, orden, [], () => "")] : []));
  };
  f.addEventListener("input", pintar);
  pintar();
}

function clienteInventario() {
  const tabla = document.getElementById("i-tabla");
  if (!tabla) return;
  const $ = (id) => document.getElementById(id);
  const filas = [...tabla.querySelectorAll(".i-fila")];
  const cambiados = () => [...tabla.querySelectorAll("[data-campo]")].filter((x) => x.value !== x.dataset.antes);
  let guardado = false;
  tabla.addEventListener("input", (ev) => {
    if (ev.target.id === "i-buscar") {
      const q = ev.target.value.trim().toLowerCase();
      let hay = 0;
      for (const f of filas) { f.hidden = !f.dataset.buscar.includes(q); if (!f.hidden) hay++; }
      $("i-nada").hidden = hay > 0;
      return;
    }
    const n = cambiados();
    ev.target.classList.toggle("cambio", ev.target.value !== ev.target.dataset.antes);
    $("i-guardar").disabled = !n.length;
    $("i-cuenta").textContent = n.length ? (n.length === 1 ? "1 cambio sin guardar" : n.length + " cambios sin guardar") : "Sin cambios";
  });
  // El lector de códigos termina con Enter: que no guarde la lista a medias.
  tabla.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && ev.target.tagName === "INPUT") ev.preventDefault(); });
  addEventListener("beforeunload", (ev) => { if (!guardado && cambiados().length) ev.preventDefault(); });
  tabla.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const datos = new Map();
    for (const x of cambiados()) {
      const id = x.closest(".i-fila").dataset.id;
      const f = datos.get(id) || { id };
      f[x.dataset.campo] = x.value;
      if (x.dataset.campo === "quedan") f.antes = x.dataset.antes;
      datos.set(id, f);
    }
    $("i-guardar").disabled = true;
    $("i-error").hidden = true;
    try {
      const r = await fetch(tabla.dataset.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ filas: [...datos.values()] }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "No se pudo guardar. Inténtalo de nuevo.");
      guardado = true;
      location.hash = "inventario";
      location.reload();
    } catch (err) {
      $("i-error").textContent = err instanceof TypeError ? "Sin conexión. Tus cambios siguen aquí: inténtalo de nuevo." : err.message;
      $("i-error").hidden = false;
      $("i-guardar").disabled = false;
    }
  });
}

function clienteCaja(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const pesos = (n) => "$" + Number(n).toLocaleString("es-CO");
  const num = (n) => Number(n).toLocaleString("es-CO", { maximumFractionDigits: 3 });
  const sinTildes = (s) => String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const direccion = (sub) => { const [ruta, q] = D.base.split("?"); return ruta + sub + (q ? "?" + q : ""); };
  const venta = new Map(); // id -> cantidad, en el orden en que se pasaron
  let intento = "", enviando = false;
  const MAXIMO = 60;

  async function llamar(sub, cuerpo) {
    const headers = { Accept: "application/json" };
    if (D.clave) headers["x-cocina-clave"] = D.clave;
    if (cuerpo) headers["Content-Type"] = "application/json";
    const r = await fetch(direccion(sub), { method: cuerpo ? "POST" : "GET", headers, body: cuerpo ? JSON.stringify(cuerpo) : undefined, cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (j.productos) { D.productos = j.productos; D.ventas = j.ventas; D.puntos = j.puntos; $("c-puntos").hidden = !D.puntos; }
    if (!r.ok) throw new Error(j.error || "No se pudo. Inténtalo de nuevo.");
    return j;
  }
  $("c-puntos").hidden = !D.puntos;
  const error = (m) => { $("c-error").textContent = m || ""; $("c-error").hidden = !m; };
  const aviso = (m) => { $("c-ok").textContent = m || ""; $("c-ok").hidden = !m; };
  const producto = (id) => D.productos.find((p) => p.id === id);
  const total = () => [...venta].reduce((s, [id, n]) => s + (producto(id) ? producto(id).precio * n : 0), 0);

  function poner(id, n) {
    if (enviando) return;
    intento = ""; // una venta distinta necesita un identificador distinto
    if (n < 1) venta.delete(id); else venta.set(id, Math.min(999, n));
    pintarVenta();
  }
  function sumar(p) { error(""); aviso(""); poner(p.id, (venta.get(p.id) || 0) + 1); }

  function encontrados() {
    const q = sinTildes($("c-buscar").value.trim());
    if (!q) return D.productos;
    return D.productos.filter((p) => sinTildes(p.nombre + " " + p.categoria).includes(q) || p.codigos.some((c) => c.toLowerCase().includes(q)));
  }
  function pintarLista() {
    const l = encontrados();
    $("c-lista").replaceChildren(...l.slice(0, MAXIMO).map((p) => {
      const b = crear("button", "c-prod " + p.estado);
      b.type = "button";
      b.append(crear("b", "", p.nombre), crear("span", "", pesos(p.precio)));
      if (p.quedan !== null) b.append(crear("small", "", p.quedan < 1 ? "Agotado en el inventario" : "Quedan " + num(p.quedan)));
      b.onclick = () => sumar(p);
      return b;
    }));
    $("c-mas").hidden = l.length > 0 && l.length <= MAXIMO;
    $("c-mas").textContent = !l.length ? "Ningún producto coincide." : "Hay " + (l.length - MAXIMO) + " más. Escribe el nombre para encontrarlos.";
  }
  function pintarVenta() {
    $("c-lineas").replaceChildren(...[...venta].map(([id, n]) => {
      const p = producto(id);
      if (!p) return crear("div");
      const f = crear("div", "c-linea");
      const info = crear("div");
      info.append(crear("b", "", p.nombre), crear("div", "r-suave", pesos(p.precio * n)));
      const cant = crear("div", "c-cant");
      const menos = crear("button", "r-btn claro", "−"), mas = crear("button", "r-btn claro", "+"), cuanto = crear("input", "r-campo");
      menos.type = mas.type = "button";
      menos.setAttribute("aria-label", "Quitar uno de " + p.nombre);
      mas.setAttribute("aria-label", "Agregar uno de " + p.nombre);
      cuanto.setAttribute("aria-label", "Cantidad de " + p.nombre);
      cuanto.inputMode = "numeric";
      cuanto.value = n;
      menos.onclick = () => poner(id, n - 1);
      mas.onclick = () => poner(id, n + 1);
      cuanto.onchange = () => { const v = Number(cuanto.value); poner(id, Number.isInteger(v) && v >= 0 ? v : n); };
      for (const x of [menos, mas, cuanto]) x.disabled = enviando;
      cant.append(menos, cuanto, mas);
      f.append(info, cant);
      return f;
    }));
    if (!venta.size) $("c-lineas").append(crear("p", "r-suave", "Pasa un producto por el lector o tócalo en la lista."));
    $("c-total").textContent = pesos(total());
    $("c-vaciar").hidden = !venta.size;
    $("c-registrar").disabled = !venta.size || enviando;
    $("c-registrar").textContent = enviando ? "Registrando…" : "Registrar venta";
  }
  function pintarVentas() {
    $("c-ventas").replaceChildren(...D.ventas.map((v) => {
      const f = crear("div", "c-linea");
      const info = crear("div", v.anulada ? "c-anulada" : "");
      info.append(crear("b", "", "#" + v.numero + ", " + pesos(v.total) + ", " + v.pago),
        crear("div", "r-suave", new Date(v.hora).toLocaleTimeString("es-CO", { hour: "numeric", minute: "2-digit" }) + ": " + v.que));
      f.append(info);
      if (v.anulada) f.append(crear("span", "r-suave", "Anulada"));
      else {
        const b = crear("button", "r-btn claro", "Anular");
        b.type = "button";
        b.setAttribute("aria-label", "Anular la venta " + v.numero);
        b.onclick = async () => {
          if (!confirm("Se anula la venta #" + v.numero + " y los productos vuelven al inventario. ¿Continuar?")) return;
          b.disabled = true;
          try { await llamar("/venta/" + v.id + "/anular", {}); aviso("Venta #" + v.numero + " anulada."); error(""); } catch (err) { error(err.message); }
          pintar();
        };
        f.append(b);
      }
      return f;
    }));
    if (!D.ventas.length) $("c-ventas").append(crear("p", "r-suave", "Todavía no hay ventas hoy."));
  }
  const pintar = () => { pintarLista(); pintarVenta(); pintarVentas(); };

  $("c-buscar").oninput = pintarLista;
  // El lector de códigos escribe el número y "oprime" Enter.
  // Devuelve lo que pasó, para mostrarlo también sobre la cámara.
  function pasar() {
    const q = $("c-buscar").value.trim();
    if (!q || enviando) return "";
    const l = encontrados();
    const p = D.productos.find((x) => x.codigos.some((c) => c.toLowerCase() === q.toLowerCase())) || (l.length === 1 && !/^\d{6,}$/.test(q) ? l[0] : null);
    if (p) { sumar(p); $("c-buscar").value = ""; pintarLista(); return p.nombre + ": " + venta.get(p.id) + " en la venta."; }
    aviso("");
    const m = l.length ? "Hay varios productos parecidos. Toca el que es." : "No encontramos “" + q + "”. Si es un código nuevo, agrégalo en Inventario, en Cargar productos.";
    error(m);
    $("c-buscar").select();
    return m;
  }
  $("c-buscar").onkeydown = (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    pasar();
  };
  $("c-camara").onclick = () => abrirCamara((c) => { $("c-buscar").value = c; return pasar(); });
  $("c-vaciar").onclick = () => { if (!enviando) { venta.clear(); intento = ""; error(""); pintarVenta(); $("c-buscar").focus(); } };
  $("c-registrar").onclick = async () => {
    if (enviando || !venta.size) return;
    const cel = D.puntos ? $("c-cel").value.trim() : "";
    if (cel && !$("c-acepta").checked) { error("Marca que el cliente acepta sumar puntos con su celular, o borra el celular."); $("c-acepta").focus(); return; }
    enviando = true; error(""); aviso(""); pintarVenta();
    if (!intento) intento = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("");
    try {
      const j = await llamar("/venta", {
        intento, pago: document.querySelector("input[name=c-pago]:checked").value, total: total(),
        items: [...venta].map(([id, cantidad]) => ({ id, cantidad })),
        ...(cel ? { puntos: { celular: cel, acepta: true, ...($("c-correo").value.trim() ? { correo: $("c-correo").value.trim() } : {}) } } : {}),
      });
      venta.clear(); intento = "";
      $("c-cel").value = ""; $("c-correo").value = ""; $("c-acepta").checked = false;
      const p = j.puntosVenta;
      aviso("Venta #" + j.numero + " registrada por " + pesos(j.total) + "."
        + (p ? " Celular terminado en " + p.cel + ": " + (p.n ? "ganó " + p.n + (p.n === 1 ? " punto" : " puntos") + ", " : "") + "ahora tiene " + p.total + (p.total === 1 ? " punto." : " puntos.")
          + (p.codigo ? " Es su primera vez: dile su código de puntos, " + p.codigo + ". Lo necesita para cambiar premios." : "") : "")
        + (j.revisar && j.revisar.length ? " Según el inventario ya no quedaban: " + j.revisar.join(", ") + ". Cuéntalos otra vez." : ""));
    } catch (err) {
      error(err instanceof TypeError ? "Sin conexión. La venta sigue aquí: toca Registrar otra vez." : err.message);
    }
    enviando = false;
    pintar();
    $("c-buscar").focus();
  };
  // Lo que se vende desde los celulares también va bajando aquí.
  setInterval(() => { if (!document.hidden && !enviando) llamar("/datos").then(() => { if (!enviando) pintarLista(); }).catch(() => {}); }, 20000);
  pintar();
  if (matchMedia("(pointer:fine)").matches) $("c-buscar").focus();
}

module.exports = { almacen, montar, CODIGO_CAMARA, ESTILO_CAMARA };
