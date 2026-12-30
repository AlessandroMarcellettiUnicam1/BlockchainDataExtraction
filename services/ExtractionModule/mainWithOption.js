require("dotenv").config();
const mongoose = require("mongoose");
const { getCompiledData, getContractCodeEtherscan } = require("../contractUtils/utils");
const { repairCachedEvents, decodeTransactionInputs, resolveProxyInput } = require("../decodingUtils/utils");
const { searchAbi } = require("../../query/query");
const { connectDB } = require("../../config/db");
const { saveExtractionMetrics, saveCompiledContractData, saveAbi } = require("../../databaseStore");
const traceDebug = require("../debugUtils/traceDebug");
const extractionReport = require("./extractionReport");
const { createPool } = require("./workerPool");
const { processBatches } = require("./pipeline");
const { lookup } = require("./providers");
const { coverage, canUpgrade } = require("./coverage");
const { memo, createContext } = require("./transactionContext");
const { getTransactionReceipt } = require("../Erigon/erigonApi");

async function prepareTree(address, params, networkData, metrics, legacy) {
    const { endpoint, apiKey } = networkData;
    let record = await searchAbi({ contractAddress: address });
    if (!record || !record.abi || String(record.abi).includes("Contract source code not verified")) {
        const { result, stats } = await lookup(networkData, "source", address);
        Object.assign(metrics, stats);
        if (result.ABI === "Contract source code not verified") return createRawContractTreeFallback(record);
        record = {
            contractName: result.ContractName, abi: result.ABI, proxy: result.Proxy,
            proxyImplementation: result.Implementation || "", sourceCode: result.SourceCode,
            contractAddress: address, compilerVersion: result.CompilerVersion
        };
        await saveAbi(record);
    }
    if (Array.isArray(record.abi)) record = { ...record, abi: JSON.stringify(record.abi) };
    if (params.option.default == 0) return createRawContractTreeFallback(record);
    return getContractTree(legacy ? params.smartContract : null, address, endpoint, apiKey, record, metrics);
}

async function reuseRecord(db, collection, record, networkData) {
    const { extractionCoverage, __v, ...log } = record;
    if (!log.events?.some(event => event.eventName === "undefined")) return log;
    try {
        const context = createContext(log.transactionHash, { receiptRequests: 0, rpcRequests: 0, time_receipt: 0,
            abiCacheHits: 0, abiCacheMisses: 0 }, searchAbi,
            async (kind, value) => (await lookup(networkData, kind, value)).result,
            () => getTransactionReceipt(log.transactionHash, networkData));
        const events = await repairCachedEvents(log.transactionHash, log.events, { ...networkData, context });
        if (events !== log.events) {
            const result = await db.collection(collection).updateOne(
                { transactionHash: log.transactionHash, events: log.events }, { $set: { events } });
            if (result.matchedCount) log.events = events;
        }
    } catch (error) {
        console.warn("Could not refresh undecoded events for", log.transactionHash, error.message);
    }
    return log;
}

