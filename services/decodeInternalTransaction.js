const axios = require("axios");
const { searchAbi } = require("../query/query");
const { saveAbi } = require("../databaseStore");
const { connectDB } = require("../config/db");
const { getEventsForCall, parseAbiSafely } = require("./decodingUtils/utils");
const InputDataDecoder = require("ethereum-input-data-decoder");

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
async function handleUnverifiedContract(element, web3, metrics) {
    if (!element.input) element.input = ensureHexPrefix(element.inputsCall);
    
    if (element.input === "0x") {
        element.activity = "transfer";
        element.value = element.value || "0x";
    } else {
        await tryMethodSignature(element, web3, metrics);
        if (!element.activity) {
            element.activity = element.input?.slice(0, 10) || element.inputsCall?.slice(0, 10);
        }
    }
    
    if (!element.inputs?.length) element.inputsCall = element.input;
    delete element.input;
}

/**
 * 
 * @param {*} element 
 * @param {*} web3 
 * @returns 
 */
async function tryMethodSignature(element, web3, metrics) {
    // 1. Unify the input source to prevent TypeErrors later
    const rawInput = element.input || element.inputsCall;
    
    // Ignore empty inputs or standard ETH transfers
    if (!rawInput || rawInput === "0x") {
        return false; 
    }

    const methodSignature = rawInput.slice(0, 10);
    
    if (methodSignature === "0x00000000") {
        element.activity = "Transfer*";
        element.inputs = rawInput;
        return false;
    }

    try {
        const timeBeforeFourByte = Date.now();
        const response = await axios.get(
            `https://www.4byte.directory/api/v1/signatures/?hex_signature=${methodSignature}`
        );
        addMetric(metrics, "time_4byteLookupInternal", Date.now() - timeBeforeFourByte);
        
        const results = response.data.results;

        if (results && results.length > 0) {
            // 2. Loop through ALL results. If there's a collision, try decoding 
            // them one by one until one succeeds without throwing an error.
            for (let result of results) {
                const textSignature = result.text_signature;
                
                // Split safely: "transfer(address,uint256)" -> ["transfer", "address,uint256)"]
                const [activity, paramsString] = textSignature.split('(');
                element.activity = activity;
                
                // 3. Handle zero-parameter functions safely
                const rawParams = paramsString.slice(0, -1);
                const valueTypes = rawParams ? rawParams.split(',') : [];
                
                try {
                    let tempResult = [];
                    
                    if (valueTypes.length > 0) {
                        const valueDecoded = web3.eth.abi.decodeParameters(
                            valueTypes,
                            rawInput.slice(10) // Use unified rawInput safely
                        );
                        
                        // Iterate safely using the length of expected types
                        for (let i = 0; i < valueTypes.length; i++) {
                            tempResult.push({
                                value: valueDecoded[i],
                                name: valueTypes[i],
                                type: valueTypes[i]
                            });
                        }
                    }
                    
                    element.inputs = tempResult;
                    return true; // Decoding successful, exit function
                    
                } catch (err) {
                    // Decoding failed (likely a signature collision mismatch).
                    // Continue to the next result in the loop.
                    continue; 
                }
            }
            
            // Fallback if ALL decoding attempts failed but signatures were found
            if (!element.inputs || element.inputs.length === 0) {
                element.inputs = rawInput;
                return true;
            }
        }
    } catch (err) {
        console.error(`Error fetching method signature for ${methodSignature}:`, err.message);
    }
    
    return false;
}

/**
 * 
 * @param {*} element 
 * @param {*} abi 
 * @param {*} web3 
 * @param {*} contractName 
 */
function decodeInputs(element, abi, web3, contractName) {
    const decoder = new InputDataDecoder(abi);
    const inputData = element.input?element.input:element.inputsCall;
    const tempResult = decoder.decodeData(inputData);

    // Convert gas values if needed
    if (element.gas != null && isNaN(Number(element.gas))) {
        element.gas = web3.utils.hexToNumber(element.gas);
    }
    if (element.gasUsed && isNaN(Number(element.gasUsed))) {
        element.gasUsed = web3.utils.hexToNumber(element.gasUsed);
    }
    
    element.activity = tempResult.method;
    element.contractCalledName = contractName;
    element.inputs = tempResult.inputs.map((input, i) => {
        let value = input;
        if (input?._isBigNumber) {
            const number = web3.utils.hexToNumber(input._hex);
            value = typeof number === "bigint" ? number.toString() : number;
        }
        return {
            name: tempResult.names[i],
            type: tempResult.types[i],
            value: value,
        };
    });
}

