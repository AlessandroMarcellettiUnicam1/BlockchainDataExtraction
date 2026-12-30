function collectionFor(address, range) {
    if (range?.length > 1) return range.map(item => item.slice(0, 5).toLowerCase()).join("");
    return (range?.[0] || address).toLowerCase();
}

function coverage(option, implementation = "") {
    const extended = option.internalTransaction == 1;
    const full = option.default != 0;
    return {
        version: 2, // Receipt gas, per-frame events and sibling-aware Partial call IDs.
        duplicateEvents: process.env.DUPLICATE_EVENTS !== "false",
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
    if (saved.version !== wanted.version || saved.duplicateEvents !== wanted.duplicateEvents) return false;
    return ["events", "internalTransactions", "extended", "publicStorage", "internalStorage"]
        .every(field => !wanted[field] || saved[field]);
}

// Older documents cannot establish whether gasUsed and event ownership are correct.
function canReuse(record, wanted) {
    return covers(record?.extractionCoverage, wanted);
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
