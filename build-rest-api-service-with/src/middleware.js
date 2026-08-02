const crypto = require('crypto');

const VALID_API_KEYS = new Set(
  (process.env.API_KEYS || 'dev-key-1,dev-key-2').split(',').filter(Boolean)
);

function authMiddleware(req, res, next) {
  const key = req.headers['x-api-key'] || req.query?.api_key;
  if (!key) {
    return res.status(401).json({ error: 'Missing API key', code: 'AUTH_MISSING' });
  }
  if (!VALID_API_KEYS.has(key)) {
    return res.status(403).json({ error: 'Invalid API key', code: 'AUTH_INVALID' });
  }
  req.authenticated = true;
  next();
}

function validateContextPut(req, res, next) {
  const { session_id, key, value } = req.body;
  const errors = [];
  if (!session_id || typeof session_id !== 'string' || session_id.length > 128) {
    errors.push('session_id must be a non-empty string (max 128 chars)');
  }
  if (!key || typeof key !== 'string' || key.length > 256) {
    errors.push('key must be a non-empty string (max 256 chars)');
  }
  if (value === undefined || value === null) {
    errors.push('value is required');
  }
  if (errors.length) {
    return res.status(400).json({ error: 'Validation failed', code: 'VALIDATION_ERROR', details: errors });
  }
  next();
}

function validateContextGet(req, res, next) {
  const { session_id, key } = req.params;
  if (!session_id || !key) {
    return res.status(400).json({ error: 'session_id and key are required', code: 'VALIDATION_ERROR' });
  }
  next();
}

function validateSearch(req, res, next) {
  const { metadata } = req.body;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return res.status(400).json({ error: 'metadata must be a non-empty object', code: 'VALIDATION_ERROR' });
  }
  next();
}

function errorHandler(err, req, res, _next) {
  const id = crypto.randomUUID();
  console.error(`[${id}] ${err.message}`, err.stack);
  const status = err.status || 500;
  const code = err.code || 'INTERNAL_ERROR';
  res.status(status).json({ error: err.message, code, request_id: id });
}

module.exports = { authMiddleware, validateContextPut, validateContextGet, validateSearch, errorHandler };