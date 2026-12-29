const axios = require("axios");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function integer(name, fallback, max = Number.MAX_SAFE_INTEGER) {
    const value = Number(process.env[name]);
    return Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback;
}

// This broker runs in the parent, so workers sharing a key share the same budget.
function createBroker(get = axios.get, wait = sleep, now = Date.now) {
    const next = new Map();
    const pending = new Map();
    const cache = new Map();
    const period = Math.ceil(1000 / integer("EXPLORER_RPS", 2, 100));
    const negativeTtl = integer("UNVERIFIED_TTL_SECONDS", 86400) * 1000;

    async function reserve(key, stats) {
        const start = now();
        const slot = Math.max(start, next.get(key) || 0);
        next.set(key, slot + period);
        if (slot > start) await wait(slot - start);
        stats.time_rateLimitWait += now() - start;
    }

    async function request(network, kind, value, stats) {
        const signature = kind === "signature";
        const key = signature ? "4byte" : network.apiKey;
        for (let attempt = 0; attempt < 3; attempt++) {
            await reserve(key, stats);
            try {
                const params = kind === "source"
                    ? { module: "contract", action: "getsourcecode", address: value }
                    : value;
                stats[signature ? "fourByteRequests" : "etherscanRequests"]++;
                const { data } = await get(signature
                    ? "https://www.4byte.directory/api/v1/signatures/" : network.endpoint, {
                    params: signature ? { hex_signature: value } : { ...params, apikey: network.apiKey },
                    timeout: 15000
                });
                if (signature && Array.isArray(data?.results)) return data.results;
                if (kind === "transactions" && Array.isArray(data?.result)) return data.result;
                if (kind === "source" && data?.status !== "0" && !data?.message?.includes("NOTOK")
                    && typeof data?.result?.[0]?.ABI === "string") return data.result[0];
            } catch (error) {
                if (error.response?.status >= 400 && error.response.status < 500 && error.response.status !== 429) break;
            }
            if (attempt < 2) {
                const delay = 1000 * 2 ** attempt;
                next.set(key, Math.max(next.get(key), now() + delay));
                await wait(delay);
                stats.time_rateLimitWait += delay;
            }
        }
        throw new Error("Provider unavailable for " + kind);
    }

    return async function lookup(network, kind, value) {
        const stats = { time_rateLimitWait: 0, etherscanRequests: 0, fourByteRequests: 0 };
        if (kind === "transactions") return { result: await request(network, kind, value, stats), stats };
        const key = [network.networkName, network.endpoint, kind, value].join(":");
        if (cache.get(key)?.until > now()) return { result: cache.get(key).result, stats };
        if (pending.has(key)) return { result: await pending.get(key), stats };
        const task = request(network, kind, value, stats);
        pending.set(key, task);
        try {
            const result = await task;
            const negative = result.ABI === "Contract source code not verified";
            // Positive sources are already stored in Mongo. Keep only small results here.
            if (negative || kind === "signature") {
                if (cache.size >= 4096) cache.delete(cache.keys().next().value);
                cache.set(key, { result, until: now() + (negative ? negativeTtl : 3600000) });
            }
            return { result, stats };
        } catch (error) {
            error.stats = stats;
            throw error;
        } finally {
            pending.delete(key);
        }
    };
}

module.exports = { createBroker, lookup: createBroker(), integer };
