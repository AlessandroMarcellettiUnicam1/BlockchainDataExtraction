const { createContext } = require("./transactionContext");
const { needsTrace, collectionFor } = require("./coverage");
const { prepareStack, stackWord, memorySlice, processFrames, regroupShatrace, createShatrace } = require("./storageFrames");
const { connectDB } = require("../../config/db");
require('dotenv').config();
const JSONStream = require("JSONStream");
const {getContractTree}=require("../contractUtils/utils")
// Import necessary modules that were missing
const { Web3 } = require('web3');

const InputDataDecoder = require('ethereum-input-data-decoder');

const { decodeInternalTransaction,newDecodedInternalTransaction } = require('../decodeInternalTransaction');
const { getTransactionReceipt } = require('../Erigon/erigonApi');
const { optimizedDecodeValues, resetStorageDecoder } = require('../optimizedDecodeValues');
const { saveTransaction } = require("../../databaseStore");
const traceDebug = require("../debugUtils/traceDebug");
const {searchAbi} = require("../../query/query")
const {saveAbi}=require("../../databaseStore")
const {decodeTransactionInputs,getEvents,iterateInternalForEvent,decodeInputs,getEventFromErigon,getEventsFromInternal} = require('../decodingUtils/utils')


const https = require('https');
const http = require('http');

let timePerformance;
let extractionOutcome;
function initJob() {
    extractionOutcome = { saved: false, saveError: null, collection: null, warnings: [] };
    timePerformance = {
        time_receipt: 0, time_rateLimitWait: 0, time_cleanup: 0, time_traceStream: 0,
        rpcRequests: 0, receiptRequests: 0, traceBytes: 0, abiCacheHits: 0, abiCacheMisses: 0,
        etherscanRequests: 0, fourByteRequests: 0,
        time_traceFilter: 0,
        time_processTraceBatch: 0,
        time_getCode_onlypubliccontract: 0,
        time_compile: 0,
        time_debug_trace_trace: 0,
        time_getTraceStorageErigonTotal: 0,
        time_parseTraceStreamErigon: 0,
        time_processTraceErigon: 0,
        time_decodeStorage_public: 0,
        time_optimizedDecodeValuesErigon: 0,
        time_decodeInternalTransactionErigon: 0,
        time_newDecodedInternalTransactioneErigon: 0,
        time_assignStorageToTheInternalErigon: 0,
        time_debug_trace_internal: 0,
        time_getCode_allInternalContracts_decode: 0,
        time_decodeStorage_internalTx: 0,
        time_saveAbi: 0,
        time_saveTransaction: 0,
        time_getEvents: 0,
        time_workerTotal: 0,
        number_internalTxs: 0
    };
}
initJob();

const CALL_OPCODES = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL", "CREATE", "CREATE2"]);

function stripHexPrefix(value) {
    if (value === undefined || value === null) return "";
    const stringValue = String(value);
    return stringValue.startsWith("0x") ? stringValue.slice(2) : stringValue;
}

function ensureHexPrefix(value) {
    const stringValue = String(value ?? "");
    return stringValue.startsWith("0x") ? stringValue : "0x" + stringValue;
}

// Alcuni nodi (es. Alchemy/Erigon) restituiscono le parole di memoria con prefisso "0x":
// vanno normalizzate come lo stack, altrimenti il keccak(chiave . slot) calcolato in
// optimizedDecodeValues non coincide con lo slot scritto dall'SSTORE.
function memoryWord(memory, index) {
    const word = memory?.[index];
    return word === undefined ? undefined : stripHexPrefix(word);
}
async function processTransaction(tx, mainContract, contractTree, contractAddress, smartContract,extractionType,option,networkData,addressRange) {
    const timeWorkerStart = Date.now();
    const decodeStart = performance.now();
    decodeInput(tx, contractTree);
    timePerformance.time_decodeInputs = performance.now() - decodeStart;
    try{
        console.log(`Processing transaction: ${tx.hash}`);
        traceDebug.start(tx.hash);
        let transactionLog=await createTransactionLog(tx, mainContract, contractTree, smartContract,extractionType,contractAddress,option,networkData,addressRange);
        
        return transactionLog;
        
    }finally{
        timePerformance.time_workerTotal = Date.now() - timeWorkerStart;
    }
}
/**
 * Function used to decode the input and the methd name of a public trasaction
 * If the input is equal to "0x" means that it is a Transfer
 * @param {*} tx 
 * @param {*} contractTree 
 */
function hasUsableAbi(abi) {
    if (!abi) return false;
    if (typeof abi === "string") {
        const trimmedAbi = abi.trim();
        return trimmedAbi !== "" && trimmedAbi !== "[]" && !trimmedAbi.includes("Contract source code not verified");
    }
    return Array.isArray(abi) ? abi.length > 0 : Object.keys(abi).length > 0;
}

function decodeInput(tx,contractTree){
    if (tx.input == "0x") {
        tx.methodId = "Transfer";
    } else {
        tx.rawMethodId = tx.input?.slice(0, 10);
        if (hasUsableAbi(contractTree?.contractAbi)) {
            try {
                decodeTransactionInputs(tx, contractTree.contractAbi);
            } catch (err) {
                console.log("Public transaction input decode failed, using method id fallback: " + err.message);
            }
        }
    }
}
// Modified to return a readable stream instead of writing to file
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

// Modified to return stream instead of writing to file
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
            path: urlObj.pathname + urlObj.search,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            },
            timeout: 300000
        };

        const req = client.request(options, (res) => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
                res.resume();
                return reject(new Error("Trace HTTP " + res.statusCode));
            }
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
 * 
 * @param {*} tx 
 * @param {*} mainContract 
 * @param {*} contractTree 
 * @param {*} smartContract 
 * @param {*} extractionType 
 * @param {*} contractAddress 
 * @param {*} networkData 
 * @param {*} option 
 * @returns 
 */