async function getAllTransactions(oldParams, newParams, returnInMemory = false) {
    const network = (oldParams ? oldParams.network : null) || (newParams ? newParams.network : null);
    let networkData={
        web3Endpoint:"",
        apiKey:"",
        endpoint:"",
        networkName:network
    };
    const report = extractionReport.createReport(network);
    const pool = createPool();
    const started = performance.now();
    const trees = new Map();
    const legacy = Boolean(oldParams);
    const params = { ...(oldParams || newParams) };
    params.option = { default: 1, internalStorage: 1, internalTransaction: 1, ...params.option };
    const wanted = coverage(params.option, params.implementationContractAddress);
    const memoryLogs = [];
    let extractionError = null;
    try{
        switch (network) {
        case "Mainnet":
                networkData.web3Endpoint = process.env.WEB3_ALCHEMY_MAINNET_URL
                networkData.apiKey = process.env.API_KEY_ETHERSCAN
                networkData.endpoint = process.env.ETHERSCAN_MAINNET_ENDPOINT
            break
        case "Sepolia":
            networkData.web3Endpoint = process.env.WEB3_ALCHEMY_SEPOLIA_URL
            networkData.apiKey = process.env.API_KEY_ETHERSCAN
            networkData.endpoint = process.env.ETHERSCAN_SEPOLIA_ENDPOINT
            break
        case "Polygon":
            networkData.web3Endpoint = process.env.WEB3_ALCHEMY_POLYGON_URL
            networkData.apiKey = process.env.API_KEY_POLYGONSCAN
            networkData.endpoint = process.env.POLYGONSCAN_MAINNET_ENDPOINT
            break
        case "Amoy":
            networkData.web3Endpoint = process.env.WEB3_ALCHEMY_AMOY_URL
            networkData.apiKey = process.env.API_KEY_POLYGONSCAN
            networkData.endpoint = process.env.POLYGONSCAN_TESTNET_ENDPOINT
            break
        default:

        }

        if (!networkData.web3Endpoint || !networkData.apiKey) {
            throw new Error(`Variabili d'ambiente mancanti per il network ${network}. Controlla il file .env e i percorsi di dotenv.`);
        }
        await connectDB(network);
        const db = mongoose.connection.db;
        // An address may have several historical ABI records. A non-unique index is intentional.
        await db.collection("ContractData").createIndex({ contractAddress: 1 });
        const pipeline = { params, legacy, networkData, db, report, wanted, debug: traceDebug.enabled, inMemory: returnInMemory };

        async function extract({ tx, record, reusable, collection }, run) {
            const start = performance.now();
            const metrics = {};
            try {
                const address = legacy ? params.contractAddress : tx.to;
                if (!address) throw new Error("Missing contract address");
                const functions = params.filters?.functions;
                if (reusable) {
                    if (functions?.length && !functions.includes(record.functionName)) return;
                    const log = await reuseRecord(db, collection, record, networkData);
                    extractionReport.addTransaction(report, tx, extractionReport.STATUS.ALREADY_SAVED, collection);
                    return returnInMemory ? log : undefined;
                }
                const target = (params.implementationContractAddress || address).toLowerCase();
                if (trees.size >= 16 && !trees.has(target)) trees.delete(trees.keys().next().value);
                const tree = await memo(trees, target, () => prepareTree(target, params, networkData, metrics, legacy));
                metrics.time_contractPreparation = performance.now() - start;
                if (functions?.length) {
                    if (tx.input !== "0x" && tree.contractAbi) decodeTransactionInputs(tx, tree.contractAbi);
                    await resolveProxyInput(tx, tree, networkData);
                    const method = tx.input === "0x" ? "Transfer" : tx.inputDecoded?.method || tx.input?.slice(0, 10);
                    if (!functions.includes(method)) return;
                }
                const previous = record ? {
                    revision: record.extractionCoverage?.revision,
                    richer: !canUpgrade(record.extractionCoverage, wanted)
                } : null;
                // Compiled solc output can be several MB. The parent owns the contract cache.
                const { sourceCode, contractCompiled, fullContractTree, ...metadata } = tree;
                const workerTree = (tree.storageLayoutFlag && wanted.publicStorage) || traceDebug.enabled
                    ? { ...metadata, contractCompiled, fullContractTree } : metadata;
                const worker = await run({
                    tx, mainContract: legacy ? params.contractName : tree.contractName, contractTree: workerTree,
                    contractAddress: address, smartContract: params.smartContract, option: params.option,
                    networkData, addressRange: params.contractAddressesTo, returnInMemory,
                    saveOptions: { previous, coverage: wanted, prepared: true }
                });
                extractionReport.addWorkerResult(report, tx, worker.report);
                const total = performance.now() - start;
                const combined = { ...metrics, ...worker.metrics };
                for (const key of ["etherscanRequests", "fourByteRequests", "time_rateLimitWait"]) {
                    combined[key] = (worker.metrics[key] || 0) + (metrics[key] || 0);
                }
                await saveExtractionMetrics({
                    ...combined, transactionHash: tx.hash, blockNumber: Number(tx.blockNumber),
                    time_totalTransactionExtraction: total, time_total: total
                });
                return worker.data;
            } catch (err) {
                extractionReport.addTransaction(report, tx, extractionReport.STATUS.FAILED, collection, [err.message]);
                console.warn("Extraction failed", tx.hash, err.message);
            }
        }

        await processBatches(pipeline, async items => {
            const output = await pool.map(items, extract);
            if (returnInMemory) memoryLogs.push(...output.filter(Boolean));
        });
        return memoryLogs;
    } catch (err) {
        extractionError = err;
        throw err;
    } finally {
        pool.close();
        report.metrics.time_total = performance.now() - started;
        await extractionReport.saveReport(report, extractionError);
    }
}

function createRawContractTreeFallback(queryResult = {}) {
    const abi = typeof queryResult?.abi === "string" && !queryResult.abi.includes("Contract source code not verified")
        ? queryResult.abi
        : "[]";
    return {
        fullContractTree: null,
        storageLayoutFlag: false,
        contractCompiled: null,
        contractAbi: abi,
        sourceCode: queryResult?.sourceCode || "",
        proxy: queryResult?.proxy || "",
        contractName: queryResult?.contractName || "",
        proxyImplementation: queryResult?.proxyImplementation || "",
        compilerVersion: queryResult?.compilerVersion || ""
    };
}

