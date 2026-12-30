const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Web3 } = require("web3");
const { optimizedDecodeValues, resetStorageDecoder } = require("../services/optimizedDecodeValues");

test("reusing a compiled layout keeps member offsets relative across mapping reads", async t => {
    t.after(resetStorageDecoder);
    const web3 = new Web3();
    const word = value => BigInt(value).toString(16).padStart(64, "0");
    const struct = "t_struct(Market)1_storage";
    const type = "t_mapping(t_bytes32," + struct + ")";
    const storage = [{ name: "market", type, slot: "3", offset: 0 }];
    const tree = { 1: { name: "Pool", storage } };
    const storageLayout = {
        storage: [{ ...storage[0], label: "market" }],
        types: {
            [struct]: { members: [
                { label: "assets", slot: "0", offset: 0, type: "t_uint256" },
                { label: "shares", slot: "1", offset: 0, type: "t_uint256" }
            ] },
            t_uint256: { numberOfBytes: "32" }
        }
    };
    const compiled = JSON.stringify({ contracts: { "Pool.sol": { Pool: { storageLayout } } } });
    for (const id of [1, 2, 1]) {
        const hexKey = word(id);
        const hexStorageIndex = word(3);
        const key = web3.utils.keccak256("0x" + hexKey + hexStorageIndex).slice(2);
        const next = word(BigInt("0x" + key) + 1n);
        const values = { [key]: word(10 * id), [next]: word(10 * id + 1) };
        const result = await optimizedDecodeValues(null, tree, [{ hexKey, hexStorageIndex, finalKey: key }],
            values, "market", "Pool", web3, compiled, { readSlots: new Set([key, next]), writtenSlots: new Set() });
        assert.deepEqual(result.map(v => [v.variableName, v.variableRawValue, v.accessType]), [
            ["market_assets", values[key], "read"],
            ["market_shares", values[next], "read"]
        ]);
    }
});
