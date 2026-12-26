// pruebas.js
// Solo para el servicio "tapin-pruebas". server.js lo carga únicamente si existe
// TAPIN_SOLO_PRUEBAS=si. Esa variable NUNCA debe ponerse en el servicio real.
//
//   1. No arranca si encuentra llaves de producción, correo o el disco real.
//   2. Usa datos inventados en una carpeta temporal.
//   3. Bloquea todas las páginas, menos la lista corta de PERMITIDAS.
//   4. Muestra un aviso en cada página y pide no aparecer en buscadores.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const SLUG = "PRUEBAS";
const TIENDA = "TIENDAEJEMPLO"; // tienda de ejemplo con inventario y ventas inventadas
// Todo lo que no esté aquí responde 404. Se compara en minúsculas, porque
// Express no distingue mayúsculas en las rutas.
const PERMITIDAS = [
  /^\/entrar-pruebas$/,
  /^\/demo-menu$/,
  /^\/(como-funciona|privacidad|terminos|cookies|retracto)$/, // enlaces de la portada
  /^\/favicon\.(ico|svg)$/,
  /^\/img\/placa-mesa\.webp$/,
  /^\/img\/placa-plana\.webp$/,
  /^\/img\/compartir\.png$/, // imagen al compartir el enlace
  /^\/img\/placa-pide-aqui\.png$/,
  /^\/sitemap\.xml$/,
  /^\/menu\/[a-z0-9]+$/,
  /^\/p\/[a-z0-9]+$/, // placas "Pide aquí": llevan a la mesa conectada
  /^\/mesa\/[a-z0-9]+\/[a-z0-9]+(\/(pedir|aviso|volver|orden\/[a-z0-9]+(\/(pagar|ir-a-pagar))?))?$/,
  // (cualquier negocio: los que se registran en pruebas tambien atienden clientes)
  // Cuenta abierta: dividir la cuenta y la página de cada parte.
  /^\/mesa\/[a-z0-9]+\/[a-z0-9]+\/(cuenta(\/[a-f0-9]+\/anular)?|parte\/[a-f0-9]+(\/datos)?)$/,
  /^\/cocina\/[a-z0-9]+(\/(datos|orden\/[a-z0-9]+|aviso\/[a-z0-9]+|caja(\/(datos|venta(\/[a-f0-9]+\/anular)?))?))?$/,
  /^\/mesero\/[a-z0-9]+(\/(datos|orden\/[a-z0-9]+|aviso\/[a-z0-9]+))?$/,
  /^\/salida\/[a-z0-9]+(\/(buscar|[a-f0-9]{32}))?$/, // tiendas: revisar la salida (pide ser del equipo)
  /^\/entrar$/,
  /^\/mis-negocios$/, // página "Entrar" (¿Quién eres?)
  /^\/equipo(\/[a-z0-9]+(\/salir)?)?$/,
  /^\/mi-panel\/pruebas\/restaurante(\/[a-z0-9/-]+)?$/,
  // Prueba gratis: registro, el panel del restaurante recién creado (pide su
  // propia sesión) y la página de la tarjeta (aquí no hay Wompi: no cobra).
  /^\/registro(\/confirmar\/[a-z0-9]+)?$/,
  /^\/mi-panel\/[a-z0-9]+\/restaurante(\/[a-z0-9/-]+)?$/,
  /^\/suscripcion\/[a-z0-9]+$/,
  /^\/foto-menu\/[a-z0-9]+\/[a-z0-9_-]+\.jpg$/,
  /^\/plato-ar\/[a-z0-9]+\/[a-z0-9_-]+\.(glb|usdz)$/,
  // Librerías del lector de menús sin IA (lista cerrada dentro de lector-local.js).
  /^\/lector-local\/[a-z0-9_./-]+$/,
  /^\/conectar\/mercadopago\/volver$/,
  /^\/webhook\/wompi\/restaurante\/pruebas$/,
  /^\/webhook\/redeban\/restaurante\/pruebas$/,
  // Conexión con el programa de facturación del negocio (pide su clave).
  /^\/conectar-facturacion$/,
  // Puntos de fidelización: página pública "Mis puntos" de cada negocio.
  /^\/puntos\/[a-z0-9]+$/,
  /^\/@[a-z0-9._-]+$/, // enlace propio de cada negocio
  // Asistente: el chat del cliente y la página de su reserva.
  /^\/asistente\/[a-z0-9]+(\/(mensaje|enviar|reserva\/[a-f0-9]+(\/(cancelar|olvidarme))?))?$/,
  // Inventario compartido con el programa de caja del negocio (pide su clave).
  /^\/conectar-inventario$/,
  /^\/api\/inventario\/v1\/(existencias|ventas|devoluciones)$/,
  /^\/api\/facturacion\/v1\/ventas(\/[a-f0-9]+\/(factura|error|anulacion))?$/,
];