async function getContractTree(smartContract,impl_contract,endpoint,apiKey,queryResult, singleTxPerformance = {}){

    const tStartTotal = performance.now();
    let contractsResult = null
    let contractTree = null;
    if (smartContract) {
        contractsResult = smartContract
    } else {
        try {
            if (queryResult?.fullContractTree && queryResult?.contractCompiled) {
                contractTree = {
                    fullContractTree: queryResult.fullContractTree,
                    storageLayoutFlag: queryResult.storageLayoutFlag,
                    contractCompiled: queryResult.contractCompiled,
                    contractAbi: queryResult.abi,
                    sourceCode: queryResult.sourceCode,
                    proxy: queryResult.proxy,
                    contractName: queryResult.contractName,
                    proxyImplementation: queryResult.proxyImplementation || '',
                    compilerVersion: queryResult.compilerVersion
                };
                singleTxPerformance.time_getContractCodeEtherscan = 0;
                singleTxPerformance.time_getCompiledData = 0;
                const tEndTotalCached = performance.now() - tStartTotal;
                singleTxPerformance.time_getContractTreeTotal = parseFloat(tEndTotalCached.toFixed(3));
                return contractTree;
            }

            console.log(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] Inizio recupero ContractCode`);

            const tStartEtherscan = performance.now();
            contractsResult = await getContractCodeEtherscan(impl_contract, endpoint, apiKey, queryResult);
            const tEndEtherscan = performance.now() - tStartEtherscan;
            singleTxPerformance.time_getContractCodeEtherscan = parseFloat(tEndEtherscan.toFixed(3));

            if (!contractsResult) {
                console.warn(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] ContractCode non recuperato, uso fallback grezzo`, {
                    impl_contract,
                    hasQueryResult: !!queryResult,
                    queryResultContractAddress: queryResult?.contractAddress,
                    queryResultContractName: queryResult?.contractName,
                    queryResultAbiPreview: typeof queryResult?.abi === 'string' ? queryResult.abi.slice(0, 80) : typeof queryResult?.abi,
                    endpointDefined: !!endpoint,
                    apiKeyDefined: !!apiKey
                });
                contractTree = createRawContractTreeFallback(queryResult);
                const tEndTotalFallback = performance.now() - tStartTotal;
                singleTxPerformance.time_getCompiledData = 0;
                singleTxPerformance.time_getContractTreeTotal = parseFloat(tEndTotalFallback.toFixed(3));
                return contractTree;
            }

            console.log(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] ContractCode recuperato`);
            console.log(`compilerVersion: ${contractsResult.compilerVersion}`);
        } catch (err) {
            console.error('getContractCodeEtherscan error: ', err);
            console.warn(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] Errore Etherscan/compilazione, continuo con fallback grezzo`, {
                impl_contract,
                errorMessage: err?.message,
                hasQueryResult: !!queryResult,
                queryResultContractAddress: queryResult?.contractAddress,
                queryResultContractName: queryResult?.contractName,
                queryResultAbiPreview: typeof queryResult?.abi === 'string' ? queryResult.abi.slice(0, 80) : typeof queryResult?.abi,
                endpointDefined: !!endpoint,
                apiKeyDefined: !!apiKey
            });
            contractTree = createRawContractTreeFallback(queryResult);
            singleTxPerformance.time_getCompiledData = 0;
        }
    }

    if (contractsResult) {
        try {
            console.log(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] Inizio recupero CompiledData`);

            const tStartCompile = performance.now();
            contractTree = await getCompiledData(contractsResult.contracts, contractsResult.contractName, contractsResult.compilerVersion);
            const tEndCompile = performance.now() - tStartCompile;
            singleTxPerformance.time_getCompiledData = parseFloat(tEndCompile.toFixed(3));

            if (!contractTree) {
                contractTree = createRawContractTreeFallback(queryResult);
            }
            contractTree.contractAbi=contractsResult.contractAbi;
            contractTree.sourceCode=contractsResult.sourceCode;
            contractTree.proxy=contractsResult.proxy;
            contractTree.contractName=contractsResult.contractName;
            contractTree.proxyImplementation='';
            contractTree.compilerVersion=contractsResult.compilerVersion;
            await saveCompiledContractData(impl_contract, contractTree);
            console.log(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] Fine recupero CompiledData e ContractTree completato`);
        } catch (err) {
            console.error('getCompiledData error: ', err);
            console.warn(`[${new Date().toISOString()}, DEBUG-CONTRACT TREE] Errore compilazione, continuo con fallback grezzo`, {
                impl_contract,
                errorMessage: err?.message
            });
            contractTree = createRawContractTreeFallback(queryResult);
            contractTree.contractAbi = contractsResult.contractAbi || contractTree.contractAbi;
            contractTree.sourceCode = contractsResult.sourceCode || contractTree.sourceCode;
            contractTree.proxy = contractsResult.proxy || contractTree.proxy;
            contractTree.contractName = contractsResult.contractName || contractTree.contractName;
            contractTree.compilerVersion = contractsResult.compilerVersion || contractTree.compilerVersion;
            singleTxPerformance.time_getCompiledData = 0;
        }
    }

    const tEndTotal = performance.now() - tStartTotal;
    singleTxPerformance.time_getContractTreeTotal = parseFloat(tEndTotal.toFixed(3));
    contractsResult = null
    return contractTree;
}

module.exports = { getAllTransactions };
