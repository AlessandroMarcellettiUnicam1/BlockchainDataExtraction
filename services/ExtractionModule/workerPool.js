const { fork } = require("node:child_process");
const { integer, lookup } = require("./providers");

function createPool({ size = integer("EXTRACTION_WORKERS", 2, 8),
    maxRss = integer("WORKER_MAX_RSS_MB", 1536), launch = fork, provider = lookup } = {}) {
    const slots = Array.from({ length: size }, () => ({ child: null, current: null }));
    let closed = false;

    function retire(slot) {
        const child = slot.child;
        slot.child = null;
        if (child?.connected) child.disconnect();
    }

    function start(slot) {
        const child = slot.child = launch(require.resolve("./workerWithOption"), [], {
            execArgv: ["--max-old-space-size=4096"]
        });
        function fail(error) {
            if (slot.child !== child) return;
            retire(slot);
            slot.current?.reject(error);
            slot.current = null;
        }
        child.once("error", fail);
        child.once("exit", (code, signal) => fail(new Error("Worker exited: " + (signal || code))));
        child.on("message", async msg => {
            if (slot.child !== child || !slot.current) return;
            const job = slot.current;
            if (msg.status === "ready") {
                job.startup = performance.now() - job.start;
                child.send(job.payload);
                return;
            }
            if (msg.status === "lookup") {
                const reply = { status: "lookupResult", id: msg.id };
                try {
                    Object.assign(reply, await provider(job.payload.networkData, msg.kind, msg.value));
                } catch (err) {
                    reply.error = err.message;
                    reply.stats = err.stats;
                }
                if (child.connected && slot.current === job) child.send(reply);
                return;
            }
            if (msg.status !== "done") return fail(new Error(msg.error || "Unexpected worker message"));
            slot.current = null;
            msg.metrics.time_workerStartup = job.startup;
            if (msg.metrics.memoryPeakMB >= maxRss) retire(slot);
            job.resolve(msg);
        });
    }

    // Only the active jobs hold a contract tree. The input array fixes result ordering.
    async function map(items, task) {
        if (closed) throw new Error("Worker pool is closed");
        const results = new Array(items.length);
        let cursor = 0;
        await Promise.all(slots.map(async slot => {
            const run = payload => new Promise((resolve, reject) => {
                if (slot.current || closed) return reject(new Error("Worker unavailable"));
                slot.current = { payload, resolve, reject, start: performance.now(), startup: 0 };
                if (slot.child) slot.child.send(payload);
                else start(slot);
            });
            while (!closed && cursor < items.length) {
                const index = cursor++;
                results[index] = await task(items[index], run);
            }
        }));
        return results;
    }

    function close() {
        closed = true;
        for (const slot of slots) {
            slot.current?.reject(new Error("Pool closed"));
            retire(slot);
        }
    }
    return { map, close };
}

module.exports = { createPool };
