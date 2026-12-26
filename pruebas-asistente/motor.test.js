"use strict";
// Pruebas del motor del asistente: node --test pruebas-asistente/*.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const m = require("../asistente-motor");

const d = (abre, cierra) => ({ abre, cierra });
// Sábado 26 de diciembre de 2026, 3:00 a. m. Cierra los lunes.
const base = () => ({
  config: { direccion: "Calle 5 # 6-10, Chía", horario: { 0: d("11:00", "21:00"), 1: null, 2: d("11:00", "22:00"), 3: d("11:00", "22:00"), 4: d("11:00", "22:00"), 5: d("11:00", "23:00"), 6: d("11:00", "23:00") },
    preguntas: [{ p: "¿Tienen parqueadero?", r: "Sí, gratis para clientes." }, { p: "¿Aceptan mascotas?", r: "Sí, en la terraza." }], reservas: { activa: true } },
  productos: [
    { id: "1", nombre: "Hamburguesa clásica", categoria: "Hamburguesas", precio: 24000, descripcion: "Carne, queso y papas", disponible: true },
    { id: "2", nombre: "Limonada de coco", categoria: "Bebidas", precio: 11000, disponible: true },
    { id: "3", nombre: "Limonada natural", categoria: "Bebidas", precio: 7000, disponible: true },
    { id: "4", nombre: "Ajiaco", categoria: "Platos fuertes", precio: 28000, disponible: false }],
  reservas: [], pagos: ["Efectivo", "Tarjeta", "Transferencia"], pesos: (n) => "$" + n.toLocaleString("es-CO"), ahora: { fecha: "2026-12-26", hora: "03:00" }, masPedidos: () => ["2", "1"],
});
const di = (t, estado, ctx = base()) => { const x = m.responder(ctx, t, estado); return { ...x, texto: x.texto.replace(/\u00a0/g, " ") }; };
const reserva = (t, ctx) => (di(t, {}, ctx).estado.reserva || {});

