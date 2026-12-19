
const {newDecodedInternalTransaction,decodeInternalTransaction}=require("../decodeInternalTransaction")
const {getEventsFromInternal}=require("../decodingUtils/utils")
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
      body: JSON.stringify(body)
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
      body: JSON.stringify(body)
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
      body: JSON.stringify(body)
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
        let eventFromInternalContract = await getEventsFromInternal(transactionHash, block, transaction.to, networkData, web3);
        if (eventFromInternalContract.length == 0) {
            eventFromInternalContract = await getEventsFromInternal(transactionHash, block, transaction.from, networkData, web3);
        }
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
async function buildTransactionHierarchy(contractAddressesFrom, contractAddressesTo, fromBlock, toBlock, networkData) {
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
    const traceByTransactionHash = new Map();

    for (let chunkStart = firstBlock; chunkStart <= lastBlock; chunkStart += blockChunkSize) {
        const chunkEnd = Math.min(chunkStart + blockChunkSize - 1, lastBlock);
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

                const tracePage = response.data.result || [];
                for (const trace of tracePage) {
                    if (trace.transactionHash && !traceByTransactionHash.has(trace.transactionHash)) {
                        traceByTransactionHash.set(trace.transactionHash, {
                            transactionHash: trace.transactionHash,
                            blockHash: trace.blockHash
                        });
                    }
                }

                console.log(
                    `[Erigon API] trace_filter blocchi ${chunkStart}-${chunkEnd}, ` +
                    `offset ${after}: ${tracePage.length} trace, ` +
                    `${traceByTransactionHash.size} transazioni uniche`
                );

                if (tracePage.length < pageSize) break;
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

    const traces = Array.from(traceByTransactionHash.values());
    if (traces.length === 0) {
        console.log(`[Erigon API] Nessuna traccia disponibile per i blocchi ${fromBlock}-${toBlock}`);
        return [];
    }

    const txMap = new Map();
    const blockCache = new Map();
    for (const trace of traces) {
        const txHash = trace.transactionHash;
        const publicTransaction = await getEventFromErigon(txHash, networkData);
        if (!publicTransaction) {
            console.warn("[Erigon API] Transazione non disponibile, traccia ignorata", {
                transactionHash: txHash
            });
            continue;
        }

        if (!blockCache.has(trace.blockHash)) {
            blockCache.set(trace.blockHash, await getBlockFromErigon(trace.blockHash, networkData, false));
        }
        const timestamp = blockCache.get(trace.blockHash);
        if (!timestamp) {
            console.warn("[Erigon API] Blocco non disponibile, traccia ignorata", {
                transactionHash: txHash,
                blockHash: trace.blockHash
            });
            continue;
        }

        let contractAddress = publicTransaction.to;
        if (!contractAddress) {
            const receipt = await getTransactionReceipt(txHash, networkData);
            contractAddress = receipt?.contractAddress;
        }
        if (!contractAddress) {
            console.warn("[Erigon API] Indirizzo del contratto non disponibile, traccia ignorata", {
                transactionHash: txHash
            });
            continue;
        }
        if (!txMap.has(txHash)) {
            txMap.set(txHash, {
                hash: txHash,
                from: publicTransaction.from,
                to: contractAddress,
                value: publicTransaction.value,
                gasUsed: publicTransaction.gas,
                input: publicTransaction.input,
                blockNumber: publicTransaction.blockNumber,
                timestamp: timestamp.timestamp
            });
        }

        // const txData = txMap.get(txHash);
        // const isMainCall = !trace.traceAddress || trace.traceAddress.length === 0;
       /* if (isMainCall) {
            txData.parentCall = {
                from: trace.action?.from,
                to: trace.action?.to,
                value: trace.action?.value,
                gas: trace.action?.gas,
                input: trace.action?.input,
                callType: trace.action?.callType || trace.type,
                gasUsed: trace.result?.gasUsed,
                output: trace.result?.output
            };
        } else {
            txData.internalCalls.push({
                from: trace.action?.from,
                to: trace.action?.to,
                value: trace.action?.value,
                gas: trace.action?.gas,
                input: trace.action?.input,
                callType: trace.action?.callType || trace.type,
                traceAddress: trace.traceAddress,
                depth: trace.traceAddress.length,
                gasUsed: trace.result?.gasUsed,
                output: trace.result?.output,
                subtraces: trace.subtraces
            });
        }*/
    }
    let txMapArr = Array.from(txMap.values());
    return txMapArr;
    
}

module.exports={
    assignEventToInternal,
    getEventFromErigon,
    debugTransactionErigonStreaming,
    buildTransactionHierarchy
}
