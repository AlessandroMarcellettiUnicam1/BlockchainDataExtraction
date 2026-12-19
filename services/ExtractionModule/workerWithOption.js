const mongoose = require("mongoose");
const { connectDB } = require("../../config/db");
require('dotenv').config();
const JSONStream = require("JSONStream");
const {getContractTree}=require("../contractUtils/utils")
// Import necessary modules that were missing
const { Web3, net } = require('web3');
const hre = require("hardhat");
const InputDataDecoder = require('ethereum-input-data-decoder');
const axios = require("axios");
const { decodeInternalTransaction,newDecodedInternalTransaction } = require('../decodeInternalTransaction');
const { getTransactionReceipt } = require('../Erigon/erigonApi');
const { optimizedDecodeValues } = require('../optimizedDecodeValues');
const { saveTransaction } = require("../../databaseStore");
const traceDebug = require("../debugUtils/traceDebug");
const {searchAbi} = require("../../query/query")
const {saveAbi}=require("../../databaseStore")
const {decodeTransactionInputs,getEvents,iterateInternalForEvent,decodeInputs,getEventFromErigon,getEventsFromInternal,getEventFromHardHat} = require('../decodingUtils/utils')

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const timePerformance={
    time_traceFilter:0,
    time_processTraceBatch:0,
    time_getCode_onlypubliccontract:0,
    time_compile:0,
    time_debug_trace_trace:0,
    time_getTraceStorageErigonTotal:0,
    time_parseTraceStreamErigon:0,
    time_processTraceErigon:0,
    time_decodeStorage_public:0,
    time_optimizedDecodeValuesErigon:0,
    time_decodeInternalTransactionErigon:0,
    time_newDecodedInternalTransactioneErigon:0,
    time_assignStorageToTheInternalErigon:0,
    time_debug_trace_internal:0,
    time_getCode_allInternalContracts_decode:0,
    time_decodeStorage_internalTx:0,
    time_saveAbi:0,
    time_saveTransaction:0,
    time_getEvents:0,
    time_workerTotal:0,
    number_internalTxs:0
}

// Esito dell'estrazione, inviato al processo principale per il report finale.
// Ogni worker elabora una sola transazione.
const extractionOutcome = {
    saved: false,
    saveError: null,
    collection: null,
    warnings: []
};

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
function joinMemoryWords(memory) {
    return Array.isArray(memory) ? memory.map(stripHexPrefix).join("") : "";
}
// Initialize CSV file with headers if it doesn't exist
/**
 * 
 * @param {*} tx 
 * @param {*} mainContract 
 * @param {*} contractTree 
 * @param {*} contractAddress 
 * @param {*} smartContract 
 * @param {*} extractionType 
 * @param {*} option 
 * @param {*} networkData 
 * @returns 
 */
