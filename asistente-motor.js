"use strict";
// asistente-motor.js
// El "cerebro" del asistente de cada negocio. Son reglas propias de Tapin: corre en
// este mismo servidor, no llama a ningún proveedor de IA y no inventa respuestas.
// Solo dice lo que está en el menú o lo que configuró el dueño; si no sabe, lo admite.
//
// No guarda nada. Recibe el mensaje y el estado de la conversación (que manda el
// celular y aquí se vuelve a revisar) y devuelve { texto, opciones, estado, ... }.

const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const NUMEROS = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12,
  trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20, veinticinco: 25, treinta: 30 };
const VACIAS = new Set(("a al algo algun alguna ahi aqui con como cual cuales cuando cuanto cuanta cuantos cuestan cuesta de del el ella ellos en es esa ese eso esta estan este esto "
  + "favor hay hola la las le les lo los me mi mis muy no nos o para pero por porfa porfavor precio precios puede puedo que quiero quisiera saber se si sin sobre son su sus te tiene tienen "
  + "tienes todo tu un una uno unos ustedes vale valen y ya yo buenas buenos dias tardes noches vende venden ofrecen manejan dan hacen acepta aceptan recibe reciben permite permiten llevar traer entrar ir necesito cuentan").split(" "));
// Palabras que se corrigen si vienen con un error de dedo ("reserba", "orario").
const CORREGIR = ["reserva", "reservar", "horario", "direccion", "ubicacion", "personas", "parqueadero", "efectivo", "tarjeta", "transferencia", "domicilio",
  "domingo", "miercoles", "viernes", "sabado", "mensaje", "cancelar", "abierto", "recomiendas"];
const NO_CORREGIR = new Set(["personal", "mensajes"]);

// Palabras que acompañan una pregunta sobre un producto y no cambian la respuesta.
const RELLENO = new Set(("quier quisier dame dam deme regal vend ped pid pide pedir pedirl orden ordenar compr comprar comprarl agreg agregar llev llevar encim arrib algun produc plat bebid comid men cart catalog carit "
  + "barat cost cuest val vale sale sali cuant tene tien teni qued disponibl agotad est esta estan hoy ahor ahorit aun todavi tambien entonce much bien ric ricos ric mejor favor graci otr igual cad unidad person "
  + "tom tomar tomarm com comer comerm beb beber prob probar antoj gust gustari ver mir sab dec dig pued podri ser seri mand traer traig dan mism est ese segur verdad mas prec par nosotr amig señor senor ok clar bueno bno list dale perfect uy ah").split(" "));
const quitarTildes = (s) => String(s).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function distancia1(a, b) { // ¿se diferencian en una sola letra (o dos volteadas)?
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
function normalizar(s) {
  const t = quitarTildes(String(s == null ? "" : s).slice(0, 300).toLowerCase())
    .replace(/a\.\s?m\b\.?/g, "am").replace(/p\.\s?m\b\.?/g, "pm")
    .replace(/(\d)\.(?=\d{3}\b)/g, "$1") // 20.000 -> 20000
    .replace(/[^a-z0-9ñ:/+\s]/g, " ").replace(/\s+/g, " ").trim();
  return t.split(" ").map((p) => (p.length < 5 || NO_CORREGIR.has(p) || CORREGIR.includes(p) ? p : CORREGIR.find((c) => distancia1(p, c)) || p)).join(" ");
}
const raiz = (p) => (p.length > 4 ? p.replace(/(es|s)$/, "") : p.replace(/s$/, "")).replace(/[aoe]$/, "");
const claves = (t) => [...new Set(normalizar(t).split(" ").filter((p) => p.length > 1 && !VACIAS.has(p)).map(raiz))].filter(Boolean);
const numero = (p) => (/^\d{1,3}$/.test(p) ? Number(p) : NUMEROS[p]);
const N = `(\\d{1,3}|${Object.keys(NUMEROS).join("|")})`;

// ---------- Fechas y horas, siempre en la hora local del negocio ----------
function ahoraLocal(zona, fecha = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: zona, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(fecha).map((x) => [x.type, x.value]));
  return { fecha: `${p.year}-${p.month}-${p.day}`, hora: `${p.hour}:${p.minute}` };
}
const aUtc = (fecha, hora = "00:00") => Date.parse(`${fecha}T${hora}:00Z`); // solo para restar fechas locales
const sumarDias = (fecha, n) => new Date(aUtc(fecha) + n * 864e5).toISOString().slice(0, 10);
const diaSemana = (fecha) => new Date(aUtc(fecha)).getUTCDay();
const fechaValida = (f) => typeof f === "string" && /^\d{4}-\d{2}-\d{2}$/.test(f) && !Number.isNaN(aUtc(f)) && new Date(aUtc(f)).toISOString().slice(0, 10) === f;
const horaValida = (h) => typeof h === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(h);
const minutos = (h) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3));
const dos = (n) => String(n).padStart(2, "0");
const sinDoblePunto = (s) => s.replace(/([ap]\.\sm\.)\./g, "$1"); // "8 p. m.." -> "8 p. m."
function decirHora(h) {
  const n = Number(h.slice(0, 2)), m = h.slice(3);
  return `${n % 12 || 12}${m === "00" ? "" : ":" + m} ${n < 12 ? "a.\u00a0m." : "p.\u00a0m."}`;
}
const aLas = (h) => `A la${/^(01|13)/.test(h) ? "" : "s"} ${decirHora(h)}`;
function decirFecha(f, hoy) {
  const d = new Date(aUtc(f));
  const larga = `${DIAS[d.getUTCDay()]} ${d.getUTCDate()} de ${MESES[d.getUTCMonth()]}`;
  return f === hoy ? `hoy, ${larga}` : f === sumarDias(hoy, 1) ? `mañana, ${larga}` : `el ${larga}`;
}