async function createTransactionLog(
  tx,
  mainContract,
  contractTree,
  smartContract,
  extractionType,
  contractAddress,
  option,
  networkData,
  addressRange,
) {
  const localMetrics = timePerformance;
  let web3 = new Web3(networkData.web3Endpoint);
  if (typeof tx.timestamp === "string" && tx.timestamp.includes("0x")) {
    tx.timeStamp = web3.utils.hexToNumber(tx.timestamp);
  } else if (tx.timestamp) {
    tx.timeStamp = Number(tx.timestamp);
  }
  let transactionLog = {
    functionName: tx.inputDecoded ? tx.inputDecoded.method : tx.methodId,
    transactionHash: tx.hash,
    blockNumber: parseInt(tx.blockNumber),
    contractAddress: tx.to,
    sender: tx.from,
    gasUsed: parseInt(tx.gasUsed),
    timestamp: tx.timeStamp
      ? new Date(tx.timeStamp * 1000).toISOString()
      : new Date().toISOString(),
    inputs: tx.inputDecoded ? decodeInputs(tx.inputDecoded, web3) : [],
    value: tx.value,
    storageState: [],
    internalTxs: [],
    events: [],
  };
  // Stato reale dalla ricevuta: un revert interno puo' essere catturato, quindi
  // il trace da solo non basta per dire se la transazione e' fallita.
  try {
    const receipt = await networkData.context.receipt();
    if (receipt && receipt.status != null) {
      transactionLog.status = parseInt(receipt.status, 16) === 1 ? "Success" : "Reverted";
    } else {
      transactionLog.status = "Unknown";
    }
  } catch (err) {
    transactionLog.status = "Unknown";
    extractionOutcome.warnings.push(`receipt status: ${err.message}`);
  }
  let storageVal = null;
  let debugResult = null;
  try {
    if (option.default != 0) {
      const extended = option.internalTransaction == 1;
      if (!needsTrace(option, contractTree, traceDebug.enabled)) {
        const internalTxs = await newDecodedInternalTransaction(
          tx.hash, smartContract, networkData, web3, transactionLog.blockNumber, timePerformance
        );
        storageVal = { internalTxs, decodedValues: [] };
        timePerformance.number_internalTxs = timePerformance.number_internalTxsVisited || 0;
        timePerformance.time_newDecodedInternalTransactioneErigon = timePerformance.time_newDecodedInternalTransactionDetailed;
      } else {
        const start = performance.now();
        timePerformance.rpcRequests++;
        const { stream } = await debugTransactionErigonStreaming(tx.hash, networkData.web3Endpoint);
        localMetrics[extended ? "time_debugErigon" : "time_debugStandard"] = performance.now() - start;
        const parse = extended ? getTraceStorageFromErigon : getTraceStorageInputStream;
        const parsing = performance.now();
        try {
          storageVal = await parse(stream, networkData, tx.inputDecoded?.method || null, tx.hash,
            mainContract, contractTree, smartContract, option, web3, transactionLog.blockNumber, localMetrics);
        } catch (err) {
          extractionOutcome.warnings.push("parsing trace: " + err.message);
          traceDebug.append("errors.jsonl", { step: "parsing trace", error: err });
        } finally {
          if (!stream.complete) stream.destroy();
          localMetrics[extended ? "time_traceStorageErigon" : "time_traceStorageStandard"] = performance.now() - parsing;
        }
      }
      transactionLog.storageState = storageVal ? storageVal.decodedValues : [];
      transactionLog.internalTxs = storageVal ? storageVal.internalTxs : [];
      if (transactionLog.status === "Reverted") {
        const failed = (transactionLog.internalTxs || []).find((t) => t && t.revertReason) ||
          (transactionLog.internalTxs || []).find((t) => t && t.error);
        if (failed) transactionLog.revertReason = failed.revertReason || failed.error;
      }
      let storeAbi = {
        contractName: contractTree?.contractName,
        abi: contractTree?.contractAbi,
        proxy: contractTree?.proxy,
        proxyImplementation: "",
        contractAddress: tx?.to,
        sourceCode: contractTree?.sourceCode,
        compilerVersion: contractTree.compilerVersion || "unknown",
      };
      transactionLog.finalShaTraces = undefined;
      transactionLog.functionStorage = undefined;
      const methodIdFallback = tx.methodId || tx.rawMethodId || (tx.input && tx.input !== "0x" ? tx.input.slice(0, 10) : null);
      const sameAddress = (left, right) => left && right && left.toLowerCase() === right.toLowerCase();
      const proxyDelegateCall = transactionLog.internalTxs?.find((internalTx) =>
        (internalTx?.callType === "DELEGATECALL" || internalTx?.type === "DELEGATECALL") &&
        internalTx?.to &&
        tx?.to &&
        (!internalTx.from || sameAddress(internalTx.from, tx.to)) &&
        !sameAddress(internalTx.to, tx.to)
      );
      const functionNameIsOnlyMethodId = typeof transactionLog.functionName === "string" && /^0x[0-9a-fA-F]{8}$/.test(transactionLog.functionName);
      const functionNameNeedsDecode = transactionLog.functionName == null || functionNameIsOnlyMethodId;

      if (functionNameNeedsDecode && proxyDelegateCall) {
        const query = { contractAddress: proxyDelegateCall.to.toLowerCase() };
        const response = await networkData.context.abi(query.contractAddress);
        if (hasUsableAbi(response?.abi)) {
          if (contractTree) {
            storeAbi.proxy = "1";
            storeAbi.proxyImplementation = query.contractAddress;
          }
          try {
            const decoder = new InputDataDecoder(response.abi);
            const tempResult = decoder.decodeData(tx.input);
            transactionLog.functionName = tempResult.method || methodIdFallback;
            if (transactionLog.inputs.length < 1) {
              transactionLog.inputs = tempResult.inputs.map((input, i) => {
                let value = input;
                if (input._isBigNumber) {
                  value = Number(web3.utils.hexToNumber(input._hex));
                }
                return {
                  inputName: tempResult.names[i],
                  type: tempResult.types[i],
                  inputValue: value,
                };
              });
            }
          } catch (err) {
            console.log("Proxy implementation decode failed, using method id fallback: " + err.message);
          }
        }
      }
      if ((transactionLog.functionName == null || /^0x[0-9a-fA-F]{8}$/.test(transactionLog.functionName)) && methodIdFallback) {
        transactionLog.functionName = methodIdFallback;
      }
      if (contractTree && (!networkData.saveOptions?.prepared || storeAbi.proxyImplementation)) {
        const startAbi = performance.now();
        await saveAbi(storeAbi);
        timePerformance.time_saveAbi = performance.now() - startAbi;
      }
    }
    //TODO: tempo eventi
    const t5 = performance.now();
    console.log(
      `[${new Date().toISOString()}, DEBUG-5] Inizio recupero eventi (getEventForTransaction)...`,
    );
    await getEventForTransaction(
      transactionLog,
      tx.hash,
      Number(tx.blockNumber),
      contractAddress,
      web3,
      contractTree,
      option,
      networkData,
    );
    console.log(
      `[${new Date().toISOString()}, DEBUG-6] Eventi recuperati (getEventForTransaction)...`,
    );
    localMetrics.time_getEvents = parseFloat(
      (performance.now() - t5).toFixed(3),
    );
    // I BigInt restituiti da web3 non passano da process.send (JSON) e in MongoDB
    // verrebbero troncati a 64 bit: li converto in stringa prima di salvare
    transactionLog = JSON.parse(
      JSON.stringify(transactionLog, (key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    );
    const emitters = new Set();
    function countCalls(calls) {
        for (const call of calls || []) {
            if (call.to) emitters.add(call.to.toLowerCase());
            countCalls(call.calls);
        }
    }
    countCalls(transactionLog.internalTxs);
    timePerformance.uniqueContracts = emitters.size;
    timePerformance.internalCalls = timePerformance.number_internalTxsVisited ?? timePerformance.number_internalTxs;
    timePerformance.decodedEvents = networkData.context.decodedIndices?.size || 0;
    traceDebug.save("transaction_log.json", transactionLog);
    const collectionName = collectionFor(tx.to || tx.from, addressRange);
    const saving = performance.now();
    if (networkData.context.lookupFailed) extractionOutcome.warnings.push("Provider ABI temporaneamente non disponibile");
    const saveResult = await saveTransaction(transactionLog, collectionName, {
        ...networkData.saveOptions, partial: extractionOutcome.warnings.length > 0
    });
    timePerformance.time_saveTransaction = performance.now() - saving;
    extractionOutcome.collection = collectionName;
    extractionOutcome.saved = saveResult.saved;
    extractionOutcome.saveError = saveResult.error ?? null;

    console.log(`[DEBUG-7] Ritorno del transaction log`);
    return { log: transactionLog, metrics: localMetrics };
  } finally {
    if (debugResult) {
      if (debugResult.response && debugResult.response.structLogs) {
        debugResult.response.structLogs = null;
      }
      debugResult.response = null;
      debugResult = null;
    }

    if (storageVal) {
      storageVal.decodedValues = null;
      storageVal.internalTxs = null;
      storageVal = null;
    }
    transactionLog = null;
  }
}
/**
 * function to get the event emitted in t
 * @param {*} transactionLog : is the log tha we have to store in the db
 * @param {*} hash : has of the transaction
 * @param {*} blockNumber : block number to get the event emitted
 * @param {*} contractAddress : the address of the contract
 * @param {*} web3 : we3 instances 
 * @param {*} contractTree : object contract tree that contain the abi
 * @param {*} extractionType : the extraction type
 * @param {*} networkData : object representing the network data ( apiKey,endPoint, networkName,web3Endpoint)
 */
async function getEventForTransaction(transactionLog, hash, blockNumber, contractAddress, web3, contractTree, option, networkData) {
    const seen = new Set();
    function include(events, atRoot = true) {
        for (const event of events) {
            if (seen.has(event.eventSignature)) continue;
            if (atRoot) transactionLog.events.push(event);
            seen.add(event.eventSignature);
        }
    }

    if (contractTree?.contractAbi) {
        include(await getEvents(hash, blockNumber, contractAddress, web3, contractTree.contractAbi, networkData));
    }
    if (option.default != 0) {
        if (!transactionLog.internalTxs?.length) return;
        const deduplicate = process.env.DUPLICATE_EVENTS === "false";
        if (deduplicate) {
            collectInternalEventSignatures(transactionLog.internalTxs, new Set(seen), seen);
        }
        // Keep the legacy traversal for callers without an extraction context.
        const events = networkData.context?.assignedEvents ??
            await iterateInternalForEvent(hash, blockNumber, transactionLog.internalTxs, option, networkData, web3);
        include(events, !deduplicate);
    }

    // Reconcile missing logs in receipt order, including any ABI-less emitters.
    const logs = await getEventFromErigon(hash, networkData);
    for (const log of logs) {
        const index = web3.utils.hexToNumber(log.logIndex).toString();
        if (seen.has(index)) continue;
        const address = log.address.toLowerCase();
        let events = await getEventsFromInternal(hash, blockNumber, address, networkData, web3);
        if (!events.length && option.default == 0 && option.internalTransaction != 1) {
            events = await getEventsFromInternal(hash, blockNumber, transactionLog.sender, networkData, web3);
        }
        include(events);
        if (!seen.has(index)) {
            transactionLog.events.push({ eventName: "undefined", eventValues: log.topics, eventFrom: address });
            seen.add(index);
        }
    }
}

function collectInternalEventSignatures(internals, publicEventSignatures, seenEvent) {
    for (const internal of internals) {
        if (internal.events) {
            internal.events = internal.events.filter((event) => {
                if (publicEventSignatures.has(event.eventSignature)) return false;
                seenEvent.add(event.eventSignature);
                return true;
            });
        }

        if (internal.calls) {
            collectInternalEventSignatures(internal.calls, publicEventSignatures, seenEvent);
        }
    }
}
function monitorStream(stream, parser) {
    // An empty structLogs array is valid for a transfer. A JSON-RPC error is not.
    parser.on("header", header => {
        if (header?.error) parser.emit("error", new Error(header.error.message || "Erigon trace error"));
    });
    stream.once("error", error => parser.emit("error", error));
    stream.on("data", chunk => { timePerformance.traceBytes += chunk.length; });
    stream.pipe(parser);
}

async function getTraceStorageFromErigon(httpStream, networkData,functionName,transactionHash,mainContract,contractTree,smartContract,extractionOption,web3,blockNumber) {
    const timeTraceStorageStart = Date.now();

    let functionStorage = {};
    /**
     * Un elemento per ogni frame di esecuzione della trace: "1" è la chiamata pubblica,
     * i successivi sono le internal che eseguono codice, in ordine di ingresso.
     */
    let mapForStorage = {};
    let frameByDepth = new Map(); // depth -> indice del frame attualmente in esecuzione
    let nextIndex = 1; // Start from 1
    // tutte le chiamate viste nella trace, con frame chiamante e frame aperto (null se non esegue codice)
    let callRecords = [];
    // index removed: KECCAK256 entries now pushed per-depth via mapForStorage
    let trackBuffer = [];
    let bufferPC = -10;
    let sstoreBuffer = [];
    let sstoreOptimization = [];
    let internalCalls = [];
    let keccakBeforeAdd = {};
    let finalShaTraces = [];
    // Parse the stream directly - no file I/O!
    const parser = JSONStream.parse("result.structLogs.*");
    monitorStream(httpStream, parser);
    const rawTraceSaved = traceDebug.saveStream("rpc_response.json", httpStream);
    const traceSummary = { structLogs: 0, withStack: 0, withMemory: 0, withStorage: 0, opCounts: {} };
    traceDebug.save("context.json", {
        transactionHash, blockNumber, functionName, mainContract,
        option: extractionOption,
        httpStatus: httpStream.statusCode,
        hasContractTree: !!contractTree,
        storageLayoutFlag: contractTree?.storageLayoutFlag
    });
    traceDebug.save("contract_tree.json", contractTree?.fullContractTree ?? null);
    
    let previousTrace = null;
    function createFrame(depth) {
        const newIndex = nextIndex++;
        frameByDepth.set(depth, newIndex);
        mapForStorage[newIndex] = {
            trackBuffer: [],
            functionStorage: {},
            // slot letti (SLOAD) e scritti (SSTORE) dal frame: servono a calcolare accessType
            readSlots: new Set(),
            writtenSlots: new Set()
        };
        return newIndex;
    }
    const timeParseStreamStart = Date.now();
    await new Promise((resolve, reject) => {
        parser.on("data", (trace) => {
            if (traceDebug.enabled) {
                traceSummary.structLogs++;
                if (trace.stack?.length) traceSummary.withStack++;
                if (trace.memory?.length) traceSummary.withMemory++;
                if (trace.storage && Object.keys(trace.storage).length) traceSummary.withStorage++;
                traceSummary.opCounts[trace.op] = (traceSummary.opCounts[trace.op] || 0) + 1;
            }
            if (previousTrace) {
                processTrace(previousTrace, trace);
            }

            previousTrace = trace;
        });

        parser.on("end", () => {
            if (previousTrace) {
                processTrace(previousTrace, null);
            }
            resolve();
        });

        parser.on("error", (error) => {
            console.error("Error parsing stream:", error);
            reject(error);
        });
    });
    timePerformance.time_parseTraceStreamErigon += Date.now() - timeParseStreamStart;
    timePerformance.time_traceStream = timePerformance.time_parseTraceStreamErigon;
    await rawTraceSaved;
    traceDebug.save("trace_summary.json", traceSummary);

    function processTrace(trace, nextTrace) {
        prepareStack(trace, trace.pc === bufferPC + 1);
        const currentIndex = frameByDepth.get(trace.depth) ?? createFrame(trace.depth);

        // Un nuovo frame esiste solo se la depth aumenta davvero: le call verso EOA,
        // precompile o fallite prima di eseguire codice non ne aprono nessuno.
        const enteredFrame = nextTrace && nextTrace.depth > trace.depth ? createFrame(nextTrace.depth) : null;
        if (CALL_OPCODES.has(trace.op)) {
            const isCreate = trace.op.startsWith("CREATE");
            callRecords.push({
                callType: trace.op,
                to: isCreate ? null : ensureHexPrefix(stripHexPrefix(trace.stack[trace.stack.length - 2]).slice(-40)),
                parentFrame: currentIndex,
                frame: enteredFrame
            });
        }
        // Storage e SSTORE vanno raccolti fuori dalla catena if/else: SLOAD e SSTORE seguono
        // spesso un KECCAK256 e verrebbero assorbiti dal ramo che ne legge il risultato.
        if (trace.op === "SLOAD" || trace.op === "SSTORE") {
            Object.assign(
                mapForStorage[currentIndex].functionStorage,
                normalizeStorageEntries(trace.storage)
            );
            // in cima allo stack (già normalizzato a 64 caratteri senza 0x) c'è lo slot
            // sia per SLOAD sia per SSTORE: trace.storage da solo non distingue letture e scritture
            const accessedSlot = trace.stack?.[trace.stack.length - 1];
            if (accessedSlot) {
                const frame = mapForStorage[currentIndex];
                (trace.op === "SLOAD" ? frame.readSlots : frame.writtenSlots).add(accessedSlot.toLowerCase());
            }
        }
        if (trace.op === "SSTORE") {
            if (traceDebug.enabled) sstoreOptimization.push(trace.stack);
            sstoreBuffer.push(trace.stack[trace.stack.length - 1]);
        }

        if (trace.op === "KECCAK256") {
            bufferPC = trace.pc;
            const stackLength = trace.stack.length;
            const memoryLocation = trace.stack[stackLength - 1];
            let numberLocation = web3.utils.hexToNumber(ensureHexPrefix(memoryLocation)) / 32;
            let storageIndexLocation = numberLocation + 1;
           if(trace.memory){
                const hexKey = memoryWord(trace.memory, numberLocation);
                const hexStorageIndex = memoryWord(trace.memory, storageIndexLocation);
            
                mapForStorage[currentIndex].trackBuffer.push({ hexKey, hexStorageIndex });
           }
        } else if (trace.op === "STOP" || trace.op === "RETURN") {
            Object.assign(
                mapForStorage[currentIndex].functionStorage,
                normalizeStorageEntries(trace.storage)
            );
            
        } else if (trace.pc === (bufferPC + 1)) {
            bufferPC = -10;
            const lastIdx = mapForStorage[currentIndex].trackBuffer.length - 1;
            if (lastIdx < 0) return; // no KECCAK256 entry to attach to
            mapForStorage[currentIndex].trackBuffer[lastIdx].finalKey = trace.stack[trace.stack.length - 1];
            keccakBeforeAdd = mapForStorage[currentIndex].trackBuffer[lastIdx];
            
            if (trace.op === "ADD" && 
                (trace.stack[trace.stack.length - 1] === keccakBeforeAdd.finalKey ||
                 trace.stack[trace.stack.length - 2] === keccakBeforeAdd.finalKey) &&
                keccakBeforeAdd.hexStorageIndex === "0000000000000000000000000000000000000000000000000000000000000000") {
                
                const keyBuff = mapForStorage[currentIndex].trackBuffer[lastIdx].hexKey;
                const slotBuff = mapForStorage[currentIndex].trackBuffer[lastIdx].hexStorageIndex;
                mapForStorage[currentIndex].trackBuffer[lastIdx].hexKey = slotBuff;
                mapForStorage[currentIndex].trackBuffer[lastIdx].hexStorageIndex = keyBuff;
                
                if (nextTrace && nextTrace.stack && nextTrace.stack.length > 0) {
                    mapForStorage[currentIndex].trackBuffer[lastIdx].finalKey = stackWord(nextTrace.stack[nextTrace.stack.length - 1]);
                }
                mapForStorage[currentIndex].trackBuffer[lastIdx].indexSum = trace.stack[trace.stack.length - 2];
            }
            
        } else if (trace.op === "CALL" || trace.op === "DELEGATECALL" || trace.op === "STATICCALL") {
            // callTracer supplies call input and gas. Avoid reconstructing them from memory.
            if (trace.memory) {
                timePerformance.number_internalTxs++;
                if (traceDebug.enabled) {
                    const pos = trace.stack.length - (trace.op === "CALL" ? 4 : 3);
                    internalCalls.push({
                        callType: trace.op, depth: trace.depth,
                        to: ensureHexPrefix(trace.stack.at(-2).slice(-40)),
                        inputsCall: memorySlice(trace.memory, trace.stack[pos], trace.stack[pos - 1])
                    });
                }
            }
        }
    }
   
    try {
        const timeProcessTraceStart = Date.now();

        processFrames(mapForStorage, sstoreBuffer);
        let sstoreObject = { sstoreOptimization, sstoreBuffer };
        finalShaTraces = mapForStorage["1"]?.finalShaTraces || [];
        timePerformance.time_processTraceErigon += Date.now() - timeProcessTraceStart;
        // salvato prima della decodifica, che può modificare questi oggetti
        traceDebug.save("storage_map.json", { mapForStorage, finalShaTraces, sstoreObject, internalCalls, callRecords });
        let internalStorage = [];
        //dal mapping della struttura alla key 1 è associata la chiamata pubblica quindi la posso passare direttamente "hardcoded"
        //TODO: Time decodeStorage public
        const timeDecodePublicStorage=Date.now()
        if (extractionOption.internalStorage != 0 && mapForStorage["1"]) {
            const timeBeforeOptimizedDecode = Date.now();
            internalStorage = contractTree && contractTree.storageLayoutFlag 
                ? await optimizedDecodeValues(sstoreObject, contractTree.fullContractTree, mapForStorage["1"].finalShaTraces, mapForStorage["1"].functionStorage, functionName, mainContract, web3, contractTree.contractCompiled, mapForStorage["1"])
                : [];
            timePerformance.time_optimizedDecodeValuesErigon += Date.now() - timeBeforeOptimizedDecode;
        }
        traceDebug.save("decoded_public_storage.json", internalStorage);
        const timeEndDecodePublicStorage=Date.now();
        timePerformance.time_decodeStorage_public=timeEndDecodePublicStorage-timeDecodePublicStorage;
        let internalTxs = [];
        if (extractionOption.internalTransaction == 0) {
            const timeBeforeDecodeInternal = Date.now();
            internalTxs = await decodeInternalTransaction(internalCalls, smartContract, web3, networkData,transactionHash,blockNumber,timePerformance);
            timePerformance.time_decodeInternalTransactionErigon += Date.now() - timeBeforeDecodeInternal;
        } else if (extractionOption.internalTransaction == 1) {
            const timeBeforeLaunch = Date.now();
            internalTxs = await newDecodedInternalTransaction(transactionHash, smartContract, networkData, web3,blockNumber,timePerformance);
            const timeAfterLaunch = Date.now();
            timePerformance.time_newDecodedInternalTransactioneErigon += timeAfterLaunch - timeBeforeLaunch;
        }
        timePerformance.number_internalTxs = timePerformance.number_internalTxsVisited ?? timePerformance.number_internalTxs;
        if(extractionOption.storageInternalTransactio==1){
            try{
             const timeBeforeAssignStorage = Date.now();
             const unmatched = assignStorageToTheInternal(internalTxs,mapForStorage,callRecords);
             if (unmatched.length > 0) {
                 extractionOutcome.warnings.push(`storage non assegnato a ${unmatched.length} chiamate internal`);
                 traceDebug.append("errors.jsonl", { step: "assignStorageToTheInternal", unmatched });
             }
             timePerformance.time_assignStorageToTheInternalErigon += Date.now() - timeBeforeAssignStorage;
            }catch(err){
                console.log("error in assignStorageToTheInternal")
                extractionOutcome.warnings.push(`assegnazione storage alle internal: ${err.message}`);
                traceDebug.append("errors.jsonl", { step: "assignStorageToTheInternal", error: err });
            }
            traceDebug.save("internal_txs_before_decode.json", internalTxs);
           
            await decodeInteralTxsStorage(internalTxs,web3,networkData.context);
        }
        traceDebug.save("internal_txs_final.json", internalTxs);

        let result = {
            decodedValues: internalStorage,
            internalTxs: internalTxs
        };
        sstoreObject = null;
        return result;
        
    } catch (err) {
        console.log("errore ", err);
        traceDebug.append("errors.jsonl", { step: "getTraceStorageFromErigon", error: err });
        throw err;
        
    } finally {
        timePerformance.time_traceStorageErigon = (timePerformance.time_traceStorageErigon || 0) + (Date.now() - timeTraceStorageStart);
        functionStorage = null;
        trackBuffer.length = 0;
        trackBuffer = null;
        sstoreBuffer.length = 0;
        sstoreBuffer = null;
        sstoreOptimization.length = 0;
        sstoreOptimization = null;
        finalShaTraces.length = 0;
        finalShaTraces = null;
    }
}

async function getTraceStorageInputStream(
  httpStream,
  networkData,
  functionName,
  transactionHash,
  mainContract,
  contractTree,
  smartContract,
  extractionOption,
  web3,
  blockNumber,
  localMetrics = {},
) {
  let mapForStorage = {};
  let depthToIndexMap = new Map();
  let nextIndex = 1;
  let bufferPC = -10;
  let sstoreBuffer = [];
  let sstoreOptimization = [];
  let internalCalls = [];
  let keccakBeforeAdd = {};
  let finalShaTraces = [];
  let previousTrace = null;

  const parser = JSONStream.parse("result.structLogs.*");
  monitorStream(httpStream, parser);

  function getOrCreateIndexForDepth(depth) {
    if (!depthToIndexMap.has(depth)) {
      const newIndex = nextIndex++;
      depthToIndexMap.set(depth, newIndex);
      mapForStorage[newIndex] = {
        trackBuffer: [],
        functionStorage: {},
        // slot letti (SLOAD) e scritti (SSTORE) dal frame: servono a calcolare accessType
        readSlots: new Set(),
        writtenSlots: new Set(),
      };
    }
    return depthToIndexMap.get(depth);
  }

  const tStartStream = performance.now();

  function processTrace(trace, nextTrace) {
    prepareStack(trace, trace.pc === bufferPC + 1);
    const currentIndex = getOrCreateIndexForDepth(trace.depth);

    // fuori dalla catena if/else, che assorbirebbe un SSTORE subito dopo un KECCAK256.
    // In cima allo stack (già normalizzato a 64 caratteri senza 0x) c'è lo slot sia per SLOAD sia per SSTORE.
    if ((trace.op === "SLOAD" || trace.op === "SSTORE") && trace.stack?.length) {
      const frame = mapForStorage[currentIndex];
      (trace.op === "SLOAD" ? frame.readSlots : frame.writtenSlots).add(
        trace.stack[trace.stack.length - 1].toLowerCase(),
      );
    }

    if (trace.op === "SSTORE" || trace.op === "SLOAD") {
      Object.assign(mapForStorage[currentIndex].functionStorage, normalizeStorageEntries(trace.storage));
      if (trace.op === "SSTORE") {
        if (traceDebug.enabled) sstoreOptimization.push(trace.stack);
        sstoreBuffer.push(trace.stack[trace.stack.length - 1]);
      }
    }

    if (trace.op === "KECCAK256") {
      bufferPC = trace.pc;
      const stackLength = trace.stack.length;
      const memoryLocation = trace.stack[stackLength - 1];
      let numberLocation = web3.utils.hexToNumber("0x" + memoryLocation) / 32;
      let storageIndexLocation = numberLocation + 1;

      const safeMemory = trace.memory || [];
      const hexKey = memoryWord(safeMemory, numberLocation);
      const hexStorageIndex = memoryWord(safeMemory, storageIndexLocation);

      mapForStorage[currentIndex].trackBuffer.push({ hexKey, hexStorageIndex });
    } else if (trace.op === "STOP" || trace.op === "RETURN") {
      Object.assign(mapForStorage[currentIndex].functionStorage, normalizeStorageEntries(trace.storage));
      if (trace.op === "STOP") depthToIndexMap.delete(trace.depth);
    } else if (trace.pc === bufferPC + 1) {
      bufferPC = -10;
      const lastIdx = mapForStorage[currentIndex].trackBuffer.length - 1;
      if (lastIdx < 0) return;

      mapForStorage[currentIndex].trackBuffer[lastIdx].finalKey =
        trace.stack[trace.stack.length - 1];
      keccakBeforeAdd = mapForStorage[currentIndex].trackBuffer[lastIdx];

      if (
        trace.op === "ADD" &&
        (trace.stack[trace.stack.length - 1] === keccakBeforeAdd.finalKey ||
          trace.stack[trace.stack.length - 2] === keccakBeforeAdd.finalKey) &&
        keccakBeforeAdd.hexStorageIndex ===
          "0000000000000000000000000000000000000000000000000000000000000000"
      ) {
        const keyBuff = mapForStorage[currentIndex].trackBuffer[lastIdx].hexKey;
        const slotBuff =
          mapForStorage[currentIndex].trackBuffer[lastIdx].hexStorageIndex;
        mapForStorage[currentIndex].trackBuffer[lastIdx].hexKey = slotBuff;
        mapForStorage[currentIndex].trackBuffer[lastIdx].hexStorageIndex =
          keyBuff;

        if (nextTrace && nextTrace.stack && nextTrace.stack.length > 0) {
          mapForStorage[currentIndex].trackBuffer[lastIdx].finalKey =
            stackWord(nextTrace.stack[nextTrace.stack.length - 1]);
        }
        mapForStorage[currentIndex].trackBuffer[lastIdx].indexSum =
          trace.stack[trace.stack.length - 2];
      }
    } else if (
      trace.op === "CALL" ||
      trace.op === "DELEGATECALL" ||
      trace.op === "STATICCALL" ||
      trace.op === "CALLCODE"
    ) {
      const isCall = trace.op === "CALL" || trace.op === "CALLCODE";
      const offsetBytes = trace.stack[trace.stack.length - (isCall ? 4 : 3)];
      const lengthBytes = trace.stack[trace.stack.length - (isCall ? 5 : 4)];

      let stringDepthConstruction = "";
      for (let i = 0; i < trace.depth - 1; i++) {
        stringDepthConstruction += "_1";
      }

      let call = {
        callId: "0_1" + stringDepthConstruction,
        callType: trace.op,
        depth: trace.depth,
        gas: web3.utils.hexToNumber("0x" + trace.stack[trace.stack.length - 1]),
        to: "0x" + trace.stack[trace.stack.length - 2].slice(-40),
        inputsCall: "",
      };

      getOrCreateIndexForDepth(trace.depth + 1);

      call.inputsCall = memorySlice(trace.memory, offsetBytes, lengthBytes);
      internalCalls.push(call);
    }
  }

  try {
    console.log(
      `[${new Date().toISOString()}, DEBUG-PARSER-PARTIAL-1] Avvio lettura stream di dati...`,
    );
    await new Promise((resolve, reject) => {
      parser.on("data", (trace) => {
        if (previousTrace) {
          processTrace(previousTrace, trace);
        }
        previousTrace = trace;
      });

      parser.on("end", () => {
        if (previousTrace) processTrace(previousTrace, null);
        console.log(
          `[${new Date().toISOString()}, DEBUG-PARSER-PARTIAL-2] Fine lettura stream raggiunta.`,
        );
        resolve();
      });

      parser.on("error", (error) => reject(error));
    });

    localMetrics.time_processTraceStandard = parseFloat(
      (performance.now() - tStartStream).toFixed(3),
    );

    timePerformance.time_traceStream = localMetrics.time_processTraceStandard;
    processFrames(mapForStorage, sstoreBuffer, true);
    const sstoreObject = { sstoreOptimization, sstoreBuffer };
    let internalStorage = [];

    // --- DECODIFICA STORAGE ---
    console.log(
      `[${new Date().toISOString()}, DEBUG-PARSER-PARTIAL4] Inizio decodifica ottimizzata (optimizedDecodeValues) e chiamate interne...`,
    );
    if (extractionOption.internalStorage != 0 && mapForStorage["1"]) {
      const tODV = performance.now();
      internalStorage =
        contractTree && contractTree.storageLayoutFlag
          ? await optimizedDecodeValues(
              sstoreObject,
              contractTree.fullContractTree,
              mapForStorage["1"].finalShaTraces || finalShaTraces,
              mapForStorage["1"].functionStorage,
              functionName,
              mainContract,
              web3,
              contractTree.contractCompiled,
              mapForStorage["1"],
            )
          : [];
      localMetrics.time_optimizedDecodeValuesStandard = parseFloat(
        (performance.now() - tODV).toFixed(3),
      );
    }

    let internalTxs = [];
    const tDIT = performance.now();
      internalTxs = await decodeInternalTransaction(
        internalCalls,
        smartContract,
        web3,
        networkData,
        transactionHash,
        blockNumber,
        timePerformance,
      );
      timePerformance.number_internalTxs = internalCalls.length;
      localMetrics.time_decodeInternalTransactionStandard = parseFloat(
        (performance.now() - tDIT).toFixed(3),
    );

    console.log(
      `[${new Date().toISOString()}, DEBUG-PARSER-PARTIAL-5] Tutte le elaborazioni sincrone terminate, ritorno i dati.`,
    );
    return {
      decodedValues: internalStorage,
      internalTxs: internalTxs,
    };
  } catch (err) {
    console.error("Errore durante l'elaborazione dello stream:", err);
    throw err;
  } finally {
    sstoreBuffer = null;
    sstoreOptimization = null;
    finalShaTraces = null;
    internalCalls = null;
    mapForStorage = null;
  }
}

function assignStorageToTheInternal(internalTxs, mapForStorage, callRecords) {
    const recordsByParent = new Map();
    for (const record of callRecords) {
        if (!recordsByParent.has(record.parentFrame)) recordsByParent.set(record.parentFrame, []);
        recordsByParent.get(record.parentFrame).push(record);
    }
    const unmatched = [];

    function assign(txsList, parentFrame) {
        const records = recordsByParent.get(parentFrame) || [];
        let cursor = 0;
        for (const txs of txsList) {
            const isCreate = txs.type?.startsWith("CREATE");
            let position = cursor;
            while (position < records.length) {
                const record = records[position];
                if (record.callType === txs.type && (isCreate || record.to?.toLowerCase() === txs.to?.toLowerCase())) break;
                position++;
            }
            let frame = null;
            if (position < records.length) {
                frame = records[position].frame;
                cursor = position + 1;
            } else if (txs.type !== "SELFDESTRUCT") { // non ha un opcode di call né storage proprio
                unmatched.push({ callId: txs.callId, type: txs.type, to: txs.to });
            }
            txs.finalShaTraces = mapForStorage[frame]?.finalShaTraces || [];
            txs.functionStorage = mapForStorage[frame]?.functionStorage || {};
            txs.readSlots = mapForStorage[frame]?.readSlots;
            txs.writtenSlots = mapForStorage[frame]?.writtenSlots;
            if (txs.calls && txs.calls.length > 0) {
                assign(txs.calls, frame);
            }
        }
    }

    assign(internalTxs, 1);
    return unmatched;
}

async function decodeInteralTxsStorage(internalTxs,web3,context){
    
    for(let txs of internalTxs){
        const timeBeforeGetABIInternalFromAbi = Date.now();
        const address = txs.to?.toLowerCase();
        let contractTree = context?.trees.get(address);
        if (address && !context?.precompile(address, context.network, context.block, context.timestamp) && contractTree === undefined) {
            const queryResult = await searchAbi({ contractAddress: address });
            contractTree = await getContractTree(null, address, null, null, queryResult, false) || null;
            context?.trees.set(address, contractTree);
        }
        const timeAfterGetAbiInteranl=Date.now();
        timePerformance.time_getCode_allInternalContracts_decode+=timeAfterGetAbiInteranl-timeBeforeGetABIInternalFromAbi
        //TODO: Time decode storage
        const timeBeforeDecodeStorageInteral=Date.now()
        let storageState=[];
        try{
            storageState = contractTree && contractTree.storageLayoutFlag
                ? await optimizedDecodeValues(null, contractTree.fullContractTree, txs.finalShaTraces, txs.functionStorage, txs.activity, txs.contractCalledName || contractTree.contractName, web3, contractTree.contractCompiled, { readSlots: txs.readSlots, writtenSlots: txs.writtenSlots })
                : [];
        }catch(err){
            console.log("error in decoding stoarge internal ")
            extractionOutcome.warnings.push(`decodifica storage internal ${txs.to}: ${err.message}`);
            traceDebug.append("errors.jsonl", { step: "decodeInteralTxsStorage", to: txs.to, activity: txs.activity, error: err });
        }
        traceDebug.append("internal_storage_summary.jsonl", {
            to: txs.to,
            activity: txs.activity,
            contractCalledName: txs.contractCalledName,
            hasContractTree: !!contractTree,
            storageLayoutFlag: contractTree?.storageLayoutFlag,
            shaTraces: txs.finalShaTraces?.length ?? 0,
            storageKeys: Object.keys(txs.functionStorage || {}).length,
            decodedVariables: storageState?.length ?? 0
        });
       
        txs.storageState=storageState;
        delete txs['finalShaTraces'];
        delete txs['functionStorage'];
        delete txs['readSlots'];
        delete txs['writtenSlots'];
        const timeAfterDecodeStorageInternal=Date.now()
        timePerformance.time_decodeStorage_internalTx+=timeAfterDecodeStorageInternal-timeBeforeDecodeStorageInteral;
        
        if(txs.calls && txs.calls.length>0){
            await decodeInteralTxsStorage(txs.calls,web3,context)
        }
    }
}
function makeIpcSafe(value, visited = new WeakSet()) {
    if (typeof value === "bigint") return value.toString();
    if (!value || typeof value !== "object") return value;
    if (visited.has(value)) return value;

    visited.add(value);
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            value[index] = makeIpcSafe(value[index], visited);
        }
        return value;
    }

    for (const key of Object.keys(value)) {
        value[key] = makeIpcSafe(value[key], visited);
    }
    return value;
}


