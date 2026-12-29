const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createContext, precompile } = require("../services/ExtractionModule/transactionContext");
const { createBroker } = require("../services/ExtractionModule/providers");
const { prepareStack, memorySlice, processFrames } = require("../services/ExtractionModule/storageFrames");
const { coverage, canReuse, canUpgrade, needsTrace, collectionFor } = require("../services/ExtractionModule/coverage");
const { rpcBatch } = require("../services/Erigon/erigonApi");
const { createPool } = require("../services/ExtractionModule/workerPool");
const { EventEmitter } = require("node:events");

test("one receipt, filtered emitter logs, isolated ABI variants and no cross-transaction state", async () => {
    let calls = 0, decodes = 0, lookups = 0;
    const logs = [{ address: "0xAA", logIndex: 1 }, { address: "0xbb", logIndex: 2 }];
    const context = hash => createContext(hash, { receiptRequests: 0, rpcRequests: 0, time_receipt: 0, abiCacheHits: 0, abiCacheMisses: 0 },
        async () => { lookups++; return { abi: [] }; }, async () => {}, async () => { calls++; return { logs }; });
    const ctx = context("a");
    const decode = async list => { decodes++; return list.map(log => log.logIndex); };
    const repeated = Array.from({ length: 200 }, () => ctx.events("0xaa", null, decode));
    assert.deepEqual((await Promise.all(repeated))[0], [1]);
    assert.deepEqual(await ctx.events("0xAA", [{ type: "event" }], decode), [1]);
    assert.deepEqual(await ctx.events("0xcc", null, decode), []);
    await Promise.all([ctx.abi("0xAA"), ctx.abi("0xaa")]);
    assert.equal(lookups, 1);
    assert.equal(calls, 1);
    assert.equal(decodes, 2);
    await context("b").events("0xaa", null, decode);
    assert.equal(calls, 2);
});

test("rejected receipt is retriable and no empty result is cached", async () => {
    let n = 0;
    const ctx = createContext("a", {}, null, null, async () => n++ ? { logs: [] } : null);
    await assert.rejects(ctx.receipt(), /Missing receipt/);
    assert.deepEqual(await ctx.receipt(), { logs: [] });
});

test("provider deduplicates requests, scopes negatives, retries errors and caches signature candidates", async () => {
    let now = 0, requests = 0;
    const network = { apiKey: "test", endpoint: "mock", networkName: "Mainnet" };
    const fetch = async (url, { params }) => {
        requests++;
        if (params.hex_signature) return { data: { results: ["a", "b"] } };
        if (params.address === "error") throw Error("offline");
        return { data: { status: "1", result: [{ ABI: "Contract source code not verified" }] } };
    };
    const lookup = createBroker(fetch, async ms => { now += ms; }, () => now);
    const first = await Promise.all([lookup(network, "source", "a"), lookup(network, "source", "a")]);
    assert.equal(first[0].stats.time_rateLimitWait, 0);
    await lookup(network, "source", "a");
    assert.equal(requests, 1);
    await lookup({ ...network, networkName: "Sepolia" }, "source", "a");
    assert.ok(now > 0);
    now += 1e10;
    await lookup(network, "source", "a");
    assert.equal(requests, 3);
    await assert.rejects(lookup(network, "source", "error"));
    await assert.rejects(lookup(network, "source", "error"));
    assert.equal(requests, 9);
    await lookup(network, "signature", "sig");
    assert.deepEqual((await lookup(network, "signature", "sig")).result, ["a", "b"]);
    assert.equal(requests, 10);
});

