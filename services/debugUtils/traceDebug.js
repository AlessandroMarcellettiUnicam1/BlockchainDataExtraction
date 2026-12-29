// Salvataggio dei dati intermedi dell'estrazione, attivo solo con DEBUG_TRACE=true.
// Ogni worker elabora una transazione per volta e cambia cartella all'inizio del lavoro.
require("dotenv").config();
const fs = require("fs");
const path = require("path");

const enabled = process.env.DEBUG_TRACE === "true";
const baseDir = path.join(__dirname, "../../debugOutput");
let currentDir = null;

function serialize(data, indent) {
    return JSON.stringify(data, (key, value) => {
        if (typeof value === "bigint") return value.toString();
        if (value instanceof Error) return { message: value.message, stack: value.stack };
        if (value instanceof Set) return Array.from(value);
        if (value instanceof Map) return Object.fromEntries(value);
        return value;
    }, indent);
}

// Un errore nel debug non deve mai interrompere l'estrazione
function safely(action) {
    if (!enabled || !currentDir) return;
    try {
        action();
    } catch (err) {
        console.log("[DEBUG_TRACE] salvataggio fallito: " + err.message);
    }
}

function start(transactionHash) {
    currentDir = null;
    if (!enabled) return;
    try {
        const dir = path.join(baseDir, transactionHash);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        currentDir = dir;
        console.log("[DEBUG_TRACE] dati salvati in " + dir);
    } catch (err) {
        console.log("[DEBUG_TRACE] impossibile creare la cartella: " + err.message);
    }
}

function save(fileName, data) {
    safely(() => fs.writeFileSync(path.join(currentDir, fileName), serialize(data, 2) ?? "null"));
}

// Aggiunge una riga JSON al file (formato JSON Lines)
function append(fileName, data) {
    safely(() => fs.appendFileSync(path.join(currentDir, fileName), serialize(data) + "\n"));
}

// Copia su file la risposta grezza del nodo mentre viene letta dal parser.
// La Promise va attesa prima che il worker termini, altrimenti il file può risultare troncato.
function saveStream(fileName, stream) {
    if (!enabled || !currentDir) return Promise.resolve();
    return new Promise((resolve) => {
        const file = fs.createWriteStream(path.join(currentDir, fileName));
        file.on("finish", resolve);
        file.on("error", (err) => {
            console.log("[DEBUG_TRACE] errore nel salvataggio della trace: " + err.message);
            stream.unpipe(file);
            resolve();
        });
        stream.once("error", () => file.end());
        stream.pipe(file);
    });
}

module.exports = { enabled, start, save, append, saveStream };
