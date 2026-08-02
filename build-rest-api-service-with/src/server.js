const express = require('express');
const { authMiddleware, validateContextPut, validateContextGet, validateSearch, errorHandler } = require('./middleware');

class ContextStore {
  constructor() { this.data = new Map(); this.sessions = new Map(); }

  _storeKey(sessionId, key) { return `${sessionId}::${key}`; }

  put(sessionId, key, value, metadata = {}) {
    const sk = this._storeKey(sessionId, key);
    const now = new Date().toISOString();
    const existing = this.data.get(sk);
    const entry = { session_id: sessionId, key, value, metadata: { ...metadata }, version: (existing?.version || 0) + 1, created_at: existing?.created_at || now, updated_at: now };
    this.data.set(sk, entry);
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, { id: sessionId, created_at: now, updated_at: now });
    else this.sessions.get(sessionId).updated_at = now;
    return entry;
  }

  get(sessionId, key) { return this.data.get(this._storeKey(sessionId, key)) || null; }

  delete(sessionId, key) { return this.data.delete(this._storeKey(sessionId, key)); }

  listSessions() { return Array.from(this.sessions.values()); }

  listContexts(sessionId) {
    const results = [];
    for (const [, v] of this.data) { if (v.session_id === sessionId) results.push(v); }
    return results;
  }

  search(metadata) {
    const entries = Object.entries(metadata);
    const results = [];
    for (const [, v] of this.data) {
      if (entries.every(([k, val]) => v.metadata[k] === val)) results.push(v);
    }
    return results;
  }
}

function createApp() {
  const app = express();
  const store = new ContextStore();
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

  app.use('/api', authMiddleware);

  app.put('/api/context', validateContextPut, (req, res) => {
    const { session_id, key, value, metadata } = req.body;
    const entry = store.put(session_id, key, value, metadata);
    res.json({ ok: true, entry });
  });

  app.get('/api/context/:session_id/:key', validateContextGet, (req, res) => {
    const entry = store.get(req.params.session_id, req.params.key);
    if (!entry) return res.status(404).json({ error: 'Context not found', code: 'NOT_FOUND' });
    res.json({ ok: true, entry });
  });

  app.delete('/api/context/:session_id/:key', (req, res) => {
    const deleted = store.delete(req.params.session_id, req.params.key);
    if (!deleted) return res.status(404).json({ error: 'Context not found', code: 'NOT_FOUND' });
    res.json({ ok: true });
  });

  app.get('/api/sessions', (req, res) => {
    res.json({ ok: true, sessions: store.listSessions() });
  });

  app.get('/api/sessions/:session_id/context', (req, res) => {
    res.json({ ok: true, contexts: store.listContexts(req.params.session_id) });
  });

  app.post('/api/context/search', validateSearch, (req, res) => {
    res.json({ ok: true, results: store.search(req.body.metadata) });
  });

  app.use(errorHandler);
  return app;
}

const PORT = parseInt(process.env.PORT || '3000', 10);
if (require.main === module) {
  const app = createApp();
  app.listen(PORT, () => console.log(`Context store API listening on port ${PORT}`));
}

module.exports = { createApp, ContextStore };