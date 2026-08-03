===
const { ContextCache } = require("../src/cache");
const { performance } = require("perf_hooks");

const ITERATIONS = 1000;
const CONCURRENT = 50;

async function bench() {
  const cache = new ContextCache({ maxPool: 20, ttl: 300 });
  const results = { write: [], cachedRead: [], readThrough: [], invalidate: [] };

  console.log(`\n=== Context Cache Benchmark (${ITERATIONS} iterations) ===\n`);

  // Write benchmark
  for (let i = 0; i < ITERATIONS; i++) {
    const path = `project/decisions/arch-${i}`;
    const value = { id: i, type: "decision", payload: "x".repeat(256) };
    const start = performance.now();
    await cache.set(path, value);
    results.write.push(performance.now() - start);
  }

  // Cached read benchmark
  for (let i = 0; i < ITERATIONS; i++) {
    const path = `project/decisions/arch-${i}`;
    const start = performance.now();
    await cache.get(path);
    results.cachedRead.push(performance.now() - start);
  }

  // Read-through with cold miss then warm hit
  for (let i = 0; i < ITERATIONS; i++) {
    const path = `project/config/rt-${i % 10}`;
    const start = performance.now();
    await cache.readThrough(
      path,
      async () => ({ config: "data", idx: i }),
      60
    );
    results.readThrough.push(performance.now() - start);
  }

  // Invalidation benchmark
  for (let i = 0; i < 100; i++) {
    const path = `project/decisions/arch-${i}`;
    const start = performance.now();
    await cache.invalidate(path);
    results.invalidate.push(performance.now() - start);
  }

  // Concurrent cached reads
  const concurrentStart = performance.now();
  const promises = [];
  for (let i = 100; i < 100 + CONCURRENT; i++) {
    promises.push(cache.get(`project/decisions/arch-${i}`));
  }
  await Promise.all(promises);
  const concurrentTime = performance.now() - concurrentStart;

  // Report
  const pct = (arr, p) => arr.slice().sort((a, b) => a - b)[Math.floor(arr.length * p)];
  const report = (name, arr) => {
    const avg = arr.reduce((s, v) => s + v, 0) / arr.length;
    const p50 = pct(arr, 0.5);
    const p99 = pct(arr, 0.99);
    const max = Math.max(...arr);
    const pass = p50 < 10 ? "PASS" : "FAIL";
    console.log(`${name}: avg=${avg.toFixed(2)}ms p50=${p50.toFixed(2)}ms p99=${p99.toFixed(2)}ms max=${max.toFixed(2)}ms [${pass}]`);
  };

  report("Write       ", results.write);
  report("Cached Read ", results.cachedRead);
  report("Read-Through", results.readThrough);
  report("Invalidate  ", results.invalidate);
  console.log(`Concurrent ${CONCURRENT} reads: ${concurrentTime.toFixed(2)}ms total (${(concurrentTime / CONCURRENT).toFixed(2)}ms avg)`);
  console.log(`\nCache stats:`, cache.stats());

  const p50read = pct(results.cachedRead, 0.5);
  if (p50read >= 10) {
    console.error(`\nFAILED: p50 cached read ${p50read.toFixed(2)}ms exceeds 10ms target`);
    process.exitCode = 1;
  } else {
    console.log(`\nPASSED: p50 cached read ${p50read.toFixed(2)}ms < 10ms`);
  }

  await cache.drain();
}

bench().catch((e) => {
  console.error("Benchmark failed:", e);
  process.exitCode = 1;
});