const diaAbierto = (horario, dia) => { const d = horario && horario[dia]; return d && horaValida(d.abre) && horaValida(d.cierra) ? d : null; };
const hayHorario = (horario) => [0, 1, 2, 3, 4, 5, 6].some((d) => diaAbierto(horario, d));
// Un bar que abre de 18:00 a 03:00 sigue abierto en la madrugada del día siguiente.
function estaAbierto(horario, fecha, hora) {
  const m = minutos(hora), hoy = diaAbierto(horario, diaSemana(fecha)), ayer = diaAbierto(horario, (diaSemana(fecha) + 6) % 7);
  if (hoy) {
    const a = minutos(hoy.abre), c = minutos(hoy.cierra);
    if (c > a ? m >= a && m < c : m >= a) return true;
  }
  return !!(ayer && minutos(ayer.cierra) <= minutos(ayer.abre) && m < minutos(ayer.cierra));
}
const decirDia = (d) => (d ? `de ${decirHora(d.abre)} a ${decirHora(d.cierra)}` : "cerrado");
function decirHorario(horario) { // junta los días seguidos con el mismo horario
  const orden = [1, 2, 3, 4, 5, 6, 0], grupos = [];
  for (const d of orden) {
    const t = decirDia(diaAbierto(horario, d)), g = grupos[grupos.length - 1];
    if (g && g.t === t) g.dias.push(d); else grupos.push({ t, dias: [d] });
  }
  return grupos.map(({ t, dias }) => {
    const n = dias.length === 1 ? DIAS[dias[0]] : `${DIAS[dias[0]]} ${dias.length === 2 ? "y" : "a"} ${DIAS[dias[dias.length - 1]]}`;
    return `${n[0].toUpperCase()}${n.slice(1)}: ${t}`;
  }).join("\n");
}

