// Report di fine estrazione: elenco delle transazioni elaborate con il relativo esito,
// pensato per ritrovarle velocemente nel database.
const fs = require("fs");
const path = require("path");

const reportDir = path.join(__dirname, "../../extractionReports");

const STATUS = {
    OK: "OK",                        // estratta e salvata
    PARTIAL: "PARZIALE",             // salvata, ma una parte della decodifica è fallita
    ALREADY_SAVED: "GIA_PRESENTE",   // era già nel database, non riestratta
    FAILED: "FALLITA"                // non salvata da questa estrazione
};

function createReport(network) {
    return {
        network,
        database: `${network}_DB`,
        startedAt: new Date().toISOString(),
        metrics: { time_traceFilter: 0, time_fetchTransactions: 0, time_fetchBlocks: 0, rpcRequests: 0, etherscanRequests: 0 },
        transactions: []
    };
}

function addTransaction(report, tx, status, collection = null, errors = []) {
    report.transactions.push({
        transactionHash: tx.hash,
        blockNumber: parseInt(tx.blockNumber),
        status,
        collection,
        ...(errors.length > 0 ? { errors } : {})
    });
}

// workerReport è l'esito comunicato da workerWithOption.js
function addWorkerResult(report, tx, workerReport) {
    if (!workerReport) {
        addTransaction(report, tx, STATUS.FAILED, null, ["Il worker è terminato senza comunicare un esito"]);
        return;
    }
    const { saved, saveError, collection, warnings = [] } = workerReport;
    if (!saved) {
        addTransaction(report, tx, STATUS.FAILED, collection, [...warnings, `salvataggio: ${saveError}`]);
    } else {
        addTransaction(report, tx, warnings.length > 0 ? STATUS.PARTIAL : STATUS.OK, collection, warnings);
    }
}

// Filtri da incollare in MongoDB Compass, raggruppati per collezione ed esito
function buildMongoFilters(transactions) {
    const hashes = {};
    for (const { collection, status, transactionHash } of transactions) {
        if (!collection || status === STATUS.FAILED) continue;
        hashes[collection] ??= {};
        hashes[collection][status] ??= [];
        hashes[collection][status].push(transactionHash);
    }
    const filters = {};
    for (const [collection, byStatus] of Object.entries(hashes)) {
        filters[collection] = {};
        for (const [status, list] of Object.entries(byStatus)) {
            filters[collection][status] = JSON.stringify({ transactionHash: { $in: list } });
        }
    }
    return filters;
}

// Un errore nella scrittura del report non deve mai far fallire l'estrazione
async function saveReport(report, extractionError = null) {
    try {
        const summary = { total: report.transactions.length };
        for (const status of Object.values(STATUS)) {
            summary[status] = report.transactions.filter((t) => t.status === status).length;
        }

        const output = {
            network: report.network,
            database: report.database,
            startedAt: report.startedAt,
            finishedAt: new Date().toISOString(),
            // valorizzato se l'estrazione si è interrotta: l'elenco può essere incompleto
            ...(extractionError ? { extractionError: extractionError.message } : {}),
            summary,
            metrics: report.metrics,
            resumedFromBlock: report.resumedFromBlock,
            mongoFilters: buildMongoFilters(report.transactions),
            transactions: report.transactions
        };

        await fs.promises.mkdir(reportDir, { recursive: true });
        const fileName = `${report.startedAt.replace(/[:.]/g, "-")}_${report.network}.json`;
        const filePath = path.join(reportDir, fileName);
        await fs.promises.writeFile(filePath, JSON.stringify(output));
        console.log(Object.entries(summary).map(([key, value]) => `${key}: ${value}`).join(" | "));
        console.log(`Report salvato in ${filePath}\n`);
    } catch (err) {
        console.error("Errore nel salvataggio del report di estrazione: ", err);
    }
}

module.exports = { STATUS, createReport, addTransaction, addWorkerResult, saveReport };