function comprobarEntorno(env) {
  const problemas = [];
  // Solo se nombra la variable: nunca se escribe su valor en los registros.
  for (const [nombre, valor] of Object.entries(env)) {
    if (/(pub|prv)_prod_|prod_(integrity|events)_/i.test(String(valor))) problemas.push(`${nombre} tiene una llave de producción`);
  }
  for (const nombre of Object.keys(env)) {
    if (/^(WOMPI_|EMAIL_|SENDGRID_|ANTHROPIC_|GOOGLE_)/.test(nombre)) problemas.push(`${nombre} no se usa en este servicio`);
  }
  if (env.DATA_DIR) problemas.push("DATA_DIR no debe existir: aquí solo se usan datos temporales");
  for (const nombre of ["ADMIN_KEY", "PAGOS_CLAVE", "PRUEBAS_CLAVE"]) {
    if ((env[nombre] || "").length < 32) problemas.push(`falta ${nombre} o tiene menos de 32 caracteres`);
  }
  if (new Set([env.ADMIN_KEY, env.PAGOS_CLAVE, env.PRUEBAS_CLAVE]).size !== 3) problemas.push("las tres claves deben ser diferentes");
  return problemas;
}

// Claves que no cambian al reiniciar, para que los enlaces sigan sirviendo.
const derivar = (uso, largo = 32) =>
  crypto.createHmac("sha256", process.env.PRUEBAS_CLAVE).update(uso).digest("hex").slice(0, largo);

function crearDatos(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const nuevo = (archivo, datos) => {
    const ruta = path.join(dir, archivo);
    if (!fs.existsSync(ruta)) fs.writeFileSync(ruta, JSON.stringify(datos, null, 2));
  };
  const p = (id, categoria, nombre, precio, descripcion = "", disponible = true) =>
    ({ id, categoria, nombre, precio, descripcion, disponible });
  nuevo("codigos.json", {
    [TIENDA]: {
      activado: true, creado: new Date().toISOString(),
      negocio: {
        nombre: "Minimercado de ejemplo", categoria: "tienda", pais: "colombia", plan: "basico",
        googleUrl: "https://www.google.com/", claveAcceso: derivar("tienda-dueno"), email: "",
      },
    },
    [SLUG]: {
      activado: true, creado: new Date().toISOString(),
      negocio: {
        nombre: "Café de pruebas", categoria: "restaurante", pais: "colombia", plan: "basico",
        googleUrl: "https://www.google.com/", claveAcceso: derivar("dueno"), email: "",
      },
    },
  });
  nuevo("restaurantes.json", {
    [TIENDA]: {
      habilitado: true, activo: true, soloMenu: false, general: "menu", moneda: "COP", tipoLocal: "tienda",
      entrega: "recoger", cobro: "antes", claveCocina: derivar("tienda-caja"),
      mesas: [{ codigo: derivar("tienda-1", 12), nombre: "Caja 1" }],
      contador: { dia: "", n: 0 },
      productos: TIENDA_PRODUCTOS.map(([id, categoria, nombre, precio]) => p(id, categoria, nombre, precio)),
    },
    [SLUG]: {
      habilitado: true, activo: true, soloMenu: false, general: "menu", moneda: "COP",
      entrega: "recoger", cobro: "antes", claveCocina: derivar("cocina"),
      mesas: [
        { codigo: derivar("mesa-1", 12), nombre: "Mesa 1" },
        { codigo: derivar("mesa-2", 12), nombre: "Mesa 2" },
      ],
      contador: { dia: "", n: 0 },
      productos: [
        p("prueba1", "Bebidas", "Capuchino", 8500, "Espresso con leche cremada"),
        p("prueba2", "Bebidas", "Limonada de coco", 11000),
        p("prueba3", "Bebidas", "Chocolate caliente", 9000, "Con queso", false),
        p("prueba4", "Para comer", "Croissant de almendras", 11000),
        p("prueba5", "Para comer", "Parrillada para dos", 75500, "Res, cerdo, pollo y papa criolla"),
      ],
    },
  });
}

