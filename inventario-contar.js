"use strict";
// inventario-contar.js
// Contar el inventario paso a paso: una cosa a la vez, en el orden de la bodega
// (pasillo, luego categoría). Se puede contar a mano o con lector de códigos / cámara.
// Lo contado se guarda en el celular mientras tanto, por si se cierra la página.
// Al final se ven las diferencias y se guarda todo de una vez.

const { CODIGO_CAMARA, ESTILO_CAMARA } = require("./inventario-cargar");

function montarConteo(app, alm, h) {
  const { leerRestaurante, guardarRestaurante, anotar, exigirDueno, rutaPanel, urlPanel, quienPanel, pagina, paginaMensaje,
    escaparHtml: e, jsonScript, logoSvg, nombreDe, cantidadValida, tiene, redondo, conInventario, TIPO_INV, UNIDADES } = h;
  const ruta = `${rutaPanel}/inventario/contar`;
  const MAX_ITEMS = 3000;

  // Lo que se puede contar: en una tienda, todos sus productos. En los negocios con
  // insumos, sus insumos y los productos que ya se cuentan por unidad (no los platos).
  function cosas(slug) {
    const rest = leerRestaurante(slug);
    const T = TIPO_INV[rest.tipoLocal || "restaurante"] || null;
    // En los negocios con insumos, lo que todavía no se cuenta y no tiene receta va aparte
    // (gaseosas, cervezas, lo que se vende tal cual): solo se cuenta si el dueño lo elige.
    const inv = alm.ver(slug);
    const conReceta = (id) => ((inv.recetas || {})[id] || []).length > 0;
    const prods = alm.lista(slug, rest).filter((x) => !x.porReceta && (!T || x.quedan !== null || !conReceta(x.id))).map((x) => ({
      id: x.id, nombre: x.nombre, grupo: x.categoria || "", pasillo: x.pasillo || "", barras: x.barras || "", codigo: x.codigo || "", quedan: x.quedan, unidad: "",
      ...(T && x.quedan === null ? { aparte: true } : {}),
    }));
    const ins = T ? alm.insumos(slug).map((x) => ({
      id: x.id, nombre: x.nombre, grupo: T.insumos, pasillo: "", barras: "", codigo: "", quedan: x.quedan, unidad: x.unidad && x.unidad !== "u" ? UNIDADES[x.unidad] : "",
    })) : [];
    const lugar = (a, b) => (!a.pasillo && b.pasillo ? 1 : a.pasillo && !b.pasillo ? -1 : a.pasillo.localeCompare(b.pasillo, "es", { numeric: true }));
    return ins.concat(prods).sort((a, b) => lugar(a, b) || a.grupo.localeCompare(b.grupo, "es") || a.nombre.localeCompare(b.nombre, "es"));
  }

  // Guarda el conteo. Cada cosa: { id, n, antes }. "antes" es lo que Tapin tenía cuando
  // se abrió la página: si se vendió algo mientras se contaba, esa venta no se pierde.
  app.post(ruta, exigirDueno, conInventario, (req, res) => {
    const { slug } = req.params;
    const items = req.body && req.body.items;
    if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) return res.status(400).json({ error: "Todavía no has contado nada." });
    const rest = leerRestaurante(slug), inv = alm.leer(slug), quien = quienPanel(req);
    const vistos = new Set();
    let diferentes = 0;
    for (const it of items) {
      const id = it && typeof it.id === "string" ? it.id : "";
      const ins = id && tiene(inv.insumos || {}, id) ? inv.insumos[id] : null;
      const p = ins ? null : rest.productos.find((x) => x.id === id);
      if (!ins && !p) return res.status(409).json({ error: "Algo de la lista ya no existe. Recarga la página; lo que contaste sigue guardado en este celular." });
      const nombre = ins ? ins.nombre : p.nombre;
      if (vistos.has(id)) return res.status(400).json({ error: `${nombre} está dos veces.` });
      vistos.add(id);
      const n = cantidadValida(typeof it.n === "number" ? it.n : String(it.n == null ? "" : it.n));
      if (n === null) return res.status(400).json({ error: `${nombre}: revisa la cantidad.` });
      const x = tiene(inv.productos, id) ? inv.productos[id] : (inv.productos[id] = {});
      const visto = it.antes === "" || it.antes == null ? NaN : Number(it.antes);
      let delta;
      if (typeof x.stock === "number" && Number.isFinite(visto)) delta = redondo(n - visto);
      else { if (typeof x.stock !== "number") x.stock = 0; delta = redondo(n - x.stock); }
      if (delta) diferentes++;
      alm.mover(inv, { id, nombre, delta, motivo: "Conteo", quien });
    }
    inv.ultimoConteo = { cuando: new Date().toISOString(), cosas: items.length, diferentes };
    alm.guardar(slug, inv);
    anotar(rest, quien, `Contó el inventario: ${items.length === 1 ? "1 cosa" : `${items.length} cosas`}, ${diferentes === 1 ? "1 con diferencia" : `${diferentes} con diferencia`}`);
    guardarRestaurante(slug, rest);
    res.json({ ok: true, contadas: items.length, diferentes, cosas: cosas(slug) });
  });

  app.get(ruta, exigirDueno, (req, res) => {
    const { slug } = req.params;
    if (!alm.activo(slug)) return paginaMensaje(res, 409, "Primero activa el inventario", "Vuelve al panel, entra a Inventario y toca Activar inventario.");
    const lista = cosas(slug);
    const volver = urlPanel(req) + "#inventario";
    res.send(pagina(`Contar inventario — ${nombreDe(slug)}`, ESTILO, `
      <div class="topbar"><div>${logoSvg("#FFFFFF", 26)}</div></div>
      <main class="content">
        <div class="r-fila" style="flex-wrap:wrap;margin-bottom:6px;">
          <h1 class="titulo-pagina">Contar inventario</h1>
          <a class="r-btn claro" style="text-decoration:none;" href="${e(volver)}">Volver al panel</a>
        </div>
        <div id="n-error" class="r-error" role="alert" hidden></div>
        ${lista.length ? `
        <section id="n-inicio" class="r-caja">
          <div id="n-seguir" class="n-seguir" hidden>
            <p><b id="n-seguir-texto"></b></p>
            <div class="n-botones"><button type="button" class="r-btn" id="n-seguir-si">Seguir contando</button><button type="button" class="r-btn claro" id="n-seguir-no">Empezar de nuevo</button></div>
          </div>
          <h2 class="n-titulo">¿Qué vas a contar hoy?</h2>
          <p class="r-suave">Tapin te muestra una cosa a la vez, en el orden de tu bodega. Escribe cuántas hay y sigue. Al final ves las diferencias antes de guardar.</p>
          <div id="n-grupos" class="n-grupos" role="radiogroup" aria-label="Qué vas a contar"></div>
          <button type="button" class="r-btn n-empezar" id="n-empezar">Empezar a contar</button>
        </section>

        <section id="n-contar" class="r-caja" hidden>
          <div class="n-progreso"><span id="n-donde" role="status"></span><div class="n-barra" aria-hidden="true"><i id="n-barra"></i></div></div>
          <div class="n-cosa">
            <p class="n-lugar" id="n-lugar"></p>
            <h2 class="n-nombre" id="n-nombre"></h2>
            <p class="n-tapin" id="n-tapin"></p>
            <label class="n-label" for="n-cuantos" id="n-pregunta">¿Cuántas hay?</label>
            <div class="n-cuantos">
              <button type="button" class="r-btn claro" id="n-menos" aria-label="Una menos">−</button>
              <input class="r-campo" id="n-cuantos" type="number" min="0" step="any" inputmode="decimal" autocomplete="off">
              <button type="button" class="r-btn claro" id="n-mas" aria-label="Una más">+</button>
            </div>
            <p class="n-unidad" id="n-unidad"></p>
          </div>
          <div class="n-pasos">
            <button type="button" class="r-btn claro" id="n-atras">Atrás</button>
            <button type="button" class="r-btn" id="n-siguiente">Siguiente</button>
          </div>
          <button type="button" class="n-saltar" id="n-saltar">No la cuento ahora</button>
          <details class="n-lector">
            <summary>Contar con lector de códigos o con la cámara</summary>
            <p class="r-suave">Cada vez que pases un producto, suma 1 a ese producto. Si tienes muchos iguales, pasa uno y escribe cuántos son.</p>
            <div class="n-escaner">
              <input class="r-campo" id="n-codigo" inputmode="numeric" autocomplete="off" maxlength="40" placeholder="Pasa el lector o escribe el código y Enter" aria-label="Código de barras">
              <button type="button" class="r-btn claro" id="n-camara">Abrir la cámara</button>
            </div>
          </details>
          <div class="n-pie"><span id="n-llevas" class="r-suave"></span><button type="button" class="r-btn claro" id="n-revisar">Revisar y guardar</button></div>
        </section>

        <section id="n-final" class="r-caja" hidden>
          <h2 class="n-titulo">Revisa antes de guardar</h2>
          <p id="n-resumen"></p>
          <div id="n-diferencias"></div>
          <details class="n-iguales" id="n-iguales-caja" hidden><summary id="n-iguales-titulo"></summary><div id="n-iguales"></div></details>
          <p class="r-suave">Al guardar, lo que contaste reemplaza lo que tenía Tapin. Si se vendió algo mientras contabas, esa venta se descuenta igual.</p>
          <div class="n-pasos"><button type="button" class="r-btn claro" id="n-volver">Seguir contando</button><button type="button" class="r-btn" id="n-guardar">Guardar conteo</button></div>
        </section>

        <section id="n-listo" class="r-caja" hidden>
          <h2 class="n-titulo">Conteo guardado</h2>
          <p id="n-listo-texto"></p>
          <div class="n-pasos"><a class="r-btn" style="text-decoration:none;text-align:center;" href="${e(volver)}">Volver al panel</a><button type="button" class="r-btn claro" id="n-otro">Contar otra parte</button></div>
        </section>` : `
        <section class="r-caja"><p>Todavía no hay nada para contar. Agrega tus productos en <a href="${e(urlPanel(req, "/inventario/cargar"))}">Cargar productos</a>${TIPO_INV[leerRestaurante(slug).tipoLocal || "restaurante"] ? " o tus insumos en la sección Inventario del panel" : ""}.</p></section>`}
      </main>
      ${lista.length ? `<script>${CODIGO_CAMARA}(${clienteContar.toString()})(${jsonScript({ base: urlPanel(req, "/inventario/contar"), guardado: "tapin-conteo-" + slug, cosas: lista })});</script>` : ""}`));
  });
}

