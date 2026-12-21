// facturacion.js
// Conexión abierta para que el programa de facturación que YA usa el negocio
// (cualquiera) recoja las ventas pagadas y devuelva el número de la factura.
//
// Tapin no emite facturas ni calcula impuestos: los emite el programa del
// negocio, con su NIT. Tapin entrega la venta y guarda el número.
//
//   Programa -> GET  /api/facturacion/v1/ventas               ventas por facturar
//   Programa -> POST /api/facturacion/v1/ventas/:id/factura   { numero, enlace }
//   Programa -> POST /api/facturacion/v1/ventas/:id/error     { mensaje }
//   Programa -> POST /api/facturacion/v1/ventas/:id/anulacion { numero }
//
// El programa pregunta a Tapin (y no al revés): así Tapin nunca se conecta a
// direcciones que escriba otra persona. La clave es de un solo negocio, solo se
// guarda su huella y el dueño la puede quitar cuando quiera.

const crypto = require("crypto");

const TIPOS_DOCUMENTO = { CC: "Cédula", NIT: "NIT", CE: "Cédula de extranjería", PP: "Pasaporte" };
const MAX_POR_PAGINA = 100;
const huella = (x) => crypto.createHash("sha256").update(String(x)).digest("hex");
const iguales = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const texto = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const activa = (rest) => !!(rest && rest.facturacion && rest.facturacion.activa);

// Datos para la factura que escribe el cliente. undefined = no la pidió,
// null = los escribió mal.
function leerCliente(d) {
  if (d === undefined || d === null) return undefined;
  if (typeof d !== "object") return null;
  const c = {
    tipoDocumento: Object.prototype.hasOwnProperty.call(TIPOS_DOCUMENTO, d.tipo) ? d.tipo : "",
    documento: texto(d.documento, 24).replace(/[.\s]/g, ""),
    nombre: texto(d.nombre, 100),
    correo: texto(d.correo, 120),
  };
  const bien = c.tipoDocumento && /^[A-Za-z0-9-]{4,20}$/.test(c.documento) && c.nombre.length >= 3
    && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(c.correo);
  return bien ? c : null;
}

// "pendiente", "facturada", "anular" (se canceló después de facturar),
// "anulada" o "" (no hay nada que facturar).
function estadoFactura(o) {
  if (!o.facturar) return "";
  const vale = o.pagado && o.estado !== "cancelado" && o.total > 0;
  if (o.factura) return vale ? "facturada" : "anular";
  return vale ? "pendiente" : o.facturasAnuladas ? "anulada" : "";
}

function medioDePago(o) {
  if (o.pagoTx) return "En línea";
  if (o.pagoCuenta) return "Cuenta por partes";
  return !o.pago || o.pago === "Al final" ? "En el local" : o.pago;
}

function ventaParaPrograma(rest, o) {
  const codigoActual = new Map((rest.productos || []).map((p) => [p.id, p.codigo || ""]));
  return {
    id: o.id, numero: o.numero, fecha: o.creadaEl, estado: estadoFactura(o), moneda: "COP",
    productos: (o.items || []).map((i) => ({
      codigo: codigoActual.get(i.id) || i.codigo || "", nombre: i.nombre, cantidad: i.cantidad,
      precioUnitario: i.precio, total: i.precio * i.cantidad,
    })),
    subtotal: (o.total || 0) - (o.propina || 0), propina: o.propina || 0, total: o.total,
    medioPago: medioDePago(o), sistemaPago: o.pagoTx ? o.pagadoCon || "" : "",
    cliente: o.clienteFactura || null, // null = el cliente no pidió factura a su nombre
    factura: o.factura ? { numero: o.factura.numero, enlace: o.factura.enlace || "" } : null,
  };
}

