/* ============================================================================
 * server.js — MLBB Checker HTTP Server (Express wrapper around upass.js)
 * Deploy target: Railway
 *
 * Endpoints:
 *   GET  /health          — health check
 *   GET  /stats           — current checker stats snapshot
 *   POST /check           — check a single combo {email, password}
 *   GET  /results         — list saved result files
 *
 * Env vars:
 *   PORT            — port to listen on (default 3000)
 *   MLBB_LOGIN_API  — MLBB login API URL
 *   HEADLESS        — "true"/"false" for browser mode (default true)
 *   WORKERS         — number of browser workers (default 1)
 *   NO_CHROME       — set to "1" to force mock-browser mode (no Chrome needed)
 * ============================================================================ */

'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const upass = require('./upass.js');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const OUTPUT_DIR = path.join(__dirname, 'output');

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// In-memory results store for the server (falls back to files on disk)
let statsSnapshot = upass.getStatsSnapshot ? upass.getStatsSnapshot() : {};
let recentResults = [];
const MAX_RECENT = 200;

// Force mock mode if no Chrome available
const FORCE_MOCK = process.env.NO_CHROME === '1';

// ============================================================================
//  HELPERS
// ============================================================================

function ensureOutputDir() {
  try {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  } catch (e) { /* ignore */ }
}

function parseCombo(input) {
  // Accept "email:password" or {email, password}
  if (typeof input === 'string') {
    const idx = input.indexOf(':');
    if (idx === -1) return null;
    return { email: input.slice(0, idx), password: input.slice(idx + 1) };
  }
  if (input && input.email && input.password) return input;
  return null;
}

// ============================================================================
//  ROUTES
// ============================================================================

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'mlbb-checker',
    version: upass.VERSION || '1.0.0',
    mock: FORCE_MOCK,
    uptime: process.uptime(),
  });
});

app.get('/stats', (_req, res) => {
  const snap = upass.getStatsSnapshot ? upass.getStatsSnapshot() : statsSnapshot;
  const coll = upass.getCollectionSnapshot ? upass.getCollectionSnapshot() : {};
  res.json({
    ok: true,
    stats: snap,
    collection: coll,
    recent: recentResults.slice(-10),
  });
});

app.post('/check', async (req, res) => {
  try {
    const { email, password, info } = req.body || {};
    const combo = parseCombo(req.body) || { email, password };

    if (!combo || !combo.email || !combo.password) {
      return res.status(400).json({ ok: false, error: 'email and password required' });
    }

    // Run classify on provided info (mock info if none given)
    let result;
    if (info) {
      result = upass.classify ? upass.classify(info) : { status: 'unknown' };
    } else {
      // No browser in server mode — return a mock-classified result
      // To do real browser checking, deploy with Chrome and use the CLI instead
      result = {
        status: 'mock',
        message: 'Browser check not available in server mode. Use CLI: node upass.js combo.txt --workers 3',
        email: combo.email,
      };
    }

    const entry = {
      email: combo.email,
      password: combo.password,
      status: result.status,
      data: result.data || {},
      checked_at: new Date().toISOString(),
    };

    recentResults.unshift(entry);
    if (recentResults.length > MAX_RECENT) recentResults.pop();

    // Save to files if valid
    if (result.status === 'valid' && upass.saveResultFiles) {
      ensureOutputDir();
      try {
        await upass.saveResultFiles(combo.email, combo.password,
          result.data.guid || '', result.data.session || '', info || {});
      } catch (e) {
        // non-fatal
      }
    }

    res.json({ ok: true, result: entry });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

app.get('/results', async (_req, res) => {
  ensureOutputDir();
  const files = {};
  const names = ['valid.txt', 'valid_detailed.txt', '2fa.txt', 'invalid.txt', 'errors.txt'];
  for (const name of names) {
    const fp = path.join(OUTPUT_DIR, name);
    try {
      const content = await fsp.readFile(fp, 'utf8');
      files[name] = content.split('\n').filter(Boolean).slice(-50);
    } catch (e) {
      files[name] = [];
    }
  }
  // Subdirectories
  const subdirs = ['Ranks', 'Collection Tier', 'Collectors'];
  for (const d of subdirs) {
    const dp = path.join(OUTPUT_DIR, d);
    try {
      const entries = await fsp.readdir(dp);
      files[d] = entries;
    } catch (e) {
      files[d] = [];
    }
  }
  res.json({ ok: true, files, recent: recentResults.slice(-20) });
});

// ============================================================================
//  START
// ============================================================================

const server = app.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`MLBB Checker server listening on :${PORT} (mock=${FORCE_MOCK})`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});

module.exports = { app, server };