test("lookup guards preserve storage, debug, proxies and partial coverage", () => {
    const extended = { default: 1, internalTransaction: 1, internalStorage: 1 };
    const all = { ...extended, storageInternalTransactio: 1 };
    assert.equal(needsTrace(extended, {}, false), false);
    assert.equal(needsTrace(extended, {}, true), true);
    assert.equal(needsTrace(extended, { storageLayoutFlag: true }, false), true);
    assert.equal(needsTrace(all, {}, false), true);
    assert.equal(needsTrace({ ...extended, internalTransaction: 0 }, {}, false), true);
    assert.equal(needsTrace({ default: 0 }, {}, false), false);
    assert.equal(canUpgrade(coverage(all), coverage(extended)), false);
    assert.equal(canUpgrade(coverage(extended), coverage(all)), true);
    assert.equal(canReuse({ extractionCoverage: coverage({ default: 0 }) }, coverage(all)), false);
    assert.equal(canReuse({ extractionCoverage: coverage(all) }, coverage(extended)), true);
    assert.equal(canReuse({ extractionCoverage: coverage(all, "0xa") }, coverage(all, "0xb")), false);
    assert.equal(canReuse({ extractionCoverage: { ...coverage(all), partial: true } }, coverage(all)), false);
    assert.equal(collectionFor("0xABC123", ["0xabc123", "0xDeF567"]), "0xabc0xdef");
    assert.equal(precompile("0x" + "0".repeat(39) + "4", "Mainnet", 1), "identity");
    assert.equal(precompile("0x" + "0".repeat(39) + "9", "Mainnet", 1), undefined);
});

test("slice across 32-byte boundaries, normalize only consumed stack words and retain repeated writes", () => {
    const memory = ["0x" + "ab".repeat(32), "cd".repeat(32)];
    assert.equal(memorySlice(memory, "1f", "03"), "abcdcd");
    const trace = { op: "SLOAD", stack: ["0xff", "0x4"] };
    prepareStack(trace, false);
    assert.equal(trace.stack[0], "0xff");
    assert.equal(trace.stack[1], "4".padStart(64, "0"));
    const trackBuffer = [{ finalKey: "base", hexStorageIndex: "02" }, { finalKey: "x", hexStorageIndex: "ffff" }];
    const frames = { 1: { trackBuffer }, 2: { trackBuffer } };
    const writes = ["a", "x", "b", "x", "x"];
    processFrames(frames, writes);
    assert.deepEqual(writes, ["a", "b", "x"]);
    assert.equal(trackBuffer.length, 2);
    assert.deepEqual(frames[1].finalShaTraces, frames[2].finalShaTraces);
    assert.equal(frames[2].finalShaTraces.at(-1).hexStorageIndex, "02");
});

test("RPC batch restores order and retries only missing members", async () => {
    const calls = [];
    const post = async (_, body) => {
        calls.push(body);
        return { data: Array.isArray(body) ? [{ id: 2, result: 3 }, { id: 0, result: 1 }]
            : { id: body.id, result: 2 } };
    };
    assert.deepEqual(await rpcBatch("url", "method", [[1],[2],[3]], {}, post), [1,2,3]);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].id, 1);
});

test("a failed worker is replaced and high RSS retires workers after the job", async () => {
    let created = 0;
    const launch = () => {
        const child = new EventEmitter();
        created++;
        child.connected = true;
        child.disconnect = () => { child.connected = false; };
        child.send = item => queueMicrotask(() => item.fail ? child.emit("exit", 1) :
            child.emit("message", { status: "done", metrics: { memoryPeakMB: item.rss } }));
        queueMicrotask(() => child.emit("message", { status: "ready" }));
        return child;
    };
    const pool = createPool({ size: 1, maxRss: 100, launch });
    const result = await pool.map([{ fail: true }, { rss: 90 }, { rss: 110 }, { rss: 75 }],
        async (item, run) => (await run(item).catch(() => null))?.status);
    pool.close();
    assert.deepEqual(result, [undefined, "done", "done", "done"]);
    assert.equal(created, 3);
});

test("contract creation reuses the discovery receipt, including status and ordered logs", async () => {
    const metrics = { receiptRequests: 0, rpcRequests: 0, time_receipt: 0 };
    const receipt = { logs: [{ address: "0xaa", logIndex: 5 }], status: "0x1" };
    const ctx = createContext("a", metrics, null, null, () => assert.fail("duplicate receipt"), receipt);
    assert.equal((await ctx.receipt()).status, "0x1");
    assert.deepEqual(await ctx.events("0xaa", null, logs => logs), receipt.logs);
    assert.equal(metrics.rpcRequests, 0);
});

test("precompile activation respects network, block and timestamp", () => {
    const address = "0x" + "0".repeat(39) + "a";
    assert.equal(precompile(address, "Mainnet", 19000000, 1710338134), undefined);
    assert.equal(precompile(address, "Mainnet", 20000000, 1710338135), "pointEvaluation");
    assert.equal(precompile(address, "other", 20000000, 1710338135), undefined);
});
