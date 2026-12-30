const axios = require("axios");
const { searchAbi } = require("../query/query");
const { saveAbi } = require("../databaseStore");
const { connectDB } = require("../config/db");
const { getEventsForCall, parseAbiSafely } = require("./decodingUtils/utils");
const { decodeCalldata, decodeSignatures, indexDelegates, delegateTargets } = require("./decodingUtils/calldata");

function ensureHexPrefix(value) {
    const stringValue = String(value ?? "");
    return stringValue.startsWith("0x") ? stringValue : "0x" + stringValue;
}

function addMetric(metrics, key, value) {
    if (!metrics) return;
    metrics[key] = (metrics[key] || 0) + value;
}
/**
 * 
 * @param {*} element 
 * @param {*} web3 
 */
async function handleUnverifiedContract(element, web3, metrics, context) {
    if (!element.input) element.input = ensureHexPrefix(element.inputsCall);
    
    if (element.input === "0x") {
        element.activity = "transfer";
        element.value = element.value || "0x";
    } else {
        await tryMethodSignature(element, web3, metrics, context);
        if (!element.activity) {
            element.activity = element.input?.slice(0, 10) || element.inputsCall?.slice(0, 10);
        }
    }
    
    if (!element.inputs?.length) element.inputsCall = element.input;
    delete element.input;
}

function applyInputs(element, decoded) {
    element.activity = decoded.method;
    element.inputs = decoded.inputs.map((value, i) => ({
        name: decoded.names[i], type: decoded.types[i], value
    }));
}

async function tryMethodSignature(element, web3, metrics, context) {
    const input = element.input || element.inputsCall;
    if (!input || input.length < 10) return false;
    const selector = input.slice(0, 10);
    if (selector === "0x00000000") return false;
    try {
        const start = Date.now();
        const results = context ? await context.signature(selector) : (await axios.get(
            `https://www.4byte.directory/api/v1/signatures/?hex_signature=${selector}`,
            { timeout: 15000 }
        )).data.results;
        addMetric(metrics, "time_4byteLookupInternal", Date.now() - start);
        const decoded = decodeSignatures(input, results);
        if (!decoded) return false;
        applyInputs(element, decoded);
        return true;
    } catch (err) {
        if (context) context.lookupFailed = true;
        console.error(`Error fetching method signature for ${selector}:`, err.message);
        return false;
    }
}

function tryAbi(element, contract, metrics, context) {
    if (!contract?.abi) return false;
    let abi = context?.parsedAbis.get(contract);
    if (abi === undefined) {
        abi = parseAbiSafely(contract.abi);
        context?.parsedAbis.set(contract, abi);
    }
    const start = Date.now();
    const decoded = decodeCalldata(element.input ?? element.inputsCall, abi, context);
    addMetric(metrics, "time_decodeInputsInternal", Date.now() - start);
    if (!decoded) return false;
    element.contractCalledName = contract.contractName;
    applyInputs(element, decoded);
    return true;
}

function trackDelegates(context, calls) {
    if (!context) return;
    context.delegates = indexDelegates(calls);
    // Explorer metadata can miss proxies. Reuse the execution trace for logs
    // even when a delegate calls a library with different calldata.
    context.eventTargets = new Map();
    for (const children of context.delegates.values()) {
        for (const child of children) {
            const from = child.from?.toLowerCase();
            if (!from || child.error) continue;
            if (!context.eventTargets.has(from)) context.eventTargets.set(from, new Set());
            context.eventTargets.get(from).add(child.to.toLowerCase());
        }
    }
    // The recursive decoder removes raw inputs after decoding.
    context.publicTargets = delegateTargets(context.delegates, null, context.publicInput);
}

async function handleAbiFromDb(element, response, web3, metrics, context) {
    if (!element.input) element.inputsCall = ensureHexPrefix(element.inputsCall);
    const input = element.input || element.inputsCall;
    const index = context?.delegates || indexDelegates([element]);
    const targets = delegateTargets(index, element, input);
    if (!targets.length && String(response.proxy) === "1" && response.proxyImplementation) {
        targets.push(response.proxyImplementation.toLowerCase());
    }
    for (const address of targets) {
        const start = Date.now();
        let target = context ? await context.abi(address) : await searchAbi({ contractAddress: address });
        addMetric(metrics, "time_searchAbiInternal", Date.now() - start);
        // A cached wrapper does not imply its implementation is cached.
        // Fetch it before falling back to 4byte for the parent call.
        if (!target && context && context.delegates?.has(element)) {
            try {
                target = await fetchContract(address, null, null, metrics, context);
                if (target?.abi) await saveAbi({ ...target });
                context.remember(address, target);
            } catch {
                context.lookupFailed = true;
            }
        }
        if (tryAbi(element, target, metrics, context)) return;
    }
    if (!tryAbi(element, response, metrics, context)) {
        await handleUnverifiedContract(element, web3, metrics, context);
    }
}

