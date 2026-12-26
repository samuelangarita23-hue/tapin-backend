// Vuelve a armar los datos de Tapin desde una copia: la diaria de la carpeta
// "copias" o un respaldo descargado del panel de administrador.
// Uso: node restaurar.js <archivo de la copia> <carpeta NUEVA y vacía>
// Nunca escribe sobre los datos en uso: crea una carpeta aparte, para revisarla
// antes de usarla. La copia no trae fotos, reportes ni actas firmadas.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const [archivo, destino] = process.argv.slice(2);
const parar = (motivo) => { console.error(motivo); process.exit(1); };
if (!archivo || !destino) parar("Uso: node restaurar.js <archivo de la copia> <carpeta nueva>");
if (fs.existsSync(destino) && fs.readdirSync(destino).length) parar("Esa carpeta ya tiene archivos. Usa una nueva.");

const copia = JSON.parse(fs.readFileSync(archivo, "utf8"));
if (!copia.generadoEl || !copia["codigos.json"]) parar("Ese archivo no es una copia de Tapin.");
const danados = Object.keys(copia).filter((k) => copia[k] && copia[k].errorLeyendo);
if (danados.length) parar(`Esta copia salió incompleta (${danados.join(", ")}). Usa la de otro día.`);

const escribir = (ruta, datos) => {
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, JSON.stringify(datos), { mode: 0o600 });
};
// Solo nombres simples: una copia alterada no puede escribir fuera de la carpeta.
const simple = (nombre) => /^[a-z0-9_-]+\.json$/i.test(nombre);
for (const [nombre, datos] of Object.entries(copia)) {
  if (!datos || !simple(nombre) || nombre === "inventarios.json") continue;
  escribir(path.join(destino, nombre), datos);
}
for (const [nombre, datos] of Object.entries(copia.puntos || {})) {
  if (simple(nombre)) escribir(path.join(destino, "puntos", nombre), datos);
}
for (const [nombre, datos] of Object.entries(copia.asistente || {})) {
  if (simple(nombre)) escribir(path.join(destino, "asistente", nombre), datos);
}
// Mismo nombre de archivo que usa inventario.js.
for (const [slug, datos] of Object.entries(copia["inventarios.json"] || {})) {
  const limpio = slug.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60);
  const huella = crypto.createHash("sha256").update(slug).digest("hex").slice(0, 8);
  escribir(path.join(destino, "inventario", `${limpio}-${huella}.json`), { slug, datos });
}
console.log(`Listo: ${Object.keys(copia["codigos.json"]).length} tarjetas o negocios, copia del ${copia.generadoEl}.`);