const { AbiCoder, FunctionFragment } = require("ethers");

const coder = AbiCoder.defaultAbiCoder();
const lower = value => String(value || "").toLowerCase();
const hex = data => "0x" + lower(data).replace(/^0x/, "");

function exactValue(value) {
    if (Array.isArray(value)) return Array.from(value, exactValue);
    if (value?._isBigNumber) value = BigInt(value.toString());
    if (typeof value !== "bigint") return value;
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
}

// Keep the existing input schema for address filters and tuple field names.
function argumentValue(type, value) {
    if (type.baseType === "address") return value.slice(2);
    if (type.baseType === "array") return Array.from(value, item => argumentValue(type.arrayChildren, item));
    if (type.baseType === "tuple") return type.components.map((field, i) => argumentValue(field, value[i]));
    return exactValue(value);
}

function argumentName(param) {
    const type = param.arrayChildren || param;
    return type.components ? [param.name, type.components.map(field => field.name)] : param.name;
}

// Index only functions. Falling back to a constructor on a selector miss can
// turn a proxy's forwarded arguments into unrelated constructor parameters.
function functions(abi, context) {
    let index = context?.decoders.get(abi);
    if (index) return index;
    index = new Map();
    for (const entry of abi) {
        if (entry?.type !== "function") continue;
        try {
            const fn = FunctionFragment.from(entry);
            const selector = fn.selector;
            if (!index.has(selector)) index.set(selector, []);
            index.get(selector).push(fn);
        } catch { /* An unsupported ABI entry must not hide valid functions. */ }
    }
    context?.decoders.set(abi, index);
    return index;
}

function decodeCandidates(input, candidates, strict) {
    const data = input.slice(10);
    let decoded;
    for (const fn of candidates) {
        try {
            const values = coder.decode(fn.inputs, "0x" + data);
            // An explorer may return several functions sharing the selector.
            // Accept guesses only if the entire calldata round-trips unambiguously.
            if (strict && coder.encode(fn.inputs, values).slice(2) !== data) continue;
            const inputs = fn.inputs.map((type, i) => argumentValue(type, values[i]));
            if (decoded) return null;
            decoded = {
                method: fn.name,
                types: fn.inputs.map(p => p.format("sighash")),
                names: fn.inputs.map(argumentName),
                inputs
            };
        } catch { /* Bad offsets, padding or an incompatible selector candidate. */ }
    }
    return decoded || null;
}

function decodeCalldata(data, abi, context) {
    if (!Array.isArray(abi) || !abi.length || !data || data.length < 8) return null;
    const input = hex(data);
    const candidates = functions(abi, context).get(input.slice(0, 10));
    return candidates ? decodeCandidates(input, candidates, candidates.length > 1) : null;
}

function decodeSignatures(data, results) {
    const input = hex(data);
    const candidates = new Map();
    for (const row of results || []) {
        try {
            const fn = FunctionFragment.from(row.text_signature);
            if (fn.selector === input.slice(0, 10)) candidates.set(fn.format("sighash"), fn);
        } catch { /* Ignore malformed directory entries. */ }
    }
    const decoded = decodeCandidates(input, candidates.values(), true);
    // The directory supplies types only, without Solidity parameter names.
    if (decoded) decoded.names = decoded.types;
    return decoded;
}

// Partial is flat, callTracer is nested. Keep the forwarding relation outside
// the saved call objects. It is local to this execution, not to an address.
function indexDelegates(calls) {
    const children = new Map();
    const byId = new Map();
    function visit(list, parent) {
        for (const call of list || []) {
            let owner = parent;
            if (call.callType && call.callId) {
                byId.set(call.callId, call);
                const id = call.callId.slice(0, call.callId.lastIndexOf("_"));
                if (id !== "0") owner = byId.get(id);
            }
            if (owner !== undefined && (call.type || call.callType) === "DELEGATECALL" && call.to) {
                if (!children.has(owner)) children.set(owner, []);
                children.get(owner).push(call);
            }
            if (call.calls?.length) visit(call.calls, call);
        }
    }
    visit(calls, null);
    return children;
}

function delegateTargets(index, parent, input) {
    if (!index || !input || hex(input).length < 10) return [];
    const targets = [];
    const data = hex(input);
    let owner = parent;
    while (index.has(owner)) {
        const matches = index.get(owner).filter(call => hex(call.input ?? call.inputsCall) === data);
        if (matches.length !== 1) break;
        owner = matches[0];
        targets.push(lower(owner.to));
    }
    return targets.reverse();
}

module.exports = { exactValue, decodeCalldata, decodeSignatures, indexDelegates, delegateTargets };
