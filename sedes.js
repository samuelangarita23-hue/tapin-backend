// sedes.js
// Varias sedes de un mismo negocio. Cada sede es un negocio completo y aparte:
// su menú, sus mesas, su equipo, sus pagos, sus ventas y su mensualidad. Lo único
// nuevo es un dato en la sede ("sedeDe" = código de la principal).
//
// Desde la principal el dueño ve las ventas de todas, abre otra sede, entra a
// cada panel y manda su menú a las demás. Al revés no: quien tiene la clave de
// una sede (por ejemplo, su administrador) solo ve esa sede.
//
// El mismo correo NO basta para unir dos negocios que ya existen: hay que tener
// abierto en ese navegador el panel de los dos.
//
// Nunca se copian de una sede a otra: cuentas de pago, transferencias, equipo,
// PIN, códigos de mesa, inventario, puntos ni pedidos.

const MAX_SEDES = 100;
const MAX_MESAS_NUEVAS = 60;
// Ajustes de atención que sí se copian al abrir una sede.
const AJUSTES = ["tipoLocal", "entrega", "cobro", "propina", "moneda", "general"];

const claveProducto = (p) => `${p.categoria}\n${p.nombre}`.toLowerCase();

// Pasa los productos de "origen" a "destino" (cambia destino, no guarda).
// - Un producto con la misma categoría y nombre se actualiza y conserva su id y
//   si está agotado o no en esa sede.
// - Los que solo tiene la sede se dejan, salvo que se pida quitarlos.
// copiarFoto(deProducto, aProducto) copia el archivo; devuelve la versión o null.
function copiarProductos(origen, destino, { quitar = false, nuevoId, copiarFoto, max }) {
  const actuales = new Map(destino.productos.map((p) => [claveProducto(p), p]));
  const lista = [];
  const r = { nuevos: 0, actualizados: 0, quitados: 0 };
  const fotos = []; // se copian solo si el resultado cabe
  const usados = new Set();
  for (const p of origen.productos) {
    const k = claveProducto(p);
    const actual = actuales.get(k);
    const { id, foto, disponible, ...datos } = p;
    let q;
    if (actual && !usados.has(k)) {
      q = Object.assign(actual, datos);
      r.actualizados++;
    } else {
      q = { ...datos, id: nuevoId(), disponible: true };
      r.nuevos++;
    }
    usados.add(k);
    if (foto) fotos.push([p, q]);
    lista.push(q);
  }
  const propios = destino.productos.filter((p) => !usados.has(claveProducto(p)));
  if (quitar) r.quitados = propios.length;
  const total = quitar ? lista : [...lista, ...propios];
  if (total.length > max) return { error: `quedaría con ${total.length} productos y el máximo es ${max}` };
  destino.productos = total;
  for (const [de, a] of fotos) {
    const v = copiarFoto(de, a);
    if (v) a.foto = v;
  }
  return { ...r, borrados: quitar ? propios : [] };
}

