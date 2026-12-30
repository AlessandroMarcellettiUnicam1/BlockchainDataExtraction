function stackWord(word) {
    return word == null ? word : word.replace(/^0x/i, "").padStart(64, "0");
}

function prepareStack(trace, afterHash) {
    const stack = trace.stack;
    if (!stack?.length) return;
    let count = afterHash ? 2 : 0;
    switch (trace.op) {
        case "SLOAD": case "KECCAK256": count = Math.max(count, 1); break;
        case "SSTORE": count = 2; break;
        case "CALL": case "CALLCODE": count = 5; break;
        case "STATICCALL": case "DELEGATECALL": count = 4; break;
    }
    for (let i = Math.max(0, stack.length - count); i < stack.length; i++) stack[i] = stackWord(stack[i]);
}

// Erigon may include slots touched by earlier calls in trace.storage. Only
// the current opcode establishes an access by this frame. For SSTORE take the
// value being written, even if the snapshot still contains the previous value.
function recordStorageAccess(frame, trace, next) {
    if ((trace.op !== "SLOAD" && trace.op !== "SSTORE") || trace.error || !trace.stack?.length) return;
    const key = stackWord(trace.stack.at(-1)).toLowerCase();
    const read = trace.op === "SLOAD";
    (read ? frame.readSlots : frame.writtenSlots).add(key);
    const snapshot = trace.storage?.[key] ?? trace.storage?.["0x" + key];
    const value = read ? snapshot ?? (next?.depth === trace.depth ? next.stack?.at(-1) : undefined)
        : trace.stack.at(-2) ?? snapshot;
    if (value != null) frame.functionStorage[key] = stackWord(value).toLowerCase();
}

function memorySlice(words, offsetHex, sizeHex) {
    if (!words?.length) return "";
    const start = parseInt(offsetHex, 16);
    const length = parseInt(sizeHex, 16);
    if (!length || start >= words.length * 32) return "";
    const offset = (start % 32) * 2;
    return words.slice(Math.floor(start / 32), Math.ceil((start + length) / 32))
        .map(word => word.replace(/^0x/i, "")).join("").slice(offset, offset + length * 2);
}

function regroupShatrace(traces) {
    return Array.from(new Map(traces.flat().map(item => [item.finalKey + item.hexStorageIndex, item])).values());
}

// Preserve repeated writes and the order of the original keys without mutating trackBuffer.
function processFrames(frames, writes, partial = false) {
    const remaining = new Map();
    for (const key of writes) remaining.set(key, (remaining.get(key) || 0) + 1);
    for (const [index, frame] of Object.entries(frames)) {
        const original = frame.trackBuffer || [];
        const output = original.slice();
        let nearest;
        for (const item of original) {
            if (parseInt(item.hexStorageIndex, 16) < 300) nearest = item.hexStorageIndex;
            else if (partial && !item.hexStorageIndex) nearest = undefined;
            const count = remaining.get(item.finalKey);
            if (!count) continue;
            remaining.set(item.finalKey, count - 1);
            output.push({ ...item, hexStorageIndex: nearest || item.hexStorageIndex });
        }
        frame.finalShaTraces = regroupShatrace(output);
        delete frame.trackBuffer;
        if (partial && index === "1") break;
    }
    // A simulator caller may process more frames with this same array.
    let cursor = 0;
    for (let i = writes.length - 1; i >= 0; i--) {
        const key = writes[i];
        if (remaining.get(key) > 0) {
            writes[writes.length - 1 - cursor++] = key;
            remaining.set(key, remaining.get(key) - 1);
        }
    }
    writes.copyWithin(0, writes.length - cursor);
    writes.length = cursor;
}

function createShatrace(frame, writes) {
    processFrames({ 1: frame }, writes);
}

module.exports = { prepareStack, stackWord, memorySlice, processFrames, regroupShatrace, createShatrace, recordStorageAccess };