const ESTILO = `
      .content{max-width:640px;padding:18px 16px 70px;}
      .n-titulo{margin:0 0 6px;font-size:1.25rem;}
      .n-seguir{background:var(--r-tenue);border-radius:12px;padding:14px;margin:0 0 18px;}
      .n-seguir p{margin:0 0 10px;}
      .n-botones,.n-pasos{display:flex;flex-wrap:wrap;gap:10px;}
      .n-botones .r-btn,.n-pasos .r-btn{margin:0;}
      .n-pasos{margin-top:16px;}
      .n-pasos .r-btn{flex:1;min-height:52px;}
      .n-grupos{display:flex;flex-direction:column;gap:8px;margin:14px 0 16px;}
      .n-grupos label{display:flex;justify-content:space-between;gap:12px;align-items:center;border:1px solid var(--r-borde);border-radius:10px;padding:12px 14px;cursor:pointer;}
      .n-grupos label span{color:var(--r-suave);font-size:.88rem;white-space:nowrap;}
      .n-grupos label:has(input:checked){border-color:#0d432b;box-shadow:0 0 0 1px #0d432b inset;background:var(--r-tenue);}
      html.tapin-dark .n-grupos label:has(input:checked){border-color:#8fd3ae;box-shadow:0 0 0 1px #8fd3ae inset;}
      .n-grupos label:has(input:focus-visible){outline:3px solid #f2b632;outline-offset:2px;}
      .n-grupos input{position:absolute;opacity:0;}
      .n-empezar{width:100%;min-height:52px;margin:0;}
      .n-progreso{display:flex;flex-direction:column;gap:6px;margin-bottom:18px;font-size:.9rem;color:var(--r-suave);}
      .n-barra{height:6px;background:var(--r-tenue);border-radius:99px;overflow:hidden;}
      .n-barra i{display:block;height:100%;width:0;background:#1E8A35;transition:width .2s;}
      .n-cosa{text-align:center;}
      .n-lugar{margin:0;color:var(--r-suave);font-size:.9rem;min-height:1.3em;}
      .n-nombre{margin:4px 0 4px;font-size:1.6rem;line-height:1.2;overflow-wrap:anywhere;}
      .n-tapin{margin:0 0 16px;color:var(--r-suave);}
      .n-label{display:block;font-weight:700;margin-bottom:8px;}
      .n-cuantos{display:flex;gap:10px;justify-content:center;align-items:stretch;}
      .n-cuantos .r-btn{margin:0;min-width:64px;font-size:1.5rem;padding:0;}
      .n-cuantos .r-campo{margin:0;width:150px;font-size:2rem;font-weight:800;text-align:center;padding:10px;font-variant-numeric:tabular-nums;}
      .n-unidad{margin:6px 0 0;color:var(--r-suave);min-height:1.2em;}
      .n-saltar{display:block;margin:12px auto 0;font:inherit;font-size:.9rem;color:var(--r-suave);background:none;border:0;text-decoration:underline;cursor:pointer;padding:6px;}
      .n-saltar:hover{color:var(--r-texto);transform:none;box-shadow:none;}
      .n-lector{margin-top:18px;border-top:1px solid var(--r-borde);padding-top:12px;}
      .n-lector summary{cursor:pointer;font-weight:700;}
      .n-escaner{display:flex;gap:10px;}
      .n-escaner .r-campo{margin:0;flex:1;min-width:0;}
      .n-escaner .r-btn{margin:0;white-space:nowrap;}
      .n-pie{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-top:18px;border-top:1px solid var(--r-borde);padding-top:12px;}
      .n-pie .r-btn{margin:0;}
      .n-fila{display:flex;justify-content:space-between;gap:12px;border-top:1px solid var(--r-borde);padding:10px 0;overflow-wrap:anywhere;}
      .n-fila:first-child{border-top:0;}
      .n-fila small{display:block;color:var(--r-suave);}
      .n-fila b.menos{color:#b3261e;}
      .n-fila b.mas{color:#0d432b;}
      html.tapin-dark .n-fila b.menos{color:#ffb4a9;}
      html.tapin-dark .n-fila b.mas{color:#8fd3ae;}
      .n-fila button{font:inherit;font-size:.85rem;background:none;border:0;color:var(--r-suave);text-decoration:underline;cursor:pointer;padding:2px;}
      .n-iguales{margin-top:10px;}
      .n-iguales summary{cursor:pointer;font-weight:700;padding:6px 0;}
      ${ESTILO_CAMARA}
      @media(max-width:480px){.n-escaner{flex-direction:column;}.n-cuantos .r-campo{width:120px;}}`;