async function decodeWithAbi(element, contract, web3, metrics) {
    if (!element.input) element.inputsCall = ensureHexPrefix(element.inputsCall);
    if (contract?.abi) {
        const start = Date.now();
        decodeInputs(element, contract.abi, web3, contract.contractName);
        addMetric(metrics, "time_decodeInputsInternal", Date.now() - start);
    }
    if (!element.activity) {
        await handleUnverifiedContract(element, web3, metrics);
    }
}

async function handleAbiFromDb(element, response, web3, metrics) {
    let contract = response;
    if (String(response.proxy) === "1" && response.proxyImplementation) {
        const start = Date.now();
        contract = await searchAbi({ contractAddress: response.proxyImplementation.toLowerCase() });
        addMetric(metrics, "time_searchAbiInternal", Date.now() - start);
    }
    await decodeWithAbi(element, {
        abi: parseAbiSafely(contract?.abi),
        contractName: contract?.contractName
    }, web3, metrics);
}

async function fetchContract(address, apiKey, endpoint, metrics) {
    const start = Date.now();
    const { data } = await axios.get(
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
        proxyImplementation: "",
        sourceCode: result?.SourceCode,
        compilerVersion: result?.CompilerVersion
    };
}

async function fetchAndDecodeAbi(element, addressTo, apiKey, endpoint, web3, metrics, isErigon) {
    // A persistent explorer error must not stall every subsequent internal call.
    const maxAttempts = isErigon ? 3 : 1;
    let contract;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const start = Date.now();
        await new Promise(resolve => setTimeout(resolve, 5000));
        addMetric(metrics, "time_fetchAbiDelayInternal", Date.now() - start);
        contract = await fetchContract(addressTo, apiKey, endpoint, metrics);
        if (contract) break;
    }
    if (!contract) {
        console.warn("Explorer ABI lookup failed for", addressTo);
        return handleUnverifiedContract(element, web3, metrics);
    }

    const next = isErigon ? element.calls?.[0] : element.possibleImplementation;
    const input = element.input || ensureHexPrefix(element.inputsCall);
    let target = contract;
    if (String(contract.proxy) === "1" && next?.type === "DELEGATECALL" && next.to &&
        next.from === element.to && next.input === input) {
        target = await fetchContract(next.to, apiKey, endpoint, metrics);
        if (target?.abi) {
            contract.proxyImplementation = target.contractAddress;
            await saveAbi({ ...target });
        }
    }

    // Cache the contract even when this particular selector is missing.
    // saveAbi serializes its argument in place, so keep the decoder's array separate.
    if (contract.abi) await saveAbi({ ...contract });
    await decodeWithAbi(element, target, web3, metrics);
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
            const query = { contractAddress: addressTo.toLowerCase() };
            const timeBeforeSearchAbi = Date.now();
            const response = await searchAbi(query);
            addMetric(metrics, "time_searchAbiInternal", Date.now() - timeBeforeSearchAbi);
            if (!response) {
                await handleAbiFetch(element, addressTo, networkData.apiKey, 
                    networkData.endpoint, web3, metrics);
            } else {
                await handleAbiFromDb(element, response, web3, metrics);
            }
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
        const query = { contractAddress: addressTo.toLowerCase() };
        
        element.callId = callId + "_" + idDepth;
        element.depth = depth;
        element.gas = web3.utils.hexToNumber(element.gas);
        element.gasUsed = web3.utils.hexToNumber(element.gasUsed);
        element.value = element.value ? web3.utils.hexToNumber(element.value) : 0;
        idDepth++;
        
        const timeBeforeSearchAbi = Date.now();
        const response = await searchAbi(query);
        addMetric(metrics, "time_searchAbiInternal", Date.now() - timeBeforeSearchAbi);
        
        if (!response) {
            await fetchAndDecodeAbi(element, addressTo, networkData.apiKey,
                networkData.endpoint, web3, metrics, true);
        } else {
            await handleAbiFromDb(element, response, web3, metrics);
        }

        if (!simulation) {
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
    addMetric(metrics, "time_decodeInternalRecursive", Date.now() - timeRecursiveStart);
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
                { tracer: "callTracer" }
            ],
            id: 1
        };
        
        const timeBeforeCallTracer = Date.now();
        const response = await axios.post(web3Endpoint, payload, {
            headers: { "Content-Type": "application/json" }
        });
        addMetric(metrics, "time_debugInternalCallTracer", Date.now() - timeBeforeCallTracer);
        
        return response.data.result.calls || [];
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
    const internalCalls = await debugInternalTransaction(transactionHash, networkData.web3Endpoint, metrics);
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
