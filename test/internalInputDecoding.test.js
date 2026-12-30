const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { compileFunction } = require("node:vm");
const { Web3 } = require("web3");

const web3 = new Web3();
const address = "0xf849de01b080adc3a814fabe1e2087475cf2e354";
const proxy = "0x" + "12".repeat(20);
const network = { endpoint: "https://explorer.example/?chainid=1", apiKey: "test" };
const abi = [
    { type: "function", name: "delegateType", inputs: [] },
    { type: "function", name: "executeSell", inputs: [
        { name: "seller", type: "address" },
        { name: "buyer", type: "address" },
        { name: "data", type: "bytes" }
    ] }
];
const sell = web3.eth.abi.encodeFunctionCall(abi[1], [proxy, address, "0xabcd"]);
const delegate = { ContractName: "ERC721Delegate", ABI: JSON.stringify(abi), Proxy: "0" };

function loadModule(path, dependencies) {
    const filename = require.resolve(path);
    const load = compileFunction(readFileSync(filename, "utf8"), ["require", "module", "setTimeout"], { filename });
    const module = { exports: {} };
    const localRequire = require("node:module").createRequire(filename);
    load(name => dependencies[name] ?? localRequire(name), module, callback => callback());
    return module.exports;
}

function createDecoder(explorer = { [address]: delegate }) {
    const cache = new Map();
    const requests = [];
    const signatures = [];
    const utils = loadModule("../services/decodingUtils/utils", {
        "../../databaseStore": {}, "../../query/query": {}, hardhat: {}
    });
    const decoder = loadModule("../services/decodeInternalTransaction", {
        "./decodingUtils/utils": { ...utils, getEventsForCall: async () => [] },
        "../config/db": { connectDB: async () => {} },
        "../query/query": { searchAbi: async ({ contractAddress }) => cache.get(contractAddress) },
        "../databaseStore": {
            async saveAbi(record) {
                // Mirror the production store, including the in-place conversion.
                if (Array.isArray(record.abi)) record.abi = JSON.stringify(record.abi);
                cache.set(record.contractAddress, record);
            }
        },
        axios: {
            async get(url) {
                const params = new URL(url).searchParams;
                if (params.has("hex_signature")) {
                    signatures.push(params.get("hex_signature"));
                    return { data: { results: [] } };
                }
                const target = params.get("address");
                requests.push(target);
                if (!explorer[target]) return { data: { status: "0", message: "NOTOK" } };
                return { data: { message: "OK", result: [explorer[target]] } };
            }
        }
    });
    const recursive = calls => decoder.decodeInternalRecursive(calls, null, network, web3, 0, "0", null, null, new Set());
    return { ...decoder, recursive, requests, signatures, cache };
}

function call(input, to = address) {
    return { to, input, gas: "0x10000", gasUsed: "0x100" };
}

function assertSell(element) {
    assert.equal(element.contractCalledName, delegate.ContractName);
    assert.equal(element.activity, "executeSell");
    assert.deepEqual(element.inputs.map(i => i.name), ["seller", "buyer", "data"]);
    assert.equal(element.inputs[0].value, proxy.slice(2));
    assert.equal(element.inputs[2].value, "0xabcd");
}

test("Erigon decodes explorer JSON once and reuses the ABI for subsequent calls", async () => {
    const { recursive, requests, signatures } = createDecoder();
    const calls = [call(sell), call("0x2c436e5b"), call(sell)];
    await recursive(calls);
    assertSell(calls[0]);
    assert.equal(calls[1].activity, "delegateType");
    assertSell(calls[2]);
    assert.deepEqual(requests, [address]);
    assert.deepEqual(signatures, []);
});