// ==================== CÓDIGO DEL NAVEGADOR ====================
// No corre en el servidor: se inserta con .toString(). Los textos se pintan con textContent.
function clienteContar(D) {
  const $ = (id) => document.getElementById(id);
  const crear = (tag, clase, contenido) => {
    const el = document.createElement(tag);
    if (clase) el.className = clase;
    if (contenido != null) el.textContent = contenido;
    return el;
  };
  const num = (n) => Number(n).toLocaleString("es-CO", { maximumFractionDigits: 3 });
  const error = (m) => { $("n-error").textContent = m || ""; $("n-error").hidden = !m; if (m) $("n-error").scrollIntoView({ block: "nearest" }); };
  const ver = (id) => { for (const x of ["n-inicio", "n-contar", "n-final", "n-listo"]) $(x).hidden = x !== id; };
  const porId = new Map(D.cosas.map((c) => [c.id, c]));

  // ---------- Grupos: todo, cada pasillo y cada categoría ----------
  // Lo "aparte" (productos que todavía no se cuentan) solo entra si se elige su grupo.
  const normales = D.cosas.filter((c) => !c.aparte);
  const grupos = normales.length ? [{ k: "todo", t: "Todo", ids: normales.map((c) => c.id) }] : [];
  const juntar = (campo, rotulo) => {
    const m = new Map();
    for (const c of normales) if (c[campo]) (m.get(c[campo]) || m.set(c[campo], []).get(c[campo])).push(c.id);
    for (const [v, ids] of m) grupos.push({ k: campo + ":" + v, t: rotulo(v), ids });
  };
  juntar("pasillo", (v) => "Pasillo " + v);
  if (new Set(normales.map((c) => c.grupo)).size > 1) juntar("grupo", (v) => v);
  const aparte = D.cosas.filter((c) => c.aparte);
  if (aparte.length) grupos.push({ k: "aparte", t: "Lo que vendes tal cual y aún no cuentas (bebidas, empacados)", ids: aparte.map((c) => c.id) });
  for (const [i, g] of grupos.entries()) {
    const l = crear("label");
    const r = crear("input");
    r.type = "radio"; r.name = "n-grupo"; r.value = g.k; r.checked = i === 0;
    l.append(r, crear("b", "", g.t), crear("span", "", g.ids.length === 1 ? "1 cosa" : g.ids.length + " cosas"));
    $("n-grupos").append(l);
  }

  // ---------- Estado, guardado en este celular ----------
  let s = { grupo: "todo", orden: [], i: 0, valores: {}, antes: {}, cuando: 0 };
  const guardarLocal = () => { s.cuando = Date.now(); try { localStorage.setItem(D.guardado, JSON.stringify(s)); } catch (_) { /* sin espacio: sigue sin respaldo */ } };
  const borrarLocal = () => { try { localStorage.removeItem(D.guardado); } catch (_) { /* nada */ } };
  const contadas = () => Object.keys(s.valores).filter((id) => porId.has(id));
  function empezar(k) {
    const g = grupos.find((x) => x.k === k) || grupos[0];
    s = { grupo: g.k, orden: g.ids.slice(), i: 0, valores: {}, antes: {}, cuando: 0 };
    for (const id of s.orden) s.antes[id] = porId.get(id).quedan;
    guardarLocal();
    ver("n-contar");
    pintar();
  }
  (function revisarGuardado() {
    let v = null;
    try { v = JSON.parse(localStorage.getItem(D.guardado) || "null"); } catch (_) { v = null; }
    if (!v || !v.orden || Date.now() - v.cuando > 3 * 864e5) { borrarLocal(); return; }
    v.orden = v.orden.filter((id) => porId.has(id));
    const n = Object.keys(v.valores || {}).filter((id) => porId.has(id)).length;
    if (!v.orden.length || !n) return;
    $("n-seguir-texto").textContent = "Tienes un conteo sin guardar: " + (n === 1 ? "1 cosa contada." : n + " cosas contadas.");
    $("n-seguir").hidden = false;
    $("n-seguir-si").onclick = () => { s = v; s.i = Math.min(s.i || 0, s.orden.length - 1); ver("n-contar"); pintar(); };
    $("n-seguir-no").onclick = () => { borrarLocal(); $("n-seguir").hidden = true; };
  })();
  $("n-empezar").onclick = () => empezar(document.querySelector("input[name=n-grupo]:checked").value);

  // ---------- Contar ----------
  const actual = () => porId.get(s.orden[s.i]);
  function pintar() {
    const c = actual();
    if (!c) return;
    const total = s.orden.length;
    $("n-donde").textContent = (grupos.find((g) => g.k === s.grupo) || grupos[0]).t + " · " + (s.i + 1) + " de " + total;
    $("n-barra").style.width = Math.round((s.i / total) * 100) + "%";
    $("n-lugar").textContent = [c.pasillo ? "Pasillo " + c.pasillo : "", c.grupo, c.barras || c.codigo].filter(Boolean).join(" · ");
    $("n-nombre").textContent = c.nombre;
    const antes = s.antes[c.id];
    $("n-tapin").textContent = c.aparte ? "Todavía no lo cuentas. Si es un plato que preparas, toca No la cuento ahora." : antes == null ? "Todavía no estaba contado." :"Según Tapin hay " + num(antes) + (c.unidad ? " " + c.unidad : "") + ".";
    $("n-pregunta").textContent = c.unidad ? "¿Cuánto hay?" : "¿Cuántas unidades hay?";
    $("n-unidad").textContent = c.unidad || "";
    $("n-cuantos").value = s.valores[c.id] == null ? "" : s.valores[c.id];
    $("n-atras").disabled = s.i === 0;
    $("n-siguiente").textContent = s.i === total - 1 ? "Terminar" : "Siguiente";
    const n = contadas().length;
    $("n-llevas").textContent = n === 1 ? "Llevas 1 contada" : "Llevas " + n + " contadas";
    $("n-cuantos").focus({ preventScroll: true });
    $("n-cuantos").select();
  }
  function leerCampo() {
    const c = actual(), t = String($("n-cuantos").value).trim().replace(",", ".");
    if (!c) return true;
    if (t === "") { delete s.valores[c.id]; return true; }
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || n > 1000000) { error("Escribe un número de 0 en adelante."); return false; }
    error("");
    s.valores[c.id] = Math.round(n * 1000) / 1000;
    return true;
  }
  function ir(paso) {
    if (!leerCampo()) return;
    const j = s.i + paso;
    guardarLocal();
    if (j >= s.orden.length) return revisar();
    s.i = Math.max(0, j);
    pintar();
  }
  $("n-siguiente").onclick = () => ir(1);
  $("n-atras").onclick = () => ir(-1);
  $("n-saltar").onclick = () => { $("n-cuantos").value = ""; ir(1); };
  $("n-cuantos").onkeydown = (ev) => { if (ev.key === "Enter") { ev.preventDefault(); ir(1); } };
  const cambiar = (d) => {
    const v = Number(String($("n-cuantos").value).replace(",", ".")) || 0;
    $("n-cuantos").value = Math.max(0, Math.round((v + d) * 1000) / 1000);
    leerCampo(); guardarLocal();
  };
  $("n-menos").onclick = () => cambiar(-1);
  $("n-mas").onclick = () => cambiar(1);
  $("n-cuantos").onchange = () => { if (leerCampo()) guardarLocal(); };

  // Con lector o cámara: cada pasada suma 1 a ese producto y lo muestra.
  function leerCodigo(cod) {
    const q = String(cod || "").trim().toLowerCase();
    if (!q) return "";
    if (!leerCampo()) return "Revisa el número antes de seguir.";
    const c = D.cosas.find((x) => (x.barras && x.barras.toLowerCase() === q) || (x.codigo && x.codigo.toLowerCase() === q));
    if (!c) return "Ese código no está en Tapin. Agrégalo en Cargar productos.";
    let j = s.orden.indexOf(c.id);
    if (j < 0) { s.orden.push(c.id); s.antes[c.id] = c.quedan; j = s.orden.length - 1; }
    s.i = j;
    s.valores[c.id] = Math.round(((s.valores[c.id] || 0) + 1) * 1000) / 1000;
    guardarLocal();
    pintar();
    return c.nombre + ": " + num(s.valores[c.id]);
  }
  $("n-codigo").onkeydown = (ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    const m = leerCodigo($("n-codigo").value);
    $("n-codigo").value = "";
    if (m) $("n-donde").textContent = m;
    $("n-codigo").focus();
  };
  $("n-camara").onclick = () => abrirCamara((cod) => leerCodigo(cod));

  // ---------- Revisar y guardar ----------
  function fila(c, antes, ahora) {
    const f = crear("div", "n-fila");
    const info = crear("div");
    info.append(crear("span", "", c.nombre), crear("small", "", (antes == null ? "No estaba contado" : "Tapin tenía " + num(antes)) + " · contaste " + num(ahora) + (c.unidad ? " " + c.unidad : "")));
    const lado = crear("div");
    lado.style.textAlign = "right";
    const d = antes == null ? null : Math.round((ahora - antes) * 1000) / 1000;
    lado.append(crear("b", d == null ? "" : d < 0 ? "menos" : d > 0 ? "mas" : "", d == null ? "Nuevo" : d === 0 ? "Igual" : (d > 0 ? "+" : "−") + num(Math.abs(d))));
    const corregir = crear("button", "", "Corregir");
    corregir.type = "button";
    corregir.onclick = () => { s.i = Math.max(0, s.orden.indexOf(c.id)); ver("n-contar"); pintar(); };
    lado.append(crear("br"), corregir);
    f.append(info, lado);
    return f;
  }
  function revisar() {
    const ids = contadas();
    if (!ids.length) { error("Todavía no has contado nada. Escribe cuántas hay y toca Siguiente."); ver("n-contar"); pintar(); return; }
    error("");
    const dif = [], igual = [];
    for (const id of ids) {
      const c = porId.get(id), antes = s.antes[id], ahora = s.valores[id];
      (antes != null && Math.round((ahora - antes) * 1000) === 0 ? igual : dif).push(fila(c, antes, ahora));
    }
    const sinContar = s.orden.length - ids.length;
    const nuevos = ids.filter((id) => s.antes[id] == null).length, cambian = dif.length - nuevos;
    $("n-resumen").textContent = (ids.length === 1 ? "Contaste 1 cosa" : "Contaste " + ids.length + " cosas") + ". "
      + (cambian ? (cambian === 1 ? "1 tiene diferencia con Tapin. " : cambian + " tienen diferencia con Tapin. ") : "")
      + (nuevos ? (nuevos === 1 ? "1 se cuenta por primera vez. " : nuevos + " se cuentan por primera vez. ") : "")
      + (!dif.length ? "Todo coincide con Tapin." : "")
      + (sinContar ? (dif.length ? "" : " ") + (sinContar === 1 ? "1 quedó sin contar y no cambia." : sinContar + " quedaron sin contar y no cambian.") : "");
    $("n-diferencias").replaceChildren(...dif);
    $("n-iguales-caja").hidden = !igual.length;
    $("n-iguales-titulo").textContent = igual.length === 1 ? "1 coincide con Tapin" : igual.length + " coinciden con Tapin";
    $("n-iguales").replaceChildren(...igual);
    ver("n-final");
    window.scrollTo(0, 0);
  }
  $("n-revisar").onclick = () => { if (leerCampo()) { guardarLocal(); revisar(); } };
  $("n-volver").onclick = () => { ver("n-contar"); pintar(); };
  $("n-guardar").onclick = async () => {
    const ids = contadas();
    if (!ids.length) return;
    const b = $("n-guardar");
    b.disabled = true; b.textContent = "Guardando…";
    error("");
    try {
      const [r, q] = D.base.split("?");
      const resp = await fetch(r + (q ? "?" + q : ""), {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ items: ids.map((id) => ({ id, n: s.valores[id], antes: s.antes[id] == null ? "" : s.antes[id] })) }),
      });
      const j = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(j.error || "No se pudo guardar. Inténtalo de nuevo.");
      borrarLocal();
      if (Array.isArray(j.cosas)) { D.cosas = j.cosas; porId.clear(); for (const c of j.cosas) porId.set(c.id, c); }
      $("n-listo-texto").textContent = "Se guardó el conteo de " + (j.contadas === 1 ? "1 cosa" : j.contadas + " cosas") + ". "
        + (j.diferentes ? (j.diferentes === 1 ? "1 tenía diferencia y ya quedó corregida." : j.diferentes + " tenían diferencia y ya quedaron corregidas.") : "Todo coincidía.");
      s = { grupo: "todo", orden: [], i: 0, valores: {}, antes: {}, cuando: 0 };
      ver("n-listo");
    } catch (err) {
      error(err instanceof TypeError ? "Sin conexión. Lo que contaste sigue guardado en este celular: inténtalo de nuevo." : err.message);
    }
    b.disabled = false; b.textContent = "Guardar conteo";
  };
  $("n-otro").onclick = () => { $("n-seguir").hidden = true; ver("n-inicio"); };
}

module.exports = { montarConteo };
