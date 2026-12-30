const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Interface } = require("ethers");
const { decodeCalldata, decodeSignatures, indexDelegates, delegateTargets } = require("../services/decodingUtils/calldata");
const { recordStorageAccess, stackWord } = require("../services/ExtractionModule/storageFrames");
const { canReuse, coverage } = require("../services/ExtractionModule/coverage");

const iface = new Interface(["function submit((uint256 amount, int256 offset)[] rows, uint64 limit)"]);
const input = iface.encodeFunctionData("submit", [[[2n ** 256n - 1n, -(2n ** 63n)]], 9]);

test("calldata preserves integers inside tuples and only indexes functions", () => {
    const abi = JSON.parse(iface.formatJson());
    const context = { decoders: new Map() };
    const expected = [[[(2n ** 256n - 1n).toString(), (-(2n ** 63n)).toString()]], 9];
    const decoded = decodeCalldata(input, abi, context);
    assert.deepEqual(decoded.inputs, expected);
    assert.deepEqual(decoded.names, [["rows", ["amount", "offset"]], "limit"]);
    assert.deepEqual(decodeCalldata(input.slice(2), abi, context), decoded);
    assert.equal(context.decoders.size, 1);
    assert.equal(decodeCalldata(input, [{ type: "constructor", inputs: [{ name: "admin", type: "address" }] }]), null);
});

test("signature directory must match the selector and the entire ABI encoding", () => {
    const signature = { text_signature: "submit((uint256,int256)[],uint64)" };
    const directory = [{ text_signature: "different(uint256)" }, signature, signature];
    assert.equal(decodeSignatures(input, directory).method, "submit");
    assert.equal(decodeSignatures(input + "00".repeat(32), directory), null);
    assert.equal(decodeSignatures(input, directory.slice(0, 1)), null);
});

test("nested and flat traces resolve the same delegate path, excluding unrelated siblings", () => {
    const call = (to, data = input) => ({ type: "DELEGATECALL", input: data, to });
    const nested = [{ ...call("proxy"), calls: [call("implementation"), call("library", "0x00000000")] }];
    const flat = [
        { callType: "DELEGATECALL", callId: "0_1", inputsCall: input.slice(2), to: "proxy" },
        { callType: "DELEGATECALL", callId: "0_1_1", inputsCall: input, to: "implementation" },
        { callType: "CALL", callId: "0_2", inputsCall: input, to: "other" }
    ];
    for (const calls of [nested, flat]) {
        const index = indexDelegates(calls);
        assert.deepEqual(delegateTargets(index, null, input), ["implementation", "proxy"]);
        assert.deepEqual(delegateTargets(index, calls[0], input), ["implementation"]);
    }
    assert.deepEqual(delegateTargets(indexDelegates([call("a"), call("b")]), null, input), []);
});

test("storage belongs to the executing frame and uses the SSTORE operand", () => {
    const frame = { readSlots: new Set(), writtenSlots: new Set(), functionStorage: {} };
    const slot = stackWord("1");
    const storage = { [slot]: stackWord("4"), [stackWord("2")]: stackWord("9") };
    recordStorageAccess(frame, { op: "SLOAD", depth: 2, stack: ["0x1"], storage });
    assert.deepEqual(frame.functionStorage, { [slot]: stackWord("4") });
    recordStorageAccess(frame, { op: "SSTORE", depth: 2, stack: ["0xa", "0x1"], storage });
    recordStorageAccess(frame, { op: "STOP", depth: 2, storage });
    assert.deepEqual(frame.functionStorage, { [slot]: stackWord("a") });
    assert.deepEqual([...frame.readSlots], [slot]);
    assert.deepEqual([...frame.writtenSlots], [slot]);
    recordStorageAccess(frame, { op: "SLOAD", depth: 2, stack: ["3"] }, { depth: 2, stack: ["0xf"] });
    assert.equal(frame.functionStorage[stackWord("3")], stackWord("f"));
});

test("pre-fix coverage cannot skip a new extraction", () => {
    const current = coverage({ default: 1, internalTransaction: 1, storageInternalTransactio: 1 });
    assert.equal(canReuse({ extractionCoverage: { ...current, version: 2 } }, current), false);
    assert.equal(canReuse({ extractionCoverage: current }, current), true);
});
