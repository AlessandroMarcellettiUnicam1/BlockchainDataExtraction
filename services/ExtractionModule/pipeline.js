const { createHash } = require("node:crypto");
const { tracePages, fetchTransactions } = require("../Erigon/erigonApi");
const { collectionFor, canReuse } = require("./coverage");
const { integer, lookup } = require("./providers");
const { STATUS } = require("./extractionReport");

function matches(tx, filters = {}) {
    const { gasUsed, gasPrice, timestamp, senders } = filters;
    const time = Number(tx.timeStamp ?? tx.timestamp);
    return (!senders?.length || senders.includes(tx.from?.toLowerCase())) &&
        (!gasUsed || (+tx.gasUsed >= gasUsed[0] && +tx.gasUsed <= gasUsed[1])) &&
        (!gasPrice || (+tx.gasPrice >= gasPrice[0] && +tx.gasPrice <= gasPrice[1])) &&
        (!timestamp || (time >= Math.floor(new Date(timestamp[0]).getTime() / 1000) &&
            time <= Math.floor(new Date(timestamp[1]).getTime() / 1000)));
}

async function findExisting(db, name, hashes, inMemory) {
    const projection = inMemory ? { _id: 0 } : {
        _id: 0, transactionHash: 1, contractAddress: 1, blockNumber: 1, functionName: 1,
        extractionCoverage: 1, events: 1, storageState: { $slice: 1 }, internalTxs: { $slice: 1 }
    };
    const records = await db.collection(name).find(
        { transactionHash: { $in: hashes } }, { projection }
    ).toArray();
    return new Map(records.map(row => [row.transactionHash, row]));
}

async function* legacyBatches(params, networkData, size, metrics) {
    let start = Number(params.fromBlock);
    const end = Number(params.toBlock);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) throw new Error("Invalid block range");
    while (start <= end) {
        const before = performance.now();
        const { result, stats } = await lookup(networkData, "transactions", {
            module: "account", action: "txlist", address: params.contractAddress,
            startblock: start, endblock: end, sort: "asc"
        });
        metrics.time_fetchTransactions += performance.now() - before;
        metrics.etherscanRequests += stats.etherscanRequests;
        if (!result.length) break;
        for (let i = 0; i < result.length; i += size) yield result.slice(i, i + size);
        const last = Number(result.at(-1).blockNumber);
        if (!Number.isSafeInteger(last) || last < start) throw new Error("Invalid explorer page");
        start = last + 1;
    }
}

async function processBatches({ params, legacy, networkData, db, report, wanted, debug, inMemory }, processBatch) {
    const metrics = report.metrics;
    const size = integer("RPC_BATCH_SIZE", 20, 100);
    const range = params.contractAddressesTo;
    const fixedCollection = legacy || range?.length ? collectionFor(params.contractAddress, range) : null;
    const filtered = Object.values(params.filters || {}).some(value => Array.isArray(value) ? value.length : !!value);

    async function batch(rows, timestamps) {
        const hashes = rows.map(row => (row.transactionHash || row.hash).toLowerCase());
        const existing = fixedCollection ? await findExisting(db, fixedCollection, hashes, inMemory) : new Map();
        const reuse = row => !debug && !params.smartContract && canReuse(row, wanted);
        // With filters, retrieve the original transaction even for hits so that sender,
        // gas, timestamp and function filtering still run before returning cached data.
        const missing = legacy ? [] : rows.filter((_, i) => filtered || !reuse(existing.get(hashes[i])));
        const fresh = legacy ? rows : await fetchTransactions(missing, networkData, timestamps, metrics, !!params.filters?.gasUsed);
        const byHash = new Map(fresh.map(tx => [tx.hash.toLowerCase(), tx]));
        if (!fixedCollection) {
            const groups = new Map();
            for (const tx of fresh) {
                if (!tx.to) continue;
                const name = collectionFor(tx.to);
                if (!groups.has(name)) groups.set(name, []);
                groups.get(name).push(tx.hash.toLowerCase());
            }
            for (const [name, group] of groups) {
                for (const [hash, record] of await findExisting(db, name, group, inMemory)) existing.set(hash, record);
            }
        }
        const items = [];
        for (const hash of hashes) {
            const record = existing.get(hash);
            const tx = byHash.get(hash) || { hash, blockNumber: record.blockNumber, to: record.contractAddress };
            if (byHash.has(hash) && !matches(tx, params.filters)) continue;
            items.push({ tx, record, reusable: reuse(record), collection: fixedCollection || (tx.to && collectionFor(tx.to)) });
        }
        await processBatch(items);
    }

    if (legacy) {
        for await (const rows of legacyBatches(params, networkData, size, metrics)) await batch(rows);
        return;
    }
    const resume = !inMemory && !debug && !params.smartContract && process.env.EXTRACTION_RESUME !== "false";
    const key = createHash("sha256").update(JSON.stringify([
        params.contractAddressesFrom, range, params.fromBlock, params.toBlock, params.filters, wanted, process.env.DUPLICATE_EVENTS
    ])).digest("hex");
    const checkpoints = db.collection("ExtractionCheckpoints");
    const saved = resume ? await checkpoints.findOne({ _id: key }) : null;
    const start = saved?.nextBlock ?? params.fromBlock;
    if (saved) report.resumedFromBlock = start;
    let successful = true;
    const pages = tracePages(params.contractAddressesFrom, range, start, params.toBlock, networkData, metrics);
    for await (const page of pages) {
        const before = report.transactions.length;
        const timestamps = new Map();
        for (let i = 0; i < page.traces.length; i += size) {
            await batch(page.traces.slice(i, i + size), timestamps);
        }
        if (report.transactions.slice(before).some(row => [STATUS.PARTIAL, STATUS.FAILED].includes(row.status))) successful = false;
        if (resume && successful && page.complete && page.chunkEnd < Number(params.toBlock)) {
            await checkpoints.updateOne({ _id: key }, { $max: { nextBlock: page.chunkEnd + 1 } }, { upsert: true });
        }
    }
    if (resume && successful && (saved || Number(params.toBlock) - Number(params.fromBlock) >= 10000)) {
        await checkpoints.deleteOne({ _id: key });
    }
}

module.exports = { matches, findExisting, processBatches };
