const { decodeCalldata, exactValue } = require("./calldata");
const { Interface, getBytes, toUtf8Bytes } = require("ethers");
const { searchAbi}= require('../../query/query')
const { Web3 } = require('web3');
const axios = require("axios");
const {saveAbi}= require("../../databaseStore")

const { isDeepStrictEqual } = require("node:util");

const lastTraceByNetwork = new WeakMap();

function decodeTransactionInputs(tx, contractAbi) {
    tx.inputDecoded = decodeCalldata(tx.input, parseAbiSafely(contractAbi));
}

// Event-only extraction and the coordinator's method filter have no call tree.
// Only follow direct forwarding of this exact calldata, never a library call.
async function resolveProxyInput(tx, tree, networkData) {
    if (tx.inputDecoded?.method || !tx.to || !tx.input || tx.input.length < 10) return;
    const context = networkData.context;
    let targets = context?.publicTargets;
    const fallback = getProxyImplementationAddress(tree);
    if (!targets && (String(tree?.proxy) === "1" || fallback)) {
        const trace = await getEventTrace(tx.hash, networkData);
        let path = [];
        targets = [];
        while (path.length <= trace.length) {
            const matches = trace.filter(({ action, traceAddress }) =>
                action.from?.toLowerCase() === tx.to.toLowerCase() &&
                action.input?.toLowerCase() === tx.input.toLowerCase() && action.to &&
                traceAddress?.length === path.length + 1 &&
                path.every((n, i) => traceAddress[i] === n));
            if (matches.length !== 1) break;
            path = matches[0].traceAddress;
            targets.unshift(matches[0].action.to.toLowerCase());
        }
    }
    for (const address of targets?.length ? targets : fallback ? [fallback] : []) {
        const { abi } = await loadEventAbi(address, networkData);
        const decoded = decodeCalldata(tx.input, abi, context);
        if (decoded) {
            tx.inputDecoded = decoded;
            return;
        }
    }
}

function parseAbiSafely(abi) {
    if (!abi || (typeof abi === "string" && abi.includes("Contract source code not verified"))) return null;
    try {
        const parsedAbi = typeof abi === "string" ? JSON.parse(abi) : abi;
        if (!Array.isArray(parsedAbi) || !parsedAbi.length) return null;
        return parsedAbi.every(entry => typeof entry?.type === "string") ? parsedAbi : null;
    } catch {
        console.warn("Could not parse contract ABI as JSON");
        return null;
    }
}

function eventValue(value) {
    if (Array.isArray(value)) return value.map(eventValue);
    if (value && typeof value === "object" && "__length__" in value) {
        return Array.from({ length: value.__length__ }, (_, i) => eventValue(value[i]));
    }
    return exactValue(value);
}

function normalizeEventValues(values) {
    return Object.fromEntries(
        Object.entries(values || {})
            .filter(([key]) => key !== "__length__" && Number.isNaN(Number(key)))
            .map(([key, value]) => [key, eventValue(value)])
    );
}

// Anonymous logs do not carry a signature. Require exactly one ABI entry
// that reconstructs every topic and the complete data payload.
function matchAnonymousEvent(events, log) {
    let matched;
    for (const event of events) {
        if (event.inputs.filter(input => input.indexed).length !== log.topics.length) continue;
        try {
            const iface = new Interface([event]);
            const [fragment] = iface.fragments;
            const result = iface.decodeEventLog(fragment, log.data, log.topics);
            const encoded = iface.encodeEventLog(fragment, result);
            if (!isDeepStrictEqual(encoded.topics, log.topics.map(topic => topic.toLowerCase()))) continue;
            if (encoded.data !== log.data.toLowerCase()) {
                // Older Solidity versions omit the final padding of a bytes/string
                // field. Permit only those missing zeros, never a truncated value.
                const last = event.inputs.findLastIndex(input => !input.indexed);
                const type = event.inputs[last]?.type;
                if (type !== "bytes" && type !== "string") continue;
                const bytes = type === "bytes" ? getBytes(result[last]) : toUtf8Bytes(result[last]);
                const padding = (32 - bytes.length % 32) % 32;
                if (encoded.data.length !== log.data.length + 2 * padding ||
                    encoded.data !== log.data.toLowerCase() + "00".repeat(padding)) continue;
            }
            if (matched) return null;
            // web3.decodeLog returns the entire 32-byte topic for indexed bytes4.
            const values = event.inputs.map((input, i) => [input.name || i, exactValue(result[i])]);
            matched = { eventName: event.name, eventValues: Object.fromEntries(values) };
        } catch { /* Non-canonical data or an irreversible indexed hash. */ }
    }
    return matched;
}

