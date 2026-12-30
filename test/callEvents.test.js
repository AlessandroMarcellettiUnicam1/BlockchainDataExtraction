const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createPartialCalls, tracerLogOwners } = require("../services/ExtractionModule/callEvents");
const { receiptGasUsed } = require("../services/Erigon/erigonApi");
const { coverage, canReuse } = require("../services/ExtractionModule/coverage");

const address = "0x" + "ab".repeat(20);
const log = { address, topics: ["0xabc"], data: "0x12" };
const logs = ["0xd7", "0xd8", "0xd9"].map(logIndex => ({ ...log, logIndex }));

function partial(steps) {
    const trace = steps.map(([depth, op, success]) => ({
        op, depth,
        stack: op.startsWith("LOG") ? ["abc", "abc", "abc", "abc", "0", "0"] :
            success == null ? ["0", "0", "0", address.slice(2), "100"] : [success]
    }));
    const tracker = createPartialCalls();
    trace.forEach((step, i) => tracker.observe(step, trace[i + 1]));
    return tracker;
}

test("Partial resumes the parent counter after nested calls and counts calls without code", () => {
    const { internalCalls, ownersFor } = partial([
        [1, "STATICCALL"], [1, "CALL"], [2, "DELEGATECALL"], [3, "LOG1"], [3, "RETURN"],
        [2, "POP", "0x1"], [2, "CALL"], [2, "STOP"], [1, "POP", "1"],
        [1, "CALL"], [2, "CALL"], [2, "LOG1"], [2, "RETURN"], [1, "POP", "1"], [1, "LOG1"]
    ]);
    assert.deepEqual(internalCalls.map(call => call.callId), ["0_1", "0_2", "0_2_1", "0_2_2", "0_3", "0_3_1"]);
    assert.equal(internalCalls[2].from, address);
    assert.deepEqual(ownersFor(logs).map(call => call?.callId), ["0_2_1", "0_3", undefined]);
    assert.equal(ownersFor([{ ...log, address: "0xff" }, log, log]), null);
    assert.equal(ownersFor([log, { ...log, topics: ["0xdef"] }, log]), null);
});

test("Partial discards logs of reverted subtrees and exceptional returns", () => {
    const { ownersFor } = partial([
        [1, "LOG0"], [1, "CALL"], [2, "CALL"], [3, "LOG1"], [3, "STOP"],
        [2, "POP", "1"], [2, "REVERT"], [1, "POP", "0"],
        [1, "CALL"], [2, "LOG1"], [2, "SSTORE"], [1, "POP", "0x00"],
        [1, "CALL"], [2, "LOG4"], [2, "STOP"], [1, "POP", "1"]
    ]);
    const owners = ownersFor([{ ...log, topics: [] }, { ...log, topics: Array(4).fill("0xabc") }]);
    assert.deepEqual(owners.map(call => call?.callId), [undefined, "0_3"]);
});

test("Erigon block log indices distinguish identical events at the same address", () => {
    const first = { type: "STATICCALL", to: address };
    const second = { type: "CALL", to: address, logs: [{ ...log, index: "0xd8" }] };
    const third = { type: "CALL", to: address, logs: [{ ...log, index: "0xd7" }] };
    const root = { calls: [first, second, third], logs: [{ ...log, index: "0xd9" }] };
    const owners = tracerLogOwners(root, logs);
    assert.equal(owners[0], third);
    assert.equal(owners[1], second);
    assert.equal(owners[2], undefined);
    assert.equal("logs" in second, false);
});

test("position-only tracers interleave parent and delegate logs and skip failed subtrees", () => {
    const delegate = { type: "DELEGATECALL", logs: [log] };
    const root = {
        logs: [{ ...log, position: 0 }, { ...log, position: "0x1" }],
        calls: [delegate, { error: "execution reverted", calls: [{ logs: [log] }] }]
    };
    assert.deepEqual(tracerLogOwners(root, logs), [undefined, delegate, undefined]);
});

test("unmatched or conflicting trace logs never fall back to the first address match", () => {
    assert.equal(tracerLogOwners({ calls: [{ to: address }] }, logs), null);
    assert.equal(tracerLogOwners({ logs: [{ ...log, data: "0xff" }] }, logs.slice(0, 1)), null);
    const entry = { ...log, index: "0xd7" };
    assert.equal(tracerLogOwners({ logs: [entry, entry] }, logs.slice(0, 2)), null);
});

test("gas requires a consistent receipt and stale cached documents are reprocessed", () => {
    const receipt = { gasUsed: "0x5208", blockHash: "block", transactionHash: "tx" };
    assert.equal(receiptGasUsed(receipt, "tx", "block"), 21000);
    assert.throws(() => receiptGasUsed({ gas: 65536 }, "tx"));
    assert.throws(() => receiptGasUsed(receipt, "wrong", "block"));
    assert.throws(() => receiptGasUsed(receipt, "tx", "other"));
    const wanted = coverage({ default: 0 });
    const { version, ...legacy } = wanted;
    assert.equal(canReuse({ events: [] }, wanted), false);
    assert.equal(canReuse({ extractionCoverage: legacy }, wanted), false);
    assert.equal(canReuse({ extractionCoverage: wanted }, wanted), true);
});