async function fetchContract(address, apiKey, endpoint, metrics, context) {
    const start = Date.now();
    const { data } = context ? { data: { result: [await context.source(address)] } } : await axios.get(
        `${endpoint}&module=contract&action=getsourcecode&address=${address}&apikey=${apiKey}`
    );
    addMetric(metrics, "time_fetchAbiInternal", Date.now() - start);
    if (data.status === "0" || data.message?.includes("NOTOK")) return null;

    const result = Array.isArray(data.result) ? data.result[0] : null;
    return {
        contractAddress: address.toLowerCase(),
        contractName: result?.ContractName,
        abi: parseAbiSafely(result?.ABI),
        proxy: result?.Proxy,
        proxyImplementation: result?.Implementation || "",
        sourceCode: result?.SourceCode,
        compilerVersion: result?.CompilerVersion
    };
}

async function fetchAndDecodeAbi(element, addressTo, apiKey, endpoint, web3, metrics, isErigon, context) {
    // The extraction broker already handles retries and limits across workers.
    const maxAttempts = !context && isErigon ? 3 : 1;
    let contract;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt) {
            const start = Date.now();
            await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
            addMetric(metrics, "time_fetchAbiDelayInternal", Date.now() - start);
        }
        try {
            contract = await fetchContract(addressTo, apiKey, endpoint, metrics, context);
        } catch (error) {
            if (context) context.lookupFailed = true;
        }
        if (contract) break;
    }
    if (!contract) {
        // A transient failure is retried in future jobs, never once per occurrence within this job.
        context?.remember(addressTo, { abi: null });
        console.warn("Explorer ABI lookup failed for", addressTo);
        return handleUnverifiedContract(element, web3, metrics, context);
    }

    const input = element.input || ensureHexPrefix(element.inputsCall);
    const [implementation] = delegateTargets(context?.delegates || indexDelegates([element]), element, input);
    if (String(contract.proxy) === "1" && implementation) {
        const cached = await context?.abi(implementation);
        const target = cached || await fetchContract(implementation, apiKey, endpoint, metrics, context).catch(() => {
            if (context) context.lookupFailed = true;
            return null;
        });
        if (target?.abi) {
            contract.proxyImplementation = implementation;
            if (!cached) await saveAbi({ ...target });
            context?.remember(implementation, target);
        }
    }

    // Cache the contract even when this particular selector is missing.
    if (contract.abi) await saveAbi({ ...contract });
    context?.remember(addressTo, contract);
    await handleAbiFromDb(element, contract, web3, metrics, context);
}

async function decodeCallInput(element, networkData, web3, blockNumber, metrics, isErigon) {
    const { context, networkName, apiKey, endpoint } = networkData;
    const address = element.to.toLowerCase();
    const native = context?.precompile(address, networkName, blockNumber, context.timestamp);
    if (native) {
        element.activity = native;
        element.contractType = "precompile";
        element.inputsCall = element.input ?? element.inputsCall;
        return;
    }
    const start = Date.now();
    const response = context ? await context.abi(address) : await searchAbi({ contractAddress: address });
    addMetric(metrics, "time_searchAbiInternal", Date.now() - start);
    if (response && !(context && String(response.abi).includes("Contract source code not verified"))) {
        return handleAbiFromDb(element, response, web3, metrics, context);
    }
    return fetchAndDecodeAbi(element, address, apiKey, endpoint, web3, metrics, isErigon, context);
}

async function handleAbiFetch(element, addressTo, apiKey, endpoint, web3, metrics) {
    try {
        await fetchAndDecodeAbi(element, addressTo, apiKey, endpoint, web3, metrics, false);
    } catch (err) {
        console.log("handleAbiFetch error for address", addressTo, ":", err.message);
    }
}

/**
 * 
 * @param {*} internalCalls 
 * @param {*} smartContract 
 * @param {*} web3 
 * @param {*} networkData 
 * @returns 
 */
async function decodeInternalTransaction(internalCalls, smartContract, web3, networkData,transactionHash,blockNumber, metrics) {
    trackDelegates(networkData.context, internalCalls);
    if (!smartContract) {
        let seenEvent = new Set();
        await connectDB(networkData.networkName);
        for (const element of internalCalls) {
            element.events=[];
            const addressTo = element.to;
            if (!addressTo) {
                console.warn(`Skipping internal ${element.type || "call"} without destination address`);
                continue;
            }
            await decodeCallInput(element, networkData, web3, blockNumber, metrics, false);
            // Extraction assigns events in receipt order once all calls are known.
            if (networkData.context) continue;
            const timeBeforeInternalEvents = Date.now();
            let eventsOfTheInternal=await getEventsForCall(transactionHash,blockNumber,element,networkData,web3);
            addMetric(metrics, "time_getEventsInternal", Date.now() - timeBeforeInternalEvents);
            eventsOfTheInternal.forEach((event)=>{
                if (!seenEvent.has(event.eventSignature)) {
                    element.events.push(event);
                    seenEvent.add(event.eventSignature)
                }
            })
        }
    } else {
        console.log("smart contract uploaded manually");
    }
    
    return internalCalls;
}

/**
 * 
 * @param {*} internalCalls 
 * @param {*} smartContract 
 * @param {*} networkData 
 * @param {*} web3 
 * @param {*} depth 
 * @param {*} callId 
 */