function getProxyImplementationAddress(contractData) {
    const address = (
        contractData?.proxyImplementation ||
        contractData?.Implementation ||
        contractData?.implementation ||
        ""
    ).toLowerCase();
    return /^0x[0-9a-f]{40}$/.test(address) && address !== "0x" + "0".repeat(40) ? address : "";
}

async function loadEventAbi(address, networkData) {
    const cache = networkData.context?.eventAbis;
    if (cache?.has(address)) return cache.get(address);
    const result = await readEventAbi(address, networkData);
    cache?.set(address, result);
    return result;
}

async function readEventAbi(address, networkData) {
    const context = networkData.context;
    let info = context ? await context.abi(address) : await searchAbi({ contractAddress: address });
    let abi = parseAbiSafely(info?.abi);
    let implementation = getProxyImplementationAddress(info);
    let isProxy = String(info?.proxy) === "1" || !!implementation;
    if ((!abi || (isProxy && !implementation)) && networkData.endpoint && networkData.apiKey) {
        try {
            info = await handleAbiFetch(address, networkData.apiKey, networkData.endpoint, context);
            abi = parseAbiSafely(info?.abi) || abi;
            implementation = getProxyImplementationAddress(info) || implementation;
            isProxy = isProxy || String(info?.proxy) === "1" || !!implementation;
        } catch {
            if (context) context.lookupFailed = true;
            console.warn(`ABI lookup failed for event decoding at ${address}`);
        }
    }
    return { abi, implementation, isProxy };
}

async function fetchEventTrace(transactionHash, networkData) {
    if (networkData.context) networkData.context.metrics.rpcRequests++;
    try {
        const response = await fetch(networkData.web3Endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", method: "trace_transaction", params: [transactionHash], id: 1 }),
            signal: AbortSignal.timeout(5000)
        });
        if (response.ok) {
            const { result } = await response.json();
            if (Array.isArray(result)) return result.filter(({ action, error }) => !error && action?.callType === "delegatecall");
        }
    } catch {
        // Providers without tracing can still use the explorer's proxy metadata.
    }
    return [];
}

function getEventTrace(transactionHash, networkData) {
    const cached = lastTraceByNetwork.get(networkData);
    if (cached?.transactionHash === transactionHash) return cached.trace;
    const trace = fetchEventTrace(transactionHash, networkData);
    lastTraceByNetwork.set(networkData, { transactionHash, trace });
    return trace;
}

async function* resolveEventAbis(transactionHash, contractAddress, networkData) {
    const emitter = await loadEventAbi(contractAddress, networkData);
    const loaded = new Map([[contractAddress, emitter]]);
    const yielded = new Set();

    const targets = new Set(networkData.context?.eventTargets?.get(contractAddress));
    if (!targets.size && emitter.isProxy) {
        const trace = await getEventTrace(transactionHash, networkData);
        for (const { action } of trace) {
            if (action.from?.toLowerCase() === contractAddress && action.to) {
                targets.add(action.to.toLowerCase());
            }
        }
    }
    for (const target of [...targets].reverse()) {
        if (loaded.has(target)) continue;
        const info = await loadEventAbi(target, networkData);
        loaded.set(target, info);
        if (info.abi) {
            yielded.add(target);
            yield info.abi;
        }
    }

    // Explorer metadata is a fallback when a provider cannot supply the historical trace.
    const visited = new Set();
    const abis = [];
    let address = contractAddress;

    while (address && !visited.has(address)) {
        visited.add(address);
        const { abi, implementation } = loaded.get(address) || await loadEventAbi(address, networkData);
        if (abi && !yielded.has(address)) abis.push(abi);
        address = implementation;
    }

    yield* abis.reverse();
}

