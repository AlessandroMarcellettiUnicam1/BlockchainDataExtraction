// All caches below belong to a single execution of a single transaction.
function memo(map, key, read) {
    if (!map.has(key)) {
        const task = Promise.resolve().then(read);
        map.set(key, task);
        task.catch(() => map.delete(key));
    }
    return map.get(key);
}

const abiFields = { _id: 0, abi: 1, contractName: 1, proxy: 1, proxyImplementation: 1 };

function createContext(hash, metrics, searchAbi, provider, readReceipt, prefetchedReceipt) {
    const abis = new Map();
    const sources = new Map();
    const signatures = new Map();
    const receipt = new Map();
    const decoded = new Map();
    const trees = new Map();
    const decoders = new Map();
    const eventAbis = new Map();
    const logsByAddress = new Map();
    return {
        hash, metrics, decoders, trees, eventAbis, precompile,
        parsedAbis: new WeakMap(),
        async receipt() {
            return memo(receipt, hash, async () => {
                const start = performance.now();
                if (!prefetchedReceipt) {
                    metrics.receiptRequests++;
                    metrics.rpcRequests++;
                }
                try {
                    const value = prefetchedReceipt || await readReceipt();
                    if (!Array.isArray(value?.logs)) throw new Error("Missing receipt or logs");
                    for (const log of value.logs) {
                        const address = log.address.toLowerCase();
                        if (!logsByAddress.has(address)) logsByAddress.set(address, []);
                        logsByAddress.get(address).push(log);
                    }
                    return value;
                } finally {
                    metrics.time_receipt += performance.now() - start;
                }
            });
        },
        events(address, abi, decode) {
            const key = address.toLowerCase();
            return memo(decoded, key + ":" + (abi ? JSON.stringify(abi) : ""), async () => {
                await this.receipt();
                const logs = logsByAddress.get(key);
                return logs ? decode(logs) : [];
            });
        },
        abi(address) {
            const key = address.toLowerCase();
            metrics[abis.has(key) ? "abiCacheHits" : "abiCacheMisses"]++;
            return memo(abis, key, () => searchAbi({ contractAddress: key }, abiFields));
        },
        remember(address, record) {
            const key = address.toLowerCase();
            abis.set(key, Promise.resolve(record));
            eventAbis.delete(key);
        },
        source(address) {
            const key = address.toLowerCase();
            return memo(sources, key, () => provider("source", key));
        },
        signature(selector) {
            return memo(signatures, selector, () => provider("signature", selector));
        }
    };
}

// Only skip lookups for known, active precompiles. Unknown networks stay on the normal path.
function precompile(address, network, block, timestamp) {
    if (!/^0x0{38}[0-9a-f]{2}$/i.test(address)) return;
    if (!["Mainnet", "Sepolia", "Polygon", "Amoy"].includes(network)) return;
    const id = Number(address);
    const names = [null, "ecrecover", "sha256", "ripemd160", "identity",
        "modexp", "ecadd", "ecmul", "ecpairing", "blake2f"];
    // Cancun is activated by timestamp (see the @ethereumjs/common chain configs).
    if (id === 10 && ((network === "Mainnet" && timestamp >= 1710338135) ||
        (network === "Sepolia" && timestamp >= 1706655072))) return "pointEvaluation";
    if (id <= 4 || network === "Sepolia") return names[id];
    if (network === "Mainnet" && block >= (id === 9 ? 9069000 : 4370000)) return names[id];
}

module.exports = { createContext, precompile, memo };
