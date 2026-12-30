const assert = require("node:assert/strict");
const { test } = require("node:test");
const http = require("node:http");

const enabled = process.env.ISOLATED_EXTRACTION_TEST === "1";
const hash = i => "0x" + i.toString(16).padStart(64, "0");
const target = "0x" + "ab".repeat(20);
const caller = "0x" + "cd".repeat(20);
const identity = "0x" + "0".repeat(39) + "4";
const block = hash(999);
const abi = JSON.stringify([{ type: "event", name: "Seen", inputs: [] }]);

// Run only in a dedicated container with an empty disposable MongoDB on loopback.
test("RPC -> two persistent workers -> Mongo, cached hits, upgrades and recovery", { skip: !enabled }, async t => {
    const mongoose = require("mongoose");
    const { Web3 } = require("web3");
    const counts = {};
    let start = 1;
    let failPage = false;
    let pageStarts = [];
    let called = 0;
    let storageTarget;
    let unverifiedTarget;
    let repeatCalls = false;
    const topic = Web3.utils.keccak256("Seen()");
    const rootLog = { address: target, topics: [topic], data: "0x", logIndex: "0x1" };
    const tracedRootLog = { ...rootLog, index: rootLog.logIndex, position: "0x2" };
    const trace = [
        { depth: 1, pc: 0, op: "SLOAD", stack: ["0x0"], storage: { "00": "01" } },
        { depth: 1, pc: 1, op: "CALL", stack: ["0","0","0","4","100"], memory: [] },
        { depth: 1, pc: 2, op: "LOG1", stack: [topic, "0", "0"] },
        { depth: 1, pc: 3, op: "STOP", stack: [] }
    ];
    function reply({ id, method, params }) {
        counts[method] = (counts[method] || 0) + 1;
        let result;
        if (method === "trace_filter") {
            assert.equal(params[0].mode, "union");
            const from = Number(params[0].fromBlock);
            pageStarts.push(from);
            if (failPage && from === 10001) return { id, error: { message: "injected page failure" } };
            const indices = [start, start + 1, start + 1, start + 2, start + 3];
            result = indices.map(i => ({ transactionHash: hash(i), blockHash: block }));
        } else if (method === "eth_getTransactionByHash") {
            result = { hash: params[0], from: caller, to: target, blockNumber: "0x1", blockHash: block,
                input: "0x", gas: "0x10000", gasPrice: "0x1", value: "0x0" };
        } else if (method === "eth_getBlockByHash") {
            result = { hash: block, timestamp: "0x655f4897" };
        } else if (method === "eth_getTransactionReceipt") {
            const log = repeatCalls ? { ...rootLog, address: storageTarget } : rootLog;
            result = { transactionHash: params[0], blockHash: block, status: "0x1", gasUsed: "0x5208", logs: [log] };
        } else if (method === "debug_traceTransaction" && params[1].tracer === "callTracer") {
            assert.equal(params[1].tracerConfig.withLog, true);
            called++;
            const call = { type: "STATICCALL", from: target, to: identity, gas: "0x20", gasUsed: "0x1", input: "0x1234" };
            if (repeatCalls) {
                const read = { ...call, to: storageTarget, input: "0x" };
                const write = { ...read, type: "CALL", logs: [{ ...tracedRootLog, address: storageTarget, position: "0x0" }] };
                return { jsonrpc: "2.0", id, result: { calls: [read, read, write] } };
            }
            if (unverifiedTarget) {
                const child = { ...call, to: unverifiedTarget, input: "0x" };
                return { jsonrpc: "2.0", id, result: { calls: [child, child], logs: [tracedRootLog] } };
            }
            result = { logs: [tracedRootLog], calls: storageTarget
                ? [{ ...call, to: storageTarget, type: "CALL", input: "0x" }]
                : [call, call] };
        } else if (method === "debug_traceTransaction" && params[1].enableMemory) {
            result = { structLogs: trace };
        } else throw Error("Unexpected RPC: " + method);
        return { jsonrpc: "2.0", id, result };
    }

    const server = http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        res.setHeader("Content-Type", "application/json");
        if (req.method === "GET") {
            const request = new URL(req.url, "http://localhost");
            if (request.searchParams.get("action") === "txlist") {
                return res.end(JSON.stringify({ result: [{ hash: hash(76), from: caller, to: target,
                    input: "0x", value: "0", timeStamp: "1700745220", blockNumber: "1", gasUsed: "2020" }] }));
            }
            counts.explorer = (counts.explorer || 0) + 1;
            if (unverifiedTarget && request.searchParams.get("address") === unverifiedTarget) {
                return res.end(JSON.stringify({ status: "1", result: [{ ABI: "Contract source code not verified" }] }));
            }
            return res.end(JSON.stringify({ status: "1", result: [{ ABI: abi, ContractName: "Mock", Proxy: "0" }] }));
        }
        const payload = JSON.parse(body);
        res.end(JSON.stringify(Array.isArray(payload) ? payload.map(reply).reverse() : reply(payload)));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => { server.close(); await mongoose.disconnect(); });
    const url = "http://127.0.0.1:" + server.address().port;
    Object.assign(process.env, {
        MONGODB_URL: "mongodb://127.0.0.1:27017", WEB3_ALCHEMY_MAINNET_URL: url,
        ETHERSCAN_MAINNET_ENDPOINT: url + "/?chainid=1", API_KEY_ETHERSCAN: "mock", DEBUG_TRACE: "false",
        DUPLICATE_EVENTS: "false", EXTRACTION_WORKERS: "2", RPC_BATCH_SIZE: "4", EXTRACTION_RESUME: "true"
    });
    await mongoose.connect(process.env.MONGODB_URL + "/Mainnet_DB", { serverSelectionTimeoutMS: 5000 });
    assert.equal((await mongoose.connection.db.listCollections().toArray()).length, 0,
        "Integration tests require an empty disposable database");
    const { getAllTransactions } = require("../services/ExtractionModule/mainWithOption");
    const params = {
        network: "Mainnet", fromBlock: 1, toBlock: 1, contractAddressesFrom: [caller],
        contractAddressesTo: [target, caller], filters: {}, option: { default: 0, internalTransaction: 1 }
    };
    const run = (inMemory = false) => getAllTransactions(null, params, inMemory);
    const results = await run(true);
    assert.deepEqual(results.map(item => item.log.transactionHash), [1,2,3,4].map(hash));
    assert.ok(results.every(item => item.log.gasUsed === 21000));
    assert.equal(counts.eth_getTransactionReceipt, 4);
    assert.equal(counts.debug_traceTransaction, undefined);
    assert.equal(counts.explorer, 1);
    const db = mongoose.connection.db;
    const coll = db.collection("0xaba0xcdc");
    assert.equal(await coll.countDocuments(), 4);
    assert.equal(await db.collection("ExtractionMetrics").countDocuments({ time_workerStartup: 0 }), 2);
    await run();
    assert.equal(counts.eth_getTransactionByHash, 4);
    params.option = { default: 1, internalTransaction: 1, internalStorage: 1 };
    const extended = await run(true);
    assert.equal(called, 4);
    assert.equal(counts.debug_traceTransaction, 4);
    assert.equal(counts.eth_getTransactionReceipt, 8);
    for (const { log, metrics } of extended) {
        assert.equal(log.events[0].eventName, "Seen");
        assert.equal(log.internalTxs[0].activity, "identity");
        assert.equal(log.internalTxs.length, 2);
        assert.equal(metrics.receiptRequests, 1);
        assert.equal(metrics.traceBytes, 0);
        assert.equal(metrics.number_internalTxsVisited, 2);
        assert.equal(metrics.decodedEvents, 1);
    }
    const slot = "0x" + "0".repeat(64);
    const word = "0x" + "0".repeat(62) + "2a";
    trace[0].storage = { [slot]: word };
    trace.unshift({ depth: 1, pc: 99, op: "SSTORE", stack: [word, slot], storage: { [slot]: word } });
    await db.collection("ContractData").updateOne({ contractAddress: target }, { $set: {
        storageLayoutFlag: true,
        fullContractTree: [{ name: "Mock", storage: [{ name: "balance", type: "t_uint256", slot: "0", offset: 0 }] }],
        contractCompiled: JSON.stringify({ contracts: { contract0: { Mock: { storageLayout: { types: {} } } } } })
    } });
    params.option.storageInternalTransactio = 1;
    // Mismatched trace: the worker must not replace the complete extended record with partial data.
    await run();
    assert.equal(await coll.countDocuments({ "extractionCoverage.internalStorage": true }), 0);
    trace.splice(2, 1, ...[1, 2].map(pc => ({
        depth: 1, pc, op: "STATICCALL", stack: ["0","0","0","4","100"], memory: []
    })));
    trace.at(-1).pc = 3;
    const all = await run(true);
    assert.equal(all.length, 4);
    assert.ok(all.every(item => item.metrics.traceBytes > 0));
    for (const { log } of all) {
        assert.equal(log.storageState[0].variableValue, "42");
        assert.equal(log.storageState[0].accessType, "readwrite");
    }
    assert.equal(await coll.countDocuments({ "extractionCoverage.internalStorage": true }), 4);
    assert.equal(await coll.countDocuments(), 4);

    start = 10;
    params.option = { default: 1, internalTransaction: 0, internalStorage: 1 };
    const partial = await run(true);
    assert.equal(partial.length, 4);
    assert.ok(partial.every(item => item.metrics.traceBytes && item.log.internalTxs.length === 2));
    for (const { log } of partial) assert.deepEqual(log.internalTxs.map(call => call.callId), ["0_1", "0_2"]);
    assert.ok(partial.every(item => item.log.storageState[0].variableValue === "42"));
    assert.equal(counts.eth_getTransactionReceipt, 20);
    params.toBlock = 10001;
    failPage = true;
    await assert.rejects(run(), /injected page failure/);
    failPage = false;
    pageStarts = [];
    await run();
    assert.deepEqual(pageStarts, [10001]);
    assert.equal(await db.collection("ExtractionCheckpoints").countDocuments(), 0);

    // All needs structLogs even if only an internal contract has a Solidity layout.
    storageTarget = "0x" + "ef".repeat(20);
    const contracts = db.collection("ContractData");
    const { _id, ...withLayout } = await contracts.findOne({ contractAddress: target });
    await contracts.insertOne({ ...withLayout, contractAddress: storageTarget });
    await contracts.updateOne({ contractAddress: target }, { $set: { storageLayoutFlag: false } });
    start = 25;
    params.toBlock = 1;
    params.option = { default: 1, internalTransaction: 1, internalStorage: 1, storageInternalTransactio: 1 };
    trace.splice(0, trace.length,
        { depth: 1, pc: 0, op: "CALL", stack: ["0","0","0",storageTarget,"100"], memory: [] },
        { depth: 2, pc: 0, op: "SSTORE", stack: [word, slot], storage: { [slot]: word } },
        { depth: 2, pc: 1, op: "STOP", stack: [], storage: { [slot]: word } },
        { depth: 1, pc: 1, op: "STOP", stack: [] });
    const nested = await run(true);
    assert.equal(nested.length, 4);
    for (const { log, metrics } of nested) {
        assert.ok(metrics.traceBytes > 0);
        assert.equal(log.storageState.length, 0);
        const [balance] = log.internalTxs[0].storageState;
        assert.equal(balance.variableName, "balance");
        assert.equal(balance.variableValue, "42");
        assert.equal(balance.accessType, "write");
    }
    assert.equal(await coll.countDocuments({ "internalTxs.storageState.variableName": "balance" }), 4);
    // Compare fresh and cached logs semantically, including the values persisted by Mongoose.
    const countBefore = counts.eth_getTransactionReceipt;
    const cached = await run(true);
    assert.equal(counts.eth_getTransactionReceipt, countBefore);
    for (const [i, log] of cached.entries()) {
        const original = nested[i].log;
        assert.equal(log.transactionHash, original.transactionHash);
        assert.equal(log.status, original.status);
        assert.equal(log.internalTxs[0].callId, original.internalTxs[0].callId);
        assert.deepEqual(log.internalTxs[0].storageState, original.internalTxs[0].storageState);
        assert.deepEqual(log.events.map(e => e.eventName), original.events.map(e => e.eventName));
    }

    // Requests originating in separate child processes share a single negative-cache entry.
    unverifiedTarget = "0x" + "45".repeat(20);
    const before = counts.explorer;
    start = 40;
    params.option.storageInternalTransactio = 0;
    const unknown = await run(true);
    assert.equal(unknown.length, 4);
    assert.equal(counts.explorer - before, 1);
    assert.equal(unknown.reduce((sum, item) => sum + item.metrics.etherscanRequests, 0), 1);
    assert.ok(unknown.every(item => item.metrics.abiCacheHits >= 1));
    assert.equal(await contracts.countDocuments({ contractAddress: unverifiedTarget }), 0);

    // Two reads and a write at the same address. Only the write emits a log.
    start = 50;
    repeatCalls = true;
    trace.splice(0, trace.length,
        ...["STATICCALL", "STATICCALL", "CALL"].map((op, pc) => ({
            depth: 1, pc, op, stack: ["0","0","0",storageTarget,"100"], memory: []
        })),
        { depth: 2, pc: 0, op: "LOG1", stack: [topic, "0", "0"] },
        { depth: 2, pc: 1, op: "STOP", stack: [] },
        { depth: 1, pc: 3, op: "POP", stack: ["0x1"] });
    for (const internalTransaction of [0, 1]) {
        params.option = { default: 1, internalTransaction, internalStorage: 1 };
        const repeated = await run(true);
        assert.equal(repeated.length, 4);
        for (const { log } of repeated) {
            assert.deepEqual(log.events, []);
            assert.deepEqual(log.internalTxs.map(call => call.callId), ["0_1", "0_2", "0_3"]);
            assert.deepEqual(log.internalTxs.map(call => call.events.map(e => e.eventName)), [[], [], ["Seen"]]);
        }
    }
    // A legacy Extended document must survive a less detailed Partial extraction.
    await coll.updateOne({ transactionHash: hash(50) }, { $unset: { extractionCoverage: "" } });
    params.option.internalTransaction = 0;
    await run();
    const richer = await coll.findOne({ transactionHash: hash(50) });
    assert.equal(richer.internalTxs[2].type, "CALL");
    assert.equal(richer.internalTxs[2].events[0].eventName, "Seen");
    repeatCalls = false;

    // A gas filter must use the receipt before dispatch, and pass it on to the worker.
    start = 60;
    params.option = { default: 0 };
    params.filters = { gasUsed: [21000, 21000] };
    const beforeFilter = counts.eth_getTransactionReceipt;
    const filtered = await run(true);
    assert.equal(filtered.length, 4);
    assert.ok(filtered.every(item => item.log.gasUsed === 21000));
    assert.equal(counts.eth_getTransactionReceipt - beforeFilter, 4);
    params.filters = { gasUsed: [65536, 65536] };
    assert.deepEqual(await run(true), []);

    // A pre-fix document must be refreshed once, preserving its id.
    params.filters = {};
    const stale = await coll.findOne({ transactionHash: hash(60) });
    await coll.updateOne({ _id: stale._id }, { $unset: { "extractionCoverage.version": "" }, $set: { gasUsed: 65536 } });
    const beforeRefresh = counts.eth_getTransactionReceipt;
    await run();
    await run();
    assert.equal(counts.eth_getTransactionReceipt - beforeRefresh, 1);
    assert.equal((await coll.findOne({ _id: stale._id })).gasUsed, 21000);

    const legacy = { contractAddress: target, implementationContractAddress: target, network: "Mainnet",
        fromBlock: 1, toBlock: 1, filters: {}, option: { default: 0, internalTransaction: 1 } };
    const [item] = await getAllTransactions(legacy, null, true);
    assert.equal(item.log.transactionHash, hash(76));
    assert.equal(await db.collection(target).countDocuments(), 1);
    legacy.filters = { senders: [target] };
    assert.deepEqual(await getAllTransactions(legacy, null, true), []);
});
