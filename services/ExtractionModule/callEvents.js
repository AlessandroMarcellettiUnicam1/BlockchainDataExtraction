const { memorySlice, stackWord } = require("./storageFrames");

const calls = new Set(["CALL", "CALLCODE", "DELEGATECALL", "STATICCALL", "CREATE", "CREATE2"]);

// Partial keeps calls flat. Track the active path separately so returning to a
// parent resumes its sibling counter, even when a call did not enter EVM code.
function createPartialCalls(publicAddress) {
    const internalCalls = [];
    const frames = [];
    const emissions = [];

    function observe(trace, next) {
        const { depth, op, stack } = trace;
        const frame = frames[depth] ??= { id: "0", children: 0, firstLog: 0, emitter: publicAddress };
        if (calls.has(op)) {
            const id = frame.id + "_" + ++frame.children;
            let call;
            // The Partial format only includes message calls. Constructor frames
            // still occupy a path in the trace and may themselves call contracts.
            if (!op.startsWith("CREATE")) {
                const offset = op === "CALL" || op === "CALLCODE" ? 4 : 3;
                call = {
                    callId: id, callType: op, depth, from: frame.emitter,
                    gas: parseInt(stack.at(-1), 16),
                    to: "0x" + stack.at(-2).slice(-40),
                    inputsCall: memorySlice(trace.memory, stack.at(-offset), stack.at(-offset - 1))
                };
                internalCalls.push(call);
            }
            if (next && next.depth > depth) {
                const emitter = op === "DELEGATECALL" || op === "CALLCODE" ? frame.emitter : call?.to;
                frames[next.depth] = { id, call, emitter, children: 0, firstLog: emissions.length };
            }
        } else if (op.startsWith("LOG") && !trace.error) {
            // LOGn consumes offset, length, then n topics. Do not retain the VM memory.
            const topics = [];
            for (let i = 0; i < Number(op[3]); i++) topics.push(stackWord(stack.at(-3 - i)));
            emissions.push({ call: frame.call, emitter: frame.emitter, topics });
        }
        if (next && next.depth < depth) {
            // CALL pushes 0 on failure. Discard the entire reverted subtree,
            // including logs emitted by successful children before the revert.
            if (trace.error || op === "REVERT" || op === "INVALID" || /^(0x)?0+$/i.test(next.stack?.at(-1))) {
                emissions.length = frame.firstLog;
            }
            frames.length = next.depth + 1;
        }
    }

    function ownersFor(logs) {
        if (logs.length !== emissions.length) return null;
        const owners = [];
        for (const [i, { call, emitter, topics }] of emissions.entries()) {
            const log = logs[i];
            if ((emitter && log.address.toLowerCase() !== emitter.toLowerCase()) ||
                topics.length !== log.topics.length ||
                topics.some((topic, j) => topic?.toLowerCase() !== stackWord(log.topics[j]).toLowerCase())) return null;
            owners.push(call);
        }
        return owners;
    }

    return { internalCalls, observe, ownersFor };
}

// Erigon gives each log its block-wide index. Other callTracer implementations
// only give the number of child calls preceding the log ("position").
function tracerLogOwners(root, receiptLogs) {
    const entries = [];
    function visit(frame, owner, reverted = false) {
        const logs = frame.logs || [];
        const calls = frame.calls || [];
        delete frame.logs; // Raw trace logs must not leak into nested MongoDB documents.
        reverted ||= Boolean(frame.error);
        let cursor = 0;
        for (let i = 0; i <= calls.length; i++) {
            while (cursor < logs.length && (i === calls.length || Number(logs[cursor].position) === i)) {
                const log = logs[cursor++];
                if (!reverted) entries.push({ log, owner });
            }
            if (i < calls.length) visit(calls[i], calls[i], reverted);
        }
    }
    visit(root, undefined);
    if (entries.length !== receiptLogs.length) return null;
    const byIndex = new Map(receiptLogs.map((log, i) => [Number(log.logIndex), i]));
    const owners = [];
    for (const [i, { log, owner }] of entries.entries()) {
        const index = log.index ?? log.logIndex;
        const position = index == null ? i : byIndex.get(Number(index));
        const actual = receiptLogs[position];
        if (!actual || position in owners ||
            actual.address.toLowerCase() !== log.address?.toLowerCase() ||
            (actual.data || "0x").toLowerCase() !== (log.data || "0x").toLowerCase() ||
            actual.topics.join().toLowerCase() !== (log.topics || []).join().toLowerCase()) return null;
        owners[position] = owner;
    }
    return owners;
}

module.exports = { createPartialCalls, tracerLogOwners };