function montar(app, d) {
  const {
    rutaPanel, exigirDueno, urlPanel, quienPanel, pagina, paginaMensaje, escaparHtml: e, pesos, limitarIntentos,
    leerRestaurante, guardarRestaurante, anotar, resumenPedidos, zonaDe, aleatorio, MAX_PRODUCTOS, precioMensual, diasPrueba,
    obtenerNegocio, todosLosNegocios, guardarCambiosNegocio, claveNegocioValida, leerCookie, ponerCookieSesion, crearSede,
    copiarFotoProducto, copiarFotosCategorias, borrarFoto,
  } = d;

  const correo = (n) => String((n && n.email) || "").trim().toLowerCase();
  const sedesDe = (slug) => {
    const todos = todosLosNegocios();
    return Object.keys(todos).filter((s) => s !== slug && todos[s].sedeDe === slug)
      .map((s) => ({ slug: s, negocio: todos[s] }))
      .sort((a, b) => String(a.negocio.nombre).localeCompare(String(b.negocio.nombre), "es"));
  };
  // Negocios que se pueden unir: mismo correo, abiertos en este navegador y que
  // no estén ya en otro grupo.
  const paraUnir = (req, slug) => {
    const todos = todosLosNegocios();
    const suyo = correo(todos[slug]);
    if (!suyo) return [];
    const principales = new Set(Object.values(todos).map((n) => n.sedeDe).filter(Boolean));
    return Object.keys(todos)
      .filter((s) => s !== slug && correo(todos[s]) === suyo && !todos[s].sedeDe && !principales.has(s))
      .filter((s) => claveNegocioValida(todos[s], s, leerCookie(req, `tapin_sesion_${s}`)))
      .map((s) => ({ slug: s, nombre: todos[s].nombre }));
  };

  // Solo la sede principal administra a las demás.
  function exigirPrincipal(req, res, next) {
    const principal = req.negocio.sedeDe && obtenerNegocio(req.negocio.sedeDe);
    if (principal) return paginaMensaje(res, 403, "Esta es una sede", "Las sedes se manejan desde el panel de la sede principal.");
    next();
  }
  // La sede de la dirección tiene que ser de esta principal.
  function exigirSede(req, res, next) {
    const n = obtenerNegocio(req.params.sede);
    if (!n || n.sedeDe !== req.params.slug) return paginaMensaje(res, 404, "Sede no encontrada", "Puede que ya la hayas separado.");
    req.sede = n;
    next();
  }
  const base = `${rutaPanel}/sedes`;
  const volver = (req, aviso) => `${urlPanel(req, "/sedes")}${aviso ? `&aviso=${encodeURIComponent(aviso)}` : ""}`;

  app.get(base, exigirDueno, exigirPrincipal, (req, res) => {
    const { slug } = req.params;
    const fila = (s, n, esPrincipal) => {
      const rest = leerRestaurante(s);
      return { slug: s, n, esPrincipal, rest, r: resumenPedidos(s, zonaDe(n)) };
    };
    const hijas = sedesDe(slug);
    const filas = [fila(slug, req.negocio, true), ...hijas.map((h) => fila(h.slug, h.negocio, false))];
    const suma = (f) => filas.reduce((t, x) => t + f(x.r), 0);
    const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
    const estado = (rest) => (rest.activo ? "Recibe pedidos" : rest.soloMenu ? "Solo muestra el menú" : "Sin abrir");
    const url = (sub) => e(urlPanel(req, `/sedes${sub}`));
    const unir = paraUnir(req, slug);
    const productos = leerRestaurante(slug).productos.length;
    const aviso = typeof req.query.aviso === "string" ? req.query.aviso.slice(0, 300) : "";

    res.send(pagina("Sedes", `
      .sd{max-width:820px;margin:0 auto;}
      .sd-tot{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:18px 0;}
      .sd-tot .r-caja{margin:0;}
      .sd-tot span{display:block;font-size:.82rem;}
      .sd-tot b{display:block;font-size:1.5rem;}
      .sd-lista .r-caja{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:center;justify-content:space-between;}
      .sd-dato{flex:1 1 220px;min-width:0;}
      .sd-dato b{font-size:1.05rem;overflow-wrap:anywhere;}
      .sd-num{display:flex;gap:18px;flex-wrap:wrap;}
      .sd-num span{font-size:.8rem;}
      .sd-num strong{display:block;font-size:1.05rem;}
      .sd-op{display:flex;gap:8px;flex-wrap:wrap;}
      .sd-op form{margin:0;}
      .sd-check{display:flex!important;align-items:center;gap:10px;margin:10px 0;font-weight:500;}
      .sd-check input{width:20px;height:20px;flex:none;}
      .sd h2{margin:30px 0 8px;font-size:1.2rem;}`, `
      <div class="content sd">
        <p><a href="${e(urlPanel(req))}">← Volver al panel</a></p>
        <h1 class="titulo-pagina">Tus sedes</h1>
        <p class="r-suave">Cada sede tiene su propio panel, mesas, equipo y pagos. Desde aquí ves cómo van todas.</p>
        ${aviso ? `<p class="r-caja" role="status"><b>${e(aviso)}</b></p>` : ""}
        <div class="sd-tot">
          <div class="r-caja"><span>Ventas de hoy</span><b>${pesos(suma((r) => r.hoy.ventas))}</b><span>${plural(suma((r) => r.hoy.pedidos), "pedido", "pedidos")}</span></div>
          <div class="r-caja"><span>Últimos 7 días</span><b>${pesos(suma((r) => r.ventas7))}</b><span>${plural(suma((r) => r.pedidos7), "pedido", "pedidos")}</span></div>
          <div class="r-caja"><span>En curso ahora</span><b>${suma((r) => r.enCurso)}</b><span>en ${plural(filas.length, "sede", "sedes")}</span></div>
        </div>
        <div class="sd-lista">
        ${filas.map((x) => `
          <div class="r-caja">
            <div class="sd-dato"><b>${e(x.n.nombre)}</b>
              <div class="r-suave">${x.esPrincipal ? "Principal · " : ""}${[x.n.direccion, x.n.ciudad].filter(Boolean).map(e).join(", ")}${x.n.direccion || x.n.ciudad ? " · " : ""}${estado(x.rest)}</div></div>
            <div class="sd-num">
              <span>Hoy<strong>${pesos(x.r.hoy.ventas)}</strong></span>
              <span>7 días<strong>${pesos(x.r.ventas7)}</strong></span>
              <span>En curso<strong>${x.r.enCurso}</strong></span>
            </div>
            ${x.esPrincipal ? "" : `<div class="sd-op">
              <form method="POST" action="${url(`/${encodeURIComponent(x.slug)}/entrar`)}"><button type="submit" class="r-btn">Abrir panel</button></form>
              <form method="POST" action="${url(`/${encodeURIComponent(x.slug)}/separar`)}" data-confirmar="¿Separar esta sede? No se borra nada, pero ya no la verás aquí."><button type="submit" class="r-btn claro">Separar</button></form>
            </div>`}
          </div>`).join("")}
        </div>

        <h2>Abrir otra sede</h2>
        <form class="r-caja" method="POST" action="${url("/nueva")}">
          <label>Nombre de la sede<input class="r-campo" name="nombre" maxlength="80" required placeholder="Ej: ${e(req.negocio.nombre)} Chía"></label>
          <label>Ciudad<input class="r-campo" name="ciudad" maxlength="60" required value="${e(req.negocio.ciudad || "")}"></label>
          <label>Dirección (opcional)<input class="r-campo" name="direccion" maxlength="120"></label>
          <label>¿Cuántas mesas creamos?<input class="r-campo" name="mesas" type="number" inputmode="numeric" min="0" max="${MAX_MESAS_NUEVAS}" value="0"></label>
          <label class="sd-check"><input type="checkbox" name="copiar" value="si" checked> Copiar el menú de esta sede (${plural(productos, "producto", "productos")}, con fotos)</label>
          <p class="r-suave">Empieza con ${diasPrueba} días gratis. Después cuesta ${pesos(precioMensual)} al mes, IVA incluido, como cualquier sede. Las cuentas de pago y el equipo se configuran en el panel de cada una.</p>
          <button type="submit" class="r-btn">Crear sede</button>
        </form>

        ${hijas.length ? `
        <h2>Mandar este menú a otras sedes</h2>
        <form class="r-caja" method="POST" action="${url("/menu")}" data-confirmar="¿Actualizar el menú y los precios de las sedes marcadas?">
          <p class="r-suave">Lleva los productos, precios y fotos de ${e(req.negocio.nombre)}. No cambia lo que cada sede tenga agotado.</p>
          ${hijas.map((h) => `<label class="sd-check"><input type="checkbox" name="s_${e(h.slug)}" value="si" checked> ${e(h.negocio.nombre)}</label>`).join("")}
          <label class="sd-check"><input type="checkbox" name="quitar" value="si"> Quitar también los productos que solo tiene esa sede</label>
          <button type="submit" class="r-btn">Actualizar menús</button>
        </form>` : ""}

        <h2>Unir un negocio que ya tienes en Tapin</h2>
        <div class="r-caja">
          ${unir.length ? unir.map((u) => `
          <form method="POST" action="${url("/unir")}" class="r-fila" style="margin:6px 0;">
            <span>${e(u.nombre)}</span><input type="hidden" name="sede" value="${e(u.slug)}"><button type="submit" class="r-btn claro">Unir como sede</button>
          </form>`).join("") : `<p class="r-suave" style="margin:0;">Abre primero el panel de ese negocio en este mismo navegador y vuelve aquí. Debe tener el mismo correo que este.</p>`}
        </div>
      </div>
      <script>for (const f of document.querySelectorAll("[data-confirmar]")) f.addEventListener("submit", (ev) => { if (!confirm(f.dataset.confirmar)) ev.preventDefault(); });</script>`));
  });

  const limpio = (x, max) => (typeof x === "string" ? x.replace(/\s+/g, " ").trim().slice(0, max) : "");

  app.post(`${base}/nueva`, exigirDueno, exigirPrincipal, limitarIntentos(20, 60), (req, res) => {
    const { slug } = req.params;
    const nombre = limpio(req.body.nombre, 80), ciudad = limpio(req.body.ciudad, 60), direccion = limpio(req.body.direccion, 120);
    const mesas = req.body.mesas === undefined || req.body.mesas === "" ? 0 : Number(req.body.mesas);
    if (!nombre || !ciudad) return paginaMensaje(res, 400, "Faltan datos", "Escribe el nombre y la ciudad de la sede.");
    if (!Number.isInteger(mesas) || mesas < 0 || mesas > MAX_MESAS_NUEVAS) return paginaMensaje(res, 400, "Revisa las mesas", `Escribe un número entre 0 y ${MAX_MESAS_NUEVAS}. Luego puedes agregar más.`);
    const hijas = sedesDe(slug);
    if (hijas.length + 1 >= MAX_SEDES) return paginaMensaje(res, 400, "Demasiadas sedes", "Escríbenos por WhatsApp para ampliarlo.");
    // Un doble toque en el botón no crea dos sedes iguales.
    if ([req.negocio, ...hijas.map((h) => h.negocio)].some((n) => String(n.nombre).toLowerCase() === nombre.toLowerCase())) {
      return paginaMensaje(res, 409, "Ese nombre ya existe", "Ya tienes una sede con ese nombre. Usa otro para no confundirlas.");
    }
    const de = leerRestaurante(slug);
    const nueva = crearSede(slug, req.negocio, { nombre, ciudad, direccion, tipoLocal: de.tipoLocal }, req);
    const rest = leerRestaurante(nueva);
    for (const k of AJUSTES) if (de[k] !== undefined) rest[k] = de[k];
    for (let i = 1; i <= mesas; i++) rest.mesas.push({ codigo: aleatorio(6), nombre: `Mesa ${i}` });
    if (req.body.copiar === "si") {
      copiarProductos(de, rest, { nuevoId: () => aleatorio(6), copiarFoto: (a, b) => copiarFotoProducto(slug, a, nueva, b), max: MAX_PRODUCTOS });
      rest.fotosCategoria = copiarFotosCategorias(slug, de, nueva);
    }
    anotar(rest, quienPanel(req), `Creó esta sede desde ${req.negocio.nombre}`);
    guardarRestaurante(nueva, rest);
    res.redirect(303, volver(req, `${nombre} quedó creada. Ábrela para conectar los pagos, crear el PIN del equipo y empezar a recibir pedidos.`));
  });

  app.post(`${base}/menu`, exigirDueno, exigirPrincipal, limitarIntentos(30, 60), (req, res) => {
    const { slug } = req.params;
    const de = leerRestaurante(slug);
    if (!de.productos.length) return paginaMensaje(res, 400, "Tu menú está vacío", "Agrega productos en esta sede antes de mandarlos a las demás.");
    const elegidas = sedesDe(slug).filter((h) => req.body[`s_${h.slug}`] === "si");
    if (!elegidas.length) return paginaMensaje(res, 400, "Elige una sede", "Marca al menos una sede para actualizar.");
    const bien = [], mal = [];
    for (const h of elegidas) {
      const rest = leerRestaurante(h.slug);
      const viejas = new Map(rest.productos.map((p) => [p.id, p.foto]));
      const r = copiarProductos(de, rest, {
        quitar: req.body.quitar === "si", nuevoId: () => aleatorio(6), max: MAX_PRODUCTOS,
        copiarFoto: (a, b) => copiarFotoProducto(slug, a, h.slug, b),
      });
      if (r.error) { mal.push(`${h.negocio.nombre}: ${r.error}`); continue; }
      rest.fotosCategoria = { ...(rest.fotosCategoria || {}), ...copiarFotosCategorias(slug, de, h.slug) };
      anotar(rest, quienPanel(req), `Menú actualizado desde ${req.negocio.nombre}: ${r.nuevos} nuevos, ${r.actualizados} actualizados, ${r.quitados} quitados`);
      guardarRestaurante(h.slug, rest);
      // Las fotos viejas se borran solo cuando ya quedó guardado el menú nuevo.
      for (const p of rest.productos) {
        const vieja = viejas.get(p.id);
        if (vieja && vieja !== p.foto) borrarFoto(h.slug, { id: p.id, foto: vieja });
      }
      for (const p of r.borrados) borrarFoto(h.slug, p);
      bien.push(h.negocio.nombre);
    }
    const partes = [];
    if (bien.length) partes.push(`Menú actualizado en ${bien.join(", ")}.`);
    if (mal.length) partes.push(`No se cambió ${mal.join("; ")}.`);
    res.redirect(303, volver(req, partes.join(" ")));
  });

  app.post(`${base}/unir`, exigirDueno, exigirPrincipal, limitarIntentos(20, 60), (req, res) => {
    const { slug } = req.params;
    const s = typeof req.body.sede === "string" ? req.body.sede : "";
    if (!paraUnir(req, slug).some((u) => u.slug === s)) {
      return paginaMensaje(res, 403, "No se puede unir", "Abre primero el panel de ese negocio en este navegador. Debe tener el mismo correo.");
    }
    if (sedesDe(slug).length + 1 >= MAX_SEDES) return paginaMensaje(res, 400, "Demasiadas sedes", "Escríbenos por WhatsApp para ampliarlo.");
    const n = obtenerNegocio(s);
    guardarCambiosNegocio(s, n, { sedeDe: slug });
    res.redirect(303, volver(req, `${n.nombre} ahora es una de tus sedes.`));
  });

  app.post(`${base}/:sede/entrar`, exigirDueno, exigirPrincipal, exigirSede, (req, res) => {
    ponerCookieSesion(res, req.params.sede);
    res.redirect(303, `/mi-panel/${encodeURIComponent(req.params.sede)}/restaurante`);
  });

  app.post(`${base}/:sede/separar`, exigirDueno, exigirPrincipal, exigirSede, (req, res) => {
    guardarCambiosNegocio(req.params.sede, req.sede, { sedeDe: undefined });
    res.redirect(303, volver(req, `${req.sede.nombre} ya no está en este grupo. Sigue funcionando con su propio panel.`));
  });
}

module.exports = { montar, copiarProductos };
