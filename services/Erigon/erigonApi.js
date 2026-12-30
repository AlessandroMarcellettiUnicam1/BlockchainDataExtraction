
const {newDecodedInternalTransaction,decodeInternalTransaction}=require("../decodeInternalTransaction")
const {getEventsFromInternal, getEventsForCall}=require("../decodingUtils/utils")
const {optimizedDecodeValues}=require("../optimizedDecodeValues")
const JSONStream = require("JSONStream");
const axios = require("axios");

/**
 * Function used to get all the logs from a specific transaction
 * @param {*} transactionHash 
 * @param {*} networkData 
 * @returns 
 */
async function getEventFromErigon(transactionHash,networkData){
    const body = {
    jsonrpc: "2.0",
    method: "eth_getTransactionByHash",
    params: [transactionHash],
    id: 1
  };
  try {
    const response = await fetch(networkData.web3Endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });

    if (!response.ok) {
      throw new Error(`HTTP error! Status: ${response.status}`);
    }

    const data = await response.json();
    return data.result; 
  } catch (err) {
    console.error("Error fetching transaction receipt:", err);
    throw err;
  }
}

async function getTransactionReceipt(transactionHash,networkData){
    const body = {
    jsonrpc: "2.0",
    method: "eth_getTransactionReceipt",
    params: [transactionHash],
    id: 1
  };
  try {
    const response = await fetch(networkData.web3Endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });

    if (!response.ok) {
      throw new Error(`HTTP error! Status: ${response.status}`);
    }

    const data = await response.json();
    return data.result; 
  } catch (err) {
    console.error("Error fetching transaction receipt:", err);
    throw err;
  }
}
/**
 * Function used to get all the logs from a specific transaction
 * @param {*} transactionHash 
 * @param {*} networkData 
 * @returns 
 */
async function getBlockFromErigon(transactionHash,networkData,fullTrace){

    const body = {
    jsonrpc: "2.0",
    method: "eth_getBlockByHash",
    params: [transactionHash,fullTrace],
    id: 1
  };

  try {
    const response = await fetch(networkData.web3Endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });

    if (!response.ok) {
      throw new Error(`HTTP error! Status: ${response.status}`);
    }

    const data = await response.json();
    return data.result; 
  } catch (err) {
    console.error("Error fetching transaction receipt:", err);
    throw err;
  }
}

/**
 * Function used to get the list of evend emmite by the internal transaction specific for the internal extracted with erigon
 * @param {*} transactionHash 
 * @param {*} block 
 * @param {*} internalTxs 
 * @param {*} networkData 
 * @param {*} web3 
 * @param {*} resultEvents 
 */
async function assignEventToInternal(transactionHash, block, internalTxs, networkData, web3, resultEvents) {
    for (const transaction of internalTxs) {
        const eventFromInternalContract = await getEventsForCall(transactionHash, block, transaction, networkData, web3, true);
        eventFromInternalContract.forEach((event)=>{
            resultEvents.push(event)
        })
        if (transaction.calls) {
            await assignEventToInternal(transactionHash, block, transaction.calls, networkData, web3, resultEvents);
        }
    }
}

/**
 * 
 * @param {*} transactionHash 
 * @param {*} erigonUrl 
 * @returns 
 */
function debugTransactionErigonStreaming(transactionHash,erigonUrl ) {
    return new Promise((resolve, reject) => {
        const start = new Date();
        
        makeRpcCallStreaming(erigonUrl, 'debug_traceTransaction', [
            transactionHash,
            { enableMemory: true }
        ])
            .then(stream => {
                const end = new Date();
                const requiredTime = parseFloat(((end - start) / 1000).toFixed(2));
                resolve({ requiredTime, stream });
            })
            .catch(reject);
    });
}

/**
 * Function to get the trace using Erigon node
 * @param {*} url 
 * @param {*} method 
 * @param {*} params 
 * @returns 
 */
function makeRpcCallStreaming(url, method, params) {
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url);
        const isHttps = urlObj.protocol === 'https:';
        const client = isHttps ? https : http;

        const payload = JSON.stringify({
            jsonrpc: '2.0',
            method: method,
            params: params,
            id: 1
        });

        const options = {
            hostname: urlObj.hostname,
            port: urlObj.port || (isHttps ? 443 : 80),
            path: urlObj.pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            },
            timeout: 300000
        };

        const req = client.request(options, (res) => {
            // Return the response stream directly
            resolve(res);
        });

        req.on('error', (err) => {
            reject(new Error(`Request failed: ${err.message}`));
        });

        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });

        req.write(payload);
        req.end();
    });
}



