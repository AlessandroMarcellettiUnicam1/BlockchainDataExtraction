const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { compileFunction } = require("node:vm");

function loadCompiler() {
    const filename = require.resolve("../services/contractUtils/utils");
    const versions = [];
    const detected = [];
    const dependencies = {
        "../solcVersionManager": {
            async detectVersion(source) {
                detected.push(source);
                return "soljson-v0.8.20+commit.a1b79de6.js";
            }
        },
        "../../databaseStore": { saveCompiledContractData: async () => {} },
        child_process: {
            fork() {
                const worker = new EventEmitter();
                worker.send = ({ compilerVersion }) => {
                    versions.push(compilerVersion);
                    queueMicrotask(() => worker.emit("message", { output: '{"contracts":{},"sources":{}}' }));
                };
                return worker;
            }
        }
    };
    const module = { exports: {} };
    compileFunction(readFileSync(filename, "utf8"), ["require", "module", "__dirname"], { filename })(
        name => dependencies[name] ?? require(name), module, __dirname
    );
    return { ...module.exports, versions, detected };
}

test("cached contract without source skips compiler lookup and compilation", async () => {
    const { getContractTree, detected, versions } = loadCompiler();
    for (const sourceCode of ["", "  ", undefined, '{"sources":{}}']) {
        const cached = { abi: "[]", compilerVersion: "unknown", sourceCode };
        assert.equal(await getContractTree(null, "0x1234", null, null, cached, false), null);
    }
    assert.deepEqual(detected, []);
    assert.deepEqual(versions, []);
});

test("source with an unknown compiler uses the detected version directly", async () => {
    const { getCompiledData, versions } = loadCompiler();
    await getCompiledData("pragma solidity 0.8.20; contract Test {}", "Test", "unknown");
    assert.deepEqual(versions, ["v0.8.20+commit.a1b79de6"]);
});

test("a known compiler version retains priority over version detection", async () => {
    const { getCompiledData, versions } = loadCompiler();
    await getCompiledData("pragma solidity ^0.8.0; contract Test {}", "Test", "v0.8.19+commit.7dd6d404");
    assert.deepEqual(versions, ["v0.8.19+commit.7dd6d404"]);
});