async function processTransaction(tx, mainContract, contractTree, contractAddress, smartContract,extractionType,option,networkData,addressRange) {
    const timeWorkerStart = Date.now();
    decodeInput(tx, contractTree)
    try{
        console.log(`Processing transaction: ${tx.hash}`);
        traceDebug.start(tx.hash);
        let transactionLog=await createTransactionLog(tx, mainContract, contractTree, smartContract,extractionType,contractAddress,option,networkData,addressRange);
        
        return transactionLog;
        
    }finally{
        timePerformance.time_workerTotal = Date.now() - timeWorkerStart;
        if (global.gc) global.gc();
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
/**
 * This method involves the debugging of the transaction to extract the storage state.
 * The debugging is handled by the Hardhat environment configured in the file "hardhat.config.js"
 *
 * @param transactionHash - the transaction hash to be debugged
 * @param blockNumber - the block number where the transaction is stored
 * @returns {Promise<{requiredTime: number, response: any}>} - the response of the debugged transaction and the required time to debug it
 */
async function debugTransaction(transactionHash, blockNumber,networkData) {
    let response = null;
    try {
        await hre.changeNetwork(networkData.networkName, blockNumber)
        const start = new Date()
        response = await hre.network.provider.send("debug_traceTransaction", [
            transactionHash
        ]);
        const end = new Date()
        const requiredTime = parseFloat(((end - start) / 1000).toFixed(2))
        return {response, requiredTime}
    } catch (err) {
        console.error(err)
        throw new Error(err.message)
    }finally{
         // No hardhat_reset here anymore

        if (global.gc) global.gc();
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
  const localMetrics = {
    time_debugErigon: 0,
    time_traceStorageErigon: 0,
    time_debugStandard: 0,
    time_traceStorageStandard: 0,
    time_getEvents: 0,

    time_processTraceErigon: 0,
    time_optimizedDecodeValuesErigon: 0,
    time_decodeInternalTransactionErigon: 0,
    time_newDecodedInternalTransactioneErigon: 0,
    time_assignStorageToTheInternalErigon: 0,
    time_decodeInternalTxsStorageErigon: 0,

    time_processTraceStandard: 0,
    time_optimizedDecodeValuesStandard: 0,
  };

  let web3 = new Web3(networkData.web3Endpoint);
  if (tx.timestamp && tx.timestamp.includes("0x")) {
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
    const receipt = await getTransactionReceipt(tx.hash, networkData);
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
      //if the internal transaction are extende menaning that I can use a node
      if (option.internalTransaction == 1) {
        const t1 = performance.now();
        console.log(
          `[${new Date().toISOString()}, DEBUG-1] Inizio richiesta streaming al nodo per TX: ${tx.hash}`,
        );
        const { stream, requiredTime } = await debugTransactionErigonStreaming(
          tx.hash,
          networkData.web3Endpoint,
        );
        console.log(
          `[${new Date().toISOString()}, DEBUG-2] Stream ricevuto dal nodo per TX: ${tx.hash}`,
        );
        localMetrics.time_debugErigon = parseFloat(
          (performance.now() - t1).toFixed(3),
        );
        // Capture time after launching the worker
        // Log the timing data to CSV
        try {
          const t2 = performance.now();
          console.log(
            `[${new Date().toISOString()}, DEBUG-INTERNAL-3] Inizio parsing dello stream (getTraceStorage...) per TX: ${tx.hash}`,
          );
          storageVal = await getTraceStorageFromErigon(
            stream,
            networkData,
            tx.inputDecoded ? tx.inputDecoded.method : null,
            tx.hash,
            mainContract,
            contractTree,
            smartContract,
            option,
            web3,
            transactionLog.blockNumber,
            localMetrics,
          );
          console.log(
            `[${new Date().toISOString()}, DEBUG-INTERNAL-4] Parsing stream completato con successo per TX: ${tx.hash}`,
          );
          localMetrics.time_traceStorageErigon = parseFloat(
            (performance.now() - t2).toFixed(3),
          );
          //storageVal.internalTxs=await newDecodedInternalTransaction(transactionLog.transactionHash, smartContract, networkData, web3);
        } catch (err) {
          console.log(err);
          extractionOutcome.warnings.push(`parsing trace: ${err.message}`);
          traceDebug.append("errors.jsonl", { step: "parsing trace (Erigon)", error: err });
        }
      } else {
        const t3 = performance.now();
        console.log(
          `[${new Date().toISOString()}, DEBUG-1] Inizio richiesta streaming al nodo per TX: ${tx.hash}`,
        );
        const { stream, requiredTime } = await debugTransactionErigonStreaming(
          tx.hash,
          networkData.web3Endpoint,
        );
        console.log(
          `[${new Date().toISOString()}, DEBUG-2] Stream ricevuto dal nodo per TX: ${tx.hash}`,
        );
        localMetrics.time_debugStandard = parseFloat(
          (performance.now() - t3).toFixed(3),
        );
        try {
          const t4 = performance.now();
          console.log(
            `[${new Date().toISOString()}, DEBUG-PARTIAL-3] Inizio parsing dello stream (getTraceStorage...) per TX: ${tx.hash}`,
          );
          storageVal = await getTraceStorageInputStream(
            stream,
            networkData,
            tx.inputDecoded ? tx.inputDecoded.method : null,
            tx.hash,
            mainContract,
            contractTree,
            smartContract,
            option,
            web3,
            transactionLog.blockNumber,
            localMetrics,
          );
          console.log(
            `[${new Date().toISOString()} DEBUG-PARTIAL-4] Parsing stream completato con successo per TX: ${tx.hash}`,
          );
          localMetrics.time_traceStorageStandard = parseFloat(
            (performance.now() - t4).toFixed(3),
          );
        } catch (err) {
          console.log(err);
          extractionOutcome.warnings.push(`parsing trace: ${err.message}`);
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
        const response = await searchAbi(query);
        const hasUsableAbi = (abi) => typeof abi === "string" && abi !== "[]" && !abi.includes("Contract source code not verified");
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
      if (contractTree) {
        await saveAbi(storeAbi);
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
    traceDebug.save("transaction_log.json", transactionLog);
    let collectionName = "";
    if (addressRange && addressRange.length > 1) {
      for (let i = 0; i < addressRange.length; i++) {
        collectionName += addressRange[i].substring(0, 5).toLowerCase();
      }
    } else if (addressRange && addressRange.length == 1) {
      collectionName = addressRange[0].toLowerCase();
    } else {
      collectionName = tx.to != "" ? tx.to : tx.from;
    }
    const saveResult = await saveTransaction(transactionLog, collectionName);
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
    if (option.default != 0) {
        const deduplicateEvents = process.env.DUPLICATE_EVENTS === "false";
        let seenEvent = new Set();
        
        if (contractTree && contractTree.contractAbi && Object.keys(contractTree.contractAbi).length !== 0) {
            let publicEvents = await getEvents(hash, blockNumber, contractAddress, web3, contractTree.contractAbi, networkData);
            publicEvents.forEach((ele) => {
                if (!seenEvent.has(ele.eventSignature)) {
                    transactionLog.events.push(ele)
                    seenEvent.add(ele.eventSignature)
                }
            })
        }
        //if to get the event from internal transaction
        if (transactionLog.internalTxs && transactionLog.internalTxs.length > 0) {
            if (deduplicateEvents) {
                const publicEventSignatures = new Set(seenEvent);
                collectInternalEventSignatures(transactionLog.internalTxs, publicEventSignatures, seenEvent);
            }
            let internalEvents = await iterateInternalForEvent(hash, blockNumber, transactionLog.internalTxs, option, networkData, web3);
            internalEvents.forEach((ele) => {
                if (!seenEvent.has(ele.eventSignature)) {
                    if (!deduplicateEvents) {
                        transactionLog.events.push(ele)
                    }
                    seenEvent.add(ele.eventSignature)
                }
            })
            let allEventsFromReceipt = option.internalTransaction == 1
                ? await getEventFromErigon(transactionLog.transactionHash, networkData)
                : await getEventFromHardHat(transactionLog.transactionHash, networkData, hre,blockNumber);
            if (allEventsFromReceipt.length > 0) {
                for (const ele of allEventsFromReceipt) {
                    let logIndex = web3.utils.hexToNumber(ele.logIndex).toString();
                    if (!seenEvent.has(logIndex)) {
                        let eventMissing = await getEventsFromInternal(transactionLog.transactionHash, blockNumber, ele.address.toLowerCase(), networkData, web3)
                        if (eventMissing.length > 0) {
                            let flag = true;
                            eventMissing.forEach((event) => {
                                if (!seenEvent.has(event.eventSignature)) {
                                    flag = false;
                                    transactionLog.events.push(event)
                                    seenEvent.add(event.eventSignature)
                                }
                            })
                            if (flag) {
                                transactionLog.events.push({
                                    eventName: "undefined",
                                    eventValues: ele.topics,
                                    eventFrom: ele.address.toLowerCase(),
                                })
                                seenEvent.add(logIndex)
                            }
                        } else {
                            transactionLog.events.push({
                                eventName: "undefined",
                                eventValues: ele.topics,
                                eventFrom: ele.address.toLowerCase(),
                            })
                            seenEvent.add(logIndex)
                        }
                    }

                }
            }
        }
    } else {
        //if to get the event form the public transaction
        let seenEvent = new Set();
        if (contractTree && Object.keys(contractTree.contractAbi).length !== 0) {

            let publicEvents = await getEvents(hash, blockNumber, contractAddress, web3, contractTree.contractAbi, networkData);
            publicEvents.forEach((ele) => {
                if (!seenEvent.has(ele.eventSignature)) {
                    transactionLog.events.push(ele)
                    seenEvent.add(ele.eventSignature)
                }
            })
        }
        //if to get the event from internal transaction
        // transactionLog.internalTxs && transactionLog.internalTxs.length > 0
        if (option.internalTransaction == 1) {
            let allEventsFromErigon = await getEventFromErigon(transactionLog.transactionHash, networkData);
            for (const ele of allEventsFromErigon) {
                let logIndex = web3.utils.hexToNumber(ele.logIndex).toString();
                if (!seenEvent.has(logIndex)) {
                    let result = await getEventsFromInternal(transactionLog.transactionHash, blockNumber, ele.address, networkData, web3);
                    if (result.length > 0) {
                        let flag = true;
                        result.forEach((event) => {
                            if (!seenEvent.has(event.eventSignature)) {
                                transactionLog.events.push(event);
                                seenEvent.add(event.eventSignature)
                                flag = false;
                            }
                        })
                        if (flag) {
                            transactionLog.events.push({
                                eventName: "undefined",
                                eventValues: ele.topics,
                                eventFrom: ele.address.toLowerCase(),
                            })
                            seenEvent.add(logIndex)
                        }

                    } else {
                        //se sono qui è perché per quell'logindex non sono riuscito a decodificare l'evento
                        transactionLog.events.push({
                            eventName: "undefined",
                            eventValues: ele.topics,
                            eventFrom: ele.address.toLowerCase(),
                        })
                        seenEvent.add(logIndex)
                    }
                }

            }
        } else {
            let allEventsFromErigon = await getEventFromHardHat(transactionLog.transactionHash, networkData, hre,blockNumber)
            for (const ele of allEventsFromErigon) {
                let logIndex = web3.utils.hexToNumber(ele.logIndex).toString();
                if (!seenEvent.has(logIndex)) {
                    let result = await getEventsFromInternal(transactionLog.transactionHash, blockNumber, ele.address, networkData, web3);
                    if(result.length==0){
                        result=await getEventsFromInternal(transactionLog.transactionHash, blockNumber, transactionLog.sender, networkData, web3);
                    }
                    if (result.length > 0) {
                        let flag = true
                        result.forEach((event) => {
                            if (!seenEvent.has(event.eventSignature)) {
                                transactionLog.events.push(event);
                                seenEvent.add(event.eventSignature)
                                flag = false;
                            }
                        })
                        if (flag) {
                            transactionLog.events.push({
                                eventName: "undefined",
                                eventValues: ele.topics,
                                eventFrom: ele.address.toLowerCase(),
                            })
                            seenEvent.add(logIndex)
                        }
                    } else {
                        transactionLog.events.push({
                            eventName: "undefined",
                            eventValues: ele.topics,
                            eventFrom: ele.address.toLowerCase(),
                        })
                        seenEvent.add(logIndex)
                    }
                }
            }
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
/**
 *
 * @param traceDebugged - the debugged transaction with its opcodes
 * @param blockNumber - the block number where the transaction is stored
 * @param functionName - the function name of the invoked method, useful to decode the storage state
 * @param transactionHash - the transaction hash used only to identify the internal transactions
 * @param mainContract - the main contract to decode, used to identify the contract variables
 * @param contractTree - the contract tree used to identify the contract variables with the 'mainContract'
 * @returns {Promise<{decodedValues: (*&{variableValue: string|string|*})[], internalCalls: *[]}>} - the decoded values of the storage state and the internal calls
 */
async function getTraceStorage(traceDebugged, networkData, functionName, transactionHash, mainContract, contractTree,smartContract,extractionOption,web3,blockNumber) {
    const timeTraceStorageStart = Date.now();
    //used to store the storage changed by the function. Used to compare the generated keys
    let functionStorage = {};
    //used to store all the keys potentially related to a dynamic structure
    let index = 0;
    let trackBuffer = [];
    let bufferPC = -10;
    let sstoreBuffer = [];
    let sstoreOptimization = []
    let internalCalls = [];
    let keccakBeforeAdd = {};
    let finalShaTraces = [];
    let tempInternalCallArray=[];
    // slot letti (SLOAD) e scritti (SSTORE) dalla chiamata pubblica: servono a calcolare accessType
    const readSlots = new Set();
    const writtenSlots = new Set();
    try{
        if (traceDebugged.structLogs) {
            const CALL_OPCODES = ["CALL", "DELEGATECALL", "STATICCALL", "CALLCODE"];

            tempInternalCallArray  = traceDebugged.structLogs.filter((step) =>CALL_OPCODES.includes(step.op));

            for (const trace of traceDebugged.structLogs) {
                // fuori dalla catena if/else: SLOAD/SSTORE non devono essere assorbiti dagli altri rami.
                // In cima allo stack c'è lo slot sia per SLOAD sia per SSTORE.
                if ((trace.op === "SLOAD" || trace.op === "SSTORE") && trace.depth==1 && trace.stack?.length) {
                    const accessedSlot = web3.utils.padLeft(stripHexPrefix(trace.stack[trace.stack.length - 1]), 64).toLowerCase();
                    (trace.op === "SLOAD" ? readSlots : writtenSlots).add(accessedSlot);
                }
                if (trace.op === "KECCAK256" && trace.depth==1) {
                    bufferPC = trace.pc;
                    const stackLength = trace.stack.length;
                    const memoryLocation = trace.stack[stackLength - 1];
                    let numberLocation = web3.utils.hexToNumber(ensureHexPrefix(memoryLocation)) / 32;
                    let storageIndexLocation = numberLocation + 1;
                    const hexKey = memoryWord(trace.memory, numberLocation);
                    const hexStorageIndex = memoryWord(trace.memory, storageIndexLocation);
                    trackBuffer[index] = { hexKey, hexStorageIndex };
                } else if (trace.op === "STOP" && trace.depth == 1) {
                    Object.assign(functionStorage, normalizeStorageEntries(trace.storage));
                } else if (trace.pc === (bufferPC + 1) && trace.depth==1) {
                    keccakBeforeAdd = trackBuffer[index];
                    bufferPC = -10;
                    trackBuffer[index].finalKey = trace.stack[trace.stack.length - 1];
                    keccakBeforeAdd = trackBuffer[index];
                    index++;
                    if (trace.op === "ADD" && (trace.stack[trace.stack.length - 1] === keccakBeforeAdd.finalKey ||
                            trace.stack[trace.stack.length - 2] === keccakBeforeAdd.finalKey) &&
                        keccakBeforeAdd.hexStorageIndex === "0000000000000000000000000000000000000000000000000000000000000000") {
                        const keyBuff = trackBuffer[index - 1].hexKey;
                        const slotBuff = trackBuffer[index - 1].hexStorageIndex;
                        trackBuffer[index - 1].hexKey = slotBuff;
                        trackBuffer[index - 1].hexStorageIndex = keyBuff;
                        const nextTrace = traceDebugged.structLogs[traceDebugged.structLogs.indexOf(trace) + 1];
                        if (nextTrace) {
                            trackBuffer[index - 1].finalKey = nextTrace.stack[nextTrace.stack.length - 1];
                        }
                        trackBuffer[index - 1].indexSum = trace.stack[trace.stack.length - 2];
                    }
                } else if (trace.op === "SSTORE" && trace.depth==1) {
                    sstoreOptimization.push(trace.stack);
                    sstoreBuffer.push(trace.stack[trace.stack.length - 1]);
                } else if (trace.op === "CALL" || trace.op === "DELEGATECALL" || trace.op === "STATICCALL") {
                    const offsetBytes = trace.stack[trace.op === "CALL" ? trace.stack.length - 4 : trace.stack.length - 3];
                    const lengthBytes = trace.stack[trace.op === "CALL" ? trace.stack.length - 5 : trace.stack.length - 4];
                    let stringDepthConstruction = "";
                    for (let i = 0; i < trace.depth - 1; i++) {
                        stringDepthConstruction += "_1";
                    }
                    const nextTrace=tempInternalCallArray[tempInternalCallArray.indexOf(trace)+1];
                    let possibleImplementation
                    if(nextTrace){
                        possibleImplementation=retriveImplementationContract(trace,nextTrace,web3)
                    }
                    let call = {
                        callId: "0_1" + stringDepthConstruction,
                        callType: trace.op,
                        depth: trace.depth,
                        gas: web3.utils.hexToNumber(ensureHexPrefix(trace.stack[trace.stack.length - 1])),
                        to: ensureHexPrefix(stripHexPrefix(trace.stack[trace.stack.length - 2]).slice(-40)),
                        inputsCall: "",
                        possibleImplementation:possibleImplementation
                    };
                    let stringMemory = joinMemoryWords(trace.memory);
                    stringMemory = stringMemory.slice(
                        web3.utils.hexToNumber(ensureHexPrefix(offsetBytes)) * 2,
                        web3.utils.hexToNumber(ensureHexPrefix(offsetBytes)) * 2 + web3.utils.hexToNumber(ensureHexPrefix(lengthBytes)) * 2
                    );
                    call.inputsCall = stringMemory;
                    internalCalls.push(call);

                }
            }
        }
        
    
    
        
        finalShaTraces=trackBuffer
        // console.log('SSTOREBUFER',sstoreBuffer);
        // console.log('TRACK BUFFER', trackBuffer);
        // console.log('Track buffer length', trackBuffer.length);
        for (let i = 0; i < trackBuffer.length; i++) {
            // console.log("---sto iterando con indice i ---", i)
            // console.log('trackBuffer[i].finalKey', trackBuffer[i].finalKey)
            //check if the SHA3 key is contained in a SSTORE
            if (sstoreBuffer.includes(trackBuffer[i].finalKey)) {
                // console.log("---sstore contiene finalKey---")
                //create a final trace for that key
                const trace = {
                    finalKey: trackBuffer[i].finalKey,
                    hexKey: trackBuffer[i].hexKey,
                    indexSum:trackBuffer[i].indexSum,
                    hexStorageIndex:trackBuffer[i].hexStorageIndex
                }
                // console.log(trace)
                let flag = false;
                let test = i;
                // console.log("testtttttttt", test);
                //Iterate previous SHA3 looking for a simple integer slot index
                while (flag === false) {
                    //TODO non capisco questo controllo perché torna indietro anche se sono
                    //con l'indice 0
                    // console.log("---sono nel while cercando cose---")
                    //if the storage key is not a standard number then check for the previous one
                    if (!trackBuffer[test].hexStorageIndex || !(web3.utils.hexToNumber(ensureHexPrefix(trackBuffer[test].hexStorageIndex)) < 300)) {
                        if(test > 0){
                            test--;
                        }else{
                            flag=true;
                        }
                        // console.log("non ho trovato uno slot semplice e vado indietro")
                    } else {
                        //if the storage location is a simple one then save it in the final trace with the correct key
    
                        trace.hexStorageIndex = trackBuffer[test].hexStorageIndex;
                        flag = true;
                        finalShaTraces.push(trace);
                    }
                }
                finalShaTraces.push(trace);
                sstoreBuffer.splice(sstoreBuffer.indexOf(trackBuffer[i].finalKey), 1);
            }
    
        }
    
    
       
        traceDebugged.structLogs.length=0;
        let sstoreObject = {sstoreOptimization, sstoreBuffer}
        finalShaTraces=regroupShatrace(finalShaTraces);
        let internalStorage=[];
        if(extractionOption.internalStorage!=0){
            const timeBeforeOptimizedDecode = Date.now();
            internalStorage=contractTree && contractTree.storageLayoutFlag?await optimizedDecodeValues(sstoreObject, contractTree.fullContractTree, finalShaTraces, functionStorage, functionName, mainContract,web3,contractTree.contractCompiled,{readSlots,writtenSlots}):[];
            timePerformance.time_optimizedDecodeValuesStandard = (timePerformance.time_optimizedDecodeValuesStandard || 0) + (Date.now() - timeBeforeOptimizedDecode);
        }
        let internalTxs=[]
        if(extractionOption.internalTransaction==0){
            const timeBeforeDecodeInternal = Date.now();
            internalTxs=await decodeInternalTransaction(internalCalls,smartContract,web3,networkData,transactionHash,blockNumber,timePerformance)
            timePerformance.time_decodeInternalTransactionStandard = (timePerformance.time_decodeInternalTransactionStandard || 0) + (Date.now() - timeBeforeDecodeInternal);
        }else if(extractionOption.internalTransaction==1){
            const timeBeforeNewDecodeInternal = Date.now();
            internalTxs=await newDecodedInternalTransaction(transactionHash, smartContract, networkData, web3,blockNumber,timePerformance);
            timePerformance.time_newDecodedInternalTransactioneStandard = (timePerformance.time_newDecodedInternalTransactioneStandard || 0) + (Date.now() - timeBeforeNewDecodeInternal);
        }
        let result={
            decodedValues:internalStorage,
            internalTxs:internalTxs
        }
        sstoreObject=null;
        return result;
    }catch (err){
        console.log("errore ",err)
    
    }finally{
        timePerformance.time_traceStorageStandard = (timePerformance.time_traceStorageStandard || 0) + (Date.now() - timeTraceStorageStart);
        functionStorage = null;
        trackBuffer.length = 0;
        trackBuffer = null;
        sstoreBuffer.length = 0;
        sstoreBuffer = null;
        sstoreOptimization.length = 0;
        sstoreOptimization = null;
        traceDebugged=null;
        finalShaTraces.length = 0;
        finalShaTraces = null;
        if (global.gc) global.gc();
    }
}
function retriveImplementationContract(trace,nextTrace,web3){
    let possibleImplementation;
    // trace.op=="CALL" && nextTrace.op=="DELEGATECALL" && trace.depth<nextTrace.depth
    if((trace.op=="CALL" || trace.op=="STATICCALL") && nextTrace.op=="DELEGATECALL" && trace.depth<nextTrace.depth){
        const offsetBytes = nextTrace.stack[nextTrace.op === "CALL" ? nextTrace.stack.length - 4 : nextTrace.stack.length - 3];
        const lengthBytes = nextTrace.stack[nextTrace.op === "CALL" ? nextTrace.stack.length - 5 : nextTrace.stack.length - 4];
        possibleImplementation={
            to: ensureHexPrefix(stripHexPrefix(nextTrace.stack[nextTrace.stack.length - 2]).slice(-40)),
            from: ensureHexPrefix(stripHexPrefix(trace.stack[trace.stack.length - 2]).slice(-40)),
            type:nextTrace.op,
            input:''
        }
        let stringMemory = joinMemoryWords(nextTrace.memory);
        stringMemory = stringMemory.slice(
            web3.utils.hexToNumber(ensureHexPrefix(offsetBytes)) * 2,
            web3.utils.hexToNumber(ensureHexPrefix(offsetBytes)) * 2 + web3.utils.hexToNumber(ensureHexPrefix(lengthBytes)) * 2
        );
        possibleImplementation.input = ensureHexPrefix(stringMemory);
    }
    return possibleImplementation;
}

// Modified getTraceStorage2 to accept a stream instead of reading from file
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
    httpStream.pipe(parser);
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
            // Normalize stack first
            if (trace.stack && trace.stack.length > 0) {
                let tempArray = [];
                trace.stack.forEach((element) => {
                    element = stripHexPrefix(element);
                    element = web3.utils.padLeft(element, 64);
                    tempArray.push(element);
                });
                trace.stack = tempArray;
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
    await rawTraceSaved;
    traceDebug.save("trace_summary.json", traceSummary);

    function processTrace(trace, nextTrace) {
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
            sstoreOptimization.push(trace.stack);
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
                    mapForStorage[currentIndex].trackBuffer[lastIdx].finalKey = nextTrace.stack[nextTrace.stack.length - 1];
                }
                mapForStorage[currentIndex].trackBuffer[lastIdx].indexSum = trace.stack[trace.stack.length - 2];
            }
            
        } else if (trace.op === "CALL" || trace.op === "DELEGATECALL" || trace.op === "STATICCALL") {
            const offsetBytes = trace.stack[trace.op === "CALL" ? trace.stack.length - 4 : trace.stack.length - 3];
            const lengthBytes = trace.stack[trace.op === "CALL" ? trace.stack.length - 5 : trace.stack.length - 4];
            let stringDepthConstruction = "";
            for (let i = 0; i < trace.depth - 1; i++) {
                stringDepthConstruction += "_1";
            }
            let call = {
                callId: "0_1" + stringDepthConstruction,
                callType: trace.op,
                depth: trace.depth,
                gas: web3.utils.hexToNumber(ensureHexPrefix(trace.stack[trace.stack.length - 1])),
                to: ensureHexPrefix(stripHexPrefix(trace.stack[trace.stack.length - 2]).slice(-40)),
                inputsCall: ""
            };
            
           if(trace.memory){
               let stringMemory = joinMemoryWords(trace.memory);
               stringMemory = stringMemory.slice(
                   web3.utils.hexToNumber(ensureHexPrefix(offsetBytes)) * 2,
                   web3.utils.hexToNumber(ensureHexPrefix(offsetBytes)) * 2 + web3.utils.hexToNumber(ensureHexPrefix(lengthBytes)) * 2
               );
               call.inputsCall = stringMemory;
               internalCalls.push(call);
           }
        }
    }
   
    try {
        const timeProcessTraceStart = Date.now();

        const publicTrackBuffer = mapForStorage["1"]?.trackBuffer || [];
        finalShaTraces = publicTrackBuffer;
        
        for (let i = 0; i < publicTrackBuffer.length; i++) {
            if (sstoreBuffer.includes(publicTrackBuffer[i].finalKey)) {
                const trace = {
                    finalKey: publicTrackBuffer[i].finalKey,
                    hexKey: publicTrackBuffer[i].hexKey,
                    indexSum: publicTrackBuffer[i].indexSum,
                    hexStorageIndex: publicTrackBuffer[i].hexStorageIndex
                };
                
                let flag = false;
                let test = i;
                
                while (flag === false) {
                    if (!publicTrackBuffer[test].hexStorageIndex || !(web3.utils.hexToNumber(ensureHexPrefix(publicTrackBuffer[test].hexStorageIndex)) < 300)) {
                        if (test > 0) {
                            test--;
                        } else {
                            flag = true;
                        }
                    } else {
                        trace.hexStorageIndex = publicTrackBuffer[test].hexStorageIndex;
                        flag = true;
                        finalShaTraces.push(trace);
                    }
                }
                finalShaTraces.push(trace);
                sstoreBuffer.splice(sstoreBuffer.indexOf(publicTrackBuffer[i].finalKey), 1);
            }
        }
        for(const singleObject in mapForStorage){
            createShatrace(mapForStorage[singleObject],sstoreBuffer,web3);
        }
        let sstoreObject = { sstoreOptimization, sstoreBuffer };
        finalShaTraces = regroupShatrace(finalShaTraces);
        timePerformance.time_processTraceErigon += Date.now() - timeProcessTraceStart;
        // salvato prima della decodifica, che può modificare questi oggetti
        traceDebug.save("storage_map.json", { mapForStorage, finalShaTraces, sstoreObject, internalCalls, callRecords });
        let internalStorage = [];
        //dal mapping della struttura alla key 1 è associata la chiamata pubblica quindi la posso passare direttamente "hardcoded"
        //TODO: Time decodeStorage public
        const timeDecodePublicStorage=Date.now()
        if (extractionOption.internalStorage != 0) {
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
        timePerformance.number_internalTxs=internalCalls.length;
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
           
            await decodeInteralTxsStorage(internalTxs,web3);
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
        if (global.gc) global.gc();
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
  httpStream.pipe(parser);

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
    const currentIndex = getOrCreateIndexForDepth(trace.depth);

    // fuori dalla catena if/else, che assorbirebbe un SSTORE subito dopo un KECCAK256.
    // In cima allo stack (già normalizzato a 64 caratteri senza 0x) c'è lo slot sia per SLOAD sia per SSTORE.
    if ((trace.op === "SLOAD" || trace.op === "SSTORE") && trace.stack?.length) {
      const frame = mapForStorage[currentIndex];
      (trace.op === "SLOAD" ? frame.readSlots : frame.writtenSlots).add(
        trace.stack[trace.stack.length - 1].toLowerCase(),
      );
    }

    if (trace.op === "KECCAK256") {
      bufferPC = trace.pc;
      const stackLength = trace.stack.length;
      const memoryLocation = trace.stack[stackLength - 1];
      let numberLocation = web3.utils.hexToNumber("0x" + memoryLocation) / 32;
      let storageIndexLocation = numberLocation + 1;

      const safeMemory = trace.memory || [];
      const hexKey = safeMemory[numberLocation];
      const hexStorageIndex = safeMemory[storageIndexLocation];

      mapForStorage[currentIndex].trackBuffer.push({ hexKey, hexStorageIndex });
    } else if (trace.op === "STOP" || trace.op === "RETURN") {
      for (const slot in trace.storage) {
        mapForStorage[currentIndex].functionStorage[slot] = trace.storage[slot];
      }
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
            nextTrace.stack[nextTrace.stack.length - 1];
        }
        mapForStorage[currentIndex].trackBuffer[lastIdx].indexSum =
          trace.stack[trace.stack.length - 2];
      }
    } else if (trace.op === "SSTORE") {
      sstoreOptimization.push(trace.stack);
      sstoreBuffer.push(trace.stack[trace.stack.length - 1]);

      for (const slot in trace.storage) {
        mapForStorage[currentIndex].functionStorage[slot] = trace.storage[slot];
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

      let stringMemory = (trace.memory || []).join("");
      if (stringMemory.length > 0) {
        call.inputsCall = stringMemory.slice(
          web3.utils.hexToNumber("0x" + offsetBytes) * 2,
          web3.utils.hexToNumber("0x" + offsetBytes) * 2 +
            web3.utils.hexToNumber("0x" + lengthBytes) * 2,
        );
      }

      internalCalls.push(call);
    } else if (trace.op === "SLOAD") {
      for (const slot in trace.storage) {
        mapForStorage[currentIndex].functionStorage[slot] = trace.storage[slot];
      }
    }
  }

  try {
    console.log(
      `[${new Date().toISOString()}, DEBUG-PARSER-PARTIAL-1] Avvio lettura stream di dati...`,
    );
    await new Promise((resolve, reject) => {
      parser.on("data", (trace) => {
        if (trace.stack && trace.stack.length > 0) {
          trace.stack = trace.stack.map((element) => {
            let el = element.startsWith("0x") ? element.slice(2) : element;
            return web3.utils.padLeft(el, 64);
          });
        }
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

    const publicTrackBuffer = mapForStorage["1"]?.trackBuffer || [];
    finalShaTraces = publicTrackBuffer;

    console.log(
      `[${new Date().toISOString()}, DEBUG-PARSER-PARTIAL-3] Inizio calcolo SHA3 Traces (cicli while)...`,
    );
    for (let i = 0; i < publicTrackBuffer.length; i++) {
      if (sstoreBuffer.includes(publicTrackBuffer[i].finalKey)) {
        const trace = {
          finalKey: publicTrackBuffer[i].finalKey,
          hexKey: publicTrackBuffer[i].hexKey,
          indexSum: publicTrackBuffer[i].indexSum,
          hexStorageIndex: publicTrackBuffer[i].hexStorageIndex,
        };

        let flag = false;
        let test = i;

        while (flag === false) {
          const storageIndex = publicTrackBuffer[test].hexStorageIndex;
          if (!storageIndex) {
            flag = true; // Salta se undefined
            continue;
          }
          if (
            !(
              web3.utils.hexToNumber(
                ensureHexPrefix(publicTrackBuffer[test].hexStorageIndex),
              ) < 300
            )
          ) {
            if (test > 0) test--;
            else flag = true;
          } else {
            trace.hexStorageIndex = publicTrackBuffer[test].hexStorageIndex;
            flag = true;
            finalShaTraces.push(trace);
          }
        }
        finalShaTraces.push(trace);
        sstoreBuffer.splice(
          sstoreBuffer.indexOf(publicTrackBuffer[i].finalKey),
          1,
        );
      }
    }

    for (const singleObject in mapForStorage) {
      if (
        mapForStorage[singleObject] &&
        mapForStorage[singleObject].trackBuffer
      ) {
        const validTrackBuffer = mapForStorage[singleObject].trackBuffer.filter(
          (t) => t && t.hexStorageIndex,
        );
        if (
          validTrackBuffer.length > 0 &&
          typeof createShatrace === "function"
        ) {
          // Ricostruiamo l'oggetto solo con i dati validi
          const safeObject = {
            ...mapForStorage[singleObject],
            trackBuffer: validTrackBuffer,
          };
          try {
            createShatrace(safeObject, sstoreBuffer, web3);
          } catch (e) {
            console.warn(
              `[getTraceStorage] createShatrace ignorato per l'oggetto ${singleObject} a causa di dati non validi.`,
            );
          }
        }
      }
    }

    let sstoreObject = { sstoreOptimization, sstoreBuffer };
    if (typeof regroupShatrace === "function")
      finalShaTraces = regroupShatrace(finalShaTraces);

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
      );
      localMetrics.time_decodeInternalTransactionErigon = parseFloat(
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
    if (global.gc) global.gc();
  }
}

function createShatrace(singleObject, sstoreBuffer, web3) {
  singleObject.finalShaTraces = singleObject.trackBuffer;

    for (let i = 0; i < singleObject.trackBuffer.length; i++) {
        if (singleObject.trackBuffer[i] && sstoreBuffer.includes(singleObject.trackBuffer[i].finalKey)) {
            const trace = {
                finalKey: singleObject.trackBuffer[i].finalKey,
                hexKey: singleObject.trackBuffer[i].hexKey,
                indexSum: singleObject.trackBuffer[i].indexSum,
                hexStorageIndex: singleObject.trackBuffer[i].hexStorageIndex
            };

            let flag = false;
            let test = i;

            while (flag === false) {
                if (!singleObject.trackBuffer[test].hexStorageIndex || !(web3.utils.hexToNumber(ensureHexPrefix(singleObject.trackBuffer[test].hexStorageIndex)) < 300)) {
                    if (test > 0) {
                        test--;
                    } else {
                        flag = true;
                    }
                } else {
                    trace.hexStorageIndex = singleObject.trackBuffer[test].hexStorageIndex;
                    flag = true;
                    singleObject.finalShaTraces.push(trace);
                }
            }
            singleObject.finalShaTraces.push(trace);
            sstoreBuffer.splice(sstoreBuffer.indexOf(singleObject.trackBuffer[i].finalKey), 1);
        }
    }
    singleObject.finalShaTraces=regroupShatrace(singleObject.finalShaTraces)
    delete singleObject.trackBuffer;
} 

/**
 * Assegna a ogni internal (albero del callTracer) lo storage del frame che ha eseguito.
 * L'abbinamento segue la struttura dell'albero: tra le chiamate fatte dallo stesso frame
 * si cerca, in ordine, quella con stesso opcode e stesso destinatario.
 * Restituisce le internal per cui non è stata trovata corrispondenza nella trace.
 */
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
            const position = records.findIndex((record, i) => i >= cursor &&
                record.callType === txs.type &&
                (isCreate || record.to.toLowerCase() === txs.to?.toLowerCase()));
            let frame = null;
            if (position !== -1) {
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

async function decodeInteralTxsStorage(internalTxs,web3){
    
    for(let txs of internalTxs){
        const query = { contractAddress: txs.to.toLowerCase() };
        //TODO: Time get information from Db
        const timeBeforeGetABIInternalFromAbi=Date.now()
        let queryResult = await searchAbi(query);
        let contractTree = await getContractTree(null, txs.to, null, null, queryResult,false);
        const timeAfterGetAbiInteranl=Date.now();
        timePerformance.time_getCode_allInternalContracts_decode+=timeAfterGetAbiInteranl-timeBeforeGetABIInternalFromAbi
        //TODO: Time decode storage
        const timeBeforeDecodeStorageInteral=Date.now()
        let storageState=[];
        try{
            storageState = contractTree && contractTree.storageLayoutFlag
                ? await optimizedDecodeValues(null, contractTree.fullContractTree, txs.finalShaTraces, txs.functionStorage, txs.activity, txs.contractCalledName, web3, contractTree.contractCompiled, { readSlots: txs.readSlots, writtenSlots: txs.writtenSlots })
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
            await decodeInteralTxsStorage(txs.calls,web3)
        }
    }
}
function regroupShatrace(finalShaTraces){
    finalShaTraces=finalShaTraces.flat();
    return Array.from(
        new Map(finalShaTraces.map(item => [item.finalKey + item.hexStorageIndex, item])).values()
      );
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


// Handle messages from main process
process.on("message", async (data) => {
    const { tx, mainContract, contractTree, contractAddress, smartContract,option, networkData,extractionType,addressRange, returnInMemory } = data; 
    let transactionLog;
    try {
        
        // Connect to database  
        await connectDB(networkData.networkName);
        
        // Process the transaction
        let extractedLog = await processTransaction(tx, mainContract, contractTree, contractAddress, smartContract,extractionType,option,networkData,addressRange);

        // Clean up
        // await mongoose.disconnect();
        
        if (global.gc) global.gc();
        await hre.run("clean");
        await hre.network.provider.send("hardhat_reset");
        if (hre.network.provider.removeAllListeners) {
            hre.network.provider.removeAllListeners();
        }
        
        // contractAbi = null;
        // contractCompiled = null;
        
        // Force garbage collection
        if (global.gc) global.gc();
        // Send success message
        process.send({
            status: "done",
            data: returnInMemory ? makeIpcSafe(extractedLog) : null,
            metrics: timePerformance,
            report: extractionOutcome
        });
        // Exit successfully
        process.exit(0);
    } catch (err) {
        console.error("Worker error:", err);
        
        // Clean up on error
        if (mongoose.connection.readyState !== 0) {
            await mongoose.disconnect();
        }
        
        // Send error message
        process.send({ error: err.message });
        
        // Exit with error
        process.exit(1);
    }
});

// Handle uncaught exceptions
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception in worker:', err);
    process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection in worker at:', promise, 'reason:', reason);
    process.exit(1);
});

module.exports = {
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
        const cleanSlot = slot.startsWith("0x") ? slot.slice(2) : slot;
        let value = rawStorage[slot];
        if (typeof value === "string" && value.startsWith("0x")) {
            value = value.slice(2);
        }
        normalized[cleanSlot] = value;
    }
    return normalized;
}