// [id, categoría, nombre, precio, vendidas al día (aprox.), quedan, avisar en]
const TIENDA_PRODUCTOS = [
  ["ej1", "Despensa", "Arroz 1 kg", 5200, 6, 22, 8],
  ["ej2", "Despensa", "Aceite 900 ml", 12900, 2, 4, 5],
  ["ej3", "Despensa", "Panela 500 g", 3400, 3, 40, 6],
  ["ej4", "Lácteos", "Leche entera 1 L", 4800, 9, 0, 10],
  ["ej5", "Lácteos", "Huevos x 30", 18500, 1.5, 9, 3],
  ["ej6", "Bebidas", "Gaseosa 1.5 L", 6500, 5, 60, 8],
  ["ej7", "Bebidas", "Agua 600 ml", 2500, 4, 14, 6],
  ["ej8", "Aseo", "Jabón para ropa 1 kg", 11500, 0.8, 12, 3],
  ["ej9", "Aseo", "Limpiavidrios 500 ml", 8900, 0, 7, 2],
];

// Inventario de la tienda de ejemplo: 4 semanas de ventas inventadas hasta ayer,
// para que se vea "cuánto comprar" sin esperar 7 días (aquí los datos se borran).
function crearInventarioEjemplo(dir) {
  const archivo = path.join(dir, "inventario",
    TIENDA.toLowerCase() + "-" + crypto.createHash("sha256").update(TIENDA).digest("hex").slice(0, 8) + ".json");
  if (fs.existsSync(archivo)) return;
  fs.mkdirSync(path.dirname(archivo), { recursive: true });
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
  const dia = (n) => new Date(Date.parse(hoy + "T00:00:00Z") - n * 864e5).toISOString().slice(0, 10);
  const productos = {}, ventas = {}, movimientos = [];
  TIENDA_PRODUCTOS.forEach(([id, , nombre, , porDia, quedan, minimo], i) => {
    productos[id] = { stock: quedan, minimo, desde: dia(29) };
    // La leche se acabó hoy: los días anteriores sí tenía.
    if (quedan < 1) productos[id].agotadoDesde = hoy;
    for (let n = 1; n <= 28; n++) {
      const finDeSemana = [0, 6].includes(new Date(Date.parse(dia(n) + "T12:00:00Z")).getUTCDay());
      // Cantidad fija por día y producto (sin azar), algo más el fin de semana.
      const vendidas = Math.round(porDia * (finDeSemana ? 1.3 : 0.9) + ((n * 7 + i * 3) % 5 - 2) * porDia / 6);
      if (vendidas > 0) (ventas[dia(n)] = ventas[dia(n)] || {})[id] = vendidas;
    }
    movimientos.push({ cuando: new Date(Date.now() - (i + 1) * 36e5).toISOString(), id, nombre, delta: 0, queda: quedan, motivo: "Conteo de ejemplo", quien: "Ejemplo" });
  });
  productos.ej1.barras = "7700000000017";
  const datos = { activa: true, diasCompra: 7, productos, ventas, movimientos, recibidas: [], desconocidos: [] };
  fs.writeFileSync(archivo, JSON.stringify({ slug: TIENDA, datos }));
}