// The parent assigns just one job at a time to each process.
async function executeJob(data, provider) {
    initJob();
    const { tx, mainContract, contractTree, contractAddress, smartContract, option, networkData,
        extractionType, addressRange, returnInMemory, saveOptions } = data;
    const context = createContext(tx.hash, timePerformance, searchAbi, provider,
        () => getTransactionReceipt(tx.hash, networkData), tx.creationReceipt);
    context.network = networkData.networkName;
    context.block = Number(tx.blockNumber);
    context.timestamp = Number(tx.timeStamp ?? tx.timestamp);
    networkData.context = context;
    networkData.saveOptions = saveOptions;
    let peak = process.memoryUsage.rss();
    const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
    const timer = setInterval(sample, 250);
    timer.unref();
    try {
        await connectDB(networkData.networkName);
        const extracted = await processTransaction(tx, mainContract, contractTree, contractAddress,
            smartContract, extractionType, option, networkData, addressRange);
        const result = returnInMemory ? makeIpcSafe(extracted) : null;
        timePerformance.time_decodeEvents = timePerformance.time_getEvents + (timePerformance.time_getEventsInternal || 0);
        timePerformance.time_decodeInputs += timePerformance.time_decodeInputsInternal || 0;
        timePerformance.time_callTracer = timePerformance.time_debugInternalCallTracer || 0;
        timePerformance.time_abiLookup = timePerformance.time_searchAbiInternal || 0;
        timePerformance.time_saveDatabase = timePerformance.time_saveTransaction + timePerformance.time_saveAbi;
        timePerformance.time_storageProcessing = timePerformance.time_processTraceErigon +
            timePerformance.time_assignStorageToTheInternalErigon +
            timePerformance.time_decodeStorage_public + timePerformance.time_decodeStorage_internalTx +
            (timePerformance.time_optimizedDecodeValuesStandard || 0);
        return { status: "done", data: result, metrics: timePerformance, report: extractionOutcome };
    } finally {
        const start = performance.now();
        clearInterval(timer);
        sample();
        timePerformance.memoryPeakMB = Math.ceil(peak / 1048576);
        resetStorageDecoder();
        delete networkData.context;
        delete networkData.saveOptions;
        timePerformance.time_cleanup = performance.now() - start;
    }
}