function montar(app, d) {
  const { leerRestaurante, guardarRestaurante, todosRestaurantes, leerComandas, guardarComandas, anotar,
    exigirDueno, rutaPanel, urlPanel, quienPanel, paginaMensaje, pagina, escaparHtml: e, pesos } = d;

  // ---------- Guardar el resultado de una venta (programa o dueño) ----------
  function anotarFactura(slug, id, datos, quien) {
    const comandas = leerComandas(slug);
    const o = comandas.ordenes.find((x) => x.id === id);
    if (!o || !o.facturar) return { estado: 404, error: "Venta no encontrada." };
    const numero = texto(datos.numero, 40);
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._/-]*$/.test(numero)) return { estado: 400, error: "Falta el número de la factura." };
    if (o.factura) {
      if (o.factura.numero === numero) return { repetida: true };
      return { estado: 409, error: `Esta venta ya tiene la factura ${o.factura.numero}. No la factures dos veces.` };
    }
    if ((o.facturasAnuladas || []).some((f) => f.numero === numero)) return { repetida: true };
    // Si la venta se canceló o se deshizo su pago mientras el programa facturaba, se
    // guarda igual: la factura existe y queda "por anular".
    if (!o.pagado && !o.pagoAnulado && o.estado !== "cancelado") return { estado: 409, error: "Esta venta todavía no está pagada." };
    let enlace = texto(datos.enlace, 500);
    try { if (enlace && new URL(enlace).protocol !== "https:") enlace = ""; } catch { enlace = ""; }
    o.factura = { numero, ...(enlace ? { enlace } : {}), cuando: new Date().toISOString(), quien };
    delete o.errorFactura;
    guardarComandas(slug, comandas);
    avisarFactura(slug, o).catch(() => {});
    return {};
  }

  // La factura ya existe: le llega al cliente (si dejó su correo) y al negocio.
  // El programa del negocio también suele mandarla; esto es para que nadie se quede sin ella.
  async function avisarFactura(slug, o) {
    if (o.estado === "cancelado") return;
    const negocio = d.nombreDe(slug) || "el negocio";
    const f = o.factura;
    const boton = f.enlace ? `<p><a href="${e(f.enlace)}" style="display:inline-block;background:#155C2C;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;">Ver factura</a></p>` : "";
    const detalle = `<ul>${(o.items || []).map((i) => `<li>${i.cantidad} × ${e(i.nombre)}: ${pesos(i.precio * i.cantidad)}</li>`).join("")}</ul>`
      + `${o.propina ? `<p>Propina: ${pesos(o.propina)}</p>` : ""}<p><b>Total: ${pesos(o.total)}</b></p>`;
    const c = o.clienteFactura;
    if (c && c.correo) {
      await d.enviarEmail(c.correo, `Tu factura de ${negocio}: ${f.numero}`, `
        <p>Hola, ${e(c.nombre)}.</p>
        <p>Esta es tu factura electrónica <b>${e(f.numero)}</b> de <b>${e(negocio)}</b>, por tu pedido #${e(String(o.numero))}.</p>
        ${boton}${detalle}
        <p style="color:#666;font-size:13px;">La factura la emitió ${e(negocio)} con su programa de facturación. Si algo está mal, escríbele al negocio.</p>`).catch(() => {});
    }
    // Al dueño solo si la devolvió su programa (si la anotó él, ya la conoce) y no apagó las copias.
    const rest = leerRestaurante(slug);
    const dueno = f.quien === "Programa" && !(rest.facturacion && rest.facturacion.sinCopia) && d.correoDe ? d.correoDe(slug) : "";
    if (dueno) {
      await d.enviarEmail(dueno, `Factura ${f.numero} lista: pedido #${o.numero}`, `
        <p>Tu programa de facturación devolvió la factura <b>${e(f.numero)}</b> del pedido #${e(String(o.numero))} (${pesos(o.total)}).</p>
        ${c ? `<p>A nombre de ${e(c.nombre)}, ${e(TIPOS_DOCUMENTO[c.tipoDocumento] || c.tipoDocumento)} ${e(c.documento)}. ${c.correo ? "También se la enviamos a su correo." : ""}</p>` : "<p>Sin datos del cliente (consumidor final).</p>"}
        ${boton}
        <p style="color:#666;font-size:13px;">El cliente también la ve en la página de su pedido. Todas tus facturas están en tu panel, en Facturación.</p>`).catch(() => {});
    }
  }

  // ==================== CONEXIÓN DEL PROGRAMA ====================
  const usos = new Map(); // freno: pedidos por clave y fallos por IP, por minuto
  function pasa(clave, max) {
    const ahora = Date.now();
    if (usos.size > 5000) for (const [k, u] of usos) if (u.hasta < ahora) usos.delete(k);
    const u = usos.get(clave);
    if (!u || u.hasta < ahora) { usos.set(clave, { n: 1, hasta: ahora + 60000 }); return true; }
    u.n += 1;
    return u.n <= max;
  }
  const excedido = (clave, max) => { const u = usos.get(clave); return !!u && u.hasta > Date.now() && u.n >= max; };

  function exigirPrograma(req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    const porIp = `ip:${req.ip}`;
    if (excedido(porIp, 20)) return res.status(429).json({ error: "Demasiados intentos con clave equivocada. Espera un minuto." });
    const m = /^Bearer\s+tfac_([a-f0-9]{16})_([A-Za-z0-9_-]{43})$/.exec(String(req.get("authorization") || "").trim());
    const hallado = m && Object.entries(todosRestaurantes()).find(([, r]) => activa(r) && r.facturacion.clave && r.facturacion.clave.id === m[1]);
    if (!hallado || !iguales(huella(m[2]), hallado[1].facturacion.clave.huella)) {
      pasa(porIp, 20);
      return res.status(401).json({ error: "Clave no válida. Pídele al negocio una clave nueva." });
    }
    if (!pasa(`clave:${m[1]}`, 120)) return res.status(429).json({ error: "Máximo 120 consultas por minuto." });
    [req.slugFactura] = hallado;
    // Para que el dueño vea que su programa sí está conectado (sin escribir en cada consulta).
    const { clave } = hallado[1].facturacion;
    if (!clave.usada || Date.now() - Date.parse(clave.usada) > 10 * 60 * 1000) {
      const rest = leerRestaurante(req.slugFactura);
      rest.facturacion.clave.usada = new Date().toISOString();
      guardarRestaurante(req.slugFactura, rest);
    }
    next();
  }
  const API = "/api/facturacion/v1";

  app.get(`${API}/ventas`, exigirPrograma, (req, res) => {
    const pedido = req.query.estado === undefined ? "pendiente" : String(req.query.estado);
    if (!["pendiente", "facturada", "anular", "anulada"].includes(pedido)) return res.status(400).json({ error: "estado debe ser pendiente, facturada, anular o anulada." });
    const rest = leerRestaurante(req.slugFactura);
    const todas = leerComandas(req.slugFactura).ordenes.filter((o) => estadoFactura(o) === pedido);
    res.json({
      negocio: d.nombreDe(req.slugFactura), preciosIncluyenImpuestos: true, total: todas.length, hayMas: todas.length > MAX_POR_PAGINA,
      ventas: todas.slice(0, MAX_POR_PAGINA).map((o) => ventaParaPrograma(rest, o)),
    });
  });
  app.post(`${API}/ventas/:id/factura`, exigirPrograma, (req, res) => {
    const r = anotarFactura(req.slugFactura, req.params.id, req.body || {}, "Programa");
    if (r.error) return res.status(r.estado).json({ error: r.error });
    res.json({ ok: true, repetida: !!r.repetida });
  });
  app.post(`${API}/ventas/:id/error`, exigirPrograma, (req, res) => {
    const comandas = leerComandas(req.slugFactura);
    const o = comandas.ordenes.find((x) => x.id === req.params.id && x.facturar);
    if (!o) return res.status(404).json({ error: "Venta no encontrada." });
    if (o.factura) return res.status(409).json({ error: "Esta venta ya tiene factura." });
    o.errorFactura = texto((req.body || {}).mensaje, 200) || "Tu programa no pudo facturar esta venta.";
    guardarComandas(req.slugFactura, comandas);
    res.json({ ok: true });
  });
  app.post(`${API}/ventas/:id/anulacion`, exigirPrograma, (req, res) => {
    const comandas = leerComandas(req.slugFactura);
    const o = comandas.ordenes.find((x) => x.id === req.params.id && x.facturar);
    if (!o) return res.status(404).json({ error: "Venta no encontrada." });
    if (estadoFactura(o) === "anulada") return res.json({ ok: true, repetida: true });
    if (estadoFactura(o) !== "anular") return res.status(409).json({ error: "Esta venta no está por anular." });
    const numero = texto((req.body || {}).numero, 40);
    if (!numero) return res.status(400).json({ error: "Falta el número de la nota crédito." });
    // Si el pedido se vuelve a pagar, queda otra vez "por facturar".
    (o.facturasAnuladas = o.facturasAnuladas || []).push({ ...o.factura, anulacion: numero, anuladaEl: new Date().toISOString() });
    delete o.factura;
    guardarComandas(req.slugFactura, comandas);
    res.json({ ok: true });
  });

  // Instrucciones públicas para el proveedor del programa. No traen datos de nadie.
  app.get("/conectar-facturacion", (req, res) => {
    const base = `${req.protocol}://${req.get("host")}${API}`;
    const ejemplo = {
      negocio: "Café de ejemplo", preciosIncluyenImpuestos: true, total: 1, hayMas: false,
      ventas: [{
        id: "9f2c…", numero: 14, fecha: "2026-12-20T18:05:00.000Z", estado: "pendiente", moneda: "COP",
        productos: [{ codigo: "CAP01", nombre: "Capuchino", cantidad: 2, precioUnitario: 8500, total: 17000 }],
        subtotal: 17000, propina: 1700, total: 18700, medioPago: "En línea", sistemaPago: "Bold",
        cliente: { tipoDocumento: "CC", documento: "1000000000", nombre: "Nombre de ejemplo", correo: "cliente@ejemplo.com" }, factura: null,
      }],
    };
    const cod = (x) => `<pre class="f-cod" tabindex="0">${e(x)}</pre>`;
    res.send(pagina("Conectar un programa de facturación con Tapin", `
      .content{max-width:760px;padding:32px 18px 80px;} .content h2{margin:30px 0 8px;}
      .f-cod{background:#062e1e;color:#f4faf6;border-radius:12px;padding:14px;overflow:auto;font-size:.88rem;line-height:1.5;}`, `
      <main class="content">
        <h1 class="titulo-pagina">Conecta tu programa de facturación con Tapin</h1>
        <p>Para el proveedor o el soporte técnico del programa. Tapin entrega cada venta pagada. Tu programa emite la factura y le devuelve el número a Tapin.</p>
        <h2>1. Usa la clave del negocio</h2>
        <p>El dueño la crea en su panel, en Facturación. Envíala en cada consulta, siempre desde tu servidor:</p>
        ${cod("Authorization: Bearer CLAVE_DEL_NEGOCIO")}
        <h2>2. Recoge las ventas por facturar</h2>
        <p>Consulta cada minuto. Vienen de la más antigua a la más nueva, máximo ${MAX_POR_PAGINA} por consulta.</p>
        ${cod(`GET ${base}/ventas`)}
        ${cod(JSON.stringify(ejemplo, null, 2))}
        <ul>
          <li><b>precioUnitario</b> es el precio final de la carta, con impuestos incluidos. El impuesto de cada producto lo define tu programa, según su <b>codigo</b>.</li>
          <li><b>propina</b> es voluntaria y va separada de los productos.</li>
          <li><b>cliente</b> viene en <b>null</b> cuando no pidió factura a su nombre.</li>
        </ul>
        <h2>3. Devuelve el número de la factura</h2>
        ${cod(`POST ${base}/ventas/ID_DE_LA_VENTA/factura\nContent-Type: application/json\n\n{ "numero": "FE-1024", "enlace": "https://…/factura.pdf" }`)}
        <p>Envía en <b>enlace</b> la dirección (https) donde se ve o descarga la factura. Tapin se la muestra al cliente en la página de su pedido y se la manda a su correo, con ese enlace.</p>
        <p>Guarda el <b>id</b> de la venta en tu programa antes de facturar, para no emitir dos facturas si se corta la conexión. Repetir el mismo número no causa problema. Un número distinto se rechaza con el código 409.</p>
        <h2>4. Si algo falla</h2>
        ${cod(`POST ${base}/ventas/ID_DE_LA_VENTA/error\n\n{ "mensaje": "Falta el código del producto Capuchino" }`)}
        <p>El dueño verá ese mensaje en su panel. La venta sigue pendiente.</p>
        <h2>5. Ventas canceladas después de facturar</h2>
        ${cod(`GET ${base}/ventas?estado=anular\nPOST ${base}/ventas/ID_DE_LA_VENTA/anulacion\n\n{ "numero": "NC-12" }`)}
        <p class="r-suave">Límite: 120 consultas por minuto por negocio.</p>
      </main>`));
  });

  // ==================== PANEL DEL DUEÑO ====================
  const volver = (req, res) => res.redirect(303, urlPanel(req) + "#facturacion");
  app.post(`${rutaPanel}/facturacion/activa`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    const si = req.body.activa === "si";
    rest.facturacion = { ...(rest.facturacion || {}), activa: si };
    if (!si) delete rest.facturacion.clave; // apagar también desconecta el programa
    anotar(rest, quienPanel(req), si ? "Activó Facturación" : "Apagó Facturación y desconectó su programa");
    guardarRestaurante(req.params.slug, rest);
    volver(req, res);
  });
  app.post(`${rutaPanel}/facturacion/desconectar`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    if (rest.facturacion && rest.facturacion.clave) {
      delete rest.facturacion.clave;
      anotar(rest, quienPanel(req), "Desconectó su programa de facturación");
      guardarRestaurante(req.params.slug, rest);
    }
    volver(req, res);
  });
  // La clave se muestra UNA vez, en esta respuesta. Solo se guarda su huella.
  app.post(`${rutaPanel}/facturacion/clave`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    if (!activa(rest)) return paginaMensaje(res, 409, "Primero activa Facturación", "Vuelve al panel y toca Activar.");
    const id = crypto.randomBytes(8).toString("hex"), secreto = crypto.randomBytes(32).toString("base64url");
    const programa = texto(req.body.programa, 40);
    rest.facturacion.clave = { id, huella: huella(secreto), creada: new Date().toISOString(), ...(programa ? { programa } : {}) };
    anotar(rest, quienPanel(req), "Creó una clave para su programa de facturación");
    guardarRestaurante(req.params.slug, rest);
    const guia = `${req.protocol}://${req.get("host")}/conectar-facturacion`;
    const mensaje = `Hola. Recibo pedidos y pagos con Tapin y quiero que esas ventas se facturen solas en ${programa || "el programa que uso con ustedes"}.\n\n`
      + `Instrucciones para conectarlo: ${guia}\nClave de mi negocio: tfac_${id}_${secreto}\n\n¿Me ayudan a conectarlo? Gracias.`;
    res.send(pagina("Clave de facturación", ".content{max-width:560px;}", `
      <main class="content">
        <h1 class="titulo-pagina">Envíale esto a tu proveedor</h1>
        <div class="r-caja">
          <p>Copia el mensaje y mándaselo al soporte de ${programa ? `<b>${e(programa)}</b>` : "tu programa de facturación"}. Ellos hacen la conexión.</p>
          <textarea class="r-campo" id="f-mensaje" rows="10" readonly aria-label="Mensaje para tu proveedor">${e(mensaje)}</textarea>
          <button type="button" class="r-btn" id="f-copiar">Copiar mensaje</button>
          <p class="r-suave" style="margin-top:14px;"><b>Cópialo ahora: la clave no se vuelve a mostrar.</b> Permite ver tus ventas y los datos de factura de tus clientes. Envíala solo a tu proveedor. Si se pierde, crea otra y la anterior deja de servir.</p>
        </div>
        <a class="r-btn claro" style="display:block;text-align:center;text-decoration:none;" href="${e(urlPanel(req))}#facturacion">Volver al panel</a>
      </main>
      <script>document.getElementById("f-copiar").onclick=async function(){var t=document.getElementById("f-mensaje");try{await navigator.clipboard.writeText(t.value);}catch(_){t.select();document.execCommand("copy");}this.textContent="Copiado";};</script>`));
  });
  app.post(`${rutaPanel}/facturacion/copia`, exigirDueno, (req, res) => {
    const rest = leerRestaurante(req.params.slug);
    if (!activa(rest)) return volver(req, res);
    const si = req.body.copia === "si";
    if (si) delete rest.facturacion.sinCopia; else rest.facturacion.sinCopia = true;
    anotar(rest, quienPanel(req), si ? "Pidió copia de cada factura por correo" : "Dejó de recibir copia de las facturas por correo");
    guardarRestaurante(req.params.slug, rest);
    volver(req, res);
  });
  app.post(`${rutaPanel}/facturacion/venta/:id`, exigirDueno, (req, res) => {
    const r = anotarFactura(req.params.slug, req.params.id, { numero: req.body.numero }, quienPanel(req));
    if (r.error) return paginaMensaje(res, r.estado, "No se pudo guardar", r.error);
    volver(req, res);
  });

  function cuantas(slug, estado) {
    return leerComandas(slug).ordenes.filter((o) => estadoFactura(o) === estado).length;
  }

  // Sección "Facturación" del panel. `url` ya escapa la dirección.
  function seccion({ slug, rest, url, fecha, tablero }) {
    const abrir = `<section class="p-seccion" id="facturacion" data-seccion><h2>Facturación</h2>
        <p class="r-suave">Sigue facturando con el programa que ya usas. Tapin le entrega cada venta pagada.</p>`;
    if (!activa(rest)) {
      return `${abrir}
        <div class="r-caja">
          <p><b>Al activarla:</b></p>
          <ul><li>Tu cliente puede pedir factura a su nombre.</li>
            <li>Cada venta pagada queda en la lista “Por facturar”.</li>
            <li>Puedes conectar tu programa para no digitar nada.</li></ul>
          <p class="r-suave">La factura la emite tu programa, con tu NIT. Tapin no emite facturas. Solo cuentan los pedidos nuevos.</p>
          <form method="POST" action="${url("/facturacion/activa")}"><input type="hidden" name="activa" value="si"><button type="submit" class="r-btn">Activar Facturación</button></form>
        </div></section>`;
    }
    const { clave } = rest.facturacion;
    const ventas = leerComandas(slug).ordenes;
    const de = (x) => ventas.filter((o) => estadoFactura(o) === x);
    const pendientes = de("pendiente"), anular = de("anular"), facturadas = de("facturada");
    const sinCodigo = rest.productos.filter((p) => !p.codigo).length;
    const conectado = clave && clave.usada;
    const filaVenta = (o) => {
      const v = ventaParaPrograma(rest, o), c = v.cliente;
      return `<details class="r-caja">
          <summary><b>Pedido #${e(String(v.numero))}</b> · ${pesos(v.total)} · ${e(fecha(v.fecha))}${c ? " · <b>Con datos</b>" : ""}</summary>
          ${o.errorFactura ? `<div class="r-error" role="alert">Tu programa respondió: ${e(o.errorFactura)}</div>` : ""}
          <ul>${v.productos.map((p) => `<li>${p.cantidad} × ${e(p.nombre)}${p.codigo ? ` (${e(p.codigo)})` : ""}: ${pesos(p.total)}</li>`).join("")}</ul>
          <p>${v.propina ? `Productos: ${pesos(v.subtotal)}<br>Propina: ${pesos(v.propina)}<br>` : ""}Pago: ${e(v.medioPago)}${v.sistemaPago ? ` (${e(v.sistemaPago)})` : ""}</p>
          <p>${c ? `<b>Factura a nombre de:</b> ${e(c.nombre)}<br>${e(TIPOS_DOCUMENTO[c.tipoDocumento] || c.tipoDocumento)} ${e(c.documento)}<br>${e(c.correo)}` : "No pidió factura a su nombre."}</p>
          <form method="POST" action="${url(`/facturacion/venta/${o.id}`)}">
            <label>Número de la factura<input class="r-campo" name="numero" required maxlength="40" autocomplete="off" placeholder="Ej: FE-1024"></label>
            <button type="submit" class="r-btn claro">Ya la facturé</button></form>
        </details>`;
    };
    return `${abrir}
        ${tablero([
    [pendientes.length, "por facturar", pendientes.length ? "t-aviso" : "t-bien"],
    [facturadas.length, "facturadas"],
    [anular.length, "por anular", anular.length ? "t-aviso" : ""],
    [conectado ? "Sí" : clave ? "Esperando" : "No", "programa conectado", conectado ? "t-bien" : ""],
  ], "Cifras de facturación")}
        <div class="r-caja">
          <p><b>Así llega cada factura</b></p>
          <ol>
            <li>El cliente paga. Si quiere factura a su nombre, escribe sus datos al pedir.</li>
            <li>Tu programa de facturación recoge la venta, hace la factura con tu NIT y se la devuelve a Tapin.</li>
            <li>El cliente la ve en la página de su pedido y le llega a su correo. Tú la ves aquí${rest.facturacion.sinCopia ? "" : " y te llega una copia"}.</li>
          </ol>
          <form method="POST" action="${url("/facturacion/copia")}"><input type="hidden" name="copia" value="${rest.facturacion.sinCopia ? "si" : "no"}">
            <button type="submit" class="r-btn claro">${rest.facturacion.sinCopia ? "Recibir copia de cada factura en mi correo" : "No enviarme copia por correo"}</button></form>
        </div>
        <div class="r-caja">
          <div class="r-fila"><b>${clave ? e(clave.programa || "Tu programa") : "Conecta tu programa"}</b><span class="cobro-estado${conectado ? " si" : ""}">${conectado ? "Conectado" : clave ? "Esperando" : "Sin conectar"}</span></div>
          ${conectado ? `<p class="r-suave">Última consulta: ${e(fecha(clave.usada))}.</p>`
    : clave ? `<p>Ya creaste la clave el ${e(fecha(clave.creada))}. Falta que tu proveedor haga la conexión.</p>`
      : `<p>Sirve con cualquier programa cuyo proveedor acepte conectarse. Te damos un mensaje listo para enviarle.</p>`}
          <form method="POST" action="${url("/facturacion/clave")}"${clave ? ` data-confirmar="La clave actual dejará de servir y tu programa quedará desconectado hasta que le des la nueva. ¿Continuar?"` : ""}>
            <label>¿Qué programa usas para facturar?<input class="r-campo" name="programa" maxlength="40" autocomplete="off" placeholder="Escribe el nombre" value="${e((clave && clave.programa) || "")}"></label>
            <button type="submit" class="r-btn${clave ? " claro" : ""}">${clave ? "Crear otra clave" : "Crear mensaje para mi proveedor"}</button></form>
          ${clave ? `<form method="POST" action="${url("/facturacion/desconectar")}" data-confirmar="Tu programa ya no podrá recoger ventas. ¿Desconectarlo?" style="margin-top:10px;"><button type="submit" class="r-btn rojo">Desconectar</button></form>` : ""}
          ${sinCodigo ? `<p class="r-suave" style="margin-top:14px;">${sinCodigo === 1 ? "Falta el código de 1 producto" : `Faltan los códigos de ${sinCodigo} productos`}. Escribe en <a href="#menu">Menú</a> el mismo código que tienen en tu programa, para que los reconozca.</p>` : ""}
        </div>
        ${anular.length ? `<h3 class="p-sub">Por anular</h3><p class="r-suave">Se cancelaron después de facturar. Anula la factura en tu programa.</p>
        ${anular.map((o) => `<div class="r-caja r-fila"><span><b>Factura ${e(o.factura.numero)}</b><br><span class="r-suave">Pedido #${e(String(o.numero))} · ${pesos(o.total)}</span></span></div>`).join("")}` : ""}
        <h3 class="p-sub">Por facturar</h3>
        ${pendientes.length ? pendientes.slice(0, 50).map(filaVenta).join("") + (pendientes.length > 50 ? `<p class="r-suave">Se muestran las 50 más antiguas de ${pendientes.length}.</p>` : "")
    : `<div class="r-caja"><p class="r-suave">No hay ventas por facturar. Aparecen aquí cuando un pedido queda pagado.</p></div>`}
        ${facturadas.length ? `<h3 class="p-sub">Últimas facturas</h3>
        ${facturadas.slice().sort((a, b) => String(b.factura.cuando).localeCompare(String(a.factura.cuando))).slice(0, 15).map((o) => `<div class="r-caja r-fila"><span><b>Factura ${e(o.factura.numero)}</b><br><span class="r-suave">Pedido #${e(String(o.numero))} · ${pesos(o.total)} · ${e(fecha(o.factura.cuando))}${o.clienteFactura ? ` · ${e(o.clienteFactura.nombre)}` : ""}</span></span>${o.factura.enlace ? `<a class="r-btn claro" style="text-decoration:none;margin:0;" href="${e(o.factura.enlace)}" target="_blank" rel="noopener noreferrer">Ver</a>` : ""}</div>`).join("")}` : ""}
        <form method="POST" action="${url("/facturacion/activa")}" data-confirmar="Se desconectará tu programa y los pedidos nuevos no entrarán a la lista. ¿Apagar Facturación?" style="margin-top:18px;">
          <input type="hidden" name="activa" value="no"><button type="submit" class="r-btn claro">Apagar Facturación</button></form>
        </section>`;
  }
  return { seccion, cuantas };
}

module.exports = { montar, activa, leerCliente, estadoFactura, TIPOS_DOCUMENTO };
