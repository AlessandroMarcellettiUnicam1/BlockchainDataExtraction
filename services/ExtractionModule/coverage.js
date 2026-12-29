function collectionFor(address, range) {
    if (range?.length > 1) return range.map(item => item.slice(0, 5).toLowerCase()).join("");
    return (range?.[0] || address).toLowerCase();
}

function coverage(option, implementation = "") {
    const extended = option.internalTransaction == 1;
    const full = option.default != 0;
    return {
        events: true,
        publicStorage: full && option.internalStorage != 0,
        internalTransactions: full,
        extended: full && extended,
        internalStorage: full && extended && option.storageInternalTransactio == 1,
        implementation: implementation?.toLowerCase() || ""
    };
}

function covers(saved, wanted) {
    if (!saved || saved.partial || saved.implementation !== wanted.implementation) return false;
    return ["events", "internalTransactions", "extended", "publicStorage", "internalStorage"]
        .every(field => !wanted[field] || saved[field]);
}

// Absence of decoded variables is not proof that storage extraction was requested.
function canReuse(record, wanted) {
    if (!record) return false;
    if (record.extractionCoverage) return covers(record.extractionCoverage, wanted);
    if (wanted.implementation || wanted.internalStorage) return false;
    if (!wanted.internalTransactions) return Array.isArray(record.events);
    if (!record.internalTxs?.length || (wanted.publicStorage && !record.storageState?.length)) return false;
    return !wanted.extended || record.internalTxs.some(call => call.type && call.callId);
}

function canUpgrade(saved, requested) {
    if (!saved) return true;
    return ["internalTransactions", "publicStorage", "extended", "internalStorage"]
        .every(field => !saved[field] || requested[field]);
}

function needsTrace(option, tree, debug) {
    if (option.default == 0) return false;
    return debug || option.internalTransaction != 1 || option.storageInternalTransactio == 1 ||
        (option.internalStorage != 0 && Boolean(tree?.storageLayoutFlag));
}

module.exports = { collectionFor, coverage, covers, canReuse, canUpgrade, needsTrace };