async function decodeInternalRecursive(internalCalls, smartContract, networkData, web3, depth, callId,transactionHash,blockNumber,seenEvent, simulation = false, metrics) {
    const timeRecursiveStart = Date.now();
    let idDepth = 1;
    
    for (const element of internalCalls) {
        addMetric(metrics, "number_internalTxsVisited", 1);
        element.events=[];
        const addressTo = element.to;
        if (!addressTo) {
            element.callId = callId + "_" + idDepth;
            element.depth = depth;
            idDepth++;

            if (element.calls && element.calls.length > 0) {
                await decodeInternalRecursive(element.calls, smartContract, networkData,
                    web3, depth + 1, element.callId, transactionHash, blockNumber, seenEvent, simulation, metrics);
            }
            continue;
        }

        
        element.callId = callId + "_" + idDepth;
        element.depth = depth;
        element.gas = web3.utils.hexToNumber(element.gas);
        element.gasUsed = web3.utils.hexToNumber(element.gasUsed);
        element.value = element.value ? web3.utils.hexToNumber(element.value) : 0;
        idDepth++;
        
        await decodeCallInput(element, networkData, web3, blockNumber, metrics, true);

        if (!simulation && !networkData.context) {
            const timeBeforeInternalEvents = Date.now();
            let eventInternal=await getEventsForCall(transactionHash,blockNumber,element,networkData,web3,true);
            addMetric(metrics, "time_getEventsInternal", Date.now() - timeBeforeInternalEvents);
            eventInternal.forEach((event)=>{
                if (!seenEvent.has(event.eventSignature)) {
                    element.events.push(event)
                    seenEvent.add(event.eventSignature)
                }
            })
        }
        // Clean up input fields
        if (element.inputs && element.inputs.length > 0) {
            delete element.inputsCall;
            delete element.input;
        } else {
            element.inputsCall = element.input ?? element.inputsCall;
            delete element.input;
        }
        
        // Recursively process nested calls
        if (element.calls && element.calls.length > 0) {
            await decodeInternalRecursive(element.calls, smartContract, networkData, 
                web3, depth + 1, element.callId,transactionHash,blockNumber,seenEvent, simulation, metrics);
        }
    }
    if (depth === 0) addMetric(metrics, "time_decodeInternalRecursive", Date.now() - timeRecursiveStart);
}

/**
 * 
 * @param {*} transactionHash 
 * @param {*} web3Endpoint 
 * @returns 
 */
async function debugInternalTransaction(transactionHash, web3Endpoint, metrics) {
    try {
        const payload = {
            jsonrpc: "2.0",
            method: "debug_traceTransaction",
            params: [
                transactionHash,
                { tracer: "callTracer", tracerConfig: { withLog: true } }
            ],
            id: 1
        };
        
        addMetric(metrics, "rpcRequests", 1);
        const timeBeforeCallTracer = Date.now();
        const response = await axios.post(web3Endpoint, payload, {
            headers: { "Content-Type": "application/json" }, timeout: 300000
        });
        addMetric(metrics, "time_debugInternalCallTracer", Date.now() - timeBeforeCallTracer);
        
        if (!response.data.result) throw new Error(response.data.error?.message || "Missing callTracer result");
        return response.data.result;
    } catch (err) {
        console.error("debugInternalTransaction error:", err.message);
        throw err;
    }
}
/**
 * 
 * @param {*} transactionHash 
 * @param {*} smartContract 
 * @param {*} networkData 
 * @param {*} web3 
 * @returns 
 */
async function newDecodedInternalTransaction(transactionHash, smartContract, networkData, web3,blockNumber, metrics) {
    const timeNewDecodedStart = Date.now();
    //TODO: prendo tempo da qui 
    const trace = await debugInternalTransaction(transactionHash, networkData.web3Endpoint, metrics);
    const internalCalls = trace.calls || [];
    trackDelegates(networkData.context, internalCalls);
    if (networkData.context) networkData.context.callTrace = trace;
    //fino a qui e questo è la debug 
    //Tempo intenral da qui 

    //per la decode degli input stampare il tempo della decode degli input per capire se è possibile omettere il valore
    if (!smartContract && internalCalls) {
        let seenEvent = new Set();
        const timeBeforeConnectDb = Date.now();
        await connectDB(networkData.networkName);
        addMetric(metrics, "time_connectDbInternal", Date.now() - timeBeforeConnectDb);
        await decodeInternalRecursive(internalCalls, smartContract, networkData, web3, 0, "0",transactionHash,blockNumber,seenEvent, false, metrics);
    } else {
        console.log("smart contract uploaded manually");
    }
    //a qui e sono le internal
    addMetric(metrics, "time_newDecodedInternalTransactionDetailed", Date.now() - timeNewDecodedStart);
    return internalCalls;
}

module.exports = { 
    decodeInternalTransaction,      
    newDecodedInternalTransaction,
    handleAbiFetch,
    decodeInternalRecursive,
    handleAbiFromDb
};