/**
 * Analizza il JSON delle trace e crea una mappa gerarchica
 * transazione padre -> tutte le sue chiamate interne
 */
async function* tracePages(contractAddressesFrom, contractAddressesTo, fromBlock, toBlock, networkData, metrics = {}) {
    const rpcUrl = networkData.web3Endpoint;
    const firstBlock = Number.parseInt(fromBlock);
    const lastBlock = Number.parseInt(toBlock);
    const fromAddresses = Array.isArray(contractAddressesFrom)
        ? contractAddressesFrom.filter(Boolean)
        : [];
    const toAddresses = Array.isArray(contractAddressesTo)
        ? contractAddressesTo.filter(Boolean)
        : [];

    if (!Number.isSafeInteger(firstBlock) || !Number.isSafeInteger(lastBlock) || firstBlock > lastBlock) {
        throw new Error(`Intervallo blocchi non valido: ${fromBlock}-${toBlock}`);
    }
    if (fromAddresses.length === 0 && toAddresses.length === 0) {
        throw new Error("trace_filter richiede almeno un indirizzo from o to");
    }

    // Keep each RPC response bounded. Erigon 3.8 streams an unbounded
    // trace_filter result, which can otherwise grow to hundreds of MB.
    const pageSize = 1000;
    const blockChunkSize = 10000;
    let total = 0;

    for (let chunkStart = firstBlock; chunkStart <= lastBlock; chunkStart += blockChunkSize) {
        const chunkEnd = Math.min(chunkStart + blockChunkSize - 1, lastBlock);
        // A transaction belongs to one block. Non-overlapping ranges need only a local set.
        const seen = new Set();
        let after = 0;

        while (true) {
            const filter = {
                fromBlock: "0x" + chunkStart.toString(16),
                toBlock: "0x" + chunkEnd.toString(16),
                after,
                count: pageSize
            };

            if (fromAddresses.length > 0) filter.fromAddress = fromAddresses;
            if (toAddresses.length > 0) filter.toAddress = toAddresses;
            if (fromAddresses.length > 0 && toAddresses.length > 0) filter.mode = "union";

            try {
                const start = performance.now();
                const response = await axios.post(rpcUrl, {
                    jsonrpc: "2.0",
                    method: "trace_filter",
                    params: [filter],
                    id: 1
                }, {
                    headers: { "Content-Type": "application/json" },
                    timeout: 300000
                });

                if (response.data.error) {
                    throw new Error(response.data.error.message || "Errore RPC trace_filter");
                }

                metrics.time_traceFilter = (metrics.time_traceFilter || 0) + performance.now() - start;
                metrics.rpcRequests = (metrics.rpcRequests || 0) + 1;
                const tracePage = response.data.result;
                if (!Array.isArray(tracePage)) throw new Error("Missing trace_filter result");
                const traces = [];
                for (const trace of tracePage) {
                    const hash = trace.transactionHash;
                    if (!hash || seen.has(hash)) continue;
                    seen.add(hash);
                    traces.push({ transactionHash: hash, blockHash: trace.blockHash });
                }
                total += traces.length;
                console.log("[Erigon API] trace_filter blocchi", chunkStart, chunkEnd, "offset", after, "transazioni uniche", total);
                const complete = tracePage.length < pageSize;
                yield { traces, chunkStart, chunkEnd, complete };
                if (complete) break;
                after += tracePage.length;
            } catch (err) {
                console.error(
                    `[Erigon API] trace_filter fallito sui blocchi ${chunkStart}-${chunkEnd}, offset ${after}:`,
                    err.message
                );
                throw err;
            }
        }
    }

}