function decodeReceiptEvents(receiptLogs, abi, web3, decodedByLogIndex) {
    const eventByTopic = new Map();
    const anonymous = [];
    for (const entry of abi) {
        if (entry.type !== "event") continue;
        if (entry.anonymous) anonymous.push(entry);
        else {
            try { eventByTopic.set(web3.eth.abi.encodeEventSignature(entry), entry); }
            catch { /* Skip malformed entries without losing the remaining logs. */ }
        }
    }

    for (const log of receiptLogs) {
        if (decodedByLogIndex.has(log.logIndex)) continue;
        const topic0 = log.topics?.[0];
        const eventAbi = eventByTopic.get(topic0);
        try {
            const decoded = eventAbi ? {
                eventName: eventAbi.name,
                eventValues: normalizeEventValues(web3.eth.abi.decodeLog(eventAbi.inputs, log.data || "0x", log.topics.slice(1)))
            } : matchAnonymousEvent(anonymous, log);
            if (!decoded) continue;
            decodedByLogIndex.set(log.logIndex, {
                ...decoded,
                eventFrom: log.address.toLowerCase(),
                eventSignature: web3.utils.hexToNumber(log.logIndex).toString()
            });
        } catch (err) {
            console.log("Receipt event decode failed: " + err.message);
        }
    }
}

async function decodeEventsForAddress(transactionHash, receiptLogs, contractAddress, web3, networkData, contractAbi) {
    const normalizedAddress = contractAddress.toLowerCase();
    const matchingLogs = (receiptLogs || []).filter((log) => log.address?.toLowerCase() === normalizedAddress);
    const decodedByLogIndex = new Map();

    if (contractAbi) decodeReceiptEvents(matchingLogs, contractAbi, web3, decodedByLogIndex);
    if (decodedByLogIndex.size < matchingLogs.length) {
        for await (const abi of resolveEventAbis(transactionHash, normalizedAddress, networkData)) {
            decodeReceiptEvents(matchingLogs, abi, web3, decodedByLogIndex);
            if (decodedByLogIndex.size === matchingLogs.length) break;
        }
    }

    return decodedByLogIndex;
}

async function getDecodedReceiptEvents(transactionHash, contractAddress, web3, networkData, contractAbi) {
    const context = networkData.context;
    if (context && context.hash === transactionHash) {
        return context.events(contractAddress, contractAbi, async logs => {
            const decoded = await decodeEventsForAddress(transactionHash, logs, contractAddress, web3, networkData, contractAbi);
            context.decodedIndices ??= new Set();
            for (const index of decoded.keys()) context.decodedIndices.add(index);
            return logs.flatMap(log => decoded.has(log.logIndex) ? [decoded.get(log.logIndex)] : []);
        });
    }
    const receiptLogs = (await getEventFromErigon(transactionHash, networkData)) || [];
    const decoded = await decodeEventsForAddress(transactionHash, receiptLogs, contractAddress, web3, networkData, contractAbi);
    return receiptLogs.flatMap((log) => decoded.has(log.logIndex) ? [decoded.get(log.logIndex)] : []);
}

function isRawEvent(event) {
    return event?.eventName === "undefined" && Array.isArray(event.eventValues) && typeof event.eventFrom === "string";
}