// El café de ejemplo ya tiene el asistente activo, para probarlo con solo abrir el enlace.
function crearAsistenteEjemplo(dir) {
  const archivo = path.join(dir, "asistente", SLUG.toLowerCase() + "-" + crypto.createHash("sha256").update(SLUG).digest("hex").slice(0, 8) + ".json");
  if (fs.existsSync(archivo)) return;
  fs.mkdirSync(path.dirname(archivo), { recursive: true });
  const horario = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [d, d === 1 ? null : { abre: "11:00", cierra: "22:00" }]));
  const preguntas = [["¿Tienen parqueadero?", "Sí, hay parqueadero gratis para clientes."], ["¿Aceptan mascotas?", "Sí, tu mascota puede estar en la terraza."], ["¿Tienen wifi?", "Sí. Pide la clave en la caja."], ["¿Hacen domicilios?", "Por ahora no hacemos domicilios."]]
    .map(([p, r], i) => ({ id: "ejemplo" + i, p, r }));
  fs.writeFileSync(archivo, JSON.stringify({ slug: SLUG, config: { activa: true, direccion: "Calle 5 # 6-10, Chía (dirección de ejemplo)", horario, preguntas, reservas: { activa: true, auto: false, maxPersonas: 12, diasMax: 60, horasAntes: 1 } }, reservas: [], mensajes: [], sinRespuesta: [] }));
}

function crearEnlaceEjemplo(dir) {
  const archivo = path.join(dir, "enlaces.json");
  if (!fs.existsSync(archivo)) fs.writeFileSync(archivo, JSON.stringify({ [SLUG]: { nombres: ["cafe-de-pruebas"], whatsapp: "", frase: "Café y parrilla en Chía (ejemplo)" } }));
}

