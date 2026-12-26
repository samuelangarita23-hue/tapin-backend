// restaurante.js
// Pedidos desde la mesa. Cada persona tiene su perfil:
//   - Cliente: escanea el código de su mesa -> /mesa/:slug/:codigo -> ve el menú y pide.
//   - Cocina/caja: /cocina/:slug?k=CLAVE_DE_COCINA -> recibe y avanza los pedidos.
//   - Mesero: /mesero/:slug?k=CLAVE_DE_MESERO -> lleva lo listo, atiende avisos y cobra.
//   - Equipo: /equipo/:slug -> cocina o mesero entran con el PIN que crea el dueño.
//   - Dueño: /mi-panel/:slug/restaurante -> menú, mesas, equipo y configuración.
//   - /entrar: elige el perfil (dueño, cocina, mesero o cliente).
//
// OJO: "pedidos.json" y "/pedido" son de la venta de tarjetas Tapin. Los pedidos
// de comida se llaman "comandas" y viven en sus propios archivos.
//
// El dinero va directo del cliente al restaurante; Tapin nunca lo recibe:
//   - En la caja: el personal marca el pedido como pagado.
//   - Con un enlace de cobro o una transferencia: Tapin no puede ver si el
//     dinero llegó. Solo muestra los datos; la caja lo comprueba y lo marca.
//   - En línea: con la cuenta DEL RESTAURANTE (nunca la de Tapin). Volver a la
//     página no prueba nada. Confirman el pago:
//       Wompi y Redeban (GlobalPay): su aviso firmado.
//       Mercado Pago, Bold, PlacetoPay, PayU y Openpay: la respuesta de su API, que
//       Tapin consulta desde el servidor. No se usan avisos: no hay nada que falsificar.
//     Solo un sistema está activo a la vez, para evitar pagos dobles.
//     Mercado Pago se conecta con OAuth: requiere MP_CLIENT_ID y MP_CLIENT_SECRET
//     (de la aplicación de Tapin) y registrar TAPIN_URL + /conectar/mercadopago/volver.
// Con Wompi y Bold no se pide la llave privada. PayU, Openpay, PlacetoPay y Redeban
// no tienen otra forma: se pide la llave de su API (nunca la contraseña). Los secretos se guardan cifrados
// con PAGOS_CLAVE (variable de entorno de 32 caracteres o más) o, si no existe,
// con una clave que Tapin crea sola en DATA_DIR/clave-pagos.key.
// Tapin no hace devoluciones: solo las recuerda.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const lectorMenu = require("./lector-menu");
const enlaceMenu = require("./enlace-menu");
const lectorLocal = require("./lector-local"); // leer PDF y fotos sin IA, en el navegador
const facturacion = require("./facturacion"); // ventas para el programa de facturación del negocio
const puntos = require("./puntos"); // puntos de fidelización
const modInventario = require("./inventario"); // cuánto queda de cada producto (celular y caja)
const plano = require("./plano"); // tiendas: mapa y camino más corto para recoger la compra
const salida = require("./salida"); // tiendas: QR del pedido pagado para revisar a la salida
const vocabulario = require("./vocabulario"); // "mesa", "menú", "cocina"... según el tipo de negocio
const sedes = require("./sedes"); // varias sedes de un mismo negocio
const platoAr = require("./plato-ar"); // ver el plato sobre la mesa, en tamaño real
const paginaNegocio = require("./pagina-negocio"); // enlace propio del negocio: /@nombre
const asistente = require("./asistente"); // contesta preguntas y toma reservas, con reglas propias

const ESTADOS = ["nuevo", "preparando", "listo", "entregado"];
const PAGOS = ["Efectivo", "Tarjeta", "Transferencia"]; // se cobran en el restaurante
const EN_LINEA = "En línea"; // se confirma solo
// "Al final" (como en un restaurante normal): se pide sin elegir cómo pagar, y al
// terminar se paga la cuenta de la mesa: toda junta, por partes o con el mesero.
const AL_FINAL = "Al final";
const POR_PARTES = "Cuenta por partes"; // pagado con las partes de una cuenta
const MAX_PARTES = 20;
const MIN_PARTE = 1000; // ningún sistema de pago acepta cobros tan pequeños
const SISTEMAS = {
  wompi: "Wompi", mercadopago: "Mercado Pago", bold: "Bold", placetopay: "PlacetoPay",
  payu: "PayU", openpay: "Openpay", redeban: "Redeban",
};
// Estos solo avisan (webhook): Tapin no tiene cómo preguntarles por un cobro.
const SOLO_AVISOS = ["wompi", "redeban"];
// PayU y Openpay no ponen fecha límite a su página de pago: se sigue
// consultando este tiempo antes de dar el cobro por terminado.
const HORAS_SIN_VENCER = 3;
const ENLACE = "Enlace de pago"; // de Bold, Mercado Pago u otro: lo confirma la caja
// Solo son sugerencias: el dueño puede escribir el nombre de cualquier sistema.
const PROVEEDORES = ["PayU", "ePayco", "Addi", "Sistecrédito", "Credibanco", "Redeban", "Bold", "Mercado Pago"];
const MAX_TRANSFERENCIAS = 6;
const MEDIOS_TRANSFERENCIA = ["Nequi", "Daviplata", "Llave Bre-B", "Cuenta bancaria"];
const MINUTOS_PAGO = 15; // tiempo para completar cada intento de pago
const MAX_INTENTOS_PAGO = 10;
const GENERAL = "general"; // no choca: los códigos de mesa son hexadecimales
const MAX_PRODUCTOS = 300;
const MAX_IMPORTAR = 300; // por vez (= MAX_PRODUCTOS); esa ruta tiene su propio límite de tamaño
const MAX_LECTURAS_DIA = 25; // lecturas de fotos/PDF por negocio al día (cada una cuesta)
const MAX_CERRADAS = 1000; // comandas terminadas que se guardan por negocio
const MAX_POR_FACTURAR = 5000; // ventas sin facturar que se conservan por negocio
const MAX_NUEVAS_POR_MESA = 10; // freno a pedidos falsos
const MAX_SIN_PAGAR_POR_CONEXION = 6; // de esos 10, los que puede dejar en espera una misma conexión
const MAX_UNIDADES_PRODUCTO = 100; // del mismo producto en un pedido, sumando sus renglones

module.exports = function montarRestaurante(app, deps) {
  // Aquí y no arriba: las funciones sueltas (leerMenuPegado, leerPrecioCOP) se pueden usar sin Express.
  const express = require("express");
  const {
    DATA_DIR, MARCA, ESTILO_BASE, logoSvg, escaparHtml: escaparHtmlBase, obtenerNegocio, zonaDe,
    claveEfectiva, claveNegocioValida, tieneClaveConfigurada, adminSesionValida,
    generarLinkAccesoNegocio, limitarIntentos,
  } = deps;
  // Lo que escribe el dueño (nombres, productos, mesas) va entre marcas
  // invisibles para que el cambio de palabras por tipo de negocio no lo toque.
  // Las marcas se quitan siempre antes de mandar la respuesta (ver abajo).
  const { DATO } = vocabulario;
  const escaparHtml = (x) => DATO + escaparHtmlBase(x) + DATO;
  // Avisos y pausa por claves equivocadas (si server.js los entrega).
  const anotarFalloClave = deps.anotarFalloClave || (() => {});
  const negocioBloqueado = deps.negocioBloqueado || (() => false);
  // true si el negocio ya registró su tarjeta (o pagó el año). Lo decide server.js.
  const pagoAlDia = deps.pagoAlDia || (() => false);
  const { precioMensualDe } = deps;
  const cobroFallido = deps.cobroFallido || (() => false);
  // La barra lateral es la misma del panel de reseñas (si server.js la pasa).
  const htmlSidebarNegocio = deps.htmlSidebarNegocio || null;
  const ESTILO_SIDEBAR_NEGOCIO = deps.ESTILO_SIDEBAR_NEGOCIO || "";

  const RESTAURANTES_FILE = path.join(DATA_DIR, "restaurantes.json");
  const COMANDAS_FILE = path.join(DATA_DIR, "comandas.json"); // formato viejo: todos juntos
  const COMANDAS_DIR = path.join(DATA_DIR, "comandas"); // ahora: un archivo por negocio
  let panelPuntos = null; // se monta más abajo; guardarComandas lo usa para sumar puntos
  let panelAsistente = null;

  // ---------- Almacenamiento ----------
  // Si el archivo está dañado NO se devuelve {} (el siguiente guardado borraría
  // los datos de todos): se usa la copia .bak y, si tampoco sirve, se falla.
  function leerJson(archivo) {
    if (!fs.existsSync(archivo)) return {};
    try {
      return JSON.parse(fs.readFileSync(archivo, "utf8"));
    } catch (e) {
      console.error(`[ERROR] ${path.basename(archivo)} está dañado (${e.message}). Se usa la copia .bak.`);
      try { fs.copyFileSync(archivo, `${archivo}.danado-${Date.now()}`); } catch (_) {}
      const bak = `${archivo}.bak`;
      if (!fs.existsSync(bak)) throw e;
      const datos = JSON.parse(fs.readFileSync(bak, "utf8"));
      fs.copyFileSync(bak, archivo);
      return datos;
    }
  }
  // Temporal + forzar a disco + renombrar: un corte nunca deja el archivo a
  // medias. La versión anterior queda como .bak.
  function guardarJson(archivo, contenido, compacto = false) {
    const temporal = `${archivo}.${process.pid}.tmp`;
    const fd = fs.openSync(temporal, "w");
    try {
      fs.writeSync(fd, compacto ? JSON.stringify(contenido) : JSON.stringify(contenido, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(archivo)) {
      try { fs.copyFileSync(archivo, `${archivo}.bak`); } catch (e) { console.error(`[ERROR] sin .bak de ${path.basename(archivo)}: ${e.message}`); }
    }
    fs.renameSync(temporal, archivo);
  }
  // Copia en memoria: el sondeo cada pocos segundos ya no lee ni interpreta el
  // archivo; solo mira su fecha y tamaño (casi gratis) y lo relee si cambió.
  // Quien lee recibe una copia, para que un cambio a medias no quede en memoria.
  const copia = (v) => JSON.parse(JSON.stringify(v));
  const enMemoria = new Map(); // archivo -> { m, t, datos }
  function leerConCache(archivo) {
    let st;
    try { st = fs.statSync(archivo); } catch { enMemoria.delete(archivo); return null; }
    const c = enMemoria.get(archivo);
    if (c && c.m === st.mtimeMs && c.t === st.size) return c.datos;
    const datos = leerJson(archivo);
    const st2 = fs.statSync(archivo); // pudo cambiar si se recuperó del .bak
    enMemoria.set(archivo, { m: st2.mtimeMs, t: st2.size, datos });
    return datos;
  }
  function guardarConCache(archivo, datos, compacto) {
    guardarJson(archivo, datos, compacto);
    const st = fs.statSync(archivo);
    enMemoria.set(archivo, { m: st.mtimeMs, t: st.size, datos });
  }
  const todosRestaurantes = () => leerConCache(RESTAURANTES_FILE) || {};

  // Nombre de archivo seguro y sin choques (mayúsculas, símbolos) para cada negocio.
  const archivoComandas = (slug) =>
    path.join(COMANDAS_DIR, `${String(slug).toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60)}-${crypto.createHash("sha256").update(String(slug)).digest("hex").slice(0, 8)}.json`);
  const negociosConComandas = new Set(); // para la revisión periódica de pagos
  (function cargarComandas() {
    fs.mkdirSync(COMANDAS_DIR, { recursive: true });
    for (const nombre of fs.readdirSync(COMANDAS_DIR)) {
      if (!nombre.endsWith(".json")) continue;
      const x = leerConCache(path.join(COMANDAS_DIR, nombre));
      if (x && typeof x.slug === "string" && x.datos) negociosConComandas.add(x.slug);
    }
    // Una sola vez: pasar el archivo viejo (todos juntos) a un archivo por negocio.
    if (fs.existsSync(COMANDAS_FILE)) {
      const viejo = leerJson(COMANDAS_FILE);
      for (const [slug, datos] of Object.entries(viejo)) {
        if (negociosConComandas.has(slug)) continue;
        guardarConCache(archivoComandas(slug), { slug, datos }, true);
        negociosConComandas.add(slug);
      }
      fs.renameSync(COMANDAS_FILE, `${COMANDAS_FILE}.migrado-${Date.now()}`);
      console.log(`[comandas] ${Object.keys(viejo).length} negocios pasados a un archivo cada uno`);
    }
  })();
  const comandasDe = (slug) => leerConCache(archivoComandas(slug))?.datos || null;
  const inventario = modInventario.almacen({ DATA_DIR, leerConCache, guardarConCache, pagoEnCurso: (o) => pagoEnCurso(o),
    diaDe: (slug, fecha) => new Date(fecha).toLocaleDateString("en-CA", { timeZone: zonaDe(obtenerNegocio(slug)) }) });

  // ---------- Fotos de los platos ----------
  // Una carpeta por negocio (nombre por huella: nunca sale del DATA_DIR) y un JPEG
  // por producto. La versión va en el nombre, así el navegador las guarda un año.
  const FOTOS_DIR = path.join(DATA_DIR, "fotos-menu");
  const MAX_FOTO = 600 * 1024;
  const carpetaFotos = (slug) => path.join(FOTOS_DIR, crypto.createHash("sha256").update(String(slug)).digest("hex").slice(0, 24));
  const archivoFoto = (slug, id, v) => path.join(carpetaFotos(slug), `${id}-${v}.jpg`);
  const urlFoto = (slug, p) => (p.foto ? `/foto-menu/${encodeURIComponent(slug)}/${p.id}-${p.foto}.jpg` : "");
  const borrarFoto = (slug, p) => {
    if (p && p.foto) { try { fs.unlinkSync(archivoFoto(slug, p.id, p.foto)); } catch (_) { /* ya no estaba */ } }
  };
  // Foto de una sección del menú (por ejemplo, la foto de pastas sobre "Pastas").
  const huellaCat = (categoria) => crypto.createHash("sha256").update(String(categoria)).digest("hex").slice(0, 12);
  const archivoFotoCat = (slug, categoria, v) => path.join(carpetaFotos(slug), `cat-${huellaCat(categoria)}-${v}.jpg`);
  const fotosDeCategorias = (slug, rest) => {
    const fotos = {};
    const conProductos = new Set(rest.productos.map((p) => p.categoria));
    for (const [cat, v] of Object.entries(rest.fotosCategoria || {})) {
      if (conProductos.has(cat)) fotos[cat] = `/foto-menu/${encodeURIComponent(slug)}/cat-${huellaCat(cat)}-${v}.jpg`;
    }
    return fotos;
  };
  const borrarFotoCat = (slug, categoria, v) => {
    if (v) { try { fs.unlinkSync(archivoFotoCat(slug, categoria, v)); } catch (_) { /* ya no estaba */ } }
  };
  // Revisa y guarda un JPEG que mandó el celular del dueño. Devuelve { v } o { error, estado }.
  function guardarJpeg(slug, datos, ruta) {
    let buf;
    try { buf = Buffer.from(String(datos || ""), "base64"); } catch (_) { buf = Buffer.alloc(0); }
    if (buf.length < 500 || !(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return { estado: 400, error: "Esa foto no se pudo abrir. Tómala de nuevo." };
    if (buf.length > MAX_FOTO) return { estado: 400, error: "La foto es muy pesada. Tómala de nuevo." };
    const v = aleatorio(8);
    try {
      fs.mkdirSync(carpetaFotos(slug), { recursive: true });
      const destino = ruta(v);
      fs.writeFileSync(destino + ".tmp", buf);
      fs.renameSync(destino + ".tmp", destino);
    } catch (err) {
      console.error(`[fotos] no se pudo guardar una foto de ${slug}: ${err.message}`);
      return { estado: 500, error: "No se pudo guardar la foto. Inténtalo de nuevo." };
    }
    return { v };
  }
  // Ver el plato sobre la mesa: solo donde se sirven platos, y si tiene foto y tamaño.
  const TIPOS_AR = new Set(["restaurante", "bar", "hotel"]);
  const conAr = (rest) => TIPOS_AR.has(vocabulario.tipoValido(rest.tipoLocal));
  const urlAr = (slug, rest, p) => (conAr(rest) && p.foto && platoAr.tamanoValido(p.tamano)
    ? `/plato-ar/${encodeURIComponent(slug)}/${p.id}-${p.foto}-${platoAr.tamanoValido(p.tamano)}` : "");
  // Lo que ve el cliente de cada producto.
  const paraCliente = (slug, rest) => rest.productos.map(({ id, categoria, nombre, descripcion, precio, disponible, foto, tamano }) => {
    const ar = urlAr(slug, rest, { id, foto, tamano });
    return inventario.paraCliente(slug, { id, categoria, nombre, descripcion, precio, disponible, foto: urlFoto(slug, { id, foto }), ...(ar ? { ar } : {}) });
  });
  const propio = (obj, k) => (Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined);
  const aleatorio = (bytes) => crypto.randomBytes(bytes).toString("hex");

  function leerRestaurante(slug) {
    const r = propio(todosRestaurantes(), slug);
    if (r) return copia(r);
    return {
      habilitado: false, // lo cambia solo el administrador de Tapin
      activo: false, // lo cambia el dueño
      soloMenu: false, // muestra el menú sin recibir pedidos (nunca junto con activo)
      general: "menu", // enlace general: "no", solo "menu" o "pedir" eligiendo la mesa
      moneda: "COP", // por ahora es la única
      entrega: "recoger", // "recoger" en la barra o llevar a la "mesa"
      cobro: "antes", // pagar "antes" de preparar o "despues"
      claveCocina: "", // enlace directo de la cocina (el dueño lo puede apagar)
      pinActivacion: null, // { huella, sal, creado }: solo la huella, nunca el PIN
      dispositivos: [], // celulares y tablets del equipo activados con ese PIN
      actividad: [], // quién hizo qué: activaciones, cobros, cancelaciones, alertas
      mesas: [],
      productos: [],
      contador: { dia: "", n: 0 },
    };
  }
  function guardarRestaurante(slug, rest) {
    guardarConCache(RESTAURANTES_FILE, { ...todosRestaurantes(), [slug]: copia(rest) });
  }
  // Prueba gratis: solo los restaurantes que se registraron solos tienen
  // pruebaHasta. Los que creó Tapin a mano no se ven afectados.
  // null = no está en prueba (o ya tiene tarjeta).
  function estadoPrueba(slug, rest) {
    if (!rest || !rest.pruebaHasta || pagoAlDia(slug)) return null;
    const falta = Date.parse(rest.pruebaHasta) - Date.now();
    return { hasta: rest.pruebaHasta, vencida: !(falta > 0), dias: Math.max(0, Math.ceil(falta / (24 * 60 * 60 * 1000))) };
  }
  function leerComandas(slug) {
    const c = comandasDe(slug);
    return c ? copia(c) : { ordenes: [], avisos: [] };
  }
  // Una comanda sigue abierta hasta que se entrega Y se paga (o se cancela).
  // Si hay dinero por devolver, tampoco se cierra hasta que la caja lo confirme.
  const abierta = (o) => !!o.devolver || o.estado !== "cancelado" && !(o.estado === "entregado" && o.pagado);
  function guardarComandas(slug, datos) {
    inventario.conciliar(slug, datos.ordenes); // descuenta o devuelve lo que haga falta, una sola vez
    if (panelPuntos) panelPuntos.conciliar(slug, datos.ordenes); // suma o devuelve puntos, una sola vez
    // Las ventas por facturar no se recortan (hasta MAX_POR_FACTURAR, para que no crezca sin fin).
    const conservar = datos.ordenes.length < MAX_POR_FACTURAR
      ? (o) => abierta(o) || ["pendiente", "anular"].includes(facturacion.estadoFactura(o)) : abierta;
    const sobran = datos.ordenes.filter((o) => !conservar(o)).length - MAX_CERRADAS;
    if (sobran > 0) {
      let quitadas = 0;
      datos.ordenes = datos.ordenes.filter((o) => conservar(o) || quitadas++ >= sobran);
    }
    // Cuentas por partes: se guardan mientras exista alguno de sus pedidos, o 2 días.
    if (datos.cuentas || datos.partes) {
      const usadas = new Set(datos.ordenes.map((o) => o.cuentaId).filter(Boolean));
      const limite = Date.now() - 2 * 864e5;
      datos.cuentas = (datos.cuentas || []).filter((cu) => usadas.has(cu.id) || Date.parse(cu.creadaEl) > limite
        || (datos.partes || []).some((p) => p.cuentaId === cu.id && p.devolver));
      const vivas = new Set(datos.cuentas.map((cu) => cu.id));
      datos.partes = (datos.partes || []).filter((p) => vivas.has(p.cuentaId));
    }
    borrarDatosViejos(datos);
    const guardada = copia(datos);
    guardarConCache(archivoComandas(slug), { slug, datos: guardada }, true);
    negociosConComandas.add(slug);
  }
  // Ley 1581: el nombre del cliente y sus notas solo sirven para atender el
  // pedido. Pasados DIAS_DATOS_CLIENTE de un pedido cerrado se borran; quedan
  // los productos y montos para las cuentas del negocio.
  const DIAS_DATOS_CLIENTE = 30;
  function borrarDatosViejos(datos) {
    const limite = Date.now() - DIAS_DATOS_CLIENTE * 24 * 3600 * 1000;
    let cambio = false;
    for (const o of datos.ordenes || []) {
      if (o.datosBorrados || abierta(o) || !(Date.parse(o.creadaEl) < limite)) continue;
      o.nombre = "";
      delete o.clienteFactura;
      delete o.puntosCorreo;
      delete o.puntosCel; // el celular sigue solo en los puntos, porque el cliente aceptó
      for (const it of o.items || []) if (it.nota) it.nota = "";
      o.datosBorrados = true;
      cambio = true;
    }
    return cambio;
  }
  // Aunque un negocio deje de recibir pedidos, sus nombres viejos se borran igual.
  function revisarDatosViejos() {
    for (const slug of negociosConComandas) {
      try {
        const datos = leerComandas(slug);
        if (borrarDatosViejos(datos)) guardarComandas(slug, datos);
      } catch (err) {
        console.error(`[ERROR] borrando datos viejos de ${slug}: ${err.message}`);
      }
    }
  }
  setTimeout(revisarDatosViejos, 5000).unref();
  setInterval(revisarDatosViejos, 6 * 3600 * 1000).unref();

  // ---------- Utilidades ----------
  const texto = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const pesos = (n) => `$${Number(n).toLocaleString("es-CO")}`;

  // ---------- Propina voluntaria ----------
  // El dueño la activa en "Atención". El cliente elige: sin propina, 5%, 10%
  // (lo máximo que se puede sugerir) u otro valor que escribe él mismo.
  const PROPINAS_SUGERIDAS = [5, 10];
  const propinaActiva = (rest) => rest.propina === "si";
  // Devuelve el monto en pesos, o null si lo que mandó el celular no vale.
  function calcularPropina(rest, subtotal, elegida) {
    if (elegida === undefined || elegida === null) return 0;
    if (typeof elegida !== "object") return null;
    const tipo = String(elegida.tipo || "0");
    if (tipo === "0") return 0;
    if (!propinaActiva(rest)) return null;
    if (tipo === "otro") {
      const valor = elegida.valor;
      return Number.isInteger(valor) && valor >= 0 && valor <= subtotal ? valor : null;
    }
    const pct = Number(tipo);
    return PROPINAS_SUGERIDAS.includes(pct) ? Math.round((subtotal * pct) / 100) : null;
  }
  // Lo que se vendió, sin la propina (la propina es del equipo, no es venta).
  const ventaDe = (o) => (o.total || 0) - (o.propina || 0);

  // ---------- Números del negocio ----------
  // Todo se cuenta en la hora local del negocio. Los cancelados no suman
  // ventas. Solo se ve lo que sigue guardado (hasta MAX_CERRADAS terminados).
  function resumenPedidos(slug, zona) {
    const ordenes = leerComandas(slug).ordenes || [];
    const diaDe = (f) => f.toLocaleDateString("en-CA", { timeZone: zona });
    const horaDe = (f) => Number(f.toLocaleString("en-US", { timeZone: zona, hour: "numeric", hourCycle: "h23" })) % 24;
    const ahora = new Date();
    const dias = []; // los últimos 14 días, del más viejo a hoy
    for (let i = 13; i >= 0; i--) dias.push(diaDe(new Date(ahora.getTime() - i * 864e5)));
    const porDia = new Map(dias.map((d) => [d, { ventas: 0, pedidos: 0 }]));
    const hace30 = ahora.getTime() - 30 * 864e5;
    const hace90 = ahora.getTime() - 90 * 864e5;
    const productos = new Map(), horas = Array(24).fill(0), mesas = new Map(), pagos = new Map();
    // Días de la semana (0 = lunes) y "momento" día+hora, con 90 días para que
    // cada día de la semana tenga varias semanas detrás y no dependa de una sola.
    const diaSemanaDe = (f) => (["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(f.toLocaleDateString("en-US", { timeZone: zona, weekday: "short" })));
    const semanaDias = Array.from({ length: 7 }, () => ({ pedidos: 0, ventas: 0 }));
    const fechasPorDiaSemana = Array.from({ length: 7 }, () => new Set());
    const momentos = new Map();
    let ventas30 = 0, pedidos30 = 0, cancelados30 = 0, propinas30 = 0, conPropina30 = 0;
    for (const o of ordenes) {
      const f = new Date(o.creadaEl);
      if (isNaN(f)) continue;
      const cancelado = o.estado === "cancelado";
      const d = porDia.get(diaDe(f));
      if (d && !cancelado) { d.ventas += ventaDe(o); d.pedidos += 1; }
      if (!cancelado && f.getTime() >= hace90) {
        const ds = diaSemanaDe(f);
        if (ds >= 0) {
          semanaDias[ds].pedidos += 1;
          semanaDias[ds].ventas += ventaDe(o);
          fechasPorDiaSemana[ds].add(diaDe(f));
          const k = `${ds}-${horaDe(f)}`;
          momentos.set(k, (momentos.get(k) || 0) + 1);
        }
      }
      if (f.getTime() < hace30) continue;
      if (cancelado) { cancelados30 += 1; continue; }
      ventas30 += ventaDe(o);
      if (o.propina) { propinas30 += o.propina; conPropina30 += 1; }
      pedidos30 += 1;
      horas[horaDe(f)] += 1;
      if (o.mesa) mesas.set(o.mesa, (mesas.get(o.mesa) || 0) + 1);
      const pago = o.pagoTx ? EN_LINEA : o.pagoCuenta ? POR_PARTES : o.pago || "Sin elegir";
      pagos.set(pago, (pagos.get(pago) || 0) + 1);
      for (const it of o.items || []) {
        const p = productos.get(it.nombre) || { nombre: it.nombre, cantidad: 0, ventas: 0 };
        p.cantidad += it.cantidad || 0;
        p.ventas += (it.precio || 0) * (it.cantidad || 0);
        productos.set(it.nombre, p);
      }
    }
    const serie = dias.map((d) => ({ dia: d, ...porDia.get(d) }));
    const suma = (lista, k) => lista.reduce((s, x) => s + x[k], 0);
    const semana = serie.slice(7), anterior = serie.slice(0, 7);
    const ordenar = (m) => [...m].map(([nombre, n]) => ({ nombre, n })).sort((a, b) => b.n - a.n);
    return {
      hoy: serie[13], ayer: serie[12], semana,
      ventas7: suma(semana, "ventas"), pedidos7: suma(semana, "pedidos"),
      ventasAnterior: suma(anterior, "ventas"),
      ventas30, pedidos30, cancelados30, propinas30, conPropina30,
      ticket: pedidos30 ? Math.round(ventas30 / pedidos30) : 0,
      enCurso: ordenes.filter((o) => o.estado !== "cancelado" && o.estado !== "entregado").length,
      porCobrar: ordenes.filter((o) => o.estado !== "cancelado" && !o.pagado && !o.pagoPrueba && o.total > 0).length,
      productos: [...productos.values()].sort((a, b) => b.cantidad - a.cantidad || b.ventas - a.ventas).slice(0, 5),
      horas, mesas: ordenar(mesas).slice(0, 5), pagos: ordenar(pagos),
      // Promedio por cada vez que hubo ese día con ventas: un viernes con 3
      // semanas de datos no le gana a un sábado solo por tener más semanas.
      diasSemana: semanaDias.map((x, i) => ({ ...x, veces: fechasPorDiaSemana[i].size })),
      momentoPico: [...momentos].map(([k, n]) => ({ dia: Number(k.split("-")[0]), hora: Number(k.split("-")[1]), n }))
        .sort((a, b) => b.n - a.n)[0] || null,
      total: ordenes.length,
    };
  }
  // JSON seguro dentro de <script>: sin "<" no se puede cerrar la etiqueta.
  // Va entre marcas DATO: son datos, y el cambio de palabras no los toca.
  const jsonScript = (v) => DATO + JSON.stringify(v).replace(/</g, "\\u003c") + DATO;
  function iguales(a, b) {
    const x = Buffer.from(String(a || ""));
    const y = Buffer.from(String(b || ""));
    return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
  }

  // En el servicio de pruebas no se puede guardar ni usar nada con dinero real.
  const SOLO_PRUEBAS = process.env.TAPIN_SOLO_PRUEBAS === "si";

  // ---------- Cuenta Wompi de cada restaurante ----------
  // Si no hay PAGOS_CLAVE en Render, Tapin crea una al azar la primera vez y la
  // guarda en el disco (DATA_DIR/clave-pagos.key). Nadie tiene que escribirla.
  // No va en /respaldo: un respaldo descargado no sirve para abrir los secretos.
  // Si después se pone PAGOS_CLAVE en Render, las cuentas se pasan solas a esa
  // llave al arrancar (ver pasarLlaveDePagosARender) y este archivo se borra.
  // Si se borra este archivo SIN poner PAGOS_CLAVE, hay que reconectar.
  const ARCHIVO_CLAVE_PAGOS = path.join(DATA_DIR, "clave-pagos.key");
  function claveDePagos() {
    if (process.env.PAGOS_CLAVE) {
      return process.env.PAGOS_CLAVE.length >= 32
        ? crypto.createHash("sha256").update(process.env.PAGOS_CLAVE).digest() : null;
    }
    if (SOLO_PRUEBAS) return null; // el servicio de pruebas usa la que genera Render
    try {
      if (!fs.existsSync(ARCHIVO_CLAVE_PAGOS)) {
        // "wx": si dos arranques coinciden, solo uno la crea y el otro usa esa.
        try {
          fs.writeFileSync(ARCHIVO_CLAVE_PAGOS, crypto.randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
        } catch (err) { if (err.code !== "EEXIST") throw err; }
      }
      const guardada = fs.readFileSync(ARCHIVO_CLAVE_PAGOS, "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(guardada)) {
        // Nunca se reemplaza: con otra clave se perderían las cuentas conectadas.
        console.error("[pagos] clave-pagos.key está dañada: los pagos en línea quedan apagados.");
        return null;
      }
      return crypto.createHash("sha256").update(guardada).digest();
    } catch (err) {
      console.error("[pagos] no se pudo crear o leer clave-pagos.key:", err.message);
      return null;
    }
  }
  const CLAVE_PAGOS = claveDePagos();
  // Traspaso: si ya existe PAGOS_CLAVE en Render y todavía está la llave vieja
  // en el disco, las cuentas conectadas se vuelven a cifrar con la de Render y
  // la del disco se borra. Así un robo del disco no basta para abrirlas.
  const CAMPOS_CIFRADOS = {
    wompi: ["integridad", "eventos"], bold: ["llave"], placetopay: ["secreto"], payu: ["apiKey"],
    openpay: ["llave"], redeban: ["llave"], mercadopago: ["acceso", "renovacion"],
  };
  function abrirCon(clave, slug, valor) {
    const b = Buffer.from(valor, "base64");
    const des = crypto.createDecipheriv("aes-256-gcm", clave, b.subarray(0, 12), { authTagLength: 16 });
    des.setAAD(Buffer.from(slug));
    des.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([des.update(b.subarray(28)), des.final()]).toString("utf8");
  }
  function pasarLlaveDePagosARender() {
    if (!process.env.PAGOS_CLAVE || !CLAVE_PAGOS || SOLO_PRUEBAS || !fs.existsSync(ARCHIVO_CLAVE_PAGOS)) return;
    try {
      const guardada = fs.readFileSync(ARCHIVO_CLAVE_PAGOS, "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(guardada)) return console.error("[pagos] clave-pagos.key dañada: no se hizo el traspaso.");
      const vieja = crypto.createHash("sha256").update(guardada).digest();
      const todos = todosRestaurantes();
      let pasados = 0, perdidos = 0;
      for (const slug of Object.keys(todos)) {
        const rest = copia(todos[slug]);
        let cambio = false;
        for (const [sistema, campos] of Object.entries(CAMPOS_CIFRADOS)) {
          const x = rest[sistema];
          if (!x || typeof x !== "object") continue;
          for (const campo of campos) {
            if (typeof x[campo] !== "string" || !x[campo]) continue;
            try { abrirCon(CLAVE_PAGOS, slug, x[campo]); continue; } catch { /* aún con la llave vieja */ }
            try {
              x[campo] = cifrar(slug, abrirCon(vieja, slug, x[campo]));
              cambio = true;
              pasados++;
            } catch { perdidos++; }
          }
        }
        if (cambio) guardarRestaurante(slug, rest);
      }
      fs.unlinkSync(ARCHIVO_CLAVE_PAGOS);
      console.log(`[pagos] llave de pagos pasada a Render: ${pasados} datos cifrados de nuevo${perdidos ? `, ${perdidos} ya estaban dañados` : ""}.`);
    } catch (err) {
      console.error("[pagos] no se pudo hacer el traspaso de la llave de pagos:", err.message);
    }
  }
  pasarLlaveDePagosARender();
  // El slug va autenticado: un secreto copiado a otro negocio no se puede abrir.
  function cifrar(slug, valor) {
    const iv = crypto.randomBytes(12);
    const cif = crypto.createCipheriv("aes-256-gcm", CLAVE_PAGOS, iv);
    cif.setAAD(Buffer.from(slug));
    const datos = Buffer.concat([cif.update(valor, "utf8"), cif.final()]);
    return Buffer.concat([iv, cif.getAuthTag(), datos]).toString("base64");
  }
  function descifrar(slug, valor) {
    const b = Buffer.from(valor, "base64");
    const des = crypto.createDecipheriv("aes-256-gcm", CLAVE_PAGOS, b.subarray(0, 12), { authTagLength: 16 });
    des.setAAD(Buffer.from(slug));
    des.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([des.update(b.subarray(28)), des.final()]).toString("utf8");
  }
  function credenciales(slug, rest) {
    const w = rest.wompi;
    if (!CLAVE_PAGOS || !w || (SOLO_PRUEBAS && w.ambiente !== "test")) return null;
    try {
      return { ambiente: w.ambiente, publica: w.publica, integridad: descifrar(slug, w.integridad), eventos: descifrar(slug, w.eventos) };
    } catch {
      return null; // cambió PAGOS_CLAVE o se dañó el dato: hay que conectar de nuevo
    }
  }
  const MP = {
    id: process.env.MP_CLIENT_ID || "", secreto: process.env.MP_CLIENT_SECRET || "",
    prueba: SOLO_PRUEBAS || process.env.MP_MODO_PRUEBA === "si",
    volver: (process.env.TAPIN_URL || "https://tapincol.com").replace(/\/+$/, "") + "/conectar/mercadopago/volver",
  };
  const mpDisponible = !!(CLAVE_PAGOS && MP.id && MP.secreto);

  // Datos descifrados de un sistema conectado, o null si no se puede usar.
  function conexion(slug, rest, sistema) {
    if (sistema === "wompi") return credenciales(slug, rest);
    const x = rest[sistema];
    if (!CLAVE_PAGOS || !x || (SOLO_PRUEBAS && x.ambiente !== "test")) return null;
    try {
      if (sistema === "bold") return { ...x, llave: descifrar(slug, x.llave) };
      if (sistema === "placetopay") return servidorP2P(x.servidor) === x.servidor ? { ...x, secreto: descifrar(slug, x.secreto) } : null;
      if (sistema === "payu") return { ...x, apiKey: descifrar(slug, x.apiKey) };
      if (sistema === "openpay" || sistema === "redeban") return { ...x, llave: descifrar(slug, x.llave) };
      if (sistema === "mercadopago" && new Date(x.vence) > new Date()) {
        return { ...x, acceso: descifrar(slug, x.acceso), renovacion: x.renovacion ? descifrar(slug, x.renovacion) : "" };
      }
    } catch { /* cambió PAGOS_CLAVE o se dañó el dato: hay que reconectar */ }
    return null;
  }
  const sistemaActivo = (slug, rest) =>
    Object.keys(SISTEMAS).find((x) => rest[x] && rest[x].activo && conexion(slug, rest, x)) || "";
  const cobraEnLinea = (slug, rest) => !!sistemaActivo(slug, rest);
  const nombreSistema = (i) => SISTEMAS[(i && i.sistema) || "wompi"];
  function activarSistema(rest, sistema, activar) {
    if (activar) for (const x of Object.keys(SISTEMAS)) if (rest[x]) rest[x].activo = false;
    rest[sistema].activo = activar;
  }

  // Llama a una API de pagos. null = "no sabemos": nunca aprueba ni rechaza.
  // No registra cuerpos ni encabezados, porque pueden llevar secretos.
  async function llamarApi(url, { metodo = "GET", autorizacion, cuerpo, encabezados } = {}) {
    try {
      const r = await fetch(url, {
        method: metodo, redirect: "error", signal: AbortSignal.timeout(8000),
        headers: {
          Accept: "application/json",
          ...(encabezados || {}),
          ...(autorizacion ? { Authorization: autorizacion } : {}),
          ...(cuerpo ? { "Content-Type": "application/json" } : {}),
        },
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      });
      if (!r.ok) {
        console.error(`[pagos] ${new URL(url).hostname} respondió ${r.status}`);
        return null;
      }
      const datos = await r.json();
      return datos && typeof datos === "object" ? datos : null;
    } catch (err) {
      console.error(`[pagos] ${new URL(url).hostname} no respondió bien: ${err.name}`);
      return null;
    }
  }
  // Una tarea a la vez por clave (por ejemplo, dos toques en "Pagar").
  const turnos = new Map();
  async function conTurno(clave, tarea) {
    const previa = turnos.get(clave) || Promise.resolve();
    const actual = previa.catch(() => {}).then(tarea);
    turnos.set(clave, actual);
    try {
      return await actual;
    } finally {
      if (turnos.get(clave) === actual) turnos.delete(clave);
    }
  }
  // El cliente solo se manda a la página oficial de pago de cada sistema.
  function paginaOficial(url, dominios) {
    try {
      const u = new URL(url);
      return u.protocol === "https:" && !u.username && !u.port
        && dominios.some((d) => u.hostname === d || u.hostname.endsWith("." + d)) ? u.href : "";
    } catch {
      return "";
    }
  }

  // La dirección de producción la entrega PlacetoPay a cada comercio. Solo se
  // aceptan sus servidores de Checkout: ahí se envía la autenticación.
  function servidorP2P(v) {
    try {
      const u = new URL(v);
      return u.protocol === "https:" && !u.username && !u.password && !u.port
        && /^checkout(-[a-z0-9]{1,20})?\.placetopay\.com$/.test(u.hostname) ? u.origin : "";
    } catch {
      return "";
    }
  }
  // La llave secreta nunca viaja: solo una firma que sirve unos minutos.
  function autenticacionP2P(con) {
    const unico = aleatorio(16);
    const seed = new Date().toISOString();
    return {
      login: con.login, seed, nonce: Buffer.from(unico).toString("base64"),
      tranKey: crypto.createHash("sha256").update(unico + seed + con.secreto).digest("base64"),
    };
  }
  async function consultarP2P(con, intento, total, vencido) {
    const r = await llamarApi(`${con.servidor}/api/session/${intento.cobro}`, { metodo: "POST", cuerpo: { auth: autenticacionP2P(con) } });
    const pago = r && r.request && r.request.payment;
    const estado = r && r.status && r.status.status;
    if (!pago || !pago.amount || typeof estado !== "string") return null;
    if (String(r.requestId) !== intento.cobro || pago.reference !== intento.referencia
      || pago.amount.currency !== "COP" || pago.amount.total !== total) {
      console.error("[pagos] la respuesta de PlacetoPay no coincide con el pedido: no se aplicó");
      return null;
    }
    const txs = [];
    let pendiente = false;
    for (const x of Array.isArray(r.payment) ? r.payment : []) {
      const suEstado = x && x.status && x.status.status;
      if (suEstado === "REJECTED") continue;
      // Su ejemplo trae los nombres con un espacio al final ("total ").
      const monto = Object.fromEntries(Object.entries((x && x.amount && x.amount.to) || {}).map(([k, v]) => [k.trim(), v]));
      const coincide = x && x.reference === intento.referencia && monto.currency === "COP" && monto.total === total
        && /^\d{1,30}$/.test(String(x.internalReference));
      if (suEstado === "APPROVED" && coincide && x.refunded === true) txs.push({ id: String(x.internalReference), status: "VOIDED" });
      else if (suEstado === "APPROVED" && coincide && x.refunded === false && estado === "APPROVED") txs.push({ id: String(x.internalReference), status: "APPROVED" });
      else pendiente = true; // no está claro: no se aprueba ni se ofrece otro cobro
    }
    if (estado === "APPROVED" && !txs.length) pendiente = true;
    return { txs, pendiente, fin: vencido && estado === "REJECTED" && !pendiente };
  }

  const BOLD_API = "https://integrations.api.bold.co/online/link/v1";
  const MP_API = "https://api.mercadopago.com";
  const PAYU = {
    test: { pagar: "https://sandbox.checkout.payulatam.com/ppp-web-gateway-payu/", consultas: "https://sandbox.api.payulatam.com/reports-api/4.0/service.cgi" },
    prod: { pagar: "https://checkout.payulatam.com/ppp-web-gateway-payu/", consultas: "https://api.payulatam.com/reports-api/4.0/service.cgi" },
  };
  const OPENPAY = { test: "https://sandbox-api.openpay.co", prod: "https://api.openpay.co" };
  const REDEBAN = { test: "https://noccapi-stg.globalpay.com.co", prod: "https://noccapi.globalpay.com.co" };

  // Openpay: la llave privada va como usuario de la autenticación básica.
  const authOpenpay = (con) => "Basic " + Buffer.from(con.llave + ":").toString("base64");
  // GlobalPay: un token que dura segundos; la llave nunca viaja.
  function tokenRedeban(con) {
    const t = String(Math.floor(Date.now() / 1000));
    return Buffer.from(`${con.codigo};${t};${sha256(con.llave + t)}`).toString("base64");
  }
  const consultaPayU = (con, comando, detalles) => llamarApi(PAYU[con.ambiente].consultas, {
    metodo: "POST",
    cuerpo: { test: con.ambiente === "test", language: "es", command: comando, merchant: { apiLogin: con.apiLogin, apiKey: con.apiKey }, ...(detalles ? { details: detalles } : {}) },
  });

  async function consultarPayU(con, intento, total, sinVencer) {
    const r = await consultaPayU({ ...con, ambiente: intento.ambiente }, "ORDER_DETAIL_BY_REFERENCE_CODE", { referenceCode: intento.referencia });
    if (!r || r.code !== "SUCCESS") return null;
    const lista = r.result ? r.result.payload : null;
    if (lista != null && !Array.isArray(lista)) return null;
    const txs = [];
    let pendiente = false;
    for (const o of lista || []) {
      // La misma cuenta de PayU puede tener otras tiendas: solo cuenta la conectada.
      if (!o || o.referenceCode !== intento.referencia || (o.accountId != null && String(o.accountId) !== con.cuenta)) continue;
      const lasTx = Array.isArray(o.transactions) ? o.transactions : [];
      const devuelto = ["REFUNDED", "CHARGEBACK"].includes(o.status)
        || lasTx.some((x) => x && /REFUND|VOID|CHARGEBACK/.test(String(x.type)) && x.transactionResponse && x.transactionResponse.state === "APPROVED");
      for (const x of lasTx) {
        if (!x || /REFUND|VOID|CHARGEBACK/.test(String(x.type))) continue;
        const estado = x.transactionResponse && x.transactionResponse.state;
        if (["DECLINED", "ERROR", "EXPIRED"].includes(estado)) continue;
        const valor = x.additionalValues && x.additionalValues.TX_VALUE;
        const coincide = valor && Number(valor.value) === total && valor.currency === "COP" && /^[\w-]{1,60}$/.test(String(x.id))
          && !(intento.ambiente === "prod" && o.isTest === true);
        if (estado === "APPROVED" && coincide) txs.push({ id: String(x.id), status: devuelto ? "VOIDED" : "APPROVED" });
        else {
          if (estado === "APPROVED") console.error("[pagos] un pago de PayU no coincide con el pedido: no se aplicó");
          pendiente = true; // no está claro: no se aprueba ni se ofrece otro cobro
        }
      }
    }
    return { txs, pendiente, fin: !sinVencer && !pendiente };
  }

  async function consultarOpenpay(con, intento, total, sinVencer) {
    const r = await llamarApi(`${OPENPAY[intento.ambiente]}/v1/${con.comercio}/charges?${new URLSearchParams({ order_id: intento.referencia })}`, { autorizacion: authOpenpay(con) });
    if (!Array.isArray(r)) return null;
    const txs = [];
    let pendiente = false;
    for (const x of r) {
      if (!x || x.order_id !== intento.referencia) continue;
      if (Number(x.amount) !== total || (x.currency && x.currency !== "COP") || !/^[A-Za-z0-9]{1,60}$/.test(String(x.id))) {
        console.error("[pagos] un cobro de Openpay no coincide con el pedido: no se aplicó");
        pendiente = true;
        continue;
      }
      const devuelto = x.status === "refunded" || !!x.refund;
      if (x.status === "completed" || x.status === "refunded") txs.push({ id: String(x.id), status: devuelto ? "VOIDED" : "APPROVED" });
      else if (x.status === "in_progress") pendiente = true;
      // charge_pending: aún no paga. failed / cancelled: no pasó.
    }
    return { txs, pendiente, fin: !sinVencer && !pendiente };
  }

  // Guarda la respuesta de OAuth. Devuelve null si está incompleta.
  function datosMP(slug, r) {
    if (!r || typeof r.access_token !== "string" || !r.access_token || !/^\d{1,20}$/.test(String(r.user_id)) || !(r.expires_in > 0)) return null;
    // En modo de prueba no se acepta un permiso que pueda mover dinero real.
    if (MP.prueba && r.live_mode !== false && !r.access_token.startsWith("TEST")) return null;
    return {
      usuario: String(r.user_id),
      ambiente: r.live_mode === true && !MP.prueba && !r.access_token.startsWith("TEST") ? "prod" : "test",
      acceso: cifrar(slug, r.access_token),
      renovacion: typeof r.refresh_token === "string" && r.refresh_token ? cifrar(slug, r.refresh_token) : "",
      vence: new Date(Date.now() + r.expires_in * 1000).toISOString(),
    };
  }
  // El permiso dura unos 180 días: se renueva cuando le quedan menos de 30.
  async function conexionMP(slug) {
    const actual = conexion(slug, leerRestaurante(slug), "mercadopago");
    if (!actual || !mpDisponible || !actual.renovacion || new Date(actual.vence) - Date.now() > 30 * 864e5) return actual;
    return conTurno("renovar:" + slug, async () => {
      const antes = conexion(slug, leerRestaurante(slug), "mercadopago");
      if (!antes || new Date(antes.vence) - Date.now() > 30 * 864e5 || (antes.reintentar || 0) > Date.now()) return antes;
      const r = await llamarApi(MP_API + "/oauth/token", {
        metodo: "POST",
        cuerpo: { client_id: MP.id, client_secret: MP.secreto, grant_type: "refresh_token", refresh_token: antes.renovacion },
      });
      const rest = leerRestaurante(slug);
      const ahora = conexion(slug, rest, "mercadopago");
      // Si mientras tanto lo desconectaron o cambió la cuenta, no se pisa.
      if (!ahora || ahora.acceso !== antes.acceso) return ahora;
      const nuevos = datosMP(slug, r);
      if (nuevos && nuevos.usuario === antes.usuario && nuevos.ambiente === antes.ambiente) {
        if (!nuevos.renovacion) nuevos.renovacion = rest.mercadopago.renovacion;
        rest.mercadopago = { ...rest.mercadopago, ...nuevos };
        delete rest.mercadopago.reintentar;
      } else {
        rest.mercadopago.reintentar = Date.now() + 36e5; // sigue sirviendo el actual
      }
      guardarRestaurante(slug, rest);
      return conexion(slug, rest, "mercadopago");
    });
  }
  const conexionActual = (slug, sistema) =>
    (sistema === "mercadopago" ? conexionMP(slug) : Promise.resolve(conexion(slug, leerRestaurante(slug), sistema)));
  function cuentaDe(sistema, con) {
    if (sistema === "bold") return sha256(con.llave).slice(0, 24);
    if (sistema === "placetopay") return sha256(con.servidor + "|" + con.login).slice(0, 24);
    if (sistema === "payu") return sha256(`payu|${con.comercio}|${con.cuenta}|${con.apiLogin}`).slice(0, 24);
    if (sistema === "openpay") return sha256(`openpay|${con.comercio}|${con.llave}`).slice(0, 24);
    if (sistema === "redeban") return sha256(`redeban|${con.codigo}|${con.llave}`).slice(0, 24);
    return con.usuario;
  }

  // Crea el cobro en la cuenta del restaurante. Devuelve { cobro, url } o null.
  async function crearCobro(sistema, con, orden, referencia, vence, volver, cliente) {
    if (sistema === "payu") {
      // WebCheckout: el navegador envía un formulario firmado. El impuesto va en 0
      // (si no se envía, PayU le suma el 19 %). La firma no deja ver la llave.
      const valor = String(orden.total);
      return {
        cobro: referencia,
        formulario: {
          accion: PAYU[con.ambiente].pagar,
          campos: {
            merchantId: con.comercio, accountId: con.cuenta, description: `Pedido ${orden.numero}`, referenceCode: referencia,
            amount: valor, tax: "0", taxReturnBase: "0", currency: "COP", algorithmSignature: "SHA256",
            signature: sha256([con.apiKey, con.comercio, referencia, valor, "COP"].join("~")),
            test: con.ambiente === "test" ? "1" : "0", responseUrl: volver,
          },
        },
      };
    }
    if (sistema === "openpay") {
      const r = await llamarApi(`${OPENPAY[con.ambiente]}/v1/${con.comercio}/charges`, {
        metodo: "POST", autorizacion: authOpenpay(con),
        cuerpo: {
          method: "card", amount: orden.total, currency: "COP", description: `Pedido ${orden.numero}`, order_id: referencia,
          confirm: "false", send_email: "false", redirect_url: volver,
          customer: { name: String(orden.nombre || "Cliente").slice(0, 60) },
        },
      });
      const cobro = r && typeof r.id === "string" ? r.id : "";
      const url = paginaOficial(r && r.payment_method && r.payment_method.url, ["openpay.co"]);
      if (!/^[A-Za-z0-9]{1,60}$/.test(cobro) || !url || r.order_id !== referencia || Number(r.amount) !== orden.total
        || (r.currency && r.currency !== "COP")) return null;
      return { cobro, url };
    }
    if (sistema === "redeban") {
      const r = await llamarApi(`${REDEBAN[con.ambiente]}/linktopay/init_order/`, {
        metodo: "POST", encabezados: { "Auth-Token": tokenRedeban(con) },
        cuerpo: {
          // El comprobante le llega al restaurante: Tapin no pide el correo del cliente.
          user: { id: orden.id, email: con.correo, name: String(orden.nombre || "Cliente").slice(0, 100), last_name: "Cliente" },
          order: { dev_reference: referencia, description: `Pedido ${orden.numero}`, amount: orden.total, installments_type: 0, vat: 0, currency: "COP" },
          configuration: {
            partial_payment: false, expiration_time: Math.max(60, Math.round((vence - Date.now()) / 1000)),
            success_url: volver, failure_url: volver, pending_url: volver, review_url: volver,
          },
        },
      });
      const x = r && r.success === true && r.data;
      const o = x && x.order;
      const url = paginaOficial(x && x.payment && x.payment.payment_url, ["globalpay.com.co"]);
      if (!o || !url || typeof o.id !== "string" || !/^[\w-]{1,60}$/.test(o.id) || o.dev_reference !== referencia
        || Number(o.amount) !== orden.total || (o.currency && o.currency !== "COP")) return null;
      return { cobro: o.id, url };
    }
    if (sistema === "placetopay") {
      const r = await llamarApi(con.servidor + "/api/session", {
        metodo: "POST",
        cuerpo: {
          locale: "es_CO", auth: autenticacionP2P(con),
          payment: { reference: referencia, description: `Pedido ${orden.numero}`, amount: { currency: "COP", total: orden.total }, allowPartial: false },
          expiration: new Date(vence - 5 * 36e5).toISOString().replace(/\.\d+Z$/, "-05:00"),
          returnUrl: volver,
          ipAddress: cliente.ip, userAgent: cliente.navegador, // PlacetoPay los exige
        },
      });
      const cobro = r && r.status && r.status.status === "OK" ? String(r.requestId) : "";
      const url = paginaOficial(r && r.processUrl, ["placetopay.com"]);
      return /^[1-9]\d{0,19}$/.test(cobro) && url && servidorP2P(url) ? { cobro, url } : null;
    }
    if (sistema === "bold") {
      const r = await llamarApi(BOLD_API, {
        metodo: "POST", autorizacion: "x-api-key " + con.llave,
        cuerpo: {
          amount_type: "CLOSE", amount: { currency: "COP", total_amount: orden.total, tip_amount: 0 },
          reference: referencia, description: `Pedido ${orden.numero}`,
          expiration_date: vence * 1e6, // nanosegundos, como en sus ejemplos de código
          ...(volver.startsWith("https://") ? { callback_url: volver } : {}),
        },
      });
      const cobro = r && r.payload && r.payload.payment_link;
      const url = paginaOficial(r && r.payload && r.payload.url, ["checkout.bold.co"]);
      if (!/^LNK_[A-Za-z0-9]{1,60}$/.test(cobro || "") || !url) return null;
      // Se vuelve a leer: confirma el monto y si es de prueba o de dinero real.
      return (await estadoBold(con, { cobro, referencia, ambiente: con.ambiente }, orden.total)) ? { cobro, url } : null;
    }
    const r = await llamarApi(MP_API + "/checkout/preferences", {
      metodo: "POST", autorizacion: "Bearer " + con.acceso,
      cuerpo: {
        items: [{ id: orden.id, title: `Pedido ${orden.numero}`, quantity: 1, currency_id: "COP", unit_price: orden.total }],
        external_reference: referencia,
        back_urls: { success: volver, pending: volver, failure: volver },
        ...(volver.startsWith("https://") ? { auto_return: "approved" } : {}),
        payment_methods: { excluded_payment_types: [{ id: "ticket" }] }, // sin pagos en efectivo que tardan días
        expires: true,
        expiration_date_to: new Date(vence - 5 * 36e5).toISOString().replace("Z", "-05:00"),
      },
    });
    if (!r || typeof r.id !== "string" || r.external_reference !== referencia || String(r.collector_id) !== con.usuario) return null;
    const url = paginaOficial(con.ambiente === "test" ? r.sandbox_init_point : r.init_point, ["mercadopago.com", "mercadopago.com.co"]);
    return url ? { cobro: r.id.slice(0, 120), url } : null;
  }

  async function estadoBold(con, intento, total) {
    const r = await llamarApi(`${BOLD_API}/${intento.cobro}`, { autorizacion: "x-api-key " + con.llave });
    const x = r && r.payload && typeof r.payload === "object" ? r.payload : r;
    if (!x) return null;
    if (x.id !== intento.cobro || x.reference !== intento.referencia || x.total !== total || x.amount_type !== "CLOSE"
      || x.is_sandbox !== (intento.ambiente === "test")) {
      console.error("[pagos] la respuesta de Bold no coincide con el pedido: no se aplicó");
      return null;
    }
    return x;
  }

  // Le pregunta al sistema de pago. null = "no sabemos".
  // fin = este cobro ya no se puede pagar, así que se puede crear otro.
  async function consultarCobro(con, intento, total) {
    const vencido = Date.now() > new Date(intento.vence).getTime() + 2 * 60 * 1000;
    const sinVencer = Date.now() < new Date(intento.vence).getTime() + HORAS_SIN_VENCER * 36e5;
    if (SOLO_AVISOS.includes(intento.sistema)) return null;
    if (intento.sistema === "payu") return consultarPayU(con, intento, total, sinVencer);
    if (intento.sistema === "openpay") return consultarOpenpay(con, intento, total, sinVencer);
    if (intento.sistema === "placetopay") return consultarP2P(con, intento, total, vencido);
    if (intento.sistema === "bold") {
      const x = await estadoBold(con, intento, total);
      if (!x) return null;
      return {
        txs: x.status === "PAID" ? [{ id: typeof x.transaction_id === "string" && x.transaction_id ? x.transaction_id : intento.cobro, status: "APPROVED" }] : [],
        pendiente: x.status === "PROCESSING",
        // Un enlace rechazado quizá se pueda volver a pagar: se espera a que venza.
        fin: x.status === "EXPIRED" || (vencido && ["REJECTED", "CANCELLED"].includes(x.status)),
      };
    }
    const busqueda = new URLSearchParams({
      external_reference: intento.referencia, sort: "date_created", criteria: "desc",
      range: "date_created", begin_date: "NOW-30DAYS", end_date: "NOW",
    });
    const r = await llamarApi(`${MP_API}/v1/payments/search?${busqueda}`, { autorizacion: "Bearer " + con.acceso });
    const x = Array.isArray(r) ? r[0] : r; // la documentación muestra las dos formas
    if (!x || !Array.isArray(x.results)) return null;
    const txs = [];
    let pendiente = false;
    for (const pago of x.results) {
      // La búsqueda puede incluir compras hechas por esta cuenta: deben ser cobros.
      if (!pago || pago.external_reference !== intento.referencia || String(pago.collector_id) !== con.usuario) continue;
      if (Number(pago.transaction_amount) !== total || pago.currency_id !== "COP"
        || (typeof pago.live_mode === "boolean" && pago.live_mode !== (intento.ambiente === "prod"))) {
        console.error("[pagos] un pago de Mercado Pago no coincide con el pedido: no se aplicó");
        pendiente = true; // podría haber dinero de por medio: no se ofrece otro cobro
        continue;
      }
      const devuelto = Number(pago.transaction_amount_refunded) >= total;
      if (["refunded", "charged_back"].includes(pago.status) || (pago.status === "approved" && devuelto)) txs.push({ id: String(pago.id), status: "VOIDED" });
      else if (pago.status === "approved") txs.push({ id: String(pago.id), status: "APPROVED" });
      else if (!["rejected", "cancelled"].includes(pago.status)) pendiente = true;
    }
    return { txs, pendiente, fin: vencido && !pendiente };
  }

  // Cuánto esperar entre consultas, o null si ya no hace falta consultar.
  function esperaConsulta(i) {
    if (!i.sistema || SOLO_AVISOS.includes(i.sistema) || i.estado === "EXPIRED") return null;
    const edad = Date.now() - new Date(i.vence).getTime();
    if (edad > 24 * 36e5 || (["APPROVED", "VOIDED"].includes(i.estado) && edad > 36e5)) return null;
    if (["APPROVED", "VOIDED"].includes(i.estado)) return 60 * 1000; // por si pagan dos veces
    return edad < 5 * 60 * 1000 ? 6000 : edad < 2 * 36e5 ? 60 * 1000 : 10 * 60 * 1000;
  }
  const ultimaConsulta = new Map();
  // Consulta un intento y aplica el resultado. true = se pudo consultar.
  async function revisarIntento(slug, ordenId, referencia) {
    return conTurno(`revisar:${slug}:${referencia}`, async () => {
      const buscar = () => {
        const comandas = leerComandas(slug);
        const orden = cobrables(comandas).find((o) => o.id === ordenId);
        const intento = orden && (orden.intentosPago || []).find((i) => i.referencia === referencia);
        return intento ? { comandas, orden, intento } : null;
      };
      const antes = buscar();
      if (!antes || !SISTEMAS[antes.intento.sistema]) return false;
      ultimaConsulta.set(`${slug}:${referencia}`, Date.now());
      const con = await conexionActual(slug, antes.intento.sistema);
      // Solo sirve la misma cuenta que creó el cobro.
      if (!con || cuentaDe(antes.intento.sistema, con) !== antes.intento.cuenta) return false;
      const r = await consultarCobro(con, antes.intento, antes.orden.total);
      if (!r) return false;

      // Se lee otra vez DESPUÉS de consultar y se guarda sin más esperas, para
      // no pisar lo que haya cambiado la cocina mientras tanto.
      const d = buscar();
      if (!d) return false;
      const antesTexto = JSON.stringify(d.orden);
      for (const tx of r.txs) {
        if (!/^[\w-]{1,80}$/.test(tx.id)) continue;
        tx.id = `${d.intento.sistema}-${tx.id}`.slice(0, 80);
        const deOtro = cobrables(d.comandas).some((o) => o !== d.orden && (o.transacciones || []).some((x) => x.id === tx.id));
        if (!deOtro) aplicarTransaccion(d.orden, d.intento, tx);
      }
      if (!["APPROVED", "VOIDED"].includes(d.intento.estado)) {
        d.intento.estado = r.pendiente ? "PENDING" : r.fin ? "EXPIRED" : "";
      }
      if (JSON.stringify(d.orden) !== antesTexto) {
        d.orden.actualizadaEl = new Date().toISOString();
        trasCobro(d.comandas, d.orden);
        guardarComandas(slug, d.comandas);
      }
      return true;
    });
  }
  // Revisa en segundo plano lo que haga falta, sin hacer esperar a nadie.
  let consultando = 0;
  function revisarPendientes(slug, ordenes) {
    for (const o of ordenes) {
      for (const i of o.intentosPago || []) {
        const espera = esperaConsulta(i);
        const clave = `${slug}:${i.referencia}`;
        if (espera === null) { ultimaConsulta.delete(clave); continue; }
        if (consultando >= 6 || Date.now() - (ultimaConsulta.get(clave) || 0) < espera) continue;
        consultando++;
        ultimaConsulta.set(clave, Date.now());
        revisarIntento(slug, o.id, i.referencia)
          .catch((err) => console.error("[pagos] error revisando un pago:", err.message))
          .finally(() => { consultando--; });
      }
    }
  }
  // Aunque el cliente cierre la página y la cocina esté apagada.
  setInterval(() => {
    try {
      for (const slug of negociosConComandas) {
        const c = comandasDe(slug);
        revisarPendientes(slug, c ? cobrables(c) : []);
      }
    } catch (err) {
      console.error("[pagos] error en la revisión periódica:", err.message);
    }
  }, Number(process.env.PAGOS_REVISION_MS) || 30 * 1000).unref();
  const sha256 = (v) => crypto.createHash("sha256").update(v).digest("hex");
  const ultimoIntento = (o) => (o.intentosPago || [])[(o.intentosPago || []).length - 1];
  // "" = sin empezar, "iniciado" = falta la confirmación, "fallo" = no pasó
  function estadoPago(o) {
    const i = ultimoIntento(o);
    if (!i || i.estado === "APPROVED") return "";
    return !i.estado || i.estado === "PENDING" ? "iniciado" : "fallo";
  }
  // Solo https y un dominio normal: nada de javascript:, IP ni direcciones internas.
  function enlaceDeCobro(v) {
    try {
      const u = new URL(v);
      const ok = u.protocol === "https:" && !u.username && !u.password && !u.port
        && /^([a-z0-9-]+\.)+[a-z][a-z0-9-]+$/i.test(u.hostname) && !/\.(local|localhost|internal|test)$/i.test(u.hostname);
      return ok && u.href.length <= 500 ? u.href : "";
    } catch {
      return "";
    }
  }
  // Antes se guardaba una sola cuenta (rest.transferencia): se sigue leyendo.
  const cuentasTransferencia = (rest) =>
    rest.transferencias || (rest.transferencia ? [{ id: "anterior", ...rest.transferencia }] : []);
  // Datos para un pago que Tapin no puede confirmar, o null si no aplica.
  function comoPagar(rest, o) {
    if (o.pagado || o.devolver || o.estado === "cancelado" || (o.cuentaId && !esParte(o))) return null;
    if (o.pago === ENLACE && rest.enlaceCobro) {
      return { tipo: "enlace", ...rest.enlaceCobro, dominio: new URL(rest.enlaceCobro.url).hostname };
    }
    const cuentas = cuentasTransferencia(rest).map(({ medio, numero, titular }) => ({ medio, numero, titular }));
    if (o.pago === "Transferencia" && cuentas.length) return { tipo: "transferencia", cuentas };
    return null;
  }
  function puedePagarEnLinea(slug, rest, o) {
    const i = ultimoIntento(o);
    // Si ya tiene otros datos para pagar, no se ofrece otro cobro: evita pagos dobles.
    // Un pedido que está en una cuenta se paga con sus partes, no por separado.
    return !comoPagar(rest, o) && !o.pagado && !o.devolver && !o.pagoPrueba && o.estado !== "cancelado" && o.total > 0
      && !(o.cuentaId && !esParte(o)) && !(i && i.estado === "PENDING") && cobraEnLinea(slug, rest);
  }
  // Las partes de una cuenta tienen su número de parte (k); los pedidos no.
  const esParte = (x) => !!(x && x.k && x.cuentaId);

  // ---------- La cuenta de la mesa: toda junta o por partes ----------
  // Una cuenta junta pedidos sin pagar y se divide en partes. Cada parte se cobra
  // como un pedido (mismos sistemas de pago, mismas revisiones) y, cuando todas
  // están pagadas, los pedidos quedan pagados. Los montos los calcula el servidor.
  const cuentasDe = (c) => (c.cuentas = c.cuentas || []);
  const partesDe = (c) => (c.partes = c.partes || []);
  // Todo lo que se puede cobrar en línea: pedidos y partes de cuentas.
  const cobrables = (c) => [...c.ordenes, ...(c.partes || [])];
  const partesDeCuenta = (c, cu) => (c.partes || []).filter((p) => p.cuentaId === cu.id && p.estado !== "cancelado");
  // Hay un pago abierto que todavía se puede completar.
  function pagoEnCurso(x) {
    const i = ultimoIntento(x);
    return !!i && (!i.estado || i.estado === "PENDING") && Date.now() < Date.parse(i.vence) + 10 * 60 * 1000;
  }
  // Con dinero (o un pago abierto) en alguna parte, la cuenta ya no se puede rehacer.
  const cuentaTocada = (c, cu) => partesDeCuenta(c, cu).some((p) => p.pagado || p.pagoPrueba || p.devolver || pagoEnCurso(p));
  // Lo mismo que ve el cliente: partes de $100 redondeadas hacia arriba; la última paga lo que falta.
  function repartir(monto, n) {
    const cada = Math.ceil(monto / n / 100) * 100;
    const ultimo = monto - cada * (n - 1);
    if (ultimo <= 0) return { cada: Math.floor(monto / n), ultimo: monto - Math.floor(monto / n) * (n - 1) };
    return { cada, ultimo };
  }
  // Reparte "extra" según el peso de cada uno; lo que sobra del redondeo va al último.
  function proporcional(extra, pesos) {
    const suma = pesos.reduce((s, x) => s + x, 0);
    if (!extra || !suma) return pesos.map(() => 0);
    const partes = pesos.map((x) => Math.floor((extra * x) / suma));
    partes[partes.length - 1] += extra - partes.reduce((s, x) => s + x, 0);
    return partes;
  }
  // Un pedido puede entrar a una cuenta para pagarse en línea.
  const cuentable = (slug, rest, o) => !o.cuentaId && !o.pagado && !o.devolver && !o.pagoPrueba && o.estado !== "cancelado"
    && o.total > 0 && !comoPagar(rest, o) && !pagoEnCurso(o) && cobraEnLinea(slug, rest);
  // Deja la cuenta sin efecto (solo si no tiene dinero): sus pedidos vuelven a estar libres.
  function anularCuenta(comandas, cu) {
    cu.estado = "anulada";
    for (const p of partesDe(comandas)) if (p.cuentaId === cu.id) p.estado = "cancelado";
    for (const o of comandas.ordenes) if (o.cuentaId === cu.id) delete o.cuentaId;
  }
  // Pone los pedidos como pagados cuando todas las partes lo están (y al revés si
  // se anula el pago de una parte). La propina de la cuenta se reparte entre ellos.
  function liquidarCuenta(comandas, cu) {
    if (!cu || cu.estado === "anulada") return;
    const partes = partesDeCuenta(comandas, cu);
    const ordenes = comandas.ordenes.filter((o) => o.cuentaId === cu.id);
    const pagada = partes.length > 0 && partes.every((p) => p.pagado);
    const ahora = new Date().toISOString();
    if (pagada && cu.estado !== "pagada") {
      cu.estado = "pagada";
      cu.pagadaEl = ahora;
      const vivos = ordenes.filter((o) => o.estado !== "cancelado" && !o.pagado);
      const propinas = proporcional(cu.propina || 0, vivos.map((o) => o.total));
      for (const o of ordenes) {
        if (o.estado === "cancelado" || o.pagado) {
          // Se cobró en la cuenta, pero se canceló o ya se había pagado aparte: se devuelve.
          o.devolver = (o.devolver || 0) + o.total;
          o.devolverEn = POR_PARTES;
        } else {
          const s = propinas[vivos.indexOf(o)];
          if (s) Object.assign(o, { subtotal: o.subtotal || o.total, propina: (o.propina || 0) + s, total: o.total + s, propinaCuenta: s });
          Object.assign(o, { pagado: true, pagadoCon: POR_PARTES, pagoCuenta: cu.id });
          delete o.pagoAnulado;
        }
        o.actualizadaEl = ahora;
      }
    } else if (!pagada && cu.estado === "pagada") {
      // Se anuló el pago de una parte: los pedidos vuelven a quedar por cobrar.
      cu.estado = "abierta";
      for (const o of ordenes) {
        if (o.pagoCuenta !== cu.id) continue;
        if (o.propinaCuenta) {
          o.total -= o.propinaCuenta;
          o.propina -= o.propinaCuenta;
          if (!o.propina) { delete o.propina; delete o.subtotal; }
          delete o.propinaCuenta;
        }
        Object.assign(o, { pagado: false, pagoAnulado: true });
        delete o.pagoCuenta;
        delete o.pagadoCon;
        o.actualizadaEl = ahora;
      }
    }
    // Pagos de prueba: nunca cuentan como dinero, pero se ve que la cuenta quedó cubierta.
    if (!pagada && partes.length && partes.every((p) => p.pagado || p.pagoPrueba)) {
      for (const o of ordenes) o.pagoPrueba = true;
    }
  }
  // Después de cobrar algo: si es una parte, revisa su cuenta.
  function trasCobro(comandas, x) {
    if (esParte(x)) liquidarCuenta(comandas, cuentasDe(comandas).find((cu) => cu.id === x.cuentaId));
  }
  const parteParaCliente = (slug, rest, p) => ({
    id: p.id, k: p.k, n: p.n, total: p.total, pagado: !!p.pagado, prueba: !!p.pagoPrueba, devolver: p.devolver || 0,
    enLinea: !!p.pagoTx, pagoEstado: estadoPago(p), pagable: puedePagarEnLinea(slug, rest, p), items: p.items || null,
  });
  function cuentaPublica(slug, rest, comandas, id) {
    const cu = id && cuentasDe(comandas).find((x) => x.id === id);
    if (!cu || cu.estado === "anulada") return null;
    const partes = partesDeCuenta(comandas, cu);
    return {
      id: cu.id, estado: cu.estado, subtotal: cu.subtotal, propina: cu.propina || 0, total: cu.total, n: partes.length,
      pagadas: partes.filter((p) => p.pagado).length,
      falta: partes.filter((p) => !p.pagado).reduce((s, p) => s + p.total, 0),
      cambiable: cu.estado === "abierta" && !cuentaTocada(comandas, cu),
      partes: partes.map((p) => parteParaCliente(slug, rest, p)),
    };
  }
  // Para la cocina, los meseros y el dueño: cómo va la cuenta de un pedido.
  function cuentaParaEquipo(comandas, o) {
    const cu = o.cuentaId && cuentasDe(comandas).find((x) => x.id === o.cuentaId);
    if (!cu || cu.estado === "anulada") return null;
    const partes = partesDeCuenta(comandas, cu);
    const deLaCuenta = comandas.ordenes.filter((x) => x.cuentaId === cu.id);
    return {
      id: cu.id, estado: cu.estado, total: cu.total, propina: cu.propina || 0, n: partes.length,
      pagadas: partes.filter((p) => p.pagado).length,
      falta: partes.filter((p) => !p.pagado).reduce((s, p) => s + p.total, 0),
      tocada: cuentaTocada(comandas, cu),
      // Los botones de cobrar partes van en un solo pedido de la cuenta.
      principal: deLaCuenta.length ? deLaCuenta[0].id === o.id : true,
      pedidos: deLaCuenta.map((x) => x.numero),
      partes: partes.map((p) => ({
        id: p.id, k: p.k, n: p.n, total: p.total, pagado: !!p.pagado, prueba: !!p.pagoPrueba,
        enLinea: !!p.pagoTx, pagoEstado: estadoPago(p), pagoCon: nombreSistema(ultimoIntento(p)),
      })),
    };
  }
  // Partes con dinero por devolver (su cuenta se anuló o se pagó dos veces):
  // la cocina y el dueño las ven como un pedido más que hay que devolver.
  const partesPorDevolver = (comandas) => (comandas.partes || []).filter((p) => p.devolver).map((p) => ({
    id: p.id, numero: p.numero, nombre: "Parte " + p.k + " de " + p.n + " de una cuenta", mesa: p.mesa, mesaCodigo: p.mesaCodigo,
    estado: "cancelado", items: [], total: p.total, pagado: !!p.pagado, devolver: p.devolver, devolverEn: p.devolverEn,
    devolverTx: p.devolverTx, pagoTx: p.pagoTx, creadaEl: p.creadaEl, actualizadaEl: p.actualizadaEl, esParte: true,
  }));

  const ESTILO = `
    ${ESTILO_BASE}
    :root{--r-fondo:${MARCA.crema};--r-caja:#fff;--r-texto:${MARCA.texto};--r-suave:${MARCA.textoSuave};--r-borde:${MARCA.borde};--r-tenue:${MARCA.verdeClaro};}
    html.tapin-dark{--r-fondo:#071f16;--r-caja:#1b5139;--r-texto:#f4faf6;--r-suave:#c2d1c7;--r-borde:#5c8a70;--r-tenue:#0f3525;}
    body{background:var(--r-fondo);color:var(--r-texto);}
    body #tapin-theme-toggle{position:absolute;top:12px;bottom:auto;right:12px;width:40px;height:40px;font-size:17px;}
    .topbar{padding-right:68px;}
    [hidden]{display:none!important;}
    .r-caja{background:var(--r-caja);border:1px solid var(--r-borde);border-radius:14px;padding:16px;margin-bottom:12px;}
    .r-suave{color:var(--r-suave);font-size:.88rem;}
    .r-fila{display:flex;gap:10px;align-items:center;justify-content:space-between;}
    .r-btn{background:${MARCA.verdeOscuro};color:#fff;border:1px solid ${MARCA.verdeOscuro};border-radius:10px;padding:11px 16px;min-height:44px;font-weight:700;font-size:.92rem;cursor:pointer;}
    .r-btn:disabled{opacity:.55;cursor:default;}
    .r-btn.claro{background:var(--r-caja);color:var(--r-texto);border-color:var(--r-borde);}
    .r-btn.rojo{background:var(--r-caja);color:${MARCA.rojo};border-color:${MARCA.rojo};}
    html.tapin-dark .r-btn.rojo{color:#ffb4a9;border-color:#ffb4a9;}
    .r-campo{width:100%;padding:11px 13px;border:1px solid var(--r-borde);border-radius:10px;font:inherit;font-size:1rem;margin:4px 0 12px;background:var(--r-caja);color:var(--r-texto);}
    .r-error{background:#fdecea;color:#8a1c10;border-radius:10px;padding:12px;margin:10px 0;font-weight:600;}
    .eq-pin-ver{font-size:2rem;font-weight:800;letter-spacing:.25em;background:${MARCA.oroClaro};color:${MARCA.texto};border-radius:12px;padding:10px 16px;display:inline-block;margin:8px 0;}
    .eq-fila{display:flex;justify-content:space-between;align-items:center;gap:12px;border-top:1px solid var(--r-borde);padding:10px 0;}
    .eq-fila span{display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere;}
    .eq-fila small,.eq-actividad small{color:var(--r-suave);}
    .eq-actividad{list-style:none;padding:0;margin:8px 0 0;max-height:360px;overflow:auto;}
    .eq-actividad li{border-top:1px solid var(--r-borde);padding:7px 0;overflow-wrap:anywhere;}
  `;

  function pagina(titulo, estilos, cuerpo) {
    return `<!doctype html>
<html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700;800&family=Playfair+Display:wght@600;700&display=swap" rel="stylesheet"><title>${escaparHtml(titulo)}</title>
<style>${ESTILO}${estilos}</style></head><body>${cuerpo}</body></html>`;
  }
  function paginaMensaje(res, codigo, titulo, detalle) {
    res.status(codigo).send(pagina(titulo, "", `
      <div class="content" style="max-width:460px;text-align:center;">
        <h1 class="titulo-pagina">${escaparHtmlBase(titulo)}</h1>
        <p class="r-suave">${escaparHtmlBase(detalle)}</p>
      </div>`));
  }

  // ---------- Palabras según el tipo de negocio ----------
  // Tipo del negocio de esta dirección ("restaurante" si no tiene).
  function tipoDeRuta(req) {
    if (req.path === "/demo-menu") return vocabulario.tipoValido(String(req.query.tipo || ""));
    const m = req.path.match(/^\/(?:mesa|menu|cocina|mesero|equipo|salida|asistente)\/([^/]+)/) || req.path.match(/^\/mi-panel\/([^/]+)\/restaurante(?:\/|$)/);
    if (!m) return "restaurante";
    let slug = m[1];
    try { slug = decodeURIComponent(slug); } catch (_) { return "restaurante"; }
    const r = propio(todosRestaurantes(), slug);
    return vocabulario.tipoValido(r && r.tipoLocal);
  }
  // Toda respuesta pasa por aquí: se cambian las palabras (solo en páginas de
  // un negocio que no es restaurante) y siempre se quitan las marcas DATO.
  app.use((req, res, next) => {
    const enviar = res.send.bind(res);
    res.send = (x) => {
      if (typeof x === "string") {
        if (/^\s*<!doctype html/i.test(x)) {
          let tipo = "restaurante";
          try { tipo = tipoDeRuta(req); } catch (_) { /* sin cambio de palabras */ }
          if (tipo !== "restaurante") x = vocabulario.cambiarPagina(x, tipo);
        }
        x = vocabulario.quitarMarcas(x);
      }
      return enviar(x);
    };
    next();
  });

  // Nada de esto debe quedar en caché, y las claves de los enlaces no deben
  // salir en el encabezado Referer.
  app.use(["/menu", "/mesa", "/cocina", "/mesero", "/equipo", "/mi-panel/:slug/restaurante"], (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });

  // ==================== CLIENTE ====================
  function buscarMesa(req) {
    const negocio = obtenerNegocio(req.params.slug);
    if (!negocio) return null;
    const rest = leerRestaurante(req.params.slug);
    // Prueba terminada sin tarjeta: el menú no se muestra ni recibe pedidos.
    if ((estadoPrueba(req.params.slug, rest) || {}).vencida) rest.habilitado = false;
    if (req.params.codigo === GENERAL) {
      return { negocio, rest, mesa: { codigo: GENERAL, nombre: "Menú" }, general: rest.general || "menu" };
    }
    const mesa = rest.mesas.find((m) => m.codigo === req.params.codigo);
    return mesa ? { negocio, rest, mesa } : null;
  }
  const recibePedidos = (ctx) =>
    ctx.rest.habilitado && ctx.rest.activo && (!ctx.general || ctx.general === "pedir");
  // Con el enlace general, la mesa la dice el cliente: tiene que existir.
  function nombreDeMesa(ctx, elegida) {
    if (!ctx.general) return ctx.mesa.nombre;
    return ctx.rest.mesas.some((x) => x.nombre === elegida) ? elegida : null;
  }
  // Todo el local suele compartir una IP, y con el enlace general también la
  // misma ruta: con el límite por mesa se bloquearía un restaurante lleno.
  function limitePorEnlace(porMesa, general) {
    const a = limitarIntentos(porMesa, 10);
    const b = limitarIntentos(general, 10);
    return (req, res, next) => (req.params.codigo === GENERAL ? b : a)(req, res, next);
  }

  // Dirección corta y estable: es la que se pone en un QR que ya existe.
  app.get("/menu/:slug", (req, res) => {
    res.redirect(302, `/mesa/${encodeURIComponent(req.params.slug)}/${GENERAL}`);
  });

  // ---------- Placas "Pide aquí" ----------
  // Todas las placas se imprimen iguales; cada una lleva un código propio
  // (QR + chip) que apunta a /p/CODIGO. El dueño la conecta desde su panel a
  // una mesa, habitación o caja. Las tarjetas de reseñas (/r/) no se tocan.
  const PLACAS_FILE = path.join(DATA_DIR, "placas.json");
  const leerPlacas = () => leerJson(PLACAS_FILE);
  const guardarPlacas = (p) => guardarJson(PLACAS_FILE, p);
  const LETRAS_PLACA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin 0/O/1/I
  // Acepta el código o la dirección completa del QR ("…/p/ABC2345").
  function codigoDePlaca(txt) {
    const s = String(txt || "").trim().toUpperCase();
    const m = s.match(/\/P\/([A-Z0-9]+)/);
    const c = (m ? m[1] : s).replace(/[^A-Z0-9]/g, "");
    return /^[A-Z0-9]{5,10}$/.test(c) ? c : "";
  }
  function placasDe(slug) {
    return Object.entries(leerPlacas()).filter(([, p]) => p.slug === slug).map(([codigo, p]) => ({ codigo, ...p }));
  }

  // Solo cuenta los códigos que NO existen: quien toca placas de verdad nunca se
  // bloquea, y quien prueba códigos en serie sí.
  const placasFalladas = new Map();
  function muchasPlacasFalladas(ip, sumar) {
    const ahora = Date.now();
    if (placasFalladas.size > 5000) for (const [k, f] of placasFalladas) if (f.hasta < ahora) placasFalladas.delete(k);
    const f = placasFalladas.get(ip);
    const vigente = f && f.hasta > ahora ? f : { n: 0, hasta: ahora + 15 * 60 * 1000 };
    if (sumar) placasFalladas.set(ip, { ...vigente, n: vigente.n + 1 });
    return vigente.n >= 20;
  }

  app.get("/p/:codigo", limitarIntentos(60, 10), (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const codigo = codigoDePlaca(req.params.codigo);
    const placa = codigo && leerPlacas()[codigo];
    // La placa que existe abre siempre, aunque esa conexión (el wifi de un centro
    // comercial, por ejemplo) tenga fallos de otra persona.
    if (!placa && muchasPlacasFalladas(req.ip, true)) return paginaMensaje(res, 429, "Demasiados intentos", "Espera unos minutos y vuelve a intentarlo.");
    if (!placa) return paginaMensaje(res, 404, "Esta placa no existe", "Revisa que el código esté completo o pide ayuda en el lugar.");
    if (placa.slug && placa.mesa && obtenerNegocio(placa.slug)) {
      const rest = leerRestaurante(placa.slug);
      if (rest.mesas.some((m) => m.codigo === placa.mesa)) {
        return res.redirect(302, `/mesa/${encodeURIComponent(placa.slug)}/${placa.mesa}`);
      }
    }
    if (placa.slug) return paginaMensaje(res, 404, "Esta placa todavía no tiene lugar", "Pide ayuda en el lugar. Si eres el dueño, conéctala a un lugar desde tu panel de Tapin.");
    res.status(404).send(pagina("Placa sin conectar", ".codigo-placa{font:800 2.4rem/1 'DM Sans',sans-serif;letter-spacing:.12em;margin:18px 0;}", `
      <div class="content" style="max-width:460px;text-align:center;">
        <h1 class="titulo-pagina">Esta placa todavía no está conectada</h1>
        <p class="r-suave">Si eres cliente, pide ayuda en el lugar.</p>
        <p class="r-suave"><b>Si eres el dueño:</b> entra a tu panel de Tapin, ve a la sección de los <b>QR</b> y escribe este código en <b>Conectar una placa</b>:</p>
        <div class="codigo-placa">${escaparHtmlBase(codigo)}</div>
        <a class="r-btn" href="/entrar">Entrar a mi panel</a>
      </div>`));
  });

  // Administrador de Tapin: crea códigos para mandar a imprimir.
  app.get("/admin/placas", (req, res) => {
    if (!adminSesionValida(req)) return paginaMensaje(res, 401, "No autorizado", "Entra primero como administrador.");
    res.setHeader("Cache-Control", "no-store");
    const origen = `${req.protocol}://${req.get("host")}`;
    const todas = Object.entries(leerPlacas()).sort((a, b) => String(b[1].creado).localeCompare(String(a[1].creado)));
    const nuevas = String(req.query.nuevas || "").split(",").filter(Boolean);
    const filas = todas.map(([c, p]) => {
      const n = p.slug ? obtenerNegocio(p.slug) : null;
      const donde = !p.slug ? "Sin conectar" : `${n ? n.nombre : p.slug}${p.mesa ? "" : " (sin lugar)"}`;
      return `<tr><td><b>${escaparHtmlBase(c)}</b></td><td>${escaparHtmlBase(donde)}</td><td><code>${escaparHtmlBase(origen + "/p/" + c)}</code></td></tr>`;
    }).join("");
    res.send(pagina("Placas Pide aquí", "table{width:100%;border-collapse:collapse;background:#fff}td,th{padding:8px 10px;border-bottom:1px solid #e3e3dc;text-align:left;font-size:.85rem}textarea{width:100%;height:160px;font:13px monospace}", `
      <div class="content">
        <h1 class="titulo-pagina">Placas "Pide aquí"</h1>
        <p class="r-suave">Cada código va en el QR y en el chip de una placa. El dueño la conecta a su mesa, habitación o caja desde su panel.</p>
        <form class="r-caja" method="POST" action="/admin/placas/generar">
          <label>¿Cuántos códigos nuevos?<input class="r-campo" type="number" name="cantidad" value="20" min="1" max="500"></label>
          <button type="submit" class="r-btn">Crear códigos</button>
        </form>
        ${nuevas.length ? `<div class="r-caja"><p><b>${nuevas.length} códigos nuevos.</b> Copia estas direcciones para la imprenta (una por placa):</p>
          <textarea readonly>${nuevas.map((c) => escaparHtmlBase(origen + "/p/" + c)).join("\n")}</textarea></div>` : ""}
        <table><tr><th>Código</th><th>Negocio</th><th>Dirección</th></tr>${filas || "<tr><td colspan='3'>Todavía no hay placas.</td></tr>"}</table>
      </div>`));
  });

  app.post("/admin/placas/generar", limitarIntentos(20, 15), (req, res) => {
    if (!adminSesionValida(req)) return paginaMensaje(res, 401, "No autorizado", "Entra primero como administrador.");
    const cantidad = Math.min(500, Math.max(1, parseInt((req.body || {}).cantidad, 10) || 1));
    const placas = leerPlacas();
    const nuevas = [];
    while (nuevas.length < cantidad) {
      let c = "";
      for (let i = 0; i < 7; i++) c += LETRAS_PLACA[crypto.randomInt(LETRAS_PLACA.length)];
      if (placas[c]) continue;
      placas[c] = { creado: ahoraIso() };
      nuevas.push(c);
    }
    guardarPlacas(placas);
    res.redirect(303, "/admin/placas?nuevas=" + nuevas.join(","));
  });

  const esTienda = (rest) => vocabulario.tipoValido(rest.tipoLocal) === "tienda";
  // Lo que el cliente puede ver de su comanda.
  function comandaPublica(slug, rest, o, comandas) {
    return {
      pago: o.pago, pagoCon: ultimoIntento(o) ? nombreSistema(ultimoIntento(o)) : SISTEMAS[sistemaActivo(slug, rest)] || "", enLinea: !!o.pagoTx, pagoEstado: estadoPago(o), prueba: !!o.pagoPrueba, devolver: o.devolver || 0,
      pagable: puedePagarEnLinea(slug, rest, o), comoPagar: comoPagar(rest, o),
      cuentable: cuentable(slug, rest, o), cuenta: comandas ? cuentaPublica(slug, rest, comandas, o.cuentaId) : null,
      id: o.id, numero: o.numero, estado: o.estado, pagado: o.pagado, total: o.total, propina: o.propina || 0,
      entrega: o.entrega, cobro: o.cobro, items: o.items.map((i) => ({ nombre: i.nombre, cantidad: i.cantidad, precio: i.precio })),
      // La factura electrónica que hizo el programa del negocio, para que el cliente la vea aquí.
      factura: o.factura ? { numero: o.factura.numero, enlace: o.factura.enlace || "" } : null,
      esperaFactura: facturacion.estadoFactura(o) === "pendiente" && Date.now() - Date.parse(o.creadaEl) < 6 * 36e5,
      correoFactura: !!(o.clienteFactura && o.clienteFactura.correo),
      puntos: panelPuntos ? panelPuntos.dePedido(slug, rest, o) : null,
      ...(esTienda(rest) ? { salida: salida.paraCliente(o) } : {}),
    };
  }

  // Formas de pago que ve el cliente. La vista previa del dueño usa las mismas,
  // para que vea lo que de verdad le aparecerá al cliente.
  function opcionesDePago(slug, rest) {
    const activo = sistemaActivo(slug, rest);
    return {
      ...(esTienda(rest) ? { rutaSalida: salida.rutaDe(slug) } : {}),
      plano: (inventario.activo(slug) && inventario.ver(slug).plano) || null,
      entrega: rest.entrega,
      cobro: rest.cobro,
      propina: propinaActiva(rest),
      propinas: PROPINAS_SUGERIDAS,
      factura: facturacion.activa(rest),
      puntos: panelPuntos ? panelPuntos.paraCliente(rest) : null,
      enlacePuntos: `/puntos/${encodeURIComponent(slug)}`,
      enLinea: EN_LINEA,
      alFinal: AL_FINAL,
      maxPartes: MAX_PARTES,
      minParte: MIN_PARTE,
      sistema: SISTEMAS[activo] || "",
      pruebaPago: (rest[activo] || {}).ambiente === "test",
      enlacePago: ENLACE,
      proveedor: rest.enlaceCobro ? rest.enlaceCobro.proveedor : "",
      medio: [...new Set(cuentasTransferencia(rest).map((x) => x.medio))].join(", "),
      pagos: [...(activo ? [EN_LINEA] : []), ...(rest.enlaceCobro ? [ENLACE] : []), ...PAGOS],
    };
  }

  app.get("/mesa/:slug/:codigo", (req, res) => {
    const ctx = buscarMesa(req);
    if (!ctx || ctx.general === "no" || (estadoPrueba(req.params.slug, leerRestaurante(req.params.slug)) || {}).vencida) {
      return paginaMensaje(res, 404, ctx ? "Menú no disponible" : "Mesa no encontrada", "Este enlace no está activo. Pide ayuda en la caja.");
    }
    const { negocio, rest, mesa } = ctx;
    // En la placa de una mesa se ven las cuentas por partes abiertas: quien toca la
    // placa puede pagar su parte. Con el enlace general no, porque la mesa la elige
    // el cliente (ahí se comparte el enlace de la parte).
    const comandas = leerComandas(req.params.slug);
    const cuentasMesa = ctx.general ? [] : cuentasDe(comandas)
      .filter((cu) => cu.mesaCodigo === mesa.codigo && cu.estado === "abierta" && Date.now() - Date.parse(cu.creadaEl) < 6 * 36e5)
      .map((cu) => ({ partes: partesDeCuenta(comandas, cu).map((p) => ({ id: p.id, k: p.k, n: p.n, total: p.total, pagado: !!p.pagado })) }))
      .filter((cu) => cu.partes.length > 1);
    res.send(paginaMesa(negocio.nombre, mesa.nombre, {
      negocio: negocio.nombre, cuentasMesa,
      base: `/mesa/${encodeURIComponent(req.params.slug)}/${mesa.codigo}`,
      calificar: `/r/${encodeURIComponent(req.params.slug)}`,
      asistente: rest.habilitado && panelAsistente && panelAsistente.activa(req.params.slug) ? panelAsistente.rutaDe(req.params.slug) : "",
      abierto: recibePedidos(ctx),
      soloMenu: !!(rest.habilitado && (rest.soloMenu || (rest.activo && ctx.general === "menu"))),
      escanear: vocabulario.tipoValido(rest.tipoLocal) === "tienda",
      mesas: ctx.general && recibePedidos(ctx) ? [...new Set(rest.mesas.map((x) => x.nombre))] : null,
      ...opcionesDePago(req.params.slug, rest),
      productos: paraCliente(req.params.slug, rest), fotosCategoria: fotosDeCategorias(req.params.slug, rest),
    }));
  });

  // Nada de lo que se haga aquí llega al servidor: clienteMesa simula la red.
  app.get("/demo-menu", (req, res) => {
    const p = (id, categoria, nombre, precio, descripcion = "", disponible = true) =>
      ({ id, categoria, nombre, precio, descripcion, disponible });
    // Un ejemplo por tipo de negocio (/demo-menu?tipo=tienda). Las palabras de
    // la pantalla las cambia el middleware de vocabulario.
    const EJEMPLOS = {
      restaurante: { negocio: "Café de ejemplo", mesa: "Mesa 1", entrega: "mesa", cobro: "despues", productos: [
        p("d1", "Bebidas", "Capuchino", 8500, "Espresso con leche cremada"),
        p("d2", "Bebidas", "Limonada de coco", 11000),
        p("d3", "Bebidas", "Chocolate caliente", 9000, "Con queso", false),
        p("d4", "Para comer", "Croissant de almendras", 11000),
        p("d5", "Para comer", "Sándwich de pollo", 18500, "Pan artesanal, pollo, lechuga y tomate"),
      ] },
      bar: { negocio: "Bar de ejemplo", mesa: "Mesa 4", entrega: "mesa", cobro: "despues", productos: [
        p("d1", "Cervezas", "Cerveza nacional", 7000),
        p("d2", "Cervezas", "Cerveza artesanal", 14000, "Rubia o roja"),
        p("d3", "Cócteles", "Mojito", 24000, "Ron, hierbabuena y limón"),
        p("d4", "Para picar", "Picada para dos", 38000, "Chorizo, papa criolla y arepitas"),
      ] },
      hotel: { negocio: "Hotel de ejemplo", mesa: "Habitación 204", entrega: "mesa", cobro: "despues", productos: [
        p("d1", "Desayunos", "Desayuno americano", 28000, "Huevos, pan, fruta y café"),
        p("d2", "A la habitación", "Club sándwich", 32000),
        p("d3", "Servicios", "Kit de aseo", 15000, "Cepillo, crema dental y jabón"),
        p("d4", "Servicios", "Salida tarde (hasta las 3 p. m.)", 60000),
      ] },
      tienda: { negocio: "Minimercado de ejemplo", mesa: "Caja 1", entrega: "recoger", cobro: "antes", productos: [
        { ...p("d1", "Despensa", "Arroz 1 kg", 5200), pasillo: "3", parte: "fondo", barras: "7700000000011" },
        { ...p("d2", "Despensa", "Aceite 900 ml", 12900), pasillo: "3", parte: "mitad", barras: "7700000000028" },
        { ...p("d3", "Lácteos", "Leche entera 1 L", 4800), pasillo: "1", parte: "fondo", barras: "7700000000035" },
        { ...p("d4", "Aseo", "Jabón para ropa 1 kg", 11500, "", false), pasillo: "5", barras: "7700000000042" },
        { ...p("d5", "Bebidas", "Gaseosa 1.5 L", 6500), pasillo: "2", parte: "principio", barras: "7700000000059" },
        { ...p("d6", "Panadería", "Pan tajado", 7900), pasillo: "Panadería", parte: "principio", barras: "7700000000066" },
      ] },
      servicios: { negocio: "Barbería de ejemplo", mesa: "Silla 2", entrega: "recoger", cobro: "despues", productos: [
        p("d1", "Cortes", "Corte clásico", 25000, "Incluye lavado"),
        p("d2", "Cortes", "Corte y barba", 38000),
        p("d3", "Barba", "Perfilado de barba", 15000),
        p("d4", "Productos", "Cera para el cabello", 22000),
      ] },
      otro: { negocio: "Negocio de ejemplo", mesa: "Punto 1", entrega: "recoger", cobro: "antes", productos: [
        p("d1", "Lo más pedido", "Producto 1", 10000),
        p("d2", "Lo más pedido", "Producto 2", 15000),
        p("d3", "Servicios", "Servicio 1", 30000),
      ] },
    };
    const ej = EJEMPLOS[vocabulario.tipoValido(String(req.query.tipo || ""))];
    res.send(paginaMesa(ej.negocio, ej.mesa, {
      demo: true, base: "/demo-menu", calificar: "/#menus", abierto: true, negocio: ej.negocio,
      entrega: ej.entrega, cobro: ej.cobro, propina: true, propinas: PROPINAS_SUGERIDAS, enLinea: EN_LINEA, alFinal: AL_FINAL,
      maxPartes: MAX_PARTES, minParte: MIN_PARTE, sistema: "el sistema de pago", pagos: [EN_LINEA, ...PAGOS],
      productos: ej.productos, escanear: ej === EJEMPLOS.tienda, ...(ej === EJEMPLOS.tienda ? { rutaSalida: salida.rutaDe("ejemplo"), plano: { entrada: "izquierda", caja: "derecha", orden: ["1", "2", "3", "4", "5", "Panadería"] } } : {}),
    }));
  });

  function paginaMesa(nombreNegocio, nombreMesa, datos) {
    const conPasillos = datos.productos.some((p) => p.pasillo);
    return pagina(`${nombreNegocio} — ${nombreMesa}`, `
      body{overflow-x:clip;}
      button:hover,.btn:hover{transform:none;box-shadow:none;}
      :focus-visible{outline:3px solid ${MARCA.oro};outline-offset:2px;}
      .m-hero{background:radial-gradient(circle at 88% 0,rgba(232,166,35,.34),transparent 46%),linear-gradient(150deg,${MARCA.verde},${MARCA.verdeOscuro} 62%,#082c1c);color:#fff;padding:20px 20px 52px;}
      .m-hero .m-chips{padding-right:52px;}
      .m-hero>div{max-width:640px;margin:0 auto;}
      .m-hero h1{color:#fff;font-size:clamp(1.7rem,7vw,2.5rem);line-height:1.08;letter-spacing:-.02em;margin:10px 0 4px;overflow-wrap:anywhere;}
      .m-hero p{color:#dcebe1;margin:0;}
      .m-mesa{display:inline-block;background:rgba(255,255,255,.16);border:1px solid rgba(255,255,255,.3);border-radius:99px;padding:5px 13px;font-size:.82rem;font-weight:700;}
      .content{max-width:680px;padding:0 16px 130px;margin-top:-34px;}
      .r-caja{border-radius:20px;box-shadow:0 8px 24px rgba(6,46,30,.07);}
      .m-cats{position:sticky;top:0;z-index:20;display:flex;gap:8px;overflow-x:auto;scrollbar-width:none;margin:0 -16px;padding:10px 16px;background:var(--r-fondo);}
      .m-cats::-webkit-scrollbar{display:none;}
      .m-cats[hidden]+#vista-menu{padding-top:40px;}
      .m-cats button{flex:none;min-height:44px;border-radius:99px;border:1px solid var(--r-borde);background:var(--r-caja);color:var(--r-texto);padding:8px 16px;font-weight:700;font-size:.88rem;cursor:pointer;}
      .r-cat{font-size:1.5rem;margin:24px 0 12px;scroll-margin-top:72px;}
      .m-producto{display:flex;gap:16px;align-items:center;justify-content:space-between;}
      .m-producto>div:first-child,.m-producto.con-foto>div:nth-child(2){min-width:0;overflow-wrap:anywhere;}
      .m-producto.con-foto>div:nth-child(2){flex:1;}
      .m-foto-cat{display:block;width:100%;aspect-ratio:16/9;max-height:170px;object-fit:cover;border-radius:16px;margin:0 0 12px;background:rgba(0,0,0,.05);}
      .m-foto{width:84px;height:84px;object-fit:cover;border-radius:12px;flex:none;align-self:flex-start;background:rgba(0,0,0,.05);}
      .r-agotado .m-foto{filter:grayscale(1);opacity:.6;}
      @media(max-width:380px){.m-foto{width:68px;height:68px;}}
      .m-producto h3,.m-linea h3{font-family:inherit;font-size:1.05rem;margin:0 0 3px;}
      .m-producto .r-suave{margin:0 0 8px;line-height:1.4;}
      .r-precio{font-weight:800;white-space:nowrap;font-size:1.03rem;}
      .r-cant{display:flex;align-items:center;gap:4px;flex:none;border-radius:99px;}
      .r-cant.con{background:var(--r-tenue);}
      .r-cant b{min-width:26px;text-align:center;}
      .r-cant button{width:44px;height:44px;padding:0;font-size:1.3rem;border-radius:50%;}
      .r-agotado{opacity:.62;}
      .m-etiqueta{border:1px solid var(--r-borde);border-radius:99px;padding:5px 11px;font-size:.78rem;font-weight:700;flex:none;}
      .m-previa{border:2px solid ${MARCA.oro};}
      .m-previa-botones{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;}
      .m-previa-botones .r-btn{width:auto;margin:0;}
      .m-privacidad{font-size:.8rem;margin:6px 0 12px;}
      .m-privacidad a{color:inherit;}
      .m-total{display:flex;justify-content:space-between;align-items:baseline;font-size:1.35rem;font-weight:800;border-top:1px dashed var(--r-borde);padding-top:14px;margin-top:4px;}
      .m-pagos{border:0;padding:0;margin:8px 0;display:grid;gap:10px;min-width:0;}
      .m-pagos legend{font-family:'Playfair Display',Georgia,serif;font-size:1.35rem;font-weight:700;margin-bottom:12px;padding:0;}
      .m-pagos-titulo{font-weight:800;font-size:.9rem;color:var(--r-suave);margin-top:6px;}
      .m-pago{display:flex;gap:14px;align-items:center;border:2px solid var(--r-borde);border-radius:16px;padding:14px;background:var(--r-caja);cursor:pointer;}
      .m-pago:has(input:checked){border-color:${MARCA.verde};background:var(--r-tenue);}
      html.tapin-dark .m-pago:has(input:checked){border-color:#ffdc7a;}
      .m-pago input{width:22px;height:22px;margin:0;flex:none;accent-color:${MARCA.verde};}
      .m-pago b,.m-pago span{display:block;color:var(--r-texto);}
      .m-pago span span{color:var(--r-suave);font-size:.85rem;}
      .m-propina{border:0;padding:0;margin:14px 0 4px;min-width:0;}
      .m-propina legend{font-weight:800;margin-bottom:8px;padding:0;}
      .m-propina-ops{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;}
      .m-propina .m-pago{padding:10px 12px;gap:10px;border-radius:12px;}
      .m-factura{border-top:1px solid var(--r-borde);margin-top:14px;padding-top:12px;}
      .m-factura-si{display:flex;gap:10px;align-items:center;min-height:44px;cursor:pointer;}
      .m-factura-si input{width:22px;height:22px;margin:0;flex:none;accent-color:${MARCA.verde};}
      .m-subtotal{display:flex;justify-content:space-between;color:var(--r-suave);font-weight:600;margin-top:6px;}
      .m-dividir{margin-top:12px;border:1px dashed var(--r-borde);border-radius:14px;padding:10px 14px;}
      .m-dividir summary{cursor:pointer;font-weight:800;min-height:32px;display:flex;align-items:center;}
      .m-dividir .r-cant{justify-content:flex-start;margin:10px 0;}
      .m-dividir-res{font-size:1.1rem;font-weight:800;}
      .m-cuenta{scroll-margin-top:16px;}
      .m-dividir .r-cant b{padding:0 12px;white-space:nowrap;}
      .m-cuenta-titulo{font-size:1.35rem;margin:0;}
      .m-boton-ancho{display:flex;width:100%;align-items:center;justify-content:center;margin-top:12px;min-height:50px;border-radius:14px;font-size:1rem;}
      .m-modos{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:10px 0;}
      .m-quien{display:flex;align-items:center;justify-content:space-between;gap:10px;border-top:1px solid var(--r-borde);padding:6px 0;}
      .m-quien span{min-width:0;overflow-wrap:anywhere;}
      .m-quien select{width:auto;margin:0;flex:none;}
      .m-dividir-lista{margin:10px 0;padding-left:18px;font-weight:700;}
      .m-barra{height:10px;border-radius:99px;background:var(--r-tenue);overflow:hidden;margin:-6px 0 12px;}
      .m-barra span{display:block;height:100%;background:${MARCA.verde};border-radius:99px;}
      .m-parte{border:1px solid var(--r-borde);border-radius:14px;padding:12px;margin-top:10px;}
      .m-parte.pagada{background:var(--r-tenue);}
      .m-parte-estado{font-weight:700;margin-top:4px;}
      .m-parte-acciones{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;}
      .r-barra{position:fixed;left:0;right:0;bottom:0;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:var(--r-caja);border-top:1px solid var(--r-borde);box-shadow:0 -10px 30px rgba(6,46,30,.12);z-index:50;}
      .r-barra .r-btn{width:100%;max-width:648px;margin:0 auto;display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:56px;border-radius:16px;font-size:1.02rem;padding:12px 20px;}
      html.tapin-dark .r-barra .r-btn,html.tapin-dark .m-pagar{background:#ffdc7a;border-color:#ffdc7a;color:#062e1e;}
      .r-barra .r-btn span:first-child{min-width:0;overflow-wrap:anywhere;text-align:left;}
      .r-estado{font-size:1.2rem;font-weight:800;margin:8px 0 14px;}
      .r-listo{border:2px solid ${MARCA.oro};}
      .m-pasos{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;list-style:none;margin:0 0 14px;padding:0;font-size:.74rem;color:var(--r-suave);}
      .m-pasos li{border-top:5px solid var(--r-borde);border-radius:3px;padding-top:6px;}
      .m-pasos li.hecho{border-color:${MARCA.verde};color:var(--r-texto);font-weight:700;}
      html.tapin-dark .m-pasos li.hecho{border-color:#ffdc7a;}
      .m-estado-pago{background:var(--r-tenue);border-radius:12px;padding:10px 13px;margin-top:12px;font-weight:700;}
      .m-estado-pago.alerta{background:#fff3cd;color:#5c4400;}
      .m-pagar{display:flex;align-items:center;justify-content:center;text-align:center;padding:12px 16px;line-height:1.3;text-decoration:none;border-radius:14px;margin-top:12px;min-height:50px;background:${MARCA.verdeOscuro};color:#fff;font-weight:800;}
      .m-salida{margin-top:14px;padding:16px;border-radius:16px;background:#fff;color:#14261d;text-align:center;border:2px solid ${MARCA.verdeOscuro};}
      .m-salida b{display:block;font-size:1.15rem;}
      .m-salida svg{display:block;width:min(100%,260px);height:auto;margin:10px auto;}
      .m-salida span{display:block;font-size:.92rem;}
      .m-datos-pago{border:2px dashed var(--r-borde);border-radius:14px;padding:14px;margin-top:12px;display:grid;gap:8px;}
      .m-datos-pago .m-pagar{margin:0;}
      .m-cuenta-pago{border-top:1px solid var(--r-borde);padding-top:10px;}
      .m-cuenta-pago>div{min-width:0;overflow-wrap:anywhere;}
      .m-numero{font-size:1.2rem;min-width:0;overflow-wrap:anywhere;}
      .m-chips{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}
      .m-abierto{display:inline-flex;align-items:center;gap:6px;font-size:.8rem;font-weight:700;color:#dcebe1;}
      .m-abierto::before{content:"";width:9px;height:9px;border-radius:50%;background:#6fdc8c;box-shadow:0 0 0 3px rgba(111,220,140,.25);}
      .m-abierto.no::before{background:#f2b632;box-shadow:0 0 0 3px rgba(242,182,50,.25);}
      .m-ayudas{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:16px;}
      .m-ayudas[hidden]{display:none;}
      .m-ayuda{min-height:48px;border-radius:14px;border:1px solid rgba(255,255,255,.35);background:rgba(255,255,255,.12);color:#fff;font:inherit;font-weight:700;font-size:.9rem;padding:10px;cursor:pointer;}
      .m-ayuda:disabled{opacity:.6;cursor:default;}
      .m-aviso-ok{min-height:0;margin:10px 0 0 !important;font-weight:700;color:#fff !important;}
      .m-aviso-ok:empty{display:none;}
      .m-cats button[aria-current]{background:${MARCA.verdeOscuro};border-color:${MARCA.verdeOscuro};color:#fff;}
      html.tapin-dark .m-cats button[aria-current]{background:#ffdc7a;border-color:#ffdc7a;color:#062e1e;}
      .m-producto .r-cant{min-width:132px;justify-content:flex-end;}
      /* Celular angosto con foto: el nombre del plato necesita ese espacio. */
      @media(max-width:420px){.m-producto.con-foto .r-cant{min-width:0;}.m-producto.con-foto{gap:12px;}}
      .m-puntos{border-top:1px solid var(--r-borde);margin-top:14px;padding-top:12px;}
      .m-puntos p{margin:0 0 8px;}
      .m-puntos-acepto{display:flex;gap:8px;align-items:flex-start;font-size:.9rem;margin:-4px 0 6px;}
      .m-puntos-acepto input{width:20px;height:20px;flex:none;margin-top:1px;accent-color:${MARCA.verde};}
      .m-calificar{display:flex;align-items:center;justify-content:center;min-height:50px;margin-top:14px;border-radius:14px;border:2px solid ${MARCA.oro};font-weight:800;text-decoration:none;color:var(--r-texto);}
      .m-pie{text-align:center;color:var(--r-suave);font-size:.8rem;margin-top:26px;}
      .m-ver-mesa{display:inline-block;max-width:100%;margin:8px 0 0;line-height:0;border-radius:16px;}
      .m-ver-mesa img{display:block;width:130px;max-width:100%;height:auto;}
      .m-lugar{font-size:.8rem;font-weight:700;color:var(--r-suave);margin-top:2px;}
      .m-escanear{display:flex;align-items:center;justify-content:space-between;gap:14px;}
      .m-escanear[hidden]{display:none;}
      .m-escanear b{display:block;}
      .m-escanear .r-suave{font-size:.88rem;}
      .m-escanear .r-btn{width:auto;margin:0;flex:none;}
      .m-ruta h3{font-family:inherit;font-size:1.05rem;margin:0 0 2px;}
      .m-ruta>p{margin:0 0 10px;font-size:.88rem;}
      .m-ruta ol{list-style:none;margin:0;padding:0;}
      .m-parada{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;border-top:1px solid var(--r-borde);padding:10px 0;}
      .m-parada:first-child{border-top:0;}
      .m-parada>span{width:28px;height:28px;border-radius:50%;background:var(--r-tenue);display:grid;place-items:center;font-weight:800;font-size:.85rem;}
      .m-parada b{align-self:center;}
      .m-parada label{grid-column:2;display:flex;align-items:center;gap:10px;min-height:36px;cursor:pointer;overflow-wrap:anywhere;}
      .m-parada input{width:20px;height:20px;margin:0;flex:none;accent-color:${MARCA.verde};}
      .m-parada input:checked+span{text-decoration:line-through;color:var(--r-suave);}
      .m-parada .m-donde{color:var(--r-suave);font-size:.84rem;}
      .m-ruta>.m-sigue{font-weight:700;font-size:1rem;margin:0 0 6px;}
      ${conPasillos ? plano.ESTILO : ""}
      ${datos.escanear ? modInventario.ESTILO_CAMARA : ""}
      ${datos.asistente ? asistente.MENU.estilo : ""}
    `, `
      <header class="m-hero"><div>
        <div class="m-chips"><span class="m-mesa">${nombreMesa === "Menú" ? "Menú" /* enlace general: se cambia según el tipo */ : escaparHtml(nombreMesa)}</span>
          <span class="m-abierto${datos.abierto ? "" : " no"}">${datos.abierto ? "Recibiendo pedidos" : "Solo menú"}</span></div>
        <h1>${escaparHtml(nombreNegocio)}</h1>
        <p>${datos.abierto ? "Elige, toca + y envía tu pedido desde aquí." : "Mira nuestro menú."}</p>
        <div id="ayudas" class="m-ayudas">
          <button type="button" class="m-ayuda" data-aviso="ayuda"><span aria-hidden="true">🙋</span> Llamar al mesero</button>
          <button type="button" class="m-ayuda" data-aviso="cuenta"><span aria-hidden="true">🧾</span> Pedir la cuenta</button>
        </div>
        <p id="aviso-ok" class="m-aviso-ok" role="status"></p>
        ${datos.asistente ? asistente.MENU.boton : ""}
      </div></header>
      <main class="content">
        ${datos.vistaPrevia ? `<div class="r-caja m-previa"><b>Vista previa de tu menú.</b> Así lo ven tus clientes. Revisa nombres, precios, descripciones y que cada producto esté en su categoría. Puedes probar un pedido: no se envía nada.
          <div class="m-previa-botones">${datos.porRevisar ? `<form method="POST" action="${escaparHtml(datos.revisado)}" style="margin:0;"><button type="submit" class="r-btn">✓ Está bien, ya lo revisé</button></form>` : ""}<a class="r-btn claro" href="${escaparHtml(datos.volver)}">Corregir en mi panel</a></div></div>`
          : datos.demo ? `<div class="r-caja"><b>Demostración.</b> Haz un pedido de prueba: no se envía ni se cobra nada. <a href="/#menus">Volver a Tapin</a></div>` : ""}
        <div id="cerrado" class="r-caja" hidden>En este momento no estamos recibiendo pedidos por aquí. Acércate a la caja.</div>
        ${datos.mesas ? `<div class="r-caja"><label><b>¿En qué mesa estás?</b><select class="r-campo" id="mesa-elegida" autocomplete="off" style="margin-bottom:0;">
          <option value="">Elige tu mesa</option>${datos.mesas.map((x) => `<option value="${escaparHtml(x)}">${escaparHtml(x)}</option>`).join("")}
        </select></label></div>` : ""}
        <div id="ordenes" aria-live="polite"></div>
        <div class="r-caja m-escanear" id="escanear-caja" hidden><div><b>¿Ya lo tienes en la mano?</b><span class="r-suave">Escanea el código de barras y se agrega a tu pedido.</span></div><button type="button" class="r-btn" id="escanear">Escanear</button></div>
        <nav class="m-cats" id="categorias" aria-label="Categorías del menú" hidden></nav>
        <div id="vista-menu"></div>
        <div id="vista-carrito" hidden>
          <button type="button" class="r-btn claro" id="volver" style="margin-top:12px;">← Seguir viendo el menú</button>
          <h2 class="r-cat">Tu pedido</h2>
          <div id="ruta"></div>
          <div id="lineas"></div>
          <div class="r-caja">
            <label><b>Tu nombre</b><input class="r-campo" id="nombre" maxlength="40" autocomplete="given-name" placeholder="Para llamarte cuando esté listo"></label>
            <p class="r-suave m-privacidad">Tu nombre y tus notas solo se usan para atender este pedido y se borran a los ${DIAS_DATOS_CLIENTE} días. <a href="/privacidad#pedidos" target="_blank" rel="noopener">Privacidad</a></p>
            <fieldset class="m-propina" id="propinas" hidden><legend>Propina voluntaria para el equipo</legend>
              <div class="m-propina-ops" id="propina-ops"></div>
              <label id="propina-otra-caja" hidden>¿Cuánto quieres dejar?<input class="r-campo" id="propina-otra" inputmode="numeric" maxlength="9" placeholder="Ej: 5000" style="margin-bottom:0;"></label>
            </fieldset>
            <div id="factura-caja" class="m-factura" hidden>
              <label class="m-factura-si"><input type="checkbox" id="factura-si" aria-controls="factura-datos"> <b>Quiero factura a mi nombre</b></label>
              <div id="factura-datos" hidden>
                <label>Tipo de documento<select class="r-campo" id="factura-tipo">${Object.entries(facturacion.TIPOS_DOCUMENTO).map(([k, t]) => `<option value="${k}">${t}</option>`).join("")}</select></label>
                <label>Número de documento<input class="r-campo" id="factura-documento" maxlength="20" autocomplete="off"></label>
                <label>Nombre completo o empresa<input class="r-campo" id="factura-nombre" maxlength="100" autocomplete="name"></label>
                <label>Correo para la factura<input class="r-campo" id="factura-correo" type="email" maxlength="120" autocomplete="email"></label>
                <p class="r-suave">Estos datos los usa el negocio y su programa de facturación para hacer tu factura. Tapin los borra a los ${DIAS_DATOS_CLIENTE} días.</p>
              </div>
            </div>
            ${datos.puntos ? `<div class="m-puntos" id="puntos-caja">
              <p><b>Suma puntos con esta compra</b><br><span class="r-suave">${escaparHtml((datos.puntos.regla || "").replace(/^./, (x) => x.toUpperCase()))}.${datos.puntos.premios[0] ? ` Con ${datos.puntos.premios[0].puntos} puntos: ${escaparHtml(datos.puntos.premios[0].premio)}.` : ""} <a href="${escaparHtml(datos.enlacePuntos)}" target="_blank" rel="noopener">Ver premios y mis puntos</a></span></p>
              <label>Tu celular (opcional)<input class="r-campo" id="puntos-cel" inputmode="tel" autocomplete="tel" maxlength="16" placeholder="Ej.: 300 123 4567"></label>
              <label>Tu correo, para que te lleguen tus puntos (opcional)<input class="r-campo" id="puntos-correo" type="email" inputmode="email" autocomplete="email" maxlength="120" placeholder="nombre@correo.com"></label>
              <label class="m-puntos-acepto"><input type="checkbox" id="puntos-acepta"> <span>Acepto que este negocio guarde mi celular (y mi correo, si lo escribo) para darme puntos.</span></label>
            </div>` : ""}
            <div class="m-subtotal" id="fila-subtotal" hidden><span>Productos</span><span id="subtotal"></span></div>
            <div class="m-subtotal" id="fila-propina" hidden><span>Propina</span><span id="propina-valor"></span></div>
            <div class="m-total"><span>Total</span><span id="total"></span></div>
            <div id="dividir-carrito"></div>
          </div>
          <fieldset class="m-pagos" id="pagos"><legend>¿Cómo quieres pagar?</legend></fieldset>
          <p class="r-suave" id="aviso-cobro" aria-live="polite"></p>
        </div>
        <div id="error" class="r-error" role="alert" hidden></div>
        <div class="m-pie">Menú y pedidos con Tapin</div>
      </main>
      <div class="r-barra" id="barra" hidden><button type="button" class="r-btn" id="principal"><span id="principal-texto"></span><span id="principal-total"></span></button></div>
      <script>${datos.escanear ? modInventario.CODIGO_CAMARA : ""}${datos.rutaSalida ? salida.CODIGO_QR : ""}${conPasillos ? "\n" + plano.CODIGO : ""}(${clienteMesa.toString()})(${jsonScript(datos)});</script>
      ${datos.asistente ? `${asistente.MENU.caja}<script>${asistente.MENU.codigo}(${jsonScript(datos.asistente)}, ${datos.abierto ? "true" : "false"});</script>` : ""}
    `);
  }

  // Número corto que arranca en 1 cada día, en la hora local del negocio. Guarda rest.
  function siguienteNumero(slug, rest) {
    const dia = new Date().toLocaleDateString("en-CA", { timeZone: zonaDe(obtenerNegocio(slug)) });
    if (!rest.contador || rest.contador.dia !== dia) rest.contador = { dia, n: 0 };
    rest.contador.n += 1;
    guardarRestaurante(slug, rest);
    return rest.contador.n;
  }

  const pedidosPorConexion = new Map();
  app.post("/mesa/:slug/:codigo/pedir", limitePorEnlace(20, 200), (req, res) => {
    const ctx = buscarMesa(req);
    if (!ctx) return res.status(404).json({ error: "Mesa no encontrada." });
    const { slug } = req.params;
    const { rest, mesa } = ctx;
    const body = req.body || {};

    const intento = texto(body.intento, 64);
    if (intento.length < 16) return res.status(400).json({ error: "Recarga la página e inténtalo de nuevo." });

    // Si el celular reenvía el mismo pedido (mala señal, doble toque),
    // devolvemos el que ya existe en vez de cobrarlo y prepararlo dos veces.
    const comandas = leerComandas(slug);
    const repetida = comandas.ordenes.find((o) => o.intento === intento && o.mesaCodigo === mesa.codigo);
    if (repetida) return res.json(comandaPublica(slug, rest, repetida, comandas));

    if (!recibePedidos(ctx)) return res.status(409).json({ error: "En este momento no estamos recibiendo pedidos." });

    const nombre = texto(body.nombre, 40);
    if (!nombre) return res.status(400).json({ error: "Escribe tu nombre para poder llamarte." });
    const nombreMesa = nombreDeMesa(ctx, body.mesa);
    if (!nombreMesa) return res.status(400).json({ error: "Elige en qué mesa estás." });
    if (body.pago === EN_LINEA && !cobraEnLinea(slug, rest)) {
      return res.status(409).json({ error: "El pago en línea no está disponible. Elige otra forma de pago.", recargar: true });
    }
    if (body.pago === ENLACE && !rest.enlaceCobro) {
      return res.status(409).json({ error: "El enlace de pago no está disponible. Elige otra forma de pago.", recargar: true });
    }
    // "Al final" solo si el restaurante cobra al final; si lo cambió, el celular se recarga.
    if (body.pago === AL_FINAL && rest.cobro !== "despues") {
      return res.status(409).json({ error: "Este restaurante cobra antes de preparar. Elige cómo vas a pagar.", recargar: true });
    }
    if (![EN_LINEA, ENLACE, AL_FINAL, ...PAGOS].includes(body.pago)) return res.status(400).json({ error: "Elige cómo vas a pagar." });
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 40) {
      return res.status(400).json({ error: "Tu pedido está vacío o es demasiado grande." });
    }

    // El celular solo manda qué producto y cuántos. El precio sale del menú.
    const items = [];
    for (const it of body.items) {
      const producto = it && rest.productos.find((p) => p.id === it.id);
      const cantidad = it && it.cantidad;
      if (!producto || !producto.disponible) {
        return res.status(409).json({ error: "Un producto de tu pedido se agotó. Revisa el menú actualizado.", recargar: true });
      }
      if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 20) {
        return res.status(400).json({ error: "Puedes pedir entre 1 y 20 unidades de cada producto." });
      }
      items.push({ id: producto.id, nombre: producto.nombre, precio: producto.precio, cantidad, nota: texto(it.nota, 140), ...(producto.codigo ? { codigo: producto.codigo } : {}) });
    }
    const porProducto = {};
    for (const i of items) porProducto[i.id] = (porProducto[i.id] || 0) + i.cantidad;
    if (Object.values(porProducto).some((n) => n > MAX_UNIDADES_PRODUCTO)) {
      return res.status(400).json({ error: `Puedes pedir hasta ${MAX_UNIDADES_PRODUCTO} unidades del mismo producto. Para más, habla con el negocio.` });
    }
    const inv = inventario.paraPedido(slug, items);
    const falta = inventario.noAlcanza(slug, inv);
    if (falta) {
      return res.status(409).json({ recargar: true, error: falta.quedan
        ? `De ${falta.nombre} solo ${falta.quedan === 1 ? "queda 1" : "quedan " + falta.quedan}. Cambia la cantidad y vuelve a pedir.`
        : `${falta.nombre} se acaba de agotar. Revisa tu pedido.` });
    }
    const subtotal = items.reduce((s, i) => s + i.precio * i.cantidad, 0);
    // Propina voluntaria (Ley 1935 de 2018): el cliente elige; el monto lo
    // calcula el servidor. Lo sugerido nunca pasa del 10%.
    const propina = calcularPropina(rest, subtotal, body.propina);
    if (propina === null) {
      return res.status(409).json({ error: "Revisa la propina antes de pedir.", recargar: !propinaActiva(rest) });
    }
    const total = subtotal + propina;
    if (body.total !== total) {
      return res.status(409).json({ error: "Los precios cambiaron. Revisa el total antes de pedir.", recargar: true });
    }
    const conFactura = facturacion.activa(rest);
    const clienteFactura = conFactura ? facturacion.leerCliente(body.factura) : undefined;
    if (clienteFactura === null) return res.status(400).json({ error: "Revisa los datos para tu factura: documento, nombre y correo." });
    // Puntos: solo si el negocio los tiene activos y el cliente aceptó guardar su celular.
    let puntosCel = null, puntosCorreo = null;
    if (puntos.activa(rest) && body.puntos && body.puntos.celular) {
      puntosCel = puntos.celularValido(body.puntos.celular);
      if (!puntosCel) return res.status(400).json({ error: "Revisa tu celular para los puntos: 10 dígitos, por ejemplo 300 123 4567." });
      if (body.puntos.acepta !== true) return res.status(400).json({ error: "Para sumar puntos, marca que aceptas guardar tu celular." });
      if (body.puntos.correo && String(body.puntos.correo).trim()) {
        puntosCorreo = puntos.correoValido(body.puntos.correo);
        if (!puntosCorreo) return res.status(400).json({ error: "Revisa tu correo para los puntos, o déjalo vacío." });
      }
    }
    const nuevas = comandas.ordenes.filter((o) => o.mesaCodigo === mesa.codigo && o.mesa === nombreMesa && o.estado === "nuevo").length;
    if (nuevas >= MAX_NUEVAS_POR_MESA) {
      return res.status(429).json({ error: "Esta mesa ya tiene muchos pedidos en espera. Acércate a la caja." });
    }
    // Una sola persona no puede llenar la mesa de pedidos falsos: los demás
    // siguen pudiendo pedir. Solo en memoria; la conexión no se guarda.
    const conexion = `${slug}|${mesa.codigo}|${nombreMesa}|${req.ip}`;
    const enEspera = (pedidosPorConexion.get(conexion) || []).filter((id) => comandas.ordenes.some((o) => o.id === id && o.estado === "nuevo" && !o.pagado));
    if (enEspera.length >= MAX_SIN_PAGAR_POR_CONEXION) {
      return res.status(429).json({ error: "Ya tienes varios pedidos en espera. Acércate a la caja o espera a que los reciban." });
    }

    const orden = {
      id: aleatorio(16), intento, numero: siguienteNumero(slug, rest),
      mesaCodigo: mesa.codigo, mesa: nombreMesa, mesaElegida: !!ctx.general, nombre, pago: body.pago,
      items, total, estado: "nuevo", pagado: false,
      ...(propina ? { subtotal, propina } : {}),
      ...(conFactura ? { facturar: true } : {}),
      ...(clienteFactura ? { clienteFactura } : {}),
      ...(puntosCel ? { puntosCel } : {}), ...(puntosCorreo ? { puntosCorreo } : {}),
      entrega: rest.entrega, cobro: rest.cobro, creadaEl: new Date().toISOString(),
      ...(inv ? { inv } : {}),
    };
    comandas.ordenes.push(orden);
    guardarComandas(slug, comandas);
    pedidosPorConexion.set(conexion, [...enEspera, orden.id]);
    if (pedidosPorConexion.size > 5000) pedidosPorConexion.delete(pedidosPorConexion.keys().next().value);
    res.status(201).json(comandaPublica(slug, rest, orden, comandas));
  });

  app.get("/mesa/:slug/:codigo/orden/:id", (req, res) => {
    const ctx = buscarMesa(req);
    const comandas = ctx && leerComandas(req.params.slug);
    const orden = comandas && comandas.ordenes.find((o) => o.id === req.params.id && o.mesaCodigo === ctx.mesa.codigo);
    if (!orden) return res.status(404).json({ error: "Pedido no encontrado." });
    const cu = orden.cuentaId && cuentasDe(comandas).find((x) => x.id === orden.cuentaId);
    revisarPendientes(req.params.slug, [orden, ...(cu ? partesDeCuenta(comandas, cu) : [])]);
    res.json(comandaPublica(req.params.slug, ctx.rest, orden, comandas));
  });

  // Arma la cuenta con los pedidos de este celular: un solo pago, partes iguales
  // o "cada uno lo suyo". El celular dice qué y cómo; los montos salen del servidor.
  app.post("/mesa/:slug/:codigo/cuenta", limitePorEnlace(20, 200), (req, res) => {
    const ctx = buscarMesa(req);
    if (!ctx || !ctx.rest.habilitado) return res.status(404).json({ error: "Mesa no encontrada." });
    const { slug } = req.params;
    const { rest } = ctx;
    const body = req.body || {};
    if (!cobraEnLinea(slug, rest)) return res.status(409).json({ error: "El pago en línea no está disponible. Paga con el mesero.", recargar: true });
    const ids = Array.isArray(body.ordenes) ? [...new Set(body.ordenes.filter((x) => typeof x === "string"))] : [];
    if (ids.length < 1 || ids.length > 30 || ids.length !== body.ordenes.length) return res.status(400).json({ error: "No hay pedidos para pagar." });
    const intento = texto(body.intento, 64);
    if (intento.length < 16) return res.status(400).json({ error: "Recarga la página e inténtalo de nuevo." });

    const comandas = leerComandas(slug);
    const ordenes = ids.map((id) => comandas.ordenes.find((o) => o.id === id && o.mesaCodigo === ctx.mesa.codigo));
    if (ordenes.some((o) => !o)) return res.status(404).json({ error: "Uno de tus pedidos ya no está. Recarga la página.", recargar: true });
    // Doble toque o mala señal: se devuelve la misma cuenta.
    const misma = cuentasDe(comandas).find((cu) => cu.intento === intento && cu.mesaCodigo === ctx.mesa.codigo && cu.estado !== "anulada");
    if (misma) return res.json({ cuenta: cuentaPublica(slug, rest, comandas, misma.id) });
    // Si ya estaban en otra cuenta, se rehace, pero solo si esa no tiene dinero.
    const previas = [...new Set(ordenes.map((o) => o.cuentaId).filter(Boolean))]
      .map((id) => cuentasDe(comandas).find((cu) => cu.id === id)).filter(Boolean);
    if (previas.some((cu) => cu.estado !== "abierta" || cuentaTocada(comandas, cu))) {
      return res.status(409).json({ error: "Esta cuenta ya se está pagando. Revisa las partes." });
    }
    const libres = (o) => o.cuentaId ? previas.some((cu) => cu.id === o.cuentaId) : true;
    if (ordenes.some((o) => !libres(o) || !cuentable(slug, rest, { ...o, cuentaId: undefined }))) {
      return res.status(409).json({ error: "Uno de tus pedidos ya se pagó o tiene un pago en curso. Recarga la página.", recargar: true });
    }

    const yaNoHay = ordenes.map((o) => inventario.yaNoHay(slug, o)).find(Boolean);
    if (yaNoHay) return res.status(409).json({ error: `Pasó mucho tiempo sin pagar y ya no alcanza: ${yaNoHay.nombre}. Haz un pedido nuevo.` });

    // Propina voluntaria sobre lo consumido. Si algún pedido ya la tiene, no se pide otra.
    const subtotal = ordenes.reduce((s, o) => s + o.total, 0);
    const sinPropinas = ordenes.reduce((s, o) => s + o.total - (o.propina || 0), 0);
    const yaTienePropina = ordenes.some((o) => o.propina);
    const propina = yaTienePropina
      ? (!body.propina || body.propina.tipo === "0" ? 0 : null)
      : calcularPropina(rest, sinPropinas, body.propina);
    if (propina === null) return res.status(409).json({ error: "Revisa la propina antes de pagar.", recargar: !propinaActiva(rest) });
    const total = subtotal + propina;
    if (body.total !== total) return res.status(409).json({ error: "La cuenta cambió. Revisa el total antes de pagar." });

    // Cuánto paga cada parte, y qué productos lleva (si cada uno paga lo suyo).
    let montos;
    let detalle = [];
    if (body.modo === "uno") {
      montos = [total];
    } else if (body.modo === "iguales") {
      const n = body.n;
      if (!Number.isInteger(n) || n < 2 || n > MAX_PARTES) return res.status(400).json({ error: `Divide entre 2 y ${MAX_PARTES} personas.` });
      const r = repartir(total, n);
      montos = [...Array(n - 1).fill(r.cada), r.ultimo];
    } else if (body.modo === "productos") {
      const asignadas = body.partes;
      if (!Array.isArray(asignadas) || asignadas.length < 2 || asignadas.length > MAX_PARTES) {
        return res.status(400).json({ error: `Divide entre 2 y ${MAX_PARTES} personas.` });
      }
      const usado = new Map();
      const bases = [];
      for (const lista of asignadas) {
        if (!Array.isArray(lista) || lista.length < 1 || lista.length > 200) {
          return res.status(400).json({ error: "Cada persona debe tener al menos un producto." });
        }
        let base = 0;
        const suyos = new Map();
        for (const x of lista) {
          const o = x && ordenes.find((y) => y.id === x.o);
          const it = o && Number.isInteger(x.i) && x.i >= 0 ? o.items[x.i] : null;
          if (!it || !Number.isInteger(x.c) || x.c < 1 || x.c > it.cantidad) return res.status(400).json({ error: "Revisa quién pidió cada producto." });
          const clave = `${o.id}:${x.i}`;
          usado.set(clave, (usado.get(clave) || 0) + x.c);
          base += it.precio * x.c;
          suyos.set(it.nombre, (suyos.get(it.nombre) || 0) + x.c);
        }
        bases.push(base);
        detalle.push([...suyos].map(([nombre, cantidad]) => ({ nombre, cantidad })));
      }
      // Cada producto pedido tiene que quedar con alguien, ni más ni menos.
      const completos = ordenes.every((o) => o.items.every((it, i) => usado.get(`${o.id}:${i}`) === it.cantidad))
        && [...usado.keys()].every((k) => ordenes.some((o) => k.startsWith(o.id + ":")));
      if (!completos) return res.status(400).json({ error: "Falta asignar algún producto, o hay uno repetido." });
      const sumaBases = bases.reduce((s, x) => s + x, 0);
      if (sumaBases > total) return res.status(409).json({ error: "La cuenta cambió. Revisa el total antes de pagar." });
      // Propinas (y cualquier diferencia) se reparten según lo que consumió cada uno.
      const extra = proporcional(total - sumaBases, bases);
      montos = bases.map((b, i) => b + extra[i]);
    } else {
      return res.status(400).json({ error: "Elige cómo van a pagar." });
    }
    if (montos.length > 1 && montos.some((m) => m < MIN_PARTE)) {
      return res.status(409).json({ error: `Cada parte debe ser de al menos ${pesos(MIN_PARTE)}. Dividan entre menos personas.` });
    }
    if (montos.reduce((s, x) => s + x, 0) !== total) return res.status(500).json({ error: "No pudimos dividir la cuenta. Inténtalo otra vez." });

    for (const cu of previas) anularCuenta(comandas, cu);
    const ahora = new Date().toISOString();
    const n = montos.length;
    const cu = {
      id: aleatorio(16), intento, mesaCodigo: ctx.mesa.codigo, mesa: ordenes[0].mesa,
      numero: Math.min(...ordenes.map((o) => o.numero)), ordenes: ids, modo: body.modo,
      subtotal, propina, total, estado: "abierta", creadaEl: ahora,
    };
    cuentasDe(comandas).push(cu);
    montos.forEach((monto, i) => partesDe(comandas).push({
      id: aleatorio(16), cuentaId: cu.id, k: i + 1, n,
      // Así aparece en el sistema de pago del restaurante.
      numero: n === 1 ? `${cu.numero} cuenta completa` : `${cu.numero} parte ${i + 1} de ${n}`,
      nombre: "Cliente", mesaCodigo: cu.mesaCodigo, mesa: cu.mesa, total: monto, pago: EN_LINEA,
      estado: "abierta", pagado: false, creadaEl: ahora, ...(detalle[i] ? { items: detalle[i] } : {}),
    }));
    for (const o of ordenes) o.cuentaId = cu.id;
    guardarComandas(slug, comandas);
    res.status(201).json({ cuenta: cuentaPublica(slug, rest, comandas, cu.id) });
  });

  // Deshace la división (por ejemplo, para dividir entre más personas). Solo si
  // nadie ha pagado ni está pagando. Hace falta el código de la cuenta, que solo
  // conoce el celular que la armó (los enlaces de las partes no lo llevan).
  app.post("/mesa/:slug/:codigo/cuenta/:id/anular", limitePorEnlace(20, 200), (req, res) => {
    const ctx = buscarMesa(req);
    const comandas = ctx && leerComandas(req.params.slug);
    const cu = comandas && cuentasDe(comandas).find((x) => x.id === req.params.id && x.mesaCodigo === ctx.mesa.codigo);
    if (!cu || cu.estado === "anulada") return res.status(404).json({ error: "Esa cuenta ya no está." });
    if (cu.estado !== "abierta" || cuentaTocada(comandas, cu)) {
      return res.status(409).json({ error: "Alguien ya pagó o está pagando una parte. Ya no se puede cambiar la división." });
    }
    anularCuenta(comandas, cu);
    guardarComandas(req.params.slug, comandas);
    res.json({ ok: true });
  });

  // La parte de un amigo: la abre en su celular con el enlace compartido (o
  // tocando la placa de la mesa) y paga solo lo suyo.
  function buscarParte(req) {
    const ctx = buscarMesa(req);
    const comandas = ctx && leerComandas(req.params.slug);
    const parte = comandas && partesDe(comandas).find((p) => p.id === req.params.id && p.mesaCodigo === ctx.mesa.codigo);
    const cu = parte && cuentasDe(comandas).find((x) => x.id === parte.cuentaId);
    return parte && cu ? { ctx, comandas, parte, cu } : null;
  }
  function parteConCuenta(slug, d) {
    const partes = partesDeCuenta(d.comandas, d.cu);
    return {
      ...parteParaCliente(slug, d.ctx.rest, d.parte),
      anulada: d.parte.estado === "cancelado", mesa: d.cu.mesa,
      cuenta: {
        estado: d.cu.estado, total: d.cu.total, n: partes.length, pagadas: partes.filter((p) => p.pagado).length,
        falta: partes.filter((p) => !p.pagado).reduce((s, p) => s + p.total, 0),
      },
    };
  }
  app.get("/mesa/:slug/:codigo/parte/:id/datos", (req, res) => {
    const d = buscarParte(req);
    if (!d) return res.status(404).json({ error: "Esta parte ya no está." });
    revisarPendientes(req.params.slug, [d.parte]);
    res.json(parteConCuenta(req.params.slug, d));
  });
  app.get("/mesa/:slug/:codigo/parte/:id", (req, res) => {
    const d = buscarParte(req);
    if (!d) return paginaMensaje(res, 404, "Esta parte ya no está", "Puede que cambiaran la división de la cuenta. Pide el enlace nuevo o paga con el mesero.");
    const base = `/mesa/${encodeURIComponent(req.params.slug)}/${d.ctx.mesa.codigo}`;
    const datos = {
      base, negocio: d.ctx.negocio.nombre, sistema: SISTEMAS[sistemaActivo(req.params.slug, d.ctx.rest)] || "",
      pruebaPago: (d.ctx.rest[sistemaActivo(req.params.slug, d.ctx.rest)] || {}).ambiente === "test",
      parte: parteConCuenta(req.params.slug, d), datos: `${base}/parte/${encodeURIComponent(d.parte.id)}/datos`,
      pagar: `${base}/orden/${encodeURIComponent(d.parte.id)}/pagar`, aviso: `${base}/aviso`,
      general: !!d.ctx.general,
    };
    res.send(pagina(`Tu parte — ${d.ctx.negocio.nombre}`, `
      .content{max-width:460px;padding:24px 16px 60px;}
      .pt-monto{font-size:2.4rem;font-weight:800;margin:6px 0;font-variant-numeric:tabular-nums;}
      .pt-barra{height:12px;border-radius:99px;background:var(--r-tenue);overflow:hidden;margin:10px 0 6px;}
      .pt-barra span{display:block;height:100%;background:${MARCA.verde};border-radius:99px;transition:width .4s;}
      .pt-estado{border-radius:12px;padding:12px 14px;font-weight:700;margin:12px 0;background:var(--r-tenue);}
      .pt-estado.alerta{background:#fff3cd;color:#5c4400;}
      .pt-pagar{display:flex;align-items:center;justify-content:center;min-height:56px;border-radius:16px;background:${MARCA.verdeOscuro};color:#fff;font-weight:800;font-size:1.05rem;text-decoration:none;margin-top:12px;}
      .pt-items{margin:8px 0 0;padding-left:18px;}
    `, `
      <div class="content">
        <p class="r-suave" style="margin:0;">${escaparHtml(d.ctx.negocio.nombre)} · ${escaparHtml(d.cu.mesa || "")}</p>
        <h1 class="titulo-pagina" id="pt-titulo" style="margin:4px 0 0;">Tu parte de la cuenta</h1>
        <div class="r-caja" style="margin-top:14px;">
          <div class="pt-monto" id="pt-monto"></div>
          <ul class="pt-items r-suave" id="pt-items" hidden></ul>
          <div class="pt-barra" aria-hidden="true"><span id="pt-barra"></span></div>
          <div class="r-suave" id="pt-avance" role="status"></div>
          <div class="pt-estado" id="pt-estado" role="status"></div>
          <div id="pt-acciones"></div>
        </div>
        <p class="r-suave" id="pt-nota"></p>
      </div>
      <script>(${clienteParte.toString()})(${jsonScript(datos)});</script>`));
  });

  // Mercado Pago y Bold: crea el cobro en la cuenta del restaurante, o sigue con
  // el que ya está abierto. Nunca deja dos cobros abiertos para un pedido.
  async function irAPagar(req, res, base) {
    const { slug, id } = req.params;
    const leerTodo = () => {
      const ctx = buscarMesa(req);
      const comandas = ctx && leerComandas(slug);
      const orden = comandas && cobrables(comandas).find((o) => o.id === id && o.mesaCodigo === ctx.mesa.codigo);
      return orden ? { ctx, comandas, orden, sistema: sistemaActivo(slug, ctx.rest) } : null;
    };
    const enCurso = () => paginaMensaje(res, 409, "Estamos revisando tu pago anterior", "No pagues de nuevo. Espera unos minutos o acércate a la caja.");
    const noAbrio = () => paginaMensaje(res, 502, "No pudimos abrir el pago", "No se hizo ningún cobro. Inténtalo otra vez o paga en la caja.");

    let d = leerTodo();
    let intento = d && ultimoIntento(d.orden);
    if (intento && !intento.estado && intento.sistema && !SOLO_AVISOS.includes(intento.sistema)) {
      if (!(await revisarIntento(slug, id, intento.referencia))) return enCurso();
      d = leerTodo();
      intento = d && ultimoIntento(d.orden);
    }
    if (!d || !puedePagarEnLinea(slug, d.ctx.rest, d.orden)) return res.redirect(303, base);
    const { sistema } = d;
    // Ahora cobra con Wompi y el cobro anterior ya se cerró: sigue por su camino.
    if (sistema === "wompi" && !(intento && !intento.estado)) return res.redirect(303, `${base}/orden/${id}/pagar`);
    if (intento && !intento.estado) {
      const abierto = SOLO_AVISOS.includes(intento.sistema) || !intento.sistema ? new Date(intento.vence) > new Date() : true;
      if (abierto) {
        if (intento.sistema !== sistema) return enCurso(); // empezó con otro sistema
        const con = await conexionActual(slug, sistema);
        if (!con || cuentaDe(sistema, con) !== intento.cuenta || con.ambiente !== intento.ambiente) return enCurso();
        return res.redirect(303, intento.url);
      }
    }
    const numero = (d.orden.intentosPago || []).length + 1;
    if (numero > MAX_INTENTOS_PAGO) return paginaMensaje(res, 429, "Demasiados intentos", "Acércate a la caja para pagar.");

    const con = await conexionActual(slug, sistema);
    if (!con) return noAbrio();
    // PlacetoPay lleva una referencia más corta, por si limita su tamaño.
    const referencia = sistema === "placetopay" ? `t-${id.slice(0, 24)}-${numero}` : `tapinmenu-${id}-${numero}`;
    const vence = Date.now() + MINUTOS_PAGO * 60 * 1000;
    const creado = await crearCobro(sistema, con, d.orden, referencia, vence, `${req.protocol}://${req.get("host")}${volverA(base, d.orden)}`, {
      ip: String(req.ip || "").replace(/^::ffff:/, "").slice(0, 46) || "127.0.0.1",
      navegador: String(req.get("user-agent") || "navegador").slice(0, 255),
    });
    if (!creado) return noAbrio();
    // PayU se abre con un formulario: Tapin muestra una página que lo envía.
    if (creado.formulario) creado.url = `${base}/orden/${id}/ir-a-pagar`;

    // Pudo cambiar mientras se creaba (pagó en la caja, lo cancelaron, cambió la
    // cuenta). En ese caso no se entrega el enlace, y nadie puede pagarlo.
    const ahora = leerTodo();
    const conAhora = ahora && conexion(slug, ahora.ctx.rest, sistema);
    if (!ahora || ahora.sistema !== sistema || !conAhora || cuentaDe(sistema, conAhora) !== cuentaDe(sistema, con)
      || ahora.orden.total !== d.orden.total || !puedePagarEnLinea(slug, ahora.ctx.rest, ahora.orden)) {
      return res.redirect(303, base);
    }
    ahora.orden.intentosPago = ahora.orden.intentosPago || [];
    ahora.orden.intentosPago.push({
      sistema, referencia, ambiente: con.ambiente, cuenta: cuentaDe(sistema, con),
      cobro: creado.cobro, url: creado.url, estado: "", vence: new Date(vence).toISOString(),
      ...(creado.formulario ? { formulario: creado.formulario } : {}),
    });
    guardarComandas(slug, ahora.comandas);
    res.redirect(303, creado.url);
  }

  // A dónde vuelve el cliente después de pagar: la parte vuelve a su propia página.
  const volverA = (base, x) => (esParte(x) ? `${base}/parte/${encodeURIComponent(x.id)}` : `${base}/volver`);

  // Manda a la página de pago del sistema que usa el restaurante. El monto sale
  // del pedido (o de la parte) guardado, así que no se puede cambiar desde el celular.
  app.get("/mesa/:slug/:codigo/orden/:id/pagar", limitePorEnlace(40, 400), (req, res, next) => {
    const { slug, id } = req.params;
    const ctx = buscarMesa(req);
    const comandas = ctx && leerComandas(slug);
    const orden = comandas && cobrables(comandas).find((o) => o.id === id && o.mesaCodigo === ctx.mesa.codigo);
    if (!orden) return paginaMensaje(res, 404, "Pedido no encontrado", "Acércate a la caja.");
    const base = `/mesa/${encodeURIComponent(slug)}/${ctx.mesa.codigo}`;
    const previo = ultimoIntento(orden);
    const previoExterno = !!(previo && !previo.estado && previo.sistema && previo.sistema !== "wompi");
    if (!previoExterno && !puedePagarEnLinea(slug, ctx.rest, orden)) return res.redirect(303, base);
    const yaNoHay = inventario.yaNoHay(slug, orden);
    if (yaNoHay) return paginaMensaje(res, 409, "Ya no alcanza", `Pasó mucho tiempo sin pagar y se vendió: ${yaNoHay.nombre}. No se cobró nada. Haz un pedido nuevo.`);
    if (previoExterno || sistemaActivo(slug, ctx.rest) !== "wompi") {
      return conTurno(`pagar:${slug}:${id}`, () => irAPagar(req, res, base)).catch(next);
    }
    const cred = credenciales(slug, ctx.rest);

    // Se reutiliza el intento que sigue en curso, para no abrir dos cobros a la
    // vez. Wompi no deja repetir una referencia terminada: ahí se crea otra.
    let intento = ultimoIntento(orden);
    if (!intento || intento.estado || intento.ambiente !== cred.ambiente || new Date(intento.vence) <= new Date()) {
      orden.intentosPago = orden.intentosPago || [];
      if (orden.intentosPago.length >= MAX_INTENTOS_PAGO) {
        return paginaMensaje(res, 429, "Demasiados intentos", "Acércate a la caja para pagar.");
      }
      intento = {
        referencia: `tapinmenu-${orden.id}-${orden.intentosPago.length + 1}`,
        ambiente: cred.ambiente, estado: "",
        vence: new Date(Date.now() + MINUTOS_PAGO * 60 * 1000).toISOString(),
      };
      orden.intentosPago.push(intento);
      guardarComandas(slug, comandas);
    }
    const centavos = String(orden.total * 100);
    const datos = new URLSearchParams({
      "public-key": cred.publica, currency: "COP", "amount-in-cents": centavos, reference: intento.referencia,
      "signature:integrity": sha256(intento.referencia + centavos + "COP" + intento.vence + cred.integridad),
      "redirect-url": `${req.protocol}://${req.get("host")}${volverA(base, orden)}`,
      "expiration-time": intento.vence,
    });
    res.redirect(303, `https://checkout.wompi.co/p/?${datos}`);
  });
  // PayU: envía el formulario firmado a su página oficial. Solo el cobro abierto.
  app.get("/mesa/:slug/:codigo/orden/:id/ir-a-pagar", limitePorEnlace(40, 400), (req, res) => {
    const { slug, id } = req.params;
    const ctx = buscarMesa(req);
    const orden = ctx && cobrables(leerComandas(slug)).find((o) => o.id === id && o.mesaCodigo === ctx.mesa.codigo);
    if (!orden) return paginaMensaje(res, 404, "Pedido no encontrado", "Acércate a la caja.");
    const base = `/mesa/${encodeURIComponent(slug)}/${ctx.mesa.codigo}`;
    const i = ultimoIntento(orden);
    const con = conexion(slug, ctx.rest, "payu");
    if (!i || i.sistema !== "payu" || i.estado || !i.formulario || orden.pagado || orden.devolver || orden.estado === "cancelado"
      || sistemaActivo(slug, ctx.rest) !== "payu" || !con || cuentaDe("payu", con) !== i.cuenta || con.ambiente !== i.ambiente
      || paginaOficial(i.formulario.accion, ["payulatam.com"]) !== PAYU[i.ambiente].pagar) {
      return res.redirect(303, base);
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const e = escaparHtml;
    const campos = Object.entries(i.formulario.campos).map(([k, v]) => `<input type="hidden" name="${e(k)}" value="${e(v)}">`).join("");
    res.send(pagina("Ir a pagar", ESTILO, `<main style="max-width:420px;margin:60px auto;padding:0 18px;text-align:center;">
      <form id="ir-payu" method="POST" action="${e(i.formulario.accion)}">${campos}
        <p>Te llevamos a PayU para pagar ${e(pesos(orden.total))}.</p>
        <button type="submit" class="r-btn">Ir a pagar con PayU</button>
      </form>
      <script>document.getElementById("ir-payu").submit();</script></main>`));
  });

  // Al volver de pagar no se confirma nada: la página espera la confirmación.
  app.get("/mesa/:slug/:codigo/volver", (req, res) => {
    res.redirect(303, `/mesa/${encodeURIComponent(req.params.slug)}/${encodeURIComponent(req.params.codigo)}`);
  });

  // Comprueba la firma de un aviso con el secreto de eventos del restaurante.
  function avisoAutentico(aviso, cred) {
    const firma = aviso && aviso.signature;
    if (!firma || !Array.isArray(firma.properties) || firma.properties.length > 20) return false;
    // Si Wompi no firma estos datos, no se puede confiar en ellos.
    if (!["transaction.id", "transaction.status", "transaction.amount_in_cents"].every((p) => firma.properties.includes(p))) return false;
    const valores = firma.properties.map((ruta) => String(ruta).split(".")
      .reduce((o, k) => (o && typeof o === "object" ? propio(o, k) : undefined), aviso.data));
    if (valores.some((v) => !["string", "number", "boolean"].includes(typeof v))) return false;
    return iguales(sha256(valores.join("") + aviso.timestamp + cred.eventos), String(firma.checksum).toLowerCase());
  }

  // Cada restaurante pone esta dirección como "URL de eventos" en su Wompi.
  app.post("/webhook/wompi/restaurante/:slug", (req, res) => {
    const { slug } = req.params;
    const aviso = req.body;
    if (!obtenerNegocio(slug)) return res.status(404).json({ ok: false });
    const rest = leerRestaurante(slug);
    // Se acepta aunque los pagos estén apagados: puede llegar uno ya empezado.
    const cred = credenciales(slug, rest);
    if (!cred || !avisoAutentico(aviso, cred)) return res.status(400).json({ ok: false });
    rest.wompi.ultimoAviso = new Date().toISOString();
    guardarRestaurante(slug, rest);

    // Desde aquí se responde 200: el aviso es real, aunque no sea de un pedido
    // de Tapin (el restaurante puede usar su cuenta para otras ventas).
    const tx = aviso.data.transaction;
    const ambiente = { prod: "prod", test: "test" }[aviso.environment];
    if (aviso.event !== "transaction.updated" || ambiente !== cred.ambiente || !/^[\w-]{1,80}$/.test(tx.id)) return res.json({ ok: true });
    const comandas = leerComandas(slug);
    let intento;
    const orden = cobrables(comandas).find((o) => (intento = (o.intentosPago || [])
      .find((i) => i.referencia === tx.reference && i.ambiente === ambiente)));
    if (!orden) return res.json({ ok: true });
    if (tx.currency !== "COP" || tx.amount_in_cents !== orden.total * 100) {
      console.error(`[pagos] ${slug}: el monto o la moneda no coincide con el pedido ${orden.id}`);
      return res.json({ ok: true });
    }
    // Una transacción solo puede pagar un pedido (o una parte), aunque el aviso se repita.
    const deOtro = cobrables(comandas).some((o) => o !== orden && (o.transacciones || []).some((x) => x.id === tx.id));
    if (!deOtro && aplicarTransaccion(orden, intento, tx)) {
      orden.actualizadaEl = new Date().toISOString();
      trasCobro(comandas, orden);
      guardarComandas(slug, comandas);
    }
    res.json({ ok: true });
  });

  // Redeban (GlobalPay): el restaurante le pide a GlobalPay que envíe sus avisos
  // a esta dirección. Se aceptan las dos firmas que documentan (HMAC y la antigua MD5).
  function avisoRedebanAutentico(aviso, con) {
    const tx = aviso && aviso.transaction, usuario = aviso && aviso.user;
    if (!tx || !usuario || typeof tx.stoken !== "string" || String(tx.application_code) !== con.codigo) return false;
    const base = `${tx.id}_${tx.application_code}_${usuario.id}`;
    const firma = tx.stoken.toLowerCase();
    return iguales(crypto.createHmac("sha256", con.llave).update(base).digest("hex"), firma)
      || iguales(crypto.createHash("md5").update(`${base}_${con.llave}`).digest("hex"), firma);
  }
  const ESTADOS_REDEBAN = { 0: "PENDING", 1: "APPROVED", 2: "VOIDED", 4: "DECLINED" };
  app.post("/webhook/redeban/restaurante/:slug", (req, res) => {
    const { slug } = req.params;
    const aviso = req.body;
    if (!obtenerNegocio(slug)) return res.status(404).json({ ok: false });
    const con = conexion(slug, leerRestaurante(slug), "redeban");
    // 203 es lo que GlobalPay espera cuando la firma no sirve.
    if (!con || !avisoRedebanAutentico(aviso, con)) return res.status(203).json({ ok: false });
    const tx = aviso.transaction;
    const estado = ESTADOS_REDEBAN[String(tx.status)];
    const idTx = String(tx.id);
    if (!estado || !/^[\w-]{1,70}$/.test(idTx)) return res.json({ ok: true });
    const comandas = leerComandas(slug);
    let intento;
    const orden = cobrables(comandas).find((o) => (intento = (o.intentosPago || [])
      .find((i) => i.sistema === "redeban" && i.referencia === tx.dev_reference)));
    // Puede ser una venta del restaurante que no es de Tapin: se responde 200.
    if (!orden || String(aviso.user.id) !== orden.id || intento.ambiente !== con.ambiente
      || intento.cuenta !== cuentaDe("redeban", con)) return res.json({ ok: true });
    if (Number(tx.amount) !== orden.total) {
      console.error(`[pagos] ${slug}: el monto de Redeban no coincide con el pedido ${orden.id}`);
      return res.json({ ok: true });
    }
    const t = { id: `redeban-${idTx}`, status: estado };
    const deOtro = cobrables(comandas).some((o) => o !== orden && (o.transacciones || []).some((x) => x.id === t.id));
    if (!deOtro && aplicarTransaccion(orden, intento, t)) {
      orden.actualizadaEl = new Date().toISOString();
      trasCobro(comandas, orden);
      guardarComandas(slug, comandas);
    }
    res.json({ ok: true });
  });

  // Devuelve true si algo cambió. Los avisos pueden repetirse o llegar en desorden.
  function aplicarTransaccion(orden, intento, tx) {
    if (!["PENDING", "APPROVED", "DECLINED", "VOIDED", "ERROR"].includes(tx.status)) return false;
    orden.transacciones = orden.transacciones || [];
    let guardada = orden.transacciones.find((x) => x.id === tx.id);
    const previo = guardada ? guardada.estado : "";
    // Lo aprobado solo puede pasar a anulado; lo demás ya terminado no cambia.
    if (previo === tx.status || (previo === "APPROVED" && tx.status !== "VOIDED")
      || ["VOIDED", "DECLINED", "ERROR"].includes(previo)) return false;
    if (guardada) guardada.estado = tx.status;
    else orden.transacciones.push((guardada = { id: tx.id, estado: tx.status }));
    intento.estado = tx.status;

    if (intento.ambiente === "test") { // nunca cuenta como dinero real
      if (tx.status === "APPROVED") orden.pagoPrueba = true;
      return true;
    }
    if (tx.status === "APPROVED") {
      if (orden.pagado || orden.estado === "cancelado") {
        orden.devolver = (orden.devolver || 0) + orden.total;
        Object.assign(orden, { devolverEn: nombreSistema(intento), devolverTx: tx.id });
        if (!orden.pagoTx) orden.pagoTx = tx.id;
      } else {
        Object.assign(orden, { pagado: true, pagoTx: tx.id, pagadoCon: nombreSistema(intento), pago: EN_LINEA });
        delete orden.pagoAnulado;
      }
    } else if (tx.status === "VOIDED" && previo === "APPROVED") {
      if (orden.devolver) {
        orden.devolver = Math.max(0, orden.devolver - orden.total);
      } else if (orden.pagoTx === tx.id && orden.estado !== "cancelado") {
        Object.assign(orden, { pagado: false, pagoAnulado: true });
        delete orden.pagoTx;
      }
    }
    return true;
  }

  app.post("/mesa/:slug/:codigo/aviso", limitePorEnlace(10, 100), (req, res) => {
    const ctx = buscarMesa(req);
    if (!ctx) return res.status(404).json({ error: "Mesa no encontrada." });
    if (!recibePedidos(ctx)) return res.status(409).json({ error: "Acércate a la caja, por favor." });
    const tipo = req.body && req.body.tipo;
    if (tipo !== "cuenta" && tipo !== "ayuda") return res.status(400).json({ error: "Aviso no válido." });
    const nombreMesa = nombreDeMesa(ctx, req.body.mesa);
    if (!nombreMesa) return res.status(400).json({ error: "Elige en qué mesa estás." });
    const comandas = leerComandas(req.params.slug);
    if (!comandas.avisos.some((a) => a.mesaCodigo === ctx.mesa.codigo && a.mesa === nombreMesa && a.tipo === tipo)) {
      comandas.avisos.push({
        id: aleatorio(8), tipo, mesaCodigo: ctx.mesa.codigo, mesa: nombreMesa, creadoEl: new Date().toISOString(),
      });
      guardarComandas(req.params.slug, comandas);
    }
    res.json({ ok: true });
  });

  // ==================== EQUIPO: COCINA / CAJA Y MESEROS ====================
  // Nadie del equipo tiene una clave propia. El dueño (o su encargado) guarda
  // un PIN de activación de 8 cifras y lo escribe ÉL MISMO en el celular o la
  // tablet de cada persona. Ese equipo recibe un pase propio (cookie HttpOnly,
  // nunca en un enlace) que el dueño ve en su panel y puede quitar.
  //  - Del PIN solo se guarda una huella (scrypt); se muestra una sola vez.
  //  - Tras 5 PIN malos, la activación del negocio se bloquea 15 minutos y
  //    el dueño ve la alerta en su panel (además del límite por IP).
  //  - Cada pase vence a los 30 días, o a los 14 sin uso; se guarda solo su huella.
  //  - Cobros, cancelaciones y devoluciones quedan anotados con el nombre del equipo.
  // Siguen funcionando si se deshabilita el servicio, para terminar lo abierto.
  const PERFILES = {
    cocina: { nombre: "Cocina y caja" },
    mesero: { nombre: "Meseros" },
  };
  const esPerfil = (r) => typeof r === "string" && Object.prototype.hasOwnProperty.call(PERFILES, r);
  const DIA = 24 * 60 * 60 * 1000;
  const VIGENCIA_EQUIPO = 30 * DIA, SIN_USO_MAX = 14 * DIA, MAX_EQUIPOS = 30, MAX_ACTIVIDAD = 200;
  const MAX_FALLOS_PIN = 5, BLOQUEO_PIN = 15 * 60 * 1000;
  const nuevoPin = () => String(crypto.randomInt(0, 100000000)).padStart(8, "0");
  const huellaPin = (pin, sal) => crypto.scryptSync(String(pin), sal, 32).toString("hex");
  const huellaPase = (t) => crypto.createHash("sha256").update(t).digest("hex");
  const cookieEquipo = (slug) => `tapin_eq_${slug}`;
  const ahoraIso = () => new Date().toISOString();

  function leerCookie(req, nombre) {
    for (const parte of String(req.headers.cookie || "").split(";")) {
      const i = parte.indexOf("=");
      if (i > 0 && parte.slice(0, i).trim() === nombre) return parte.slice(i + 1).trim();
    }
    return "";
  }
  const vigente = (d, ahora) =>
    ahora - Date.parse(d.creado) < VIGENCIA_EQUIPO && ahora - Date.parse(d.usado || d.creado) < SIN_USO_MAX;
  // Quita los pases vencidos. Devuelve true si cambió algo.
  function limpiarEquipos(rest) {
    const antes = (rest.dispositivos || []).length;
    const ahora = Date.now();
    rest.dispositivos = (rest.dispositivos || []).filter((d) => vigente(d, ahora));
    return rest.dispositivos.length !== antes;
  }
  function anotar(rest, quien, que) {
    rest.actividad = [{ cuando: ahoraIso(), quien: String(quien).slice(0, 60), que: String(que).slice(0, 200) }, ...(rest.actividad || [])]
      .slice(0, MAX_ACTIVIDAD);
  }
  // "Android · Chrome": ayuda al dueño a reconocer un equipo que no es suyo.
  function aparatoDe(ua) {
    const s = String(ua || "");
    const so = /iPhone|iPad/.test(s) ? "iPhone/iPad" : /Android/.test(s) ? "Android" : /Windows/.test(s) ? "Windows"
      : /Mac OS/.test(s) ? "Mac" : /Linux/.test(s) ? "Linux" : "Otro";
    const nav = /Edg\//.test(s) ? "Edge" : /SamsungBrowser/.test(s) ? "Samsung Internet" : /Firefox\//.test(s) ? "Firefox"
      : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : "navegador";
    return `${so} · ${nav}`;
  }
  // El equipo activado en este navegador para ese negocio, o null.
  function equipoDe(req, slug) {
    const m = /^([a-f0-9]{16})\.([A-Za-z0-9_-]{43})$/.exec(leerCookie(req, cookieEquipo(slug)));
    if (!m) return null;
    const rest = leerRestaurante(slug);
    const d = (rest.dispositivos || []).find((x) => x.id === m[1]);
    if (!d || !iguales(huellaPase(m[2]), d.pase) || !vigente(d, Date.now())) return null;
    return { rest, d };
  }
  const negocioValido = (slug) => typeof slug === "string" && !(slug in Object.prototype) && obtenerNegocio(slug);

  // Quién está pidiendo: { nombre, id } o null. El enlace directo de la cocina
  // (clave en el enlace) sigue sirviendo mientras el dueño no lo apague.
  function personalAutorizado(req, rol) {
    const slug = req.params.slug;
    if (!negocioValido(slug)) return null;
    const eq = equipoDe(req, slug);
    if (eq && eq.d.rol === rol) {
      // Marca el uso, sin escribir el archivo en cada consulta.
      if (Date.now() - Date.parse(eq.d.usado || 0) > 5 * 60 * 1000) {
        eq.d.usado = ahoraIso();
        guardarRestaurante(slug, eq.rest);
      }
      return { nombre: eq.d.nombre, id: eq.d.id };
    }
    if (rol === "cocina") {
      const rest = eq ? eq.rest : leerRestaurante(slug);
      const clave = req.get("x-cocina-clave") || (typeof req.query.k === "string" ? req.query.k : "");
      if (!rest.enlaceCocinaApagado && iguales(clave, rest.claveCocina)) return { nombre: "Enlace directo de la cocina", id: "" };
    }
    return null;
  }
  const exigirPersonal = (rol) => (req, res, next) => {
    const quien = personalAutorizado(req, rol);
    if (!quien) return res.status(401).json({ error: "Este equipo ya no tiene acceso. Pídele al dueño o encargado que lo active de nuevo." });
    req.quien = quien;
    next();
  };
  const exigirCocina = exigirPersonal("cocina");
  const exigirMesero = exigirPersonal("mesero");

  // ---------- Activar un equipo con el PIN ----------
  // Tras MAX_FALLOS_PIN fallos, se bloquea solo esa conexión (IP) en ese
  // negocio: un extraño ya no puede dejar sin activar al equipo de verdad.
  // Si llegan muchos fallos de muchas IP a la vez, se bloquea todo el negocio.
  // (Con un PIN de 8 cifras, 30 intentos cada 15 minutos no alcanzan a adivinarlo.)
  const MAX_FALLOS_NEGOCIO = 30;
  const fallosPin = new Map(); // "slug|ip" o "slug" -> { n, hasta }
  const olvidarFallosPin = (slug) => {
    for (const k of fallosPin.keys()) if (k === slug || k.startsWith(`${slug}|`)) fallosPin.delete(k);
  };
  const fallosVigentes = (f, ahora) => (f && f.hasta > ahora ? f.n : 0);
  // Acepta el código del negocio (como sale en el panel), su enlace de Tapin
  // o el del equipo. Los códigos distinguen mayúsculas: prueba tal cual y en mayúsculas.
  function buscarCodigoNegocio(v) {
    const limpio = String(v || "").trim()
      .replace(/^https?:\/\/[^/]+\//i, "").replace(/^(equipo|mi-panel|r|menu|mesa|cocina|mesero)\//i, "").replace(/[/?#].*$/, "");
    for (const slug of [limpio, limpio.toUpperCase()]) {
      if (/^[A-Za-z0-9_-]{2,60}$/.test(slug) && !(slug in Object.prototype) && obtenerNegocio(slug)) return slug;
    }
    return limpio ? null : "";
  }

  app.get("/equipo", (req, res) => {
    const slug = buscarCodigoNegocio(req.query.negocio);
    const rol = esPerfil(req.query.rol) ? req.query.rol : "";
    if (slug === "") return res.redirect(303, "/entrar");
    if (!slug) {
      return paginaMensaje(res, 404, "No encontramos ese negocio", "Revisa el código del negocio. El dueño lo ve en su panel, en la sección Equipo.");
    }
    res.redirect(303, `/equipo/${encodeURIComponent(slug)}${rol ? `?rol=${rol}` : ""}`);
  });

  function paginaEquipo(res, negocio, slug, rol, error, previo = {}, activo = null) {
    const e = escaparHtml;
    const s = e(encodeURIComponent(slug));
    const opcion = (r, titulo, detalle) => `
      <label class="eq-rol"><input type="radio" name="rol" value="${r}" required${rol === r ? " checked" : ""}>
        <span><b>${titulo}</b><small>${detalle}</small></span></label>`;
    const cuerpo = activo ? `
        <div class="r-caja">
          <p><b>Este equipo ya está activado</b></p>
          <p>${e(activo.nombre)} · ${e(PERFILES[activo.rol].nombre)}</p>
          <a class="r-btn" style="display:block;text-align:center;text-decoration:none;" href="/${activo.rol}/${s}">Abrir mi pantalla</a>
        </div>
        <form method="POST" action="/equipo/${s}/salir" data-confirmar="Para volver a usar este equipo, el dueño o encargado tendrá que activarlo otra vez. ¿Salir?">
          <button type="submit" class="r-btn claro" style="width:100%;">Salir y desactivar este equipo</button>
        </form>` : `
        <p class="r-suave">Activa este celular o tablet una sola vez. <b>El dueño o el encargado escribe el PIN de activación aquí mismo</b>; nadie más debe conocerlo.</p>
        ${error ? `<div class="r-error" role="alert">${e(error)}</div>` : ""}
        <form method="POST" action="/equipo/${s}" autocomplete="off">
          ${opcion("cocina", "Cocina y caja", "Preparar pedidos y marcar pagos")}
          ${opcion("mesero", "Mesero", "Llevar lo listo, atender mesas y cobrar")}
          <label>¿Quién usará este equipo?<input class="r-campo" name="nombre" maxlength="40" required placeholder="Ej: Carlos o Tablet de la cocina" value="${e(previo.nombre || "")}"></label>
          <label>PIN de activación (lo escribe el dueño o encargado)<input class="r-campo eq-pin" name="pin" type="password" inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="off" required placeholder="••••••••"></label>
          <button type="submit" class="r-btn" style="width:100%;">Activar este equipo</button>
        </form>`;
    res.status(error ? 401 : 200).send(pagina(`Equipo — ${negocio.nombre}`, `
      .content{max-width:460px;}
      .eq-rol{display:flex;gap:12px;align-items:center;border:1px solid var(--r-borde);border-radius:12px;padding:14px;margin-bottom:10px;cursor:pointer;background:var(--r-caja);}
      .eq-rol:has(input:checked){border-color:${MARCA.verdeOscuro};box-shadow:0 0 0 2px ${MARCA.verdeOscuro} inset;}
      .eq-rol input{width:20px;height:20px;accent-color:${MARCA.verdeOscuro};}
      .eq-rol span{display:flex;flex-direction:column;}
      .eq-rol small{color:var(--r-suave);}
      .eq-pin{font-size:1.6rem;letter-spacing:.4em;text-align:center;}
    `, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <div class="content">
        <h1 class="titulo-pagina">${e(negocio.nombre)}</h1>
        ${cuerpo}
        <p class="r-suave" style="margin-top:18px;">¿Eres el dueño? <a href="/mis-negocios">Entra a tu panel</a>.</p>
      </div>
      <script>document.querySelectorAll("form[data-confirmar]").forEach(function (f) {
        f.addEventListener("submit", function (ev) { if (!confirm(f.dataset.confirmar)) ev.preventDefault(); });
      });</script>`));
  }

  app.get("/equipo/:slug", (req, res) => {
    const { slug } = req.params;
    const negocio = negocioValido(slug);
    if (!negocio) return paginaMensaje(res, 404, "Negocio no encontrado", "Revisa el enlace o el código del negocio.");
    const eq = equipoDe(req, slug);
    paginaEquipo(res, negocio, slug, esPerfil(req.query.rol) ? req.query.rol : "", "", {}, eq && eq.d);
  });

  app.post("/equipo/:slug", limitarIntentos(10, 15), (req, res) => {
    const { slug } = req.params;
    const negocio = negocioValido(slug);
    if (!negocio) return paginaMensaje(res, 404, "Negocio no encontrado", "Revisa el enlace o el código del negocio.");
    const body = req.body || {};
    const rol = esPerfil(body.rol) ? body.rol : "";
    const nombre = texto(body.nombre, 40).replace(/[\u0000-\u001f\u007f]/g, "");
    const fallar = (msg) => paginaEquipo(res, negocio, slug, rol, msg, { nombre });
    if (!rol) return fallar("Elige si este equipo es de cocina o de mesero.");
    if (!nombre) return fallar("Escribe quién usará este equipo.");
    const ahora = Date.now();
    for (const [k, f] of fallosPin) if (f.hasta < ahora) fallosPin.delete(k);
    const claveIp = `${slug}|${String(req.ip || "")}`;
    const deIp = fallosVigentes(fallosPin.get(claveIp), ahora);
    const delNegocio = fallosVigentes(fallosPin.get(slug), ahora);
    if (deIp >= MAX_FALLOS_PIN || delNegocio >= MAX_FALLOS_NEGOCIO) {
      return fallar("La activación quedó bloqueada 15 minutos por varios PIN incorrectos. El dueño ya puede verlo en su panel.");
    }
    const rest = leerRestaurante(slug);
    const p = rest.pinActivacion;
    if (!p || !p.huella) {
      return fallar("El dueño todavía no ha creado el PIN de activación. Lo hace en su panel, en la sección Cocina y equipo.");
    }
    const pin = texto(body.pin, 8);
    if (!/^[0-9]{8}$/.test(pin) || !iguales(huellaPin(pin, p.sal), p.huella)) {
      fallosPin.set(claveIp, { n: deIp + 1, hasta: ahora + BLOQUEO_PIN });
      fallosPin.set(slug, { n: delNegocio + 1, hasta: ahora + BLOQUEO_PIN });
      let alerta = "";
      if (deIp + 1 === MAX_FALLOS_PIN) alerta = `${MAX_FALLOS_PIN} PIN de activación incorrectos seguidos desde un mismo equipo (${aparatoDe(req.get("user-agent"))}). Ese equipo quedó bloqueado 15 minutos.`;
      if (delNegocio + 1 === MAX_FALLOS_NEGOCIO) alerta = `${MAX_FALLOS_NEGOCIO} PIN de activación incorrectos en pocos minutos desde varios equipos. La activación se bloqueó 15 minutos para todos.`;
      if (alerta) {
        anotar(rest, "Alerta", alerta);
        rest.alertaEquipo = ahoraIso();
        guardarRestaurante(slug, rest);
      }
      return fallar("PIN de activación incorrecto.");
    }
    fallosPin.delete(claveIp);
    limpiarEquipos(rest);
    if (rest.dispositivos.length >= MAX_EQUIPOS) {
      return fallar(`Ya hay ${MAX_EQUIPOS} equipos activados. El dueño debe quitar alguno en su panel.`);
    }
    // Si este navegador ya tenía un pase de este negocio, se reemplaza.
    const anterior = equipoDe(req, slug);
    if (anterior) rest.dispositivos = rest.dispositivos.filter((d) => d.id !== anterior.d.id);
    const id = aleatorio(8);
    const pase = crypto.randomBytes(32).toString("base64url");
    const creado = ahoraIso();
    rest.dispositivos.push({ id, pase: huellaPase(pase), nombre, rol, creado, usado: creado, aparato: aparatoDe(req.get("user-agent")) });
    anotar(rest, nombre, `Equipo activado como ${PERFILES[rol].nombre} (${aparatoDe(req.get("user-agent"))})`);
    guardarRestaurante(slug, rest);
    res.setHeader("Set-Cookie", `${cookieEquipo(slug)}=${id}.${pase}; Max-Age=${VIGENCIA_EQUIPO / 1000}; Path=/; HttpOnly; Secure; SameSite=Lax`);
    res.redirect(303, `/${rol}/${encodeURIComponent(slug)}`);
  });

  // La persona cierra su sesión: el pase se borra y deja de servir.
  app.post("/equipo/:slug/salir", (req, res) => {
    const { slug } = req.params;
    if (!negocioValido(slug)) return paginaMensaje(res, 404, "Negocio no encontrado", "Revisa el enlace o el código del negocio.");
    const eq = equipoDe(req, slug);
    if (eq) {
      eq.rest.dispositivos = eq.rest.dispositivos.filter((d) => d.id !== eq.d.id);
      anotar(eq.rest, eq.d.nombre, "Salió y desactivó su equipo");
      guardarRestaurante(slug, eq.rest);
    }
    res.setHeader("Set-Cookie", `${cookieEquipo(slug)}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
    res.redirect(303, `/equipo/${encodeURIComponent(slug)}`);
  });

  // ---------- /entrar: cada quien elige su perfil ----------
  // La entrada única ahora es /mis-negocios (con "¿Quién eres?"). El navegador
  // conserva el #cocina / #mesero al seguir la redirección.
  app.get("/entrar", (req, res) => res.redirect(302, "/mis-negocios"));
  // ---------- Pantallas del equipo ----------
  // Cocina: todo el flujo. Mesero: lo listo para llevar, los avisos de las
  // mesas y lo que falta por cobrar; lo que está en cocina solo lo ve.
  const COLUMNAS = {
    cocina: [
      [["nuevo"], "Nuevos", "Empezar a preparar"],
      [["preparando"], "Preparando", "Marcar listo"],
      [["listo"], "Listos", "Marcar entregado"],
      [["entregado"], "Por cobrar", null],
    ],
    mesero: [
      [["listo"], "Listos para llevar", "Marcar entregado"],
      [["entregado"], "Por cobrar", null],
      [["nuevo", "preparando"], "En la cocina", null, true],
    ],
  };

  app.get("/mesero/:slug", (req, res) => pantallaEquipo(req, res, "mesero"));
  app.get("/cocina/:slug", (req, res) => pantallaEquipo(req, res, "cocina"));

  function pantallaEquipo(req, res, rol) {
    const quien = personalAutorizado(req, rol);
    if (!quien) {
      if (!negocioValido(req.params.slug)) return paginaMensaje(res, 404, "Negocio no encontrado", "Revisa el enlace.");
      return paginaMensaje(res, 401, "Este equipo no está activado",
        `El dueño o encargado debe activarlo con su PIN en ${req.protocol}://${req.get("host")}/equipo/${req.params.slug}`);
    }
    const negocio = obtenerNegocio(req.params.slug);
    const datos = {
      base: `/${rol}/${encodeURIComponent(req.params.slug)}`,
      // Solo el enlace directo de la cocina lleva clave; los equipos activados usan su pase.
      clave: quien.id ? "" : String(req.query.k || ""),
      columnas: COLUMNAS[rol], rol,
      invalido: `Este equipo ya no tiene acceso. Pídele al dueño o encargado que lo active de nuevo en /equipo/${req.params.slug}`,
    };
    res.send(pagina(`${rol === "mesero" ? "Meseros" : "Cocina"} — ${negocio.nombre}`, `
      .content{max-width:1500px;padding:20px 16px 60px;}
      /* Tablero: una columna por paso; la cuenta va en el título, no repetida arriba. */
      .r-cols{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;align-items:start;}
      @media(max-width:1000px){.r-cols{grid-template-columns:repeat(2,minmax(0,1fr));}}
      .k-barra{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap;margin:0 0 14px;}
      .k-barra .titulo-pagina{margin:0;min-width:0;overflow-wrap:anywhere;}
      .k-barra .r-perfil{margin:0;background:#ffe9b0;color:#3d2c00;font:700 .95rem/1.3 'DM Sans',sans-serif;letter-spacing:0;padding:5px 14px;}
      .k-persona{color:var(--r-suave);font-weight:600;}
      .k-barra .k-hueco{flex:1;}
      .k-barra #sonido{background:#f2b632;border-color:#f2b632;color:#062e1e;}
      .k-barra #sonido.k-activo{background:#6fdc8c;border-color:#6fdc8c;}
      html.tapin-dark body .k-pie .k-fuerte{background:#ffdc7a!important;border-color:#ffdc7a!important;color:#062e1e!important;}
      .k-barra .r-btn{white-space:nowrap;}.k-barra a.r-btn{text-decoration:none;}
      .k-titulo{display:flex;align-items:baseline;gap:8px;margin:0 0 10px;padding:0 0 8px;border-bottom:3px solid var(--k,#9fb3a6);font-size:1.25rem!important;}
      .k-titulo b{font:700 1.5rem/1 'DM Sans',sans-serif;font-variant-numeric:tabular-nums;}.k-titulo em{font-family:'DM Sans',sans-serif;}
      .k-titulo em{margin-left:auto;font-style:normal;font-size:.84rem;color:${MARCA.rojo};}
      html.tapin-dark .k-titulo em{color:#ffb4a9;}
      .k-nuevo{--k:#f2b632;}.k-preparando{--k:${MARCA.verde};}.k-listo{--k:#6fdc8c;}
      .k-vacio{border:2px dashed var(--r-borde);border-radius:14px;padding:22px 14px;text-align:center;color:var(--r-suave);}
      /* La comanda: mesa y platos grandes; el dinero, abajo y tranquilo. */
      .k-com{background:var(--r-caja);border-radius:14px;margin-bottom:12px;overflow:hidden;box-shadow:0 1px 0 var(--r-borde),0 0 0 1px var(--r-borde);}
      .k-tiempo{height:6px;background:var(--r-tenue);}
      .k-tiempo i{display:block;height:100%;width:0;background:${MARCA.verde};}
      .k-pronto .k-tiempo i{background:#f2b632;}.r-tarde .k-tiempo i{background:${MARCA.rojo};width:100%!important;}
      .k-cab{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:12px 14px 10px;}
      .k-cab b{display:block;font-size:1.5rem;line-height:1.1;overflow-wrap:anywhere;}
      .k-cab small{color:var(--r-suave);font-size:.88rem;}
      .k-com .r-tiempo,.k-aviso .r-tiempo{background:none;padding:0;border-radius:0;font-size:1.35rem;line-height:1.15;}
      .k-com.r-tarde{border:0!important;box-shadow:0 0 0 2px ${MARCA.rojo};}
      .k-com.r-tarde .r-tiempo{background:none;color:${MARCA.rojo};}
      html.tapin-dark .k-com.r-tarde .r-tiempo{color:#ffb4a9;}
      .k-estado{display:flex;justify-content:space-between;gap:10px;padding:7px 14px;font-size:.94rem;background:color-mix(in srgb,var(--k,#9fb3a6) 22%,var(--r-caja));border-left:6px solid var(--k,#9fb3a6);}
      .k-estado span{text-align:right;overflow-wrap:anywhere;}
      .k-llama{background:#f2b632;color:#062e1e;font-weight:800;padding:7px 14px;}.k-llama.ayuda{background:${MARCA.rojo};color:#fff;}
      .k-platos{list-style:none;margin:0;padding:4px 14px 12px;}
      .k-platos li{display:grid;grid-template-columns:34px minmax(0,1fr);gap:2px 10px;padding-top:10px;font-size:1.2rem;font-weight:700;line-height:1.25;}
      .k-platos .k-n{display:grid;place-items:center;height:30px;border-radius:8px;background:${MARCA.verdeOscuro};color:#fff;font-size:1.05rem;}
      html.tapin-dark .k-platos .k-n{background:#ffdc7a;color:#062e1e;}
      .k-platos .k-p{padding-top:3px;overflow-wrap:anywhere;}
      .k-platos .k-nota{grid-column:2;justify-self:start;background:#ffe08a;color:#3d2c00;border-radius:6px;padding:3px 9px;font-size:1.05rem;}
      .k-pie{border-top:1px solid var(--r-borde);padding:10px 14px 14px;}
      .k-plata{display:flex;justify-content:space-between;gap:10px;font-size:.92rem;color:var(--r-suave);}
      .k-plata b{color:var(--r-texto);}
      .k-pie .r-acciones{margin-top:10px;}
      .k-pie .r-btn{flex:1 1 auto;white-space:nowrap;padding:10px 12px;}
      .k-pie .k-fuerte{flex:1 1 100%;min-height:54px;font-size:1.08rem;}
      .k-pie .k-leve{border-color:transparent;background:var(--r-tenue);}
      .k-pie .rojo.k-leve{background:none;}
      .k-solo .k-cab b{font-size:1.2rem;}.k-solo .k-platos li{font-size:1rem;font-weight:600;}
      .k-aviso{display:flex;align-items:center;gap:12px;background:#f2b632;color:#062e1e;border-radius:14px;padding:8px 8px 8px 16px;margin-bottom:10px;font-size:1.15rem;}
      .k-aviso.ayuda{background:${MARCA.rojo};color:#fff;}
      .k-aviso .k-que{flex:1;min-width:0;display:grid;grid-template-columns:auto minmax(0,1fr);gap:0 14px;align-items:center;}
      .k-aviso .k-que b{font-size:1.7rem;line-height:1.1;overflow-wrap:anywhere;grid-row:1/3;}
      .k-aviso .k-tipo{font-weight:800;font-size:1.15rem;grid-column:2;grid-row:1;}
      .k-aviso .k-detalle{font-size:.98rem;grid-column:2;grid-row:2;}
      .k-aviso .r-btn{min-height:52px;}
      @media(max-width:700px){.k-aviso{flex-wrap:wrap;padding:12px;}.k-aviso .k-que{flex:1 1 70%;}.k-aviso .r-btn{flex:1 1 100%;}}
      .k-aviso.r-tarde{border:0!important;}.k-aviso.r-tarde .r-tiempo{background:none;color:inherit;}
      .k-tabs{display:none;}
      /* Celular: una columna a la vez, con pestañas que muestran cuántos hay. */
      @media(max-width:700px){
        .k-barra .k-hueco{display:none;}.k-barra #sonido{flex:1;}
        .k-tabs{display:flex;gap:6px;position:sticky;top:0;z-index:5;background:var(--r-fondo);padding:8px 0;margin:0 0 6px;}
        .k-tabs button{flex:1;min-width:0;min-height:58px;font:700 .8rem/1.15 'DM Sans',sans-serif;border:1px solid var(--r-borde);border-bottom:4px solid var(--k,#9fb3a6);border-radius:12px;background:var(--r-caja);color:var(--r-texto);padding:4px 2px;cursor:pointer;}
        .k-tabs button b{display:block;font-size:1.35rem;}
        .k-tabs button.tarde b{color:${MARCA.rojo};}
        .k-tabs button[aria-pressed=true]{background:${MARCA.verdeOscuro};color:#fff;}
        .k-tabs button[aria-pressed=true] b{color:#fff;}
        .r-cols{grid-template-columns:1fr;}
        .r-cols>section:not(.k-abierta){display:none;}
        .r-cols .k-titulo{display:none;}
        .content{padding-top:12px!important;}
      }
      .r-nota{background:#fff3cd;color:#5c4400;border-radius:8px;padding:5px 9px;font-weight:700;overflow-wrap:anywhere;}
      .r-acciones{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;}
      .r-aviso{border:2px solid ${MARCA.oro};}
      .r-devolver{border:3px solid ${MARCA.rojo};flex-wrap:wrap;}
      .r-devolver b{overflow-wrap:anywhere;}
      .r-activar{display:block;width:100%;text-align:left;font:inherit;font-size:1.02rem;font-weight:700;cursor:pointer;border:0;border-radius:14px;padding:16px 18px;margin:0 0 12px;background:#f2b632;color:#062e1e;animation:r-latido 1.6s ease-in-out infinite;}
      .r-activar small{display:block;font-size:.88rem;font-weight:600;margin-top:4px;}
      .r-activar[hidden]{display:none;}
      @keyframes r-latido{50%{box-shadow:0 0 0 7px rgba(242,182,50,.35);}}
      .r-aviso{font-size:1.1rem;}
      .r-tiempo{font-weight:800;font-size:1.05rem;border-radius:99px;padding:3px 12px;background:rgba(6,46,30,.08);white-space:nowrap;font-variant-numeric:tabular-nums;}
      .r-total{font-size:.84rem;font-weight:700;color:var(--r-suave);margin-top:2px;}
      .r-tarde{border:3px solid ${MARCA.rojo}!important;}
      .r-tarde .r-tiempo{background:${MARCA.rojo};color:#fff;}
      .r-nueva{animation:r-entra 1s ease-in-out 3;}
      @keyframes r-entra{50%{box-shadow:0 0 0 6px rgba(242,182,50,.6);}}
      @media(prefers-reduced-motion:reduce){.r-activar,.r-nueva{animation:none;}}
      .r-perfil{background:${MARCA.oroClaro};color:${MARCA.texto};border-radius:999px;padding:4px 12px;font-weight:800;font-size:.85rem;margin-left:8px;vertical-align:middle;}
      ${rol === "mesero" ? `@media(min-width:701px){.r-cols{grid-template-columns:repeat(3,minmax(0,1fr));}}` : ""}
      .r-cifras{display:grid;grid-template-columns:repeat(${COLUMNAS[rol].length + 1},minmax(0,1fr));gap:10px;margin:0 0 14px;}
      .r-cifras:empty{display:none;}
      .r-cifra{background:var(--r-caja);border:1px solid var(--r-borde);border-radius:14px;padding:12px 14px;display:flex;flex-direction:column;}
      .r-cifra b{font-size:2rem;line-height:1.1;font-variant-numeric:tabular-nums;}
      .r-cifra span{color:var(--r-suave);font-size:.86rem;font-weight:600;}
      .r-cifra small{font-weight:800;font-size:.8rem;margin-top:2px;}
      .r-cifra.toca{border:3px solid #f2b632;padding:10px 12px;}
      .r-cifra.tarde{background:${MARCA.rojo};border-color:${MARCA.rojo};color:#fff;}
      .r-cifra.tarde span{color:#fff;}
      @media(max-width:700px){.r-cifras{grid-template-columns:repeat(${Math.ceil((COLUMNAS[rol].length + 1) / 2)},minmax(0,1fr));}.r-cifra b{font-size:1.5rem;}}
    `, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <div class="content">
        <div class="k-barra">
          <h1 class="titulo-pagina">${escaparHtml(negocio.nombre)}</h1>
          <span class="r-perfil">${PERFILES[rol].nombre}</span>${quien.id ? `<span class="k-persona">${escaparHtml(quien.nombre)}</span>` : ""}<span class="k-hueco"></span>
          <button type="button" class="r-btn claro" id="sonido">Activar sonido</button>
          ${rol === "cocina" && inventario.activo(req.params.slug) ? `<a class="r-btn claro" style="text-decoration:none;" href="${escaparHtml(`${datos.base}/caja${datos.clave ? `?k=${encodeURIComponent(datos.clave)}` : ""}`)}">Vender en la caja</a>` : ""}
          ${esTienda(leerRestaurante(req.params.slug)) ? `<a class="r-btn claro" style="text-decoration:none;" href="${escaparHtml(salida.rutaDe(req.params.slug) + (datos.clave ? `?k=${encodeURIComponent(datos.clave)}` : ""))}">Revisar salida</a>` : ""}
          ${quien.id ? `<a class="r-btn claro" href="/equipo/${escaparHtml(encodeURIComponent(req.params.slug))}">Salir</a>` : ""}
        </div>
        <div id="error" class="r-error" role="alert" hidden></div>
        <button type="button" class="r-activar" id="activar">🔔 Toca aquí para activar los avisos con sonido<small>Así no se te pasa ningún pedido ni mesa que llame. La pantalla se queda encendida.</small></button>
        <div class="k-tabs" id="tabs" role="group" aria-label="Pasos de los pedidos"></div>
        <div id="avisos" aria-live="polite"></div>
        <div class="r-cols" id="columnas"></div>
      </div>
      <script>(${clienteCocina.toString()})(${jsonScript(datos)});</script>
    `));
  }

  function datosEquipo(req, res) {
    const comandas = leerComandas(req.params.slug);
    const { ordenes, avisos } = comandas;
    revisarPendientes(req.params.slug, cobrables(comandas));
    res.json({
      ordenes: [
        ...ordenes.filter(abierta).map(({ intento, mesaCodigo, intentosPago, transacciones, clienteFactura, factura, facturasAnuladas, errorFactura, facturar, inv, puntosCel, puntosCorreo, puntosDados, puntosAbrio, ...o }) =>
          ({ ...o, pagoEstado: estadoPago({ intentosPago }), pagoCon: nombreSistema(ultimoIntento({ intentosPago })), cuenta: cuentaParaEquipo(comandas, o) })),
        ...partesPorDevolver(comandas).map(({ mesaCodigo, ...p }) => p),
      ],
      avisos: avisos.map(({ mesaCodigo, ...a }) => a),
    });
  }
  app.get("/cocina/:slug/datos", exigirCocina, datosEquipo);
  app.get("/mesero/:slug/datos", exigirMesero, datosEquipo);

  // El mesero solo entrega lo que ya está listo y marca pagos. Cancelar y
  // registrar devoluciones queda para la cocina/caja.
  app.post("/mesero/:slug/orden/:id", exigirMesero, (req, res, next) => {
    const { accion, desde } = req.body || {};
    if (accion === "pagar" || (accion === "avanzar" && desde === "listo")) return accionOrden(req, res);
    res.status(403).json({ error: "Eso lo hace la cocina o la caja." });
  });
  app.post("/cocina/:slug/orden/:id", exigirCocina, (req, res) => accionOrden(req, res));

  // Una parte de una cuenta: el equipo la cobra en efectivo o datáfono, o anota
  // que devolvió su dinero.
  function accionParte(req, res, comandas, parte) {
    const { slug } = req.params;
    const { accion } = req.body || {};
    const quien = (req.quien && req.quien.nombre) || "Equipo";
    let hecho;
    if (accion === "pagar") {
      if (parte.estado === "cancelado") return res.status(409).json({ error: "Esa parte ya no está: cambiaron la división de la cuenta." });
      if (parte.pagado) return res.json({ ok: true });
      parte.pagado = true;
      parte.pagadoCon = "";
      delete parte.pagoAnulado;
      hecho = "Cobró en el restaurante";
    } else if (accion === "devuelto") {
      if (!parte.devolver) return res.status(409).json({ error: "Esa parte no tiene pagos por devolver." });
      parte.devuelto = (parte.devuelto || 0) + parte.devolver;
      delete parte.devolver;
      hecho = "Registró la devolución de";
    } else {
      return res.status(400).json({ error: "Acción no válida." });
    }
    parte.actualizadaEl = new Date().toISOString();
    parte.historial = [...(parte.historial || []), { cuando: parte.actualizadaEl, quien, que: hecho }].slice(-20);
    trasCobro(comandas, parte);
    guardarComandas(slug, comandas);
    const rest = leerRestaurante(slug);
    anotar(rest, quien, `${hecho} la parte ${parte.k} de ${parte.n} de la cuenta #${parte.numero.split(" ")[0]} (${parte.mesa || "sin mesa"}, ${pesos(parte.total)})`);
    guardarRestaurante(slug, rest);
    res.json({ ok: true });
  }

  function accionOrden(req, res) {
    const { slug, id } = req.params;
    const { accion, desde } = req.body || {};
    const comandas = leerComandas(slug);
    const orden = comandas.ordenes.find((o) => o.id === id);
    if (!orden) {
      const parte = partesDe(comandas).find((p) => p.id === id);
      if (parte) return accionParte(req, res, comandas, parte);
      return res.status(404).json({ error: "Pedido no encontrado." });
    }
    // Pedido dentro de una cuenta por partes. Si nadie ha pagado, la cuenta se
    // deshace y el pedido sigue como siempre. Si ya hay dinero, se cobran las partes.
    const cuenta = orden.cuentaId && cuentasDe(comandas).find((cu) => cu.id === orden.cuentaId && cu.estado === "abierta");
    if (cuenta && ["pagar", "sinpagar", "cancelar"].includes(accion)) {
      if (!cuentaTocada(comandas, cuenta)) anularCuenta(comandas, cuenta);
      else if (accion !== "cancelar") {
        return res.status(409).json({ error: "Este pedido está en una cuenta por partes que ya empezaron a pagar. Cobra las partes que faltan." });
      }
    }

    if (accion === "pagar") {
      if (orden.estado === "cancelado") return res.status(409).json({ error: "Ese pedido fue cancelado." });
      orden.pagado = true;
      delete orden.pagoAnulado;
    } else if (accion === "sinpagar") {
      // El cliente se fue sin pagar: se cierra sin contarlo como venta y queda anotado.
      if (orden.estado !== "entregado" || orden.pagado) return res.status(409).json({ error: "Solo se usa con pedidos entregados y sin pagar." });
      if (estadoPago(orden) === "iniciado") return res.status(409).json({ error: "Hay un pago en línea en curso. Espera a que se confirme." });
      orden.estado = "cancelado";
      orden.sinPagar = true;
    } else if (accion === "devuelto") {
      if (!orden.devolver) return res.status(409).json({ error: "Ese pedido no tiene pagos por devolver." });
      orden.devuelto = (orden.devuelto || 0) + orden.devolver;
      delete orden.devolver;
    } else if (accion === "avanzar" || accion === "cancelar") {
      // "desde" evita que dos pantallas (o un doble toque) salten un estado.
      if (orden.estado !== desde) return res.status(409).json({ error: "Ese pedido ya cambió en otra pantalla." });
      const i = ESTADOS.indexOf(orden.estado);
      if (i < 0 || i >= ESTADOS.length - 1) return res.status(409).json({ error: "Ese pedido ya está cerrado." });
      if (accion === "avanzar" && orden.cobro === "antes" && !orden.pagado) {
        return res.status(409).json({ error: "Primero marca el pedido como pagado." });
      }
      orden.estado = accion === "cancelar" ? "cancelado" : ESTADOS[i + 1];
      if (accion === "cancelar" && orden.pagado && orden.pagadoCon) {
        orden.devolver = (orden.devolver || 0) + orden.total;
        Object.assign(orden, { devolverEn: orden.pagadoCon, devolverTx: orden.pagoTx });
      }
    } else {
      return res.status(400).json({ error: "Acción no válida." });
    }
    orden.actualizadaEl = new Date().toISOString();
    // Quién lo hizo, en el pedido y, si toca dinero, también en la actividad del panel.
    const quien = (req.quien && req.quien.nombre) || "Equipo";
    const hecho = { pagar: "Marcó pagado", devuelto: "Registró la devolución", cancelar: "Canceló", sinpagar: "Anotó que se fueron sin pagar" }[accion]
      || `Pasó a "${orden.estado}"`;
    orden.historial = [...(orden.historial || []), { cuando: orden.actualizadaEl, quien, que: hecho }].slice(-20);
    guardarComandas(slug, comandas);
    if (accion !== "avanzar") {
      const rest = leerRestaurante(slug);
      anotar(rest, quien, `${hecho} el pedido #${orden.numero} (${orden.mesa || "sin mesa"}, ${pesos(orden.total)})`);
      guardarRestaurante(slug, rest);
    }
    res.json({ ok: true });
  }

  // Los avisos de las mesas ("pide la cuenta", "necesita ayuda") los ven la
  // cocina y los meseros; cualquiera de los dos puede marcarlos atendidos.
  function atenderAviso(req, res) {
    const comandas = leerComandas(req.params.slug);
    comandas.avisos = comandas.avisos.filter((a) => a.id !== req.params.id);
    guardarComandas(req.params.slug, comandas);
    res.json({ ok: true });
  }
  app.post("/cocina/:slug/aviso/:id", exigirCocina, atenderAviso);
  app.post("/mesero/:slug/aviso/:id", exigirMesero, atenderAviso);

  // ==================== DUEÑO ====================
  // Solo cuenta los intentos fallidos, para no bloquear a quien edita su menú.
  const fallosPorIP = new Map();
  function exigirDueno(req, res, next) {
    const { slug } = req.params;
    const negocio = obtenerNegocio(slug);
    if (!negocio) return paginaMensaje(res, 404, "Negocio no encontrado", "Revisa el enlace.");
    const ahora = Date.now();
    for (const [ip, f] of fallosPorIP) if (f.hasta < ahora) fallosPorIP.delete(ip);
    const fallos = fallosPorIP.get(req.ip);
    if (fallos && fallos.n >= 10) return paginaMensaje(res, 429, "Demasiados intentos", "Espera unos minutos e inténtalo de nuevo.");

    let clave = claveEfectiva(req, slug);
    if (typeof clave !== "string") clave = "";
    const esAdmin = adminSesionValida(req);
    const escritaAMano = clave && !clave.startsWith("tok_");
    if (!esAdmin && escritaAMano && negocioBloqueado(slug)) {
      return paginaMensaje(res, 429, "Panel en pausa", "Por seguridad, hubo muchos intentos con clave equivocada. Espera 15 minutos.");
    }
    const valida = clave && tieneClaveConfigurada(negocio) && claveNegocioValida(negocio, slug, clave);
    if (!valida && !esAdmin) {
      if (clave) fallosPorIP.set(req.ip, { n: (fallos ? fallos.n : 0) + 1, hasta: ahora + 15 * 60 * 1000 });
      if (escritaAMano) anotarFalloClave(slug, negocio);
      return paginaMensaje(res, 401, "No autorizado", "Entra primero a tu panel de Tapin.");
    }
    if (!valida) clave = generarLinkAccesoNegocio(slug, 1);
    if (!esAdmin && !leerRestaurante(slug).habilitado) {
      return paginaMensaje(res, 402, "Servicio no activado", "Escríbele a Tapin para activar los menús y pedidos en tu negocio.");
    }
    // Terminó la prueba gratis y no hay tarjeta: el dueño solo ve cómo seguir.
    if (!esAdmin && (estadoPrueba(slug, leerRestaurante(slug)) || {}).vencida) {
      const paraPagar = `/suscripcion/${encodeURIComponent(slug)}?key=${encodeURIComponent(clave)}`;
      const fallo = cobroFallido(slug);
      return res.status(402).send(pagina(fallo ? "Falta el pago" : "Tu prueba terminó", "", `
        <div class="content" style="max-width:480px;text-align:center;">
          <h1 class="titulo-pagina">${fallo ? "No pudimos cobrar tu mensualidad" : "Tus 30 días gratis terminaron"}</h1>
          <p class="r-suave">${fallo ? "Tu tarjeta fue rechazada varias veces y tu menú quedó en pausa." : "Tu menú, tus mesas y tus pedidos siguen guardados."} ${fallo ? "No se borró nada. Pon otra tarjeta" : "Agrega tu tarjeta"} para seguir usando Tapin: $${precioMensualDe(slug, negocio).toLocaleString("es-CO")} al mes, sin permanencia.</p>
          <p style="margin-top:22px;"><a class="r-btn" href="${escaparHtml(paraPagar)}">${fallo ? "Cambiar mi tarjeta" : "Agregar tarjeta y seguir"}</a></p>
          <p class="r-suave" style="margin-top:16px;">¿Dudas? Escríbenos por <a href="https://wa.me/573003489609" target="_blank" rel="noopener">WhatsApp</a>.</p>
        </div>`));
    }
    req.esAdmin = esAdmin;
    req.negocio = negocio;
    req.claveDueno = clave;
    next();
  }
  const rutaPanel = "/mi-panel/:slug/restaurante";
  const quienPanel = (req) => (req.esAdmin ? "Administrador de Tapin" : "Dueño");
  const urlPanel = (req, sub = "") =>
    `/mi-panel/${encodeURIComponent(req.params.slug)}/restaurante${sub}?key=${encodeURIComponent(req.claveDueno)}`;

  const panelFacturacion = facturacion.montar(app, {
    leerRestaurante, guardarRestaurante, todosRestaurantes, leerComandas, guardarComandas, anotar,
    exigirDueno, rutaPanel, urlPanel, quienPanel, paginaMensaje, pagina, escaparHtml, pesos,
    nombreDe: (slug) => (obtenerNegocio(slug) || {}).nombre || "",
    correoDe: (slug) => (obtenerNegocio(slug) || {}).email || "",
    enviarEmail: deps.enviarEmail || (async () => ({ ok: false })),
  });
  panelPuntos = puntos.montar(app, {
    DATA_DIR, leerRestaurante, guardarRestaurante, anotar, exigirDueno, rutaPanel, urlPanel, quienPanel, paginaMensaje, pagina,
    escaparHtml, pesos, limitarIntentos, logoSvg, nombreDe: (slug) => (obtenerNegocio(slug) || {}).nombre || "",
    enviarEmail: deps.enviarEmail || (async () => ({ ok: false })),
  });
  panelAsistente = asistente.montar(app, {
    DATA_DIR, obtenerNegocio, zonaDe, leerRestaurante, guardarRestaurante, leerComandas, estadoPrueba, anotar, exigirDueno, rutaPanel, urlPanel, quienPanel,
    pagina, paginaMensaje, escaparHtml, jsonScript, pesos, limitarIntentos, logoSvg, MARCA, esTienda, puntosActiva: puntos.activa,
    agotado: (slug, p) => inventario.agotado(slug, p),
    pagosDe: (slug, rest) => { const o = opcionesDePago(slug, rest); return o.pagos.map((x) => (x === "Transferencia" && o.medio ? `Transferencia (${o.medio})` : x)); },
    enviarEmail: deps.enviarEmail || (async () => ({ ok: false })),
  });
  const panelEnlace = paginaNegocio.montar(app, {
    DATA_DIR, exigirDueno, rutaPanel, urlPanel, paginaMensaje, pagina, escaparHtml, logoSvg, MARCA, limitarIntentos, puntosActiva: puntos.activa, anotar, leerRestaurante, guardarRestaurante, quienPanel,
    asistenteDe: panelAsistente.paraEnlace,
    abrirNegocio(slug) {
      const negocio = obtenerNegocio(slug), rest = negocio && leerRestaurante(slug);
      return negocio && rest.habilitado && !(estadoPrueba(slug, rest) || {}).vencida ? { negocio, rest } : null;
    },
  });
  const panelInventario = modInventario.montar(app, inventario, {
    leerRestaurante, guardarRestaurante, leerComandas, guardarComandas, siguienteNumero, facturaActiva: facturacion.activa, anotar,
    puntosActiva: puntos.activa, celularPuntos: puntos.celularValido, correoPuntos: puntos.correoValido, puntosDePedido: (slug, rest, o) => panelPuntos.dePedido(slug, rest, o),
    exigirDueno, exigirCocina, personalAutorizado, rutaPanel, urlPanel, quienPanel, paginaMensaje, pagina, escaparHtml, jsonScript, logoSvg, pesos, MARCA, aleatorio,
    datosProducto, MAX_PRODUCTOS, precioExtra: Number(deps.PRECIO_INVENTARIO_COP) || 0,
    nombreDe: (slug) => (obtenerNegocio(slug) || {}).nombre || "",
  });
  salida.montar(app, {
    obtenerNegocio, leerRestaurante, guardarRestaurante, leerComandas, guardarComandas, anotar, personalAutorizado, revisarPendientes,
    limitarIntentos, pagina, paginaMensaje, escaparHtml, jsonScript, logoSvg, pesos, MARCA, zonaDe, esTienda, camara: modInventario,
  });
  // Fotos al copiar el menú de una sede a otra: cada sede guarda su propia copia.
  function copiarArchivoFoto(de, a) {
    try { fs.mkdirSync(path.dirname(a), { recursive: true }); fs.copyFileSync(de, a); return true; } catch (err) {
      console.error(`[sedes] no se pudo copiar una foto: ${err.message}`);
      return false;
    }
  }
  if (deps.crearSede) sedes.montar(app, {
    rutaPanel, exigirDueno, urlPanel, quienPanel, pagina, paginaMensaje, escaparHtml, pesos, limitarIntentos,
    leerRestaurante, guardarRestaurante, anotar, resumenPedidos, zonaDe, aleatorio, MAX_PRODUCTOS, borrarFoto,
    precioMensual: deps.PRECIO_RESTAURANTE_COP, diasPrueba: deps.DIAS_PRUEBA,
    obtenerNegocio, claveNegocioValida, todosLosNegocios: deps.todosLosNegocios, guardarCambiosNegocio: deps.guardarCambiosNegocio,
    leerCookie: deps.leerCookie, ponerCookieSesion: deps.ponerCookieSesion, crearSede: deps.crearSede,
    copiarFotoProducto(deSlug, de, aSlug, a) {
      return copiarArchivoFoto(archivoFoto(deSlug, de.id, de.foto), archivoFoto(aSlug, a.id, de.foto)) ? de.foto : null;
    },
    copiarFotosCategorias(deSlug, de, aSlug) {
      const fotos = {};
      for (const [cat, v] of Object.entries(de.fotosCategoria || {})) {
        if (copiarArchivoFoto(archivoFotoCat(deSlug, cat, v), archivoFotoCat(aSlug, cat, v))) fotos[cat] = v;
      }
      return fotos;
    },
  });
  app.get(rutaPanel, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    // Pases vencidos fuera, y el enlace directo solo si el dueño no lo apagó.
    const limpio = limpiarEquipos(rest);
    if (limpio || (!rest.claveCocina && !rest.enlaceCocinaApagado)) {
      if (!rest.claveCocina) rest.claveCocina = aleatorio(16);
      guardarRestaurante(slug, rest);
    }
    const origen = `${req.protocol}://${req.get("host")}`;
    const s = encodeURIComponent(slug);
    const e = escaparHtml;
    const url = (sub) => e(urlPanel(req, sub));
    const fecha = (iso) => {
      const d = new Date(iso);
      return isNaN(d) ? "—" : d.toLocaleString("es-CO", { timeZone: zonaDe(req.negocio), dateStyle: "medium", timeStyle: "short" });
    };
    const pinAct = rest.pinActivacion && rest.pinActivacion.huella ? rest.pinActivacion : null;
    const equipos = [...(rest.dispositivos || [])].sort((a, b) => String(b.usado).localeCompare(String(a.usado)));
    const actividad = (rest.actividad || []).slice(0, 30);
    const alertaReciente = rest.alertaEquipo && Date.now() - Date.parse(rest.alertaEquipo) < 7 * DIA;
    const enlace = (u) => `
      <div class="r-fila"><input class="r-campo" readonly value="${e(u)}" aria-label="Enlace">
      <button type="button" class="r-btn claro" data-copiar="${e(u)}">Copiar</button></div>`;
    const campos = (p = {}) => `
      <label>Nombre<input class="r-campo" name="nombre" maxlength="80" required value="${e(p.nombre)}"></label>
      <label>Categoría<input class="r-campo" name="categoria" maxlength="40" required list="categorias" placeholder="Ej: Bebidas calientes" value="${e(p.categoria)}"></label>
      <label>Precio en COP<input class="r-campo" name="precio" data-precio inputmode="decimal" maxlength="14" autocomplete="off" required placeholder="Ej: 75.5 = $75.500" value="${e(p.precio)}"></label>
      <p class="r-suave" data-precio-ver role="status"></p>
      <label>Descripción (opcional)<input class="r-campo" name="descripcion" maxlength="200" value="${e(p.descripcion)}"></label>${conAr(rest) ? `
      <label>Tamaño del plato en cm (opcional)<input class="r-campo" name="tamano" inputmode="numeric" maxlength="2" autocomplete="off" placeholder="Ej: 27" value="${e(platoAr.tamanoValido(p.tamano) || "")}"></label>
      <p class="r-suave">Mídelo de borde a borde. Con foto y tamaño, tu cliente toca «Ver en mi mesa» y lo ve sobre su mesa, en tamaño real, con la cámara del celular.</p>` : ""}${facturacion.activa(rest) ? `
      <label>Código en tu programa de facturación (opcional)<input class="r-campo" name="codigo" maxlength="40" autocomplete="off" value="${e(p.codigo || "")}"></label>` : ""}`;
    const opcion = (valor, actual, nombre) => `<option value="${valor}"${valor === actual ? " selected" : ""}>${nombre}</option>`;

    const categorias = [...new Set(rest.productos.map((p) => p.categoria))];
    const producto = (p) => `
      <details class="r-caja">
        <summary><b>${e(p.nombre)}</b> · ${pesos(p.precio)}${p.foto ? " · 📷" : ""}${p.disponible && !inventario.agotado(slug, p) ? "" : " · <b>Agotado</b>"}</summary>
        <div class="p-foto">
          ${p.foto ? `<img class="p-foto-img" src="${e(urlFoto(slug, p))}" alt="Foto de ${e(p.nombre)}" width="96" height="96">` : `<div class="p-foto-img p-foto-vacia" aria-hidden="true">🍽️</div>`}
          <div>
            <label class="r-btn claro p-foto-btn">📷 ${p.foto ? "Cambiar foto" : "Agregar foto"}<input type="file" accept="image/*" class="imp-oculto" data-subir-foto="${url(`/producto/${p.id}/foto`)}"></label>
            ${p.foto ? `<form method="POST" action="${url(`/producto/${p.id}/foto/quitar`)}" style="display:inline;"><button type="submit" class="r-btn claro">Quitar foto</button></form>` : ""}
            <p class="r-suave p-foto-estado" role="status">${p.foto ? "" : "Con foto, el plato se antoja más."}</p>
          </div>
        </div>
        <form method="POST" action="${url("/producto")}" style="margin-top:14px;">
          <input type="hidden" name="id" value="${e(p.id)}">${campos(p)}
          <button type="submit" class="r-btn">Guardar cambios</button>
        </form>
        <div class="r-fila" style="margin-top:10px;justify-content:flex-start;">
          <form method="POST" action="${url(`/producto/${p.id}/disponible`)}">
            <input type="hidden" name="disponible" value="${p.disponible ? "no" : "si"}">
            <button type="submit" class="r-btn claro">${p.disponible ? "Marcar agotado" : "Volver a vender"}</button>
          </form>
          <form method="POST" action="${url(`/producto/${p.id}/borrar`)}" data-confirmar="¿Borrar este producto del menú?">
            <button type="submit" class="r-btn rojo">Borrar</button>
          </form>
        </div>
      </details>`;
    const fotosCat = fotosDeCategorias(slug, rest);
    const productos = categorias.map((cat) => {
      const lista = rest.productos.filter((p) => p.categoria === cat);
      const fc = Object.prototype.hasOwnProperty.call(fotosCat, cat) ? fotosCat[cat] : "";
      return `
      <details class="r-caja p-grupo" data-recordar="${e(cat)}">
        <summary><b>${e(cat)}</b>${fc ? " 🖼️" : ""}<span class="m-cuenta">${lista.length} ${lista.length === 1 ? "producto" : "productos"}</span>
          <span class="m-resumen">${e(lista.slice(0, 6).map((x) => x.nombre + (x.disponible === false ? " (agotado)" : "")).join(" · ") + (lista.length > 6 ? " · y " + (lista.length - 6) + " más" : ""))}</span></summary>
        <div class="p-foto p-foto-seccion">
          ${fc ? `<img class="p-foto-img p-foto-ancha" src="${e(fc)}" alt="Foto de la sección ${e(cat)}" width="160" height="90">` : `<div class="p-foto-img p-foto-vacia p-foto-ancha" aria-hidden="true">🖼️</div>`}
          <div>
            <label class="r-btn claro p-foto-btn">${fc ? "Cambiar foto de la sección" : "Agregar foto de la sección"}<input type="file" accept="image/*" class="imp-oculto" data-subir-foto="${url("/categoria-foto")}" data-categoria="${e(cat)}"></label>
            ${fc ? `<form method="POST" action="${url("/categoria-foto/quitar")}" style="display:inline;"><input type="hidden" name="categoria" value="${e(cat)}"><button type="submit" class="r-btn claro">Quitar</button></form>` : ""}
            <p class="r-suave p-foto-estado" role="status">${fc ? "" : "Sale arriba de la sección en el menú de tus clientes."}</p>
          </div>
        </div>
        ${lista.map(producto).join("")}
      </details>`;
    }).join("");

    const misPlacas = placasDe(slug);
    const placaDe = (mesa) => misPlacas.filter((p) => p.mesa === mesa);
    const quitarPlaca = (p) => `<form method="POST" action="${url(`/placa/${p.codigo}/quitar`)}" style="display:inline;" data-confirmar="La placa ${e(p.codigo)} dejará de abrir esta mesa. ¿Desconectarla?">
          <button type="submit" class="r-btn claro">Desconectar</button></form>`;
    const conectarPlaca = rest.mesas.length ? `
        <h3 class="p-sub">Conectar una placa</h3>
        <form class="r-caja" method="POST" action="${url("/placa")}">
          <p class="r-suave">Escanea tu placa Tapin con el celular: te muestra su código. Escríbelo aquí y elige dónde va. Si la cambias de lugar, solo la vuelves a conectar.</p>
          <label>Código de la placa<input class="r-campo" name="codigo" maxlength="80" required autocomplete="off" autocapitalize="characters" placeholder="Ej: K7P2M9Q"></label>
          <label>Va en<select class="r-campo" name="mesa" required>${rest.mesas.map((m) => `<option value="${e(m.codigo)}">${e(m.nombre)}</option>`).join("")}</select></label>
          <button type="submit" class="r-btn">Conectar placa</button>
        </form>
        ${misPlacas.filter((p) => !rest.mesas.some((m) => m.codigo === p.mesa)).map((p) => `<div class="r-caja"><b>Placa ${e(p.codigo)}</b> <span class="r-suave">sin lugar: conéctala otra vez.</span> ${quitarPlaca(p)}</div>`).join("")}` : "";
    const mesas = rest.mesas.map((m) => `
      <details class="r-caja">
        <summary><b>${e(m.nombre)}</b>${placaDe(m.codigo).length ? ` <span class="m-cuenta">Con placa</span>` : ""}</summary>
        ${placaDe(m.codigo).map((p) => `<p>Placa <b>${e(p.codigo)}</b> ${quitarPlaca(p)}</p>`).join("")}
        ${enlace(`${origen}/mesa/${s}/${m.codigo}`)}
        <form method="POST" action="${url(`/mesa/${m.codigo}/borrar`)}" data-confirmar="La tarjeta de esta mesa dejará de funcionar. ¿Borrarla?">
          <button type="submit" class="r-btn rojo">Borrar mesa</button>
        </form>
      </details>`).join("");

    const general = rest.general || "menu";
    const w = rest.wompi;
    const cred = credenciales(slug, rest);
    const { enlaceCobro } = rest;
    const cuentas = cuentasTransferencia(rest);
    const estadoSistema = (x, disponible) => {
      const dato = rest[x];
      const usable = dato && conexion(slug, rest, x);
      const nombre = !dato ? (disponible ? "Conectar" : "Muy pronto") : !usable ? "Reconectar" : !dato.activo ? "Apagado" : dato.ambiente === "test" ? "En prueba" : "Conectado";
      return `<span class="cobro-estado${usable && dato.activo ? " si" : !dato && !disponible ? " pronto" : ""}">${nombre}</span>`;
    };
    const controlSistema = (x, detalle) => {
      const dato = rest[x];
      if (!dato) return "";
      if (!conexion(slug, rest, x)) return `<div class="r-error" role="alert">La conexión ya no sirve. Vuelve a conectar tu cuenta.</div>`;
      const otro = Object.keys(SISTEMAS).find((y) => y !== x && rest[y] && rest[y].activo);
      return `
          <p><b>${dato.ambiente === "test" ? "Modo de prueba" : "Dinero real"} · ${dato.activo ? "Activado" : "Apagado"}</b><br><span class="r-suave">${detalle}</span></p>
          ${dato.ambiente === "test" ? `<p class="r-nota-imp">Los pagos de prueba no son dinero real y no marcan el pedido como pagado. No los actives mientras atiendes clientes.</p>` : ""}
          <form method="POST" action="${url(`/${x}/activo`)}" ${dato.activo ? "" : `data-confirmar="¿Confirmas que esta cuenta de ${SISTEMAS[x]} es de tu restaurante?${otro ? ` Se apagará ${SISTEMAS[otro]}.` : ""}"`}>
            <input type="hidden" name="activo" value="${dato.activo ? "no" : "si"}">
            <button type="submit" class="r-btn">${dato.activo ? "Apagar" : `Cobrar con ${SISTEMAS[x]}`}</button>
          </form>
          <form method="POST" action="${url(`/${x}/quitar`)}" data-confirmar="Se borrarán de Tapin los datos de conexión con ${SISTEMAS[x]}. ¿Continuar?" style="margin-top:10px;">
            <button type="submit" class="r-btn rojo">Desconectar</button>
          </form>`;
    };
    const quitarCobro = (ruta, pregunta) => `
      <form method="POST" action="${url(ruta)}" data-confirmar="${pregunta}" style="margin-top:10px;">
        <input type="hidden" name="quitar" value="si"><button type="submit" class="r-btn rojo">Quitar</button>
      </form>`;
    const modo = rest.activo ? "si" : rest.soloMenu ? "menu" : "no";

    // ---------- Resumen: cómo le va al negocio con los pedidos ----------
    const zona = zonaDe(req.negocio);
    const n = resumenPedidos(slug, zona);
    const cambio = (actual, antes, texto) => {
      if (!antes) return "";
      const pct = Math.round(((actual - antes) / antes) * 100);
      return `<div class="n-delta ${pct >= 0 ? "sube" : "baja"}">${pct >= 0 ? "▲ +" : "▼ "}${pct}% ${texto}</div>`;
    };
    const nombreDia = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("es-CO", { weekday: "short", timeZone: "UTC" }).replace(".", "");
    const maxDia = Math.max(1, ...n.semana.map((d) => d.ventas));
    const barrasDias = n.semana.map((d, i) => `
      <div class="n-barra${i === 6 ? " hoy" : ""}" title="${nombreDia(d.dia)}: ${pesos(d.ventas)} en ${d.pedidos} ${d.pedidos === 1 ? "pedido" : "pedidos"}">
        <span class="n-valor">${!d.ventas ? "" : d.ventas < 1000 ? pesos(d.ventas) : pesos(Math.round(d.ventas / 1000)) + "k"}</span>
        <i style="height:${Math.max(3, Math.round((d.ventas / maxDia) * 100))}%"></i>
        <span class="n-dia">${i === 6 ? "Hoy" : nombreDia(d.dia)}</span>
      </div>`).join("");
    const lista = (filas, valor) => {
      const max = Math.max(1, ...filas.map((f) => f.n));
      return filas.map((f) => `
        <div class="n-item"><div class="r-fila"><span>${e(f.nombre)}</span><b>${valor(f)}</b></div>
          <div class="n-pista"><i style="width:${Math.round((f.n / max) * 100)}%"></i></div></div>`).join("");
    };
    const horasCon = n.horas.map((c, h) => ({ h, c })).filter((x) => x.c);
    const pico = horasCon.reduce((a, b) => (b.c > a.c ? b : a), { h: 0, c: 0 });
    const desde = horasCon.length ? Math.max(0, horasCon[0].h - 1) : 11;
    const hasta = horasCon.length ? Math.min(23, horasCon[horasCon.length - 1].h + 1) : 22;
    const maxHora = Math.max(1, pico.c);
    const barrasHoras = n.horas.slice(desde, hasta + 1).map((c, i) => `
      <div class="n-hora${desde + i === pico.h && c ? " pico" : ""}" title="${desde + i}:00 · ${c} ${c === 1 ? "pedido" : "pedidos"}">
        <i style="height:${c ? Math.max(6, Math.round((c / maxHora) * 100)) : 2}%"></i><span>${(desde + i) % 3 === 0 ? desde + i : ""}</span></div>`).join("");
    // Días de la semana: promedio de pedidos en cada día en que hubo ventas.
    const NOMBRES_DIA = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
    const promDia = n.diasSemana.map((x, i) => ({ i, prom: x.veces ? x.pedidos / x.veces : 0, ...x }));
    const mejorDia = promDia.reduce((a, b) => (b.prom > a.prom ? b : a), { prom: 0, i: -1 });
    const peorDia = promDia.filter((x) => x.veces).reduce((a, b) => (b.prom < a.prom ? b : a), { prom: Infinity, i: -1 });
    const maxProm = Math.max(1e-9, mejorDia.prom);
    const barrasSemana = promDia.map((x) => `
      <div class="n-hora${x.i === mejorDia.i && x.prom ? " pico" : ""}" title="${NOMBRES_DIA[x.i]} · ${x.prom ? (Math.round(x.prom * 10) / 10).toLocaleString("es-CO") : 0} pedidos en promedio">
        <i style="height:${x.prom ? Math.max(6, Math.round((x.prom / maxProm) * 100)) : 2}%"></i><span>${NOMBRES_DIA[x.i].slice(0, 3)}</span></div>`).join("");
    const semanasConDatos = Math.max(0, ...n.diasSemana.map((x) => x.veces));
    const notaDias = !mejorDia.prom ? "Últimos 90 días"
      : semanasConDatos < 2 ? `Por ahora el ${NOMBRES_DIA[mejorDia.i]}. Con más semanas de pedidos será más preciso.`
        : `Tu día más fuerte es el ${NOMBRES_DIA[mejorDia.i]}${peorDia.i >= 0 && peorDia.i !== mejorDia.i ? `; el más flojo, el ${NOMBRES_DIA[peorDia.i]}` : ""}`;
    const momento = n.momentoPico && n.momentoPico.n >= 2
      ? `El momento con más pedidos es el ${NOMBRES_DIA[n.momentoPico.dia]} a las ${n.momentoPico.hora % 12 || 12} ${n.momentoPico.hora < 12 ? "a. m." : "p. m."} Ten todo listo un rato antes.` : "";
    const pasos = [
      [rest.productos.length > 0, "Sube tu menú", "#menu"],
      [rest.mesas.length > 0, "Crea tus mesas y sus QR", "#mesas"],
      [rest.activo || rest.soloMenu, "Abre la atención", "#atencion"],
      [!!rest.pinActivacion, "Crea el PIN para activar a tu equipo", "#cocina"],
    ];
    const listo = pasos.every((p) => p[0]);
    // Lo que no hace falta para vender, pero ayuda. Se muestra cuando ya se puede vender.
    const invActivo = inventario.activo(slug);
    const extras = [
      [invActivo, "Activa el inventario: cada venta descuenta sola", "#inventario"],
      [invActivo && !!inventario.ver(slug).ultimoConteo, "Haz tu primer conteo, una cosa a la vez", "#inventario"],
      [puntos.activa(rest), "Activa los puntos para que tus clientes vuelvan", "#puntos"],
      [facturacion.activa(rest), "Conecta tu programa de facturación electrónica", "#facturacion"],
    ];
    // Fila de 4 cifras arriba de cada sección: el mismo tablero en todo el panel.
    const tablero = (cifras, etiqueta) => `
        <div class="v-cifras t-cifras" role="group" aria-label="${e(etiqueta)}">${cifras.map(([valor, texto, tono]) => `
          <div class="v-cifra${tono ? " " + tono : ""}"><b>${e(String(valor))}</b><span>${e(texto)}</span></div>`).join("")}
        </div>`;
    const agotados = rest.productos.filter((p) => p.disponible === false || inventario.agotado(slug, p)).length;
    const conFoto = rest.productos.filter((p) => p.foto).length;
    const activoAhora = sistemaActivo(slug, rest);
    const contarRol = (r) => equipos.filter((d) => d.rol === r).length;
    const tableroMenu = tablero([
      [rest.productos.length, rest.productos.length === 1 ? "producto" : "productos"],
      [categorias.length, categorias.length === 1 ? "categoría" : "categorías"],
      [agotados, agotados === 1 ? "agotado" : "agotados", agotados ? "t-aviso" : ""],
      [rest.productos.length ? `${Math.round((conFoto / rest.productos.length) * 100)}%` : "0%", "con foto"],
    ], "Cifras del menú");
    const tableroMesas = tablero([
      [rest.mesas.length, rest.mesas.length === 1 ? "mesa" : "mesas"],
      [n.hoy.pedidos, "pedidos hoy"],
      [n.enCurso, "en curso ahora", n.enCurso ? "t-aviso" : ""],
      [n.mesas.length ? n.mesas[0].nombre : "—", "la que más pide (30 días)"],
    ], "Cifras de las mesas");
    const tableroCobros = tablero([
      [activoAhora ? SISTEMAS[activoAhora] : "No", "pago en línea", activoAhora ? "t-bien" : ""],
      [cuentas.length, cuentas.length === 1 ? "cuenta de transferencia" : "cuentas de transferencia"],
      [enlaceCobro ? "Sí" : "No", "enlace de pago"],
      [n.pagos.length ? n.pagos[0].nombre : "—", "cómo más pagan (30 días)"],
    ], "Cifras de los cobros");
    const tableroEquipo = tablero([
      [equipos.length, equipos.length === 1 ? "equipo activado" : "equipos activados"],
      [contarRol("cocina"), "en cocina"],
      [contarRol("mesero"), contarRol("mesero") === 1 ? "mesero" : "meseros"],
      [pinAct ? "Listo" : "Falta", "PIN de activación", pinAct ? "t-bien" : "t-aviso"],
    ], "Cifras del equipo");
    const seccionResumen = `
        <section class="p-seccion" id="resumen" data-seccion>
        <h2>Ventas</h2>
        <p class="r-suave">Así te va con los pedidos desde la mesa. Se actualiza cada vez que abres esta página.</p>
        ${n.enCurso || n.porCobrar ? `
        <a class="r-caja n-alerta" href="${rest.enlaceCocinaApagado ? "#cocina" : e(`${origen}/cocina/${s}?k=${rest.claveCocina}`)}"${rest.enlaceCocinaApagado ? "" : ` target="_blank" rel="noopener"`}>
          <span><b>${n.enCurso} ${n.enCurso === 1 ? "pedido en curso" : "pedidos en curso"}</b>${n.porCobrar ? `<small>${n.porCobrar} sin pagar todavía</small>` : ""}</span>
          <span class="cobro-estado">Ir a cocina</span></a>` : ""}
        ${!listo ? `
        <div class="r-caja">
          <p><b>Para empezar a recibir pedidos</b></p>
          ${pasos.map(([hecho, t, h]) => `<a class="n-paso${hecho ? " hecho" : ""}" href="${h}"><span aria-hidden="true">${hecho ? "✓" : "○"}</span>${t}</a>`).join("")}
        </div>` : ""}
        <div class="n-tarjetas">
          <div class="r-caja n-tarjeta n-hoy"><span>Ventas de hoy</span><b>${pesos(n.hoy.ventas)}</b><small>${n.hoy.pedidos} ${n.hoy.pedidos === 1 ? "pedido" : "pedidos"}</small>${cambio(n.hoy.ventas, n.ayer.ventas, "vs. ayer")}</div>
          <div class="r-caja n-tarjeta"><span>Últimos 7 días</span><b>${pesos(n.ventas7)}</b><small>${n.pedidos7} ${n.pedidos7 === 1 ? "pedido" : "pedidos"}</small>${cambio(n.ventas7, n.ventasAnterior, "vs. semana anterior")}</div>
          <div class="r-caja n-tarjeta"><span>Pedido promedio</span><b>${pesos(n.ticket)}</b><small>${n.propinas30 ? `y ${pesos(n.propinas30)} en propinas` : "últimos 30 días"}</small></div>
          <div class="r-caja n-tarjeta"><span>Últimos 30 días</span><b>${pesos(n.ventas30)}</b><small>${n.pedidos30} ${n.pedidos30 === 1 ? "pedido" : "pedidos"}${n.cancelados30 ? ` · ${n.cancelados30} cancelados` : ""}</small></div>
        </div>
        ${!n.total ? `<div class="r-caja n-vacio"><p><b>Todavía no tienes pedidos.</b></p><p class="r-suave">Cuando tus clientes pidan desde la mesa, aquí verás tus ventas, lo que más se vende y tus horas con más movimiento.</p></div>` : `
        <div class="r-caja">
          <div class="r-fila"><b>Ventas de la semana</b><span class="r-suave">${pesos(n.ventas7)}</span></div>
          <div class="n-barras" role="img" aria-label="Ventas de los últimos 7 días">${barrasDias}</div>
        </div>
        <div class="n-dos">
          <div class="r-caja"><b>Lo más vendido</b><p class="r-suave n-nota">Últimos 30 días</p>
            ${n.productos.length ? lista(n.productos.map((p) => ({ nombre: p.nombre, n: p.cantidad, ventas: p.ventas })), (f) => `${f.n} · ${pesos(f.ventas)}`) : `<p class="r-suave">Sin ventas todavía.</p>`}</div>
          <div class="r-caja"><b>Horas con más pedidos</b><p class="r-suave n-nota">${pico.c ? `Tu hora pico es a las ${pico.h % 12 || 12} ${pico.h < 12 ? "a. m." : "p. m."}` : "Últimos 30 días"}</p>
            <div class="n-horas" role="img" aria-label="Pedidos por hora">${barrasHoras}</div></div>
          <div class="r-caja"><b>Días más concurridos</b><p class="r-suave n-nota">${e(notaDias)}</p>
            <div class="n-horas n-semana" role="img" aria-label="Pedidos promedio por día de la semana">${barrasSemana}</div>
            ${momento ? `<p class="n-momento">${e(momento)}</p>` : ""}</div>
          <div class="r-caja"><b>Mesas con más pedidos</b><p class="r-suave n-nota">Últimos 30 días</p>
            ${n.mesas.length ? lista(n.mesas, (f) => `${f.n}`) : `<p class="r-suave">Sin pedidos todavía.</p>`}</div>
          <div class="r-caja"><b>Cómo pagan</b><p class="r-suave n-nota">Últimos 30 días</p>
            ${n.pagos.length ? lista(n.pagos, (f) => `${f.n}`) : `<p class="r-suave">Sin pedidos todavía.</p>`}</div>
          <div class="r-caja"><b>Estado de los pedidos</b><p class="r-suave n-nota">Ahora y últimos 30 días</p>
            <div class="n-item"><div class="r-fila"><span>En curso ahora</span><b>${n.enCurso}</b></div></div>
            <div class="n-item"><div class="r-fila"><span>Sin pagar todavía</span><b>${n.porCobrar}</b></div></div>
            <div class="n-item"><div class="r-fila"><span>Atendidos en 30 días</span><b>${n.pedidos30}</b></div></div>
            <div class="n-item"><div class="r-fila"><span>Cancelados en 30 días</span><b>${n.cancelados30}</b></div>
              <div class="n-pista"><i style="width:${n.pedidos30 + n.cancelados30 ? Math.round((n.cancelados30 / (n.pedidos30 + n.cancelados30)) * 100) : 0}%;background:${MARCA.rojo};"></i></div></div></div>
        </div>`}
        ${listo && !extras.every((p) => p[0]) ? `<details class="r-caja"><summary><b>Para sacarle más a Tapin</b> <span class="r-suave">${extras.filter((p) => !p[0]).length} ideas</span></summary>
          ${extras.map(([hecho, t, h]) => `<a class="n-paso${hecho ? " hecho" : ""}" href="${h}"><span aria-hidden="true">${hecho ? "✓" : "○"}</span>${t}</a>`).join("")}
        </details>` : ""}
        <p class="r-suave">Las ventas son el valor de los pedidos no cancelados. Comprueba siempre los pagos en tu cuenta o en la caja.</p>
        </section>`;

    res.send(pagina(`Pedidos — ${req.negocio.nombre}`, `
      .n-tarjetas{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;}
      .n-tarjetas .r-caja{margin:0;}
      .n-tarjetas .n-hoy{background:${MARCA.verdeOscuro};border-color:${MARCA.verdeOscuro};color:#fff;}
      .n-tarjetas .n-hoy :is(span,small){color:#cfe3d8;}.n-tarjetas .n-hoy .n-delta{color:#9be3b8;}.n-tarjetas .n-hoy .n-delta.baja{color:#ffcabf;}
      @media(min-width:901px){.dashboard-main .n-tarjetas .n-hoy b{font-size:2.1rem;}}@media(max-width:900px){.dashboard-main .n-tarjetas :is(.n-hoy,.n-tarjeta:last-child){grid-column:1/-1;}.dashboard-main .n-tarjetas .n-hoy b{font-size:2rem;}}
      .n-tarjeta span{display:block;color:var(--r-suave);font-size:.84rem;font-weight:600;}
      .n-tarjeta b{display:block;font-size:1.7rem;line-height:1.2;margin:4px 0 2px;overflow-wrap:anywhere;}
      .n-tarjeta small{color:var(--r-suave);font-size:.84rem;}
      .n-delta{margin-top:6px;font-size:.8rem;font-weight:700;}
      .n-delta.sube{color:${MARCA.verde};}.n-delta.baja{color:${MARCA.rojo};}
      html.tapin-dark .n-delta.sube{color:#9be3b8;}html.tapin-dark .n-delta.baja{color:#ffb4a9;}
      .n-tarjetas+.r-caja,.n-tarjetas+.n-vacio{margin-top:12px;}
      .n-barras{display:grid;grid-template-columns:repeat(7,1fr);gap:8px;height:170px;margin-top:14px;}
      .n-barra{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;min-width:0;}
      .n-barra i{display:block;width:100%;max-width:64px;border-radius:8px 8px 3px 3px;background:#a9c9b5;}html.tapin-dark .n-barra i{background:#4f8a69;}
      .n-barra.hoy i{background:${MARCA.verdeOscuro};border-color:${MARCA.verdeOscuro};}
      html.tapin-dark .n-barra.hoy i{background:#ffdc7a;border-color:#ffdc7a;}
      .n-valor{font-size:.7rem;font-weight:700;color:var(--r-suave);white-space:nowrap;}
      .n-dia{font-size:.76rem;color:var(--r-suave);text-transform:capitalize;}
      .n-dos{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:12px;}
      .n-dos .r-caja{margin:0;}
      .n-nota{margin:2px 0 12px;font-size:.8rem;}
      .n-item{margin-bottom:10px;font-size:.9rem;}
      .n-item .r-fila span{min-width:0;overflow-wrap:anywhere;}
      .n-item b{flex:none;font-size:.84rem;}
      .n-pista{height:7px;border-radius:9px;background:var(--r-tenue);margin-top:5px;overflow:hidden;}
      .n-pista i{display:block;height:100%;border-radius:9px;background:${MARCA.verdeOscuro};}
      html.tapin-dark .n-pista i{background:#ffdc7a;}
      .n-horas{display:flex;align-items:flex-end;gap:3px;height:120px;}
      .n-semana{gap:8px;}
      .n-momento{margin:12px 0 0;padding:10px 12px;border-radius:10px;background:var(--r-tenue);font-size:.86rem;font-weight:600;}
      .n-hora{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;min-width:0;}
      .n-hora i{display:block;width:100%;border-radius:4px 4px 1px 1px;background:#a9c9b5;}html.tapin-dark .n-hora i{background:#4f8a69;}
      .n-hora.pico i,html.tapin-dark .n-hora.pico i{background:#f2b632;}
      .n-hora span{font-size:.66rem;color:var(--r-suave);height:14px;margin-top:3px;}
      .n-alerta{display:flex;align-items:center;justify-content:space-between;gap:12px;text-decoration:none;color:var(--r-texto);border:2px solid ${MARCA.oro};}
      .n-alerta small{display:block;color:var(--r-suave);font-size:.84rem;}
      .n-paso{display:flex;gap:10px;align-items:center;padding:9px 0;color:var(--r-texto);text-decoration:none;border-top:1px solid var(--r-borde);}
      .n-paso span{flex:none;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;border:1.5px solid var(--r-borde);font-size:.8rem;}
      .n-paso.hecho{color:var(--r-suave);text-decoration:line-through;}
      .n-paso.hecho span{background:${MARCA.verdeOscuro};border-color:${MARCA.verdeOscuro};color:#fff;}
      @media(max-width:560px){.n-dos{grid-template-columns:1fr;}.n-tarjeta b{font-size:1.35rem;}.n-valor{font-size:.6rem;}}
      .content{max-width:760px;padding:32px 16px 80px;}
      .content h2{font-size:1.7rem;margin:26px 0 4px;}
      .p-seccion>.r-suave{margin:0 0 18px;}
      .p-sub{font-family:inherit;font-size:1rem;margin:26px 0 10px;}
      .p-nav{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;background:var(--r-caja);border:1px solid var(--r-borde);border-radius:18px;padding:5px;}
      .content .p-nav a{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:56px;border-radius:14px;padding:6px 2px;text-align:center;text-decoration:none;color:var(--r-texto);font-size:.9rem;}
      .p-nav small{color:var(--r-suave);font-size:.72rem;line-height:1.2;}
      .p-ajustes{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;margin-top:16px;}
      .content .p-ajustes a{display:flex;flex-direction:column;gap:3px;background:var(--r-caja);border:1px solid var(--r-borde);border-radius:14px;padding:16px 18px;text-decoration:none;color:var(--r-texto);transition:border-color .15s;}
      .content .p-ajustes a:hover{border-color:#0d432b;transform:none;}
      .p-ajustes b{font-size:1rem;}
      .p-ajustes span{color:var(--r-suave);font-size:.86rem;}
      .p-ajustes small{margin-top:8px;font-size:.78rem;font-weight:700;color:var(--r-suave);}
      .p-ajustes small.p-ok{color:#146542;}
      .p-ajustes small.p-aviso{color:#9a6a00;}
      html.tapin-dark .p-ajustes small.p-ok{color:#8fd3ae;}
      html.tapin-dark .p-ajustes small.p-aviso{color:#f2c86b;}
      .content a.p-volver{display:inline-block;margin:0 0 10px;font-size:.88rem;font-weight:600;text-decoration:none;color:var(--r-suave);}
      .content a.p-volver:hover{color:var(--r-texto);}
      .content .p-nav a[aria-current]{background:${MARCA.verdeOscuro};color:#fff;}
      .p-nav a[aria-current] small{color:#dcebe1;}
      html.tapin-dark .content .p-nav a[aria-current],html.tapin-dark .p-nav a[aria-current] small{color:#062e1e;}
      html.tapin-dark .content .p-nav a[aria-current]{background:#ffdc7a;}
      .p-grupo>summary{display:flex;align-items:center;justify-content:space-between;gap:12px;list-style:none;min-height:40px;font-size:1.08rem;}
      .p-grupo>summary::-webkit-details-marker{display:none;}
      .p-grupo[open]>summary{margin-bottom:12px;}
      .p-grupo .r-caja{box-shadow:none;}
      .m-cuenta{flex:none;color:var(--r-suave);font-size:.84rem;}
      .p-grupo>summary{flex-wrap:wrap;}
      .m-resumen{flex:1 1 100%;color:var(--r-suave);font-size:.86rem;font-weight:500;overflow-wrap:anywhere;margin-top:-4px;}
      .p-grupo[open] .m-resumen{display:none;}
      @media(max-width:560px){.p-nav{grid-template-columns:repeat(4,minmax(0,1fr));}}
      @media(max-width:420px){.content .p-nav a{font-size:.78rem;}.p-nav small{font-size:.66rem;}}
      ${ESTILO_SIDEBAR_NEGOCIO}
      .dashboard-main{padding:0;}
      .dashboard-main .content{max-width:1120px;padding:30px 28px 80px;}
      .dashboard-main .p-seccion:not(#en-vivo):not(#resumen),.dashboard-main .content>.r-error,.dashboard-main .content>form.r-caja{max-width:760px;}
      /* Tablero: en pantallas anchas las ventas se ven como un panel de cifras completo. */
      @media(min-width:1000px){
        .dashboard-main .n-tarjetas{grid-template-columns:1.5fr repeat(3,minmax(0,1fr));}
        .dashboard-main .n-dos{grid-template-columns:repeat(3,minmax(0,1fr));}
        .dashboard-main .n-tarjeta b{font-size:1.45rem;}
      }
      .t-cifras .v-cifra{display:flex;flex-direction:column;justify-content:space-between;min-height:78px;}
      .t-cifras .v-cifra b{font-size:1.3rem;overflow-wrap:anywhere;}
      .v-cifra.t-aviso{border-left:5px solid #f2b632;}
      .v-cifra.t-bien{border-left:5px solid ${MARCA.verde};}
      .m-mesas{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px;align-items:start;margin-bottom:14px;}
      .m-mesas>.r-caja{margin:0;}
      .m-mesas>details[open]{grid-column:1/-1;}
      /* Con barra lateral, las pestañas solo hacen falta en el celular: una fila que se desliza. */
      @media(min-width:901px){.dashboard-main .p-nav{display:none;}}
      @media(max-width:900px){
        .dashboard-main{padding:0 0 calc(76px + env(safe-area-inset-bottom));}
        .dashboard-main .content{padding:20px 14px 40px;}
        .dashboard-main .p-nav{display:flex;overflow-x:auto;gap:4px;position:sticky;top:0;z-index:20;scrollbar-width:none;}
        .dashboard-main .p-nav::-webkit-scrollbar{display:none;}
        .dashboard-main .p-nav a{flex:1 0 auto;min-width:74px;max-width:104px;padding:6px 8px;min-height:50px;}
      }
      summary{cursor:pointer;min-height:32px;overflow-wrap:anywhere;}${panelInventario.ESTILO}${panelPuntos.ESTILO}${panelAsistente.ESTILO}
      .r-fila .r-campo{margin:8px 0;min-width:0;}
      textarea.r-campo{resize:vertical;}
      .imp-fila{border:1px solid var(--r-borde);border-radius:12px;padding:14px;margin:12px 0;display:grid;grid-template-columns:1fr 1fr;gap:0 12px;}
      .imp-fila>.r-fila,.imp-fila>.r-nota-imp{grid-column:1/-1;}
      .imp-fila .r-campo{margin-bottom:8px;}
      .imp-fila.revisar{border:2px solid ${MARCA.oro};}
      .r-nota-imp{font-weight:700;}
      .imp-fila .r-fila .r-btn{margin-left:6px;white-space:nowrap;flex:none;}
      .p-foto{display:flex;gap:14px;align-items:center;margin-top:14px;}
      .p-foto-img{width:96px;height:96px;object-fit:cover;border-radius:12px;flex:none;background:var(--r-tenue);}
      .imp-enlace{margin-top:12px;}
      .imp-enlace label{display:block;margin-bottom:8px;}
      .imp-foto{display:flex;align-items:center;gap:10px;grid-column:1/-1;margin:4px 0 10px;}
      .imp-foto img{width:72px;height:72px;object-fit:cover;border-radius:10px;flex:none;}
      .imp-foto span,.imp-foto b{flex:1;min-width:0;}
      .imp-secciones>p{font-weight:700;margin:12px 0 4px;}
      .p-foto-ancha{width:160px;height:90px;}
      .p-foto-seccion{margin:4px 0 12px;}
      @media(max-width:420px){.p-foto-ancha{width:110px;height:62px;}}
      .p-foto-vacia{display:flex;align-items:center;justify-content:center;font-size:2rem;}
      .p-foto-btn{cursor:pointer;margin:0 6px 6px 0;}
      .p-foto-btn:focus-within{outline:2px solid ${MARCA.verde};outline-offset:2px;}
      .p-foto-estado{margin:4px 0 0;font-size:.84rem;}
      .p-foto-estado.mal{color:#b3261e;font-weight:700;}
      .imp-archivo{border:2px dashed var(--r-borde);border-radius:14px;padding:16px;margin:14px 0 6px;}
      .imp-archivo p{margin:0 0 8px;}
      .imp-elegir{display:inline-flex;align-items:center;gap:8px;cursor:pointer;margin:4px 0 8px;}
      .imp-oculto{position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;}
      .imp-oculto:focus-visible + .imp-consejo{outline:2px solid ${MARCA.verde};}
      .imp-consejo{font-size:.84rem;}
      .imp-estado{border-radius:10px;padding:12px 14px;margin-top:8px;font-weight:600;background:var(--r-tenue);}
      .imp-estado.leyendo::before{content:"";display:inline-block;width:14px;height:14px;margin-right:8px;vertical-align:-2px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:imp-gira 0.8s linear infinite;}
      .imp-estado.mal{background:#fdecea;color:#8a1c12;}
      .imp-estado.bien{border-left:4px solid ${MARCA.verde};}
      html.tapin-dark .imp-estado.mal{background:#4a1a15;color:#ffd9d3;}
      @keyframes imp-gira{to{transform:rotate(360deg);}}
      @media(prefers-reduced-motion:reduce){.imp-estado.leyendo::before{animation:none;}}
      .imp-o{display:flex;align-items:center;gap:10px;color:var(--r-suave);font-size:.84rem;margin:14px 0 4px;}
      .imp-o::before,.imp-o::after{content:"";flex:1;height:1px;background:var(--r-borde);}
      .imp-revisar{border-left:5px solid ${MARCA.oro};}
      .imp-revisar p{margin:0 0 8px;}
      .imp-revisar-botones{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}
      .cobro>summary{display:flex;align-items:center;justify-content:space-between;gap:12px;list-style:none;min-height:48px;}
      .cobro>summary::-webkit-details-marker{display:none;}
      .cobro[open]>summary{margin-bottom:14px;}
      .cobro small{display:block;color:var(--r-suave);font-size:.84rem;margin-top:2px;}
      .cobro-estado{flex:none;max-width:45%;text-align:center;border-radius:99px;padding:9px 15px;font-size:.84rem;font-weight:800;background:${MARCA.verdeOscuro};color:#fff;}
      .cobro-estado.si{background:var(--r-tenue);color:var(--r-texto);}
      .cobro-estado.pronto,html.tapin-dark .cobro-estado.pronto{background:transparent;border:1px dashed var(--r-borde);color:var(--r-suave);}
      .cobro-aviso{border-left:5px solid ${MARCA.oro};}
      .cobro-aviso p{margin:0 0 6px;}
      html.tapin-dark .cobro-estado:not(.si){background:#ffdc7a;color:#062e1e;}
      .cobro .r-caja{box-shadow:none;}
      @media(max-width:560px){.imp-fila{grid-template-columns:1fr;}}
      /* Mesas en vivo */
      .v-cabeza{display:flex;align-items:center;gap:10px 16px;flex-wrap:wrap;margin-bottom:12px;}
      .v-cabeza h2{margin:0;}.v-cabeza .v-oculto{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);}
      .v-cabeza #v-act{flex:1;min-width:140px;font-size:.88rem;}
      .v-cabeza .r-btn{min-height:40px;padding:8px 14px;font-size:.88rem;}
      .v-cifras{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:0 0 14px;}
      .v-cifra{background:var(--r-caja);border:1px solid var(--r-borde);border-radius:14px;padding:12px 14px;}
      .v-cifra b{display:block;font-size:1.5rem;line-height:1.15;font-variant-numeric:tabular-nums;}
      .v-cifra span{color:var(--r-suave);font-size:.8rem;}
      .v-banner{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:#fff5d9;border:1px solid ${MARCA.oro};border-radius:14px;padding:12px 14px;margin:0 0 14px;font-weight:700;color:#062e1e;}
      .v-banner a:not(.r-btn){color:#062e1e;}
      #v-alertas{display:grid;gap:8px;margin:0 0 14px;}
      #v-alertas:empty{display:none;}
      .v-alerta{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;text-align:left;font:inherit;font-weight:700;border:0;border-radius:14px;padding:14px 16px;min-height:56px;cursor:pointer;background:${MARCA.verde};color:#fff;}
      .v-alerta.ayuda{background:${MARCA.rojo};}
      .v-alerta.cuenta{background:#f2b632;color:#062e1e;}
      .v-alerta.devolver{background:#fff;color:${MARCA.rojo};border:2px solid ${MARCA.rojo};}
      .v-alerta-t{flex:none;font-size:.84rem;font-weight:700;opacity:.9;}
      .v-alerta-fila{display:flex;gap:8px;align-items:stretch;}
      .v-alerta-fila .v-alerta{flex:1;min-width:0;}
      .v-alerta-fila .v-atendido{flex:none;min-height:56px;border-radius:14px;padding:0 18px;}
      .v-atencion{background:#f2b632!important;color:#062e1e!important;border-color:#f2b632!important;animation:v-latido 1.6s ease-in-out infinite;}
      @keyframes v-latido{50%{box-shadow:0 0 0 6px rgba(242,182,50,.35);}}
      .v-alerta-t.tarde{text-decoration:underline;}
      .v-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;}
      .v-mesa{display:flex;flex-direction:column;align-items:flex-start;gap:4px;min-height:128px;text-align:left;font:inherit;color:var(--r-texto);background:var(--r-caja);border:1px solid var(--r-borde);border-radius:16px;padding:14px;cursor:pointer;transition:transform .12s,box-shadow .12s;}
      .v-mesa:hover{transform:translateY(-2px);box-shadow:0 6px 18px rgba(6,46,30,.12);}
      .v-nombre{font-size:1.12rem;font-weight:800;line-height:1.2;}
      .v-estado{font-size:.8rem;font-weight:800;text-transform:uppercase;letter-spacing:.03em;}
      .v-hace{font-size:.82rem;opacity:.85;}
      .v-hace.tarde{font-weight:800;opacity:1;}
      .v-quien,.v-linea{font-size:.86rem;overflow-wrap:anywhere;}
      .v-cobrar{margin-top:auto;font-weight:800;font-size:.9rem;}
      .v-marcas{display:flex;flex-wrap:wrap;gap:4px;}
      .v-marcas i{font-style:normal;font-size:.72rem;font-weight:800;border-radius:99px;padding:2px 8px;background:rgba(6,46,30,.1);}
      .v-mesa.ayuda{background:${MARCA.rojo};border-color:${MARCA.rojo};color:#fff;}
      .v-mesa.cuenta{background:#f2b632;border-color:#f2b632;color:#062e1e;}
      .v-mesa.listo{background:${MARCA.verde};border-color:${MARCA.verde};color:#fff;}
      .v-mesa.ayuda .v-marcas i,.v-mesa.listo .v-marcas i{background:rgba(255,255,255,.22);}
      .v-mesa.nuevo{border:3px solid ${MARCA.verdeOscuro};padding:12px;}
      .v-mesa.preparando{background:var(--r-tenue);}
      .v-mesa.pagada{background:var(--r-fondo);border-style:dashed;}
      .v-mesa.libre{background:transparent;border:2px dashed #dedccc;min-height:96px;}
      .v-mesa.libre .v-nombre{opacity:.6;}
      .v-vacio{grid-column:1/-1;background:var(--r-caja);border:1px dashed var(--r-borde);border-radius:16px;padding:22px;text-align:center;}
      .v-todas{grid-column:1/-1;margin:0 0 4px;}
      #v-sinmesa:not(:empty){margin-top:22px;}
      .v-hoja{border:0;padding:0;width:100%;max-width:100%;max-height:88vh;margin:auto 0 0;border-radius:20px 20px 0 0;background:var(--r-fondo);color:var(--r-texto);overflow:auto;}
      .v-hoja::backdrop{background:rgba(6,46,30,.45);}
      .v-hoja-cabeza{position:sticky;top:0;z-index:1;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;background:var(--r-fondo);padding:18px 18px 10px;border-bottom:1px solid var(--r-borde);}
      .v-hoja-cabeza h3{margin:0 0 6px;font-size:1.3rem;}
      #v-hoja-titulo:focus{outline:none;}
      #v-hoja-error,#v-hoja-cont{margin-left:18px;margin-right:18px;}
      #v-hoja-cont{padding:6px 0 24px;}
      @media(min-width:760px){.v-hoja{margin:0 0 0 auto;height:100vh;max-height:100vh;width:420px;border-radius:0;}}
      .v-pedido{background:var(--r-caja);border:1px solid var(--r-borde);border-radius:14px;padding:14px;margin:12px 0;}
      .v-pedido ul{margin:8px 0;padding-left:18px;}
      .v-pasos{display:flex;gap:4px;list-style:none;padding:0;margin:8px 0;}
      .v-pasos li{flex:1;text-align:center;font-size:.72rem;font-weight:700;border-radius:8px;padding:6px 2px;background:var(--r-fondo);color:var(--r-suave);}
      .v-pasos li.hecho{background:${MARCA.verde};color:#fff;}
      .v-cancelado{opacity:.6;}
      .v-aviso{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;background:#fdecea;color:#8a1c10;border-radius:12px;padding:12px;margin:10px 0;font-weight:700;}
      .v-pie{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;}
      .v-pie .r-btn{flex:1 1 140px;}
      .v-chip{display:inline-block;border-radius:99px;padding:3px 10px;font-size:.78rem;font-weight:800;background:var(--r-tenue);}
      .v-chip.ayuda{background:${MARCA.rojo};color:#fff;}
      .v-chip.cuenta{background:#f2b632;color:#062e1e;}
      .v-chip.listo{background:${MARCA.verde};color:#fff;}
      @media(max-width:700px){.v-cifras{grid-template-columns:repeat(2,minmax(0,1fr));}.v-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;}}
      @media(prefers-reduced-motion:reduce){.v-mesa{transition:none;}.v-mesa:hover{transform:none;}.v-atencion{animation:none;}}
    `, `
      ${htmlSidebarNegocio ? `<div class="dashboard-layout">
      ${htmlSidebarNegocio({ slug, clave: req.claveDueno, nombre: req.negocio.nombre, activo: "pedidos", pedidos: true, soloLectura: false })}
      <main class="dashboard-main">` : `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 28)}</div>
        <a class="back" href="/mi-panel/${s}?key=${e(encodeURIComponent(req.claveDueno))}&amp;ver=resenas">&larr; Reseñas</a></div>`}
      <div class="content">
        <h1 class="titulo-pagina">${e(req.negocio.nombre)} hoy</h1>
        <p class="subtitulo">Mira tus mesas en vivo, lo que piden y lo que falta cobrar.</p>
        ${req.query.error === "vacio" ? `<div class="r-error" role="alert">Antes de abrir el menú, agrega al menos un producto y una mesa.</div>` : ""}
        ${(() => {
          const pr = estadoPrueba(slug, rest);
          if (!pr || pr.vencida) return "";
          const bienvenida = req.query.bienvenida === "1"
            ? `<p style="margin:0 0 6px;"><b>¡Bienvenido a Tapin!</b> Empieza agregando tus platos en <a href="#menu">Menú</a> y tus mesas en <a href="#mesas">Mesas</a>.</p>` : "";
          return `<div class="r-caja" style="border-left:4px solid ${MARCA.verde};">
            ${bienvenida}
            <p style="margin:0;">Prueba gratis: te ${pr.dias === 1 ? "queda <b>1 día</b>" : `quedan <b>${pr.dias} días</b>`}.
            Para seguir después, <a href="/suscripcion/${s}?key=${e(encodeURIComponent(req.claveDueno))}">agrega tu tarjeta</a>. No se cobra nada hasta que termine la prueba.</p>
          </div>`;
        })()}

        ${req.esAdmin ? `
        <form class="r-caja" method="POST" action="${url("/habilitar")}">
          <p><b>Solo administrador:</b> este servicio está ${rest.habilitado ? "activado" : "desactivado"} para este negocio.</p>
          <input type="hidden" name="habilitado" value="${rest.habilitado ? "no" : "si"}">
          <button type="submit" class="r-btn">${rest.habilitado ? "Desactivar servicio" : "Activar servicio"}</button>
        </form>` : ""}

        <nav class="p-nav" aria-label="Secciones del panel">
          <a href="#en-vivo"><b>En vivo</b><small>Mesas</small></a>
          <a href="#resumen"><b>Ventas</b><small>${n.hoy.pedidos} hoy</small></a>
          <a href="#menu"><b>Menú</b><small>${rest.productos.length}</small></a>
          <a href="#inventario"><b>Inventario</b><small>${panelInventario.resumen(slug, rest)}</small></a>
          <a href="#puntos"><b>Puntos</b><small>${panelPuntos.resumen(rest)}</small></a>
          <a href="#asistente"><b>Asistente</b><small>${panelAsistente.resumen(slug)}</small></a>
          <a href="#clientes"><b>Clientes</b><small>${panelAsistente.resumenClientes(slug)}</small></a>
          <a href="#enlace"><b>Tu enlace</b><small>${panelEnlace.resumen(slug)}</small></a>
          <a href="#ajustes"><b>Ajustes</b><small>${rest.activo ? "Abierto" : rest.soloMenu ? "Solo menú" : "Cerrado"}</small></a>
        </nav>
        <section class="p-seccion" id="ajustes" data-seccion>
          <h2>Ajustes</h2>
          <p class="r-suave">Lo que se configura una vez. En el día a día casi no necesitas entrar aquí.</p>
          <h3 class="p-sub">Cómo atiendes y cobras</h3>
          <div class="p-ajustes">
            <a href="#atencion"><b>Atención</b><span>Abrir o cerrar, horario y propina</span><small class="${rest.activo ? "p-ok" : "p-aviso"}">${rest.activo ? "Abierto" : rest.soloMenu ? "Solo menú" : "Cerrado"}</small></a>
            <a href="#mesas"><b>Mesas y QR</b><span>Tus mesas y los códigos para imprimir</span><small>${rest.mesas.length} ${rest.mesas.length === 1 ? "mesa" : "mesas"}</small></a>
            <a href="#pagos"><b>Cobros</b><span>Cómo te pagan tus clientes</span><small>${cobraEnLinea(slug, rest) ? "Pago en línea activo" : "Solo pago en el local"}</small></a>
            <a href="#facturacion"><b>Facturación</b><span>Conexión con tu programa de facturas</span><small>${facturacion.activa(rest) ? panelFacturacion.cuantas(slug, "pendiente") + " por facturar" : "Sin activar"}</small></a>
            <a href="#cocina"><b>Equipo</b><span>Pantallas de cocina, meseros y caja</span><small>${(rest.dispositivos || []).length} ${(rest.dispositivos || []).length === 1 ? "equipo" : "equipos"}</small></a>
          </div>
          <h3 class="p-sub">Tu cuenta</h3>
          <div class="p-ajustes">
            <a href="/mi-panel/${s}/editar?key=${e(encodeURIComponent(req.claveDueno))}"><b>Datos del negocio</b><span>Nombre, dirección, correo y enlace de reseñas</span><small>${e(req.negocio.nombre)}</small></a>
            <a href="/mi-panel/${s}/configuracion?key=${e(encodeURIComponent(req.claveDueno))}"><b>Cuenta y seguridad</b><span>Clave, acceso de solo lectura, reportes y pausa</span><small>Tu acceso</small></a>
            <a href="/suscripcion/${s}?key=${e(encodeURIComponent(req.claveDueno))}"><b>Plan y pago</b><span>Tu plan de Tapin y la tarjeta</span><small>Suscripción</small></a>
          </div>
        </section>
        <section class="p-seccion" id="en-vivo" data-seccion>
          <div class="v-cabeza"><h2 class="v-oculto">Mesas en vivo</h2>
            <span id="v-act" class="r-suave" aria-live="polite">Cargando…</span>
            <button type="button" class="r-btn claro" id="v-sonido">Avisarme con sonido</button></div>
          <div id="v-red" class="r-error" role="alert" hidden>Sin conexión. Lo que ves puede no estar al día.</div>
          <div id="v-banner"></div>
          <div class="v-cifras" id="v-cifras"></div>
          <div id="v-alertas" aria-live="polite"></div>
          <div class="v-grid" id="v-grid"><p class="r-suave">Cargando tus mesas…</p></div>
          <div id="v-sinmesa"></div>
          <dialog id="v-hoja" class="v-hoja" aria-labelledby="v-hoja-titulo">
            <div class="v-hoja-cabeza"><div><h3 id="v-hoja-titulo" tabindex="-1"></h3><span id="v-hoja-estado"></span></div>
              <button type="button" class="r-btn claro" id="v-hoja-cerrar">Cerrar</button></div>
            <div id="v-hoja-error" class="r-error" role="alert" hidden></div>
            <div id="v-hoja-cont"></div>
          </dialog>
        </section>
${seccionResumen}
        <section class="p-seccion" id="atencion" data-seccion>
        <h2>Atención</h2>
        <p class="r-suave">Elige qué puede hacer el cliente y cómo recibe y paga su pedido.</p>
        ${tablero([
          [rest.activo ? "Abierto" : rest.soloMenu ? "Solo menú" : "Cerrado", "atención", rest.activo ? "t-bien" : rest.soloMenu ? "" : "t-aviso"],
          [rest.entrega === "mesa" ? "A la mesa" : "En la barra", "entrega"],
          [rest.cobro === "despues" ? "Al final" : "Antes", "momento del pago"],
          [propinaActiva(rest) ? "Sí" : "No", "propina"],
          [general === "pedir" ? "Pedir" : general === "no" ? "Apagado" : "Ver menú", "QR general"],
        ], "Cómo atiendes")}
        <form class="r-caja" method="POST" action="${url("/config")}">
          <label>Tipo de negocio<select class="r-campo" name="tipoLocal">
            ${Object.entries(vocabulario.TIPOS).map(([k, t]) => opcion(k, vocabulario.tipoValido(rest.tipoLocal), escaparHtml(t.nombre))).join("")}</select></label>
          <p class="r-suave">${escaparHtml("Cambia las palabras que ven tú, tu equipo y tus clientes. Por ejemplo, en un hotel \"mesa\" pasa a ser \"habitación\"; en una tienda, \"caja\", y \"menú\" pasa a ser \"catálogo\". Tus productos no cambian.")}</p>
          <label>¿Qué puede hacer el cliente?<select class="r-campo" name="activo">
            ${opcion("no", modo, "Nada todavía (cerrado)")}${opcion("menu", modo, "Solo ver el menú")}${opcion("si", modo, "Ver el menú y pedir desde la mesa")}</select></label>
          <p class="r-suave">La entrega y el momento del pago solo se usan si el cliente puede pedir.</p>
          <label>Moneda<select class="r-campo" name="moneda">
            <option value="COP" selected>COP: peso colombiano</option>
            <option value="USD" disabled>USD: dólar (próximamente)</option></select></label>
          <label>Cuando el pedido está listo<select class="r-campo" name="entrega">
            ${opcion("recoger", rest.entrega, "El cliente lo recoge en la barra")}${opcion("mesa", rest.entrega, "Se lo llevamos a la mesa")}</select></label>
          <label>¿Cuándo paga el cliente?<select class="r-campo" name="cobro">
            ${opcion("despues", rest.cobro, "Al final, como en un restaurante normal")}${opcion("antes", rest.cobro, "Antes de preparar el pedido (comidas rápidas)")}</select></label>
          <p class="r-suave"><b>Al final:</b> el cliente pide sin pagar, puede pedir varias veces y, al terminar, paga la cuenta desde su celular: toda junta o dividida, y cada persona paga su parte desde su propio celular. También puede pagarle al mesero. <b>Antes:</b> la cocina empieza cuando el pedido está pagado.</p>
          <label>Propina voluntaria<select class="r-campo" name="propina">
            ${opcion("no", propinaActiva(rest) ? "si" : "no", "No preguntar")}${opcion("si", propinaActiva(rest) ? "si" : "no", "Ofrecer propina: sin propina, 5%, 10% u otro valor")}</select></label>
          <p class="r-suave">La propina es voluntaria: el cliente la elige al pedir y siempre puede dejarla en cero. Por ley lo sugerido no pasa del 10%. Se suma al pago, pero no cuenta como venta: la ves aparte en "Ventas".</p>
          <button type="submit" class="r-btn">Guardar</button>
        </form>

        </section>

        <section class="p-seccion" id="menu" data-seccion>
        <h2>Menú</h2>
        <p class="r-suave">Sube todo de una vez o agrega productos. Abre una categoría para editarla.</p>
        ${tableroMenu}
        ${rest.menuPorRevisar && rest.productos.length ? `
        <div class="r-caja imp-revisar" role="status">
          <p><b>Revisa tu menú como lo verán tus clientes.</b></p>
          <p class="r-suave">Lo subiste hace poco. Ábrelo y comprueba nombres, precios y categorías antes de compartirlo. Si algo está mal, corrígelo abajo.</p>
          <div class="imp-revisar-botones">
            <a class="r-btn" href="${url("/ver-menu")}" target="_blank" rel="noopener">Ver mi menú</a>
            <form method="POST" action="${url("/menu-revisado")}" style="margin:0;"><button type="submit" class="r-btn claro">Ya lo revisé, está bien</button></form>
          </div>
        </div>` : rest.productos.length ? `<p><a class="r-btn" style="text-decoration:none;" href="${url("/ver-menu")}" target="_blank" rel="noopener">Ver mi menú como lo ven mis clientes</a></p>` : ""}
        <details class="r-caja" id="importar"${rest.productos.length ? "" : " open"}>
          <summary><b>Subir todo el menú</b></summary>
          <div class="imp-archivo">
            <p><b>Con fotos, PDF o Word</b></p>
            <p class="r-suave">Toma fotos de tu carta (una por página) o sube el PDF o el Word. Leemos los productos y precios, y tú revisas todo antes de guardar.</p>
            <label class="r-btn imp-elegir" for="imp-archivos">📷 Tomar fotos o elegir archivos</label>
            <input type="file" id="imp-archivos" class="imp-oculto" multiple accept="image/*,.pdf,application/pdf,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.txt,text/plain">
            <p class="r-suave imp-consejo">Para que se lea bien: buena luz, la carta de frente y completa, sin reflejos ni dedos encima. Si tu menú trae fotos de los platos, también las ponemos en cada plato.</p>
            <div class="imp-enlace">
              <label>O pega el enlace de tu menú<input class="r-campo" id="imp-url" type="url" inputmode="url" autocomplete="off" maxlength="2000" placeholder="https://… (PDF, Google Drive, Dropbox o tu página)"></label>
              <button type="button" class="r-btn claro" id="imp-leer-enlace">Leer enlace</button>
              <p class="r-suave imp-consejo">¿Tu menú está en Canva? Toca Compartir → Descargar → PDF y súbelo con el botón de arriba.</p>
            </div>
            <div id="imp-estado" class="imp-estado" role="status" aria-live="polite" hidden></div>
          </div>
          <p class="imp-o"><span>o pega el texto</span></p>
          <p class="r-suave">Pega tu menú desde WhatsApp, Word, un PDF o Excel. Pon cada categoría en una línea y cada producto con su precio en otra. Podrás revisarlo antes de guardar.</p>
          <label>Tu menú<textarea class="r-campo" id="imp-texto" rows="9" maxlength="40000" placeholder="Bebidas&#10;Capuchino - Con leche cremada $8.500&#10;Limonada 7.000&#10;&#10;Para comer&#10;Sándwich de pollo 18.500"></textarea></label>
          <p class="r-suave">Desde Excel, copia las columnas así: Categoría, Nombre, Descripción y Precio. Si un producto ya existe con la misma categoría y nombre, se actualizará su precio.</p>
          <button type="button" class="r-btn" id="imp-leer">Revisar menú</button>
          <div id="imp-error" class="r-error" role="alert" hidden></div>
          <div id="imp-revision" hidden>
            <h3 id="imp-resumen" tabindex="-1"></h3>
            <div id="imp-filas"></div>
            <button type="button" class="r-btn" id="imp-guardar">Guardar en el menú</button>
          </div>
        </details>
        ${productos || `<p class="r-suave">Todavía no tienes productos.</p>`}
        <details class="r-caja"><summary><b>+ Agregar un solo producto</b></summary>
          <form method="POST" action="${url("/producto")}" style="margin-top:14px;">${campos()}
            <button type="submit" class="r-btn">Agregar al menú</button></form>
        </details>
        <datalist id="categorias">${categorias.map((c) => `<option value="${e(c)}"></option>`).join("")}</datalist>

        </section>

        ${panelInventario.seccion({ slug, rest, url, fecha, tablero })}
        ${panelPuntos.seccion({ slug, rest, url, fecha, tablero })}
        ${panelAsistente.seccion({ slug, rest, url, fecha, tablero, negocio: req.negocio })}
        ${panelAsistente.seccionClientes({ slug, url, tablero, negocio: req.negocio })}
        ${panelEnlace.seccion({ slug, url, negocio: req.negocio })}

        <section class="p-seccion" id="mesas" data-seccion>
        <h2>Mesas y QR</h2>
        <p class="r-suave">Cada enlace identifica su mesa. Puedes usarlo en un QR o en una tarjeta NFC. También sirve para un punto como "Barra".</p>
        ${tableroMesas}
        ${mesas ? `<div class="m-mesas">${mesas}</div>` : ""}
        <form class="r-caja" method="POST" action="${url("/mesa")}">
          <label>Nombre<input class="r-campo" name="nombre" maxlength="40" required placeholder="Ej: Mesa 1"></label>
          <button type="submit" class="r-btn">Agregar mesa</button>
        </form>
        ${conectarPlaca}

        <h3 class="p-sub">¿Ya tienes un QR?</h3>
        <div class="r-caja">
          <p class="r-suave">Si puedes cambiar o redirigir el enlace de tu QR, usa este. Sirve para el mismo QR en todas las mesas, y no tienes que reimprimirlo.</p>
          ${enlace(`${origen}/menu/${s}`)}
          <form method="POST" action="${url("/general")}">
            <label>Con este enlace, el cliente puede<select class="r-campo" name="general">
              ${opcion("menu", general, "Solo ver el menú (recomendado)")}${opcion("pedir", general, "Elegir su mesa y pedir")}${opcion("no", general, "Nada (enlace apagado)")}</select></label>
            <p class="r-suave">Para elegir mesa y pedir, también debes permitir los pedidos en Atención. Cualquiera con este enlace podría pedir, incluso desde fuera. Si lo permites, cobra antes de preparar y no lo publiques en redes.</p>
            <button type="submit" class="r-btn">Guardar</button>
          </form>
        </div>

        </section>

        <section class="p-seccion" id="pagos" data-seccion>
        <h2>Cobros</h2>
        <p class="r-suave">Conecta una o varias opciones. El dinero siempre va directo a tu negocio, no a Tapin.</p>
        ${tableroCobros}
        ${!CLAVE_PAGOS ? `<div class="r-caja cobro-aviso" role="status"><p><b>Los pagos en línea se activan muy pronto.</b></p><p class="r-suave">Tapin está terminando de activarlos. Mientras tanto, tus clientes pueden pagar en la caja o por transferencia (más abajo, en “Los confirma tu equipo”). No tienes que hacer nada: cuando estén listos, aquí podrás conectar tu cuenta.</p></div>` : ""}
        <h3 class="p-sub">Se confirman automáticamente</h3>
        <p class="r-suave">Conecta el sistema que ya usa tu negocio. Puedes conectar varios, pero solo uno cobra a la vez.</p>

        <details class="r-caja cobro"${rest.mercadopago ? " open" : ""}>
          <summary><span><b>Mercado Pago</b><small>Inicia sesión y autoriza</small></span>${estadoSistema("mercadopago", mpDisponible)}</summary>
          ${!mpDisponible && !rest.mercadopago ? `<p>Esta conexión todavía no está disponible. Mientras tanto, puedes usar tu enlace de cobro en “Otro sistema”.</p>` : `
          <p>El cliente paga con Mercado Pago y el dinero entra a <b>tu cuenta</b>. Tapin no recibe tu dinero ni ve tu contraseña. Mercado Pago te cobra sus tarifas.</p>
          ${controlSistema("mercadopago", rest.mercadopago ? `Cuenta número ${e(rest.mercadopago.usuario)}` : "")}
          ${mpDisponible ? `<form method="POST" action="${url("/mercadopago")}" style="margin-top:10px;">
            <p class="r-suave">Te llevaremos a Mercado Pago. Entra con la cuenta del negocio y acepta la conexión. Esto le permite a Tapin crear cobros y consultar pagos. Antes de aceptar, revisa los permisos que te muestra Mercado Pago.</p>
            <button type="submit" class="r-btn${rest.mercadopago ? " claro" : ""}">${rest.mercadopago ? "Conectar de nuevo" : "Conectar con Mercado Pago"}</button>
          </form>` : ""}`}
        </details>

        <details class="r-caja cobro"${rest.bold ? " open" : ""}>
          <summary><span><b>Bold</b><small>Con tu llave de identidad</small></span>${estadoSistema("bold", !!CLAVE_PAGOS)}</summary>
          ${!CLAVE_PAGOS ? `<p>Los pagos en línea todavía no están disponibles.</p>` : `
          <p>El cliente paga con Bold y el dinero entra a <b>tu cuenta</b>. Tapin no recibe tu dinero. Bold te cobra sus tarifas.</p>
          ${controlSistema("bold", rest.bold ? `Llave terminada en ${e(rest.bold.final)}` : "")}
          ${rest.bold ? `<details class="r-caja" style="margin:14px 0 0;"><summary><b>Cambiar la llave</b></summary>` : ""}
          <form method="POST" action="${url("/bold")}" autocomplete="off" style="margin-top:10px;">
            <p>En Bold, activa las llaves del <b>Botón de pagos</b> y copia la <b>llave de identidad</b>. Nunca pegues aquí la llave secreta.</p>
            <label>Llave de identidad<input class="r-campo" type="password" name="llave" required maxlength="250" autocomplete="new-password"></label>
            <label>Esta llave es<select class="r-campo" name="ambiente"><option value="test">De prueba (empieza con esta)</option><option value="prod">De producción: cobra dinero real</option></select></label>
            <button type="submit" class="r-btn${rest.bold ? " claro" : ""}">${rest.bold ? "Cambiar llave" : "Conectar Bold"}</button>
          </form>${rest.bold ? "</details>" : ""}`}
        </details>

        <details class="r-caja cobro"${rest.placetopay ? " open" : ""}>
          <summary><span><b>PlacetoPay</b><small>Con las llaves de tu Checkout</small></span>${estadoSistema("placetopay", !!CLAVE_PAGOS)}</summary>
          ${!CLAVE_PAGOS ? `<p>Los pagos en línea todavía no están disponibles.</p>` : `
          <p>El cliente paga con PlacetoPay y el dinero entra a <b>tu cuenta</b>. Tapin no recibe tu dinero. PlacetoPay te cobra sus tarifas y recibe la dirección IP y el tipo de navegador del cliente, porque los exige.</p>
          ${controlSistema("placetopay", rest.placetopay ? e(rest.placetopay.servidor.replace("https://", "")) : "")}
          ${rest.placetopay ? `<details class="r-caja" style="margin:14px 0 0;"><summary><b>Cambiar los datos</b></summary>` : ""}
          <form method="POST" action="${url("/placetopay")}" autocomplete="off" style="margin-top:10px;">
            <p>Pídele a PlacetoPay los datos de <b>Web Checkout</b>. Empieza con los de prueba. Nunca pegues la contraseña de tu cuenta.</p>
            <label>Dirección de Checkout<input class="r-campo" type="url" name="servidor" required maxlength="200" placeholder="https://checkout-test.placetopay.com"></label>
            <label>Login<input class="r-campo" name="login" required maxlength="120" autocomplete="off" spellcheck="false"></label>
            <label>Llave secreta (secretKey)<input class="r-campo" type="password" name="secreto" required maxlength="200" autocomplete="new-password"></label>
            <p class="r-suave">La guardamos cifrada y no la volvemos a mostrar. Comprobaremos los datos cuando hagas el primer pago de prueba.</p>
            <button type="submit" class="r-btn${rest.placetopay ? " claro" : ""}">${rest.placetopay ? "Cambiar datos" : "Conectar PlacetoPay"}</button>
          </form>${rest.placetopay ? "</details>" : ""}`}
        </details>

        <details class="r-caja cobro"${rest.payu ? " open" : ""}>
          <summary><span><b>PayU</b><small>Con los datos de tu cuenta PayU</small></span>${estadoSistema("payu", !!CLAVE_PAGOS)}</summary>
          ${!CLAVE_PAGOS ? `<p>Los pagos en línea todavía no están disponibles.</p>` : `
          <p>El cliente paga con PayU y el dinero entra a <b>tu cuenta</b>. Tapin no recibe tu dinero. PayU te cobra sus tarifas.</p>
          ${controlSistema("payu", rest.payu ? `Comercio ${e(rest.payu.comercio)} · cuenta ${e(rest.payu.cuenta)}` : "")}
          ${rest.payu ? `<details class="r-caja" style="margin:14px 0 0;"><summary><b>Cambiar los datos</b></summary>` : ""}
          <form method="POST" action="${url("/payu")}" autocomplete="off" style="margin-top:10px;">
            <p>En tu módulo de PayU, entra a <b>Configuración → Configuración técnica</b>. Ahí están los cuatro datos. Nunca pegues la contraseña de tu cuenta.</p>
            <label>Merchant ID (ID de comercio)<input class="r-campo" name="comercio" required maxlength="12" inputmode="numeric" autocomplete="off"></label>
            <label>Account ID (ID de la cuenta de Colombia)<input class="r-campo" name="cuenta" required maxlength="12" inputmode="numeric" autocomplete="off"></label>
            <label>API Login<input class="r-campo" name="apiLogin" required maxlength="60" autocomplete="off" spellcheck="false"></label>
            <label>API Key<input class="r-campo" type="password" name="apiKey" required maxlength="80" autocomplete="new-password"></label>
            <label>Estos datos son<select class="r-campo" name="ambiente"><option value="test">De prueba (empieza con estos)</option><option value="prod">De producción: cobra dinero real</option></select></label>
            <p class="r-suave">La API Key la guardamos cifrada y no la volvemos a mostrar. Comprobaremos el API Login y la API Key con PayU, sin cobrar nada.</p>
            <button type="submit" class="r-btn${rest.payu ? " claro" : ""}">${rest.payu ? "Cambiar datos" : "Conectar PayU"}</button>
          </form>${rest.payu ? "</details>" : ""}`}
        </details>

        <details class="r-caja cobro"${rest.openpay ? " open" : ""}>
          <summary><span><b>Openpay</b><small>Con las llaves de tu panel Openpay</small></span>${estadoSistema("openpay", !!CLAVE_PAGOS)}</summary>
          ${!CLAVE_PAGOS ? `<p>Los pagos en línea todavía no están disponibles.</p>` : `
          <p>El cliente paga con tarjeta en Openpay y el dinero entra a <b>tu cuenta</b>. Tapin no recibe tu dinero. Openpay te cobra sus tarifas.</p>
          ${controlSistema("openpay", rest.openpay ? `Comercio ${e(rest.openpay.comercio)}` : "")}
          ${rest.openpay ? `<details class="r-caja" style="margin:14px 0 0;"><summary><b>Cambiar las llaves</b></summary>` : ""}
          <form method="POST" action="${url("/openpay")}" autocomplete="off" style="margin-top:10px;">
            <p>En tu panel de Openpay, entra a <b>Configuración → Credenciales de API</b>. Empieza con las del ambiente de pruebas (sandbox).</p>
            <label>ID de comercio<input class="r-campo" name="comercio" required maxlength="40" autocomplete="off" spellcheck="false"></label>
            <label>Llave privada (empieza por sk_)<input class="r-campo" type="password" name="llave" required maxlength="90" autocomplete="new-password"></label>
            <label>Estas llaves son<select class="r-campo" name="ambiente"><option value="test">De pruebas (sandbox)</option><option value="prod">De producción: cobra dinero real</option></select></label>
            <p class="r-suave">Openpay no tiene otra forma de conectarse: necesita la llave privada. La guardamos cifrada, no la volvemos a mostrar y la comprobamos con Openpay sin cobrar nada.</p>
            <button type="submit" class="r-btn${rest.openpay ? " claro" : ""}">${rest.openpay ? "Cambiar llaves" : "Conectar Openpay"}</button>
          </form>${rest.openpay ? "</details>" : ""}`}
        </details>

        <details class="r-caja cobro"${rest.redeban ? " open" : ""}>
          <summary><span><b>Redeban</b><small>Enlace de pago de GlobalPay</small></span>${estadoSistema("redeban", !!CLAVE_PAGOS)}</summary>
          ${!CLAVE_PAGOS ? `<p>Los pagos en línea todavía no están disponibles.</p>` : `
          <p>El cliente paga en la página de GlobalPay de Redeban y el dinero entra a <b>tu cuenta</b>. Tapin no recibe tu dinero. Redeban te cobra sus tarifas. Es para pagos en línea: tu datáfono de Redeban sigue igual y esos pagos se marcan como “Tarjeta”.</p>
          ${controlSistema("redeban", rest.redeban ? `Aplicación ${e(rest.redeban.codigo)}` : "")}
          ${rest.redeban ? `<details class="r-caja" style="margin:14px 0 0;"><summary><b>Cambiar los datos</b></summary>` : ""}
          <form method="POST" action="${url("/redeban")}" autocomplete="off" style="margin-top:10px;">
            <p><b>1.</b> Escríbele a GlobalPay (integraciones@globalpay.com.co) y pide las credenciales de servidor para <b>LinkToPay</b>. Pídeles también que envíen los avisos de pago (callback) a esta dirección:</p>
            ${enlace(`${origen}/webhook/redeban/restaurante/${s}`)}
            <p class="r-suave">Sin esos avisos Tapin no puede confirmar los pagos, porque GlobalPay no deja consultarlos.</p>
            <p><b>2.</b> Pega los datos que te den.</p>
            <label>Application code (servidor)<input class="r-campo" name="codigo" required maxlength="60" autocomplete="off" spellcheck="false"></label>
            <label>Application key (servidor)<input class="r-campo" type="password" name="llave" required maxlength="200" autocomplete="new-password"></label>
            <label>Correo para los comprobantes<input class="r-campo" type="email" name="correo" required maxlength="120" placeholder="pagos@turestaurante.com"></label>
            <p class="r-suave">GlobalPay exige un correo y Tapin no le pide el suyo al cliente: los comprobantes llegarán a este correo.</p>
            <label>Estos datos son<select class="r-campo" name="ambiente"><option value="test">De pruebas</option><option value="prod">De producción: cobra dinero real</option></select></label>
            <p class="r-suave">La llave la guardamos cifrada y no la volvemos a mostrar. Comprobaremos los datos con el primer pago de prueba.</p>
            <button type="submit" class="r-btn${rest.redeban ? " claro" : ""}">${rest.redeban ? "Cambiar datos" : "Conectar Redeban"}</button>
          </form>${rest.redeban ? "</details>" : ""}`}
        </details>

        <details class="r-caja cobro"${w ? " open" : ""}>
          <summary><span><b>Wompi</b><small>Pago en línea</small></span>
            <span class="cobro-estado${w && w.activo && cred ? " si" : !CLAVE_PAGOS ? " pronto" : ""}">${!CLAVE_PAGOS ? "Muy pronto" : !w ? "Conectar" : !cred ? "Reconectar" : !w.activo ? "Apagado" : w.ambiente === "test" ? "En prueba" : "Conectado"}</span></summary>
        ${!CLAVE_PAGOS ? `<div class="r-caja"><p>Los pagos en línea todavía no están disponibles. Por ahora, cobra en la caja.</p></div>` : `
        <div class="r-caja">
          <p>El cliente paga con Wompi y el dinero entra a <b>tu cuenta de Wompi</b>. Tapin no recibe tu dinero. Wompi te cobra sus tarifas.</p>
          ${!w ? "" : !cred ? `<div class="r-error" role="alert">No pudimos abrir tu conexión. Vuelve a conectar tu cuenta.</div>` : `
          <p><b>${w.ambiente === "test" ? "Modo de prueba" : "Dinero real"} · ${w.activo ? "Activado" : "Apagado"}</b><br>
            <span class="r-suave">Llave pública terminada en ${e(w.publica.slice(-4))}. ${w.ultimoAviso
              ? `Último aviso de Wompi: ${e(new Date(w.ultimoAviso).toLocaleString("es-CO", { timeZone: zonaDe(req.negocio) }))}.`
              : "Todavía no ha llegado ningún aviso de Wompi."}</span></p>
          ${w.ambiente === "test" ? `<p class="r-nota-imp">Los pagos de prueba no son dinero real y no marcan el pedido como pagado. No los actives mientras atiendes clientes.</p>` : ""}
          <form method="POST" action="${url("/wompi/activo")}" ${w.activo ? "" : `data-confirmar="¿Confirmas que esta cuenta de Wompi es de tu restaurante y que ya pusiste la URL de eventos?"`}>
            <input type="hidden" name="activo" value="${w.activo ? "no" : "si"}">
            <button type="submit" class="r-btn">${w.activo ? "Apagar pagos en línea" : "Activar pagos en línea"}</button>
          </form>`}
        </div>
        <details class="r-caja"${w && cred ? "" : " open"}>
          <summary><b>${w ? "Cambiar la cuenta conectada" : "Conectar mi cuenta de Wompi"}</b></summary>
          <p><b>1.</b> En Wompi, abre la sección de desarrolladores y pon esta dirección como <b>URL de eventos</b>. Usa el mismo ambiente que tus llaves: pruebas o producción.</p>
          ${enlace(`${origen}/webhook/wompi/restaurante/${s}`)}
          <p class="r-suave">Wompi acepta una sola URL de eventos por ambiente. Si ya la usas para otra tienda o página, no la cambies: podrías dañar esos pagos. Escríbenos primero.</p>
          <p><b>2.</b> Copia estos datos. No necesitamos tu llave privada (empieza por prv_): nunca la pegues aquí.</p>
          <form method="POST" action="${url("/wompi")}" autocomplete="off">
            <label>Llave pública<input class="r-campo" name="publica" required maxlength="120" autocomplete="off" spellcheck="false" placeholder="pub_test_... o pub_prod_..."></label>
            <label>Secreto de integridad<input class="r-campo" type="password" name="integridad" required maxlength="160" autocomplete="new-password"></label>
            <label>Secreto de eventos<input class="r-campo" type="password" name="eventos" required maxlength="160" autocomplete="new-password"></label>
            <p class="r-suave">Guardamos los secretos cifrados y no los volvemos a mostrar. Empieza con las llaves de prueba.</p>
            <button type="submit" class="r-btn">Guardar conexión</button>
          </form>
          ${w ? `<form method="POST" action="${url("/wompi/quitar")}" data-confirmar="Se apagarán los pagos en línea y se borrarán los datos de conexión. ¿Continuar?" style="margin-top:10px;">
            <button type="submit" class="r-btn rojo">Desconectar Wompi</button></form>` : ""}
        </details>`}
        </details>

        <h3 class="p-sub">Los confirma tu equipo</h3>
        <div class="r-caja cobro r-fila">
          <span><b>En la caja</b><small>Efectivo, datáfono o transferencia</small></span>
          <span class="cobro-estado si">Disponible</span>
        </div>

        <details class="r-caja cobro">
          <summary><span><b>Nequi, Daviplata, Bre-B o banco</b><small>Transferencia</small></span>
            <span class="cobro-estado${cuentas.length ? " si" : ""}">${cuentas.length > 1 ? `${cuentas.length} agregadas` : cuentas.length ? "Agregado" : "Conectar"}</span></summary>
          <p>El cliente verá estos datos después de hacer su pedido y elegirá dónde transferir. Cualquiera que pida podrá verlos, así que usa cuentas del negocio. Nunca pongas claves ni códigos.</p>
          <p class="r-nota-imp">Un comprobante puede ser falso. Comprueba en tu cuenta que llegó el dinero.</p>
          ${cuentas.map((x) => `<div class="r-caja r-fila"><span style="min-width:0;overflow-wrap:anywhere;"><b>${e(x.medio)}</b><small>${e(x.numero)} · ${e(x.titular)}</small></span>
            <form method="POST" action="${url("/transferencia")}" data-confirmar="Los clientes ya no verán esta cuenta. ¿Quitarla?"><input type="hidden" name="quitar" value="${e(x.id)}"><button type="submit" class="r-btn rojo">Quitar</button></form></div>`).join("")}
          ${cuentas.length >= MAX_TRANSFERENCIAS ? `<p class="r-suave">Ya agregaste el máximo de ${MAX_TRANSFERENCIAS} cuentas.</p>` : `
          <form method="POST" action="${url("/transferencia")}" autocomplete="off">
            <label>Medio<select class="r-campo" name="medio">${MEDIOS_TRANSFERENCIA.map((x) => opcion(x, "", x)).join("")}</select></label>
            <label>Número, llave o cuenta<input class="r-campo" name="numero" required maxlength="80" autocomplete="off" placeholder="Si es un banco, incluye el banco y el tipo de cuenta"></label>
            <label>Nombre del titular<input class="r-campo" name="titular" required maxlength="80" autocomplete="off"></label>
            <button type="submit" class="r-btn">${cuentas.length ? "Agregar otra" : "Agregar datos"}</button>
          </form>`}
        </details>

        <details class="r-caja cobro">
          <summary><span><b>Otro sistema</b><small>PayU, ePayco, Addi y cualquiera con enlace</small></span>
            <span class="cobro-estado${enlaceCobro ? " si" : ""}">${enlaceCobro ? "Agregado" : "Conectar"}</span></summary>
          <p>Crea un enlace de cobro en tu cuenta y pégalo aquí. Debe servir para varios clientes y dejar que cada uno escriba el valor. No necesitamos tus llaves ni tu contraseña.</p>
          <p class="r-nota-imp">Tapin no sabe si el cliente pagó. Antes de preparar o entregar el pedido, comprueba en tu cuenta que llegó el valor exacto.</p>
          <form method="POST" action="${url("/enlace-cobro")}">
            <label>¿Qué sistema usas?<input class="r-campo" name="proveedor" required minlength="2" maxlength="30" list="sistemas-pago" autocomplete="off" placeholder="Ej: PayU, ePayco, Addi" value="${e(enlaceCobro && enlaceCobro.proveedor)}"></label>
            <datalist id="sistemas-pago">${PROVEEDORES.map((x) => `<option value="${x}"></option>`).join("")}</datalist>
            <label>Enlace de cobro<input class="r-campo" type="url" name="url" required maxlength="500" placeholder="https://..." value="${e(enlaceCobro && enlaceCobro.url)}"></label>
            <button type="submit" class="r-btn">${enlaceCobro ? "Guardar cambios" : "Agregar enlace"}</button>
          </form>
          <p class="r-suave">¿Quieres que se confirme automáticamente? <a href="https://wa.me/573003489609?text=${encodeURIComponent("Hola, quiero que Tapin confirme automáticamente los pagos de mi sistema: ")}" target="_blank" rel="noopener noreferrer">Escríbenos y dinos cuál usas</a>. Revisaremos si se puede conectar.</p>
          ${enlaceCobro ? quitarCobro("/enlace-cobro", "Los clientes ya no podrán pagar con este enlace. ¿Quitarlo?") : ""}
        </details>

        </section>

        ${panelFacturacion.seccion({ slug, rest, url, fecha, tablero })}

        <section class="p-seccion" id="cocina" data-seccion>
        <h2>Cocina y equipo</h2>
        <p class="r-suave">Cada persona de tu equipo usa su propio celular o tablet, y ve solo lo que necesita. Nadie entra sin que tú o tu encargado lo activen.</p>
        ${tableroEquipo}
        ${alertaReciente ? `
        <div class="r-error" role="alert"><b>Alerta de seguridad.</b> El ${e(fecha(rest.alertaEquipo))} alguien escribió varias veces un PIN de activación incorrecto. Si no fue tu equipo, cambia el PIN y revisa la lista de equipos.</div>` : ""}
        <div class="r-caja">
          <div class="r-fila"><b>PIN de activación</b>
            ${pinAct ? `<span class="r-suave">Creado el ${e(fecha(pinAct.creado))}</span>` : `<span class="r-suave">Sin crear</span>`}</div>
          <p class="r-suave">Solo lo tienen tú y tu encargado. <b>No se lo des a los empleados:</b> escríbelo tú en su celular o tablet para activarlo. Por seguridad, Tapin lo muestra una sola vez.</p>
          <form method="POST" action="${url("/pin-activacion")}"${pinAct ? ` data-confirmar="El PIN actual dejará de servir para activar equipos nuevos. Los equipos ya activados siguen funcionando. ¿Crear uno nuevo?"` : ""}>
            <button type="submit" class="r-btn${pinAct ? " claro" : ""}">${pinAct ? "Cambiar PIN" : "Crear PIN de activación"}</button>
          </form>
        </div>
        <div class="r-caja">
          <p><b>Cómo activar un equipo</b></p>
          <p class="r-suave">En el celular o tablet de la persona abre este enlace (o <b>tapincol.com/entrar</b> con el código <b>${e(slug)}</b>), elige su perfil, escribe su nombre y tú escribes el PIN.</p>
          ${enlace(`${origen}/equipo/${s}`)}
        </div>
        <div class="r-caja">
          <div class="r-fila"><b>Equipos activados (${equipos.length})</b>
            ${equipos.length ? `<form method="POST" action="${url("/equipos/quitar")}" data-confirmar="Todos los celulares y tablets del equipo quedarán por fuera hasta que los actives de nuevo. ¿Continuar?">
              <button type="submit" class="r-btn claro">Quitar todos</button></form>` : ""}</div>
          ${equipos.length ? equipos.map((d) => `
          <div class="eq-fila">
            <span><b>${e(d.nombre)}</b> · ${e(PERFILES[d.rol] ? PERFILES[d.rol].nombre : d.rol)}<small>${e(d.aparato || "")} · activado el ${e(fecha(d.creado))} · último uso ${e(fecha(d.usado || d.creado))}</small></span>
            <form method="POST" action="${url(`/equipo/${encodeURIComponent(d.id)}/quitar`)}" data-confirmar="${e(d.nombre)} ya no podrá ver ni cambiar pedidos desde ese equipo. ¿Quitarlo?">
              <button type="submit" class="r-btn claro">Quitar</button></form>
          </div>`).join("") : `<p class="r-suave">Todavía no hay equipos activados.</p>`}
          <p class="r-suave">Si alguien deja de trabajar contigo o pierde su celular, quítalo aquí. Cada equipo se desactiva solo a los 30 días, o a los 14 si no se usa.</p>
        </div>
        <details class="r-caja"${actividad.length ? " open" : ""}>
          <summary><b>Actividad del equipo</b></summary>
          ${actividad.length ? `<ul class="eq-actividad">${actividad.map((a) => `
            <li><small>${e(fecha(a.cuando))}</small> <b>${e(a.quien)}</b>: ${e(a.que)}</li>`).join("")}</ul>`
            : `<p class="r-suave">Aquí verás quién activa equipos, marca pagos, cancela pedidos o registra devoluciones.</p>`}
        </details>
        <details class="r-caja">
          <summary><b>Enlace directo de la cocina</b> · ${rest.enlaceCocinaApagado ? "apagado" : "encendido"}</summary>
          ${rest.enlaceCocinaApagado ? `
          <p class="r-suave">Apagado: la cocina solo entra con equipos activados. Es lo más seguro.</p>
          <form method="POST" action="${url("/enlace-cocina")}" data-confirmar="Quien tenga el nuevo enlace podrá ver y cambiar pedidos sin activar su equipo. ¿Encenderlo?">
            <input type="hidden" name="accion" value="encender">
            <button type="submit" class="r-btn claro">Encender enlace directo</button>
          </form>` : `
          <p class="r-suave">Quien tenga este enlace puede ver y cambiar los pedidos <b>sin activar su equipo</b>, y no queda registrado quién fue. Recomendamos activar los equipos y apagarlo.</p>
          ${enlace(`${origen}/cocina/${s}?k=${rest.claveCocina}`)}
          <div class="r-fila">
            <form method="POST" action="${url("/clave-cocina")}" data-confirmar="El enlace actual dejará de funcionar en todas las pantallas. ¿Continuar?">
              <button type="submit" class="r-btn claro">Cambiar enlace</button>
            </form>
            <form method="POST" action="${url("/enlace-cocina")}" data-confirmar="Las pantallas que usan este enlace dejarán de funcionar. ¿Apagarlo?">
              <input type="hidden" name="accion" value="apagar">
              <button type="submit" class="r-btn">Apagar enlace directo</button>
            </form>
          </div>`}
        </details>
        </section>
      </div>
      ${htmlSidebarNegocio ? `</main></div>` : ""}
      <script>${DATO}${leerPrecioCOP.toString()}
${leerMenuPegado.toString()}
${lectorLocal.textoDePaginaPdf.toString()}
${lectorLocal.prepararTextoLeido.toString()}${DATO}
(${clientePanel.toString()})(${jsonScript({
        guardar: urlPanel(req, "/importar"), leer: urlPanel(req, "/leer-menu"), leerEnlace: urlPanel(req, "/leer-enlace"),
        ia: lectorMenu.disponible(), local: "/lector-local/", leePdf: lectorLocal.leePdf, leeFotos: lectorLocal.leeFotos,
        fotoProducto: urlPanel(req, "/producto/__ID__/foto"), fotoCategoria: urlPanel(req, "/categoria-foto"), maximo: MAX_IMPORTAR,
        inicial: "en-vivo",
        actuales: rest.productos.map((p) => ({ categoria: p.categoria, nombre: p.nombre, precio: p.precio })),
      })});
(function () {
  const V = ${jsonScript({
        vivo: urlPanel(req, "/en-vivo"), base: `/mi-panel/${s}/restaurante`,
        q: `?key=${encodeURIComponent(req.claveDueno)}`, titulo: `Pedidos — ${req.negocio.nombre}`,
      })};
  V.visible = () => !document.getElementById("en-vivo").hidden;
  (${clienteEnVivo.toString()})(V);
  addEventListener("hashchange", () => V.recargar());
})();</script>
    `));
  });

  app.post(`${rutaPanel}/habilitar`, exigirDueno, (req, res) => {
    if (!req.esAdmin) return paginaMensaje(res, 403, "No autorizado", "Solo Tapin puede activar este servicio.");
    const rest = leerRestaurante(req.params.slug);
    rest.habilitado = req.body.habilitado === "si";
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req));
  });

  app.post(`${rutaPanel}/general`, exigirDueno, (req, res) => {
    if (!["no", "menu", "pedir"].includes(req.body.general)) {
      return paginaMensaje(res, 400, "Opción no válida", "Vuelve al panel y elige una de las opciones.");
    }
    const rest = leerRestaurante(req.params.slug);
    rest.general = req.body.general;
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#mesas");
  });

  // Cambiar las llaves con un pago en curso impediría confirmar ese pago.
  function hayPagosEnCurso(slug, sistema) {
    const limite = Date.now() - 30 * 60 * 1000;
    return leerComandas(slug).ordenes.some((o) => (o.intentosPago || []).some((i) =>
      (i.sistema || "wompi") === sistema && (!i.estado || i.estado === "PENDING")
      && new Date(i.vence).getTime() > (i.estado === "PENDING" ? Date.now() - 864e5 : limite)));
  }
  const avisoEnCurso = (res) => paginaMensaje(res, 409, "Hay un pago en curso", "Apaga los pagos en línea, espera unos 45 minutos y vuelve a intentarlo.");

  app.post(`${rutaPanel}/enlace-cobro`, exigirDueno, (req, res) => {
    if (SOLO_PRUEBAS) return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Aquí no se pueden agregar enlaces de cobro, porque podrían cobrar dinero real.");
    const rest = leerRestaurante(req.params.slug);
    if (req.body.quitar === "si") {
      delete rest.enlaceCobro;
    } else {
      const url = enlaceDeCobro(texto(req.body.url, 600));
      const proveedor = texto(req.body.proveedor, 60);
      if (!url || !/^[\p{L}\p{N}][\p{L}\p{N} .&+-]{1,29}$/u.test(proveedor)) {
        return paginaMensaje(res, 400, "Revisa el enlace", "Escribe el nombre del sistema (hasta 30 letras o números) y pega un enlace de cobro completo que empiece por https://");
      }
      rest.enlaceCobro = { proveedor, url };
    }
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });
  app.post(`${rutaPanel}/transferencia`, exigirDueno, (req, res) => {
    if (SOLO_PRUEBAS) return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Aquí no se pueden agregar cuentas para transferir, porque alguien podría enviar dinero real.");
    const rest = leerRestaurante(req.params.slug);
    const cuentas = cuentasTransferencia(rest);
    if (req.body.quitar) {
      rest.transferencias = req.body.quitar === "si" ? [] : cuentas.filter((x) => x.id !== req.body.quitar);
    } else {
      if (cuentas.length >= MAX_TRANSFERENCIAS) {
        return paginaMensaje(res, 400, "Demasiadas cuentas", `Puedes agregar hasta ${MAX_TRANSFERENCIAS}. Quita una primero.`);
      }
      const datos = { medio: req.body.medio, numero: texto(req.body.numero, 80), titular: texto(req.body.titular, 80) };
      if (!MEDIOS_TRANSFERENCIA.includes(datos.medio) || !datos.numero || !datos.titular) {
        return paginaMensaje(res, 400, "Revisa los datos", "Elige el medio y escribe el número, llave o cuenta y el nombre del titular.");
      }
      if (cuentas.some((x) => x.medio === datos.medio && x.numero === datos.numero)) {
        return paginaMensaje(res, 400, "Esa cuenta ya está", "Agrega un número, llave o cuenta diferente.");
      }
      rest.transferencias = [...cuentas, { id: aleatorio(6), ...datos }];
    }
    delete rest.transferencia; // ya quedó en la lista
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });

  // ---------- Bold: con la llave de identidad (nunca la secreta) ----------
  app.post(`${rutaPanel}/bold`, exigirDueno, (req, res, next) => {
    const { slug } = req.params;
    const llave = texto(req.body.llave, 300);
    const ambiente = req.body.ambiente;
    if (!CLAVE_PAGOS) return paginaMensaje(res, 409, "No disponible", "Los pagos en línea todavía no están disponibles.");
    if (!/^[\w.-]{16,250}$/.test(llave) || /^(prv|pub)_|^APP_USR|^TEST-|_(integrity|events)_/.test(llave) || !["test", "prod"].includes(ambiente)) {
      return paginaMensaje(res, 400, "Revisa la llave de Bold", "Pega la llave de identidad del Botón de pagos y elige si es de prueba o de dinero real. No uses la llave secreta.");
    }
    if (SOLO_PRUEBAS && ambiente !== "test") return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Usa solo una llave de prueba de Bold.");
    if (hayPagosEnCurso(slug, "bold")) return avisoEnCurso(res);
    // Consulta de solo lectura: comprueba la llave sin crear cobros.
    llamarApi(BOLD_API + "/payment_methods", { autorizacion: "x-api-key " + llave }).then((r) => {
      if (!r || !r.payload || !r.payload.payment_methods) {
        return paginaMensaje(res, 400, "No pudimos conectar con Bold", "Comprueba que sea la llave de identidad y que esté activa. Después, inténtalo otra vez.");
      }
      if (hayPagosEnCurso(slug, "bold")) return avisoEnCurso(res);
      const rest = leerRestaurante(slug);
      rest.bold = { ambiente, llave: cifrar(slug, llave), final: llave.slice(-4), activo: false };
      guardarRestaurante(slug, rest);
      res.redirect(303, urlPanel(req) + "#pagos");
    }).catch(next);
  });

  // ---------- Mercado Pago: el dueño autoriza a Tapin desde su cuenta ----------
  const autorizaciones = new Map(); // state -> { slug, verificador, clave, vence }
  const COOKIE_MP = "tapin_mp_estado";
  const leerCookieMP = (req) => {
    const x = String(req.headers.cookie || "").split(";").map((v) => v.trim()).find((v) => v.startsWith(COOKIE_MP + "="));
    return x ? x.slice(COOKIE_MP.length + 1) : "";
  };
  app.post(`${rutaPanel}/mercadopago`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    if (!mpDisponible) return paginaMensaje(res, 409, "Todavía no disponible", "Tapin aún no ha activado la conexión con Mercado Pago.");
    if (hayPagosEnCurso(slug, "mercadopago")) return avisoEnCurso(res);
    const ahora = Date.now();
    for (const [k, v] of autorizaciones) if (v.vence < ahora) autorizaciones.delete(k);
    if (autorizaciones.size >= 500) return paginaMensaje(res, 429, "Demasiadas solicitudes", "Espera unos minutos e inténtalo de nuevo.");
    const state = aleatorio(32);
    const verificador = aleatorio(32); // 64 caracteres; PKCE pide entre 43 y 128
    autorizaciones.set(state, { slug, verificador, clave: req.claveDueno, vence: ahora + 10 * 60 * 1000 });
    // La cookie ata la autorización a este navegador.
    res.append("Set-Cookie", `${COOKIE_MP}=${state}; Max-Age=600; Path=/conectar/mercadopago; HttpOnly; Secure; SameSite=Lax`);
    res.redirect(303, "https://auth.mercadopago.com/authorization?" + new URLSearchParams({
      client_id: MP.id, response_type: "code", platform_id: "mp", state, redirect_uri: MP.volver,
      code_challenge: crypto.createHash("sha256").update(verificador).digest("base64url"), code_challenge_method: "S256",
    }));
  });
  app.get("/conectar/mercadopago/volver", limitarIntentos(20, 10), (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const state = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code.slice(0, 500) : "";
    const pedido = autorizaciones.get(state);
    if (!pedido || pedido.vence < Date.now() || !iguales(leerCookieMP(req), state)) {
      return paginaMensaje(res, 400, "La conexión venció", "Vuelve a tu panel de Tapin y toca Conectar otra vez.");
    }
    autorizaciones.delete(state); // sirve una sola vez
    res.append("Set-Cookie", `${COOKIE_MP}=; Max-Age=0; Path=/conectar/mercadopago; HttpOnly; Secure; SameSite=Lax`);
    const { slug } = pedido;
    const panel = `/mi-panel/${encodeURIComponent(slug)}/restaurante?key=${encodeURIComponent(pedido.clave)}#pagos`;
    if (!code) return res.redirect(303, panel); // el dueño no autorizó
    llamarApi(MP_API + "/oauth/token", {
      metodo: "POST",
      cuerpo: {
        client_id: MP.id, client_secret: MP.secreto, grant_type: "authorization_code", code,
        redirect_uri: MP.volver, code_verifier: pedido.verificador, test_token: MP.prueba ? "true" : "false",
      },
    }).then((r) => {
      const datos = datosMP(slug, r);
      if (!datos) return paginaMensaje(res, 502, "No pudimos conectar con Mercado Pago", "Vuelve a tu panel de Tapin e inténtalo otra vez.");
      if (!obtenerNegocio(slug) || hayPagosEnCurso(slug, "mercadopago")) return avisoEnCurso(res);
      const rest = leerRestaurante(slug);
      rest.mercadopago = { ...datos, activo: false };
      guardarRestaurante(slug, rest);
      res.redirect(303, panel);
    }).catch(next);
  });

  // ---------- PlacetoPay ----------
  app.post(`${rutaPanel}/placetopay`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const servidor = servidorP2P(texto(req.body.servidor, 200));
    const login = texto(req.body.login, 120);
    const secreto = texto(req.body.secreto, 200);
    if (!CLAVE_PAGOS) return paginaMensaje(res, 409, "No disponible", "Los pagos en línea todavía no están disponibles.");
    if (!servidor || !/^[\w.-]{6,100}$/.test(login) || !/^[\x21-\x7e]{6,200}$/.test(secreto)) {
      return paginaMensaje(res, 400, "Revisa los datos de PlacetoPay", "Pega la dirección, el login y la llave secreta que te dio PlacetoPay. La dirección debe ser de Checkout y terminar en placetopay.com.");
    }
    if (SOLO_PRUEBAS && servidor !== "https://checkout-test.placetopay.com") {
      return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Usa solo https://checkout-test.placetopay.com");
    }
    if (hayPagosEnCurso(slug, "placetopay")) return avisoEnCurso(res);
    const rest = leerRestaurante(slug);
    rest.placetopay = {
      servidor, login, secreto: cifrar(slug, secreto), activo: false,
      ambiente: servidor === "https://checkout-test.placetopay.com" ? "test" : "prod",
    };
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });

  // ---------- PayU: se comprueba con PING (no cobra nada) ----------
  app.post(`${rutaPanel}/payu`, exigirDueno, (req, res, next) => {
    const { slug } = req.params;
    const datos = {
      comercio: texto(req.body.comercio, 20), cuenta: texto(req.body.cuenta, 20),
      apiLogin: texto(req.body.apiLogin, 80), apiKey: texto(req.body.apiKey, 100), ambiente: req.body.ambiente,
    };
    if (!CLAVE_PAGOS) return paginaMensaje(res, 409, "No disponible", "Los pagos en línea todavía no están disponibles.");
    if (!/^\d{3,12}$/.test(datos.comercio) || !/^\d{3,12}$/.test(datos.cuenta) || !/^[\w-]{6,60}$/.test(datos.apiLogin)
      || !/^[\w-]{10,80}$/.test(datos.apiKey) || datos.apiKey === datos.apiLogin || !["test", "prod"].includes(datos.ambiente)) {
      return paginaMensaje(res, 400, "Revisa los datos de PayU", "Pega el Merchant ID y el Account ID (solo números), el API Login y la API Key de tu configuración técnica, y elige si son de prueba o de dinero real.");
    }
    if (SOLO_PRUEBAS && datos.ambiente !== "test") return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Usa solo los datos de prueba de PayU.");
    if (hayPagosEnCurso(slug, "payu")) return avisoEnCurso(res);
    consultaPayU(datos, "PING").then((r) => {
      if (!r || r.code !== "SUCCESS") {
        return paginaMensaje(res, 400, "No pudimos conectar con PayU", "Comprueba el API Login, la API Key y que sean del ambiente que elegiste. Después, inténtalo otra vez.");
      }
      if (hayPagosEnCurso(slug, "payu")) return avisoEnCurso(res);
      const rest = leerRestaurante(slug);
      rest.payu = { ...datos, apiKey: cifrar(slug, datos.apiKey), activo: false };
      guardarRestaurante(slug, rest);
      res.redirect(303, urlPanel(req) + "#pagos");
    }).catch(next);
  });

  // ---------- Openpay: se comprueba leyendo un cobro (no cobra nada) ----------
  app.post(`${rutaPanel}/openpay`, exigirDueno, (req, res, next) => {
    const { slug } = req.params;
    const comercio = texto(req.body.comercio, 60);
    const llave = texto(req.body.llave, 100);
    const ambiente = req.body.ambiente;
    if (!CLAVE_PAGOS) return paginaMensaje(res, 409, "No disponible", "Los pagos en línea todavía no están disponibles.");
    if (!/^[a-z0-9]{10,40}$/.test(comercio) || !/^sk_[A-Za-z0-9]{10,80}$/.test(llave) || !["test", "prod"].includes(ambiente)) {
      return paginaMensaje(res, 400, "Revisa las llaves de Openpay", "Pega el ID de comercio y la llave privada (empieza por sk_). La llave pública (pk_) no sirve para esto.");
    }
    if (SOLO_PRUEBAS && ambiente !== "test") return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Usa solo las llaves de sandbox de Openpay.");
    if (hayPagosEnCurso(slug, "openpay")) return avisoEnCurso(res);
    llamarApi(`${OPENPAY[ambiente]}/v1/${comercio}/charges?limit=1`, { autorizacion: authOpenpay({ llave }) }).then((r) => {
      if (!Array.isArray(r)) {
        return paginaMensaje(res, 400, "No pudimos conectar con Openpay", "Comprueba el ID de comercio, la llave privada y que sean del ambiente que elegiste. Después, inténtalo otra vez.");
      }
      if (hayPagosEnCurso(slug, "openpay")) return avisoEnCurso(res);
      const rest = leerRestaurante(slug);
      rest.openpay = { comercio, ambiente, llave: cifrar(slug, llave), activo: false };
      guardarRestaurante(slug, rest);
      res.redirect(303, urlPanel(req) + "#pagos");
    }).catch(next);
  });

  // ---------- Redeban (GlobalPay LinkToPay) ----------
  app.post(`${rutaPanel}/redeban`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const codigo = texto(req.body.codigo, 80);
    const llave = texto(req.body.llave, 220);
    const correo = texto(req.body.correo, 120).toLowerCase();
    const ambiente = req.body.ambiente;
    if (!CLAVE_PAGOS) return paginaMensaje(res, 409, "No disponible", "Los pagos en línea todavía no están disponibles.");
    if (!/^[\w.-]{2,60}$/.test(codigo) || !/^[\x21-\x7e]{8,200}$/.test(llave) || llave === codigo
      || !/^[^\s@<>"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(correo) || !["test", "prod"].includes(ambiente)) {
      return paginaMensaje(res, 400, "Revisa los datos de Redeban", "Pega el application code y la application key de servidor que te dio GlobalPay, un correo válido y elige si son de pruebas o de dinero real.");
    }
    if (SOLO_PRUEBAS && ambiente !== "test") return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Usa solo los datos de pruebas de GlobalPay.");
    if (hayPagosEnCurso(slug, "redeban")) return avisoEnCurso(res);
    const rest = leerRestaurante(slug);
    rest.redeban = { codigo, correo, ambiente, llave: cifrar(slug, llave), activo: false };
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });

  for (const sistema of ["mercadopago", "bold", "placetopay", "payu", "openpay", "redeban"]) {
    app.post(`${rutaPanel}/${sistema}/activo`, exigirDueno, (req, res) => {
      const { slug } = req.params;
      const rest = leerRestaurante(slug);
      const activar = req.body.activo === "si";
      if (!rest[sistema] || (activar && !conexion(slug, rest, sistema))) {
        return paginaMensaje(res, 409, "Conecta tu cuenta", `Primero conecta la cuenta de ${SISTEMAS[sistema]} de tu restaurante.`);
      }
      activarSistema(rest, sistema, activar);
      guardarRestaurante(slug, rest);
      res.redirect(303, urlPanel(req) + "#pagos");
    });
    app.post(`${rutaPanel}/${sistema}/quitar`, exigirDueno, (req, res) => {
      const { slug } = req.params;
      if (hayPagosEnCurso(slug, sistema)) return avisoEnCurso(res);
      const rest = leerRestaurante(slug);
      delete rest[sistema];
      guardarRestaurante(slug, rest);
      res.redirect(303, urlPanel(req) + "#pagos");
    });
  }

  app.post(`${rutaPanel}/wompi`, exigirDueno, (req, res) => {
    if (!CLAVE_PAGOS) return paginaMensaje(res, 409, "No disponible", "Los pagos en línea todavía no están disponibles.");
    const { slug } = req.params;
    const [publica, integridad, eventos] = ["publica", "integridad", "eventos"].map((k) => texto(req.body[k], 160));
    const ambiente = (/^pub_(test|prod)_[A-Za-z0-9]{8,}$/.exec(publica) || [])[1];
    const secreto = (valor, tipo) => new RegExp(`^${ambiente}_${tipo}_[A-Za-z0-9]{8,}$`).test(valor);
    if (!ambiente || !secreto(integridad, "integrity") || !secreto(eventos, "events")) {
      return paginaMensaje(res, 400, "Revisa los datos de Wompi", "La llave pública y los dos secretos deben ser correctos y del mismo ambiente: prueba o producción. No uses tu llave privada.");
    }
    if (SOLO_PRUEBAS && ambiente !== "test") return paginaMensaje(res, 403, "Este es un servicio de pruebas", "Usa solo llaves de prueba de Wompi.");
    if (hayPagosEnCurso(slug, "wompi")) return avisoEnCurso(res);
    const rest = leerRestaurante(slug);
    rest.wompi = { ambiente, publica, integridad: cifrar(slug, integridad), eventos: cifrar(slug, eventos), activo: false };
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });
  app.post(`${rutaPanel}/wompi/activo`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const activar = req.body.activo === "si";
    if (!rest.wompi || (activar && !credenciales(slug, rest))) {
      return paginaMensaje(res, 409, "Conecta tu cuenta", "Primero conecta la cuenta de Wompi de tu restaurante.");
    }
    activarSistema(rest, "wompi", activar);
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });
  app.post(`${rutaPanel}/wompi/quitar`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    if (hayPagosEnCurso(slug, "wompi")) return avisoEnCurso(res);
    const rest = leerRestaurante(slug);
    delete rest.wompi;
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#pagos");
  });

  app.post(`${rutaPanel}/config`, exigirDueno, (req, res) => {
    if (req.body.moneda && req.body.moneda !== "COP") {
      return paginaMensaje(res, 400, "Moneda no disponible", "Por ahora solo puedes trabajar en COP.");
    }
    const rest = leerRestaurante(req.params.slug);
    rest.moneda = "COP";
    const quiereActivar = req.body.activo === "si" || req.body.activo === "menu";
    const completo = rest.productos.length > 0 && rest.mesas.length > 0;
    rest.activo = completo && req.body.activo === "si";
    rest.soloMenu = completo && req.body.activo === "menu";
    rest.entrega = req.body.entrega === "mesa" ? "mesa" : "recoger";
    rest.cobro = req.body.cobro === "despues" ? "despues" : "antes";
    rest.propina = req.body.propina === "si" ? "si" : "no";
    if (req.body.tipoLocal) rest.tipoLocal = vocabulario.tipoValido(req.body.tipoLocal);
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + (quiereActivar && !completo ? "&error=vacio" : "") + "#atencion");
  });

  // Devuelve el producto limpio, o null si algo no es válido.
  function datosProducto(p) {
    if (!p || typeof p !== "object") return null;
    const datos = {
      nombre: texto(p.nombre, 80),
      categoria: texto(p.categoria, 40),
      descripcion: texto(p.descripcion, 200),
      precio: leerPrecioCOP(p.precio),
      // Opcional: el mismo código que tiene en el programa de facturación.
      ...(typeof p.codigo === "string" ? { codigo: texto(p.codigo, 40) } : {}),
      // Opcional: tamaño real del plato (cm), para verlo sobre la mesa.
      ...(typeof p.tamano === "string" ? { tamano: platoAr.tamanoValido(p.tamano) } : {}),
    };
    if (typeof p.tamano === "string" && p.tamano.trim() && datos.tamano === null) return null;
    return datos.nombre && datos.categoria && datos.precio !== null ? datos : null;
  }

  // Guarda la lista ya revisada por el dueño: todo o nada. Si un producto ya
  // existe (misma categoría y nombre), actualiza su precio y conserva lo demás.
  app.post(`${rutaPanel}/importar`, exigirDueno, express.json({ limit: "1mb" }), (req, res) => {
    const lista = req.body && req.body.productos;
    if (!Array.isArray(lista) || !lista.length || lista.length > MAX_IMPORTAR) {
      return res.status(400).json({ error: `Puedes guardar entre 1 y ${MAX_IMPORTAR} productos a la vez.` });
    }
    const rest = leerRestaurante(req.params.slug);
    const clave = (p) => `${p.categoria}\n${p.nombre}`.toLowerCase();
    const actuales = new Map(rest.productos.map((p) => [clave(p), p]));
    const vistos = new Set();
    let nuevos = 0;
    let actualizados = 0;
    const ids = []; // en el mismo orden de la lista, para subir después las fotos
    for (const [i, item] of lista.entries()) {
      const datos = datosProducto(item);
      if (!datos) return res.status(400).json({ error: `Revisa el producto ${i + 1}: necesita nombre, categoría y precio.` });
      if (vistos.has(clave(datos))) return res.status(400).json({ error: `“${datos.nombre}” está repetido.` });
      vistos.add(clave(datos));
      const actual = actuales.get(clave(datos));
      if (actual) {
        actual.precio = datos.precio;
        if (datos.descripcion) actual.descripcion = datos.descripcion;
        ids.push(actual.id);
        actualizados++;
      } else {
        const id = aleatorio(6);
        rest.productos.push({ id, disponible: true, ...datos });
        ids.push(id);
        nuevos++;
      }
    }
    if (nuevos && rest.productos.length > MAX_PRODUCTOS) {
      return res.status(400).json({ error: `El menú no puede tener más de ${MAX_PRODUCTOS} productos.` });
    }
    // Hasta que el dueño confirme que lo vio como lo verán sus clientes, el
    // panel le recuerda revisarlo.
    rest.menuPorRevisar = ahoraIso();
    anotar(rest, quienPanel(req), `Subió el menú: ${nuevos} ${nuevos === 1 ? "producto nuevo" : "productos nuevos"}, ${actualizados} ${actualizados === 1 ? "actualizado" : "actualizados"}`);
    guardarRestaurante(req.params.slug, rest);
    res.json({ nuevos, actualizados, ids });
  });

  // ---------- Leer el menú desde fotos, PDF o Word ----------
  // No guarda nada: devuelve la lista para que el dueño la revise en pantalla
  // y la guarde con /importar. Cada lectura con IA cuesta, así que hay un tope
  // diario por negocio (en memoria; se reinicia con el servidor, lo cual está bien).
  const lecturasHoy = new Map(); // slug -> { dia, n }
  // Librerías para leer PDF y fotos sin IA en el navegador del dueño (pdf.js y Tesseract).
  lectorLocal.montar(app);
  app.post(`${rutaPanel}/leer-menu`, exigirDueno, express.json({ limit: "30mb" }), async (req, res) => {
    const { slug } = req.params;
    const archivos = req.body && Array.isArray(req.body.archivos) ? req.body.archivos : null;
    if (!archivos || !archivos.length) return res.status(400).json({ error: "Elige al menos una foto o un archivo del menú." });
    if (archivos.length > 10) return res.status(400).json({ error: "Sube máximo 10 fotos o archivos a la vez." });
    const { partes, error } = lectorMenu.prepararArchivos(archivos);
    if (error) return res.status(400).json({ error });
    await responderLectura(req, res, partes);
  });

  // Lo mismo, desde un enlace (PDF, foto, Google Drive, Dropbox o página web).
  // Solo el dueño puede usarlo, y con un tope diario aparte: el servidor sale a internet.
  const enlacesHoy = new Map(); // slug -> { dia, n }
  app.post(`${rutaPanel}/leer-enlace`, exigirDueno, async (req, res) => {
    const { slug } = req.params;
    const url = texto(req.body && req.body.url, 2000);
    if (!url) return res.status(400).json({ error: "Pega el enlace de tu menú." });
    const dia = new Date().toISOString().slice(0, 10);
    const cuenta = enlacesHoy.get(slug);
    const n = cuenta && cuenta.dia === dia ? cuenta.n : 0;
    if (n >= 40) return res.status(429).json({ error: "Ya abrimos muchos enlaces hoy para tu negocio. Mañana puedes seguir, o sube el archivo." });
    enlacesHoy.set(slug, { dia, n: n + 1 });
    const r = await enlaceMenu.leerEnlace(url);
    if (r.error) return res.status(422).json({ error: r.error, canva: !!r.canva });
    let partes;
    if (r.archivos) {
      const listo = lectorMenu.prepararBuffers(r.archivos);
      if (listo.error) return res.status(422).json({ error: listo.error });
      partes = listo.partes;
    } else {
      partes = [{ clase: "texto", web: true, nombre: r.web.nombre, texto: r.web.texto, fotos: r.web.fotos }];
    }
    await responderLectura(req, res, partes, true);
  });

  async function responderLectura(req, res, partes, desdeEnlace = false) {
    const { slug } = req.params;
    // Sin la IA configurada: Word, texto y páginas web con el lector simple. Las fotos
    // y los PDF los lee el navegador del dueño, sin IA (lector-local.js).
    if (!lectorMenu.disponible()) {
      const locales = partes.filter((p) => p.clase !== "texto");
      const textos = partes.filter((p) => p.clase === "texto");
      const productos = textos.length ? leerMenuPegado(textos.map((p) => p.texto).join("\n\n")) : [];
      if (locales.length) {
        // Si llegaron desde un enlace, se devuelven al navegador para que él los lea.
        const pesan = locales.reduce((t, p) => t + p.buf.length, 0);
        if (!desdeEnlace || pesan > 15 * 1024 * 1024) {
          return res.status(422).json({ error: desdeEnlace
            ? "El archivo del enlace es muy pesado para leerlo aquí. Descárgalo y súbelo con el botón de arriba."
            : "Vuelve a cargar esta página y sube otra vez el archivo." });
        }
        return res.json({ productos, problema: "", simple: true, local: locales.map((p) => ({
          nombre: p.nombre, tipo: p.clase === "pdf" ? "application/pdf" : p.tipo, datos: p.buf.toString("base64"),
        })) });
      }
      if (!productos.length) return res.status(422).json({ error: "No encontramos productos con precio. Revisa que cada producto tenga su precio en la misma línea." });
      return res.json({ productos, problema: "", simple: true });
    }

    const dia = new Date().toISOString().slice(0, 10);
    const cuenta = lecturasHoy.get(slug);
    const n = cuenta && cuenta.dia === dia ? cuenta.n : 0;
    if (n >= MAX_LECTURAS_DIA) {
      return res.status(429).json({ error: `Ya leímos ${MAX_LECTURAS_DIA} menús hoy para tu negocio. Mañana puedes leer más; mientras tanto, puedes pegar el texto.` });
    }
    lecturasHoy.set(slug, { dia, n: n + 1 });
    const r = await lectorMenu.leerConIA(partes);
    if (r.error) {
      // Si falló el servicio (y no la foto), esa lectura no cuenta para el límite del día.
      if (!r.mejorarFoto) lecturasHoy.set(slug, { dia, n });
      return res.status(422).json({ error: r.error, mejorarFoto: !!r.mejorarFoto });
    }
    res.json({ productos: r.productos, problema: r.problema || "", recortado: !!r.recortado, fotosCategoria: r.fotosCategoria || [], imagenes: r.imagenes || [] });
  }

  // El dueño confirma que ya vio su menú como lo verán sus clientes.
  app.post(`${rutaPanel}/menu-revisado`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    if (rest.menuPorRevisar) {
      delete rest.menuPorRevisar;
      anotar(rest, quienPanel(req), "Revisó el menú como lo ven los clientes");
      guardarRestaurante(req.params.slug, rest);
    }
    res.redirect(303, urlPanel(req, "") + "#menu");
  });

  // Vista previa del menú para el dueño, aunque la atención esté cerrada.
  // Es la misma página del cliente en modo demostración: nada se envía.
  app.get(`${rutaPanel}/ver-menu`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    res.send(paginaMesa(req.negocio.nombre, "Vista previa", {
      // base sin la clave: también se usa para guardar el carrito en el navegador.
      demo: true, vistaPrevia: true, base: `/vista-previa/${encodeURIComponent(req.params.slug)}`, calificar: urlPanel(req, "") + "#menu",
      revisado: urlPanel(req, "/menu-revisado"), porRevisar: !!rest.menuPorRevisar, volver: urlPanel(req, "") + "#menu",
      abierto: true, ...opcionesDePago(req.params.slug, rest), escanear: vocabulario.tipoValido(rest.tipoLocal) === "tienda",
      productos: paraCliente(req.params.slug, rest), fotosCategoria: fotosDeCategorias(req.params.slug, rest),
    }));
  });

  // Foto de un plato. Solo se sirve si el producto todavía la tiene.
  app.get("/foto-menu/:slug/:archivo", (req, res) => {
    const rest = propio(todosRestaurantes(), req.params.slug);
    let archivo = null;
    const m = rest && /^([A-Za-z0-9_-]{1,40})-([a-f0-9]{16})\.jpg$/.exec(req.params.archivo);
    const mc = rest && /^cat-([a-f0-9]{12})-([a-f0-9]{16})\.jpg$/.exec(req.params.archivo);
    if (mc) {
      const conProductos = new Set(rest.productos.map((p) => p.categoria));
      const cat = Object.keys(rest.fotosCategoria || {}).find((c) => huellaCat(c) === mc[1] && rest.fotosCategoria[c] === mc[2] && conProductos.has(c));
      if (cat !== undefined) archivo = archivoFotoCat(req.params.slug, cat, mc[2]);
    } else if (m) {
      const p = rest.productos.find((x) => x.id === m[1] && x.foto === m[2]);
      if (p) archivo = archivoFoto(req.params.slug, p.id, p.foto);
    }
    if (!archivo) return res.status(404).type("text/plain").send("No encontrada");
    res.set({ "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff", "Content-Type": "image/jpeg" });
    res.sendFile(archivo, (err) => {
      if (err && !res.headersSent) res.status(404).type("text/plain").send("No encontrada");
    });
  });

  // El plato en tamaño real para la cámara: .glb (Android) o .usdz (iPhone).
  // Se arma desde la foto la primera vez y se guarda un rato en memoria.
  const cacheAr = new Map();
  app.get("/plato-ar/:slug/:archivo", (req, res) => {
    const rest = propio(todosRestaurantes(), req.params.slug);
    const m = rest && /^([A-Za-z0-9_-]{1,40})-([a-f0-9]{16})-(\d{1,2})\.(glb|usdz)$/.exec(req.params.archivo);
    const p = m && rest.productos.find((x) => x.id === m[1] && x.foto === m[2]);
    const cm = p && platoAr.tamanoValido(p.tamano);
    if (!p || !conAr(rest) || cm !== Number(m[3])) return res.status(404).type("text/plain").send("No encontrado");
    const clave = `${req.params.slug}\n${req.params.archivo}`;
    let datos = cacheAr.get(clave);
    if (!datos) {
      try {
        const jpeg = fs.readFileSync(archivoFoto(req.params.slug, p.id, p.foto));
        datos = m[4] === "glb" ? platoAr.crearGlb(jpeg, cm, p.nombre) : platoAr.crearUsdz(jpeg, cm);
      } catch (_) {
        return res.status(404).type("text/plain").send("No encontrado");
      }
      if (cacheAr.size >= 30) cacheAr.delete(cacheAr.keys().next().value);
      cacheAr.set(clave, datos);
    }
    res.set({
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": m[4] === "glb" ? "model/gltf-binary" : "model/vnd.usdz+zip",
      "Access-Control-Allow-Origin": "*", // el visor de Android la abre desde su propia app
    });
    res.send(datos);
  });

  // El celular del dueño achica la foto a JPEG antes de enviarla; aquí se revisa otra vez.
  app.post(`${rutaPanel}/producto/:id/foto`, exigirDueno, express.json({ limit: "1mb" }), (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const p = rest.productos.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "Ese producto ya no existe. Recarga la página." });
    const g = guardarJpeg(slug, req.body && req.body.datos, (v) => archivoFoto(slug, p.id, v));
    if (g.error) return res.status(g.estado).json({ error: g.error });
    const vieja = { id: p.id, foto: p.foto };
    p.foto = g.v;
    guardarRestaurante(slug, rest);
    borrarFoto(slug, vieja);
    res.json({ foto: urlFoto(slug, p) });
  });

  app.post(`${rutaPanel}/categoria-foto`, exigirDueno, express.json({ limit: "1mb" }), (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const categoria = String((req.body && req.body.categoria) || "");
    if (!rest.productos.some((p) => p.categoria === categoria)) return res.status(404).json({ error: "Esa sección ya no existe. Recarga la página." });
    const g = guardarJpeg(slug, req.body && req.body.datos, (v) => archivoFotoCat(slug, categoria, v));
    if (g.error) return res.status(g.estado).json({ error: g.error });
    rest.fotosCategoria = { ...(rest.fotosCategoria || {}) };
    const vieja = rest.fotosCategoria[categoria];
    rest.fotosCategoria[categoria] = g.v;
    guardarRestaurante(slug, rest);
    borrarFotoCat(slug, categoria, vieja);
    res.json({ foto: fotosDeCategorias(slug, rest)[categoria] });
  });

  app.post(`${rutaPanel}/categoria-foto/quitar`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const categoria = String((req.body && req.body.categoria) || "");
    if (rest.fotosCategoria && Object.prototype.hasOwnProperty.call(rest.fotosCategoria, categoria)) {
      const vieja = rest.fotosCategoria[categoria];
      rest.fotosCategoria = { ...rest.fotosCategoria };
      delete rest.fotosCategoria[categoria];
      guardarRestaurante(slug, rest);
      borrarFotoCat(slug, categoria, vieja);
    }
    res.redirect(303, urlPanel(req) + "#menu");
  });

  app.post(`${rutaPanel}/producto/:id/foto/quitar`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const p = rest.productos.find((x) => x.id === req.params.id);
    if (p && p.foto) {
      const vieja = { id: p.id, foto: p.foto };
      delete p.foto;
      guardarRestaurante(slug, rest);
      borrarFoto(slug, vieja);
    }
    res.redirect(303, urlPanel(req) + "#menu");
  });

  app.post(`${rutaPanel}/producto`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const datos = datosProducto(req.body);
    if (!datos) {
      return paginaMensaje(res, 400, "Revisa el producto", `Necesita nombre, categoría y un precio válido, como 8500, 8.500 o 8.5. Si pusiste el tamaño del plato, va en centímetros, entre ${platoAr.MIN_CM} y ${platoAr.MAX_CM}.`);
    }
    if (req.body.id) {
      const producto = rest.productos.find((p) => p.id === req.body.id);
      if (!producto) return paginaMensaje(res, 404, "Producto no encontrado", "Puede que ya lo hayas borrado.");
      Object.assign(producto, datos);
    } else {
      if (rest.productos.length >= MAX_PRODUCTOS) return paginaMensaje(res, 400, "Menú lleno", `El máximo es de ${MAX_PRODUCTOS} productos.`);
      rest.productos.push({ id: aleatorio(6), disponible: true, ...datos });
    }
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#menu");
  });

  app.post(`${rutaPanel}/producto/:id/disponible`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const producto = rest.productos.find((p) => p.id === req.params.id);
    if (producto) {
      producto.disponible = req.body.disponible === "si";
      guardarRestaurante(req.params.slug, rest);
    }
    res.redirect(303, urlPanel(req) + "#menu");
  });

  app.post(`${rutaPanel}/producto/:id/borrar`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const borrado = rest.productos.find((p) => p.id === req.params.id);
    rest.productos = rest.productos.filter((p) => p.id !== req.params.id);
    guardarRestaurante(req.params.slug, rest);
    borrarFoto(req.params.slug, borrado);
    res.redirect(303, urlPanel(req) + "#menu");
  });

  app.post(`${rutaPanel}/mesa`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const nombre = texto(req.body.nombre, 40);
    if (!nombre) return paginaMensaje(res, 400, "Falta el nombre", "Escribe un nombre para la mesa.");
    if (rest.mesas.length >= 200) return paginaMensaje(res, 400, "Demasiadas mesas", "El máximo es de 200 mesas.");
    rest.mesas.push({ codigo: aleatorio(6), nombre });
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#mesas");
  });

  app.post(`${rutaPanel}/mesa/:codigo/borrar`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    rest.mesas = rest.mesas.filter((m) => m.codigo !== req.params.codigo);
    guardarRestaurante(req.params.slug, rest);
    // Sus placas siguen siendo del negocio, pero sin lugar hasta reconectarlas.
    const placas = leerPlacas();
    let cambio = false;
    for (const p of Object.values(placas)) if (p.slug === req.params.slug && p.mesa === req.params.codigo) { delete p.mesa; cambio = true; }
    if (cambio) guardarPlacas(placas);
    res.redirect(303, urlPanel(req) + "#mesas");
  });

  app.post(`${rutaPanel}/placa`, exigirDueno, limitarIntentos(30, 15), (req, res) => {
    const { slug } = req.params;
    const rest = leerRestaurante(slug);
    const codigo = codigoDePlaca((req.body || {}).codigo);
    const mesa = rest.mesas.find((m) => m.codigo === String((req.body || {}).mesa || ""));
    const placas = leerPlacas();
    const placa = codigo && placas[codigo];
    if (!placa) return paginaMensaje(res, 400, "Ese código no existe", "Escanea la placa con el celular y copia el código que aparece, sin espacios.");
    if (placa.slug && placa.slug !== slug) return paginaMensaje(res, 400, "Esa placa es de otro negocio", "Si la compraste usada, escríbenos para liberarla.");
    if (!mesa) return paginaMensaje(res, 400, "Elige dónde va", "Vuelve al panel y elige la mesa de la placa.");
    placa.slug = slug;
    placa.mesa = mesa.codigo;
    placa.conectada = ahoraIso();
    guardarPlacas(placas);
    anotar(rest, quienPanel(req), `Conectó la placa ${codigo} a ${mesa.nombre}`);
    guardarRestaurante(slug, rest);
    res.redirect(303, urlPanel(req) + "#mesas");
  });

  app.post(`${rutaPanel}/placa/:codigo/quitar`, exigirDueno, (req, res) => {
    const { slug } = req.params;
    const placas = leerPlacas();
    const codigo = codigoDePlaca(req.params.codigo);
    const placa = codigo && placas[codigo];
    if (placa && placa.slug === slug) {
      delete placa.slug;
      delete placa.mesa;
      delete placa.conectada;
      guardarPlacas(placas);
      const rest = leerRestaurante(slug);
      anotar(rest, quienPanel(req), `Desconectó la placa ${codigo}`);
      guardarRestaurante(slug, rest);
    }
    res.redirect(303, urlPanel(req) + "#mesas");
  });

  app.post(`${rutaPanel}/clave-cocina`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    rest.claveCocina = aleatorio(16);
    anotar(rest, quienPanel(req), "Cambió el enlace directo de la cocina");
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#cocina");
  });

  app.post(`${rutaPanel}/enlace-cocina`, exigirDueno, (req, res) => {
    const accion = (req.body || {}).accion;
    if (accion !== "apagar" && accion !== "encender") return paginaMensaje(res, 400, "Acción no válida", "Vuelve al panel e inténtalo de nuevo.");
    const rest = leerRestaurante(req.params.slug);
    rest.enlaceCocinaApagado = accion === "apagar";
    // Siempre con clave nueva: un enlace viejo no revive al encenderlo otra vez.
    rest.claveCocina = aleatorio(16);
    anotar(rest, quienPanel(req), accion === "apagar" ? "Apagó el enlace directo de la cocina" : "Encendió el enlace directo de la cocina");
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#cocina");
  });

  // Crear o cambiar el PIN de activación. Se muestra UNA vez en esta respuesta
  // (nunca en un enlace ni en el panel) y solo se guarda su huella.
  app.post(`${rutaPanel}/pin-activacion`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const habia = !!(rest.pinActivacion && rest.pinActivacion.huella);
    const pin = nuevoPin();
    const sal = crypto.randomBytes(16).toString("hex");
    rest.pinActivacion = { huella: huellaPin(pin, sal), sal, creado: ahoraIso() };
    delete rest.alertaEquipo;
    anotar(rest, quienPanel(req), habia ? "Cambió el PIN de activación" : "Creó el PIN de activación");
    guardarRestaurante(req.params.slug, rest);
    olvidarFallosPin(req.params.slug);
    res.send(pagina("PIN de activación", `.content{max-width:460px;}`, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <div class="content">
        <h1 class="titulo-pagina">Tu PIN de activación</h1>
        <p class="eq-pin-ver" aria-label="PIN ${pin.split("").join(" ")}">${pin.slice(0, 4)} ${pin.slice(4)}</p>
        <div class="r-caja">
          <p><b>Anótalo ahora: no lo volveremos a mostrar.</b></p>
          <p class="r-suave">Solo para ti y tu encargado. No lo envíes por chat ni se lo des a los empleados: escríbelo tú en su celular o tablet para activarlo. Si lo olvidas o crees que alguien más lo sabe, crea uno nuevo.</p>
          ${habia ? `<p class="r-suave">El PIN anterior ya no sirve. Los equipos que ya estaban activados siguen funcionando; si quieres sacarlos, quítalos en el panel.</p>` : ""}
        </div>
        <a class="r-btn" style="display:block;text-align:center;text-decoration:none;" href="${escaparHtml(urlPanel(req))}#cocina">Ya lo anoté, volver al panel</a>
      </div>`));
  });

  app.post(`${rutaPanel}/equipo/:id/quitar`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const d = (rest.dispositivos || []).find((x) => x.id === req.params.id);
    if (d) {
      rest.dispositivos = rest.dispositivos.filter((x) => x !== d);
      anotar(rest, quienPanel(req), `Quitó el equipo de ${d.nombre}`);
      guardarRestaurante(req.params.slug, rest);
    }
    res.redirect(303, urlPanel(req) + "#cocina");
  });

  app.post(`${rutaPanel}/equipos/quitar`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const n = (rest.dispositivos || []).length;
    rest.dispositivos = [];
    anotar(rest, quienPanel(req), `Quitó todos los equipos (${n})`);
    guardarRestaurante(req.params.slug, rest);
    res.redirect(303, urlPanel(req) + "#cocina");
  });

  // ==================== MESAS EN VIVO (dueño) ====================
  // Cada mesa con un solo estado, el más urgente:
  // ayuda > cuenta > listo > nuevo > preparando > comiendo > pagada (15 min) > libre.
  const PRIORIDAD = ["ayuda", "cuenta", "listo", "nuevo", "preparando", "comiendo", "pagada", "libre"];
  function estadoEnVivo(slug, rest, negocio) {
    const comandas = leerComandas(slug);
    const ordenes = comandas.ordenes || [];
    const avisos = comandas.avisos || [];
    revisarPendientes(slug, cobrables(comandas));
    const ahora = Date.now();
    const mesas = rest.mesas || [];
    const codigoDe = (x) => {
      const m = mesas.find((y) => y.codigo === x.mesaCodigo) || mesas.find((y) => y.nombre === x.mesa);
      return m ? m.codigo : null;
    };
    const publica = ({ intento, mesaCodigo, intentosPago, transacciones, clienteFactura, factura, facturasAnuladas, errorFactura, facturar, inv, puntosCel, puntosCorreo, puntosDados, puntosAbrio, ...o }) =>
      ({ ...o, elegida: !!o.mesaElegida, pagoEstado: estadoPago({ intentosPago }), pagoCon: nombreSistema(ultimoIntento({ intentosPago })),
        cuenta: cuentaParaEquipo(comandas, { ...o, id: o.id }) });
    const abiertas = ordenes.filter(abierta).filter((o) => o.estado !== "cancelado" || o.devolver);
    const porCobrarDe = (os) => os.filter((o) => !o.pagado && !o.pagoPrueba && o.estado !== "cancelado").reduce((s, o) => s + o.total, 0);
    const mas = (a, b) => (Date.parse(a) < Date.parse(b) ? a : b);

    const liberadas = comandas.liberadas || {};
    const cuando = (o) => Date.parse(o.actualizadaEl || o.creadaEl);
    const tarjetas = mesas.map((m) => {
      const os = abiertas.filter((o) => codigoDe(o) === m.codigo);
      const av = avisos.filter((a) => codigoDe(a) === m.codigo);
      // Pedidos ya entregados y pagados que no se han "liberado" a mano.
      const liberada = liberadas[m.codigo] ? Date.parse(liberadas[m.codigo]) : 0;
      const cerradasTodas = ordenes.filter((o) => codigoDe(o) === m.codigo && o.estado === "entregado" && o.pagado && cuando(o) > liberada);
      // Si pagaron antes de comer, al entregar todavía están sentados: la mesa sigue
      // ocupada hasta que alguien la libere (o pasen 3 horas, por si nadie lo hace).
      const comiendoPagado = cerradasTodas.filter((o) => (o.cobro || rest.cobro) === "antes" && ahora - cuando(o) < 3 * 3600 * 1000);
      // Si pagaron al final, ya se van: "Pagada" un rato y luego libre.
      const cerradas = cerradasTodas.filter((o) => (o.cobro || rest.cobro) !== "antes" && ahora - cuando(o) < 15 * 60 * 1000);
      const vivas = os.filter((o) => o.estado !== "cancelado");
      const con = (e) => vivas.filter((o) => o.estado === e);
      let estado = "libre", desde = null;
      const avDe = (t) => av.filter((a) => a.tipo === t);
      if (avDe("ayuda").length) { estado = "ayuda"; desde = avDe("ayuda").map((a) => a.creadoEl).reduce(mas); }
      else if (avDe("cuenta").length) { estado = "cuenta"; desde = avDe("cuenta").map((a) => a.creadoEl).reduce(mas); }
      else {
        for (const [e, est] of [["listo", "listo"], ["nuevo", "nuevo"], ["preparando", "preparando"]]) {
          if (con(e).length) { estado = est; desde = con(e).map((o) => o.actualizadaEl || o.creadaEl).reduce(mas); break; }
        }
        const comiendo = [...vivas.filter((o) => o.estado === "entregado"), ...comiendoPagado];
        if (estado === "libre" && (vivas.some((o) => o.estado === "entregado" && !o.pagado) || comiendoPagado.length)) {
          estado = "comiendo";
          desde = comiendo.map((o) => o.actualizadaEl || o.creadaEl).reduce(mas);
        } else if (estado === "libre" && cerradas.length) {
          estado = "pagada";
          desde = cerradas.map((o) => o.actualizadaEl || o.creadaEl).reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b));
        }
      }
      const enMesa = [...vivas, ...comiendoPagado];
      const clientes = [...new Set(enMesa.map((o) => o.nombre).filter(Boolean))];
      const marcas = [];
      if (vivas.some((o) => o.cobro === "antes" && !o.pagado && !o.pagoPrueba)) marcas.push("Sin pagar");
      if (vivas.some((o) => estadoPago(o) === "iniciado")) marcas.push("Revisa el pago");
      if (vivas.some((o) => o.cuentaId && !o.pagado)) marcas.push("Pagando por partes");
      if (os.some((o) => o.devolver)) marcas.push("Devolver dinero");
      return {
        codigo: m.codigo, nombre: m.nombre, estado, desde,
        ocupada: !["libre", "pagada"].includes(estado),
        clientes, productos: enMesa.reduce((s, o) => s + o.items.reduce((t, i) => t + i.cantidad, 0), 0),
        total: enMesa.reduce((s, o) => s + o.total, 0), porCobrar: porCobrarDe(vivas), marcas,
        // Se puede liberar a mano cuando ya no queda nada pendiente en la mesa.
        liberable: !vivas.length && !av.length && (comiendoPagado.length > 0 || cerradas.length > 0),
        avisos: av.map(({ mesaCodigo, ...a }) => a),
        ordenes: [...os, ...comiendoPagado].map(publica),
      };
    });
    // Lo más urgente primero; dentro de un estado, lo que lleva más tiempo esperando.
    // Las libres van en el orden en que el dueño creó sus mesas.
    const orden = new Map(mesas.map((m, i) => [m.codigo, i]));
    const tiempo = (t) => (t.desde ? Date.parse(t.desde) : Infinity);
    tarjetas.sort((a, b) => PRIORIDAD.indexOf(a.estado) - PRIORIDAD.indexOf(b.estado) ||
      (a.estado === "libre" || a.estado === "pagada" ? 0 : tiempo(a) - tiempo(b)) ||
      orden.get(a.codigo) - orden.get(b.codigo));

    const sinMesa = abiertas.filter((o) => !codigoDe(o)).map(publica);
    const avisosSinMesa = avisos.filter((a) => !codigoDe(a)).map(({ mesaCodigo, ...a }) => a);
    const alertas = [];
    for (const t of tarjetas) for (const a of t.avisos) alertas.push({ tipo: a.tipo, mesa: t.nombre, codigo: t.codigo, desde: a.creadoEl, avisoId: a.id });
    for (const a of avisosSinMesa) alertas.push({ tipo: a.tipo, mesa: a.mesa || "Sin mesa", codigo: null, desde: a.creadoEl, avisoId: a.id });
    for (const o of [...abiertas.filter((x) => x.devolver), ...partesPorDevolver(comandas)]) {
      alertas.push({ tipo: "devolver", mesa: o.mesa || "Sin mesa", codigo: codigoDe(o), desde: o.actualizadaEl || o.creadaEl, ordenId: o.id, monto: o.devolver, numero: o.numero, nombre: o.nombre });
    }
    alertas.sort((a, b) => Date.parse(a.desde) - Date.parse(b.desde));
    const n = resumenPedidos(slug, zonaDe(negocio));
    return {
      ahora: new Date(ahora).toISOString(),
      atencion: rest.activo ? "abierto" : rest.soloMenu ? "solo-menu" : "cerrado",
      entrega: rest.entrega, cobro: rest.cobro,
      resumen: {
        mesasOcupadas: tarjetas.filter((t) => t.ocupada).length, mesasTotal: mesas.length,
        enCocina: abiertas.filter((o) => o.estado === "nuevo" || o.estado === "preparando").length,
        porCobrar: porCobrarDe(abiertas), ventasHoy: n.hoy.ventas, pedidosHoy: n.hoy.pedidos,
      },
      alertas, mesas: tarjetas, sinMesa,
    };
  }

  app.get(`${rutaPanel}/en-vivo`, exigirDueno, (req, res) => {
    res.json(estadoEnVivo(req.params.slug, leerRestaurante(req.params.slug), req.negocio));
  });
  // El dueño puede hacer todo lo de la cocina desde sus mesas; queda anotado como "Dueño".
  app.post(`${rutaPanel}/orden/:id`, exigirDueno, (req, res) => {
    req.quien = { nombre: quienPanel(req), id: "" };
    accionOrden(req, res);
  });
  app.post(`${rutaPanel}/aviso/:id`, exigirDueno, atenderAviso);
  // "Liberar mesa": ya se fueron. Lo pagado y entregado antes de este momento deja de ocuparla.
  app.post(`${rutaPanel}/mesa/:codigo/liberar`, exigirDueno, (req, res) => {
    const { slug, codigo } = req.params;
    const rest = leerRestaurante(slug);
    if (!(rest.mesas || []).some((m) => m.codigo === codigo)) return res.status(404).json({ error: "Mesa no encontrada." });
    const comandas = leerComandas(slug);
    const vigentes = new Set(rest.mesas.map((m) => m.codigo));
    const liberadas = Object.fromEntries(Object.entries(comandas.liberadas || {}).filter(([k]) => vigentes.has(k)));
    liberadas[codigo] = new Date().toISOString();
    comandas.liberadas = liberadas;
    guardarComandas(slug, comandas);
    res.json({ ok: true });
  });

  // Para mostrar u ocultar el acceso en el panel principal. Nunca lanza un
  // error: un archivo dañado aquí no debe tumbar el panel de reseñas.
  return {
    // Para /respaldo: las comandas de todos los negocios, como antes en comandas.json.
    todasLasComandas() {
      return Object.fromEntries([...negociosConComandas].map((slug) => [slug, copia(comandasDe(slug) || {})]));
    },
    todosLosInventarios: () => inventario.todos(),
    // Extras que se suman a la mensualidad: solo el inventario, mientras esté activo.
    extrasMensuales(slug) {
      try { return inventario.activo(slug) ? Number(deps.PRECIO_INVENTARIO_COP) || 0 : 0; } catch { return 0; }
    },
    habilitado(slug) {
      try { return !!leerRestaurante(slug).habilitado; } catch { return false; }
    },
    // Un texto con las palabras de su tipo de negocio ("Menú" → "Catálogo" en una tienda).
    palabras(slug, texto) {
      try { return vocabulario.cambiarTexto(texto, leerRestaurante(slug).tipoLocal); } catch { return texto; }
    },
    // Restaurante que se registró solo: queda activado con N días gratis.
    iniciarPrueba(slug, dias, tipoLocal) {
      const rest = leerRestaurante(slug);
      rest.habilitado = true;
      rest.tipoLocal = vocabulario.tipoValido(tipoLocal);
      rest.pruebaHasta = new Date(Date.now() + dias * 24 * 60 * 60 * 1000).toISOString();
      guardarRestaurante(slug, rest);
      return rest.pruebaHasta;
    },
    // { hasta, vencida, dias } o null si no está en prueba.
    estadoPrueba(slug) {
      try { return estadoPrueba(slug, leerRestaurante(slug)); } catch { return null; }
    },
    // Todos los restaurantes que tienen fecha de prueba (para los avisos por correo).
    enPrueba() {
      return Object.keys(todosRestaurantes()).filter((slug) => !!(todosRestaurantes()[slug] || {}).pruebaHasta);
    },
    // Cifras cortas para la tarjeta del panel principal. null si algo falla.
    resumen(slug, zona) {
      try {
        const rest = leerRestaurante(slug);
        if (!rest.habilitado) return null;
        const n = resumenPedidos(slug, zona);
        return { abierto: !!rest.activo, soloMenu: !!rest.soloMenu, productos: rest.productos.length, mesas: rest.mesas.length, ...n };
      } catch { return null; }
    },
  };
};

// ==================== CÓDIGO DEL NAVEGADOR ====================
// Estas funciones NO corren en el servidor: se insertan en las páginas con
// .toString(), así que no pueden usar nada definido arriba. Todo el texto
// escrito por personas se pinta con textContent, nunca con innerHTML.

function clienteMesa(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const pesos = (n) => "$" + Number(n).toLocaleString("es-CO");
  const leer = (k, defecto) => {
    try { return JSON.parse(localStorage.getItem(D.base + k)) || defecto; } catch (_) { return defecto; }
  };
  const guardar = (k, v) => { try { localStorage.setItem(D.base + k, JSON.stringify(v)); } catch (_) {} };
  const aleatorioHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

  // "Al final" (como en un restaurante normal): se pide sin pagar y, al terminar,
  // se paga la cuenta desde aquí: toda junta, por partes o con el mesero.
  const alFinal = D.cobro === "despues" && !!D.alFinal;
  const propinaAlPedir = D.propina && !alFinal; // al final, la propina va en la cuenta
  const pagaEnLinea = (D.pagos || []).includes(D.enLinea);
  // Mismas cuentas que el servidor (que es el que manda): partes de $100 y lo que
  // sobra del redondeo para el último.
  function repartir(monto, n) {
    const cada = Math.ceil(monto / n / 100) * 100;
    const ultimo = monto - cada * (n - 1);
    if (ultimo <= 0) return { cada: Math.floor(monto / n), ultimo: monto - Math.floor(monto / n) * (n - 1) };
    return { cada, ultimo };
  }
  function proporcional(extra, pesosLista) {
    const suma = pesosLista.reduce((s, x) => s + x, 0);
    if (!extra || !suma) return pesosLista.map(() => 0);
    const partes = pesosLista.map((x) => Math.floor((extra * x) / suma));
    partes[partes.length - 1] += extra - partes.reduce((s, x) => s + x, 0);
    return partes;
  }
  function montoPropina(elegida, base) {
    if (!D.propina || elegida.tipo === "0") return 0;
    if (elegida.tipo === "otro") return Math.min(elegida.valor, base);
    return Math.round((base * Number(elegida.tipo)) / 100);
  }

  // En la demo, "red" responde como el servidor, pero todo queda en la página.
  const simuladas = {};
  const cuentasDemo = {};
  async function redDemo(url, opciones) {
    const responder = (status, cuerpo) =>
      ({ ok: status < 400, status, headers: { get: () => "application/json" }, json: async () => cuerpo });
    const resumenDemo = (cu) => {
      const pagadas = cu.partes.filter((p) => p.pagado);
      return {
        ...cu, n: cu.partes.length, pagadas: pagadas.length, cambiable: !pagadas.length,
        estado: pagadas.length === cu.partes.length ? "pagada" : "abierta",
        falta: cu.partes.filter((p) => !p.pagado).reduce((s, p) => s + p.total, 0),
      };
    };
    if (url.endsWith("/aviso")) return responder(200, { ok: true });
    if (url.endsWith("/pedir")) {
      const pedido = JSON.parse(opciones.body);
      const id = "demo" + Date.now();
      const items = pedido.items.map((i) => {
        const p = D.productos.find((x) => x.id === i.id);
        return { nombre: p.nombre, cantidad: i.cantidad, precio: p.precio };
      });
      const enLinea = pedido.pago === D.enLinea;
      simuladas[id] = {
        inicio: Date.now(),
        orden: {
          id, numero: Object.keys(simuladas).length + 1, pago: pedido.pago, total: pedido.total, propina: pedido.total - items.reduce((s, i) => s + i.precio * i.cantidad, 0),
          pagado: enLinea, enLinea, pagoEstado: "", pagable: false, cuentable: !enLinea && pedido.pago === D.alFinal,
          entrega: D.entrega, cobro: D.cobro, items,
        },
      };
      return responder(201, { ...simuladas[id].orden, estado: "nuevo" });
    }
    if (url.endsWith("/cuenta")) {
      const pedido = JSON.parse(opciones.body);
      const ordenes = pedido.ordenes.map((id) => simuladas[id].orden);
      const base = ordenes.reduce((s, o) => s + o.total, 0);
      const propina = montoPropina(pedido.propina, base);
      const total = base + propina;
      let montos = [total];
      let detalle = [];
      if (pedido.modo === "iguales") {
        const r = repartir(total, pedido.n);
        montos = [...Array(pedido.n - 1).fill(r.cada), r.ultimo];
      } else if (pedido.modo === "productos") {
        const bases = pedido.partes.map((lista) => lista.reduce((s, x) => s + simuladas[x.o].orden.items[x.i].precio * x.c, 0));
        detalle = pedido.partes.map((lista) => lista.map((x) => ({ nombre: simuladas[x.o].orden.items[x.i].nombre, cantidad: x.c })));
        const extra = proporcional(total - bases.reduce((s, x) => s + x, 0), bases);
        montos = bases.map((b, i) => b + extra[i]);
      }
      const id = "cuenta" + Date.now();
      cuentasDemo[id] = {
        id, subtotal: base, propina, total,
        partes: montos.map((m, i) => ({ id: id + "-" + (i + 1), k: i + 1, n: montos.length, total: m, pagado: false, pagable: true, pagoEstado: "", items: detalle[i] || null })),
      };
      for (const o of ordenes) o.cuentaId = id;
      return responder(201, { cuenta: resumenDemo(cuentasDemo[id]) });
    }
    if (url.endsWith("/anular")) {
      const id = url.split("/").slice(-2)[0];
      for (const s of Object.values(simuladas)) if (s.orden.cuentaId === id) delete s.orden.cuentaId;
      delete cuentasDemo[id];
      return responder(200, { ok: true });
    }
    if (url.includes("/pagar-demo/")) { // "pagar" una parte en la demo: no se cobra nada
      const id = url.split("/").pop();
      for (const cu of Object.values(cuentasDemo)) for (const p of cu.partes) if (p.id === id) { p.pagado = true; p.pagable = false; }
      return responder(200, { ok: true });
    }
    const s = simuladas[url.split("/").pop()];
    if (!s) return responder(404, {});
    const paso = Math.min(3, Math.floor((Date.now() - s.inicio) / 6000));
    const cu = s.orden.cuentaId && cuentasDemo[s.orden.cuentaId];
    const cuenta = cu ? resumenDemo(cu) : null;
    const pagado = s.orden.pagado || (cuenta ? cuenta.estado === "pagada" : !alFinal && paso > 0);
    return responder(200, {
      ...s.orden, estado: ["nuevo", "preparando", "listo", "entregado"][paso], pagado,
      ...(D.rutaSalida ? { salida: pagado ? "lista" : "" } : {}),
      cuentable: !pagado && !cu && s.orden.pago === D.alFinal, cuenta,
    });
  }
  const red = D.demo ? redDemo : (url, opciones) => fetch(url, opciones);

  const carrito = leer(":carrito", {}); // { idProducto: { cantidad, nota } }
  let intento = leer(":intento", "");
  // Solo mostramos los pedidos de esta visita (últimas 6 horas).
  let mias = leer(":ordenes", []).filter((o) => Date.now() - o.t < 6 * 3600 * 1000);
  const estados = {};
  let enCarrito = false;
  let enviando = false;
  // No se recuerda entre visitas: la próxima vez puede estar en otra mesa.
  const pagoElegido = () => (alFinal ? D.alFinal : (document.querySelector("input[name=pago]:checked") || {}).value);
  const mesaElegida = () => (D.mesas ? $("mesa-elegida").value : "");
  function faltaMesa() {
    if (!D.mesas || mesaElegida()) return false;
    error("Elige en qué mesa estás.");
    $("mesa-elegida").scrollIntoView({ block: "center" });
    $("mesa-elegida").focus();
    return true;
  }

  // Con inventario, nadie puede agregar más de lo que queda.
  const tope = (p) => Math.min(20, p && p.quedan != null ? p.quedan : 20);
  for (const p of D.productos) if (carrito[p.id] && carrito[p.id].cantidad > tope(p)) carrito[p.id].cantidad = tope(p);
  const lineas = () => D.productos.filter((p) => p.disponible && carrito[p.id]).map((p) => ({ p, ...carrito[p.id] }));
  const subtotal = () => lineas().reduce((s, l) => s + l.p.precio * l.cantidad, 0);
  // Propina voluntaria: el servidor vuelve a calcularla, aquí solo se muestra.
  let propinaElegida = { tipo: "0", valor: 0 };
  const propinaMonto = () => (propinaAlPedir ? montoPropina(propinaElegida, subtotal()) : 0);
  const total = () => subtotal() + propinaMonto();
  // Factura a nombre del cliente: no se recuerda en el celular.
  const quiereFactura = () => !!D.factura && $("factura-si").checked;
  if (D.factura) {
    $("factura-caja").hidden = false;
    $("factura-si").onchange = () => {
      $("factura-datos").hidden = !$("factura-si").checked;
      carritoCambio();
      pintar();
    };
    for (const id of ["tipo", "documento", "nombre", "correo"]) $("factura-" + id).onchange = () => { carritoCambio(); pintar(); };
  }
  function faltaFactura() {
    if (!quiereFactura()) return false;
    const mal = (id, mensaje) => { error(mensaje); $("factura-" + id).focus(); return true; };
    if (!/^[A-Za-z0-9-]{4,20}$/.test($("factura-documento").value.replace(/[.\s]/g, ""))) return mal("documento", "Revisa el número de documento para la factura.");
    if ($("factura-nombre").value.trim().length < 3) return mal("nombre", "Escribe el nombre para la factura.");
    if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test($("factura-correo").value.trim())) return mal("correo", "Revisa el correo para la factura.");
    return false;
  }
  function armarPropinas() {
    if (!propinaAlPedir) return;
    $("propinas").hidden = false;
    const ops = [["0", "Sin propina"], ...(D.propinas || []).map((p) => [String(p), p + "%"]), ["otro", "Otro valor"]];
    for (const [valor, nombre] of ops) {
      const label = crear("label", "m-pago");
      const r = crear("input");
      r.type = "radio";
      r.name = "propina";
      r.value = valor;
      r.checked = valor === propinaElegida.tipo;
      r.onchange = () => {
        propinaElegida = { tipo: valor, valor: propinaElegida.valor };
        $("propina-otra-caja").hidden = valor !== "otro";
        if (valor === "otro") $("propina-otra").focus();
        carritoCambio();
        pintar();
      };
      const texto = crear("span");
      texto.append(crear("b", "", nombre), crear("span", "", ""));
      texto.lastChild.dataset.propinaMonto = valor;
      label.append(r, texto);
      $("propina-ops").append(label);
    }
    $("propina-otra").oninput = () => {
      const limpio = $("propina-otra").value.replace(/\D/g, "").slice(0, 9);
      $("propina-otra").value = limpio;
      propinaElegida = { tipo: "otro", valor: Number(limpio) || 0 };
      carritoCambio();
      pintar();
    };
  }
  // "Dividir la cuenta" (calculadora): cuánto pone cada uno, redondeado a $100
  // (el último paga lo que falta, para que la suma dé exacto).
  const personas = { n: 2 };
  function divisor(monto, titulo) {
    const caja = crear("details", "m-dividir");
    if (personas.abierto) caja.open = true;
    caja.ontoggle = () => { personas.abierto = caja.open; };
    caja.append(crear("summary", "", "👥 " + titulo));
    const res = crear("div", "m-dividir-res");
    const fila = crear("div", "r-cant con");
    const cuenta = crear("b", "", "");
    const pintarRes = () => {
      cuenta.textContent = personas.n + " personas";
      const r = repartir(monto, personas.n);
      res.textContent = r.cada === r.ultimo ? "Cada uno pone " + pesos(r.cada)
        : (personas.n - 1) + (personas.n - 1 === 1 ? " pone " : " ponen ") + pesos(r.cada) + " y 1 pone " + pesos(r.ultimo);
    };
    const boton = (signo, delta, etiqueta) => {
      const b = crear("button", delta > 0 ? "r-btn" : "r-btn claro", signo);
      b.type = "button";
      b.setAttribute("aria-label", etiqueta);
      b.onclick = () => { personas.n = Math.max(2, Math.min(20, personas.n + delta)); pintarRes(); };
      return b;
    };
    fila.append(boton("−", -1, "Una persona menos"), cuenta, boton("+", 1, "Una persona más"));
    pintarRes();
    caja.append(fila, res, crear("div", "r-suave", "¿Prefieren que cada uno pague lo suyo? Cada persona puede escanear la placa y hacer su propio pedido desde su celular."));
    return caja;
  }
  const error = (msg) => {
    $("error").textContent = msg || "";
    $("error").hidden = !msg;
    // Que se vea encima del botón fijo de abajo.
    if (msg) $("error").scrollIntoView({ block: "center" });
  };

  function carritoCambio() {
    intento = ""; // un pedido distinto necesita un identificador distinto
    guardar(":intento", intento);
    guardar(":carrito", carrito);
  }
  function cambiar(id, delta) {
    if (enviando) return;
    const actual = carrito[id] || { cantidad: 0, nota: "" };
    const cantidad = Math.min(tope(D.productos.find((p) => p.id === id)), actual.cantidad + delta);
    if (cantidad < 1) delete carrito[id];
    else carrito[id] = { cantidad, nota: actual.nota };
    carritoCambio();
    pintar();
    // Al repintar se pierde el foco: se devuelve al mismo botón (o al de agregar).
    const botones = [...document.querySelectorAll("[data-producto]")].filter((b) => b.dataset.producto === id);
    const foco = botones.find((b) => Number(b.dataset.delta) === delta) || botones[0];
    if (foco) foco.focus({ preventScroll: true });
  }
  function control(p) {
    const cantidad = carrito[p.id] ? carrito[p.id].cantidad : 0;
    const caja = crear("div", "r-cant" + (cantidad ? " con" : ""));
    const boton = (signo, delta, etiqueta) => {
      const b = crear("button", delta > 0 ? "r-btn" : "r-btn claro", signo);
      b.type = "button";
      b.setAttribute("aria-label", etiqueta + " " + p.nombre);
      b.disabled = enviando || (delta > 0 && cantidad >= tope(p));
      b.dataset.producto = p.id;
      b.dataset.delta = delta;
      b.onclick = () => cambiar(p.id, delta);
      return b;
    };
    if (cantidad) caja.append(boton("−", -1, "Quitar"), crear("b", "", cantidad));
    caja.append(boton("+", 1, "Agregar"));
    return caja;
  }

  // Tiendas: el cliente escanea lo que ya tiene en la mano. Sin lector de códigos
  // en el navegador (pasa en iPhone) no se muestra: busca en la lista.
  const puedeEscanear = !!D.escanear && !!D.abierto && !D.soloMenu && "BarcodeDetector" in window
    && D.productos.some((p) => p.barras) && typeof abrirCamara === "function";
  if (puedeEscanear) {
    $("escanear").onclick = () => abrirCamara((codigo) => {
      const p = D.productos.find((x) => x.barras && x.barras.toLowerCase() === codigo.toLowerCase());
      if (!p) return "Este producto no está en la lista de la tienda. Pregunta en la caja.";
      if (!p.disponible) return p.nombre + ": agotado.";
      const antes = carrito[p.id] ? carrito[p.id].cantidad : 0;
      cambiar(p.id, 1);
      const ahora = carrito[p.id] ? carrito[p.id].cantidad : 0;
      if (ahora === antes) return p.nombre + ": no quedan más.";
      return "Agregado: " + p.nombre + (ahora > 1 ? " (llevas " + ahora + ")" : "") + ". Total " + pesos(total()) + ".";
    }, "No pudimos abrir la cámara. Busca el producto en la lista.");
  }
  const categorias = [...new Set(D.productos.map((p) => p.categoria))];
  function pintarMenu() {
    const vista = $("vista-menu");
    vista.replaceChildren();
    categorias.forEach((cat, i) => {
      const titulo = crear("h2", "r-cat", cat);
      titulo.id = "cat-" + i;
      vista.append(titulo);
      const fotoCat = D.fotosCategoria && Object.prototype.hasOwnProperty.call(D.fotosCategoria, cat) ? D.fotosCategoria[cat] : "";
      if (fotoCat) {
        const img = crear("img", "m-foto-cat");
        img.src = fotoCat;
        img.alt = "Foto de " + cat;
        img.loading = i ? "lazy" : "eager";
        img.decoding = "async";
        img.onerror = () => img.remove();
        vista.append(img);
      }
      for (const p of D.productos.filter((x) => x.categoria === cat)) {
        const caja = crear("article", "r-caja m-producto" + (p.disponible ? "" : " r-agotado") + (p.foto ? " con-foto" : ""));
        if (p.foto) {
          const img = crear("img", "m-foto");
          img.src = p.foto;
          img.alt = "Foto de " + p.nombre;
          img.loading = "lazy";
          img.decoding = "async";
          img.width = 84;
          img.height = 84;
          img.onerror = () => img.remove(); // si falla, el plato se ve igual que sin foto
          caja.append(img);
        }
        const info = crear("div");
        info.append(crear("h3", "", p.nombre));
        if (p.descripcion) info.append(crear("div", "r-suave", p.descripcion));
        info.append(crear("div", "r-precio", pesos(p.precio)));
        if (p.ar && verEnMesa) info.append(botonMesa(p));
        if (lugar(p)) info.append(crear("div", "m-lugar", lugar(p)));
        if (p.disponible && p.quedan != null && p.quedan <= 5) info.append(crear("div", "r-suave", p.quedan === 1 ? "Queda 1" : "Quedan " + p.quedan));
        caja.append(info);
        if (!p.disponible) caja.append(crear("span", "m-etiqueta", "Agotado"));
        else if (D.abierto) caja.append(control(p));
        vista.append(caja);
      }
    });
  }
  // "Ver en mi mesa": abre la cámara y pone el plato sobre la mesa, en tamaño real.
  // iPhone/iPad: Vista rápida de Apple (.usdz). Android: visor de Google (.glb).
  // En computador no aparece. Apple exige que el enlace tenga solo una imagen
  // adentro, por eso el botón es una imagen.
  const verEnMesa = (() => {
    try { if (document.createElement("a").relList.supports("ar")) return "ios"; } catch (_) { /* sin soporte */ }
    return /Android/i.test(navigator.userAgent) ? "android" : "";
  })();
  const IMG_MESA = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="130" height="32" viewBox="0 0 130 32">' +
    '<rect x="1" y="1" width="128" height="30" rx="15" fill="#fff" stroke="#146542" stroke-width="1.4"/>' +
    '<g fill="none" stroke="#146542" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
    '<ellipse cx="19" cy="20" rx="7.5" ry="3.3"/><ellipse cx="19" cy="19.3" rx="3.6" ry="1.4"/><path d="M19 7v7M16 10l3-3 3 3"/></g>' +
    '<text x="32" y="20.5" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="11.5" font-weight="700" fill="#146542">Ver en mi mesa</text></svg>');
  function botonMesa(p) {
    const a = crear("a", "m-ver-mesa");
    if (verEnMesa === "ios") {
      a.rel = "ar";
      a.href = p.ar + ".usdz#allowsContentScaling=0";
    } else {
      const glb = location.origin + p.ar + ".glb";
      a.href = "intent://arvr.google.com/scene-viewer/1.0?file=" + encodeURIComponent(glb) +
        "&mode=ar_only&resizable=false&title=" + encodeURIComponent(p.nombre) +
        "#Intent;scheme=https;package=com.google.ar.core;action=android.intent.action.VIEW;S.browser_fallback_url=" +
        encodeURIComponent(location.href) + ";end;";
    }
    const img = crear("img");
    img.src = IMG_MESA;
    img.width = 130;
    img.height = 32;
    img.alt = "Ver " + p.nombre + " en mi mesa, en tamaño real";
    a.append(img);
    return a;
  }
  // Dónde está cada producto (tiendas): "3" se lee "Pasillo 3".
  const lugar = (p) => (!p.pasillo ? "" : /^\d+[A-Za-z]?$/.test(p.pasillo) ? "Pasillo " + p.pasillo : p.pasillo);
  const PARTE = { principio: "al principio", mitad: "en la mitad", fondo: "al fondo" };
  const recogidos = new Set(leer(":recogidos", []));
  // Qué pasillos visitar y en qué orden. Con el mapa del negocio, el camino más
  // corto de la entrada a la caja; sin mapa, en orden de pasillo.
  function calcularRuta(ls) {
    const paradas = new Map();
    const columnas = D.plano ? columnasDe(D.plano, D.productos.map((p) => p.pasillo || "")) : [];
    for (const l of ls) {
      // "panadería" y "Panadería" son el mismo pasillo.
      const suyo = l.p.pasillo || "", k = columnas.find((c) => c.toLowerCase() === suyo.toLowerCase()) || suyo;
      if (!paradas.has(k)) paradas.set(k, []);
      paradas.get(k).push(l);
    }
    const sinLugar = paradas.has("") ? [""] : [];
    const claves = [...paradas.keys()].filter((k) => k);
    if (!D.plano) return { paradas, orden: [...claves.sort(ordenPasillos), ...sinLugar], pasos: null };
    const F = { principio: 0.12, mitad: 0.5, fondo: 0.88 };
    const r = rutaCorta(claves.map((k) => {
      const f = paradas.get(k).map((l) => F[l.p.parte] || 0.5);
      return { col: columnas.indexOf(k), a: Math.min(...f), b: Math.max(...f) };
    }), xLado(D.plano.entrada, columnas.length), xLado(D.plano.caja, columnas.length));
    for (const p of r.pasos) {
      // Dentro del pasillo, los productos también van en el orden en que aparecen.
      paradas.get(columnas[p.col]).sort((a, b) => ((F[a.p.parte] || 0.5) - (F[b.p.parte] || 0.5)) * (p.s ? -1 : 1));
    }
    return { paradas, columnas, pasos: r.pasos, exacta: r.exacta, orden: [...r.pasos.map((p) => columnas[p.col]), ...sinLugar] };
  }
  function pintarRuta() {
    const caja = $("ruta");
    caja.replaceChildren();
    const ls = lineas();
    if (!ls.some((l) => l.p.pasillo)) return;
    const { paradas, columnas, pasos, exacta, orden } = calcularRuta(ls);
    const r = crear("section", "r-caja m-ruta");
    r.setAttribute("aria-label", "Tu recorrido en la tienda");
    r.append(crear("h3", "", "Tu recorrido"), crear("p", "r-suave", pasos && exacta ? "Este es el camino más corto sin repetir pasillos. Marca lo que ya tienes." : "Ve en este orden y marca lo que ya tienes."));
    const sigue = crear("p", "m-sigue"), mapa = crear("div");
    sigue.setAttribute("role", "status");
    const lista = (k) => paradas.get(k).every((l) => recogidos.has(l.p.id));
    const actualizar = () => {
      const s = orden.find((k) => !lista(k));
      sigue.textContent = s === undefined ? "Ya tienes todo. Ve a la caja." : s ? "Ahora: " + lugar({ pasillo: s }) : "Ahora: pregunta en la caja";
      if (pasos) mapa.replaceChildren(dibujarPlano(D.plano, columnas, pasos, (i) => (lista(orden[i]) ? "listo" : orden[i] === s ? "sigue" : "")));
    };
    r.append(sigue, mapa);
    const ol = crear("ol");
    orden.forEach((k, i) => {
      const li = crear("li", "m-parada");
      li.append(crear("span", "", String(i + 1)), crear("b", "", k ? lugar({ pasillo: k }) : "Pregunta en la caja"));
      for (const l of paradas.get(k)) {
        const label = crear("label");
        const c = crear("input");
        c.type = "checkbox";
        c.checked = recogidos.has(l.p.id);
        c.onchange = () => {
          if (c.checked) recogidos.add(l.p.id); else recogidos.delete(l.p.id);
          guardar(":recogidos", [...recogidos]);
          actualizar();
        };
        label.append(c, crear("span", "", l.p.nombre + (l.cantidad > 1 ? " × " + l.cantidad : "")));
        if (k && PARTE[l.p.parte]) label.append(crear("span", "m-donde", PARTE[l.p.parte]));
        li.append(label);
      }
      ol.append(li);
    });
    actualizar();
    r.append(ol);
    caja.append(r);
  }
  function pintarCarrito() {
    pintarRuta();
    const vista = $("lineas");
    vista.replaceChildren();
    for (const l of lineas()) {
      const caja = crear("div", "r-caja m-linea");
      const fila = crear("div", "r-fila");
      const info = crear("div");
      info.append(crear("h3", "", l.p.nombre), crear("div", "r-precio", pesos(l.p.precio * l.cantidad)));
      fila.append(info, control(l.p));
      const nota = crear("input", "r-campo");
      nota.maxLength = 140;
      nota.placeholder = D.escanear ? "¿Algún detalle? Ej: otra marca" : "¿Algún cambio? Ej: sin cebolla";
      nota.setAttribute("aria-label", "Nota para " + l.p.nombre);
      nota.value = l.nota;
      nota.disabled = enviando;
      nota.style.marginTop = "12px";
      nota.oninput = () => { carrito[l.p.id].nota = nota.value; carritoCambio(); };
      caja.append(fila, nota);
      vista.append(caja);
    }
  }
  function pintar() {
    const n = lineas().reduce((s, l) => s + l.cantidad, 0);
    if (!n) enCarrito = false;
    $("cerrado").hidden = D.abierto;
    if (D.soloMenu) $("cerrado").textContent = "Este es nuestro menú. Cuando estés listo, haz tu pedido con nuestro equipo.";
    $("ayudas").hidden = !D.abierto;
    $("vista-menu").hidden = enCarrito;
    $("vista-carrito").hidden = !enCarrito;
    $("volver").disabled = enviando;
    if (D.mesas) $("mesa-elegida").disabled = enviando;
    for (const x of document.querySelectorAll("input[name=pago]")) x.disabled = enviando;
    $("categorias").hidden = enCarrito || categorias.length < 2;
    $("escanear-caja").hidden = enCarrito || !puedeEscanear;
    $("ordenes").hidden = enCarrito;
    $("barra").hidden = !D.abierto || !n;
    $("principal").disabled = enviando;
    const elegido = pagoElegido();
    // El botón repite cómo va a pagar, para que nadie se sorprenda después.
    const comoPaga = alFinal ? "Enviar pedido" : elegido === D.enLinea ? "Pedir y pagar en línea"
      : elegido === D.enlacePago || (elegido === "Transferencia" && D.medio) ? "Pedir y ver cómo pagar"
        : elegido === "Efectivo" ? "Pedir · pago en efectivo"
          : elegido === "Tarjeta" ? "Pedir · pago con tarjeta"
            : "Enviar pedido";
    $("principal-texto").textContent = enviando ? "Enviando…"
      : !enCarrito ? "Ver mi pedido (" + n + ")"
        : comoPaga + (D.mesas && mesaElegida() ? " · " + mesaElegida() : "");
    $("principal-total").textContent = pesos(total());
    $("total").textContent = pesos(total());
    for (const x of document.querySelectorAll("input[name=propina]")) x.disabled = enviando;
    if (propinaAlPedir) {
      $("propina-otra").disabled = enviando;
      for (const el of document.querySelectorAll("[data-propina-monto]")) {
        const v = el.dataset.propinaMonto;
        el.textContent = v === "0" || v === "otro" ? "" : pesos(Math.round((subtotal() * Number(v)) / 100));
      }
      const hay = propinaMonto() > 0;
      $("fila-subtotal").hidden = !hay;
      $("fila-propina").hidden = !hay;
      $("subtotal").textContent = pesos(subtotal());
      $("propina-valor").textContent = pesos(propinaMonto());
    }
    // Al final se divide la cuenta entera; no hace falta en cada pedido.
    if (enCarrito && !alFinal) $("dividir-carrito").replaceChildren(divisor(total(), "Dividir la cuenta"));
    $("aviso-cobro").textContent = alFinal
      ? "Pagas al final. Puedes pedir más cosas cuando quieras. Al terminar, en «Tu cuenta» pagan todo junto, la dividen (cada uno paga desde su celular) o le pagan al mesero."
      : pagoElegido() === D.enLinea
      ? (D.demo ? "Esto es una demostración: no se abrirá ningún pago ni se cobrará nada."
        : D.pruebaPago ? "PAGO DE PRUEBA: no es dinero real y el restaurante no lo tomará como pago."
          : "Te llevaremos a " + D.sistema + " para pagar. El dinero va directo al restaurante.")
      : pagoElegido() === D.enlacePago ? "Envía el pedido y verás el enlace para pagar. El restaurante comprobará que llegó el dinero."
      : pagoElegido() === "Transferencia" && D.medio ? "Envía el pedido y verás los datos para transferir. El restaurante comprobará que llegó el dinero."
      : D.cobro === "antes" ? "Envía el pedido y paga en la caja. Después empezamos a prepararlo."
        : "Pagas directamente en el restaurante al final.";
    if (enCarrito) pintarCarrito(); else pintarMenu();
  }

  function mensajeEstado(o) {
    if (o.salida === "hecha") return "Revisado. ¡Gracias por tu compra!";
    if (o.salida === "lista" && ["nuevo", "preparando"].includes(o.estado)) return "Pagado. Si ya tienes tus productos, muestra el QR al salir. Si pediste para recoger, te avisamos aquí cuando esté listo.";
    if (o.estado === "cancelado") return "Pedido cancelado. Acércate a la caja.";
    if (o.estado === "nuevo") {
      return o.cobro === "antes" && !o.pagado ? "Falta el pago para empezar a prepararlo." : "Recibido. Pronto empezamos a prepararlo.";
    }
    if (o.estado === "preparando") return "Lo estamos preparando.";
    if (o.estado === "listo") return o.entrega === "mesa" ? "¡Listo! Ya te lo llevamos." : "¡Listo! Pasa a recogerlo.";
    return "Entregado. ¡Buen provecho!";
  }
  // [texto, necesita atención]
  function mensajePago(o) {
    if (o.devolver) return ["Hay un pago por devolver. Muestra este pedido en la caja.", true];
    if (o.pagado) return [o.enLinea ? (D.demo ? "Pagado en línea (simulado)" : "Pagado en línea") : o.cuenta ? "Pagado con la cuenta" : "Pagado", false];
    if (o.prueba) return ["Pago de prueba aprobado. No es dinero real.", true];
    if (o.cuenta) return ["En la cuenta de abajo: " + o.cuenta.pagadas + " de " + o.cuenta.n + (o.cuenta.n === 1 ? " pago" : " partes pagadas"), false];
    if (o.pago === D.alFinal && o.estado !== "cancelado") return ["Pagas al final, en «Tu cuenta»", false];
    if (o.comoPagar) return ["Pago pendiente. El restaurante tiene que comprobar que llegó.", true];
    if (o.pagoEstado === "iniciado") return ["Esperando a que " + (o.pagoCon || "el sistema de pago") + " confirme el pago. Si ya pagaste, no pagues otra vez. Si demora, avisa en la caja.", true];
    if (o.estado === "cancelado") return null;
    if (o.pagoEstado === "fallo") return [o.pagable ? "El pago no se completó. Inténtalo otra vez o paga en la caja." : "El pago no se completó. Paga en la caja.", true];
    return [o.pagable ? "Pago pendiente" : "Pago pendiente en la caja", false];
  }
  // Pagos que Tapin no puede confirmar: muestra los datos y qué hacer después.
  function datosDePago(o) {
    const d = o.comoPagar;
    const caja = crear("div", "m-datos-pago");
    if (d.tipo === "enlace") {
      const a = crear("a", "m-pagar", "Abrir " + (d.proveedor === "Otro" ? "enlace de pago" : d.proveedor));
      a.href = d.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      caja.append(crear("b", "", "Paga exactamente " + pesos(o.total)), a, crear("div", "r-suave", "Se abrirá " + d.dominio));
    } else {
      caja.append(crear("b", "", "Transfiere exactamente " + pesos(o.total) + (d.cuentas.length > 1 ? " a una sola de estas cuentas" : "")));
      for (const x of d.cuentas) {
        const copiar = crear("button", "r-btn claro", "Copiar");
        copiar.type = "button";
        copiar.setAttribute("aria-label", "Copiar " + x.medio);
        copiar.onclick = async () => {
          try {
            await navigator.clipboard.writeText(x.numero);
            copiar.textContent = "Copiado";
          } catch (_) {
            copiar.textContent = "Cópialo a mano";
          }
          setTimeout(() => { copiar.textContent = "Copiar"; }, 2000);
        };
        const fila = crear("div", "r-fila m-cuenta-pago");
        const datos = crear("div");
        datos.append(crear("div", "r-suave", x.medio + " · A nombre de " + x.titular), crear("b", "m-numero", x.numero));
        fila.append(datos, copiar);
        caja.append(fila);
      }
    }
    caja.append(crear("div", "r-suave", "Después, muestra el comprobante y el pedido #" + o.numero + " en la caja. Si ya pagaste, no pagues otra vez."));
    return caja;
  }
  // Tiendas: con el pedido pagado, este QR se muestra a un empleado al salir.
  function qrSalida(o) {
    const qr = dibujarQr(location.origin + D.rutaSalida + "/" + o.id);
    if (!qr) return null;
    const NS = "http://www.w3.org/2000/svg", lado = qr.n + 8;
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "-4 -4 " + lado + " " + lado);
    svg.setAttribute("shape-rendering", "crispEdges");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "QR del pedido " + o.numero);
    const trazo = document.createElementNS(NS, "path");
    trazo.setAttribute("d", qr.camino);
    trazo.setAttribute("fill", "#000");
    svg.append(trazo);
    const caja = crear("div", "m-salida");
    caja.append(crear("b", "", "Muestra este QR al salir"), svg,
      crear("span", "", D.demo ? "Es un ejemplo: en una compra real, un empleado lo escanea y revisa que lleves lo que pagaste."
        : "Un empleado lo escanea y revisa que lleves lo que pagaste. Sirve una sola vez."));
    return caja;
  }
  let firmaOrdenes = "";
  function pintarOrdenes() {
    // Solo se repinta si algo cambió, para no mover el botón de pagar.
    const visibles = mias.map(({ id }) => estados[id]).filter(Boolean);
    const firma = JSON.stringify(visibles);
    if (firma === firmaOrdenes) return;
    firmaOrdenes = firma;
    $("ordenes").replaceChildren(...visibles.map((o) => {
      const caja = crear("section", "r-caja" + (o.estado === "listo" ? " r-listo" : ""));
      const fila = crear("div", "r-fila");
      fila.append(crear("b", "", "Pedido #" + o.numero), crear("span", "r-precio", pesos(o.total)));
      caja.append(fila);
      if (o.propina) caja.append(crear("div", "r-suave", "Incluye propina de " + pesos(o.propina) + ". ¡Gracias!"));
      caja.append(crear("div", "r-estado", mensajeEstado(o)));
      const paso = ["nuevo", "preparando", "listo", "entregado"].indexOf(o.estado);
      if (paso >= 0) {
        const pasos = crear("ol", "m-pasos");
        ["Recibido", "Preparando", "Listo", "Entregado"].forEach((nombre, i) => {
          const li = crear("li", i <= paso ? "hecho" : "", nombre);
          if (i === paso) li.setAttribute("aria-current", "step");
          pasos.append(li);
        });
        caja.append(pasos);
      }
      caja.append(crear("div", "r-suave", o.items.map((i) => i.cantidad + " × " + i.nombre).join(", ")));
      const pago = mensajePago(o);
      if (pago) caja.append(crear("div", "m-estado-pago" + (pago[1] ? " alerta" : ""), pago[0]));
      if (o.comoPagar) caja.append(datosDePago(o));
      const qr = o.salida === "lista" && D.rutaSalida ? qrSalida(o) : null;
      if (qr) caja.append(qr);
      if (o.pagable && o.pago !== D.alFinal) {
        const a = crear("a", "m-pagar", (o.pagoEstado === "iniciado" ? "Continuar con el pago" : o.pagoEstado === "fallo" ? "Intentar otra vez" : "Pagar en línea")
          + (D.pruebaPago ? " (PRUEBA)" : "") + " · " + pesos(o.total));
        a.href = D.base + "/orden/" + o.id + "/pagar";
        if (o.pagoEstado === "iniciado") {
          a.onclick = (ev) => { if (!confirm("¿Todavía no terminaste de pagar? Si ya pagaste, espera la confirmación.")) ev.preventDefault(); };
        }
        caja.append(a);
      }
      if (o.factura) {
        const f = crear("div", "m-estado-pago m-factura", "Factura electrónica " + o.factura.numero + (o.correoFactura ? ". También te llega al correo." : "."));
        if (/^https:\/\//.test(o.factura.enlace)) {
          const a = crear("a", "", "Ver factura");
          a.href = o.factura.enlace;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          f.append(" ", a);
        }
        caja.append(f);
      } else if (o.esperaFactura) {
        caja.append(crear("div", "m-estado-pago m-factura", "Tu factura electrónica se está haciendo. Aparecerá aquí" + (o.correoFactura ? " y te llegará al correo." : ".")));
      }
      if (o.puntos && o.estado !== "cancelado") {
        caja.append(crear("div", "m-estado-pago", o.puntos.dados
          ? (o.puntos.n ? "Ganaste " + o.puntos.n + (o.puntos.n === 1 ? " punto" : " puntos") + ". " : "") + "Ahora tienes " + o.puntos.total + (o.puntos.total === 1 ? " punto." : " puntos.")
          : o.puntos.n ? "Ganarás " + o.puntos.n + (o.puntos.n === 1 ? " punto" : " puntos") + " cuando quede pagado." : "Esta compra no alcanza para un punto."));
        if (o.puntos.codigo) caja.append(crear("div", "m-estado-pago", "Tu código de puntos: " + o.puntos.codigo + ". Dilo en la caja cuando quieras un premio."));
      }
      if (o.estado === "entregado") {
        const a = crear("a", "m-calificar", "⭐ ¿Cómo te fue? Califícanos en Google");
        a.href = D.calificar;
        caja.append(a);
      }
      return caja;
    }));
    // Partes de una cuenta abierta en esta mesa (quien toca la placa paga la suya).
    const deLaMesa = (D.cuentasMesa || []).filter((cu) => !visibles.some((o) => o.cuenta && o.cuenta.partes.some((p) => p.id === cu.partes[0].id)));
    for (const cu of deLaMesa) {
      const caja = crear("section", "r-caja m-cuenta");
      caja.append(crear("b", "", "¿Vienes a pagar tu parte de la cuenta?"),
        crear("p", "r-suave", "Alguien de esta mesa dividió la cuenta. Toca tu parte para pagarla desde tu celular."));
      for (const p of cu.partes) {
        if (p.pagado) { caja.append(crear("div", "m-parte", "Parte " + p.k + " de " + p.n + " · " + pesos(p.total) + " · ✓ Pagada")); continue; }
        const a = crear("a", "m-pagar", "Pagar la parte " + p.k + " de " + p.n + " · " + pesos(p.total));
        a.href = D.base + "/parte/" + p.id;
        caja.append(a);
      }
      $("ordenes").prepend(caja);
    }
    const caja = crear("div");
    caja.id = "tu-cuenta";
    $("ordenes").append(caja);
    pintarCuenta();
  }

  // ---------- Tu cuenta: pagar todo, dividir o pagarle al mesero ----------
  const cuentaUI = { propina: { tipo: "0", valor: 0 }, abierto: false, modo: "iguales", n: 2, quien: {}, intento: "", enviando: false, error: "" };
  const cambioCuenta = () => { cuentaUI.intento = ""; cuentaUI.error = ""; };
  function pintarCuenta() {
    const caja = $("tu-cuenta");
    if (!caja) return;
    const visibles = mias.map(({ id }) => estados[id]).filter(Boolean);
    const piezas = [];
    const vistas = new Set();
    for (const o of visibles) {
      if (o.cuenta && !vistas.has(o.cuenta.id)) {
        vistas.add(o.cuenta.id);
        piezas.push(panelCuenta(o.cuenta));
      }
    }
    const porPagar = visibles.filter((o) => o.cuentable);
    if (porPagar.length && pagaEnLinea) piezas.push(panelPagar(porPagar));
    else {
      // Sin pago en línea: la cuenta y la calculadora para repartirla, y el mesero cobra.
      const sinPagar = visibles.filter((o) => o.estado !== "cancelado" && !o.pagado && !o.cuenta);
      const suma = sinPagar.reduce((s, o) => s + o.total, 0);
      if (suma > 0) {
        const cuenta = crear("section", "r-caja");
        const fila = crear("div", "r-fila");
        fila.append(crear("b", "", "Tu cuenta" + (sinPagar.length > 1 ? " (" + sinPagar.length + " pedidos)" : "")), crear("span", "r-precio", pesos(suma)));
        cuenta.append(fila, divisor(suma, "Dividir esta cuenta"));
        if (alFinal) cuenta.append(botonMesero());
        piezas.push(cuenta);
      }
    }
    caja.replaceChildren(...piezas);
  }
  function botonMesero() {
    const b = crear("button", "r-btn claro m-boton-ancho", "🙋 Pagar con el mesero (efectivo o tarjeta)");
    b.type = "button";
    b.onclick = () => avisar("cuenta", b);
    return b;
  }
  function boton(texto, clase, alTocar) {
    const b = crear("button", "r-btn " + clase, texto);
    b.type = "button";
    b.disabled = cuentaUI.enviando;
    b.onclick = alTocar;
    return b;
  }
  function stepper(etiqueta, valor, min, max, alCambiar) {
    const fila = crear("div", "r-cant con");
    const menos = crear("button", "r-btn claro", "−");
    const mas = crear("button", "r-btn", "+");
    menos.type = mas.type = "button";
    menos.setAttribute("aria-label", "Una persona menos");
    mas.setAttribute("aria-label", "Una persona más");
    menos.disabled = valor <= min;
    mas.disabled = valor >= max;
    menos.onclick = () => alCambiar(Math.max(min, valor - 1));
    mas.onclick = () => alCambiar(Math.min(max, valor + 1));
    fila.append(menos, crear("b", "", valor + " " + etiqueta), mas);
    return fila;
  }
  // Cada unidad pedida, para decir quién se la comió.
  function unidades(porPagar) {
    const lista = [];
    for (const o of porPagar) {
      o.items.forEach((it, i) => {
        for (let u = 0; u < it.cantidad; u++) lista.push({ clave: o.id + ":" + i + ":" + u, o: o.id, i, nombre: it.nombre, precio: it.precio, u, de: it.cantidad });
      });
    }
    return lista;
  }
  function panelPagar(porPagar) {
    const s = crear("section", "r-caja m-cuenta");
    s.id = "pagar-cuenta";
    const base = porPagar.reduce((t, o) => t + o.total, 0);
    const ofrecePropina = D.propina && !porPagar.some((o) => o.propina);
    const sinPropinas = porPagar.reduce((t, o) => t + o.total - (o.propina || 0), 0);
    const propina = ofrecePropina ? montoPropina(cuentaUI.propina, sinPropinas) : 0;
    const total = base + propina;
    const fila = crear("div", "r-fila");
    fila.append(crear("h2", "m-cuenta-titulo", "Tu cuenta"), crear("span", "r-precio", pesos(base)));
    s.append(fila, crear("div", "r-suave", porPagar.map((o) => o.items.map((i) => i.cantidad + " × " + i.nombre).join(", ")).join(" · ")));
    if (ofrecePropina) {
      const f = crear("fieldset", "m-propina");
      f.append(crear("legend", "", "Propina voluntaria para el equipo"));
      const ops = crear("div", "m-propina-ops");
      for (const [valor, nombre] of [["0", "Sin propina"], ...(D.propinas || []).map((p) => [String(p), p + "%"]), ["otro", "Otro valor"]]) {
        const label = crear("label", "m-pago");
        const r = crear("input");
        Object.assign(r, { type: "radio", name: "propina-cuenta", value: valor, checked: cuentaUI.propina.tipo === valor, disabled: cuentaUI.enviando });
        r.onchange = () => { cuentaUI.propina = { tipo: valor, valor: cuentaUI.propina.valor }; cambioCuenta(); pintarCuenta(); };
        const t = crear("span");
        t.append(crear("b", "", nombre), crear("span", "", valor === "0" || valor === "otro" ? "" : pesos(Math.round((sinPropinas * Number(valor)) / 100))));
        label.append(r, t);
        ops.append(label);
      }
      f.append(ops);
      if (cuentaUI.propina.tipo === "otro") {
        const l = crear("label", "", "¿Cuánto quieres dejar?");
        const inp = crear("input", "r-campo");
        Object.assign(inp, { inputMode: "numeric", maxLength: 9, placeholder: "Ej: 5000", value: cuentaUI.propina.valor ? String(cuentaUI.propina.valor) : "" });
        inp.onchange = () => {
          const limpio = inp.value.replace(/\D/g, "").slice(0, 9);
          cuentaUI.propina = { tipo: "otro", valor: Math.min(Number(limpio) || 0, sinPropinas) };
          cambioCuenta();
          pintarCuenta();
        };
        l.append(inp);
        f.append(l);
      }
      s.append(f);
    }
    if (propina) {
      const a = crear("div", "m-subtotal"); a.append(crear("span", "", "Productos"), crear("span", "", pesos(base)));
      const b = crear("div", "m-subtotal"); b.append(crear("span", "", "Propina"), crear("span", "", pesos(propina)));
      s.append(a, b);
    }
    const t = crear("div", "m-total");
    t.append(crear("span", "", "Total"), crear("span", "", pesos(total)));
    s.append(t);
    const err = crear("div", "r-error", cuentaUI.error);
    err.setAttribute("role", "alert");
    err.hidden = !cuentaUI.error;
    s.append(err);

    // 1) Todo junto
    s.append(boton((cuentaUI.enviando ? "Un momento…" : "Pagar todo en línea · " + pesos(total)) + (D.pruebaPago ? " (PRUEBA)" : ""), "m-boton-ancho", () =>
      crearCuenta(porPagar, { modo: "uno" }, total)));

    // 2) Dividir: cada uno paga su parte desde su celular
    const det = crear("details", "m-dividir");
    det.open = cuentaUI.abierto;
    det.ontoggle = () => { cuentaUI.abierto = det.open; };
    det.append(crear("summary", "", "👥 Dividir: cada uno paga su parte desde su celular"));
    const modos = crear("div", "m-modos");
    modos.setAttribute("role", "group");
    for (const [m, nombre] of [["iguales", "Partes iguales"], ["productos", "Cada uno lo suyo"]]) {
      const b = crear("button", "r-btn" + (cuentaUI.modo === m ? "" : " claro"), nombre);
      b.type = "button";
      b.setAttribute("aria-pressed", String(cuentaUI.modo === m));
      b.onclick = () => { cuentaUI.modo = m; cambioCuenta(); pintarCuenta(); };
      modos.append(b);
    }
    det.append(modos);
    const max = Math.min(D.maxPartes || 20, Math.max(2, Math.floor(total / (D.minParte || 1000))));
    if (cuentaUI.n > max) cuentaUI.n = max;
    det.append(stepper("personas", cuentaUI.n, 2, max, (n) => { cuentaUI.n = n; cambioCuenta(); pintarCuenta(); }));
    let pedido = null;
    if (cuentaUI.modo === "iguales") {
      const r = repartir(total, cuentaUI.n);
      det.append(crear("div", "m-dividir-res", r.cada === r.ultimo ? "Cada uno paga " + pesos(r.cada)
        : (cuentaUI.n - 1) + (cuentaUI.n - 1 === 1 ? " paga " : " pagan ") + pesos(r.cada) + " y 1 paga " + pesos(r.ultimo)));
      pedido = { modo: "iguales", n: cuentaUI.n };
    } else {
      // Quién se comió qué: cada unidad va a una persona.
      const lista = unidades(porPagar);
      det.append(crear("p", "r-suave", "Elige de quién es cada cosa. La propina se reparte según lo que consumió cada uno."));
      const bases = Array(cuentaUI.n).fill(0);
      for (const u of lista) {
        let quien = cuentaUI.quien[u.clave];
        if (!(quien >= 1 && quien <= cuentaUI.n)) quien = cuentaUI.quien[u.clave] = 1;
        bases[quien - 1] += u.precio;
        const l = crear("label", "m-quien");
        l.append(crear("span", "", u.nombre + (u.de > 1 ? " (" + (u.u + 1) + " de " + u.de + ")" : "") + " · " + pesos(u.precio)));
        const sel = crear("select", "r-campo");
        for (let k = 1; k <= cuentaUI.n; k++) {
          const op = crear("option", "", "Persona " + k);
          op.value = String(k);
          op.selected = k === quien;
          sel.append(op);
        }
        sel.onchange = () => { cuentaUI.quien[u.clave] = Number(sel.value); cambioCuenta(); pintarCuenta(); };
        l.append(sel);
        det.append(l);
      }
      const extra = proporcional(total - bases.reduce((a, b) => a + b, 0), bases);
      const res = crear("ul", "m-dividir-lista");
      bases.forEach((b, k) => res.append(crear("li", "", "Persona " + (k + 1) + ": " + (b ? pesos(b + extra[k]) : "sin productos"))));
      det.append(res);
      const vacias = bases.filter((b) => !b).length;
      if (vacias) det.append(crear("div", "r-suave", "Cada persona necesita al menos un producto: baja el número de personas o reparte de otra forma."));
      else {
        const partes = Array.from({ length: cuentaUI.n }, () => []);
        for (const u of lista) {
          const lst = partes[cuentaUI.quien[u.clave] - 1];
          const ya = lst.find((x) => x.o === u.o && x.i === u.i);
          if (ya) ya.c += 1; else lst.push({ o: u.o, i: u.i, c: 1 });
        }
        pedido = { modo: "productos", partes };
      }
    }
    if (pedido) {
      det.append(boton(cuentaUI.enviando ? "Un momento…" : "Crear las partes y compartirlas", "m-boton-ancho", () => crearCuenta(porPagar, pedido, total)));
      det.append(crear("p", "r-suave", "Cada persona recibe su enlace por WhatsApp (o toca la placa de la mesa) y paga solo lo suyo. Cuando todos pagan, la cuenta queda saldada."));
    }
    s.append(det);

    // 3) Con el mesero
    s.append(botonMesero());
    s.append(crear("p", "r-suave", D.demo ? "Demostración: no se cobra nada."
      : D.pruebaPago ? "PAGO DE PRUEBA: no es dinero real y el restaurante no lo tomará como pago."
        : "Pagas con " + (D.sistema || "el sistema del restaurante") + ". El dinero va directo al restaurante."));
    return s;
  }
  async function crearCuenta(porPagar, como, total) {
    if (cuentaUI.enviando) return;
    if (!cuentaUI.intento) cuentaUI.intento = aleatorioHex();
    const ofrecePropina = D.propina && !porPagar.some((o) => o.propina);
    const sinPropinas = porPagar.reduce((t, o) => t + o.total - (o.propina || 0), 0);
    const elegida = ofrecePropina ? { tipo: cuentaUI.propina.tipo, valor: cuentaUI.propina.tipo === "otro" ? Math.min(cuentaUI.propina.valor, sinPropinas) : 0 } : { tipo: "0", valor: 0 };
    cuentaUI.enviando = true;
    cuentaUI.error = "";
    pintarCuenta();
    try {
      const r = await red(D.base + "/cuenta", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ordenes: porPagar.map((o) => o.id), intento: cuentaUI.intento, propina: elegida, total, ...como }),
      });
      const tipo = r.headers.get("content-type") || "";
      const datos = tipo.includes("json") ? await r.json() : { error: "Espera unos minutos e inténtalo de nuevo, o paga con el mesero." };
      if (r.ok && datos.cuenta) {
        for (const o of porPagar) estados[o.id] = { ...estados[o.id], cuentable: false, cuenta: datos.cuenta };
        cuentaUI.intento = "";
        cuentaUI.abierto = false;
        cuentaUI.enviando = false;
        firmaOrdenes = "";
        pintarOrdenes();
        // Un solo pago: directo a pagar. Por partes: se muestran para compartirlas.
        if (datos.cuenta.n === 1 && datos.cuenta.partes[0].pagable) irAPagarParte(datos.cuenta.partes[0]);
        else if ($("cuenta-" + datos.cuenta.id)) $("cuenta-" + datos.cuenta.id).scrollIntoView({ block: "start" });
        return;
      }
      cuentaUI.error = datos.error || "No se pudo preparar la cuenta.";
      if (datos.recargar) setTimeout(() => location.reload(), 2500);
    } catch (_) {
      cuentaUI.error = "No hay conexión. Inténtalo otra vez: no se va a duplicar.";
    }
    cuentaUI.enviando = false;
    pintarCuenta();
  }
  function irAPagarParte(p) {
    if (D.demo) {
      red(D.base + "/pagar-demo/" + p.id).then(() => { firmaOrdenes = ""; actualizarOrdenes(); });
      return;
    }
    location.href = D.base + "/orden/" + p.id + "/pagar";
  }
  function enlaceParte(p) {
    return location.origin + D.base + "/parte/" + p.id;
  }
  async function compartirParte(p, boton) {
    const texto = "Tu parte de la cuenta en " + (D.negocio || "el restaurante") + ": " + pesos(p.total) + ". Págala aquí:";
    const url = enlaceParte(p);
    if (D.demo) { boton.textContent = "En la demostración no se comparte"; return; }
    try {
      if (navigator.share) { await navigator.share({ title: "Tu parte de la cuenta", text: texto, url }); return; }
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
    window.open("https://wa.me/?text=" + encodeURIComponent(texto + " " + url), "_blank", "noopener");
  }
  async function copiarParte(p, boton) {
    try {
      await navigator.clipboard.writeText(enlaceParte(p));
      boton.textContent = "Enlace copiado";
    } catch (_) {
      boton.textContent = "No se pudo copiar";
    }
    setTimeout(() => { boton.textContent = "Copiar enlace"; }, 2000);
  }
  function estadoParte(p) {
    if (p.devolver) return "Hay un pago por devolver: avisa en la caja";
    if (p.pagado) return "✓ Pagada";
    if (p.prueba) return "Pago de prueba (no es dinero real)";
    if (p.pagoEstado === "iniciado") return "Esperando la confirmación del pago";
    if (p.pagoEstado === "fallo") return "El pago no se completó";
    return "Pendiente";
  }
  function panelCuenta(c) {
    const s = crear("section", "r-caja m-cuenta" + (c.estado === "pagada" ? " r-listo" : ""));
    s.id = "cuenta-" + c.id;
    const fila = crear("div", "r-fila");
    fila.append(crear("h2", "m-cuenta-titulo", c.n === 1 ? "Tu cuenta" : "Cuenta dividida"), crear("span", "r-precio", pesos(c.total)));
    s.append(fila);
    if (c.propina) s.append(crear("div", "r-suave", "Incluye propina de " + pesos(c.propina) + ". ¡Gracias!"));
    if (c.estado === "pagada") {
      s.append(crear("div", "r-estado", "✓ Cuenta pagada. ¡Gracias por venir!"));
      return s;
    }
    if (c.n > 1) {
      s.append(crear("div", "r-estado", c.pagadas + " de " + c.n + " pagaron · faltan " + pesos(c.falta)));
      const barra = crear("div", "m-barra");
      const lleno = crear("span");
      lleno.style.width = Math.round((100 * c.pagadas) / c.n) + "%";
      barra.append(lleno);
      s.append(barra);
    }
    for (const p of c.partes) {
      const caja = crear("div", "m-parte" + (p.pagado ? " pagada" : ""));
      const f = crear("div", "r-fila");
      f.append(crear("b", "", c.n === 1 ? "Total" : "Parte " + p.k + " de " + p.n), crear("span", "r-precio", pesos(p.total)));
      caja.append(f);
      if (p.items) caja.append(crear("div", "r-suave", p.items.map((i) => i.cantidad + " × " + i.nombre).join(", ")));
      caja.append(crear("div", "m-parte-estado", estadoParte(p)));
      if (!p.pagado && !p.devolver) {
        const acc = crear("div", "m-parte-acciones");
        if (p.pagable || (D.demo && !p.pagado)) {
          const pagar = crear("button", "r-btn", (p.pagoEstado === "iniciado" ? "Continuar el pago" : c.n === 1 ? "Pagar" : "Pagar esta parte") + (D.pruebaPago ? " (PRUEBA)" : ""));
          pagar.type = "button";
          pagar.onclick = () => {
            if (p.pagoEstado === "iniciado" && !confirm("¿Todavía no terminaste de pagar? Si ya pagaste, espera la confirmación.")) return;
            irAPagarParte(p);
          };
          acc.append(pagar);
        }
        if (c.n > 1) {
          const comp = crear("button", "r-btn claro", "Enviar por WhatsApp");
          comp.type = "button";
          comp.onclick = () => compartirParte(p, comp);
          const cop = crear("button", "r-btn claro", "Copiar enlace");
          cop.type = "button";
          cop.onclick = () => copiarParte(p, cop);
          acc.append(comp, cop);
        }
        caja.append(acc);
      }
      s.append(caja);
    }
    if (c.n > 1) s.append(crear("p", "r-suave", D.mesas ? "Envía a cada persona su enlace. Cada uno paga su parte desde su celular."
      : "Envía a cada persona su enlace, o que toquen la placa de la mesa. Cada uno paga su parte desde su celular."));
    if (c.cambiable) {
      const b = crear("button", "r-btn claro m-boton-ancho", c.n === 1 ? "Mejor dividir la cuenta" : "Cambiar la división");
      b.type = "button";
      b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await red(D.base + "/cuenta/" + c.id + "/anular", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
          if (!r.ok) { const d = await r.json().catch(() => ({})); alert(d.error || "No se pudo cambiar."); }
        } catch (_) { alert("No hay conexión. Inténtalo otra vez."); }
        if (c.n === 1) cuentaUI.abierto = true;
        firmaOrdenes = "";
        await actualizarOrdenes();
      };
      s.append(b);
    }
    s.append(botonMesero());
    return s;
  }
  const terminada = (o) => o && !o.devolver && !o.esperaFactura && ((o.estado === "cancelado" && o.pagoEstado !== "iniciado") || (o.estado === "entregado" && o.pagado));
  async function actualizarOrdenes() {
    for (const { id } of [...mias]) {
      if (terminada(estados[id])) continue;
      try {
        const r = await red(D.base + "/orden/" + id);
        if (r.ok) estados[id] = await r.json();
        else if (r.status === 404) {
          mias = mias.filter((x) => x.id !== id);
          guardar(":ordenes", mias);
        }
      } catch (_) { /* sin señal: se reintenta en la próxima vuelta */ }
    }
    pintarOrdenes();
  }
  async function ciclo() {
    await actualizarOrdenes();
    setTimeout(ciclo, 5000);
  }

  async function enviar() {
    if (faltaMesa()) return;
    const nombre = $("nombre").value.trim();
    if (!nombre) { error("Escribe tu nombre para poder llamarte."); $("nombre").focus(); return; }
    if (faltaFactura()) return;
    const celPuntos = $("puntos-cel") ? $("puntos-cel").value.trim() : "";
    if (celPuntos && !/^(\+?57)?3\d{9}$/.test(celPuntos.replace(/[\s().-]/g, ""))) { error("Revisa tu celular para los puntos: 10 dígitos, por ejemplo 300 123 4567."); $("puntos-cel").focus(); return; }
    if (celPuntos && !$("puntos-acepta").checked) { error("Para sumar puntos, marca que aceptas que el negocio guarde tu celular."); $("puntos-acepta").focus(); return; }
    const correoPuntos = celPuntos && $("puntos-correo") ? $("puntos-correo").value.trim() : "";
    if (correoPuntos && !/^[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}$/.test(correoPuntos)) { error("Revisa tu correo para los puntos, o déjalo vacío."); $("puntos-correo").focus(); return; }
    error("");
    if (!intento) {
      intento = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
      guardar(":intento", intento);
      guardar(":mesa", mesaElegida());
    }
    const pedido = {
      intento, nombre, mesa: mesaElegida(), pago: pagoElegido(), total: total(),
      propina: propinaAlPedir ? { tipo: propinaElegida.tipo, valor: propinaElegida.tipo === "otro" ? Math.min(propinaElegida.valor, subtotal()) : 0 } : { tipo: "0", valor: 0 },
      items: lineas().map((l) => ({ id: l.p.id, cantidad: l.cantidad, nota: l.nota })),
      ...(quiereFactura() ? { factura: { tipo: $("factura-tipo").value, documento: $("factura-documento").value, nombre: $("factura-nombre").value, correo: $("factura-correo").value } } : {}),
      ...(celPuntos ? { puntos: { celular: celPuntos, acepta: true, ...(correoPuntos ? { correo: correoPuntos } : {}) } } : {}),
    };
    enviando = true;
    pintar();
    try {
      const r = await red(D.base + "/pedir", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pedido),
      });
      const tipo = r.headers.get("content-type") || "";
      const datos = tipo.includes("json") ? await r.json() : { error: "Espera unos minutos e inténtalo de nuevo, o acércate a la caja." };
      if (r.ok) {
        guardar(":nombre", nombre);
        if (celPuntos) guardar(":cel", celPuntos);
        if (correoPuntos) guardar(":correo", correoPuntos);
        mias.unshift({ id: datos.id, t: Date.now() });
        guardar(":ordenes", mias);
        estados[datos.id] = datos;
        for (const id of Object.keys(carrito)) delete carrito[id];
        recogidos.clear();
        guardar(":recogidos", []);
        carritoCambio();
        pintarOrdenes();
        window.scrollTo({ top: 0 });
        // El pedido ya quedó guardado: si el pago falla, se retoma desde su tarjeta.
        if (datos.pago === D.enLinea && datos.pagable && !datos.pagoEstado) location.href = D.base + "/orden/" + datos.id + "/pagar";
      } else {
        error(datos.error || "No se pudo enviar el pedido.");
        if (datos.recargar) setTimeout(() => location.reload(), 2500);
      }
    } catch (_) {
      error("No hay conexión. Toca el botón de enviar otra vez: no se va a duplicar.");
    }
    enviando = false;
    pintar();
  }

  if (D.mesas) {
    $("mesa-elegida").onchange = () => {
      error("");
      // Otra mesa es otro pedido; la misma (tras recargar) sigue sin duplicarse.
      if (intento && leer(":mesa", "") !== mesaElegida()) carritoCambio();
      pintar();
    };
  }
  const detalles = {
    [D.enLinea]: D.sistema ? "Con " + D.sistema : "Con el sistema del restaurante",
    Efectivo: "En la caja del restaurante",
    Tarjeta: "Con el datáfono del restaurante",
    [D.enlacePago]: "El restaurante comprueba el pago",
    Transferencia: D.medio ? D.medio + ". Verás los datos después de pedir" : "Pide los datos en la caja",
  };
  const desdeCelular = (p) => p === D.enLinea || p === D.enlacePago || (p === "Transferencia" && !!D.medio);
  // Al final no se elige cómo pagar al pedir: se decide con la cuenta.
  $("pagos").hidden = alFinal;
  const grupoPagos = alFinal ? [[], []] : [D.pagos.filter(desdeCelular), D.pagos.filter((p) => !desdeCelular(p))];
  const conTitulos = grupoPagos[0].length > 0 && grupoPagos[1].length > 0;
  grupoPagos.flat().forEach((p, i) => {
    if (conTitulos && (i === 0 || i === grupoPagos[0].length)) {
      $("pagos").append(crear("div", "m-pagos-titulo", i === 0 ? "Desde tu celular" : "En el restaurante"));
    }
    const opcion = crear("label", "m-pago");
    const radio = crear("input");
    Object.assign(radio, { type: "radio", name: "pago", value: p, checked: i === 0, onchange: pintar });
    const textos = crear("span");
    textos.append(crear("b", "", p === D.enLinea ? "Pagar en línea" + (D.pruebaPago ? " (PRUEBA)" : "")
      : p === D.enlacePago ? (D.proveedor === "Otro" ? "Enlace de pago" : "Pagar con " + D.proveedor) : p), crear("span", "", detalles[p]));
    opcion.append(radio, textos);
    $("pagos").append(opcion);
  });
  const chips = categorias.map((cat, i) => {
    const b = crear("button", "", cat);
    b.type = "button";
    b.onclick = () => $("cat-" + i).scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
    $("categorias").append(b);
    return b;
  });
  // Marca la categoría que se está viendo y la deja a la vista en la fila.
  function marcarCategoria() {
    if (enCarrito || !chips.length) return;
    let actual = 0;
    categorias.forEach((_, i) => {
      const t = $("cat-" + i);
      if (t && t.getBoundingClientRect().top < 130) actual = i;
    });
    chips.forEach((b, i) => {
      if (i === actual) {
        if (!b.hasAttribute("aria-current")) {
          b.setAttribute("aria-current", "true");
          const fila = $("categorias");
          fila.scrollTo({ left: b.offsetLeft - fila.clientWidth / 2 + b.offsetWidth / 2, behavior: "auto" });
        }
      } else b.removeAttribute("aria-current");
    });
  }
  let marcando = false;
  addEventListener("scroll", () => {
    if (marcando) return;
    marcando = true;
    requestAnimationFrame(() => { marcando = false; marcarCategoria(); });
  }, { passive: true });
  $("nombre").value = leer(":nombre", "");
  if ($("puntos-cel")) { $("puntos-cel").value = leer(":cel", ""); $("puntos-correo").value = leer(":correo", ""); $("puntos-acepta").checked = !!$("puntos-cel").value; }
  $("volver").onclick = () => { enCarrito = false; error(""); pintar(); };
  $("principal").onclick = () => {
    if (enCarrito) return enviar();
    enCarrito = true;
    pintar();
    window.scrollTo({ top: 0 });
  };
  async function avisar(tipo, b) {
    if (faltaMesa()) return;
    b.disabled = true;
    let texto;
    try {
      const r = await red(D.base + "/aviso", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tipo, mesa: mesaElegida() }),
      });
      texto = !r.ok ? "No pudimos avisar. Acércate a la caja."
        : tipo === "cuenta" ? "✓ Listo, el mesero ya viene a cobrarte." : "✓ Listo, el mesero ya viene.";
    } catch (_) {
      texto = "No hay conexión. Acércate a la caja.";
    }
    $("aviso-ok").textContent = texto;
    // Si el botón está abajo, en la cuenta, el aviso también se ve ahí.
    if (!b.dataset.aviso) {
      const nota = crear("div", "m-estado-pago", texto);
      nota.setAttribute("role", "status");
      b.after(nota);
      setTimeout(() => nota.remove(), 6000);
    }
    setTimeout(() => { b.disabled = false; }, 5000);
  }
  for (const b of document.querySelectorAll("[data-aviso]")) {
    b.onclick = () => {
      // "Pedir la cuenta" con pago en línea: primero se muestra la cuenta para pagarla
      // desde el celular (ahí también está el botón para pagarle al mesero).
      const cuenta = b.dataset.aviso === "cuenta" && pagaEnLinea ? document.querySelector("#tu-cuenta .m-cuenta") : null;
      if (cuenta) {
        cuenta.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
        $("aviso-ok").textContent = "Tu cuenta está abajo: págala desde aquí o toca «Pagar con el mesero».";
        return;
      }
      avisar(b.dataset.aviso, b);
    };
  }
  armarPropinas();
  pintar();
  marcarCategoria();
  ciclo();
}

// La página de una parte de la cuenta: la abre cada amigo en su celular.
function clienteParte(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const pesos = (n) => "$" + Number(n).toLocaleString("es-CO");
  let p = D.parte;
  let avisado = "";
  function pintar() {
    const c = p.cuenta;
    $("pt-titulo").textContent = p.n === 1 ? "La cuenta de la mesa" : "Tu parte de la cuenta";
    $("pt-monto").textContent = pesos(p.total);
    $("pt-items").hidden = !p.items;
    if (p.items) $("pt-items").replaceChildren(...p.items.map((i) => crear("li", "", i.cantidad + " × " + i.nombre)));
    $("pt-barra").style.width = Math.round((100 * c.pagadas) / Math.max(1, c.n)) + "%";
    $("pt-avance").textContent = c.estado === "pagada" ? "Toda la cuenta está pagada."
      : c.n > 1 ? "Parte " + p.k + " de " + p.n + " · " + c.pagadas + " de " + c.n + " pagaron · faltan " + pesos(c.falta) : "";
    let estado = "Pendiente de pago", alerta = false;
    if (p.anulada) { estado = "Cambiaron la división de la cuenta. Pide el enlace nuevo a quien la dividió, o paga con el mesero."; alerta = true; }
    else if (p.devolver) { estado = "Hay un pago por devolver. Muéstrale esta pantalla al mesero."; alerta = true; }
    else if (p.pagado) estado = "✓ Tu parte está pagada. ¡Gracias!";
    else if (p.prueba) { estado = "Pago de prueba aprobado. No es dinero real."; alerta = true; }
    else if (p.pagoEstado === "iniciado") { estado = "Esperando a que " + (D.sistema || "el sistema de pago") + " confirme tu pago. Si ya pagaste, no pagues otra vez."; alerta = true; }
    else if (p.pagoEstado === "fallo") { estado = "El pago no se completó. Inténtalo otra vez o paga con el mesero."; alerta = true; }
    $("pt-estado").textContent = estado;
    $("pt-estado").className = "pt-estado" + (alerta ? " alerta" : "");
    const acc = [];
    if (!p.pagado && !p.anulada && !p.devolver) {
      if (p.pagable) {
        const a = crear("a", "pt-pagar", (p.pagoEstado === "iniciado" ? "Continuar el pago" : "Pagar " + pesos(p.total)) + (D.pruebaPago ? " (PRUEBA)" : ""));
        a.href = D.pagar;
        if (p.pagoEstado === "iniciado") {
          a.onclick = (ev) => { if (!confirm("¿Todavía no terminaste de pagar? Si ya pagaste, espera la confirmación.")) ev.preventDefault(); };
        }
        acc.push(a);
      }
      const b = crear("button", "r-btn claro", avisado || "🙋 Pagar con el mesero (efectivo o tarjeta)");
      b.type = "button";
      b.style.cssText = "width:100%;margin-top:10px;min-height:50px;";
      b.disabled = !!avisado;
      b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await fetch(D.aviso, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tipo: "cuenta", mesa: p.mesa }) });
          avisado = r.ok ? "✓ El mesero ya viene a cobrarte" : "";
          if (!r.ok) b.textContent = "No pudimos avisar. Acércate a la caja.";
        } catch (_) {
          b.textContent = "No hay conexión. Acércate a la caja.";
        }
        if (avisado) pintar();
        else setTimeout(() => { b.disabled = false; }, 4000);
      };
      acc.push(b);
    }
    $("pt-acciones").replaceChildren(...acc);
    $("pt-nota").textContent = D.pruebaPago ? "PAGO DE PRUEBA: no es dinero real y el restaurante no lo tomará como pago."
      : p.pagado || p.anulada ? "" : "Pagas con " + (D.sistema || "el sistema del restaurante") + ". El dinero va directo al restaurante.";
  }
  async function cargar() {
    try {
      const r = await fetch(D.datos);
      if (r.ok) p = await r.json();
      else if (r.status === 404) p = { ...p, anulada: true };
    } catch (_) { /* sin señal: se reintenta */ }
    pintar();
  }
  async function ciclo() {
    await cargar();
    if (!p.anulada && !(p.pagado && p.cuenta.estado === "pagada")) setTimeout(ciclo, 5000);
  }
  pintar();
  ciclo();
}

function clienteCocina(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const pesos = (n) => "$" + Number(n).toLocaleString("es-CO");
  const cabeceras = { "Content-Type": "application/json", "x-cocina-clave": D.clave };
  // [estados, título, botón para avanzar, solo para ver]
  const columnas = D.columnas;
  const esCocina = D.rol === "cocina";
  let abierta = 0; // en el celular se ve una columna a la vez
  let vistos = null; // null = primera carga, para no sonar por lo que ya estaba
  let audio = null;
  let ultimo = "";
  let errorAccion = "";
  let errorRed = "";
  let datosActuales = null;
  let recien = new Set(); // pedidos que acaban de llegar a esta columna: se resaltan
  let pantallaEncendida = null;

  // Desde cuándo está el pedido en su estado actual (no cuenta "marcó pagado").
  function desdeCuando(o) {
    const pasos = (o.historial || []).filter((h) => /^Pasó a/.test(h.que));
    return o.estado !== "nuevo" && pasos.length ? pasos[pasos.length - 1].cuando : o.creadaEl;
  }
  // Diferencia con el reloj del servidor (cabecera Date), para que el cronómetro no mienta
  // si el reloj de la tablet está corrido.
  let desfase = 0;
  const segundos = (iso) => Math.max(0, Math.floor((Date.now() + desfase - Date.parse(iso)) / 1000));
  const minutos = (iso) => Math.floor(segundos(iso) / 60);
  const dos = (x) => String(x).padStart(2, "0");
  // Cronómetro en vivo: 4:07 o 1:02:15.
  const hace = (iso) => {
    const s = segundos(iso), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return (h ? h + ":" + dos(m) : m) + ":" + dos(s % 60);
  };
  const haceMin = (iso) => {
    const m = minutos(iso);
    return m < 1 ? "menos de 1 min" : m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min";
  };
  // Minutos que puede esperar cada estado antes de marcarse en rojo.
  const LIMITE = { nuevo: 5, preparando: 20, listo: 5, aviso: 3 };
  const esTarde = (estado, desde) => LIMITE[estado] != null && minutos(desde) >= LIMITE[estado];
  // Lo que le toca a esta pantalla: la cocina empieza los nuevos; el mesero lleva los listos.
  const meToca = (o) => (esCocina ? o.estado === "nuevo" : o.estado === "listo");

  function pintarError() {
    const msg = errorRed || errorAccion;
    $("error").textContent = msg;
    $("error").hidden = !msg;
  }
  function sonar() {
    if (!audio || audio.state !== "running") return;
    [0, 0.25, 0.5].forEach((t) => {
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.frequency.value = 880;
      g.gain.value = 0.3;
      o.connect(g);
      g.connect(audio.destination);
      o.start(audio.currentTime + t);
      o.stop(audio.currentTime + t + 0.15);
    });
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  }
  function notificar(texto) {
    try {
      if (window.Notification && Notification.permission === "granted" && document.hidden) {
        new Notification(document.title.replace(/^\(\d+\) /, ""), { body: texto, tag: "tapin-equipo", renotify: true });
      }
    } catch (_) {}
  }
  async function enviar(ruta, cuerpo) {
    errorAccion = "";
    try {
      const r = await fetch(D.base + ruta, { method: "POST", headers: cabeceras, body: JSON.stringify(cuerpo) });
      if (!r.ok) errorAccion = (await r.json()).error || "No se pudo guardar el cambio.";
    } catch (_) {
      errorAccion = "No se guardó el cambio: no hay conexión.";
    }
    await cargar();
  }
  function boton(etiqueta, clase, alTocar) {
    const b = crear("button", "r-btn " + clase, etiqueta);
    b.type = "button";
    b.onclick = async () => { b.disabled = true; await alTocar(); b.disabled = false; };
    return b;
  }
  // Pedido en una cuenta por partes: cómo va, y cobrar en el restaurante las partes que falten.
  function infoCuenta(o, conBotones) {
    const c = o.cuenta;
    const caja = crear("div", "r-nota");
    caja.append(crear("div", "", "🧾 Cuenta por partes" + (c.pedidos.length > 1 ? " (pedidos #" + c.pedidos.join(", #") + ")" : "")
      + ": " + c.pagadas + " de " + c.n + " pagadas · faltan " + pesos(c.falta)));
    if (conBotones && c.principal) {
      const acc = crear("div", "r-acciones");
      for (const p of c.partes) {
        if (p.pagado) continue;
        acc.append(boton("Cobrar parte " + p.k + " · " + pesos(p.total), "claro", async () => {
          const ojo = p.pagoEstado === "iniciado" ? " Ojo: esa persona empezó a pagar en línea con " + p.pagoCon + ". Revisa tu cuenta antes." : "";
          if (confirm("¿Ya cobraste la parte " + p.k + " de " + p.n + " (" + pesos(p.total) + ") en efectivo o con datáfono?" + ojo)) await enviar("/orden/" + p.id, { accion: "pagar" });
        }));
      }
      caja.append(acc);
    }
    return caja;
  }
  function tarjeta(o, textoAvanzar, soloVer) {
    const caja = crear("article", "r-caja k-com" + (soloVer ? " k-solo" : ""));
    caja.style.padding = "0";
    const desde = desdeCuando(o), cab = crear("div", "k-cab"), quien = crear("div");
    const tiempo = crear("span", "r-tiempo", hace(desde));
    tiempo.dataset.desde = desde;
    tiempo.title = "Tiempo en este paso";
    if (!soloVer) tiempo.dataset.estado = o.estado;
    quien.append(crear("b", "", o.mesa), crear("small", "", "Pedido #" + o.numero + ", " + o.nombre + (o.mesaElegida ? " (mesa elegida por el cliente)" : "")));
    cab.append(quien, tiempo);
    if (!soloVer && LIMITE[o.estado]) { // cuánto del tiempo máximo de este paso ya se usó
      const barra = crear("div", "k-tiempo"), i = crear("i");
      i.dataset.barra = desde; i.dataset.limite = LIMITE[o.estado];
      barra.append(i); caja.append(barra);
    }
    if (!soloVer && esTarde(o.estado, desde)) caja.classList.add("r-tarde");
    if (recien.has(o.id + o.estado)) caja.classList.add("r-nueva");
    caja.append(cab);
    // Si ya pasó de "nuevo", también cuánto lleva el cliente esperando desde que pidió.
    if (o.estado !== "nuevo") {
      const total = crear("small", "", "Pidió hace " + haceMin(o.creadaEl));
      total.dataset.total = o.creadaEl;
      quien.append(crear("br"), total);
    }
    const ESTADO = { nuevo: "Sin empezar", preparando: "En preparación", listo: "Listo", entregado: "Entregado, falta cobrar" };
    const est = crear("div", "k-estado k-" + o.estado);
    est.append(crear("b", "", ESTADO[o.estado] || o.estado), crear("span", "", o.estado === "entregado" ? "" : o.entrega === "mesa" ? "Llevar a la mesa" : "Recoge en la barra"));
    caja.append(est);
    const llama = (datosActuales ? datosActuales.avisos : []).find((a) => a.mesa === o.mesa);
    if (llama) caja.append(crear("div", "k-llama" + (llama.tipo === "cuenta" ? "" : " ayuda"), llama.tipo === "cuenta" ? "Esta mesa pide la cuenta" : "Esta mesa llama al mesero"));
    const platos = crear("ul", "k-platos");
    for (const i of o.items) {
      const li = crear("li");
      li.append(crear("span", "k-n", String(i.cantidad)), crear("span", "k-p", i.nombre));
      if (i.nota) li.append(crear("span", "k-nota", i.nota));
      platos.append(li);
    }
    caja.append(platos);
    const afuera = caja, pie = crear("div", "k-pie"), plata = crear("div", "k-plata");
    plata.append(crear("span", "", (o.pagado ? (o.pagoTx ? "Pagado en línea" : o.pagoCuenta ? "Pagado (cuenta por partes)" : "Pagado")
      : o.pagoAnulado ? "SIN PAGAR: el pago se anuló"
        : o.pagoEstado === "iniciado" ? "Sin pagar: esperando a " + o.pagoCon
          : o.cuenta ? "Sin pagar (cuenta por partes)"
            : "Sin pagar (" + o.pago + ")")), crear("b", "", pesos(o.total) + (o.propina ? " con propina" : "")));
    pie.append(plata); caja.append(pie);
    const porComprobar = !o.pagado && ["Enlace de pago", "Transferencia"].includes(o.pago);
    if (porComprobar) pie.append(crear("div", "r-nota", "Comprueba el pago en la cuenta del negocio. No te guíes solo por el comprobante."));
    if (o.pagoPrueba) pie.append(crear("div", "r-nota", "PAGO DE PRUEBA: no es dinero real"));
    if (o.cuenta && !o.pagado) pie.append(infoCuenta(o, !soloVer));
    if (soloVer) {
      pie.append(crear("div", "r-suave", o.estado === "nuevo" ? "Recién llegado a la cocina" : "Lo están preparando"));
      return afuera;
    }
    const acciones = crear("div", "r-acciones");
    const ruta = "/orden/" + o.id;
    const faltaPago = o.cobro === "antes" && !o.pagado;
    if (textoAvanzar && !faltaPago) {
      acciones.append(boton(textoAvanzar, "k-fuerte", () => enviar(ruta, { accion: "avanzar", desde: o.estado })));
    }
    // En una cuenta que ya empezaron a pagar por partes, se cobran las partes (arriba).
    if (!o.pagado && !(o.cuenta && o.cuenta.tocada)) {
      acciones.append(boton("Marcar pagado", faltaPago || !textoAvanzar ? "k-fuerte" : "claro k-leve", async () => {
        if (o.pagoEstado === "iniciado" && !confirm("El cliente empezó un pago en línea. Revisa tu cuenta de " + o.pagoCon + " antes de cobrarle. ¿Marcar como pagado?")) return;
        if (porComprobar && !confirm("¿Ya comprobaste en la cuenta que llegaron " + pesos(o.total) + " del pedido #" + o.numero + "?")) return;
        if (o.cuenta && !confirm("El cliente dividió la cuenta para pagar desde los celulares. Si cobras este pedido aquí, esa división se deshace. ¿Seguir?")) return;
        await enviar(ruta, { accion: "pagar" });
      }));
    }
    if (textoAvanzar && esCocina) {
      acciones.append(boton("Cancelar", "rojo k-leve", async () => {
        const pregunta = "¿Cancelar el pedido #" + o.numero + "?" + (o.pagado ? " Ya está pagado: tienes que devolver el dinero." : porComprobar ? " Revisa si ya pagó. Si pagó, tienes que devolver el dinero." : o.pagoEstado === "iniciado" ? " El cliente empezó un pago en línea. Si se aprueba, te avisaremos para que lo devuelvas." : "");
        if (confirm(pregunta)) await enviar(ruta, { accion: "cancelar", desde: o.estado });
      }));
    }
    pie.append(acciones);
    return afuera;
  }
  function pintar(datos) {
    const devoluciones = datos.ordenes.filter((o) => o.devolver && esCocina).map((o) => {
      const caja = crear("div", "r-caja r-devolver r-fila");
      caja.append(crear("b", "", "Devuelve " + pesos(o.devolver) + " a " + o.nombre + " (pedido #" + o.numero + "). Hazlo en tu cuenta de " + (o.devolverEn || "pagos") + ". Transacción: " + (o.devolverTx || o.pagoTx || "búscala en tu cuenta").replace(/^(mercadopago|bold|placetopay|payu|openpay|redeban)-/, "")),
        boton("Ya lo devolví", "claro", async () => {
          if (confirm("Tapin no devuelve el dinero. ¿Ya hiciste la devolución?")) await enviar("/orden/" + o.id, { accion: "devuelto" });
        }));
      return caja;
    });
    $("avisos").replaceChildren(...devoluciones, ...datos.avisos.map((a) => {
      const caja = crear("div", "k-aviso r-caja" + (a.tipo === "cuenta" ? "" : " ayuda"));
      caja.style.cssText = "border:0;";
      const tiempo = crear("span", "r-tiempo", hace(a.creadoEl));
      tiempo.dataset.desde = a.creadoEl;
      tiempo.dataset.estado = "aviso";
      if (esTarde("aviso", a.creadoEl)) caja.classList.add("r-tarde");
      if (recien.has(a.id)) caja.classList.add("r-nueva");
      const suyos = datos.ordenes.filter((o) => o.mesa === a.mesa && o.estado !== "cancelado"), nombres = [...new Set(suyos.map((o) => o.nombre).filter(Boolean))];
      const debe = suyos.filter((o) => !o.pagado).reduce((t, o) => t + o.total, 0), faltan = suyos.filter((o) => o.estado !== "entregado").length;
      const que = crear("div", "k-que"), partes = [];
      if (nombres.length) partes.push(nombres.slice(0, 3).join(", ") + (nombres.length > 3 ? " y otros" : ""));
      if (a.tipo === "cuenta") partes.push(debe ? "Por cobrar: " + pesos(debe) : "No debe nada");
      if (faltan) partes.push(faltan === 1 ? "Le falta 1 pedido por entregar" : "Le faltan " + faltan + " pedidos por entregar");
      que.append(crear("span", "k-tipo", a.tipo === "cuenta" ? "Pide la cuenta" : "Llama al mesero"), crear("b", "", a.mesa));
      if (partes.length) que.append(crear("span", "k-detalle", partes.join(". ") + "."));
      caja.append(que,
        tiempo, boton("Atendido", "", () => enviar("/aviso/" + a.id, {})));
      return caja;
    }));
    // Tablero de cifras: cuántos hay en cada columna, cuántos van tarde y cuántas mesas llaman.
    const deColumna = (estados) => datos.ordenes.filter((o) => estados.includes(o.estado) && !(o.estado === "entregado" && o.pagado));
    const lista = (c) => deColumna(c[0]), tarde = (c) => (c[3] ? 0 : lista(c).filter((o) => esTarde(o.estado, desdeCuando(o))).length);
    $("tabs").replaceChildren(...columnas.map((c, i) => {
      const b = crear("button", "k-" + c[0][0] + (tarde(c) ? " tarde" : ""), "");
      b.type = "button"; b.setAttribute("aria-pressed", String(i === abierta));
      b.append(crear("b", "", String(lista(c).length)), c[4] || c[1]);
      b.onclick = () => { abierta = i; pintar(datos); };
      return b;
    }));
    $("columnas").replaceChildren(...columnas.map((c, i) => {
      const [estados, titulo, avanzar, soloVer] = c, col = crear("section", i === abierta ? "k-abierta" : ""), h = crear("h2", "k-titulo k-" + estados[0]), n = tarde(c);
      h.append(crear("b", "", String(lista(c).length)), titulo);
      if (n) h.append(crear("em", "", n + (n === 1 ? " atrasado" : " atrasados")));
      col.append(h);
      if (!lista(c).length) col.append(crear("p", "k-vacio", "Nada por ahora"));
      col.append(...lista(c).map((o) => tarjeta(o, avanzar, soloVer)));
      return col;
    }));
    barras();
  }
  // La franja de arriba de cada pedido se llena a medida que se acaba el tiempo.
  function barras() {
    for (const i of document.querySelectorAll("[data-barra]")) {
      const p = segundos(i.dataset.barra) / (i.dataset.limite * 60);
      i.style.width = Math.min(100, p * 100) + "%";
      i.closest(".r-caja").classList.toggle("k-pronto", p >= 0.7 && p < 1);
    }
  }
  async function cargar() {
    try {
      const r = await fetch(D.base + "/datos", { headers: cabeceras });
      if (r.status === 401) errorRed = D.invalido;
      else if (!r.ok) errorRed = "El servidor tuvo un problema. Puede que falten pedidos en esta pantalla.";
      else {
        const datos = await r.json();
        const fechaServidor = Date.parse(r.headers.get("Date") || "");
        if (Number.isFinite(fechaServidor)) desfase = fechaServidor - Date.now();
        errorRed = "";
        // También suena cuando se confirma un pago o aparece una devolución, y
        // cuando un pedido llega a lo que le toca a esta pantalla (ej. "listo" al mesero).
        const clave = (x) => x.id + (x.estado && meToca(x) ? "-" + x.estado : "") + (x.pagoTx ? "-pago" : "") + (x.devolver ? "-devolver" : "");
        const ids = [...datos.ordenes, ...datos.avisos].map(clave);
        const nuevos = vistos ? [...datos.ordenes, ...datos.avisos].filter((x) => !vistos.has(clave(x))) : [];
        if (nuevos.length) {
          sonar();
          notificar(nuevos.map((x) => x.tipo ? x.mesa + (x.tipo === "cuenta" ? " pide la cuenta" : " necesita ayuda")
            : (x.estado === "listo" ? "Listo para llevar: " : "Pedido nuevo: ") + x.mesa + " (#" + x.numero + ")").join(" · "));
          recien = new Set(nuevos.map((x) => (x.tipo ? x.id : x.id + x.estado)));
        } else recien = new Set();
        vistos = new Set(ids);
        datosActuales = datos;
        const pend = datos.avisos.length + datos.ordenes.filter(meToca).length;
        document.title = (pend ? "(" + pend + ") " : "") + document.title.replace(/^\(\d+\) /, "");
        // Solo se repinta si algo cambió, para no mover botones bajo el dedo.
        const firma = JSON.stringify(datos);
        if (firma !== ultimo) { ultimo = firma; pintar(datos); }
      }
    } catch (_) {
      errorRed = "SIN CONEXIÓN: no están entrando pedidos nuevos a esta pantalla. Revisa el internet.";
    }
    pintarError();
  }
  async function ciclo() {
    await cargar();
    setTimeout(ciclo, 4000);
  }
  // Mantiene la pantalla encendida (tablets y celulares de la cocina).
  async function encenderPantalla() {
    try { if (navigator.wakeLock && !pantallaEncendida) pantallaEncendida = await navigator.wakeLock.request("screen"); } catch (_) {}
    if (pantallaEncendida) pantallaEncendida.addEventListener("release", () => { pantallaEncendida = null; });
  }
  // El navegador solo deja sonar después de un toque.
  async function activar(probar) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      await audio.resume();
      if (probar) sonar();
      $("sonido").textContent = "🔔 Sonido activado"; $("sonido").title = "Tocar para silenciar"; $("sonido").classList.add("k-activo");
      $("activar").hidden = true;
      try { localStorage.setItem("tapin-equipo-sonido", "si"); } catch (_) {}
      if (probar && window.Notification && Notification.permission === "default") Notification.requestPermission().catch(() => {});
    } catch (_) {}
    encenderPantalla();
  }
  // El mismo botón activa y silencia. Silenciado no suena ni recuerda, hasta que lo activen de nuevo.
  $("sonido").onclick = async () => {
    if (audio && audio.state === "running") {
      await audio.suspend().catch(() => {});
      $("sonido").textContent = "🔇 Silenciado, tocar para activar"; $("sonido").classList.remove("k-activo");
      try { localStorage.setItem("tapin-equipo-sonido", "no"); } catch (_) {}
    } else activar(true);
  };
  $("activar").onclick = () => activar(true);
  // Si ya lo había activado en este equipo, cualquier toque lo vuelve a encender.
  try {
    if (localStorage.getItem("tapin-equipo-sonido") === "si") {
      $("activar").firstChild.textContent = "🔔 Toca la pantalla para volver a activar los avisos con sonido";
      const una = () => { activar(false); removeEventListener("pointerdown", una, true); removeEventListener("keydown", una, true); };
      addEventListener("pointerdown", una, true);
      addEventListener("keydown", una, true);
    }
  } catch (_) {}
  document.addEventListener("visibilitychange", () => { if (!document.hidden && audio) encenderPantalla(); });
  // Cada segundo: el cronómetro de cada pedido y aviso, y el rojo si ya va tarde.
  setInterval(() => {
    for (const el of document.querySelectorAll("[data-desde]")) {
      el.textContent = hace(el.dataset.desde);
      const caja = el.closest(".r-caja");
      if (caja && el.dataset.estado && esTarde(el.dataset.estado, el.dataset.desde)) caja.classList.add("r-tarde");
    }
    barras();
    for (const el of document.querySelectorAll("[data-total]")) el.textContent = "Pidió hace " + haceMin(el.dataset.total);
  }, 1000);
  // Cada 30 s: si algo lleva rato esperando, vuelve a sonar.
  setInterval(() => {
    const d = datosActuales;
    if (audio && d && (d.avisos.some((a) => minutos(a.creadoEl) >= 2) || d.ordenes.some((o) => meToca(o) && minutos(desdeCuando(o)) >= 2))) sonar();
  }, 30000);
  ciclo();
}

// Lee un precio en COP. Uno o dos decimales son miles abreviados, como se
// escriben en los menús: "75.5" = 75500. Devuelve null si no es un precio.
function leerPrecioCOP(v) {
  if (typeof v !== "string") return null;
  const n = v.replace(/cop|pesos|\$|\s/gi, "");
  let valor = null;
  if (/^\d{1,3}[.,]\d{1,2}$/.test(n)) {
    const [miles, resto] = n.split(/[.,]/);
    valor = Number(miles + resto.padEnd(3, "0"));
  } else {
    const entero = n.replace(/[.,]00$/, "");
    if (/^(\d{1,3}([.,]\d{3})+|\d{1,8})$/.test(entero)) valor = Number(entero.replace(/[.,]/g, ""));
  }
  return valor !== null && valor <= 10000000 ? valor : null;
}

// Convierte un menú pegado en productos. Nunca adivina un precio: si no está
// claro, lo deja vacío (null) con un aviso para que lo revise una persona.
function leerMenuPegado(entrada) {
  const MINIMO = 1000; // "8" puede ser miles o una cantidad; "350", mililitros
  const limpio = (v) => String(v == null ? "" : v).replace(/\s+/g, " ").trim();
  const sinTilde = (v) => limpio(v).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  function aPrecio(v) {
    const valor = leerPrecioCOP(limpio(v));
    return valor !== null && valor >= MINIMO ? valor : null;
  }
  // "75.5" se lee como $75.500, pero se dice: también podría ser un tamaño.
  function notaDe(v, precio) {
    const corto = limpio(v).replace(/cop|pesos|\$|\s/gi, "");
    return precio !== null && /^\d{1,3}[.,]\d{1,2}$/.test(corto) ? "Leímos " + corto + " como $" + precio.toLocaleString("es-CO") : "";
  }
  const productos = [];
  let categoria = "Menú";
  let columnas = null;
  function agregar(cat, nombre, descripcion, precio, aviso, nota) {
    productos.push({
      categoria: limpio(cat).slice(0, 40) || categoria, nombre: limpio(nombre).slice(0, 80),
      descripcion: limpio(descripcion).slice(0, 200), precio, aviso: aviso || "", nota: nota || "",
    });
  }

  for (const original of String(entrada).split(/\r?\n/)) {
    if (!original.trim()) continue;

    // Filas copiadas de Excel: columnas separadas por tabulaciones.
    const celdas = original.split("\t").map(limpio);
    if (celdas.filter(Boolean).length > 1) {
      const titulos = celdas.map(sinTilde);
      if (titulos.some((x) => x === "precio" || x === "valor")) {
        const buscar = (...nombres) => titulos.findIndex((x) => nombres.includes(x));
        columnas = {
          categoria: buscar("categoria", "seccion"), nombre: buscar("nombre", "producto", "plato"),
          descripcion: buscar("descripcion", "detalle", "ingredientes"), precio: buscar("precio", "valor"),
        };
        if (columnas.nombre < 0) columnas = null;
        continue;
      }
      let cat, nombre, descripcion, celdaPrecio;
      if (columnas) {
        const celda = (c) => (columnas[c] < 0 ? "" : celdas[columnas[c]] || "");
        [cat, nombre, descripcion, celdaPrecio] = ["categoria", "nombre", "descripcion", "precio"].map(celda);
      } else {
        while (celdas.length && !celdas[celdas.length - 1]) celdas.pop();
        let i = celdas.findIndex((c, k) => k > 0 && aPrecio(c) !== null);
        if (i < 0) i = celdas.length - 1;
        const antes = celdas.slice(0, i);
        celdaPrecio = celdas[i];
        if (antes.length === 1) antes.unshift("");
        [cat, nombre] = antes;
        descripcion = [...antes.slice(2), ...celdas.slice(i + 1)].filter(Boolean).join(" ");
      }
      if (cat) categoria = cat.slice(0, 40);
      const precio = aPrecio(celdaPrecio);
      agregar(cat, nombre, descripcion, precio, precio === null ? "Revisa el precio" : "", notaDe(celdaPrecio, precio));
      continue;
    }

    const linea = limpio(original).replace(/^[•·*\-–—]+\s*/, "");
    if (!linea) continue;
    // Un PDF puede copiarse todo en una línea. No se analiza (sería muy lento)
    // ni se recorta en silencio: se pide separarla.
    if (linea.length > 300) {
      agregar("", linea, "", null, "Esta línea es muy larga: sepárala en un producto por línea y vuelve a revisar");
      continue;
    }
    const r = linea.match(/^(.*?)[\s.:·…\-–—|]*\$?\s*(\d{1,3}(?:[.,]\d{3})+(?:[.,]00)?|\d+(?:[.,]\d{1,2})?)\s*(?:cop|pesos)?$/i);
    if (r && limpio(r[1])) {
      const varios = /\d{1,3}[.,]\d{3}|\$|\d{4,}/.test(r[1]);
      const precio = varios ? null : aPrecio(r[2]);
      const partes = r[1].match(/^(.+?)(?:\s+[-–—|]\s+|:\s+)(.+)$/);
      agregar("", varios || !partes ? r[1] : partes[1], varios || !partes ? "" : partes[2], precio,
        varios ? "Parece tener varios precios: crea un producto por cada uno" : precio === null ? "Revisa el precio" : "", notaDe(r[2], precio));
      continue;
    }
    // Números sueltos ("8 mil", "12k", "20.000 / 35.000 grande"): no es una categoría.
    if (/\$|\d{1,3}[.,]\d{3}|\d\s*(k|mil)\b/i.test(linea)) {
      agregar("", linea, "", null, "Revisa el nombre y el precio");
      continue;
    }
    // Sin precio: una frase larga o en minúscula describe el producto anterior;
    // lo demás es el título de una categoría.
    const anterior = productos[productos.length - 1];
    if (anterior && !anterior.descripcion && (linea.length > 40 || /^[a-záéíóúñ(]/.test(linea) || /\.$/.test(linea))) {
      anterior.descripcion = linea.slice(0, 200);
    } else {
      categoria = limpio(linea.replace(/[:\s]+$/, "")).slice(0, 40);
    }
  }
  return productos;
}

// Mesas en vivo, en el panel del dueño. Consulta cada 5 s (pausa si la pestaña
// no se ve), pinta una tarjeta por mesa y abre una hoja con sus pedidos.
function clienteEnVivo(D) {
  const $ = (id) => document.getElementById(id);
  const pesos = (n) => "$" + Number(n || 0).toLocaleString("es-CO");
  const crear = (tag, clase, texto) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (texto != null) el.textContent = texto;
    return el;
  };
  const ETIQUETA = {
    ayuda: "Necesita ayuda", cuenta: "Pide la cuenta", nuevo: "Pedido nuevo", preparando: "En preparación",
    comiendo: "Comiendo", pagada: "Pagada", libre: "Libre",
  };
  const etiqueta = (t) => (t.estado === "listo" ? (datos && datos.entrega === "recoger" ? "Listo: que lo recojan" : "Listo para llevar") : ETIQUETA[t.estado]);
  // Minutos de espera a partir de los cuales el tiempo se resalta.
  const UMBRAL = { ayuda: 3, cuenta: 3, listo: 5, nuevo: 5, preparando: 20 };
  let datos = null, firma = "", desfase = 0, abierta = null, timer = null, falloRed = false, vistos = null, audio = null;

  const minutos = (iso) => Math.max(0, Math.floor((Date.now() + desfase - Date.parse(iso)) / 60000));
  const hace = (iso) => {
    if (!iso) return "";
    const m = minutos(iso);
    return m < 1 ? "ahora" : m < 60 ? "hace " + m + " min" : "hace " + Math.floor(m / 60) + " h " + (m % 60) + " min";
  };
  function sonar() {
    if (!audio || audio.state !== "running") return;
    [0, 0.25].forEach((t) => {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = 880; g.gain.value = 0.25;
      o.connect(g); g.connect(audio.destination);
      o.start(audio.currentTime + t); o.stop(audio.currentTime + t + 0.15);
    });
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  }

  // Lo que está pasando ahora, con un texto corto para avisar.
  function novedades(d) {
    const lista = d.alertas.map((a) => ({ id: a.avisoId || a.ordenId, texto: a.tipo === "devolver" ? "Hay un pago por devolver"
      : a.mesa + (a.tipo === "cuenta" ? " pide la cuenta" : " necesita ayuda") }));
    for (const m of d.mesas) for (const o of m.ordenes) lista.push({ id: o.id, texto: "Pedido nuevo en " + m.nombre });
    for (const o of d.sinMesa) lista.push({ id: o.id, texto: "Pedido nuevo #" + o.numero });
    return lista;
  }
  // Avisa en el celular o computador aunque esté en otra pestaña (si el dueño lo permitió).
  function notificar(texto) {
    try {
      if (window.Notification && Notification.permission === "granted" && (document.hidden || !D.visible())) {
        new Notification(D.titulo, { body: texto, tag: "tapin-vivo", renotify: true });
      }
    } catch (_) {}
  }
  // Cuántas cosas esperan a alguien: avisos y pedidos que nadie ha empezado.
  function pendientes(d) {
    return d.alertas.length + d.mesas.reduce((n, m) => n + m.ordenes.filter((o) => o.estado === "nuevo").length, 0)
      + d.sinMesa.filter((o) => o.estado === "nuevo").length;
  }

  async function cargar() {
    clearTimeout(timer);
    // Sigue revisando aunque esté en otra sección o pestaña: así el sonido y
    // los avisos llegan igual. Solo revisa más despacio.
    const atras = document.hidden || !D.visible();
    try {
      const r = await fetch(D.vivo, { headers: { Accept: "application/json" }, cache: "no-store" });
      if (r.status === 401) return aviso("Tu acceso venció. Vuelve a entrar desde tu panel de Tapin.");
      if (!r.ok) throw new Error();
      const d = await r.json();
      desfase = Date.parse(d.ahora) - Date.now();
      falloRed = false;
      // Suena si llegó un aviso o un pedido que no habíamos visto (nunca en la primera carga).
      const lista = novedades(d);
      const ids = new Set(lista.map((x) => x.id));
      const nuevas = vistos ? lista.filter((x) => x.id && !vistos.has(x.id)) : [];
      if (nuevas.length) { sonar(); notificar(nuevas.map((x) => x.texto).join(" · ")); }
      vistos = ids;
      const nueva = JSON.stringify(d, (k, v) => (k === "ahora" ? undefined : v));
      datos = d;
      if (nueva !== firma) { firma = nueva; pintar(); }
      else pintarTiempos();
      $("v-act").textContent = "Actualizado " + new Date().toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      $("v-red").hidden = true;
      timer = setTimeout(cargar, atras ? 15000 : 5000);
    } catch (_) {
      falloRed = true;
      $("v-red").hidden = false;
      timer = setTimeout(cargar, 15000);
    }
  }
  // Recordatorio: si algo lleva rato sin atender, vuelve a sonar cada 30 s.
  function recordar() {
    if (!audio || !datos) return;
    const tarde = datos.alertas.some((a) => a.tipo !== "devolver" && minutos(a.desde) >= 2)
      || datos.mesas.some((m) => m.ordenes.some((o) => o.estado === "nuevo" && minutos(o.creadaEl) >= 3));
    if (tarde) sonar();
  }
  function aviso(msg) {
    $("v-red").textContent = msg;
    $("v-red").hidden = false;
  }

  function pintar() {
    const d = datos;
    // Cifras
    const cifra = (num, txt) => { const c = crear("div", "v-cifra"); c.append(crear("b", "", num), crear("span", "", txt)); return c; };
    $("v-cifras").replaceChildren(
      cifra(d.resumen.mesasOcupadas + " de " + d.resumen.mesasTotal, "mesas ocupadas"),
      cifra(String(d.resumen.enCocina), d.resumen.enCocina === 1 ? "pedido en cocina" : "pedidos en cocina"),
      cifra(pesos(d.resumen.porCobrar), "por cobrar"),
      cifra(pesos(d.resumen.ventasHoy), "ventas de hoy"));
    // Estado de la atención
    const banner = $("v-banner");
    banner.replaceChildren();
    if (d.atencion !== "abierto") {
      const b = crear("div", "v-banner");
      b.append(crear("span", "", d.atencion === "cerrado" ? "Tu menú está cerrado: nadie puede pedir." : "Tus clientes ven el menú, pero no pueden pedir."));
      const a = crear("a", "r-btn", "Abrir la atención");
      a.href = "#atencion";
      b.append(a);
      banner.append(b);
    }
    // Alertas
    const alertas = d.alertas.map((a) => {
      const fila = crear("div", "v-alerta-fila");
      const b = crear("button", "v-alerta " + a.tipo);
      b.type = "button";
      const txt = a.tipo === "devolver" ? "Devuelve " + pesos(a.monto) + " a " + a.nombre + " (#" + a.numero + ")"
        : a.mesa + (a.tipo === "cuenta" ? " pide la cuenta" : " necesita ayuda");
      const t = crear("span", "v-alerta-t", hace(a.desde));
      t.dataset.desde = a.desde;
      if (minutos(a.desde) >= 3) t.classList.add("tarde");
      b.append(crear("b", "", txt), t);
      b.onclick = () => (a.codigo ? abrir(a.codigo) : null);
      fila.append(b);
      // Atender sin abrir la mesa: un toque y listo.
      if (a.avisoId) fila.append(boton("Atendido", "v-atendido", () => enviar("/aviso/" + encodeURIComponent(a.avisoId), {})));
      return fila;
    });
    $("v-alertas").replaceChildren(...alertas);
    const n = pendientes(d);
    document.title = (n ? "(" + n + ") " : "") + D.titulo;
    // Mesas
    const grid = $("v-grid");
    if (!d.mesas.length) {
      const vacio = crear("div", "r-caja v-vacio");
      vacio.append(crear("p", "", "Todavía no tienes mesas. Créalas para ver aquí quién pidió y qué falta cobrar."));
      const a = crear("a", "r-btn", "Crear mis mesas");
      a.href = "#mesas";
      vacio.append(a);
      grid.replaceChildren(vacio);
    } else {
      grid.replaceChildren(...d.mesas.map((t) => {
        const c = crear("button", "v-mesa " + t.estado);
        c.type = "button";
        c.setAttribute("aria-label", t.nombre + ": " + etiqueta(t));
        c.append(crear("span", "v-nombre", t.nombre), crear("span", "v-estado", etiqueta(t)));
        if (t.desde && t.estado !== "libre") {
          const h = crear("span", "v-hace", hace(t.desde));
          h.dataset.desde = t.desde;
          if (UMBRAL[t.estado] && minutos(t.desde) >= UMBRAL[t.estado]) h.classList.add("tarde");
          c.append(h);
        }
        if (t.clientes.length) c.append(crear("span", "v-quien", t.clientes.slice(0, 2).join(", ") + (t.clientes.length > 2 ? " +" + (t.clientes.length - 2) : "")));
        if (t.productos) c.append(crear("span", "v-linea", t.productos + (t.productos === 1 ? " producto" : " productos") + (t.porCobrar === t.total ? "" : " · " + pesos(t.total))));
        if (t.porCobrar) c.append(crear("span", "v-cobrar", "Por cobrar " + pesos(t.porCobrar)));
        if (t.marcas.length) {
          const m = crear("span", "v-marcas");
          for (const x of t.marcas) m.append(crear("i", "", x));
          c.append(m);
        }
        c.onclick = () => abrir(t.codigo);
        return c;
      }));
      if (d.mesas.every((t) => t.estado === "libre")) {
        grid.append(crear("p", "r-suave v-todas", "Todas las mesas están libres. Cuando alguien pida, aparece aquí."));
      }
    }
    // Pedidos sin mesa (mesa borrada, etc.)
    const sin = $("v-sinmesa");
    sin.replaceChildren();
    if (d.sinMesa.length) {
      sin.append(crear("h3", "p-sub", "Pedidos sin mesa"));
      for (const o of d.sinMesa) sin.append(pedido(o));
    }
    if (abierta) pintarHoja();
  }
  function pintarTiempos() {
    for (const el of document.querySelectorAll("#en-vivo [data-desde]")) el.textContent = hace(el.dataset.desde);
  }

  // ---------- Hoja de una mesa ----------
  async function enviar(ruta, cuerpo) {
    $("v-hoja-error").hidden = true;
    try {
      const r = await fetch(D.base + ruta + D.q, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) });
      if (!r.ok) {
        let msg = "No se pudo guardar el cambio.";
        try { msg = (await r.json()).error || msg; } catch (_) {}
        $("v-hoja-error").textContent = msg;
        $("v-hoja-error").hidden = false;
      }
    } catch (_) {
      $("v-hoja-error").textContent = "No se guardó el cambio: no hay conexión.";
      $("v-hoja-error").hidden = false;
    }
    await cargar();
  }
  function boton(txt, clase, alTocar) {
    const b = crear("button", "r-btn " + clase, txt);
    b.type = "button";
    b.onclick = async () => { b.disabled = true; await alTocar(); b.disabled = false; };
    return b;
  }
  const AVANZAR = { nuevo: "Empezar a preparar", preparando: "Marcar listo", listo: "Marcar entregado" };
  function pedido(o) {
    const caja = crear("div", "r-caja v-pedido");
    const hora = new Date(o.creadaEl).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" });
    const f = crear("div", "r-fila");
    f.append(crear("b", "", "#" + o.numero + " · " + (o.nombre || "Cliente")), crear("span", "r-suave", hora));
    caja.append(f);
    if (o.elegida) caja.append(crear("div", "r-suave", "Mesa elegida por el cliente"));
    const pasos = crear("ol", "v-pasos");
    ["nuevo", "preparando", "listo", "entregado"].forEach((e, i, arr) => {
      const li = crear("li", arr.indexOf(o.estado) >= i ? "hecho" : "", ["Nuevo", "Preparando", "Listo", "Entregado"][i]);
      if (o.estado === e) li.setAttribute("aria-current", "step");
      pasos.append(li);
    });
    if (o.estado === "cancelado") caja.append(crear("b", "v-cancelado", "Cancelado"));
    else caja.append(pasos);
    for (const i of o.items) {
      caja.append(crear("div", "r-item", i.cantidad + " × " + i.nombre));
      if (i.nota) caja.append(crear("div", "r-nota", i.nota));
    }
    caja.append(crear("b", "", pesos(o.total) + (o.propina ? " (incluye propina " + pesos(o.propina) + ")" : "") + " · " + (o.pagado ? (o.pagoTx ? "Pagado en línea" : o.pagoCuenta ? "Pagado (cuenta por partes)" : "Pagado")
      : o.pagoAnulado ? "SIN PAGAR: el pago se anuló"
        : o.pagoEstado === "iniciado" ? "Sin pagar: esperando a " + o.pagoCon
          : o.cuenta ? "Sin pagar (cuenta por partes)"
            : "Sin pagar (" + o.pago + ")")));
    const porComprobar = !o.pagado && ["Enlace de pago", "Transferencia"].includes(o.pago);
    if (porComprobar) caja.append(crear("div", "r-nota", "Comprueba el pago en la cuenta del negocio. No te guíes solo por el comprobante."));
    if (o.pagoPrueba) caja.append(crear("div", "r-nota", "PAGO DE PRUEBA: no es dinero real"));
    if (o.cuenta && !o.pagado && o.estado !== "cancelado") {
      // Cuenta por partes: cómo va, y cobrar en el restaurante las partes que falten.
      const c = o.cuenta;
      const nota = crear("div", "r-nota");
      nota.append(crear("div", "", "🧾 Cuenta por partes" + (c.pedidos.length > 1 ? " (pedidos #" + c.pedidos.join(", #") + ")" : "")
        + ": " + c.pagadas + " de " + c.n + " pagadas · faltan " + pesos(c.falta)));
      if (c.principal) {
        const partes = crear("div", "r-acciones");
        for (const p of c.partes) {
          if (p.pagado) continue;
          partes.append(boton("Cobrar parte " + p.k + " · " + pesos(p.total), "claro", async () => {
            const ojo = p.pagoEstado === "iniciado" ? " Ojo: esa persona empezó a pagar en línea con " + p.pagoCon + ". Revisa tu cuenta antes." : "";
            if (confirm("¿Ya cobraste la parte " + p.k + " de " + p.n + " (" + pesos(p.total) + ") en efectivo o con datáfono?" + ojo)) await enviar("/orden/" + encodeURIComponent(p.id), { accion: "pagar" });
          }));
        }
        nota.append(partes);
      }
      caja.append(nota);
    }
    const acc = crear("div", "r-acciones");
    const ruta = "/orden/" + encodeURIComponent(o.id);
    const faltaPago = o.cobro === "antes" && !o.pagado;
    if (AVANZAR[o.estado] && !faltaPago) acc.append(boton(AVANZAR[o.estado], "", () => enviar(ruta, { accion: "avanzar", desde: o.estado })));
    if (!o.pagado && o.estado !== "cancelado" && !(o.cuenta && o.cuenta.tocada)) {
      acc.append(boton("Marcar pagado", faltaPago ? "" : "claro", async () => {
        if (o.pagoEstado === "iniciado" && !confirm("El cliente empezó un pago en línea. Revisa tu cuenta de " + o.pagoCon + " antes de cobrarle. ¿Marcar como pagado?")) return;
        if (porComprobar && !confirm("¿Ya comprobaste en la cuenta que llegaron " + pesos(o.total) + " del pedido #" + o.numero + "?")) return;
        if (o.cuenta && !confirm("El cliente dividió la cuenta para pagar desde los celulares. Si cobras este pedido aquí, esa división se deshace. ¿Seguir?")) return;
        await enviar(ruta, { accion: "pagar" });
      }));
    }
    if (AVANZAR[o.estado]) {
      acc.append(boton("Cancelar", "rojo", async () => {
        const p = "¿Cancelar el pedido #" + o.numero + "?" + (o.pagado ? " Ya está pagado: tienes que devolver el dinero." : porComprobar ? " Revisa si ya pagó. Si pagó, tienes que devolver el dinero." : "");
        if (confirm(p)) await enviar(ruta, { accion: "cancelar", desde: o.estado });
      }));
    }
    if (o.estado === "entregado" && !o.pagado && o.pagoEstado !== "iniciado") {
      acc.append(boton("Se fue sin pagar", "rojo", async () => {
        if (confirm("¿El cliente del pedido #" + o.numero + " se fue sin pagar " + pesos(o.total) + "? Se cierra el pedido, no cuenta como venta y queda anotado.")) {
          await enviar(ruta, { accion: "sinpagar" });
        }
      }));
    }
    if (o.devolver) {
      caja.append(crear("div", "r-nota", "Devuelve " + pesos(o.devolver) + " en tu cuenta de " + (o.devolverEn || "pagos") + "."));
      acc.append(boton("Ya lo devolví", "claro", async () => {
        if (confirm("Tapin no devuelve el dinero. ¿Ya hiciste la devolución?")) await enviar(ruta, { accion: "devuelto" });
      }));
    }
    caja.append(acc);
    return caja;
  }
  function abrir(codigo) {
    abierta = codigo;
    pintarHoja();
    const h = $("v-hoja");
    if (!h.open) { h.showModal ? h.showModal() : h.setAttribute("open", ""); }
    $("v-hoja-titulo").focus();
  }
  function cerrar() {
    abierta = null;
    const h = $("v-hoja");
    if (h.open) (h.close ? h.close() : h.removeAttribute("open"));
  }
  function pintarHoja() {
    const t = datos && datos.mesas.find((m) => m.codigo === abierta);
    if (!t) return cerrar();
    const cont = $("v-hoja-cont");
    const scroll = $("v-hoja").scrollTop;
    $("v-hoja-titulo").textContent = t.nombre;
    $("v-hoja-estado").textContent = etiqueta(t) + (t.desde && t.estado !== "libre" ? " · " + hace(t.desde) : "");
    $("v-hoja-estado").className = "v-chip " + t.estado;
    const partes = [];
    for (const a of t.avisos) {
      const c = crear("div", "r-caja v-aviso " + a.tipo);
      const txt = crear("b", "", (a.tipo === "cuenta" ? "Pide la cuenta" : "Necesita ayuda") + " · " + hace(a.creadoEl));
      c.append(txt, boton("Ya lo atendimos", "", () => enviar("/aviso/" + encodeURIComponent(a.id), {})));
      partes.push(c);
    }
    if (t.liberable) {
      const lib = crear("div", "v-pie");
      lib.append(crear("span", "", t.estado === "pagada" ? "Ya pagaron. Cuando se vayan, libera la mesa." : "Todo pagado y entregado. Cuando se vayan, libera la mesa."),
        boton("Liberar mesa", "", () => enviar("/mesa/" + encodeURIComponent(t.codigo) + "/liberar", {})));
      partes.push(lib);
    } else if (!t.ordenes.length) partes.push(crear("p", "r-suave", "Esta mesa no tiene pedidos abiertos."));
    for (const o of t.ordenes) partes.push(pedido(o));
    const pendientes = t.ordenes.filter((o) => !o.pagado && !o.pagoPrueba && o.estado !== "cancelado");
    if (t.porCobrar && pendientes.length > 1) {
      const pie = crear("div", "v-pie");
      pie.append(crear("b", "", "Por cobrar en esta mesa: " + pesos(t.porCobrar)), boton("Marcar todo pagado", "", async () => {
        if (!confirm("¿Ya cobraste " + pesos(t.porCobrar) + " de " + t.nombre + "? Se marcarán " + pendientes.length + " pedidos como pagados.")) return;
        for (const o of pendientes) await enviar("/orden/" + encodeURIComponent(o.id), { accion: "pagar" });
      }));
      partes.push(pie);
    }
    cont.replaceChildren(...partes);
    $("v-hoja").scrollTop = scroll;
  }

  $("v-hoja-cerrar").onclick = cerrar;
  $("v-hoja").addEventListener("close", () => { abierta = null; });
  $("v-hoja").addEventListener("click", (ev) => { if (ev.target === $("v-hoja")) cerrar(); });
  // El navegador solo deja sonar después de un toque. Si ya lo había activado
  // antes, cualquier toque en la página lo vuelve a encender.
  async function activarSonido(probar) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      await audio.resume();
      if (probar) sonar();
      $("v-sonido").textContent = "🔔 Sonido activado · tocar para silenciar";
      $("v-sonido").classList.remove("v-atencion");
      try { localStorage.setItem("tapin-vivo-sonido", "si"); } catch (_) {}
      if (probar && window.Notification && Notification.permission === "default") Notification.requestPermission().catch(() => {});
    } catch (_) {}
  }
  // El mismo botón activa y silencia.
  $("v-sonido").onclick = async () => {
    if (audio && audio.state === "running") {
      await audio.suspend().catch(() => {});
      $("v-sonido").textContent = "🔇 Silenciado: tocar para activar";
      try { localStorage.setItem("tapin-vivo-sonido", "no"); } catch (_) {}
    } else activarSonido(true);
  };
  let recordado = false;
  try { recordado = localStorage.getItem("tapin-vivo-sonido") === "si"; } catch (_) {}
  $("v-sonido").textContent = recordado ? "Toca la pantalla para activar el sonido" : "Avisarme con sonido";
  $("v-sonido").classList.add("v-atencion");
  if (recordado) {
    const una = () => { activarSonido(false); removeEventListener("pointerdown", una, true); removeEventListener("keydown", una, true); };
    addEventListener("pointerdown", una, true);
    addEventListener("keydown", una, true);
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) cargar(); });
  setInterval(pintarTiempos, 30000);
  setInterval(recordar, 30000);
  D.recargar = cargar;
  cargar();
}

function clientePanel(D) {
  const $ = (id) => document.getElementById(id);
  const secciones = [...document.querySelectorAll("[data-seccion]")];
  // Lo que se configura una vez va dentro de "Ajustes del servicio".
  const DE_AJUSTES = ["atencion", "mesas", "pagos", "facturacion", "cocina"];
  for (const id of DE_AJUSTES) {
    const s = document.getElementById(id);
    if (s && !s.querySelector(".p-volver")) s.insertAdjacentHTML("afterbegin", '<a class="p-volver" href="#ajustes">← Ajustes del servicio</a>');
  }
  function mostrarSeccion(mover) {
    const pedida = location.hash.slice(1);
    const actual = secciones.some((s) => s.id === pedida) ? pedida : D.inicial;
    for (const s of secciones) s.hidden = s.id !== actual;
    const marcada = DE_AJUSTES.includes(actual) ? "ajustes" : actual;
    for (const a of document.querySelectorAll(".p-nav a, .sidebar-nav a[href^='#']")) {
      const es = a.hash === "#" + marcada;
      if (es) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
      if (es && a.parentElement.matches(".p-nav")) a.parentElement.scrollLeft = a.offsetLeft - (a.parentElement.clientWidth - a.offsetWidth) / 2; // en el celular se desliza
      if (a.closest(".sidebar-nav") && a.classList.contains("sb-sub")) a.classList.toggle("activo", es);
    }
    // Barra: en el celular, "Pedidos" o "Ajustes" quedan marcados según el grupo;
    // en el computador solo se ve en blanco la sección abierta.
    const vivo = document.querySelector(".sidebar-nav [data-sb='en-vivo']");
    const aj = document.querySelector(".sidebar-nav [data-sb='ajustes']");
    if (vivo) { vivo.classList.toggle("activo", marcada !== "ajustes"); vivo.classList.toggle("aqui", actual === "en-vivo"); }
    if (aj) { aj.classList.toggle("activo", marcada === "ajustes"); aj.classList.toggle("aqui", marcada === "ajustes"); }
    // El título grande solo en "en vivo"; en las demás, el título es el de la sección.
    const titulo = document.querySelector(".content > .titulo-pagina"), sub = document.querySelector(".content > .subtitulo");
    if (titulo) titulo.hidden = actual !== "en-vivo";
    if (sub) sub.hidden = actual !== "en-vivo";
    const ceja = document.querySelector(".content > .eyebrow");
    if (ceja) ceja.hidden = actual !== "en-vivo";
    if (mover && pedida === actual) {
      const nav = document.querySelector(".p-nav");
      (nav && nav.offsetParent ? nav : document.getElementById(actual)).scrollIntoView({ block: "start" });
    }
    if (D.alCambiar) D.alCambiar(actual);
  }
  addEventListener("hashchange", () => mostrarSeccion(true));
  mostrarSeccion(true);
  // Recuerda las categorías abiertas, para seguir ahí después de guardar.
  const CLAVE = "tapin-categorias:" + location.pathname;
  let abiertas = [];
  try { abiertas = JSON.parse(sessionStorage.getItem(CLAVE)) || []; } catch (_) {}
  const grupos = [...document.querySelectorAll("[data-recordar]")];
  for (const g of grupos) {
    g.open = abiertas.includes(g.dataset.recordar);
    g.addEventListener("toggle", () => {
      try { sessionStorage.setItem(CLAVE, JSON.stringify(grupos.filter((x) => x.open).map((x) => x.dataset.recordar))); } catch (_) {}
    });
  }
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const clave = (p) => (p.categoria.trim() + "\n" + p.nombre.trim()).toLowerCase();
  const actuales = new Map(D.actuales.map((p) => [clave(p), p]));
  for (const campo of document.querySelectorAll("[data-precio]")) {
    const ver = campo.closest("form").querySelector("[data-precio-ver]");
    const mostrar = () => {
      const valor = leerPrecioCOP(campo.value);
      ver.textContent = !campo.value.trim() ? "" : valor === null ? "Escribe un precio válido" : "Tus clientes verán: $" + valor.toLocaleString("es-CO");
      campo.setCustomValidity(campo.value.trim() && valor === null ? "Escribe un precio válido" : "");
    };
    campo.oninput = mostrar;
    mostrar();
  }
  const error = (msg) => { $("imp-error").textContent = msg || ""; $("imp-error").hidden = !msg; };
  let filas = [];

  function revisar() {
    const veces = new Map();
    for (const f of filas) veces.set(clave(f.p), (veces.get(clave(f.p)) || 0) + 1);
    let pendientes = 0;
    for (const { p, caja, nota, ok } of filas) {
      let problema = "";
      if (!p.nombre.trim() || !p.categoria.trim()) problema = "Falta el nombre o la categoría";
      else if (leerPrecioCOP(p.precio) === null) problema = p.aviso || "Escribe un precio válido";
      else if (veces.get(clave(p)) > 1) problema = "Está repetido";
      else if (p.aviso) problema = p.aviso; // la lectura automática no estaba segura
      ok.hidden = !(p.aviso && problema === p.aviso && leerPrecioCOP(p.precio) !== null);
      const actual = actuales.get(clave(p));
      const precio = leerPrecioCOP(p.precio);
      nota.textContent = problema || (!actual ? "Nuevo: $" + precio.toLocaleString("es-CO")
        : actual.precio === precio ? "Ya existe con el mismo precio"
          : "Actualiza el precio: $" + actual.precio.toLocaleString("es-CO") + " → $" + precio.toLocaleString("es-CO")) + (p.nota ? ". " + p.nota : "");
      caja.classList.toggle("revisar", !!problema);
      if (problema) pendientes++;
    }
    $("imp-resumen").textContent = filas.length + (filas.length === 1 ? " producto" : " productos")
      + (pendientes ? " · " + pendientes + " por revisar" : " · Todo listo");
    $("imp-guardar").disabled = !filas.length || pendientes > 0 || filas.length > D.maximo;
    error(filas.length > D.maximo ? "Puedes guardar hasta " + D.maximo + " productos a la vez. Quita algunos y súbelos después." : "");
  }
  function agregarFila(producto) {
    const p = { ...producto, precio: producto.precio === null ? "" : String(producto.precio) };
    const caja = crear("div", "imp-fila");
    const ok = crear("button", "r-btn", "Está bien");
    ok.type = "button";
    ok.hidden = true;
    const fila = { p, caja, ok, nota: crear("span", "r-nota-imp") };
    ok.onclick = () => { p.aviso = ""; revisar(); };
    const cabeza = crear("div", "r-fila");
    const quitar = crear("button", "r-btn claro", "Quitar");
    quitar.type = "button";
    quitar.onclick = () => {
      filas = filas.filter((x) => x !== fila);
      caja.remove();
      revisar();
    };
    cabeza.append(fila.nota, ok, quitar);
    caja.append(cabeza);
    if (p.fotoDatos) {
      // Foto del plato que venía en el menú: se ve aquí y se guarda con el producto.
      const marco = crear("div", "imp-foto");
      const img = crear("img");
      img.src = "data:image/jpeg;base64," + p.fotoDatos;
      img.alt = "Foto que venía en tu menú";
      const sinFoto = crear("button", "r-btn claro", "Quitar foto");
      sinFoto.type = "button";
      sinFoto.onclick = () => { p.fotoDatos = ""; marco.remove(); revisar(); };
      marco.append(img, crear("span", "r-suave", "Foto de tu menú"), sinFoto);
      caja.append(marco);
    }
    for (const [campo, titulo, maximo] of [["nombre", "Nombre", 80], ["precio", "Precio en COP (75.5 = $75.500)", 14], ["categoria", "Categoría", 40], ["descripcion", "Descripción", 200]]) {
      const etiqueta = crear("label", "", titulo);
      const entrada = crear("input", "r-campo");
      entrada.maxLength = maximo;
      entrada.value = p[campo];
      if (campo === "precio") entrada.inputMode = "decimal";
      entrada.oninput = () => {
        p[campo] = entrada.value.trim();
        if (campo === "precio" || campo === "nombre") { p.nota = ""; p.aviso = ""; } // ya lo corrigió una persona
        revisar();
      };
      etiqueta.append(entrada);
      caja.append(etiqueta);
    }
    filas.push(fila);
    $("imp-filas").append(caja);
  }
  let fotosSeccion = []; // [{ categoria, datos }] fotos de secciones que venían en el menú
  function mostrarSecciones() {
    let caja = $("imp-secciones");
    if (!caja) {
      caja = crear("div", "imp-secciones");
      caja.id = "imp-secciones";
      $("imp-filas").before(caja);
    }
    caja.replaceChildren();
    if (!fotosSeccion.length) return;
    caja.append(crear("p", "", "Fotos de secciones que venían en tu menú (salen arriba de cada sección):"));
    for (const f of fotosSeccion) {
      const marco = crear("div", "imp-foto");
      const img = crear("img");
      img.src = "data:image/jpeg;base64," + f.datos;
      img.alt = "Foto de la sección " + f.categoria;
      const sinFoto = crear("button", "r-btn claro", "Quitar");
      sinFoto.type = "button";
      sinFoto.onclick = () => { fotosSeccion = fotosSeccion.filter((x) => x !== f); mostrarSecciones(); };
      marco.append(img, crear("b", "", f.categoria), sinFoto);
      caja.append(marco);
    }
  }
  function mostrarLista(productos, secciones) {
    filas = [];
    fotosSeccion = secciones || [];
    mostrarSecciones();
    $("imp-filas").replaceChildren();
    productos.forEach(agregarFila);
    $("imp-revision").hidden = false;
    revisar();
    $("imp-resumen").focus();
  }
  $("imp-leer").onclick = () => {
    const productos = leerMenuPegado($("imp-texto").value);
    if (!productos.length) return error("No encontramos productos. Pon cada producto con su precio en una línea.");
    mostrarLista(productos);
  };

  // ---- Fotos, PDF o Word del menú ----
  const estado = (msg, tipo) => {
    const caja = $("imp-estado");
    caja.textContent = msg || "";
    caja.hidden = !msg;
    caja.className = "imp-estado" + (tipo ? " " + tipo : "");
  };
  const leerComo = (archivo, modo) => new Promise((ok, mal) => {
    const lector = new FileReader();
    lector.onload = () => ok(lector.result);
    lector.onerror = () => mal(new Error("leer"));
    if (modo === "url") lector.readAsDataURL(archivo); else lector.readAsArrayBuffer(archivo);
  });
  // Las fotos del celular pesan mucho: se achican a JPEG (lado mayor 2000 px) antes de enviarlas.
  async function prepararFoto(archivo) {
    return (await lienzoDeFoto(archivo)).toDataURL("image/jpeg", 0.85).split(",")[1];
  }
  async function lienzoDeFoto(archivo) {
    const datos = await leerComo(archivo, "url");
    const img = await new Promise((ok, mal) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => mal(new Error("foto"));
      i.src = datos;
    });
    const ancho = img.naturalWidth, alto = img.naturalHeight;
    if (Math.max(ancho, alto) < 700) throw new Error("pequena");
    const escala = Math.min(1, 2000 / Math.max(ancho, alto));
    const lienzo = document.createElement("canvas");
    lienzo.width = Math.round(ancho * escala);
    lienzo.height = Math.round(alto * escala);
    const ctx = lienzo.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, lienzo.width, lienzo.height);
    ctx.drawImage(img, 0, 0, lienzo.width, lienzo.height);
    // Solo se frenan fotos que de verdad no sirven: casi sin contraste (en blanco,
    // tapadas o quemadas por el flash) o casi negras. Un menú escaneado pasa.
    const muestra = ctx.getImageData(0, 0, lienzo.width, lienzo.height).data;
    let suma = 0, suma2 = 0, n = 0;
    for (let k = 0; k < muestra.length; k += 4 * 97) {
      const v = (muestra[k] + muestra[k + 1] + muestra[k + 2]) / 3;
      suma += v; suma2 += v * v; n++;
    }
    const brillo = n ? suma / n : 128;
    const contraste = n ? Math.sqrt(Math.max(0, suma2 / n - brillo * brillo)) : 50;
    if (brillo < 30 && contraste < 20) throw new Error("oscura");
    if (contraste < 6) throw new Error("blanca");
    return lienzo;
  }

  // ---- Lectura SIN IA, aquí mismo en el navegador ----
  // PDF con texto: pdf.js saca el texto. Fotos y PDF escaneados: Tesseract lee las
  // letras (OCR). El texto pasa por el lector simple y el dueño lo revisa.
  const esPdf = (a) => a.type === "application/pdf" || /\.pdf$/i.test(a.name || "");
  const esFoto = (a) => (a.type || "").startsWith("image/");
  const cargarScript = (src) => new Promise((ok, mal) => {
    const s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = () => mal(new Error("libreria"));
    document.head.append(s);
  });
  let motorOcr = null, avisoOcr = () => {};
  async function leerLetras(lienzo, aviso) {
    if (!D.leeFotos) throw new Error("sin-ocr");
    avisoOcr = aviso;
    if (!motorOcr) {
      if (!window.Tesseract) await cargarScript(D.local + "tesseract.min.js");
      const base = location.origin + D.local;
      motorOcr = await window.Tesseract.createWorker("spa", 1, {
        workerPath: base + "worker.min.js", corePath: base + "core", langPath: base + "idioma",
        logger: (m) => { if (m && m.status === "recognizing text") avisoOcr(Math.round((m.progress || 0) * 100)); },
      });
    }
    // Blanco y negro con umbral local (método de Bradley): quita sombras y fondos de color.
    const limpio = document.createElement("canvas");
    limpio.width = lienzo.width; limpio.height = lienzo.height;
    const cx = limpio.getContext("2d", { willReadFrequently: true });
    cx.drawImage(lienzo, 0, 0);
    const W = limpio.width, H = limpio.height;
    const img = cx.getImageData(0, 0, W, H), px = img.data;
    const gris = new Float64Array(W * H);
    for (let i = 0, j = 0; j < gris.length; i += 4, j++) gris[j] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    const suma = new Float64Array((W + 1) * (H + 1)); // imagen integral
    for (let y = 1; y <= H; y++) {
      let fila = 0;
      for (let x = 1; x <= W; x++) { fila += gris[(y - 1) * W + x - 1]; suma[y * (W + 1) + x] = suma[(y - 1) * (W + 1) + x] + fila; }
    }
    const r2 = Math.max(8, Math.round(Math.max(W, H) / 24));
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - r2), y1 = Math.min(H, y + r2 + 1);
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - r2), x1 = Math.min(W, x + r2 + 1);
        const area = (x1 - x0) * (y1 - y0);
        const media = (suma[y1 * (W + 1) + x1] - suma[y0 * (W + 1) + x1] - suma[y1 * (W + 1) + x0] + suma[y0 * (W + 1) + x0]) / area;
        const v = gris[y * W + x] < media * 0.85 ? 0 : 255;
        const i = (y * W + x) * 4;
        px[i] = px[i + 1] = px[i + 2] = v; px[i + 3] = 255;
      }
    }
    cx.putImageData(img, 0, 0);
    // rotateAuto endereza la foto si quedó un poco torcida.
    const r = await motorOcr.recognize(limpio, { rotateAuto: true }, { text: true, blocks: true });
    // Cada palabra con su posición: así el nombre y el precio de una misma fila
    // quedan juntos aunque el OCR los haya leído en bloques distintos.
    const items = [];
    const alto = lienzo.height;
    for (const b of r.data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
      const lb = l.bbox || {};
      const base = l.baseline && l.baseline.y0 ? l.baseline.y0 : lb.y1;
      const h = Math.max(4, (lb.y1 || 0) - (lb.y0 || 0));
      for (const w of l.words || []) {
        if (!w.text || !w.text.trim() || (w.confidence || 0) < 25) continue;
        const wb = w.bbox;
        // El espacio al final separa siempre las palabras que leyó el OCR.
        items.push({ str: w.text + " ", transform: [1, 0, 0, 1, wb.x0, alto - base], width: wb.x1 - wb.x0, height: h });
      }
    }
    return { texto: items.length ? textoDePaginaPdf(items, lienzo.width) : (r.data.text || ""), confianza: r.data.confidence || 0 };
  }
  async function leerPdfLocal(buffer, nombre, aviso) {
    if (!D.leePdf) throw new Error("sin-pdf");
    const pdfjs = await import(D.local + "pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = D.local + "pdf.worker.min.mjs";
    const tarea = pdfjs.getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, wasmUrl: D.local + "pdfwasm/" });
    const doc = await tarea.promise;
    const total = Math.min(doc.numPages, 15);
    const partes = [];
    let escaneadas = 0, confianza = 100;
    for (let n = 1; n <= total; n++) {
      const pagina = await doc.getPage(n);
      const vista = pagina.getViewport({ scale: 1 });
      aviso("Leyendo “" + nombre + "”, página " + n + " de " + total + "…");
      const contenido = await pagina.getTextContent();
      let texto = textoDePaginaPdf(contenido.items, vista.width);
      // Sin texto (escaneado, o letras convertidas en dibujo como en Canva): se lee como foto.
      if (texto.replace(/[^A-Za-zÁÉÍÓÚÑáéíóúñ0-9]/g, "").length < 25) {
        const escala = Math.min(4, 2200 / Math.max(vista.width, vista.height));
        const v2 = pagina.getViewport({ scale: escala });
        const lienzo = document.createElement("canvas");
        lienzo.width = Math.round(v2.width); lienzo.height = Math.round(v2.height);
        const ctx = lienzo.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, lienzo.width, lienzo.height);
        await pagina.render({ canvasContext: ctx, canvas: lienzo, viewport: v2 }).promise;
        const r = await leerLetras(lienzo, (pct) => aviso("Leyendo las letras de “" + nombre + "”, página " + n + " de " + total + "… " + pct + "%"));
        texto = r.texto;
        escaneadas++;
        confianza = Math.min(confianza, r.confianza);
      }
      partes.push(texto);
      pagina.cleanup();
    }
    const recortado = doc.numPages > total;
    try { await tarea.destroy(); } catch (_) { /* ya se leyó: no importa */ }
    return { texto: partes.join("\n\n"), ocr: escaneadas > 0, confianza, recortado };
  }
  // archivos: File o Blob con nombre. Devuelve los productos, o lanza un error con mensaje.
  async function leerSinIA(archivos, otros) {
    const textos = [];
    let usoOcr = false, confianza = 100, recortado = false;
    for (let i = 0; i < archivos.length; i++) {
      const a = archivos[i];
      const cual = archivos.length > 1 ? " (" + (i + 1) + " de " + archivos.length + ")" : "";
      if (esPdf(a)) {
        if (a.size > 20 * 1024 * 1024) throw new Error("“" + a.name + "” es muy pesado (máximo 20 MB).");
        const r = await leerPdfLocal(await leerComo(a), a.name || "el PDF", (m) => estado(m + cual, "leyendo"));
        textos.push(r.texto);
        usoOcr = usoOcr || r.ocr; confianza = Math.min(confianza, r.confianza); recortado = recortado || r.recortado;
      } else {
        estado("Preparando la foto “" + a.name + "”" + cual + "…", "leyendo");
        const lienzo = await lienzoDeFoto(a);
        const r = await leerLetras(lienzo, (pct) => estado("Leyendo las letras de “" + a.name + "”" + cual + "… " + pct + "%. La primera vez tarda un poco más.", "leyendo"));
        textos.push(r.texto);
        usoOcr = true; confianza = Math.min(confianza, r.confianza);
      }
    }
    const texto = prepararTextoLeido(textos.join("\n\n"));
    const productos = leerMenuPegado(texto).concat(otros || []);
    return { texto, productos, usoOcr, confianza, recortado };
  }
  function mostrarLecturaSinIA(r) {
    // El texto leído queda en el cuadro de abajo: el dueño puede corregirlo y volver a revisar.
    if (r.texto) $("imp-texto").value = r.texto.slice(0, 40000);
    if (!r.productos.length) {
      return estado("No encontramos productos con precio en lo que leímos. "
        + (r.usoOcr ? CONSEJO + " Si tienes el menú en PDF o Word, súbelo: se lee mejor que una foto. " : "")
        + "Lo que alcanzamos a leer quedó en el cuadro “Tu menú”: corrígelo ahí y toca Revisar menú.", "mal");
    }
    const dudosos = r.productos.filter((x) => x.aviso || x.precio === null).length;
    estado("Encontramos " + r.productos.length + (r.productos.length === 1 ? " producto" : " productos") + ". "
      + "Lo leímos sin IA, así que puede haber errores: revisa cada nombre y precio antes de guardar. "
      + (dudosos ? dudosos + (dudosos === 1 ? " quedó marcado" : " quedaron marcados") + " para que los revises. " : "")
      + (r.usoOcr && r.confianza < 60 ? "La foto no se leyó del todo bien: si faltan productos, toma otra foto más de cerca y con buena luz. " : "")
      + (r.recortado ? "Solo leímos las primeras 15 páginas. " : "")
      + "El texto leído quedó en el cuadro “Tu menú”: si algo salió mal, corrígelo ahí y toca Revisar menú. Las fotos de los platos ponlas después en cada producto.", "bien");
    mostrarLista(r.productos);
  }
  async function procesarSinIA(archivos, otros) {
    $("imp-archivos").disabled = true;
    $("imp-leer-enlace").disabled = true;
    try {
      mostrarLecturaSinIA(await leerSinIA(archivos, otros));
    } catch (err) {
      const m = err && err.message;
      if (window.console) console.error("[lector sin IA]", err);
      estado(m === "pequena" ? "La foto es muy pequeña para leer los precios. Tómala más de cerca. " + CONSEJO
        : m === "oscura" ? "La foto está muy oscura. Tómala con más luz. " + CONSEJO
          : m === "blanca" ? "La foto no deja ver ningún texto (salió en blanco, tapada o con reflejo). " + CONSEJO
            : m === "sin-ocr" || m === "sin-pdf" ? "Leer este tipo de archivo todavía no está activo. Copia el texto del menú y pégalo abajo, o sube el Word (.docx)."
              : m === "libreria" ? "No pudimos cargar el lector. Revisa tu conexión y vuelve a intentarlo."
                : /PasswordException|password/i.test(String(err && err.name) + m) ? "Ese PDF tiene contraseña. Ábrelo, guárdalo sin contraseña y súbelo otra vez."
                  : m && /^“/.test(m) ? m
                    : "No pudimos leer ese archivo. Si es una foto, tómala de nuevo; también puedes pegar el texto del menú abajo.", "mal");
    } finally {
      $("imp-archivos").disabled = false;
      $("imp-leer-enlace").disabled = false;
    }
  }
  const aBase64 = (buffer) => {
    const bytes = new Uint8Array(buffer);
    let s = "";
    for (let k = 0; k < bytes.length; k += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
    return btoa(s);
  };
  const CONSEJO = "Toma la foto de frente, con buena luz, sin reflejos y que se vea todo el texto.";
  $("imp-archivos").onchange = async () => {
    const elegidos = [...$("imp-archivos").files];
    $("imp-archivos").value = "";
    if (!elegidos.length) return;
    error("");
    if (elegidos.length > 10) return estado("Sube máximo 10 archivos a la vez.", "mal");
    // Sin IA: las fotos y los PDF se leen aquí; el Word y el texto, en el servidor.
    if (!D.ia) {
      const locales = elegidos.filter((a) => esPdf(a) || esFoto(a));
      let otros = [];
      const resto = elegidos.filter((a) => !locales.includes(a));
      if (resto.length) {
        estado("Leyendo " + (resto.length === 1 ? "“" + resto[0].name + "”" : resto.length + " archivos") + "…", "leyendo");
        try {
          const subir = [];
          for (const a of resto) subir.push({ nombre: a.name, datos: aBase64(await leerComo(a)) });
          const r = await fetch(D.leer, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archivos: subir }) });
          const datos = (r.headers.get("content-type") || "").includes("json") ? await r.json() : {};
          if (!r.ok || !Array.isArray(datos.productos)) return estado(datos.error || "No pudimos leer el archivo. Inténtalo de nuevo.", "mal");
          otros = datos.productos;
        } catch (_) {
          return estado("No hay conexión. Inténtalo de nuevo cuando tengas internet.", "mal");
        }
        if (!locales.length) {
          estado("Encontramos " + otros.length + (otros.length === 1 ? " producto" : " productos") + ". Revisa cada nombre y precio antes de guardar.", "bien");
          return mostrarLista(otros);
        }
      }
      return procesarSinIA(locales, otros);
    }
    const archivos = [];
    estado("Preparando " + (elegidos.length === 1 ? "el archivo" : elegidos.length + " archivos") + "…");
    for (const a of elegidos) {
      try {
        if ((a.type || "").startsWith("image/")) archivos.push({ nombre: a.name, datos: await prepararFoto(a) });
        else {
          if (a.size > 20 * 1024 * 1024) return estado("“" + a.name + "” es muy pesado (máximo 20 MB).", "mal");
          archivos.push({ nombre: a.name, datos: aBase64(await leerComo(a)) });
        }
      } catch (err) {
        const m = err && err.message;
        return estado(m === "pequena" ? "La foto “" + a.name + "” es muy pequeña para leer los precios. Tómala más de cerca. " + CONSEJO
          : m === "oscura" ? "La foto “" + a.name + "” está muy oscura. Tómala con más luz. " + CONSEJO
            : m === "blanca" ? "La foto “" + a.name + "” no deja ver ningún texto (salió en blanco, tapada o con reflejo). " + CONSEJO
              : "No pudimos abrir “" + a.name + "”. Si es una foto, tómala de nuevo. También puedes subir el PDF o el Word.", "mal");
      }
    }
    await pedirLectura(D.leer, { archivos }, archivos);
  };
  $("imp-leer-enlace").onclick = async () => {
    const url = $("imp-url").value.trim();
    error("");
    if (!/^https?:\/\/\S+$/i.test(url)) return estado("Pega el enlace completo de tu menú (empieza por https://).", "mal");
    if (/(^|\.)canva\.(com|site|link)\//i.test(url.replace(/^https?:\/\//i, ""))) {
      return estado("Canva no deja leer sus diseños desde un enlace. En Canva toca Compartir → Descargar → PDF, y sube ese PDF con el botón de arriba: así también salen las fotos de tus platos.", "mal");
    }
    await pedirLectura(D.leerEnlace, { url }, []);
  };

  // Pide la lectura (de archivos o de un enlace), recorta las fotos de los platos y muestra la lista.
  async function pedirLectura(destino, cuerpo, enviados) {
    estado("Leyendo tu menú… puede tardar hasta un minuto. No cierres esta página.", "leyendo");
    $("imp-archivos").disabled = true;
    $("imp-leer-enlace").disabled = true;
    try {
      const r = await fetch(destino, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) });
      const tipo = r.headers.get("content-type") || "";
      const datos = tipo.includes("json") ? await r.json() : {};
      if (!r.ok || !Array.isArray(datos.productos)) {
        return estado(datos.error || "No pudimos leer el menú. Vuelve a entrar a tu panel e inténtalo de nuevo.", "mal");
      }
      // Sin IA, el PDF o la foto del enlace vuelve aquí y se lee en este navegador.
      if (Array.isArray(datos.local) && datos.local.length) {
        const archivos = datos.local.map((x) => {
          const bin = atob(x.datos);
          const bytes = new Uint8Array(bin.length);
          for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
          return new File([bytes], x.nombre || "menu", { type: x.tipo });
        });
        return await procesarSinIA(archivos, datos.productos);
      }
      // Fuentes de las fotos: las que subió el dueño ya están aquí; las del PDF, Word o web llegan del servidor.
      const fuentes = new Map();
      for (const x of datos.imagenes || []) {
        if (x.archivo !== undefined && enviados[x.archivo]) fuentes.set(x.imagen, "data:image/jpeg;base64," + enviados[x.archivo].datos);
        else if (x.datos && /^image\/(jpeg|png|webp|gif)$/.test(x.tipo)) fuentes.set(x.imagen, "data:" + x.tipo + ";base64," + x.datos);
      }
      let conFoto = 0;
      for (const p of datos.productos) {
        if (p.foto && fuentes.has(p.foto.imagen)) {
          p.fotoDatos = await recortar(fuentes.get(p.foto.imagen), p.foto.caja);
          if (p.fotoDatos) conFoto++;
        }
        delete p.foto;
      }
      const secciones = [];
      for (const f of datos.fotosCategoria || []) {
        const recorte = fuentes.has(f.imagen) ? await recortar(fuentes.get(f.imagen), f.caja) : "";
        if (recorte) secciones.push({ categoria: f.categoria, datos: recorte });
      }
      const dudosos = datos.productos.filter((x) => x.aviso || x.precio === null).length;
      const nFotos = conFoto + secciones.length;
      estado("Encontramos " + datos.productos.length + (datos.productos.length === 1 ? " producto" : " productos")
        + (nFotos ? " y " + nFotos + (nFotos === 1 ? " foto" : " fotos") + " de tus platos" : "") + ". "
        + (datos.simple ? "" : "La lectura automática puede equivocarse: revisa cada nombre, precio y foto antes de guardar. ")
        + (dudosos ? dudosos + (dudosos === 1 ? " quedó marcado" : " quedaron marcados") + " para que los revises. " : "")
        + (datos.recortado ? "El menú era muy largo: sube el resto después de guardar. " : "")
        + (datos.problema ? datos.problema : ""), "bien");
      mostrarLista(datos.productos, secciones);
    } catch (_) {
      estado("No hay conexión. Inténtalo de nuevo cuando tengas internet.", "mal");
    } finally {
      $("imp-archivos").disabled = false;
      $("imp-leer-enlace").disabled = false;
    }
  }
  const cargarImagen = (src) => new Promise((ok, mal) => {
    const i = new Image();
    i.onload = () => ok(i);
    i.onerror = () => mal(new Error("foto"));
    i.src = src;
  });
  // Recorta la foto del plato (caja en milésimas) y la deja en JPEG de máximo 900 px.
  async function recortar(src, caja) {
    try {
      const img = await cargarImagen(src);
      const W = img.naturalWidth, H = img.naturalHeight;
      const [x0, y0, x1, y1] = caja;
      const sx = Math.round((x0 / 1000) * W), sy = Math.round((y0 / 1000) * H);
      const sw = Math.round(((x1 - x0) / 1000) * W), sh = Math.round(((y1 - y0) / 1000) * H);
      if (sw < 120 || sh < 90) return "";
      const escala = Math.min(1, 900 / Math.max(sw, sh));
      const lienzo = document.createElement("canvas");
      lienzo.width = Math.round(sw * escala);
      lienzo.height = Math.round(sh * escala);
      const ctx = lienzo.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, lienzo.width, lienzo.height);
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, lienzo.width, lienzo.height);
      for (const calidad of [0.82, 0.7, 0.55]) {
        const b64 = lienzo.toDataURL("image/jpeg", calidad).split(",")[1];
        if (b64.length * 0.75 < 580 * 1024) return b64;
      }
    } catch (_) { /* foto que no se pudo recortar: el producto queda sin foto */ }
    return "";
  }
  $("imp-guardar").onclick = async () => {
    $("imp-guardar").disabled = true;
    try {
      const r = await fetch(D.guardar, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productos: filas.map(({ p }) => ({ categoria: p.categoria, nombre: p.nombre, descripcion: p.descripcion, precio: p.precio })) }),
      });
      if (r.ok) {
        const resp = await r.json().catch(() => ({}));
        const ids = Array.isArray(resp.ids) ? resp.ids : [];
        // Después de guardar la lista, se suben las fotos que venían en el menú.
        const tareas = [];
        filas.forEach(({ p }, i) => { if (p.fotoDatos && ids[i]) tareas.push([D.fotoProducto.replace("__ID__", encodeURIComponent(ids[i])), { datos: p.fotoDatos }]); });
        const categoriasGuardadas = new Set(filas.map(({ p }) => p.categoria));
        for (const f of fotosSeccion) if (categoriasGuardadas.has(f.categoria)) tareas.push([D.fotoCategoria, { categoria: f.categoria, datos: f.datos }]);
        let fallas = 0;
        for (const [k, [destino, cuerpo]] of tareas.entries()) {
          estado("Menú guardado. Guardando fotos: " + (k + 1) + " de " + tareas.length + "…", "leyendo");
          try {
            const rf = await fetch(destino, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) });
            if (!rf.ok) fallas++;
          } catch (_) { fallas++; }
        }
        history.replaceState(null, "", "#menu");
        if (fallas) {
          estado("Menú guardado, pero " + fallas + (fallas === 1 ? " foto no se pudo" : " fotos no se pudieron") + " guardar. Puedes agregarlas desde cada producto.", "mal");
          return setTimeout(() => location.reload(), 4000);
        }
        return location.reload();
      }
      const tipo = r.headers.get("content-type") || "";
      error(tipo.includes("json") ? (await r.json()).error : "No se pudo guardar. Vuelve a entrar a tu panel e inténtalo de nuevo.");
    } catch (_) {
      error("No hay conexión. Tu lista sigue aquí: inténtalo de nuevo.");
    }
    $("imp-guardar").disabled = false;
  };

  // ---- Foto de cada plato: se achica a JPEG de 900 px en el celular ----
  async function fotoDePlato(archivo) {
    const datos = await leerComo(archivo, "url");
    const img = await new Promise((ok, mal) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => mal(new Error("foto"));
      i.src = datos;
    });
    const lado = Math.max(img.naturalWidth, img.naturalHeight);
    if (lado < 300) throw new Error("pequena");
    const escala = Math.min(1, 900 / lado);
    const lienzo = document.createElement("canvas");
    lienzo.width = Math.round(img.naturalWidth * escala);
    lienzo.height = Math.round(img.naturalHeight * escala);
    const ctx = lienzo.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, lienzo.width, lienzo.height);
    ctx.drawImage(img, 0, 0, lienzo.width, lienzo.height);
    for (const calidad of [0.82, 0.7, 0.55]) {
      const b64 = lienzo.toDataURL("image/jpeg", calidad).split(",")[1];
      if (b64.length * 0.75 < 580 * 1024) return b64;
    }
    throw new Error("pesada");
  }
  for (const entrada of document.querySelectorAll("[data-subir-foto]")) {
    entrada.onchange = async () => {
      const archivo = entrada.files[0];
      entrada.value = "";
      if (!archivo) return;
      const aviso = entrada.closest(".p-foto").querySelector(".p-foto-estado");
      const decir = (msg, malo) => { aviso.textContent = msg; aviso.classList.toggle("mal", !!malo); };
      decir("Subiendo la foto…");
      entrada.disabled = true;
      try {
        const datos = await fotoDePlato(archivo);
        const r = await fetch(entrada.dataset.subirFoto, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ datos, categoria: entrada.dataset.categoria }) });
        const tipo = r.headers.get("content-type") || "";
        const resp = tipo.includes("json") ? await r.json() : {};
        if (!r.ok) throw new Error(resp.error || "servidor");
        decir("Foto guardada.");
        history.replaceState(null, "", "#menu");
        location.reload();
      } catch (err) {
        const m = err && err.message;
        decir(m === "pequena" ? "La foto es muy pequeña. Tómala más de cerca."
          : m === "foto" ? "No pudimos abrir esa foto. Prueba con otra."
            : m === "pesada" ? "La foto es muy pesada. Prueba con otra."
              : m === "Failed to fetch" ? "No hay conexión. Inténtalo de nuevo."
                : m && m !== "servidor" ? m : "No se pudo guardar la foto. Inténtalo de nuevo.", true);
        entrada.disabled = false;
      }
    };
  }

  for (const f of document.querySelectorAll("[data-confirmar]")) {
    f.addEventListener("submit", (ev) => { if (!confirm(f.dataset.confirmar)) ev.preventDefault(); });
  }
  for (const b of document.querySelectorAll("[data-copiar]")) {
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copiar);
        b.textContent = "Copiado";
      } catch (_) {
        b.previousElementSibling.select();
        b.textContent = "Cópialo a mano";
      }
      setTimeout(() => { b.textContent = "Copiar"; }, 2000);
    });
  }
}

module.exports.leerMenuPegado = leerMenuPegado; // para las pruebas
module.exports.leerPrecioCOP = leerPrecioCOP;