async function repairCachedEvents(transactionHash, events, networkData) {
    const rawEvents = events?.filter(isRawEvent);
    if (!rawEvents?.length) return events;

    const web3 = new Web3(networkData.web3Endpoint);
    const logs = (await getEventFromErigon(transactionHash, networkData)) || [];
    const byAddress = new Map();
    for (const address of new Set(rawEvents.map((event) => event.eventFrom.toLowerCase()))) {
        byAddress.set(address, await decodeEventsForAddress(transactionHash, logs, address, web3, networkData));
    }

    let changed = false;
    const claimed = new Set();
    const repairedEvents = events.map((event) => {
        if (!isRawEvent(event)) return event;
        const address = event.eventFrom.toLowerCase();
        // Legacy placeholders only stored address and topics. Leave ambiguous matches intact.
        const matches = logs.filter((log) => log.address?.toLowerCase() === address &&
            (event.logIndex == null || Number(log.logIndex) === event.logIndex) &&
            (event.eventData == null || log.data === event.eventData) &&
            isDeepStrictEqual(log.topics, event.eventValues));
        if (matches.length !== 1 || claimed.has(matches[0].logIndex)) return event;
        const { logIndex } = matches[0];
        const decoded = byAddress.get(address).get(logIndex);
        if (!decoded) return event;

        claimed.add(logIndex);
        changed = true;
        const { eventName, eventValues, eventFrom } = decoded;
        return { eventName, eventValues, eventFrom };
    });
    return changed ? repairedEvents : events;
}
async function getEvents(transactionHash, block, contractAddress, web3, contractAbi, networkData) {
    const parsedAbi = parseAbiSafely(contractAbi);
    if (networkData?.web3Endpoint) {
        const decodedReceiptEvents = await getDecodedReceiptEvents(transactionHash, contractAddress, web3, networkData, parsedAbi);
        if (decodedReceiptEvents.length > 0 || networkData.context) return decodedReceiptEvents;
    }

    if (!parsedAbi) return [];

    let myContract = new web3.eth.Contract(parsedAbi, contractAddress);
    let filteredEvents = [];
    const pastEvents = await myContract.getPastEvents("allEvents", {fromBlock: block, toBlock: block});
    myContract=null;
    pastEvents.forEach((element)=>{
        if(transactionHash==element.transactionHash && element.event){
                const event = {
                    eventName: element.event,
                    eventValues: normalizeEventValues(element.returnValues),
                    eventFrom:contractAddress.toLowerCase(),
                    eventSignature:element.logIndex.toString()
                };
                filteredEvents.push(event);
        }
    })
    return filteredEvents;
}
async function getEventFromErigon(transactionHash,networkData){
  if (networkData.context && networkData.context.hash === transactionHash) {
    return (await networkData.context.receipt()).logs;
  }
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
    return data.result.logs; 
  } catch (err) {
    console.error("Error fetching transaction receipt:", err);
    throw err;
  }
}
/**
 * 
 * @param {*} transactionHash 
 * @param {*} networkData 
 * @param {*} hardhat 
 * @returns 
 */
async function getEventFromHardHat(transactionHash,networkData,hardhat,blockNumber){
    // Use the same provider that Hardhat uses
    const hre = hardhat || require("hardhat");
    await hre.changeNetwork(networkData.networkName, blockNumber)
    // Get the transaction receipt (same as eth_getTransactionReceipt)
    const receipt = await hre.network.provider.send("eth_getTransactionReceipt", [transactionHash]);
    return receipt.logs;
}

/**
 * 
 * @param {*} transactionHash 
 * @param {*} block 
 * @param {*} contractAddress 
 * @param {*} networkData 
 * @param {*} web3 
 * @returns 
 */
async function getEventsFromInternal(transactionHash, block, contractAddress, networkData, web3) {
    if (!contractAddress) return [];
    return getDecodedReceiptEvents(transactionHash, contractAddress, web3, networkData);
}
/**
 * Eventi di una chiamata interna. Per una DELEGATECALL il codice eseguito e' quello di "to",
 * ma i log risultano emessi da "from" (il proxy): si decodificano i log di "from"
 * (getEventsFromInternal risolve le ABI dei delegatecall via trace_transaction).
 * Altrimenti (o se non esce nulla) si usa "to", poi (se fallbackToFrom) "from".
 */