function iguales(a, b) {
  const h = (v) => crypto.createHash("sha256").update(String(v || "")).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

const AVISO = `<div role="note" style="background:#b3261e;color:#fff;font:700 14px/1.4 system-ui,sans-serif;text-align:center;padding:10px 64px 10px 16px;">SITIO DE PRUEBAS · No uses datos, tarjetas ni dinero reales</div>`;

// El chat ocupa toda la pantalla: aquí se le descuenta la franja roja de arriba.
const AVISO_CHAT = "<style>body{display:flex;flex-direction:column;height:100dvh;margin:0;}body .as-todo{flex:1;height:auto;min-height:0;width:100%;}</style>";

function paginaEntrada(error) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Tapin — Pruebas</title><style>
*{box-sizing:border-box}body{margin:0;background:#fbf6e9;color:#062e1e;font:16px/1.5 system-ui,sans-serif}
main{max-width:430px;margin:36px auto;padding:0 18px}h1{margin:0 0 8px}
form{background:#fff;border:1px solid #dedccc;border-radius:18px;padding:22px;margin:18px 0}
input,button{width:100%;font:inherit;padding:13px;border-radius:12px;min-height:48px}
input{border:1px solid #8b9c92;margin:6px 0 14px}button{border:0;background:#0d432b;color:#fff;font-weight:700;cursor:pointer}
.error{background:#fdecea;color:#8a1c10;border-radius:12px;padding:12px;font-weight:600}
</style></head><body><main><h1>Pruebas de Tapin</h1>
<p>Aquí puedes probar menús, pedidos y pagos con datos inventados. Los datos se borran cuando el servicio se duerme o se reinicia.</p>
${error ? `<p class="error" role="alert">${error}</p>` : ""}
<form method="POST" action="/entrar-pruebas"><label for="clave">Clave de pruebas</label>
<input id="clave" name="clave" type="password" required maxlength="200" autocomplete="off">
<button type="submit">Entrar al panel de pruebas</button>
<button type="submit" name="ir" value="tienda" style="margin-top:10px;background:#fff;color:#0d432b;border:2px solid #0d432b">Ver la tienda de ejemplo con inventario</button></form>
<p>Es el valor de <b>PRUEBAS_CLAVE</b>, en Render → tapin-pruebas → Environment. No la compartas.</p>
<p><a href="/asistente/PRUEBAS">Probar el asistente</a> · <a href="/demo-menu">Ver la demo del menú</a> · <a href="/portada">Ver la portada</a> · <a href="/entrar">Entrar como equipo</a> (código del negocio: <b>PRUEBAS</b>)</p></main></body></html>`;
}

module.exports = function prepararPruebas(app) {
  const problemas = comprobarEntorno(process.env);
  if (problemas.length) {
    console.error("El servicio de pruebas no arrancó, para evitar usar datos o dinero reales:\n- " + problemas.join("\n- "));
    process.exit(1);
  }
  // server.js lee estas variables después de cargar este archivo.
  process.env.DATA_DIR = path.join(os.tmpdir(), "tapin-pruebas");
  process.env.MP_MODO_PRUEBA = "si";
  if (process.env.RENDER_EXTERNAL_URL) process.env.TAPIN_URL = process.env.RENDER_EXTERNAL_URL;
  crearDatos(process.env.DATA_DIR);
  crearInventarioEjemplo(process.env.DATA_DIR);
  crearAsistenteEjemplo(process.env.DATA_DIR);
  crearEnlaceEjemplo(process.env.DATA_DIR);

  const panel = () => `/mi-panel/${SLUG}/restaurante?key=${derivar("dueno")}`;
  const panelTienda = () => `/mi-panel/${TIENDA}/restaurante?key=${derivar("tienda-dueno")}#inventario`;
  const fallos = new Map();

  app.use((req, res, next) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.setHeader("Cache-Control", "no-store");
    const enviar = res.send.bind(res);
    res.send = (x) => enviar(typeof x === "string" ? x.replace(/<body[^>]*>/i, (etiqueta) => etiqueta + AVISO + (/^\/asistente\/[^/]+\/?$/i.test(req.path) ? AVISO_CHAT : "")) : x);

    const ruta = req.path.toLowerCase().replace(/(.)\/$/, "$1");
    if (ruta === "/robots.txt") return res.type("text/plain").send("User-agent: *\nDisallow: /\n");
    if (ruta === "/") return res.redirect(303, "/entrar-pruebas");
    // La portada real vive en "/", que aquí lleva a la entrada de pruebas.
    if (ruta === "/portada" && req.method === "GET") { req.url = "/"; return next(); }
    if (ruta === "/mi-panel/pruebas") return res.redirect(303, "/entrar-pruebas"); // "Volver al panel"
    // El dueño entra a las pruebas con la clave de pruebas, no con la del negocio.
    if (ruta === "/mi-panel-entrar") return res.redirect(303, "/entrar-pruebas");
    if (!PERMITIDAS.some((x) => x.test(ruta))) {
      return res.status(404).send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>No disponible</title></head><body style="margin:0;font:16px/1.5 system-ui,sans-serif;"><main style="max-width:430px;margin:36px auto;padding:0 18px;"><h1>No disponible en las pruebas</h1><p><a href="/entrar-pruebas">Ir al inicio de las pruebas</a></p></main></body></html>`);
    }
    next();
  });

  app.get("/entrar-pruebas", (req, res) => res.send(paginaEntrada("")));
  app.post("/entrar-pruebas", (req, res) => {
    const ahora = Date.now();
    for (const [ip, f] of fallos) if (f.hasta < ahora) fallos.delete(ip);
    const f = fallos.get(req.ip) || { n: 0 };
    if (f.n >= 10) return res.status(429).send(paginaEntrada("Demasiados intentos. Espera 15 minutos."));
    const clave = req.body && typeof req.body.clave === "string" ? req.body.clave.trim() : "";
    if (!iguales(clave, process.env.PRUEBAS_CLAVE)) {
      fallos.set(req.ip, { n: f.n + 1, hasta: ahora + 15 * 60 * 1000 });
      return res.status(401).send(paginaEntrada("La clave no es correcta."));
    }
    res.redirect(303, req.body.ir === "tienda" ? panelTienda() : panel());
  });
  console.log("SERVICIO DE PRUEBAS: datos temporales y pagos reales bloqueados");
};
module.exports.comprobarEntorno = comprobarEntorno;
