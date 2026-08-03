===
const Redis = require("ioredis");
const { performance } = require("perf_hooks");

class ContextCache {
  constructor(opts = {}) {
    this.prefix = opts.prefix || "acp:ctx:";
    this.ttl = opts.ttl || 3600;
    this.maxPool = opts.maxPool || 10;
    this._pool = [];
    this._poolSize = 0;
    this._stats = { hits: 0, misses: 0, writes: 0, invalidations: 0 };

    const redisOpts = {
      host: opts.host || process.env.REDIS_HOST || "127.0.0.1",
      port: opts.port || parseInt(process.env.REDIS_PORT, 10) || 6379,
      password: opts.password || process.env.REDIS_PASSWORD || undefined,
      db: opts.db || 0,
      enableReadyCheck: true,
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => Math.min(times * 50, 2000),
      lazyConnect: true,
    };

    this._redisOpts = redisOpts;
    this._cluster = opts.cluster || null;
  }

  async _acquire() {
    if (this._pool.length > 0) return this._pool.pop();
    if (this._poolSize < this.maxPool) {
      this._poolSize++;
      const client = new Redis(this._redisOpts);
      await client.ready;
      client._acp_release = () => {
        this._pool.push(client);
      };
      return client;
    }
    await new Promise((r) => setTimeout(r, 10));
    return this._acquire();
  }

  _release(client) {
    if (client) client._acp_release();
  }

  _key(path) {
    return `${this.prefix}${path}`;
  }

  async get(path) {
    const start = performance.now();
    const client = await this._acquire();
    try {
      const raw = await client.get(this._key(path));
      if (raw !== null) {
        this._stats.hits++;
        const elapsed = performance.now() - start;
        if (elapsed > 10) console.warn(`[cache] slow GET ${path}: ${elapsed.toFixed(2)}ms`);
        return { value: JSON.parse(raw), elapsed };
      }
      this._stats.misses++;
      return { value: null, elapsed: performance.now() - start };
    } finally {
      this._release(client);
    }
  }

  async set(path, value, ttl) {
    const start = performance.now();
    const client = await this._acquire();
    try {
      const key = this._key(path);
      const serialized = JSON.stringify(value);
      await client.set(key, serialized, "EX", ttl || this.ttl);
      this._stats.writes++;
      return { elapsed: performance.now() - start };
    } finally {
      this._release(client);
    }
  }

  async invalidate(path) {
    const client = await this._acquire();
    try {
      const key = this._key(path);
      const pattern = path.endsWith("/") ? `${key}*` : key;
      if (pattern.includes("*")) {
        const keys = await client.keys(pattern);
        if (keys.length > 0) {
          await client.del(...keys);
          this._stats.invalidations += keys.length;
        }
      } else {
        await client.del(key);
        this._stats.invalidations++;
      }
    } finally {
      this._release(client);
    }
  }

  async writeThrough(path, value, persistFn, ttl) {
    await this.invalidate(path);
    const result = await persistFn(value);
    await this.set(path, value, ttl);
    return result;
  }

  async readThrough(path, fetchFn, ttl) {
    const { value } = await this.get(path);
    if (value !== null) return value;
    const fetched = await fetchFn();
    if (fetched !== null && fetched !== undefined) {
      await this.set(path, fetched, ttl);
    }
    return fetched;
  }

  async warm(pathsValues) {
    const client = await this._acquire();
    try {
      const pipeline = client.pipeline();
      for (const { path, value, ttl } of pathsValues) {
        const key = this._key(path);
        pipeline.set(key, JSON.stringify(value), "EX", ttl || this.ttl);
      }
      await pipeline.exec();
      this._stats.writes += pathsValues.length;
    } finally {
      this._release(client);
    }
  }

  stats() {
    const total = this._stats.hits + this._stats.misses;
    return {
      ...this._stats,
      hitRate: total > 0 ? (this._stats.hits / total * 100).toFixed(1) + "%" : "N/A",
      poolSize: this._poolSize,
      poolAvailable: this._pool.length,
    };
  }

  async drain() {
    while (this._pool.length) {
      const client = this._pool.pop();
      this._poolSize--;
      await client.quit();
    }
  }
}

module.exports = { ContextCache };