// [["Lunes", "cerrado"], ["Martes a domingo", "11 a. m. a 9 p. m."]]
const horarioPorDias = (h) => decirHorario(h).split("\n").map((l) => { const i = l.indexOf(": "); return [l.slice(0, i), l.slice(i + 2).replace(/^de /, "")]; });
const diaDeHoy = (h, ahora) => decirDia(diaAbierto(h, diaSemana(ahora.fecha)));
// "mañana" (el día) no es "en la mañana" (la parte del día).
const sinParteDelDia = (t) => t.replace(/\b(?:de|en|por) la (?:manana|tarde|noche|madrugada)\b/g, " ");
function leerFecha(t, hoy) {
  const s = sinParteDelDia(t);
  if (/\bpasado manana\b/.test(s)) return sumarDias(hoy, 2);
  if (/\bmanana\b/.test(s)) return sumarDias(hoy, 1);
  if (/\b(hoy|esta noche|esta tarde|ahorita)\b/.test(s)) return hoy;
  const anio = Number(hoy.slice(0, 4));
  const armar = (d, m) => {
    for (const a of [anio, anio + 1]) {
      const f = `${a}-${dos(m)}-${dos(d)}`;
      if (fechaValida(f) && f >= hoy) return f;
    }
    return null;
  };
  let m = s.match(new RegExp(`\\b${N} de (${MESES.join("|")}|setiembre)\\b`));
  if (m) return armar(numero(m[1]), m[2] === "setiembre" ? 9 : MESES.indexOf(m[2]) + 1);
  m = s.match(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/); // día/mes, como en Colombia
  if (m) return armar(Number(m[1]), Number(m[2]));
  m = s.match(/\b(domingo|lunes|martes|miercoles|jueves|viernes|sabado)\b/);
  if (m) {
    const falta = (DIAS.findIndex((d) => quitarTildes(d) === m[1]) - diaSemana(hoy) + 7) % 7;
    return sumarDias(hoy, falta === 0 && /\b(proximo|que viene|siguiente)\b/.test(s) ? 7 : falta);
  }
  m = s.match(/\b(?:el|dia) (?:dia )?(\d{1,2})\b(?!\s*(?:personas|pm|am|:))/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 31) {
    for (let i = 0; i < 62; i++) { const f = sumarDias(hoy, i); if (Number(f.slice(8)) === Number(m[1])) return f; }
  }
  return null;
}
// Devuelve { hora } , { dudosa: [h1, h2] } si puede ser a. m. o p. m., o null.
function leerHora(t, horario, fecha, suelta) {
  if (/\bmedio ?dia\b/.test(t)) return { hora: "12:00" };
  if (/\bmedia ?noche\b/.test(t)) return { hora: "00:00" };
  const m = t.match(new RegExp(`\\b(?:a|para|tipo|sobre|desde) las? ${N}(?::(\\d{2})| y (media|cuarto))?\\s*(am|pm)?\\b`))
    || t.match(/\b(\d{1,2}):(\d{2})()\s*(am|pm)?\b/) || t.match(new RegExp(`\\b${N}()(?: y (media|cuarto))?\\s*(am|pm)\\b`))
    || t.match(new RegExp(`\\b${N}()(?: y (media|cuarto))?() (?=de la (?:manana|tarde|noche))`))
    || (suelta ? t.match(new RegExp(`^(?:las? )?${N}()(?: y (media|cuarto))?()$`)) : null);
  if (!m) return null;
  let h = numero(m[1]);
  const min = m[2] ? Number(m[2]) : m[3] === "media" ? 30 : m[3] === "cuarto" ? 15 : 0;
  if (h == null || h > 23 || min > 59) return null;
  const pm = m[4] === "pm" || /\b(de|en|por) la (tarde|noche)\b|\besta (noche|tarde)\b/.test(t);
  const am = m[4] === "am" || /\b(de|en|por) la (manana|madrugada)\b/.test(t);
  if (h > 12 || h === 0) return { hora: `${dos(h)}:${dos(min)}` };
  const deManana = `${dos(h % 12)}:${dos(min)}`, deTarde = `${dos((h % 12) + 12)}:${dos(min)}`;
  if (pm) return { hora: h === 12 && /noche/.test(t) ? deManana : deTarde };
  if (am) return { hora: deManana };
  if (h === 12) return { hora: deTarde };
  if (fecha && hayHorario(horario)) {
    const a = estaAbierto(horario, fecha, deManana), b = estaAbierto(horario, fecha, deTarde);
    if (a && !b) return { hora: deManana };
    if (b && !a) return { hora: deTarde };
    if (a && b) return { dudosa: [deManana, deTarde] };
    return { hora: deTarde };
  }
  return h >= 6 && h <= 11 ? { dudosa: [deManana, deTarde] } : { hora: deTarde };
}
function leerPersonas(t, suelta) {
  if (new RegExp(`\\b(?<!de )${N} (?:o|a|u) ${N}\\b(?! de\\b)`).test(t) && !new RegExp(`\\blas? ${N} (?:o|a) ${N}\\b`).test(t)) return null; // "cuatro o cinco": mejor preguntar
  const m = t.match(new RegExp(`\\b${N} (?:personas?|pax|comensales|puestos|adultos|invitados|amigos)\\b`))
    || t.match(new RegExp(`\\b(?:somos|seremos|seriamos|vamos|iriamos) (?:como |unos |unas )?${N}\\b`))
    || t.match(new RegExp(`\\bpara (?:unas |unos |los )?${N}\\b(?! de (?:${MESES.join("|")})|:|\\s*(?:am|pm)\\b| y (?:media|cuarto))`))
    || (suelta ? t.match(new RegExp(`^(?:como |unas |unos )?${N}$`)) : null);
  if (m) return numero(m[1]);
  return suelta && /^(solo|sola|solo yo|para mi)$/.test(t) ? 1 : null;
}
const NO_ES_NOMBRE = /\b(reserva|mesa|personas|hoy|manana|horario|precio|donde|cuanto|menu|cancelar|gracias|hola|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/;
function leerNombre(original, suelta) {
  const limpio = String(original).replace(/\s+/g, " ").trim();
  const m = limpio.match(/(?:me llamo|mi nombre es|a nombre de|nombre:)\s+([\p{L}' ]{2,40}?)(?=\s+(?:y|para|mi|el|mañana|hoy|a las|cel)\b|[,.;\d]|$)/iu)
    || (suelta ? limpio.replace(/^(soy|de)\s+/i, "").match(/^([\p{L}'. ]{2,40})(?=[,.;\d]|$)/u) : null);
  if (!m || NO_ES_NOMBRE.test(normalizar(m[1]))) return null;
  return m[1].trim().replace(/(^|\s)\p{L}/gu, (x) => x.toUpperCase()).slice(0, 40) || null;
}
// Celular de Colombia, o de otro país si empieza por +.
function celularValido(v) {
  const s = String(v == null ? "" : v).replace(/[\s().-]/g, "");
  if (/^\+(?!57)\d{8,15}$/.test(s)) return s;
  const d = s.replace(/^\+?57(?=3\d{9}$)/, "");
  return /^3\d{9}$/.test(d) ? d : null;
}
function leerCelular(original) {
  const m = String(original).match(/\+?\d[\d\s().-]{6,20}\d/);
  return m ? celularValido(m[0]) : null;
}

// ---------- Reservas ----------
const LIMITES = { maxPersonas: 12, diasMax: 60, horasAntes: 1 };
function reglas(config) {
  const r = (config && config.reservas) || {};
  const entero = (v, min, max, def) => (Number.isInteger(v) && v >= min && v <= max ? v : def);
  return {
    activa: r.activa !== false, auto: r.auto === true && Number.isInteger(r.cupo) && r.cupo > 0, cupo: entero(r.cupo, 1, 2000, 0),
    maxPersonas: entero(r.maxPersonas, 1, 200, LIMITES.maxPersonas), diasMax: entero(r.diasMax, 1, 365, LIMITES.diasMax), horasAntes: entero(r.horasAntes, 0, 72, LIMITES.horasAntes),
  };
}
const FIN = 120; // minutos que ocupa una reserva, para calcular el cupo
function cuposUsados(reservas, fecha, hora) {
  const t = aUtc(fecha, hora);
  return (reservas || []).filter((r) => (r.estado === "pendiente" || r.estado === "confirmada") && Math.abs(aUtc(r.fecha, r.hora) - t) < FIN * 6e4).reduce((s, r) => s + r.personas, 0);
}
// null si se puede; si no, { campo, texto }. La usan la conversación y el guardado.
function problemaReserva(ctx, r) {
  const g = reglas(ctx.config), { horario } = ctx.config;
  if (r.personas != null) {
    if (!Number.isInteger(r.personas) || r.personas < 1) return { campo: "personas", texto: "¿Para cuántas personas es la reserva?" };
    if (r.personas > g.maxPersonas) return { campo: "personas", grupo: true, texto: `Por aquí recibo reservas de hasta ${g.maxPersonas} personas. Para un grupo más grande, déjale un mensaje al negocio.` };
  }
  if (r.fecha != null) {
    if (!fechaValida(r.fecha) || r.fecha < ctx.ahora.fecha) return { campo: "fecha", texto: "Esa fecha ya pasó. ¿Para qué día la quieres?" };
    if (r.fecha > sumarDias(ctx.ahora.fecha, g.diasMax)) return { campo: "fecha", texto: `Recibo reservas para los próximos ${g.diasMax} días. ¿Qué otro día te sirve?` };
    if (hayHorario(horario) && !diaAbierto(horario, diaSemana(r.fecha)) && !(r.hora && estaAbierto(horario, r.fecha, r.hora))) {
      return { campo: "fecha", texto: `Los ${plural(DIAS[diaSemana(r.fecha)])} está cerrado. ¿Qué otro día te sirve?` };
    }
  }
  if (r.fecha != null && r.hora != null) {
    if (!horaValida(r.hora)) return { campo: "hora", texto: "¿A qué hora?" };
    if (hayHorario(horario) && !estaAbierto(horario, r.fecha, r.hora)) return { campo: "hora", texto: `${aLas(r.hora)} está cerrado. Ese día abre ${decirDia(diaAbierto(horario, diaSemana(r.fecha)))}. ¿A qué hora la quieres?` };
    if (aUtc(r.fecha, r.hora) - aUtc(ctx.ahora.fecha, ctx.ahora.hora) < g.horasAntes * 36e5) {
      return { campo: "hora", texto: aUtc(r.fecha, r.hora) <= aUtc(ctx.ahora.fecha, ctx.ahora.hora) ? "Esa hora ya pasó. ¿A qué otra hora te sirve?" : `Hay que reservar con al menos ${g.horasAntes === 1 ? "1 hora" : g.horasAntes + " horas"} de anticipación. ¿A qué otra hora te sirve?` };
    }
    if (g.auto && r.personas && cuposUsados(ctx.reservas, r.fecha, r.hora) + r.personas > g.cupo) return { campo: "hora", lleno: true, texto: `${aLas(r.hora)} ya no hay cupo para ${r.personas}. ¿Te sirve otra hora?` };
  }
  return null;
}
const plural = (d) => (/s$/.test(d) ? d : d + "s");
function horasSugeridas(ctx, r) {
  const salida = [], base = r.hora ? minutos(r.hora) : 19 * 60;
  for (let m = 0; m < 1440; m += 30) {
    const hora = `${dos(Math.floor(m / 60))}:${dos(m % 60)}`;
    if (!hayHorario(ctx.config.horario) && (m < 660 || m > 1320)) continue;
    if (hora !== r.hora && !problemaReserva(ctx, { ...r, hora })) salida.push({ hora, lejos: Math.abs(m - base) });
  }
  return salida.sort((a, b) => a.lejos - b.lejos).slice(0, 4).sort((a, b) => minutos(a.hora) - minutos(b.hora)).map((x) => decirHora(x.hora));
}
const PREGUNTA = {
  personas: () => ({ texto: "¿Para cuántas personas?", opciones: ["2", "3", "4", "5", "6"] }),
  fecha: () => ({ texto: "¿Para qué día?", opciones: ["Hoy", "Mañana", "Pasado mañana"] }),
  hora: (ctx, r) => ({ texto: "¿A qué hora?", opciones: horasSugeridas(ctx, r) }),
  nombre: () => ({ texto: "¿A nombre de quién la dejo?", opciones: [] }),
  celular: () => ({ texto: "¿A qué celular te puede escribir el negocio?", opciones: [] }),
};
const CAMPOS = Object.keys(PREGUNTA);

// El estado viene del celular: solo se acepta lo que tenga la forma correcta.
function limpiarEstado(e) {
  if (!e || typeof e !== "object") return {};
  const s = {};
  if (e.reserva && typeof e.reserva === "object") {
    const r = e.reserva, q = {};
    if (Number.isInteger(r.personas) && r.personas > 0 && r.personas < 1000) q.personas = r.personas;
    if (fechaValida(r.fecha)) q.fecha = r.fecha;
    if (horaValida(r.hora)) q.hora = r.hora;
    if (typeof r.nombre === "string" && r.nombre.trim()) q.nombre = r.nombre.trim().slice(0, 40);
    if (celularValido(r.celular)) q.celular = celularValido(r.celular);
    s.reserva = q;
  } else if (e.mensaje && typeof e.mensaje === "object") {
    const m = e.mensaje, q = {};
    if (typeof m.texto === "string" && m.texto.trim()) q.texto = m.texto.trim().slice(0, 500);
    if (typeof m.nombre === "string" && m.nombre.trim()) q.nombre = m.nombre.trim().slice(0, 40);
    if (celularValido(m.celular)) q.celular = celularValido(m.celular);
    s.mensaje = q;
  }
  if (typeof e.tema === "string" && !s.reserva && !s.mensaje) s.tema = e.tema.slice(0, 40); // último producto del que se habló
  if (typeof e.falta === "string") s.falta = e.falta.slice(0, 12);
  return s;
}

function resumenReserva(ctx, r) {
  return sinDoblePunto(`${r.personas} ${r.personas === 1 ? "persona" : "personas"}, ${decirFecha(r.fecha, ctx.ahora.fecha)}, a la${/^(01|13)/.test(r.hora) ? "" : "s"} ${decirHora(r.hora)}. A nombre de ${r.nombre}, celular ${r.celular}.`);
}
function seguirReserva(ctx, r, antes = "") {
  const con = (p, falta) => ({ texto: (antes ? antes + "\n" : "") + p.texto, opciones: p.opciones || [], estado: { reserva: r, falta } });
  const mal = problemaReserva(ctx, r);
  if (mal) {
    const intento = { ...r };
    delete r[mal.campo];
    return con({ texto: mal.texto, opciones: mal.grupo ? ["Dejar un mensaje"] : mal.campo === "hora" ? horasSugeridas(ctx, intento) : PREGUNTA[mal.campo](ctx, r).opciones }, mal.campo);
  }
  const falta = CAMPOS.find((c) => r[c] == null);
  if (falta) return con(PREGUNTA[falta](ctx, r), falta);
  return { texto: `${antes ? antes + "\n" : ""}Revisa tu reserva: ${resumenReserva(ctx, r)}`, opciones: ["Cambiar la hora", "Cambiar el día", "Cancelar"], estado: { reserva: r, falta: "confirmar" }, confirmar: "reserva" };
}
function seguirMensaje(m, antes = "") {
  const a = antes ? antes + "\n" : "";
  if (!m.texto) return { texto: a + "Escribe tu mensaje para el negocio.", opciones: ["Cancelar"], estado: { mensaje: m, falta: "texto" } };
  if (!m.nombre) return { texto: a + "¿Cómo te llamas?", opciones: [], estado: { mensaje: m, falta: "nombre" } };
  if (!m.celular) return { texto: a + "¿A qué celular te puede responder el negocio?", opciones: [], estado: { mensaje: m, falta: "celular" } };
  return { texto: `${a}Voy a enviarle esto al negocio: “${m.texto}”. De ${m.nombre}, celular ${m.celular}.`, opciones: ["Cancelar"], estado: { mensaje: m, falta: "confirmar" }, confirmar: "mensaje" };
}

// ---------- Preguntas sobre el negocio ----------
function buscarPregunta(ctx, texto) {
  const q = claves(texto);
  if (!q.length) return null;
  let mejor = null;
  for (const p of ctx.config.preguntas || []) {
    const k = claves(p.p);
    if (!k.length) continue;
    const comunes = k.filter((x) => q.some((y) => x === y || (x.length > 4 && distancia1(x, y)))).length;
    const puntaje = (comunes / k.length) * 0.6 + (comunes / q.length) * 0.4;
    if (comunes && puntaje >= 0.6 && (!mejor || puntaje > mejor.puntaje)) mejor = { puntaje, r: p.r };
  }
  return mejor;
}
const linea = (ctx, p) => `${p.nombre}: ${ctx.pesos(p.precio)}${p.disponible ? "" : " (agotado)"}`;
function buscarProductos(ctx, texto) {
  const q = claves(texto);
  if (!q.length) return [];
  const casi = (a, b) => a === b || (a.length > 4 && b.length > 4 && distancia1(a, b));
  return ctx.productos.map((p) => {
    const nombre = claves(p.nombre), cat = claves(p.categoria), desc = claves(p.descripcion || "");
    let n = 0;
    for (const x of q) n += nombre.some((y) => casi(x, y)) ? 3 : cat.some((y) => casi(x, y)) ? 2 : desc.includes(x) ? 1 : 0;
    return { p, n };
  }).filter((x) => x.n > 0).sort((a, b) => b.n - a.n).filter((x, i, l) => x.n >= l[0].n * 0.7).slice(0, 6).map((x) => x.p);
}
// Lo que el cliente nombró y no está en el producto: "¿la limonada tiene azúcar?" -> ["azucar"].
function noEsta(texto, lista) {
  const del = lista.flatMap((p) => claves(`${p.nombre} ${p.categoria} ${p.descripcion || ""}`)), vistas = new Set();
  return normalizar(texto).split(" ").filter((w) => {
    const k = claves(w)[0];
    if (!k || k.length < 3 || /\d/.test(k) || NUMEROS[w] || RELLENO.has(k) || RELLENO.has(w) || vistas.has(k)) return false;
    vistas.add(k);
    return !del.some((y) => y === k || (y.length > 4 && k.length > 4 && distancia1(y, k)));
  });
}
const SIN = /\b(sin|menos|poc[oa]|extra|doble|adicion(?:al)? de|aparte)\s+(?!duda|falta|problema|afan|de\b|\d)([a-z0-9ñ]+(?:\s+(?:ni|y|o)\s+[a-z0-9ñ]+)?)/;
const comoLoEscribio = (original, palabras) => { // con sus tildes: "azúcar", no "azucar"
  const suyas = original.split(/[^\p{L}\p{N}]+/u);
  return palabras.map((p) => suyas.find((x) => normalizar(x) === p) || p).join(" ");
};
const PEDIR = /\b(quiero|quisiera|queremos|dame|deme|regalame|regala|pedir|pedirl\w*|pido|ordenar|comprar|agregar|agregame|para llevar|me das?)\b/;
const comoPedir = (ctx, p, nota) => (ctx.pideEnMenu
  ? `Para pedirl${genero(p)}${nota ? ` “${nota}”` : ""}, toca + en el menú${nota ? " y escríbelo en la nota" : ""}.`
  : `Para pedirl${genero(p)}${nota ? ` “${nota}”` : ""}, acerca tu celular a la placa de tu mesa${nota ? " y escríbelo en la nota" : ""}, o díselo al equipo.`);
const genero = (p) => (/a$/.test(claves(p.nombre)[0] ? normalizar(p.nombre).split(" ")[0] : "") ? "a" : "o");
const alMenu = (ctx) => (ctx.enlaceMenu ? { enlace: { texto: "Ir al menú", url: ctx.enlaceMenu, menu: true } } : {});
// Respuesta sobre un producto ya identificado (en este mensaje o en el anterior).
function delProducto(ctx, p, original, t) {
  const tema = { estado: { tema: p.id } }, r = (texto, extra = {}) => ({ texto, opciones: [], ...tema, ...extra });
  const vale = `Vale ${ctx.pesos(p.precio)}.`;
  if (!p.disponible) return r(`${p.nombre} está agotad${genero(p)} por ahora.`, { opciones: ["Ver el menú"] });
  const cambio = t.match(SIN);
  if (cambio) {
    const nota = original.replace(/\s+/g, " ").match(new RegExp(`(?:^|\\s)(${cambio[1].replace("o", "[oó]")}\\s+.{1,60}?)(?=[,.;?!]|\\s(?:por favor|porfa|gracias|cuanto|cuánto|vale)|$)`, "iu"));
    return r(`${p.nombre}: ${ctx.pesos(p.precio)}.\n${comoPedir(ctx, p, nota ? nota[1].trim() : cambio[0])} El equipo te confirma si se puede.\nSi es por una alergia, avísale a alguien del equipo antes de pedir.`, alMenu(ctx));
  }
  if (/\b(trae|contiene|ingredientes|que es|como es|en que consiste|de que es|viene con)\b/.test(t) && !noEsta(original, [p]).filter((x) => !/^(trae|contiene|ingredientes|consiste|viene)$/.test(x)).length) {
    return r(p.descripcion ? `${p.nombre}: ${p.descripcion}. ${vale}` : `El menú no dice qué trae ${p.nombre}. Pregúntale al equipo. ${vale}`);
  }
  const falta = noEsta(original, [p]).filter((x) => !/^(trae|contiene|ingredientes|consiste|viene|son|hacen|como|preparan)$/.test(x));
  const base = `Sí hay ${p.nombre}. ${vale}${p.descripcion ? `\n${p.descripcion}` : ""}`;
  if (PEDIR.test(t)) return r(`${base}\n${comoPedir(ctx, p, "")}`, alMenu(ctx));
  if (falta.length) return r(`${base}\nLo de “${comoLoEscribio(original, falta.slice(0, 3))}” no lo sé. Pregúntale al equipo.`, { noSupo: true, opciones: ["Dejar un mensaje"] });
  return r(base);
}
const INICIO = (ctx) => [...(reglas(ctx.config).activa ? ["Hacer una reserva"] : []), "Ver el menú", "Horario", ...(ctx.config.direccion ? ["Dirección"] : [])];

function contestar(ctx, original, t, previo) {
  const r = (texto, opciones = [], extra = {}) => ({ texto, opciones, ...extra });
  const { config, productos } = ctx;
  t = t.replace(/\b(?:no (?:la |lo )?quiero|no le (?:pongan|echen|pongas|eches)|que no (?:tenga|lleve|traiga)) (?:con |el |la |los |las |nada de )?(?=[a-z])/g, "sin ");
  // Alergias: nunca se responde "sí, puedes comerlo" con datos del menú.
  if (/\b(alergi\w*|celiac\w*|gluten|intoleran\w*|lactosa|anafil\w*)\b/.test(t)) {
    return r("No puedo asegurar que un plato no tenga un ingrediente ni que no se haya mezclado en la cocina. Díselo directamente a alguien del equipo antes de pedir.", ["Dejar un mensaje"]);
  }
  const propia = buscarPregunta(ctx, original);
  if (propia) return r(propia.r);
  if (/\b(la|mi) cuenta\b|\b(mesero|mesera|camarero)\b/.test(t)) return r(ctx.pideEnMenu ? "Toca “Pedir la cuenta” o “Llamar al mesero”, arriba en el menú, y el equipo se entera de una." : "Eso se pide en el local: acerca tu celular a la placa de tu mesa o llama a alguien del equipo.", [], alMenu(ctx));
  if (/\b(cancelar|cambiar|mover|modificar)\b.*\breserva/.test(t)) return r("Para cambiar o cancelar una reserva, abre el enlace que te dimos al hacerla. Si no lo tienes, déjale un mensaje al negocio.", ["Dejar un mensaje"]);
  if (/\b(dejar (un )?mensaje|hablar con|queja|reclamo|persona real|asesor|gerente|dueno|contactar)\b/.test(t)) return seguirMensaje({});
  if (/\b(reserva\w*|apartar|separar|agendar|cita|cupo|mesas?)\b/.test(t)) return { reservar: true };
  if (/\b(horarios?|abren|abierto|abierta|abiertos|cierran|cerrado|cierra|abre|atienden)\b/.test(t)) {
    if (!hayHorario(config.horario)) return r("El negocio todavía no ha puesto su horario aquí.", ["Dejar un mensaje"]);
    const f = leerFecha(t, ctx.ahora.fecha);
    if (f) { const d = diaAbierto(config.horario, diaSemana(f)), c = decirFecha(f, ctx.ahora.fecha); return r(`${c[0].toUpperCase()}${c.slice(1)}: ${decirDia(d)}.`); }
    return r(`${estaAbierto(config.horario, ctx.ahora.fecha, ctx.ahora.hora) ? "Ahora está abierto." : "Ahora está cerrado."}\n${decirHorario(config.horario)}`);
  }
  if (/\b(donde|direccion|ubicacion|ubicados|llegar|llego|queda|mapa)\b/.test(t)) return config.direccion ? r(`Queda en ${config.direccion}.`) : r("El negocio todavía no ha puesto su dirección aquí.", ["Dejar un mensaje"]);
  if (/\b(pago|pagar|pagos|nequi|daviplata|tarjeta|tarjetas|efectivo|transferencia|datafono|pse)\b/.test(t)) return r(`Puedes pagar así: ${ctx.pagos.join(", ")}.`);
  if (/\bpuntos\b/.test(t) && ctx.enlacePuntos) return r("Sumas puntos con tus compras y los cambias por premios.", [], { enlace: { texto: "Ver premios y mis puntos", url: ctx.enlacePuntos } });
  const hay = productos.filter((p) => p.disponible);
  const tope = t.match(/\b(?:menos de|hasta|maximo|por debajo de|con) \$? ?(\d{1,7})\s*(mil|k)?\b/);
  if (tope && productos.length) {
    let max = Number(tope[1]);
    if (tope[2] || max < 1000) max *= 1000;
    const l = hay.filter((p) => p.precio <= max).sort((a, b) => b.precio - a.precio).slice(0, 6);
    return r(l.length ? `Esto te alcanza con ${ctx.pesos(max)}:\n${l.map((p) => linea(ctx, p)).join("\n")}` : `No hay productos de ${ctx.pesos(max)} o menos.`, ["Ver el menú"]);
  }
  if (/\b(barato|barata|economico|economica|baratico)\b/.test(t) && hay.length) return r(`Lo más económico:\n${[...hay].sort((a, b) => a.precio - b.precio).slice(0, 5).map((p) => linea(ctx, p)).join("\n")}`);
  if (/\b(recomiend\w*|recomendacion|mas pedido|mas vendido|popular\w*|especialidad)\b/.test(t) && hay.length) {
    const ids = (ctx.masPedidos ? ctx.masPedidos() : []).filter((id) => hay.some((p) => p.id === id)).slice(0, 4);
    return ids.length ? r(`Lo que más piden:\n${ids.map((id) => linea(ctx, hay.find((p) => p.id === id))).join("\n")}`, ["Ver el menú"])
      : r("Todavía no tengo datos de lo más pedido. Dime qué se te antoja y te digo qué hay.", categorias(ctx));
  }
  if (/\b(menu|carta|catalogo)\b/.test(t) || /^(que|cuales) (venden|tienen|hay|productos|platos)\b/.test(t) && !claves(original).length) {
    return productos.length ? r("¿Qué quieres ver?", categorias(ctx), ctx.enlaceMenu ? { enlace: { texto: "Abrir el menú completo", url: ctx.enlaceMenu, menu: true } } : {}) : r("El negocio todavía no ha subido su menú.");
  }
  const grupo = /\b(tomar|beber|bebidas?|sed)\b/.test(t) ? /bebid|jugo|cerve|coctel|cafe|trago|refresc|vino/ : /\b(postres?|dulce|dulcecito)\b/.test(t) ? /postre|dulce|torta|helado/ : null;
  const cats = [...new Set(productos.map((p) => p.categoria))];
  const cat = cats.find((c) => normalizar(c) === t) || (grupo && !claves(original).filter((k) => !RELLENO.has(k) && !/^(sed|postr|dulc|dulcecit)$/.test(k)).length ? cats.find((c) => grupo.test(normalizar(c))) : undefined);
  // Lo que va después de "sin" no se busca: "hamburguesa sin queso" no es buscar queso.
  const nombrados = cat ? [] : buscarProductos(ctx, t.replace(new RegExp(SIN.source, "g"), " "));
  const lista = cat ? productos.filter((p) => p.categoria === cat).slice(0, 12) : nombrados;
  // Si ya se hablaba de un producto, "la quiero", "sin coco" o "¿cuánto vale?" son sobre ese.
  if (previo && !cat && (!nombrados.length || nombrados.some((p) => p.id === previo.id)) && (SIN.test(t) || !claves(original).filter((k) => !RELLENO.has(k)).length && (PEDIR.test(t) || /\b(cuanto|precio|vale|trae|esa|ese|eso|la|lo)\b/.test(t)) || /\b(trae|contiene|lleva|ingredientes)\b/.test(t))) return delProducto(ctx, previo, original, t);
  if (lista.length === 1) return delProducto(ctx, lista[0], original, t);
  if (lista.length) {
    const titulo = `${cat || "Esto encontré"}:\n${lista.map((p) => linea(ctx, p)).join("\n")}`, cambio = !cat && t.match(SIN);
    if (cambio) return r(`${titulo}\nNo sé si se puede preparar “${cambio[0]}”: eso lo confirma el equipo. Al pedir, escríbelo en la nota.`, [], alMenu(ctx));
    if (!cat && PEDIR.test(t)) return r(`${titulo}\n${ctx.pideEnMenu ? "Para pedir, toca + en el menú." : "Para pedir, acerca tu celular a la placa de tu mesa."}`, [], alMenu(ctx));
    return r(titulo);
  }
  if (SIN.test(t) || /\b(vegetarian\w*|vegan\w*|picante|azucar)\b/.test(t)) return r("El menú no me da ese dato, así que no te lo puedo asegurar. Pregúntale a alguien del equipo.", ["Dejar un mensaje"], { noSupo: true });
  if (PEDIR.test(t) && productos.length) return r(`${ctx.pideEnMenu ? "Los pedidos se hacen en el menú, con el botón +." : "Los pedidos se hacen en el local: acerca tu celular a la placa de tu mesa."} ¿Qué se te antoja?`, categorias(ctx), alMenu(ctx));
  if (/^(gracias|muchas gracias|ok|listo|vale|perfecto|genial|dale|chao|adios|hasta luego)\b/.test(t)) return r("¡Con gusto! Si necesitas algo más, aquí estoy.", INICIO(ctx));
  if (/^(hola|buenas|buenos|buen dia|hey|que tal|ayuda|inicio)\b/.test(t)) return r("¡Hola! ¿Qué necesitas?", INICIO(ctx));
  return null;
}
const categorias = (ctx) => [...new Set(ctx.productos.map((p) => p.categoria))].slice(0, 8);

// Punto de entrada. ctx: { config, productos, reservas, pagos, pesos, ahora: { fecha, hora }, ... }
function responder(ctx, original, estadoCrudo) {
  const x = pensar(ctx, original, estadoCrudo);
  return { ...x, texto: sinDoblePunto(x.texto) };
}
function pensar(ctx, original, estadoCrudo) {
  original = String(original == null ? "" : original).replace(/\s+/g, " ").trim().slice(0, 500);
  const t = normalizar(original), estado = limpiarEstado(estadoCrudo);
  if (!t) return { texto: "Escríbeme qué necesitas.", opciones: INICIO(ctx), estado };
  if ((estado.reserva || estado.mensaje) && /^(cancelar|cancela|dejalo asi|olvidalo|ya no|salir|no gracias)\b(?!.*reserva)/.test(t)) return { texto: "Listo, no envié nada.", opciones: INICIO(ctx), estado: {} };

  if (estado.mensaje) {
    const m = estado.mensaje, f = estado.falta;
    if (f === "texto") m.texto = original;
    else if (f === "nombre") { m.nombre = leerNombre(original, true) || undefined; if (!m.nombre) return seguirMensaje(m, "No entendí el nombre."); }
    else if (f === "celular") { m.celular = leerCelular(original) || undefined; if (!m.celular) return seguirMensaje(m, "Ese número no parece un celular. Son 10 dígitos, por ejemplo 300 123 4567."); }
    return seguirMensaje(m);
  }

  const enReserva = !!estado.reserva, activa = reglas(ctx.config).activa;
  const r = estado.reserva || {};
  if (enReserva && activa) {
    if (/^dejar un mensaje$/.test(t)) return seguirMensaje({});
    const cambiar = t.match(/\b(?:cambiar|corregir|otra|otro)\b.*\b(hora|dia|fecha|personas|nombre|celular|numero)\b/);
    if (cambiar) {
      const c = { hora: "hora", dia: "fecha", fecha: "fecha", personas: "personas", nombre: "nombre", celular: "celular", numero: "celular" }[cambiar[1]];
      const previo = { ...r };
      delete r[c];
      const nuevo = llenar(ctx, r, original, t, c);
      if (!nuevo.cambio) return { ...PREGUNTA[c](ctx, c === "hora" ? previo : r), estado: { reserva: r, falta: c } };
      return nuevo.duda || seguirReserva(ctx, r);
    }
    // Una pregunta en medio de la reserva se contesta y se sigue donde iba.
    const pregunta = /\?|^(que|cual|cuales|cuanto|cuanta|donde|como|tienen|hay|aceptan|puedo|se puede|a que hora)\b/i.test(quitarTildes(original).toLowerCase());
    const n = llenar(ctx, r, original, t, estado.falta);
    if (n.duda) return n.duda;
    if (n.cambio) return seguirReserva(ctx, r);
    const c = pregunta || !["nombre", "celular"].includes(estado.falta) ? contestar(ctx, original, t) : null;
    if (c && c.texto && !(c.estado && c.estado.mensaje)) {
      const s = seguirReserva(ctx, r);
      return { ...s, texto: `${c.texto}\n\nSigamos con tu reserva. ${s.texto}` };
    }
    if (c && c.estado) return c; // quiere dejar un mensaje
    const NO = { personas: "No entendí cuántas personas. Escríbelo en número, por ejemplo 4.", fecha: "No entendí el día. Escribe por ejemplo “mañana”, “el viernes” o “5 de enero”.",
      hora: "No entendí la hora. Escribe por ejemplo “8 pm” o “7:30 pm”.", nombre: "No entendí el nombre.", celular: "Ese número no parece un celular. Son 10 dígitos, por ejemplo 300 123 4567." };
    const s = seguirReserva(ctx, r);
    return NO[estado.falta] && estado.falta === s.estado.falta ? { ...s, texto: NO[estado.falta] } : s;
  }

  const previo = estado.tema ? ctx.productos.find((p) => p.id === estado.tema) : null;
  const c = contestar(ctx, original, t, previo);
  if (c && c.reservar) {
    if (!activa) return { texto: "Este negocio no recibe reservas por aquí.", opciones: ["Dejar un mensaje"], estado: {} };
    const n = llenar(ctx, r, original, t, "");
    return n.duda || seguirReserva(ctx, r, n.cambio ? "" : "¡Claro!");
  }
  if (c) return { opciones: [], ...c, estado: c.estado || {} };
  return { texto: "Eso no lo sé todavía. Ya lo anoté para el negocio. Si quieres que te respondan, déjales un mensaje.", opciones: ["Dejar un mensaje", ...INICIO(ctx)], estado: {}, noSupo: true };
}
// Pone en la reserva todo lo que se entienda del mensaje.
function llenar(ctx, r, original, t, falta) {
  let cambio = false;
  const poner = (k, v) => { if (v != null && r[k] !== v) { r[k] = v; cambio = true; } else if (v != null) cambio = true; };
  if (falta === "celular") { poner("celular", leerCelular(original)); if (cambio) return { cambio }; }
  const cel = leerCelular(original);
  if (cel) { poner("celular", cel); t = normalizar(original.replace(/\+?\d[\d\s().-]{6,20}\d/, " ")); }
  poner("personas", leerPersonas(t, falta === "personas"));
  poner("fecha", leerFecha(t, ctx.ahora.fecha));
  const h = leerHora(t, ctx.config.horario, r.fecha, falta === "hora");
  if (h && h.hora) poner("hora", h.hora);
  poner("nombre", leerNombre(original, falta === "nombre"));
  if (h && h.dudosa) {
    // Si solo una de las dos horas sirve (la otra ya pasó o no hay cupo), se toma esa.
    const sirven = h.dudosa.filter((x) => !problemaReserva(ctx, { ...r, hora: x }));
    if (sirven.length === 1) poner("hora", sirven[0]);
    else return { cambio: true, duda: { texto: `¿${aLas(h.dudosa[0])} o ${aLas(h.dudosa[1]).toLowerCase()}?`, opciones: h.dudosa.map(decirHora), estado: { reserva: r, falta: "hora" } } };
  }
  return { cambio };
}

module.exports = { responder, problemaReserva, resumenReserva, reglas, celularValido, limpiarEstado, normalizar, claves, ahoraLocal, sumarDias, aUtc, fechaValida, horaValida, decirHora, decirFecha, decirHorario, hayHorario, estaAbierto, horarioPorDias, diaDeHoy, INICIO, DIAS };
