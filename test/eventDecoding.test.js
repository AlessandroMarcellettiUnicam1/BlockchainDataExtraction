const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { compileFunction } = require("node:vm");
const { Web3 } = require("web3");

const web3 = new Web3();
const decoderPath = path.join(__dirname, "../services/decodingUtils/utils.js");
const loadDecoder = compileFunction(readFileSync(decoderPath, "utf8"), ["require", "module", "fetch"], {
    filename: decoderPath
});

const proxy = "0xfa6de2697d59e88ed7fc4dfe5a33dac43565ea41";
const intermediate = "0x48923befe0b63b6611111fbc15e45a5ef8a4224f";
const implementation = "0x669693a42b58e87b9e568ba2c6add607eb298d95";
const historicalImplementation = "0x71ed5fa0fde7b6dd8bc0dc25f7235d477e0faf77";
const transactionHash = "0x3220c11a3cbcc416c22915b6233c6dc93bc99618ad6c25b4a95eb9577389192f";
const blockNumber = 11399118;
const network = { web3Endpoint: "https://rpc.example", endpoint: "https://abi.example?chainid=1", apiKey: "test" };

const approval = {
    type: "event",
    name: "Approval",
    inputs: [
        { name: "src", type: "address", indexed: true },
        { name: "dst", type: "address", indexed: true },
        { name: "amt", type: "uint256", indexed: false }
    ]
};
const wrapperAbi = [{ type: "fallback", stateMutability: "payable" }];
const approvalLog = {
    logIndex: "0x19",
    address: proxy,
    topics: [
        "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
        "0x0000000000000000000000009d31e30003f253563ff108bc60b16fdf2c93abb5",
        "0x0000000000000000000000007a250d5630b4cf539739df2c5dacb4c659f2488d"
    ],
    data: "0x" + "ff".repeat(32)
};
const expectedApproval = {
    eventName: "Approval",
    eventFrom: proxy,
    eventSignature: "25",
    eventValues: {
        src: web3.utils.toChecksumAddress("0x9d31e30003f253563ff108bc60b16fdf2c93abb5"),
        dst: web3.utils.toChecksumAddress("0x7a250d5630b4cf539739df2c5dacb4c659f2488d"),
        amt: (2n ** 256n - 1n).toString()
    }
};

function createDecoder({ cache = {}, explorer = {}, logs = [approvalLog], trace } = {}) {
    const fetched = [];
    const lookedUp = [];
    const dependencies = {
        "../../query/query": {
            async searchAbi({ contractAddress }) {
                lookedUp.push(contractAddress);
                return cache[contractAddress];
            }
        },
        "../../databaseStore": { saveAbi: async () => {} },
        axios: {
            async get(url) {
                const address = new URL(url).searchParams.get("address");
                fetched.push(address);
                return { data: { message: "OK", result: [explorer[address]] } };
            }
        },
        web3: { Web3 },
        hardhat: {},
        "ethereum-input-data-decoder": {}
    };
    const module = { exports: {} };
    loadDecoder((name) => dependencies[name] ?? require(name), module, async (_url, request) => {
        const { method, params } = JSON.parse(request.body);
        assert.deepEqual(params, [transactionHash]);
        if (method === "trace_transaction") {
            return { ok: true, json: async () => ({ result: trace }) };
        }
        assert.equal(method, "eth_getTransactionReceipt");
        return { ok: true, json: async () => ({ result: { logs } }) };
    });
    return { ...module.exports, fetched, lookedUp };
}

test("falls back to the full explorer proxy chain when tracing is unavailable", async () => {
    const { getEvents, getEventsFromInternal, fetched } = createDecoder({
        cache: {
            [proxy]: { abi: JSON.stringify(wrapperAbi), proxy: "1", proxyImplementation: intermediate },
            [intermediate]: { abi: JSON.stringify(wrapperAbi), proxy: "1", proxyImplementation: "" }
        },
        explorer: {
            [intermediate]: { ABI: JSON.stringify(wrapperAbi), Proxy: "1", Implementation: implementation },
            [implementation]: { ABI: JSON.stringify([approval]), Proxy: "0" }
        },
        logs: [approvalLog, { ...approvalLog, address: implementation, logIndex: "0x1a" }]
    });

    assert.deepEqual(await getEvents(transactionHash, blockNumber, proxy, web3, wrapperAbi, network), [expectedApproval]);
    assert.deepEqual(await getEventsFromInternal(transactionHash, blockNumber, proxy, network, web3), [expectedApproval]);
    assert.deepEqual(fetched, [intermediate, implementation, intermediate, implementation]);
});