test("standard calls accept array ABIs from the explorer and cache even on a selector miss", async () => {
    const { decodeInternalTransaction, requests, signatures } = createDecoder({ [address]: { ...delegate, ABI: abi } });
    const calls = [{ to: address, inputsCall: "deadbeef" }, { to: address, inputsCall: sell.slice(2) }];
    await decodeInternalTransaction(calls, null, web3, network);
    assert.deepEqual(requests, [address]);
    assert.deepEqual(signatures, ["0xdeadbeef"]);
    assertSell(calls[1]);
});

test("a proxy and its implementation are cached separately and decode with the implementation ABI", async () => {
    const { recursive, cache, requests, signatures } = createDecoder({
        [proxy]: { ContractName: "Proxy", ABI: '[{"type":"fallback"}]', Proxy: "1" },
        [address]: delegate
    });
    const child = { ...call(sell), type: "DELEGATECALL", from: proxy };
    const calls = [{ ...call(sell, proxy), calls: [child] }, call(sell, proxy)];
    await recursive(calls);
    assert.equal(cache.get(proxy).proxyImplementation, address);
    assert.deepEqual(requests, [proxy, address]);
    assert.deepEqual(signatures, []);
    for (const element of [...calls, child]) assertSell(element);
});

test("a cached proxy can fetch a missing implementation before decoding the parent", async () => {
    const { handleAbiFromDb, cache, signatures } = createDecoder();
    const parent = call(sell, proxy);
    const child = { ...call(sell), type: "DELEGATECALL", from: proxy };
    const context = {
        delegates: new Map([[parent, [child]]]),
        parsedAbis: new WeakMap(),
        decoders: new Map(),
        abi: async key => cache.get(key),
        source: async key => {
            assert.equal(key, address);
            return delegate;
        },
        remember: (key, value) => cache.set(key, value)
    };
    await handleAbiFromDb(parent, { abi: [{ type: 'fallback' }], proxy: "1" }, web3, {}, context);
    assertSell(parent);
    assert.ok(cache.has(address));
    assert.deepEqual(signatures, []);
});

test("empty, malformed and unverified ABIs fall back without being cached", async () => {
    for (const ABI of [undefined, "[]", [], "not JSON", "{}", "[null]", "Contract source code not verified"]) {
        const { recursive, cache, signatures } = createDecoder({ [address]: { ...delegate, ABI } });
        const element = call("0xdeadbeef");
        await recursive([element]);
        assert.equal(cache.size, 0);
        assert.deepEqual(signatures, ["0xdeadbeef"]);
        assert.equal(element.inputsCall, "0xdeadbeef");
    }
});

test("cached ABI arrays decode directly and malformed cache records do not interrupt extraction", async () => {
    const { recursive, cache, signatures, requests } = createDecoder();
    cache.set(address, { contractName: delegate.ContractName, abi });
    cache.set(proxy, { abi: "{" });
    const calls = [call("0x", proxy), call(sell)];
    await recursive(calls);
    assert.equal(calls[0].activity, "transfer");
    assertSell(calls[1]);
    assert.deepEqual(requests, []);
    assert.deepEqual(signatures, []);
});

test("persistent explorer errors fall back and let the next Erigon call proceed", async () => {
    const { recursive, cache, requests, signatures } = createDecoder();
    const calls = [call("0xdeadbeef", proxy), call(sell)];
    await recursive(calls);
    assert.deepEqual(requests, [proxy, proxy, proxy, address]);
    assert.deepEqual(signatures, ["0xdeadbeef"]);
    assert.equal(cache.has(proxy), false);
    assertSell(calls[1]);
});

test("large integer arguments retain every digit when decoded from an explorer ABI", async () => {
    const method = { type: "function", name: "deposit", inputs: [{ name: "amount", type: "uint256" }] };
    const amount = (2n ** 200n + 1n).toString();
    const { recursive } = createDecoder({ [address]: { ...delegate, ABI: JSON.stringify([method]) } });
    const element = call(web3.eth.abi.encodeFunctionCall(method, [amount]));
    await recursive([element]);
    assert.equal(element.inputs[0].value, amount);
});