// JSON-RPC batches can arrive out of order. Retry only missing or failed members
// individually, including when a provider rejects the whole batch.
async function rpcBatch(url, method, params, metrics = {}, post = axios.post) {
    if (!params.length) return [];
    const bodies = params.map((args, id) => ({ jsonrpc: "2.0", method, params: args, id }));
    const options = { timeout: 60000 };
    const byId = new Map();
    if (bodies.length > 1) {
        try {
            metrics.rpcRequests = (metrics.rpcRequests || 0) + bodies.length;
            const { data } = await post(url, bodies, options);
            if (Array.isArray(data)) {
                for (const row of data) if (row?.result != null && !row.error) byId.set(row.id, row.result);
            }
        } catch (err) {
            if (![400, 413].includes(err.response?.status)) throw err;
        }
    }
    const results = [];
    for (const body of bodies) {
        if (!byId.has(body.id)) {
            metrics.rpcRequests = (metrics.rpcRequests || 0) + 1;
            const { data } = await post(url, body, options);
            if (data?.error || data?.id !== body.id || data.result == null) {
                throw new Error(data?.error?.message || method + " missing result for " + body.params[0]);
            }
            byId.set(body.id, data.result);
        }
        results.push(byId.get(body.id));
    }
    return results;
}

function receiptGasUsed(receipt, hash, blockHash) {
    const gas = receipt?.gasUsed;
    if (gas == null || gas === "" || !Number.isSafeInteger(Number(gas)) || Number(gas) < 0 ||
        (receipt.transactionHash && receipt.transactionHash !== hash) ||
        (blockHash && receipt.blockHash && receipt.blockHash !== blockHash)) {
        throw new Error("Missing gasUsed or inconsistent receipt for " + hash);
    }
    return Number(gas);
}

async function fetchTransactions(traces, networkData, timestampCache, metrics = {}, prefetchGas = true) {
    const url = networkData.web3Endpoint;
    const start = performance.now();
    const txs = await rpcBatch(url, "eth_getTransactionByHash", traces.map(t => [t.transactionHash]), metrics);
    metrics.time_fetchTransactions = (metrics.time_fetchTransactions || 0) + performance.now() - start;
    const blockStart = performance.now();
    const missing = [...new Set(traces.map(t => t.blockHash).filter(hash => !timestampCache.has(hash)))];
    const blocks = await rpcBatch(url, "eth_getBlockByHash", missing.map(hash => [hash, false]), metrics);
    blocks.forEach((block, index) => {
        if (block.hash !== missing[index] || block.timestamp == null) throw new Error("Unexpected block response");
        timestampCache.set(block.hash, block.timestamp);
    });
    metrics.time_fetchBlocks = (metrics.time_fetchBlocks || 0) + performance.now() - blockStart;
    // The worker normally loads the receipt. Only filters and contract creations need it earlier.
    const needsReceipt = prefetchGas ? txs : txs.filter(tx => !tx.to);
    const receipts = await rpcBatch(url, "eth_getTransactionReceipt", needsReceipt.map(tx => [tx.hash]), metrics);
    const byHash = new Map(needsReceipt.map((tx, i) => [tx.hash, receipts[i]]));
    return txs.map((tx, index) => {
        const { transactionHash, blockHash } = traces[index];
        if (tx.hash !== transactionHash || tx.blockHash !== blockHash) throw new Error("Inconsistent trace for " + transactionHash);
        const receipt = byHash.get(transactionHash);
        return {
            hash: transactionHash, blockHash, from: tx.from, to: tx.to || receipt?.contractAddress,
            receipt, gasUsed: receipt && receiptGasUsed(receipt, transactionHash, blockHash),
            value: tx.value, gasPrice: tx.gasPrice, input: tx.input,
            blockNumber: tx.blockNumber, timestamp: timestampCache.get(blockHash)
        };
    });
}

// Retain the array API for callers outside the extraction pipeline.
async function buildTransactionHierarchy(...args) {
    const transactions = [];
    for await (const { traces } of tracePages(...args)) {
        const cache = new Map();
        for (let i = 0; i < traces.length; i += 20) {
            const batch = await fetchTransactions(traces.slice(i, i + 20), args[4], cache);
            transactions.push(...batch.filter(tx => tx.to));
        }
    }
    return transactions;
}

module.exports={
    assignEventToInternal,
    getEventFromErigon,
    debugTransactionErigonStreaming,
    buildTransactionHierarchy,
    tracePages, fetchTransactions, rpcBatch,
    getTransactionReceipt, receiptGasUsed
}