async function getEventsForCall(transactionHash, block, call, networkData, web3, fallbackToFrom = false) {
    if (call.type === "DELEGATECALL" && call.from && call.to) {
        const delegated = await getEventsFromInternal(transactionHash, block, call.from, networkData, web3);
        if (delegated.length > 0) return delegated;
    }
    let events = await getEventsFromInternal(transactionHash, block, call.to, networkData, web3);
    if (events.length == 0 && fallbackToFrom) {
        events = await getEventsFromInternal(transactionHash, block, call.from, networkData, web3);
    }
    return events;
}
/**
 * 
 * @param {*} addressTo 
 * @param {*} apiKey 
 * @param {*} endpoint 
 * @returns 
 */
async function handleAbiFetch(addressTo, apiKey, endpoint, context) {
   
    const callForAbi = context ? null : await axios.get(
        `${endpoint}&module=contract&action=getsourcecode&address=${addressTo}&apikey=${apiKey}`
    );
    const result = context ? await context.source(addressTo) : callForAbi.data.result?.[0] || {};
    const storeAbi = {
        contractName: result.ContractName,
        abi: result.ABI,
        proxy: result.Proxy,
        proxyImplementation: result.Implementation || '',
        contractAddress: addressTo.toLowerCase(),
        compilerVersion: result.CompilerVersion,
        sourceCode: result.SourceCode
    }
    if (context ? parseAbiSafely(storeAbi.abi) : !callForAbi.data.message.includes("NOTOK")) {
        await saveAbi(storeAbi);
        context?.remember(addressTo, storeAbi);
    }
    return storeAbi;
}
/**
 * 
 * @param {*} transactionHash 
 * @param {*} block 
 * @param {*} internalTxs 
 * @param {*} extractionType 
 * @param {*} networkData 
 * @param {*} web3 
 * @returns 
 */
async function iterateInternalForEvent(transactionHash, block, internalTxs, option, networkData, web3) {
    let eventArray = [];
    if (option.internalTransaction == 1) {
        let resultEvents=[];
        await assignEventToInternal(transactionHash, block, internalTxs, networkData, web3, resultEvents);
        if (resultEvents.length > 0) {
            resultEvents.forEach(ele => {
                eventArray.push(ele);
            })
        }

    } else {
        for (const element of internalTxs) {
            let resultEvents = await getEventsForCall(transactionHash, block, element, networkData, web3);
            if (resultEvents.length > 0) {
                resultEvents.forEach(ele => {
                    eventArray.push(ele);
                })

            }
        }
    }
    return eventArray;
}

/**
 * 
 * @param {*} transactionHash 
 * @param {*} block 
 * @param {*} internalTxs 
 * @param {*} networkData 
 * @param {*} web3 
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



function safeCheck(arr, ev) {
  try {
    return checkIfEventIsAlreadyStored(arr, ev);
  } catch {
    console.log("Event to large to check ")
    return false; 
  }
}

function checkIfEventIsAlreadyStored(events, eventToCheck) {
  return events.some(el => deepEqual(el,eventToCheck));
}
function deepEqual(a, b, seen = new WeakMap()) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a == null || b == null) return false;

  if (seen.has(a)) return seen.get(a) === b;
  seen.set(a, b);

  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key], seen)) return false;
  }
  return true;
}

/**
 * Decodes transaction inputs into a structured format.
 *
 * @param {Object} inputDecoded - The decoded input data.
 * @returns {Array} - The decoded inputs.
 */
function decodeInputs(inputDecoded) {
    return inputDecoded.inputs.map((input, i) => {
        const inputName = inputDecoded.names[i]?.toString();
        const value = exactValue(input);
        // Keep the existing public tuple/array representation for log consumers.
        return { inputName, type: inputDecoded.types[i], inputValue: Array.isArray(value) ? value.toString() : value };
    });
}

module.exports={
    parseAbiSafely,
    decodeTransactionInputs,
    resolveProxyInput,
    getEvents,
    iterateInternalForEvent,
    decodeInputs,
    checkIfEventIsAlreadyStored,
    safeCheck,
    getEventFromErigon,
    getEventFromHardHat,
    getEventsFromInternal,
    repairCachedEvents,
    getEventsForCall,
}