test("entiende la reserva en una sola frase", () => {
  for (const [t, e] of [
    ["mesa para 4 mañana a las 8", { personas: 4, fecha: "2026-12-27", hora: "20:00" }],
    ["¿Tienen mesa mañana a las 8 para cuatro?", { personas: 4, fecha: "2026-12-27", hora: "20:00" }],
    ["quiero reserbar para dos personas el viernes 7:30 pm", { personas: 2, fecha: "2027-01-01", hora: "19:30" }],
    ["reserva para el 5 de enero a las 7 y media de la noche, somos 6", { personas: 6, fecha: "2027-01-05", hora: "19:30" }],
    ["reservar hoy al mediodia para 3", { personas: 3, fecha: "2026-12-26", hora: "12:00" }],
    ["reserva 30/12 a la 1 pm para 5 personas", { personas: 5, fecha: "2026-12-30", hora: "13:00" }],
    ["una mesa para esta noche a las 9, seremos dos", { personas: 2, fecha: "2026-12-26", hora: "21:00" }],
    ["reserva pasado mañana", { }],
    ["mesa para las 8 el domingo", { fecha: "2026-12-27", hora: "20:00" }],
    ["reserva a nombre de Laura Gómez para 2 mañana a las 7 pm, 300 123 4567", { personas: 2, fecha: "2026-12-27", hora: "19:00", nombre: "Laura Gómez", celular: "3001234567" }],
  ]) assert.deepEqual(reserva(t), e, t);
});
test("mañana (día) y en la mañana (parte del día) no se confunden", () => {
  const c = base(); c.config.horario = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((x) => [x, d("07:00", "22:00")]));
  assert.deepEqual(reserva("reserva mañana a las 8 de la mañana para 2", c), { personas: 2, fecha: "2026-12-27", hora: "08:00" });
  assert.deepEqual(reserva("reserva el domingo a las 9 de la mañana para 2", c), { personas: 2, fecha: "2026-12-27", hora: "09:00" });
  const x = di("reserva para 2 mañana a las 8", {}, c);
  assert.match(x.texto, /8 a\. m\. o a las 8 p\. m\./);
  assert.equal(di("8 p. m.", x.estado, c).estado.reserva.hora, "20:00");
});
test("si no está claro cuántos son, pregunta", () => {
  const x = di("mesa mañana a las 8 pm, somos como cuatro o cinco, depende de si mi suegra se anima");
  assert.equal(x.estado.reserva.personas, undefined);
  assert.match(x.texto, /cuántas personas/);
});
test("conversación completa paso a paso", () => {
  let x = di("Hacer una reserva");
  assert.equal(x.estado.falta, "personas");
  for (const [t, f] of [["4", "fecha"], ["Mañana", "hora"], ["8", "nombre"], ["soy samuel angarita", "celular"], ["3001234567", "confirmar"]]) { x = di(t, x.estado); assert.equal(x.estado.falta, f, t); }
  assert.equal(x.confirmar, "reserva");
  assert.match(x.texto, /4 personas, mañana, domingo 27 de diciembre, a las 8 p\. m\. A nombre de Samuel Angarita, celular 3001234567/);
  x = di("Cambiar la hora", x.estado);
  assert.equal(x.estado.falta, "hora");
  x = di("a las 7", x.estado);
  assert.equal(x.estado.reserva.hora, "19:00"); assert.equal(x.confirmar, "reserva");
});
test("responde una pregunta en medio de la reserva y sigue", () => {
  const x = di("¿tienen parqueadero?", di("mesa para 4 mañana a las 8").estado);
  assert.match(x.texto, /gratis para clientes[\s\S]*Sigamos con tu reserva[\s\S]*nombre/);
  assert.equal(x.estado.reserva.personas, 4);
});
test("no acepta días cerrados, horas cerradas ni pasadas", () => {
  assert.match(di("mesa para 2 el lunes a las 8 pm").texto, /lunes está cerrado/);
  assert.match(di("mesa para 2 mañana a las 11 pm").texto, /está cerrado/);
  assert.match(di("mesa para 2 hoy a las 8", {}, { ...base(), ahora: { fecha: "2026-12-26", hora: "20:30" } }).texto, /ya pasó/);
  assert.match(di("mesa para 40 mañana a las 8 pm").texto, /hasta 12 personas/);
});
test("cupo automático: cuenta las reservas cercanas y ofrece otra hora", () => {
  const c = base(); c.config.reservas = { activa: true, auto: true, cupo: 10 };
  c.reservas = [{ fecha: "2026-12-27", hora: "19:30", personas: 8, estado: "confirmada" }, { fecha: "2026-12-27", hora: "20:00", personas: 9, estado: "rechazada" }];
  const x = di("mesa para 4 mañana a las 8 pm", {}, c);
  assert.match(x.texto, /no hay cupo para 4/); assert.ok(x.opciones.length);
  assert.equal(m.problemaReserva(c, { personas: 2, fecha: "2026-12-27", hora: "20:00" }), null);
});
test("bar que cierra de madrugada", () => {
  const c = base(); c.config.horario = { 5: d("18:00", "03:00"), 6: d("18:00", "03:00") };
  assert.equal(m.problemaReserva(c, { personas: 2, fecha: "2026-12-27", hora: "01:00" }), null);
  assert.ok(m.problemaReserva(c, { personas: 2, fecha: "2026-12-27", hora: "04:00" }));
  assert.match(di("¿están abiertos?", {}, { ...c, ahora: { fecha: "2026-12-26", hora: "02:00" } }).texto, /Ahora está abierto/);
});
test("preguntas del negocio", () => {
  for (const [t, e] of [
    ["¿Cuánto vale la hamburguesa?", /Hamburguesa clásica\. Vale \$24\.000/], ["tienen limonada", /Limonada de coco: \$11\.000[\s\S]*Limonada natural/], ["¿hay ajiaco?", /agotado/],
    ["orario", /Lunes: cerrado/], ["¿abren mañana?", /Mañana, domingo 27 de diciembre: de 11 a\. m\. a 9 p\. m\./], ["dónde quedan", /Calle 5/], ["aceptan nequi", /Efectivo, Tarjeta/],
    ["tienen parqeadero?", /gratis para clientes/], ["puedo llevar mascotas", /terraza/], ["algo de menos de 12 mil", /Limonada de coco/], ["algo de menos de 20.000", /Limonada de coco/], ["qué me recomiendas", /Lo que más piden:\nLimonada de coco/],
    ["Bebidas", /Limonada natural/], ["Ver el menú", /Qué quieres ver/], ["hola", /Qué necesitas/], ["gracias", /Con gusto/], ["¿están abiertos ahora?", /cerrado/],
  ]) assert.match(di(t).texto, e, t);
});
test("alergias: nunca asegura nada", () => assert.match(di("soy alérgico al maní, ¿puedo comer la hamburguesa?").texto, /No puedo asegurar/));
test("lo que no sabe lo admite y lo anota", () => { const x = di("¿hacen eventos con mariachis?"); assert.equal(x.noSupo, true); assert.ok(x.opciones.includes("Dejar un mensaje")); });
test("dejar un mensaje", () => {
  let x = di("Dejar un mensaje");
  for (const t of ["Quiero cotizar un cumpleaños", "Ana", "300 555 1234"]) x = di(t, x.estado);
  assert.equal(x.confirmar, "mensaje"); assert.equal(x.estado.mensaje.celular, "3005551234");
  assert.deepEqual(di("Cancelar", x.estado).estado, {});
});
test("aguanta basura y estados alterados", () => {
  for (const t of ["", null, "💥💥", "<script>alert(1)</script>", "a".repeat(5000), "((((", "__proto__", "9".repeat(80), {}])
    for (const e of [undefined, null, [], "x", { reserva: { personas: "4", fecha: "2026-99-99", hora: "99:99", nombre: {}, celular: 5 }, falta: "constructor" }, { reserva: {}, falta: "toString" }, { mensaje: [] , falta: "texto" }]) {
      const x = di(t, e); assert.equal(typeof x.texto, "string"); assert.ok(x.estado);
    }
});
test("el estado final siempre lo decide el servidor", () => assert.ok(m.problemaReserva(base(), { personas: 2, fecha: "2020-01-01", hora: "20:00" })));
test("más formas de pedir y de preguntar", () => {
  for (const [t, e] of [
    ["Buenas noches, me regala una reserva para 6 el sabado a las 7pm porfa", { personas: 6, fecha: "2026-12-26", hora: "19:00" }],
    ["reserva 31 de diciembre 8pm 10 personas", { personas: 10, fecha: "2026-12-31", hora: "20:00" }],
    ["quiero una mesa para dos", { personas: 2 }],
    ["reservar para mi y mi novia mañana 7:30", { fecha: "2026-12-27", hora: "19:30" }],
    ["reserva el 28 a las 12", { }],
    ["reserva para el martes a la una de la tarde para tres", { personas: 3, fecha: "2026-12-29", hora: "13:00" }],
    ["mesa mañana de 7 a 9 para 4", { personas: 4, fecha: "2026-12-27" }],
  ]) { const r = reserva(t); if (Object.keys(e).length) assert.deepEqual(r, e, t); }
  for (const [t, e] of [["¿a qué hora cierran el domingo?", /11 a\. m\. a 9 p\. m\./], ["hasta qué hora abren hoy", /11 a\. m\. a 11 p\. m\./], ["qué bebidas tienen", /Limonada natural/],
    ["tienen algo de coco", /Limonada de coco/], ["cuánto cuesta el ajiaco", /agotado/], ["quiero hablar con el dueño", /Escribe tu mensaje/], ["cancelar mi reserva", /enlace/], ["¿venden pizza?", /no lo sé/i], ["¿cuánto se demora el pedido?", /no lo sé/i]])
    assert.match(di(t).texto, e, t);
});
test("la hora se lee bien", () => {
  const ctx = base(), r = { personas: 2, fecha: "2026-12-27", hora: "13:00", nombre: "Ana", celular: "3001234567" };
  assert.match(m.resumenReserva(ctx, r), /a la 1 p\.\sm\. A nombre/);
  assert.match(m.resumenReserva(ctx, { ...r, hora: "20:00" }), /a las 8 p\.\sm\. A nombre/);
});
test("cambios en un producto: \"sin\" no se ignora y se recuerda de qué se hablaba", () => {
  const c = { ...base(), pideEnMenu: true, enlaceMenu: "/menu/X" };
  let x = di("Limonada de coco sin coco", {}, c);
  assert.match(x.texto, /Limonada de coco: \$11\.000\.\nPara pedirla “sin coco”, toca \+ en el menú y escríbelo en la nota\. El equipo te confirma/);
  x = di("La quiero pedir sin coco encima", x.estado, c); assert.match(x.texto, /“sin coco encima”/);
  x = di("no quiero coco", x.estado, c); assert.match(x.texto, /“sin coco”/);
  x = di("¿cuánto vale?", x.estado, c); assert.match(x.texto, /Limonada de coco\. Vale \$11\.000/);
  x = di("la quiero", x.estado, c); assert.match(x.texto, /Para pedirla, toca \+/);
  assert.match(di("hamburguesa sin queso", {}, c).texto, /Hamburguesa clásica[\s\S]*“sin queso”/);
  assert.match(di("hamburguesa sin queso", {}, { ...c, pideEnMenu: false }).texto, /placa de tu mesa/);
  assert.match(di("ajiaco sin pollo", {}, c).texto, /está agotado/);
});
test("no finge saber lo que el menú no dice", () => {
  for (const [t, e] of [["¿la hamburguesa tiene azúcar?", /Lo de “azúcar” no lo sé/], ["¿cuánto se demora la hamburguesa?", /“demora” no lo sé/], ["algo vegetariano", /no te lo puedo asegurar/], ["algo sin azúcar", /no te lo puedo asegurar/]]) { const x = di(t); assert.match(x.texto, e, t); assert.equal(x.noSupo, true); }
  assert.doesNotMatch(di("¿la hamburguesa trae queso?").texto, /no lo sé/);
  assert.match(di("qué trae la hamburguesa").texto, /Carne, queso y papas/);
  assert.match(di("quiero la cuenta", {}, { ...base(), pideEnMenu: true }).texto, /Pedir la cuenta/);
  assert.match(di("algo de tomar").texto, /Limonada natural/);
});
