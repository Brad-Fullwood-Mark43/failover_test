// Failover demo: consumption endpoint.
//
// Step 1 of the MVP. This endpoint only receives the POST and logs it, so we can
// see the exact payload that arrives from the Mark43 QA button and from the
// five-field failover form. Storage and Partnerships backfill come later.
//
// Auth: the caller must send the header `Api-Key` matching FAILOVER_API_KEY.
// If FAILOVER_API_KEY is not set, every request is refused with 500 so a
// missing secret is visible instead of silently open.
//
// No dependencies: Node 18+ only.

const http = require('http');
const fs = require('fs');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.FAILOVER_API_KEY || '';
const DATA_FILE = process.env.DATA_FILE || '';
// Browser origin allowed to call this endpoint directly (the Mark43 page that renders the form).
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (ALLOWED_ORIGIN && req.headers.origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Api-Key, Content-Type');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  if (req.url === '/health' && req.method === 'GET') {
    return send(res, 200, { ok: true });
  }

  if (req.method !== 'POST') {
    return send(res, 405, { error: 'POST only' });
  }

  if (!API_KEY) {
    console.error('FAILOVER_API_KEY is not set; refusing request');
    return send(res, 500, { error: 'server not configured' });
  }

  if (req.headers['api-key'] !== API_KEY) {
    return send(res, 401, { error: 'invalid Api-Key' });
  }

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return send(res, 413, { error: err.message });
  }

  let payload;
  try {
    payload = raw ? JSON.parse(raw) : null;
  } catch {
    return send(res, 400, { error: 'body must be JSON' });
  }

  const received = {
    receivedAt: new Date().toISOString(),
    path: req.url,
    headers: {
      'content-type': req.headers['content-type'],
      'user-agent': req.headers['user-agent'],
      origin: req.headers['origin'],
    },
    body: payload,
  };

  // Log the full payload so we can see the shape from Railway's log stream.
  console.log(JSON.stringify(received, null, 2));

  if (DATA_FILE) {
    fs.appendFile(DATA_FILE, JSON.stringify(received) + '\n', (err) => {
      if (err) console.error('failed to append to DATA_FILE:', err.message);
    });
  }

  return send(res, 200, { received: true, receivedAt: received.receivedAt });
});

server.listen(PORT, () => {
  console.log(`failover consume endpoint listening on :${PORT}`);
});