test("uses the historical DEFI5 implementation and repairs an existing raw event", async () => {
    const rawEvent = { eventName: "undefined", eventFrom: proxy, eventValues: approvalLog.topics };
    const unknown = { ...rawEvent, eventValues: ["0x00"] };
    const { getEvents, getEventsFromInternal, repairCachedEvents, lookedUp } = createDecoder({
        cache: {
            [proxy]: { abi: wrapperAbi, proxy: "1", proxyImplementation: intermediate },
            [historicalImplementation]: { abi: [approval], proxy: "0" }
        },
        trace: [
            { action: { callType: "staticcall", from: proxy, to: intermediate } },
            { action: { callType: "delegatecall", from: proxy, to: historicalImplementation } }
        ]
    });

    assert.deepEqual(await getEvents(transactionHash, blockNumber, proxy, web3, wrapperAbi, network), [expectedApproval]);
    assert.deepEqual(await getEventsFromInternal(transactionHash, blockNumber, proxy, network, web3), [expectedApproval]);
    const { eventSignature, ...storedApproval } = expectedApproval;
    assert.deepEqual(await repairCachedEvents(transactionHash, [rawEvent, unknown], network), [storedApproval, unknown]);
    assert(!lookedUp.includes(intermediate));
});

test("preserves a cached raw event when its address and topics match multiple logs", async () => {
    const events = [{ eventName: "undefined", eventFrom: proxy, eventValues: approvalLog.topics }];
    const { repairCachedEvents } = createDecoder({
        cache: { [proxy]: { abi: [approval], proxy: "0" } },
        logs: [approvalLog, { ...approvalLog, logIndex: "0x1a", data: web3.eth.abi.encodeParameter("uint256", 3) }]
    });

    assert.equal(await repairCachedEvents(transactionHash, events, network), events);
});

test("keeps proxy events and resolves undecoded logs once per log index", async () => {
    const upgraded = { type: "event", name: "Upgraded", inputs: [{ name: "version", type: "uint256" }] };
    const upgradeLog = {
        address: proxy,
        logIndex: "0x18",
        topics: [web3.utils.sha3("Upgraded(uint256)")],
        data: web3.eth.abi.encodeParameter("uint256", 3)
    };
    const { getEvents, fetched } = createDecoder({
        cache: {
            [proxy]: { abi: [upgraded], proxy: "1", proxyImplementation: implementation },
            [implementation]: { abi: [approval, upgraded], proxy: "0" }
        },
        logs: [upgradeLog, approvalLog]
    });

    const events = await getEvents(transactionHash, blockNumber, proxy, web3, [upgraded], network);
    assert.deepEqual(events, [
        { eventName: "Upgraded", eventFrom: proxy, eventSignature: "24", eventValues: { version: 3 } },
        expectedApproval
    ]);
    assert.deepEqual(fetched, []);
});

test("stops resolving an ABI chain when a proxy address repeats", async () => {
    const { getEventsFromInternal, lookedUp } = createDecoder({
        cache: {
            [proxy]: { abi: wrapperAbi, proxy: "1", proxyImplementation: intermediate },
            [intermediate]: { abi: wrapperAbi, proxy: "1", proxyImplementation: proxy }
        }
    });

    assert.deepEqual(await getEventsFromInternal(transactionHash, blockNumber, proxy, network, web3), []);
    assert.deepEqual(lookedUp, [proxy, intermediate]);
});

test("keeps public logs at transaction level and only duplicates them when enabled", async () => {
    const workerPath = path.join(__dirname, "../services/ExtractionModule/workerWithOption.js");
    const loadWorker = compileFunction(`${readFileSync(workerPath, "utf8")}\nreturn getEventForTransaction;`,
        ["require", "module", "process"], { filename: workerPath });
    const internalEvent = { ...expectedApproval, eventFrom: implementation, eventSignature: "26" };
    const { getEvents, getEventFromErigon } = createDecoder({
        cache: { [proxy]: { abi: wrapperAbi, proxy: "1", proxyImplementation: historicalImplementation },
            [historicalImplementation]: { abi: [approval], proxy: "0" } },
        logs: [approvalLog, { ...approvalLog, address: implementation, logIndex: "0x1a" }]
    });
    const decoder = { getEvents, getEventFromErigon, iterateInternalForEvent: async () => [expectedApproval, internalEvent] };
    const dependencies = { dotenv: { config() {} }, "../decodingUtils/utils": decoder };

    for (const duplicateEvents of [false, true]) {
        const getEventForTransaction = loadWorker((name) => dependencies[name] || {}, { exports: {} }, {
            env: { DUPLICATE_EVENTS: String(duplicateEvents) },
            on() {}
        });
        const nestedCall = { events: [expectedApproval, internalEvent] };
        const tx = { transactionHash, events: [], internalTxs: [{ calls: [nestedCall] }] };
        await getEventForTransaction(tx, transactionHash, blockNumber, proxy, web3,
            { contractAbi: wrapperAbi }, { default: 1, internalTransaction: 1 }, network);

        assert.deepEqual(tx.events, duplicateEvents ? [expectedApproval, internalEvent] : [expectedApproval]);
        assert.deepEqual(nestedCall.events, duplicateEvents ? [expectedApproval, internalEvent] : [internalEvent]);
    }
});