if (require.main === module && process.send) {
    const pending = new Map();
    let seq = 0;
    function provider(kind, value) {
        return new Promise((resolve, reject) => {
            const id = ++seq;
            pending.set(id, { resolve, reject });
            process.send({ status: "lookup", id, kind, value });
        });
    }
    process.on("disconnect", () => process.exit(0));
    process.on("message", async message => {
        if (message.status === "lookupResult") {
            const entry = pending.get(message.id);
            if (!entry) return;
            pending.delete(message.id);
            for (const [key, count] of Object.entries(message.stats || {})) timePerformance[key] += count;
            timePerformance.time_fetchAbiDelayInternal = timePerformance.time_rateLimitWait;
            if (message.error) {
                entry.reject(new Error(message.error));
            } else entry.resolve(message.result);
            return;
        }
        try {
            process.send(await executeJob(message, provider));
        } catch (error) {
            process.send({ status: "failed", error: error.message });
        }
    });
    process.send({ status: "ready" });
}

module.exports = {
    executeJob,
    makeRpcCallStreaming,
    decodeInput,
    regroupShatrace,
    createShatrace,
    assignStorageToTheInternal,
    decodeInteralTxsStorage
}

/**
 * Normalizes a debug_traceTransaction storage map so that keys and values
 * are always bare 64-char hex (no "0x" prefix), matching how contentSlot
 * and hexKey/hexStorageIndex are generated everywhere else in the codebase.
 */
function normalizeStorageEntries(rawStorage) {
    const normalized = {};
    for (const slot in rawStorage) {
        const cleanSlot = stackWord(slot).toLowerCase();
        let value = rawStorage[slot];
        if (typeof value === "string" && value.startsWith("0x")) {
            value = value.slice(2);
        }
        normalized[cleanSlot] = value;
    }
    return normalized;
}

