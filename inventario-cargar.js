"use strict";
// inventario-cargar.js
// Cargar productos al inventario sin digitar, de tres formas:
//   1. La lista que ya tiene el negocio (Excel o CSV de su programa de caja).
//   2. La factura electrónica del proveedor (.zip o .xml de la DIAN): suma lo que llegó.
//   3. Escanear con un lector de códigos o con la cámara del celular.
// Los archivos se leen en el navegador del dueño. Al servidor solo llegan las filas
// que el dueño ya revisó, y se guardan todas o ninguna.

const CODIGO = /^[A-Za-z0-9._/-]{1,40}$/;
const MAX_ALIAS = 3000; // "esta línea de este proveedor es tal producto"
const MAX_FACTURAS = 500; // facturas ya sumadas, para no sumarlas dos veces
const normal = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const nitDe = (n) => String(n || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 30);

function montarCarga(app, alm, h) {
  const { leerRestaurante, guardarRestaurante, anotar, exigirDueno, rutaPanel, urlPanel, quienPanel, pagina, paginaMensaje,
    escaparHtml: e, jsonScript, logoSvg, nombreDe, datosProducto, MAX_PRODUCTOS, aleatorio, texto, cantidadValida, tiene, redondo,
    contar, conInventario } = h;
  const ruta = `${rutaPanel}/inventario/cargar`;
  const vacio = (v) => v === undefined || v === null || v === "";
  const comoTexto = (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : texto(v, 30));
  const precioDe = (v) => {
    const d = datosProducto({ nombre: "x", categoria: "x", precio: typeof v === "number" ? String(Math.round(v)) : texto(v, 30) });
    return d ? d.precio : null;
  };

  function datosPagina(slug) {
    const rest = leerRestaurante(slug), inv = alm.ver(slug);
    return {
      productos: alm.lista(slug, rest).map(({ id, nombre, categoria, precio, quedan, barras, codigo }) => ({ id, nombre, categoria, precio, quedan, barras, codigo })),
      alias: inv.alias || {}, max: MAX_PRODUCTOS,
    };
  }
  function nuevoProducto(rest, n) {
    const nombre = texto(n && n.nombre, 80);
    if (rest.productos.length >= MAX_PRODUCTOS) return { error: `tu catálogo llegó al máximo de ${MAX_PRODUCTOS} productos.` };
    const datos = datosProducto({ nombre, categoria: texto(n.categoria, 40) || "Productos", precio: typeof n.precio === "number" ? String(Math.round(n.precio)) : texto(n.precio, 30) });
    if (!datos) return { error: `${nombre || "el producto nuevo"} necesita nombre y precio de venta.` };
    const p = { id: aleatorio(6), disponible: true, ...datos };
    rest.productos.push(p);
    return { p };
  }
  function ponerCodigo(inv, p, barras) {
    const b = texto(barras, 40);
    if (!b) return null;
    if (!CODIGO.test(b)) return `${p.nombre}: el código solo puede tener letras, números y guiones.`;
    (tiene(inv.productos, p.id) ? inv.productos[p.id] : (inv.productos[p.id] = {})).barras = b;
    return null;
  }
  function codigosRepetidos(rest, inv) {
    const vistos = new Map();
    for (const p of rest.productos) {
      const b = tiene(inv.productos, p.id) && (inv.productos[p.id].barras || "").toLowerCase();
      if (!b) continue;
      if (vistos.has(b)) return `${p.nombre} y ${vistos.get(b)} tienen el mismo código de barras.`;
      vistos.set(b, p.nombre);
      inv.desconocidos = inv.desconocidos.filter((c) => c.toLowerCase() !== b);
    }
    return null;
  }
  function sumarLlegada(inv, p, n, motivo, quien) {
    const x = tiene(inv.productos, p.id) ? inv.productos[p.id] : (inv.productos[p.id] = {});
    if (typeof x.stock !== "number") x.stock = 0;
    alm.mover(inv, { id: p.id, nombre: p.nombre, delta: n, motivo, quien });
  }
  function terminar(req, res, rest, inv, que, extra) {
    const error = codigosRepetidos(rest, inv);
    if (error) return res.status(400).json({ error });
    anotar(rest, quienPanel(req), que);
    guardarRestaurante(req.params.slug, rest);
    alm.guardar(req.params.slug, inv);
    res.json({ ok: true, ...extra, ...datosPagina(req.params.slug) });
  }

  // ---------- 1. Lista desde Excel o CSV ----------
  app.post(`${ruta}/lista`, exigirDueno, conInventario, (req, res) => {
    const filas = req.body && req.body.filas;
    if (!Array.isArray(filas) || !filas.length || filas.length > MAX_PRODUCTOS) return res.status(400).json({ error: `Sube entre 1 y ${MAX_PRODUCTOS} productos a la vez.` });
    const rest = leerRestaurante(req.params.slug), inv = alm.leer(req.params.slug), quien = quienPanel(req);
    const porCodigo = new Map(), porNombre = new Map();
    for (const p of rest.productos) {
      const b = tiene(inv.productos, p.id) && inv.productos[p.id].barras;
      if (p.codigo) porCodigo.set(p.codigo.toLowerCase(), p);
      if (b) porCodigo.set(b.toLowerCase(), p);
      porNombre.set(normal(p.nombre), p);
    }
    const vistos = new Set();
    let nuevos = 0, actualizados = 0;
    for (const [i, f] of filas.entries()) {
      const mal = (q) => res.status(400).json({ error: `Fila ${i + 1}: ${q}` });
      if (!f || typeof f !== "object") return mal("no se entiende.");
      const nombre = texto(f.nombre, 80), barras = texto(f.barras, 40);
      let p = (barras && porCodigo.get(barras.toLowerCase())) || (nombre && porNombre.get(normal(nombre)));
      if (!p) {
        if (!nombre) return mal("falta el nombre.");
        const r = nuevoProducto(rest, { nombre, precio: f.precio, categoria: f.categoria });
        if (r.error) return mal(r.error);
        p = r.p;
        nuevos++;
        porNombre.set(normal(p.nombre), p);
      } else {
        if (!vacio(f.precio)) {
          const v = precioDe(f.precio);
          if (v === null) return mal(`${p.nombre}: revisa el precio.`);
          p.precio = v;
        }
        actualizados++;
      }
      if (vistos.has(p.id)) return mal(`${p.nombre} aparece dos veces en la lista.`);
      vistos.add(p.id);
      const err = ponerCodigo(inv, p, barras);
      if (err) return mal(err);
      const lugar = texto(f.pasillo, 20);
      if (lugar && /^[\p{L}\p{N} .#-]+$/u.test(lugar)) (tiene(inv.productos, p.id) ? inv.productos[p.id] : (inv.productos[p.id] = {})).pasillo = lugar;
      if (barras) porCodigo.set(barras.toLowerCase(), p);
      if (!vacio(f.cantidad)) {
        const n = cantidadValida(comoTexto(f.cantidad));
        if (n === null) return mal(`${p.nombre}: revisa la cantidad.`);
        contar(inv, p, n, "Lista subida", quien);
      }
    }
    terminar(req, res, rest, inv, `Subió una lista de ${filas.length} productos (${nuevos} nuevos)`, { nuevos, actualizados });
  });

  // ---------- 2. Factura electrónica del proveedor ----------
  app.post(`${ruta}/factura`, exigirDueno, conInventario, (req, res) => {
    const b = req.body || {}, f = b.factura || {}, lineas = b.lineas;
    const nit = nitDe(f.nit), numero = texto(f.numero, 40), proveedor = texto(f.proveedor, 80) || "el proveedor";
    if (!numero || !Array.isArray(lineas) || !lineas.length || lineas.length > 500) return res.status(400).json({ error: "La factura no trae productos." });
    const inv = alm.leer(req.params.slug);
    inv.alias = inv.alias || {};
    inv.facturas = inv.facturas || [];
    const llaveFactura = `${nit}|${numero}`.toLowerCase();
    const ya = inv.facturas.find((x) => x.llave === llaveFactura);
    if (ya) {
      const cuando = new Date(ya.cuando).toLocaleDateString("es-CO", { day: "numeric", month: "long", timeZone: "America/Bogota" });
      return res.status(409).json({ error: `La factura ${numero} de ${proveedor} ya se sumó el ${cuando}. No se suma dos veces.` });
    }
    const rest = leerRestaurante(req.params.slug), quien = quienPanel(req);
    const motivo = `Factura ${numero} de ${proveedor}`.slice(0, 120);
    let sumadas = 0;
    for (const [i, l] of lineas.entries()) {
      const mal = (q) => res.status(400).json({ error: `Producto ${i + 1} de la factura: ${q}` });
      if (!l || typeof l !== "object") return mal("no se entiende.");
      const llave = texto(l.llave, 120);
      if (!llave) return mal("no se entiende.");
      if (l.accion === "omitir") { inv.alias[`${nit}|${llave}`] = { omitir: true }; continue; }
      if (l.accion !== "sumar") return mal("elige qué producto es.");
      const n = cantidadValida(comoTexto(l.cantidad)), por = cantidadValida(comoTexto(l.por));
      if (!n) return mal("revisa la cantidad.");
      if (!por) return mal("revisa cuántas unidades trae cada uno.");
      let p;
      if (l.nuevo) {
        const r = nuevoProducto(rest, l.nuevo);
        if (r.error) return mal(r.error);
        p = r.p;
        const err = ponerCodigo(inv, p, l.nuevo.barras);
        if (err) return mal(err);
      } else {
        p = rest.productos.find((x) => x.id === l.id);
        if (!p) return mal("ese producto ya no existe. Recarga la página.");
      }
      sumarLlegada(inv, p, redondo(n * por), motivo, quien);
      inv.alias[`${nit}|${llave}`] = { id: p.id, ...(por !== 1 ? { por } : {}) };
      sumadas++;
    }
    const llaves = Object.keys(inv.alias);
    for (const k of llaves.slice(0, Math.max(0, llaves.length - MAX_ALIAS))) delete inv.alias[k];
    inv.facturas.unshift({ llave: llaveFactura, numero, proveedor, cuando: new Date().toISOString(), productos: sumadas });
    inv.facturas = inv.facturas.slice(0, MAX_FACTURAS);
    terminar(req, res, rest, inv, `Sumó la factura ${numero} de ${proveedor}`, { sumadas });
  });

  // ---------- 3. Escanear ----------
  // Un código que Tapin no conoce: es de un producto que ya existe, o de uno nuevo.
  app.post(`${ruta}/codigo`, exigirDueno, conInventario, (req, res) => {
    const b = req.body || {};
    const rest = leerRestaurante(req.params.slug), inv = alm.leer(req.params.slug);
    if (!texto(b.barras, 40)) return res.status(400).json({ error: "Falta el código." });
    let p;
    if (b.id) {
      p = rest.productos.find((x) => x.id === b.id);
      if (!p) return res.status(409).json({ error: "Ese producto ya no existe. Recarga la página." });
    } else {
      const r = nuevoProducto(rest, b);
      if (r.error) return res.status(400).json({ error: r.error.charAt(0).toUpperCase() + r.error.slice(1) });
      p = r.p;
    }
    const err = ponerCodigo(inv, p, b.barras);
    if (err) return res.status(400).json({ error: err });
    terminar(req, res, rest, inv, b.id ? `Le puso código de barras a ${p.nombre}` : `Creó ${p.nombre} escaneando`, { id: p.id });
  });
  app.post(`${ruta}/escaneo`, exigirDueno, conInventario, (req, res) => {
    const b = req.body || {}, items = b.items, sumar = b.modo === "sumar";
    if (!Array.isArray(items) || !items.length || items.length > 2000) return res.status(400).json({ error: "Todavía no has escaneado nada." });
    const rest = leerRestaurante(req.params.slug), inv = alm.leer(req.params.slug), quien = quienPanel(req);
    for (const it of items) {
      const p = it && rest.productos.find((x) => x.id === it.id);
      if (!p) return res.status(409).json({ error: "Un producto ya no existe. Recarga la página." });
      const n = cantidadValida(comoTexto(it.n));
      if (n === null || (sumar && !n)) return res.status(400).json({ error: `${p.nombre}: revisa la cantidad.` });
      if (sumar) { sumarLlegada(inv, p, n, "Llegó mercancía (escaneada)", quien); continue; }
      // Como en el conteo a mano: lo vendido mientras se contaba no se pierde.
      const x = tiene(inv.productos, p.id) ? inv.productos[p.id] : null, visto = Number(it.antes);
      if (x && typeof x.stock === "number" && !vacio(it.antes) && Number.isFinite(visto)) {
        alm.mover(inv, { id: p.id, nombre: p.nombre, delta: redondo(n - visto), motivo: "Conteo escaneado", quien });
      } else contar(inv, p, n, "Conteo escaneado", quien);
    }
    terminar(req, res, rest, inv, sumar ? `Sumó mercancía escaneando (${items.length} productos)` : `Contó escaneando (${items.length} productos)`);
  });

  // ---------- La página ----------
  app.get(ruta, exigirDueno, (req, res) => {
    const { slug } = req.params;
    if (!alm.activo(slug)) return paginaMensaje(res, 409, "Primero activa el inventario", "Vuelve al panel, entra a Inventario y toca Activar inventario.");
    const ver = ["lista", "factura", "escanear"].includes(req.query.ver) ? req.query.ver : "lista";
    const pestana = (id, titulo, sub) => `<button type="button" role="tab" class="k-tab" id="t-${id}" aria-controls="v-${id}" aria-selected="${id === ver}"><b>${titulo}</b><span>${sub}</span></button>`;
    res.send(pagina(`Cargar productos — ${nombreDe(slug)}`, ESTILO, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <main class="content">
        <div class="r-fila" style="flex-wrap:wrap;margin-bottom:6px;">
          <h1 class="titulo-pagina">Cargar productos</h1>
          <a class="r-btn claro" style="text-decoration:none;" href="${e(urlPanel(req))}#inventario">Volver al panel</a>
        </div>
        <p class="r-suave">Sin digitar uno por uno. Elige cómo:</p>
        <div class="k-tabs" role="tablist" aria-label="Cómo cargar">
          ${pestana("lista", "Subir mi lista", "Excel o archivo de tu caja")}
          ${pestana("factura", "Llegó mercancía", "Factura del proveedor")}
          ${pestana("escanear", "Escanear", "Con la cámara o un lector")}
        </div>
        <div id="k-ok" class="k-ok" role="status" hidden></div>
        <div id="k-error" class="r-error" role="alert" hidden></div>

        <section id="v-lista" role="tabpanel" aria-labelledby="t-lista" class="r-caja" hidden>
          <h2 class="k-titulo">Sube la lista que ya tienes</h2>
          <p>Saca la lista de productos de tu programa de caja o de tu Excel. Tapin crea los que faltan y pone al día los que ya tienes.</p>
          <label class="k-zona"><b>Arrastra aquí tu archivo</b><span>o <u>elígelo en tu equipo</u>. Excel (.xlsx) o .csv</span><input type="file" id="l-archivo" accept=".xlsx,.csv,.txt,.tsv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
          <p class="r-suave">¿Lo tienes abierto en Excel? Selecciona las celdas, cópialas y pégalas aquí:</p>
          <textarea class="r-campo" id="l-pegar" rows="3" aria-label="Pega aquí las celdas copiadas de Excel" placeholder="Pega aquí las celdas de Excel"></textarea>
          <div id="l-revisar" hidden>
            <h3 class="k-sub">¿Qué hay en cada columna?</h3>
            <p class="r-suave">Tapin lo adivinó. Corrige si algo no está bien. Solo hacen falta el nombre y el precio; el código y la cantidad son opcionales.</p>
            <div id="l-columnas" class="k-columnas"></div>
            <p id="l-resumen" class="k-resumen" role="status"></p>
            <div class="k-tabla"><table id="l-tabla"></table></div>
            <div class="k-acciones"><button type="button" class="r-btn" id="l-guardar">Guardar productos</button></div>
            <p class="r-suave">La cantidad reemplaza lo que Tapin tenía de ese producto.</p>
          </div>
        </section>

        <section id="v-factura" role="tabpanel" aria-labelledby="t-factura" class="r-caja" hidden>
          <h2 class="k-titulo">Suma lo que llegó con la factura del proveedor</h2>
          <p>Tu proveedor te manda la factura electrónica al correo. Descarga el archivo <b>.zip</b> (o el <b>.xml</b>) que viene en ese correo y súbelo aquí. Tapin suma lo que llegó.</p>
          <label class="k-zona"><b>Arrastra aquí la factura</b><span>o <u>elígela en tu equipo</u>. El .zip o el .xml del correo</span><input type="file" id="f-archivo" accept=".zip,.xml,application/zip,application/xml,text/xml" multiple></label>
          <p class="r-suave">La primera vez te pregunta qué producto es cada línea. Después lo recuerda. Una factura no se puede sumar dos veces.</p>
          <div id="f-revisar" hidden>
            <h3 class="k-sub" id="f-titulo"></h3>
            <p class="r-suave">Si la factura dice “caja” o “paca”, escribe cuántas unidades trae cada una.</p>
            <div id="f-lineas"></div>
            <div class="k-acciones"><button type="button" class="r-btn" id="f-guardar">Sumar al inventario</button></div>
            <p class="r-suave" id="f-mas"></p>
          </div>
        </section>

        <section id="v-escanear" role="tabpanel" aria-labelledby="t-escanear" class="r-caja" hidden>
          <h2 class="k-titulo">Escanea los productos</h2>
          <div class="k-modo" role="radiogroup" aria-label="Qué estás haciendo">
            <label><input type="radio" name="e-modo" value="sumar" checked><b>Llegó mercancía</b><span>Suma lo que escanees</span></label>
            <label><input type="radio" name="e-modo" value="contar"><b>Estoy contando</b><span>Cambia la cantidad por lo que escanees</span></label>
          </div>
          <div class="k-escaner">
            <button type="button" class="r-btn" id="e-camara">Abrir la cámara</button>
            <input class="r-campo" id="e-codigo" inputmode="numeric" autocomplete="off" maxlength="40" placeholder="O pasa el lector, o escribe el código y Enter" aria-label="Código de barras">
          </div>
          <p class="r-suave" id="e-estado" role="status">Si tienes muchos iguales, escanea uno y escribe cuántos son.</p>
          <div id="e-nuevo" class="k-nuevo" hidden>
            <p><b>Este código no está en Tapin: <span id="e-nuevo-codigo"></span></b></p>
            <label>¿Es un producto que ya tienes?<select class="r-campo" id="e-nuevo-sel"></select></label>
            <div id="e-nuevo-datos">
              <p class="r-suave">Si es nuevo, escribe:</p>
              <label>Nombre<input class="r-campo" id="e-nuevo-nombre" maxlength="80" autocomplete="off"></label>
              <label>Precio de venta<input class="r-campo" id="e-nuevo-precio" inputmode="numeric" maxlength="15" autocomplete="off" placeholder="Ej.: 4500"></label>
            </div>
            <div class="k-botones"><button type="button" class="r-btn" id="e-nuevo-guardar">Guardar</button><button type="button" class="r-btn claro" id="e-nuevo-cancelar">No guardar este código</button></div>
          </div>
          <div id="e-lista"></div>
          <div class="k-acciones"><button type="button" class="r-btn" id="e-guardar" disabled>Sumar al inventario</button></div>
        </section>
      </main>
      <script>${CODIGO_CAMARA}${leerZip.toString()}${leerExcel.toString()}(${clienteCargar.toString()})(${jsonScript({ base: urlPanel(req, "/inventario/cargar"), ver, ...datosPagina(slug) })});</script>`));
  });
}

const ESTILO_CAMARA = `
      .cam-fondo{position:fixed;inset:0;z-index:1000;background:#000;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:18px;}
      .cam-fondo video{width:100%;max-width:560px;max-height:62vh;border-radius:16px;object-fit:cover;background:#111;}
      .cam-estado{font-size:1.2rem;font-weight:800;text-align:center;min-height:3em;margin:0;max-width:560px;}
      .cam-fondo .r-btn{min-width:200px;min-height:54px;font-size:1.1rem;}`;
const ESTILO = `
      .content{max-width:880px;padding:18px 16px 70px;}
      .k-tabs{display:flex;gap:4px;margin:10px 0 18px;border-bottom:1px solid var(--r-borde);overflow-x:auto;overflow-y:hidden;scrollbar-width:none;}
      .k-tab{font:inherit;text-align:left;cursor:pointer;background:none;color:var(--r-suave);border:0;border-bottom:3px solid transparent;padding:10px 14px 9px;display:flex;flex-direction:column;gap:1px;margin-bottom:-1px;white-space:nowrap;}
      .k-tab b{color:var(--r-texto);font-size:.98rem;}
      .k-tab span{font-size:.8rem;}
      .k-tab:hover b{color:#0d432b;}
      .k-tab[aria-selected=true]{border-bottom-color:#0d432b;}
      .k-tab[aria-selected=true] b{color:#0d432b;}
      html.tapin-dark .k-tab[aria-selected=true]{border-bottom-color:#8fd3ae;}
      html.tapin-dark .k-tab[aria-selected=true] b,html.tapin-dark .k-tab:hover b{color:#8fd3ae;}
      .k-tab:focus-visible{outline:3px solid #f2b632;outline-offset:-3px;border-radius:6px;}
      .k-titulo{margin:0 0 6px;font-size:1.2rem;}
      .k-sub{margin:22px 0 4px;font-size:1.02rem;}
      .k-ok{background:var(--r-tenue);border-left:4px solid #0d432b;border-radius:8px;padding:12px 14px;margin:0 0 14px;font-weight:600;}
      .k-zona{position:relative;display:flex;flex-direction:column;align-items:center;gap:4px;text-align:center;border:1.5px dashed var(--r-borde);border-radius:12px;padding:26px 16px;margin:14px 0 10px;cursor:pointer;transition:border-color .15s,background .15s;}
      .k-zona span{font-size:.88rem;color:var(--r-suave);}
      .k-zona u{color:#0d432b;text-underline-offset:2px;}
      html.tapin-dark .k-zona u{color:#8fd3ae;}
      .k-zona:hover,.k-zona:focus-within{border-color:#0d432b;background:var(--r-tenue);}
      .k-zona input{position:absolute;inset:0;opacity:0;cursor:pointer;width:100%;}
      .k-acciones{display:flex;justify-content:flex-end;gap:10px;margin-top:14px;padding-top:14px;border-top:1px solid var(--r-borde);}
      .k-acciones .r-btn{margin:0;}
      .k-columnas{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px;}
      .k-col{display:flex;flex-direction:column;gap:1px;border:1px solid var(--r-borde);border-radius:10px;padding:10px 12px;overflow-wrap:anywhere;font-size:.92rem;}
      .k-col small{color:var(--r-suave);}
      .k-col select{margin:8px 0 0;}
      .k-resumen{font-weight:600;margin:16px 0 8px;}
      .k-tabla{overflow:auto;max-height:44vh;border:1px solid var(--r-borde);border-radius:10px;}
      .k-tabla table{border-collapse:collapse;width:100%;font-size:.88rem;font-variant-numeric:tabular-nums;}
      .k-tabla th,.k-tabla td{padding:8px 12px;border-bottom:1px solid var(--r-borde);text-align:left;white-space:nowrap;}
      .k-tabla th{position:sticky;top:0;background:var(--r-caja);font-weight:700;color:var(--r-suave);font-size:.8rem;}
      .k-tabla tr:last-child td{border-bottom:0;}
      .k-tabla td.malo{color:#b3261e;font-weight:700;}
      html.tapin-dark .k-tabla td.malo{color:#ffb4a9;}
      .f-linea{border-top:1px solid var(--r-borde);padding:14px 0;display:grid;grid-template-columns:minmax(0,2fr) minmax(0,1fr);gap:2px 14px;}
      .f-linea.falta{box-shadow:inset 3px 0 0 #f2b632;padding-left:12px;}
      .f-cab{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;overflow-wrap:anywhere;}
      .f-cab small{flex:1 1 100%;color:var(--r-suave);}
      .f-linea label{font-size:.82rem;color:var(--r-suave);}
      .f-linea label small{display:block;font-size:.76rem;color:#8a5a00;}
      html.tapin-dark .f-linea label small{color:#f2c86b;}
      .f-linea .r-campo{margin:3px 0 4px;}
      .f-nuevo{grid-column:1/-1;display:grid;grid-template-columns:2fr 1fr 1.3fr;gap:10px;}
      .f-total{grid-column:1/-1;margin:2px 0 0;font-size:.9rem;font-weight:600;}
      .k-marca{font-size:.72rem;font-weight:700;border-radius:99px;padding:2px 9px;background:var(--r-tenue);}
      .k-marca.revisa{background:#f2b632;color:#062e1e;}
      .k-modo{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:8px 0 16px;}
      .k-modo label{border:1px solid var(--r-borde);border-radius:10px;padding:11px 14px;cursor:pointer;display:flex;flex-direction:column;gap:1px;}
      .k-modo label span{font-size:.84rem;color:var(--r-suave);}
      .k-modo label:has(input:checked){border-color:#0d432b;box-shadow:0 0 0 1px #0d432b inset;background:var(--r-tenue);}
      .k-modo label:has(input:focus-visible){outline:3px solid #f2b632;outline-offset:2px;}
      .k-modo input{position:absolute;opacity:0;}
      .k-escaner{display:flex;gap:10px;align-items:stretch;}
      .k-escaner .r-btn{margin:0;white-space:nowrap;}
      .k-escaner .r-campo{margin:0;flex:1;min-width:0;}
      .k-nuevo{border:1px solid #f2b632;border-radius:10px;padding:14px;margin:12px 0;background:rgba(242,182,50,.07);}
      .k-botones{display:flex;flex-wrap:wrap;gap:10px;margin-top:8px;}
      .k-botones .r-btn{margin:0;}
      .e-fila{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;align-items:center;border-top:1px solid var(--r-borde);padding:10px 0;}
      .e-fila small{display:block;color:var(--r-suave);}
      .e-cant{display:flex;gap:6px;align-items:center;}
      .e-cant button{min-width:40px;padding:7px;margin:0;}
      .e-cant input{width:70px;text-align:center;margin:0;padding:8px 4px;}
      ${ESTILO_CAMARA}
      @media(max-width:640px){.f-linea,.f-nuevo{grid-template-columns:minmax(0,1fr);}.k-escaner{flex-direction:column;}.k-tab{padding:9px 10px;}.k-tab span{display:none;}.k-acciones .r-btn{width:100%;}}`;

// ==================== CÓDIGO DEL NAVEGADOR ====================
// No corre en el servidor: se inserta con .toString(). Los textos se pintan con textContent.

// Cámara: lee códigos de barras con el lector que trae el navegador (Chrome en
// Android y en computadores). alLeer(codigo) devuelve el texto que se muestra.
function abrirCamara(alLeer, sinCamara, soloQr) {
  const fondo = document.createElement("div");
  fondo.className = "cam-fondo";
  fondo.setAttribute("role", "dialog");
  fondo.setAttribute("aria-modal", "true");
  fondo.setAttribute("aria-label", "Escanear con la cámara");
  const video = document.createElement("video");
  video.muted = true;
  video.setAttribute("playsinline", "");
  const estado = document.createElement("p");
  estado.className = "cam-estado";
  estado.setAttribute("role", "status");
  estado.textContent = soloQr ? "Apunta al QR del cliente." : "Apunta al código de barras.";
  const listo = document.createElement("button");
  listo.type = "button";
  listo.className = "r-btn";
  listo.textContent = "Listo";
  fondo.append(video, estado, listo);
  document.body.append(fondo);
  let flujo = null, vivo = true, ultimo = "", cuando = 0;
  const esc = (ev) => { if (ev.key === "Escape") fin(); };
  function fin() {
    vivo = false;
    if (flujo) flujo.getTracks().forEach((t) => t.stop());
    fondo.remove();
    document.removeEventListener("keydown", esc);
  }
  document.addEventListener("keydown", esc);
  listo.onclick = fin;
  listo.focus();
  if (!("BarcodeDetector" in window) || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    video.hidden = true;
    estado.textContent = "Este celular no puede leer códigos con la cámara desde el navegador (pasa en iPhone). Usa un lector de códigos USB o Bluetooth, o escribe el número.";
    return;
  }
  (async () => {
    try {
      const sirven = soloQr ? ["qr_code"] : ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "code_93", "itf", "codabar"];
      const formatos = (await BarcodeDetector.getSupportedFormats()).filter((f) => sirven.includes(f));
      const lector = new BarcodeDetector(formatos.length ? { formats: formatos } : undefined);
      flujo = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      if (!vivo) { flujo.getTracks().forEach((t) => t.stop()); return; }
      video.srcObject = flujo;
      await video.play();
      const mirar = async () => {
        if (!vivo) return;
        try {
          const r = await lector.detect(video);
          const c = r[0] && r[0].rawValue;
          // El mismo código seguido cuenta otra vez después de un momento.
          if (c && (c !== ultimo || Date.now() - cuando > 1300)) {
            ultimo = c; cuando = Date.now();
            pitar();
            if (navigator.vibrate) navigator.vibrate(60);
            estado.textContent = alLeer(c) || c;
          }
        } catch (_) { /* cuadro sin leer: se intenta en el siguiente */ }
        setTimeout(mirar, 160);
      };
      mirar();
    } catch (err) {
      estado.textContent = err && err.name === "NotAllowedError"
        ? "No diste permiso para usar la cámara. Actívalo en el navegador (el candado junto a la dirección) y vuelve a intentarlo."
        : sinCamara || "No pudimos abrir la cámara. Usa un lector de códigos o escribe el número.";
    }
  })();
}
function pitar() {
  try {
    const a = pitar.a || (pitar.a = new (window.AudioContext || window.webkitAudioContext)());
    const o = a.createOscillator(), g = a.createGain();
    o.frequency.value = 1150;
    g.gain.value = 0.08;
    o.connect(g).connect(a.destination);
    o.start();
    o.stop(a.currentTime + 0.08);
  } catch (_) { /* sin sonido no pasa nada */ }
}
const CODIGO_CAMARA = abrirCamara.toString() + pitar.toString();

// Archivos .zip (y .xlsx, que por dentro es un .zip). Solo abre los archivos que pide `quiero`.
async function leerZip(buf, quiero) {
  const v = new DataView(buf), u = new Uint8Array(buf), salida = new Map(), dec = new TextDecoder();
  let fin = -1;
  for (let i = u.length - 22; i >= Math.max(0, u.length - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { fin = i; break; }
  if (fin < 0) throw new Error("El archivo está dañado o no es un .zip.");
  const total = v.getUint16(fin + 10, true);
  let pos = v.getUint32(fin + 16, true);
  for (let k = 0; k < total && pos + 46 <= u.length; k++) {
    if (v.getUint32(pos, true) !== 0x02014b50) break;
    const metodo = v.getUint16(pos + 10, true), comprimido = v.getUint32(pos + 20, true), largo = v.getUint16(pos + 28, true);
    const extra = v.getUint16(pos + 30, true), comentario = v.getUint16(pos + 32, true), local = v.getUint32(pos + 42, true);
    const nombre = dec.decode(u.subarray(pos + 46, pos + 46 + largo));
    pos += 46 + largo + extra + comentario;
    if (nombre.endsWith("/") || !quiero(nombre) || salida.size >= 20) continue;
    const ini = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const datos = u.subarray(ini, ini + comprimido);
    if (metodo === 0) salida.set(nombre, datos);
    else if (metodo === 8) {
      if (typeof DecompressionStream === "undefined") throw new Error("Tu navegador no puede abrir este archivo. Actualízalo o usa Chrome.");
      const s = new Blob([datos]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      salida.set(nombre, new Uint8Array(await new Response(s).arrayBuffer()));
    }
  }
  return salida;
}
// Primera hoja de un Excel (.xlsx) como filas de texto.
async function leerExcel(buf) {
  const z = await leerZip(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const xml = (b) => new DOMParser().parseFromString(new TextDecoder().decode(b), "application/xml");
  const textos = [];
  if (z.has("xl/sharedStrings.xml")) {
    for (const si of xml(z.get("xl/sharedStrings.xml")).getElementsByTagNameNS("*", "si")) {
      textos.push([...si.getElementsByTagNameNS("*", "t")].map((t) => t.textContent).join(""));
    }
  }
  const hoja = [...z.keys()].filter((n) => n.startsWith("xl/worksheets/")).sort((a, b) => parseInt(a.slice(19), 10) - parseInt(b.slice(19), 10))[0];
  if (!hoja) throw new Error("No encontramos ninguna hoja en el Excel.");
  const filas = [];
  for (const row of xml(z.get(hoja)).getElementsByTagNameNS("*", "row")) {
    const fila = [];
    for (const c of row.getElementsByTagNameNS("*", "c")) {
      let col = 0;
      for (const ch of (c.getAttribute("r") || "").replace(/\d+/g, "")) col = col * 26 + ch.charCodeAt(0) - 64;
      col = col ? col - 1 : fila.length;
      if (col > 60) continue;
      const t = c.getAttribute("t"), v = c.getElementsByTagNameNS("*", "v")[0];
      let valor = t === "inlineStr" ? [...c.getElementsByTagNameNS("*", "t")].map((x) => x.textContent).join("") : v ? v.textContent : "";
      if (t === "s") valor = textos[Number(valor)] || "";
      fila[col] = valor;
    }
    filas.push(Array.from(fila, (x) => (x == null ? "" : String(x))));
    if (filas.length > 3000) break;
  }
  return filas;
}

function clienteCargar(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const etiqueta = (texto, campo) => { const l = crear("label", "", texto); l.append(campo); return l; };
  const normal = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const num = (n) => Number(n).toLocaleString("es-CO", { maximumFractionDigits: 3 });
  const pesos = (n) => "$" + Number(n).toLocaleString("es-CO");
  const direccion = (sub) => { const [r, q] = D.base.split("?"); return r + sub + (q ? "?" + q : ""); };
  const error = (m) => { $("k-error").textContent = m || ""; $("k-error").hidden = !m; if (m) $("k-error").scrollIntoView({ block: "nearest" }); };
  const aviso = (m) => { $("k-ok").textContent = m || ""; $("k-ok").hidden = !m; if (m) $("k-ok").scrollIntoView({ block: "nearest" }); };
  const falla = (err) => error(err instanceof TypeError ? "Sin conexión. No se guardó nada: inténtalo de nuevo." : err.message);
  async function enviar(sub, cuerpo) {
    const r = await fetch(direccion(sub), { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(cuerpo) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "No se pudo guardar. Inténtalo de nuevo.");
    if (j.productos) { D.productos = j.productos; D.alias = j.alias || {}; }
    return j;
  }
  const porCodigo = (c) => {
    const q = String(c || "").trim().toLowerCase();
    return q ? D.productos.find((p) => (p.barras && p.barras.toLowerCase() === q) || (p.codigo && p.codigo.toLowerCase() === q)) : null;
  };
  const opciones = (sel, lista) => { for (const p of lista) sel.append(new Option(p.nombre + (p.barras ? " (" + p.barras + ")" : ""), p.id)); };
  const ocupado = (b, si, texto) => { b.disabled = si; if (texto) b.textContent = texto; };

  // ---------- Pestañas ----------
  const VISTAS = ["lista", "factura", "escanear"];
  function mostrar(v) {
    for (const x of VISTAS) { $("v-" + x).hidden = x !== v; $("t-" + x).setAttribute("aria-selected", String(x === v)); }
    error(""); aviso("");
  }
  for (const x of VISTAS) $("t-" + x).onclick = () => mostrar(x);
  mostrar(D.ver);

  // ==================== 1. LISTA ====================
  const CAMPOS = { nombre: "Nombre", precio: "Precio de venta", barras: "Código de barras", cantidad: "Cantidad que tienes", categoria: "Categoría", pasillo: "Pasillo" };
  const PISTAS = [
    ["barras", /(barra|ean|upc|plu|codigo|cod\b|sku|referencia|ref\b)/],
    ["cantidad", /(cantidad|existencia|stock|saldo|inventario|unidades|cant\b|disponible)/],
    ["precio", /(precio|valor|pvp|venta)/],
    ["categoria", /(categor|linea|grupo|departamento|familia|seccion)/],
    ["pasillo", /(pasillo|ubicacion|gondola|estante|fila)/],
    ["nombre", /(nombre|producto|descripcion|articulo|item|detalle)/],
  ];
  let encabezado = [], filas = [], columnas = [], crudo = false;
  function campoDe(celda) {
    const n = normal(celda);
    if (!n || n.length > 40) return "";
    for (const [campo, re] of PISTAS) if (re.test(n) && !(campo === "precio" && /costo|compra|iva/.test(n))) return campo;
    return "";
  }
  function adivinar(t, ancho) {
    const m = Array(ancho).fill("");
    const info = m.map((_, i) => {
      const v = t.map((f) => String(f[i] || "").trim()).filter(Boolean);
      const codigos = v.filter((x) => /^\d{7,14}$/.test(x.replace(/\.0+$/, ""))).length;
      const numeros = v.filter((x) => /^\$?\s?-?[\d.,]+$/.test(x)).length;
      return { i, codigos, numeros, textos: v.length - numeros, total: v.length || 1 };
    });
    const elegir = (campo, cond) => { const c = info.find((x) => !m[x.i] && cond(x)); if (c) m[c.i] = campo; };
    elegir("barras", (x) => x.codigos > x.total / 2);
    elegir("nombre", (x) => x.textos > x.total / 2);
    elegir("precio", (x) => x.numeros > x.total / 2);
    elegir("cantidad", (x) => x.numeros > x.total / 2);
    return m;
  }
  function cargarTabla(t, esExcel) {
    t = t.filter((f) => f.some((c) => String(c).trim()));
    if (!t.length) throw new Error("No encontramos datos en la lista.");
    crudo = esExcel;
    const ancho = Math.min(60, Math.max(...t.map((f) => f.length)));
    let enc = -1, mapa = [];
    for (let i = 0; i < Math.min(6, t.length); i++) {
      const m = Array.from({ length: ancho }, (_, j) => campoDe(t[i][j]));
      if (m.filter(Boolean).length >= 2) { enc = i; mapa = m; break; }
    }
    if (enc >= 0) {
      // Si hay varios precios, gana el de venta. Ningún dato en dos columnas.
      const venta = mapa.findIndex((c, j) => c === "precio" && /venta|pvp/.test(normal(t[enc][j])));
      mapa = mapa.map((c, j) => (c && mapa.indexOf(c) !== j && !(c === "precio" && j === venta) ? "" : c));
      if (venta >= 0) mapa = mapa.map((c, j) => (c === "precio" && j !== venta ? "" : c));
    } else mapa = adivinar(t.slice(0, 40), ancho);
    encabezado = enc >= 0 ? Array.from({ length: ancho }, (_, j) => String(t[enc][j] || "").trim() || "Columna " + (j + 1)) : Array.from({ length: ancho }, (_, j) => "Columna " + (j + 1));
    filas = t.slice(enc + 1, enc + 1 + 2000);
    columnas = mapa;
    pintarColumnas();
    pintarVista();
    $("l-revisar").hidden = false;
    $("l-revisar").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function pintarColumnas() {
    $("l-columnas").replaceChildren(...encabezado.map((nombre, i) => {
      const caja = crear("label", "k-col");
      const ej = filas.find((f) => String(f[i] || "").trim());
      caja.append(crear("b", "", nombre.slice(0, 40)), crear("small", "", ej ? "Ej.: " + String(ej[i]).trim().slice(0, 40) : "Vacía"));
      const sel = crear("select", "r-campo");
      sel.setAttribute("aria-label", "Qué hay en " + nombre);
      sel.append(new Option("No usar", ""));
      for (const [k, t] of Object.entries(CAMPOS)) sel.append(new Option(t, k));
      sel.value = columnas[i] || "";
      sel.onchange = () => {
        if (sel.value) columnas = columnas.map((c, j) => (c === sel.value && j !== i ? "" : c));
        columnas[i] = sel.value;
        pintarColumnas();
        pintarVista();
        const igual = $("l-columnas").querySelectorAll("select")[i];
        if (igual) igual.focus();
      };
      caja.append(sel);
      return caja;
    }));
  }
  const limpiarCodigo = (v) => {
    v = String(v || "").replace(/\s+/g, "");
    if (/^\d+(\.\d+)?e\+\d+$/i.test(v)) v = BigInt(Math.round(Number(v))).toString();
    return v.replace(/\.0+$/, "").slice(0, 40);
  };
  const limpiarPrecio = (v) => {
    v = String(v || "").trim();
    return crudo && /^\d+(\.\d+)?$/.test(v) ? String(Math.round(Number(v))) : v;
  };
  const limpiarCantidad = (v) => {
    v = String(v || "").trim();
    if (!v) return "";
    if (!crudo) v = /^-?\d{1,3}(\.\d{3})+$/.test(v) ? v.replace(/\./g, "") : v.replace(",", ".");
    const n = Number(v);
    return Number.isFinite(n) ? String(Math.max(0, Math.round(n * 1000) / 1000)) : v;
  };
  function entradas() {
    const col = (c) => columnas.indexOf(c);
    const iN = col("nombre"), iP = col("precio"), iB = col("barras"), iC = col("cantidad"), iK = col("categoria"), iL = col("pasillo");
    const lista = [], problemas = [];
    const vistos = new Set();
    let nuevos = 0;
    for (const f of filas) {
      const g = (i) => (i < 0 ? "" : String(f[i] == null ? "" : f[i]).trim());
      const x = { nombre: g(iN).slice(0, 80), precio: limpiarPrecio(g(iP)), barras: limpiarCodigo(g(iB)), cantidad: limpiarCantidad(g(iC)), categoria: g(iK).slice(0, 40), pasillo: g(iL).slice(0, 20) };
      if (!x.nombre && !x.barras) continue; // filas vacías o de totales
      if (x.barras && !/^[A-Za-z0-9._/-]+$/.test(x.barras)) x.barras = "";
      const ya = porCodigo(x.barras) || D.productos.find((p) => normal(p.nombre) === normal(x.nombre));
      const llave = ya ? ya.id : normal(x.nombre);
      let falta = "";
      if (vistos.has(llave)) falta = "Repetido";
      else if (!ya && !x.nombre) falta = "Sin nombre";
      else if (!ya && !x.precio) falta = "Sin precio";
      x.estado = falta || (ya ? "Ya lo tienes" : "Nuevo");
      x.malo = !!falta;
      if (!falta) { vistos.add(llave); if (!ya) nuevos++; lista.push(x); }
      problemas.push(x);
    }
    return { lista, todas: problemas, nuevos };
  }
  function pintarVista() {
    const { lista, todas, nuevos } = entradas();
    const saltadas = todas.length - lista.length;
    const sobran = D.productos.length + nuevos - D.max;
    const detalle = [];
    if (nuevos) detalle.push(nuevos + (nuevos === 1 ? " nuevo" : " nuevos"));
    if (lista.length - nuevos) detalle.push((lista.length - nuevos) + " que ya tienes");
    let texto = (lista.length === 1 ? "1 producto listo" : lista.length + " productos listos") + (detalle.length ? " (" + detalle.join(" y ") + ")" : "") + ".";
    if (saltadas) texto += " " + saltadas + (saltadas === 1 ? " fila no se sube" : " filas no se suben") + " (mira la columna Estado).";
    if (columnas.indexOf("nombre") < 0 && columnas.indexOf("barras") < 0) texto = "Elige cuál columna tiene el nombre del producto.";
    if (sobran > 0) texto += " Por ahora Tapin guarda hasta " + D.max + " productos por negocio: quita " + sobran + " de la lista.";
    $("l-resumen").textContent = texto;
    $("l-guardar").disabled = !lista.length || sobran > 0;
    $("l-guardar").textContent = lista.length ? "Guardar " + (lista.length === 1 ? "1 producto" : lista.length + " productos") : "Guardar productos";
    const cab = crear("tr");
    for (const t of ["Estado", "Nombre", "Precio", "Código", "Cantidad"]) cab.append(crear("th", "", t));
    const cuerpo = todas.slice(0, 80).map((x) => {
      const tr = crear("tr");
      tr.append(crear("td", x.malo ? "malo" : "", x.estado), crear("td", "", x.nombre), crear("td", "", /^\d+$/.test(x.precio) ? pesos(x.precio) : x.precio), crear("td", "", x.barras), crear("td", "", x.cantidad));
      return tr;
    });
    $("l-tabla").replaceChildren(cab, ...cuerpo);
    if (todas.length > 80) { const tr = crear("tr"); const td = crear("td", "", "… y " + (todas.length - 80) + " más."); td.colSpan = 5; tr.append(td); $("l-tabla").append(tr); }
  }
  function partirTexto(t) {
    const lineas = t.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim()).slice(0, 3000);
    if (!lineas.length) return [];
    const sep = ["\t", ";", ","].map((s) => [s, lineas[0].split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
    return lineas.map((l) => {
      const out = [];
      let cur = "", q = false;
      for (let i = 0; i < l.length; i++) {
        const ch = l[i];
        if (q) { if (ch === '"') { if (l[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
        else if (ch === '"') q = true;
        else if (ch === sep) { out.push(cur.trim()); cur = ""; }
        else cur += ch;
      }
      out.push(cur.trim());
      return out;
    });
  }
  function textoDe(buf) {
    try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch (_) { return new TextDecoder("windows-1252").decode(buf); }
  }
  $("l-archivo").onchange = async (ev) => {
    const f = ev.target.files[0];
    ev.target.value = "";
    if (!f) return;
    error(""); aviso("");
    try {
      if (f.size > 15e6) throw new Error("El archivo es muy grande. Guarda solo la hoja de productos.");
      const buf = await f.arrayBuffer();
      const esZip = new Uint8Array(buf.slice(0, 2)).join() === "80,75";
      if (/\.xls$/i.test(f.name) && !esZip) throw new Error("Ese Excel es de una versión antigua (.xls). Ábrelo y guárdalo como .xlsx o .csv.");
      if (esZip) cargarTabla(await leerExcel(buf), true);
      else cargarTabla(partirTexto(textoDe(buf)), false);
      $("l-pegar").value = "";
    } catch (err) { error(err.message || "No pudimos leer el archivo."); }
  };
  $("l-pegar").oninput = () => {
    const t = $("l-pegar").value;
    if (!t.trim()) return;
    try { error(""); cargarTabla(partirTexto(t), false); } catch (err) { error(err.message); }
  };
  $("l-guardar").onclick = async () => {
    const { lista } = entradas();
    if (!lista.length) return;
    error(""); aviso("");
    ocupado($("l-guardar"), true, "Guardando…");
    try {
      const j = await enviar("/lista", { filas: lista.map(({ nombre, precio, barras, cantidad, categoria, pasillo }) => ({ nombre, precio, barras, cantidad, categoria, pasillo })) });
      $("l-revisar").hidden = true;
      $("l-pegar").value = "";
      aviso("Listo. " + (j.nuevos ? j.nuevos + (j.nuevos === 1 ? " producto nuevo" : " productos nuevos") : "Ningún producto nuevo")
        + (j.actualizados ? " y " + j.actualizados + " al día." : ".") + " Ya están en tu catálogo y en el inventario.");
    } catch (err) { falla(err); }
    ocupado($("l-guardar"), false);
    if (!$("l-revisar").hidden) pintarVista();
  };

  // ==================== 2. FACTURA DEL PROVEEDOR ====================
  // Factura electrónica de Colombia (UBL 2.1). Suele venir dentro de un
  // AttachedDocument, con la factura como texto en una Description.
  function leerFacturaXml(t) {
    const parsear = (s) => {
      const d = new DOMParser().parseFromString(s, "application/xml");
      if (d.getElementsByTagName("parsererror").length) throw new Error("El archivo no es una factura electrónica.");
      return d;
    };
    let doc = parsear(t);
    if (doc.documentElement.localName === "AttachedDocument") {
      const adentro = [...doc.getElementsByTagNameNS("*", "Description")].map((d) => d.textContent).find((s) => /<([\w-]+:)?(Invoice|CreditNote)[\s>]/.test(s));
      if (!adentro) throw new Error("No encontramos la factura dentro del archivo.");
      doc = parsear(adentro.trim());
    }
    const raiz = doc.documentElement;
    if (raiz.localName === "CreditNote") throw new Error("Es una nota crédito (una devolución al proveedor), no una factura. No se suma.");
    if (raiz.localName !== "Invoice") throw new Error("El archivo no es una factura electrónica.");
    const hijo = (el, n) => (el ? [...el.children].find((c) => c.localName === n) : null);
    const ruta = (el, ...n) => n.reduce((x, k) => hijo(x, k), el);
    const txt = (el) => (el ? el.textContent.trim() : "");
    const quien = ruta(raiz, "AccountingSupplierParty", "Party");
    const fiscal = hijo(quien, "PartyTaxScheme"), legal = hijo(quien, "PartyLegalEntity");
    const lineas = [...raiz.children].filter((c) => c.localName === "InvoiceLine").map((l) => {
      const item = hijo(l, "Item"), cant = hijo(l, "InvoicedQuantity");
      return {
        cantidad: Number(txt(cant)) || 0,
        unidad: cant ? cant.getAttribute("unitCode") || "" : "",
        descripcion: (txt(hijo(item, "Description")) || txt(hijo(item, "Name"))).slice(0, 120),
        estandar: txt(ruta(item, "StandardItemIdentification", "ID")).slice(0, 40),
        vendedor: txt(ruta(item, "SellersItemIdentification", "ID")).slice(0, 60),
        costo: Number(txt(ruta(l, "Price", "PriceAmount"))) || 0,
      };
    }).filter((l) => l.cantidad > 0 && (l.descripcion || l.vendedor));
    if (!lineas.length) throw new Error("La factura no trae productos para sumar.");
    return {
      proveedor: (txt(hijo(fiscal, "RegistrationName")) || txt(hijo(legal, "RegistrationName")) || txt(ruta(quien, "PartyName", "Name"))).slice(0, 80),
      nit: txt(hijo(fiscal, "CompanyID")) || txt(hijo(legal, "CompanyID")),
      numero: txt(hijo(raiz, "ID")), fecha: txt(hijo(raiz, "IssueDate")), lineas,
    };
  }
  const nitDe = (n) => String(n || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 30);
  const llaveDe = (l) => (l.vendedor ? "c:" + l.vendedor.toLowerCase() : "d:" + normal(l.descripcion)).slice(0, 120);
  function sugerir(f, l) {
    const a = D.alias[nitDe(f.nit) + "|" + llaveDe(l)];
    if (a && a.omitir) return { valor: "omitir", seguro: true };
    if (a && D.productos.some((p) => p.id === a.id)) return { valor: a.id, por: a.por, seguro: true };
    const p = porCodigo(l.estandar) || porCodigo(l.vendedor);
    if (p) return { valor: p.id, seguro: true };
    const palabras = (s) => new Set(normal(s).split(" ").filter((w) => w.length > 2 || /\d/.test(w)));
    const de = palabras(l.descripcion);
    let mejor = null, puntos = 0;
    for (const q of D.productos) {
      const b = palabras(q.nombre);
      let c = 0;
      for (const w of b) if (de.has(w)) c++;
      const s = c / Math.max(b.size, 1);
      if (s > puntos) { puntos = s; mejor = q; }
    }
    return puntos >= 0.5 ? { valor: mejor.id, seguro: false } : { valor: "", seguro: false };
  }
  // "CAJA X 12", "PACA X 6": la primera vez se propone cuántas trae; el dueño confirma.
  function unidadesDe(l) {
    const m = normal(l.descripcion).match(/\b(caja|cajas|paca|pacas|paquete|bulto|display|six pack|sixpack|canasta|fardo|bandeja)\b.*?\bx ?(\d{1,4})\b/) || (/^(BX|PK|CS|CA|BE|PA)$/.test(l.unidad) && normal(l.descripcion).match(/\bx ?(\d{1,4})\b(?!.*\bx ?\d)/));
    const n = m && Number(m[m.length - 1]);
    return n > 1 ? n : 0;
  }
  let cola = [], actual = null, filasFactura = [];
  async function facturasDe(file) {
    if (/\.pdf$/i.test(file.name)) throw new Error("el PDF no sirve. En el mismo correo viene un .zip: sube ese.");
    if (file.size > 20e6) throw new Error("el archivo es muy grande.");
    const buf = await file.arrayBuffer();
    const textos = [];
    if (new Uint8Array(buf.slice(0, 2)).join() === "80,75") {
      const z = await leerZip(buf, (n) => /\.xml$/i.test(n));
      for (const b of z.values()) textos.push(new TextDecoder().decode(b));
      if (!textos.length) throw new Error("el .zip no trae la factura en XML.");
    } else textos.push(new TextDecoder().decode(buf));
    const salida = [];
    let ultimo = null;
    for (const t of textos) { try { salida.push(leerFacturaXml(t)); } catch (err) { ultimo = err; } }
    if (!salida.length) throw ultimo || new Error("no encontramos la factura.");
    return salida;
  }
  $("f-archivo").onchange = async (ev) => {
    const archivos = [...ev.target.files];
    ev.target.value = "";
    error(""); aviso("");
    cola = [];
    const errores = [];
    for (const f of archivos) {
      try { cola.push(...await facturasDe(f)); } catch (err) { errores.push(f.name + ": " + (err.message || "no se pudo leer.")); }
    }
    if (errores.length) error(errores.join(" "));
    siguiente();
  };
  function siguiente() {
    actual = cola.shift() || null;
    $("f-revisar").hidden = !actual;
    if (actual) pintarFactura();
  }
  function pintarFactura() {
    const f = actual;
    $("f-titulo").textContent = "Factura " + f.numero + (f.proveedor ? " de " + f.proveedor : "") + ": " + f.lineas.length + (f.lineas.length === 1 ? " producto" : " productos");
    $("f-mas").textContent = cola.length ? "Después sigue " + (cola.length === 1 ? "1 factura más." : cola.length + " facturas más.") : "";
    const libres = D.productos;
    filasFactura = f.lineas.map((l) => {
      const s = sugerir(f, l);
      const propuesto = s.por ? 0 : unidadesDe(l);
      const caja = crear("div", "f-linea");
      const cab = crear("div", "f-cab");
      const marca = crear("span", "k-marca" + (s.seguro ? "" : " revisa"), s.seguro ? "Reconocido" : s.valor ? "Revisa" : "Elige");
      cab.append(crear("b", "", l.descripcion || l.vendedor), marca,
        crear("small", "", "Llegaron " + num(l.cantidad) + (l.costo ? ", a " + pesos(Math.round(l.costo)) + " cada uno" : "") + (l.vendedor ? ". Código del proveedor: " + l.vendedor : "")));
      const sel = crear("select", "r-campo");
      sel.append(new Option("Elige qué producto es", ""), new Option("Es nuevo: crearlo", "nuevo"), new Option("No lo vendo: no sumar", "omitir"));
      opciones(sel, libres);
      sel.value = s.valor;
      const por = crear("input", "r-campo");
      por.type = "number"; por.min = "1"; por.step = "any"; por.inputMode = "decimal"; por.value = s.por || propuesto || 1;
      const lsel = etiqueta("Es mi producto", sel), lpor = etiqueta("Unidades que trae cada uno", por);
      const nn = crear("input", "r-campo"), np = crear("input", "r-campo"), nb = crear("input", "r-campo");
      nn.maxLength = 80; nn.value = (l.descripcion || "").replace(/\s+/g, " ").slice(0, 80);
      np.inputMode = "numeric"; np.maxLength = 15; np.placeholder = l.costo ? "Costó " + pesos(Math.round(l.costo)) : "Ej.: 4500";
      nb.maxLength = 40; nb.value = /^\d{8,14}$/.test(l.estandar) ? l.estandar : "";
      const nuevo = crear("div", "f-nuevo");
      nuevo.append(etiqueta("Nombre", nn), etiqueta("Precio de venta", np), etiqueta("Código de barras", nb));
      if (propuesto) lpor.append(crear("small", "", "Según la factura. Revísalo."));
      const total = crear("p", "f-total");
      const pintar = () => {
        nuevo.hidden = sel.value !== "nuevo";
        lpor.hidden = sel.value === "omitir";
        const n = Math.round(l.cantidad * (Number(por.value) || 0) * 1000) / 1000;
        total.textContent = sel.value === "omitir" ? "No se suma." : sel.value ? "Se suman " + num(n) + "." : "";
        caja.classList.toggle("falta", !sel.value);
      };
      sel.onchange = () => { marca.hidden = true; pintar(); };
      por.oninput = pintar;
      pintar();
      caja.append(cab, lsel, lpor, nuevo, total);
      return { l, sel, por, nn, np, nb, caja };
    });
    $("f-lineas").replaceChildren(...filasFactura.map((x) => x.caja));
    $("f-revisar").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  $("f-guardar").onclick = async () => {
    error(""); aviso("");
    const faltan = filasFactura.filter((x) => !x.sel.value);
    if (faltan.length) { faltan[0].sel.focus(); return error("Falta elegir qué producto es: " + faltan.slice(0, 3).map((x) => x.l.descripcion).join(", ") + (faltan.length > 3 ? " y " + (faltan.length - 3) + " más." : ".")); }
    const lineas = [];
    for (const x of filasFactura) {
      const base = { llave: llaveDe(x.l) };
      if (x.sel.value === "omitir") { lineas.push({ ...base, accion: "omitir" }); continue; }
      const por = Number(x.por.value);
      if (!(por > 0)) { x.por.focus(); return error(x.l.descripcion + ": escribe cuántas unidades trae cada uno."); }
      const linea = { ...base, accion: "sumar", cantidad: x.l.cantidad, por };
      if (x.sel.value === "nuevo") {
        if (!x.nn.value.trim() || !x.np.value.trim()) { (x.nn.value.trim() ? x.np : x.nn).focus(); return error(x.l.descripcion + ": escribe el nombre y el precio de venta del producto nuevo."); }
        linea.nuevo = { nombre: x.nn.value.trim(), precio: x.np.value.trim(), barras: x.nb.value.trim() };
      } else linea.id = x.sel.value;
      lineas.push(linea);
    }
    ocupado($("f-guardar"), true, "Sumando…");
    try {
      const j = await enviar("/factura", { factura: { nit: nitDe(actual.nit), numero: actual.numero, proveedor: actual.proveedor }, lineas });
      aviso("Factura " + actual.numero + " sumada: " + (j.sumadas === 1 ? "1 producto" : j.sumadas + " productos") + " al día. La próxima vez Tapin los reconoce solo.");
      siguiente();
    } catch (err) { falla(err); }
    ocupado($("f-guardar"), false, "Sumar al inventario");
  };

  // ==================== 3. ESCANEAR ====================
  const conteo = new Map(); // id -> { n, antes }
  let pendiente = null; // código nuevo que espera saber qué producto es
  const modo = () => document.querySelector("input[name=e-modo]:checked").value;
  const estado = (m) => { $("e-estado").textContent = m; };
  function sumarUno(p, n) {
    const x = conteo.get(p.id) || { n: 0, antes: p.quedan };
    x.n = Math.round((x.n + (n || 1)) * 1000) / 1000;
    conteo.delete(p.id);
    conteo.set(p.id, x); // el último escaneado queda arriba
    pintarConteo();
    return p.nombre + ": " + num(x.n);
  }
  function leerCodigo(c) {
    c = String(c || "").trim();
    if (!c) return "";
    if (pendiente) return "Primero di qué producto es el código " + pendiente + ". Toca Listo.";
    const p = porCodigo(c);
    if (p) return sumarUno(p);
    pendiente = c;
    $("e-nuevo-codigo").textContent = c;
    const sel = $("e-nuevo-sel");
    sel.replaceChildren(new Option("No, es nuevo", ""));
    opciones(sel, D.productos.filter((x) => !x.barras));
    $("e-nuevo-nombre").value = ""; $("e-nuevo-precio").value = "";
    $("e-nuevo-datos").hidden = false;
    $("e-nuevo").hidden = false;
    return "Código nuevo. Toca Listo y dile a Tapin qué producto es.";
  }
  $("e-nuevo-sel").onchange = () => { $("e-nuevo-datos").hidden = !!$("e-nuevo-sel").value; };
  $("e-nuevo-cancelar").onclick = () => { pendiente = null; $("e-nuevo").hidden = true; estado("Ese código no se guardó."); $("e-codigo").focus(); };
  $("e-nuevo-guardar").onclick = async () => {
    const id = $("e-nuevo-sel").value, nombre = $("e-nuevo-nombre").value.trim(), precio = $("e-nuevo-precio").value.trim();
    if (!id && (!nombre || !precio)) return error("Elige el producto, o escribe el nombre y el precio del nuevo.");
    error("");
    ocupado($("e-nuevo-guardar"), true);
    try {
      await enviar("/codigo", id ? { barras: pendiente, id } : { barras: pendiente, nombre, precio });
      const c = pendiente;
      pendiente = null;
      $("e-nuevo").hidden = true;
      const p = porCodigo(c);
      estado(p ? "Guardado. " + sumarUno(p) : "Guardado.");
      $("e-codigo").focus();
    } catch (err) { falla(err); }
    ocupado($("e-nuevo-guardar"), false);
  };
  function pintarConteo() {
    const sumar = modo() === "sumar";
    $("e-lista").replaceChildren(...[...conteo].reverse().map(([id, x]) => {
      const p = D.productos.find((q) => q.id === id);
      const f = crear("div", "e-fila");
      const info = crear("div");
      info.append(crear("b", "", p ? p.nombre : "Producto"), crear("small", "", x.antes == null ? "Tapin no lo tenía contado" : "Tapin tenía " + num(x.antes)));
      const cant = crear("div", "e-cant");
      const menos = crear("button", "r-btn claro", "−"), cuanto = crear("input", "r-campo"), mas = crear("button", "r-btn claro", "+");
      menos.type = mas.type = "button";
      menos.setAttribute("aria-label", "Uno menos de " + (p ? p.nombre : ""));
      mas.setAttribute("aria-label", "Uno más de " + (p ? p.nombre : ""));
      cuanto.setAttribute("aria-label", (sumar ? "Cuántos llegaron de " : "Cuántos hay de ") + (p ? p.nombre : ""));
      cuanto.inputMode = "decimal";
      cuanto.value = x.n;
      const poner = (n) => { if (n <= 0) conteo.delete(id); else x.n = n; pintarConteo(); };
      menos.onclick = () => poner(x.n - 1);
      mas.onclick = () => poner(x.n + 1);
      cuanto.onchange = () => { const n = Number(String(cuanto.value).replace(",", ".")); if (Number.isFinite(n) && n >= 0) poner(n); else cuanto.value = x.n; };
      cant.append(menos, cuanto, mas);
      f.append(info, cant);
      return f;
    }));
    const n = conteo.size;
    $("e-guardar").disabled = !n;
    $("e-guardar").textContent = !n ? (sumar ? "Sumar al inventario" : "Guardar el conteo")
      : (sumar ? "Sumar " : "Guardar el conteo de ") + (n === 1 ? "1 producto" : n + " productos");
  }
  for (const r of document.querySelectorAll("input[name=e-modo]")) r.onchange = () => {
    pintarConteo();
    estado(modo() === "sumar" ? "Escanea lo que llegó. Se suma a lo que ya tenías." : "Escanea todo lo que hay de cada producto. Lo que no escanees no cambia.");
  };
  $("e-codigo").onkeydown = (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    const m = leerCodigo($("e-codigo").value);
    $("e-codigo").value = "";
    if (m) estado(m);
  };
  $("e-camara").onclick = () => abrirCamara((c) => { const m = leerCodigo(c); estado(m); return m; });
  $("e-guardar").onclick = async () => {
    if (!conteo.size) return;
    error(""); aviso("");
    const sumar = modo() === "sumar";
    const items = [...conteo].map(([id, x]) => ({ id, n: x.n, antes: x.antes == null ? "" : x.antes }));
    ocupado($("e-guardar"), true, "Guardando…");
    try {
      await enviar("/escaneo", { modo: modo(), items });
      conteo.clear();
      aviso(sumar ? "Listo: se sumó lo que llegó." : "Listo: se guardó el conteo.");
    } catch (err) { falla(err); }
    ocupado($("e-guardar"), false);
    pintarConteo();
  };
  pintarConteo();
  addEventListener("beforeunload", (ev) => { if (conteo.size || ($("l-revisar") && !$("l-revisar").hidden) || actual) ev.preventDefault(); });
}

module.exports = { montarCarga, CODIGO_CAMARA, ESTILO_CAMARA };
