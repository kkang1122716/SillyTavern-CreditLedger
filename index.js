// Credit Ledger — tracks API spend per "wallet" and shows remaining balance.
//
// Design rules:
//  - The fetch hook is pass-through: it only reads response.clone() in the
//    background and never changes requests or responses.
//  - No API key is ever handled here. Real balances come from the optional
//    server plugin (plugins/credit-ledger), which uses keys ST already stores.
//  - Everything is wrapped in try/catch: a bug here must never break chatting.

const MODULE = 'creditLedger';
const PLUGIN = '/api/plugins/credit-ledger';
const GEN_PATH = '/api/backends/chat-completions/generate';
const MAX_ENTRIES = 1000;
const MAX_ERRORS = 200;
const DAILY_KEEP_DAYS = 62;
const LOG_ROWS = 200;
const AUTO_DELAY_MS = 10_000;
const AUTO_MIN_GAP_MS = 60_000;

const TYPES = {
    vertex: { label: 'Google Vertex AI', lookup: false, source: 'vertexai' },
    gemini: { label: 'Google AI Studio (Gemini 키)', lookup: false, source: 'makersuite' },
    deepseek: { label: 'DeepSeek 공식', lookup: true, source: 'deepseek' },
    newapi: { label: '프록시 (NewAPI/OneAPI 계열)', lookup: true, source: null },
    manual: { label: '기타 (단가로만 계산)', lookup: false, source: null },
};

// USD per 1M tokens. Defaults are a starting point only — the user can edit
// them. "in2/out2" apply when the prompt is over "over" tokens.
// "from"/"to" (YYYY-MM-DD, inclusive) limit a row to a date range, so a
// promotion and the regular price can both be listed.
const DEFAULT_PRICES = [
    { model: 'gemini-4-argon', in: 2, out: 10, cached: 0.10, to: '2026-11-30', note: '50% 프로모션' },
    { model: 'gemini-4-argon', in: 4, out: 20, cached: 0.20, from: '2026-12-01', note: '정상가' },
    { model: 'gemini-4-carbon', in: 2, out: 10, cached: 0.10, to: '2026-11-30', note: '50% 프로모션' },
    { model: 'gemini-4-carbon', in: 4, out: 20, cached: 0.20, from: '2026-12-01', note: '정상가' },
    { model: 'gemini-4-neon', in: 3, out: 15, cached: 0.15 },
    { model: 'gemini-4-hydrogen', in: 1.5, out: 7.5, cached: 0.075 },
    { model: 'gemini-3.8-flash', in: 0.75, out: 3.75, cached: 0.075, to: '2026-12-31', note: '50% 프로모션' },
    { model: 'gemini-3.8-flash', in: 1.5, out: 7.5, cached: 0.15, from: '2027-01-01', note: '정상가' },
    { model: 'gemini-3.1-pro', in: 2, out: 12, cached: 0.20, over: 200000, in2: 4, out2: 18 },
    { model: 'gemini-3-pro', in: 2, out: 12, cached: 0.20, over: 200000, in2: 4, out2: 18 },
    { model: 'gemini-3-flash', in: 0.50, out: 3, cached: 0.05 },
    { model: 'gemini-2.5-pro', in: 1.25, out: 10, cached: 0.125, over: 200000, in2: 2.5, out2: 15 },
    { model: 'gemini-2.5-flash', in: 0.30, out: 2.50, cached: 0.03 },
    { model: 'gemini-2.5-flash-lite', in: 0.10, out: 0.40, cached: 0.01 },
];
const PRICES_VERSION = 2;

const defaultSettings = Object.freeze({
    showChip: true,
    notify: true,
    autoCalib: true,
    countCancelled: true,
    showChat: true,
    showExt: true,
    showGen: true,
    showModel: false,
    wallets: [],
    prices: DEFAULT_PRICES,
    pricesVersion: PRICES_VERSION,
    entries: [],
    errors: [],
    archive: null,
    logHole: 0,
    unpriced: [],
    originRules: [],
    budgetCur: '₩',
    budgetDay: 0,
    budgetMonth: 0,
    budgetFlags: {},
    theme: 'st',
    logCols: ['wallet', 'tok', 'cache', 'cost'],
    themeCustom: { bg: '#1e2127', fg: '#e4e6ea', accent: '#7aa7d9' },
});

const ctx = () => SillyTavern.getContext();
let S = null;
let pluginOk = null;
let sourcesCache = null;
const refreshTimers = new Map();
const refreshing = new Set();

// ------------------------------------------------------------ settings

function settings() {
    const es = ctx().extensionSettings;
    if (!es[MODULE]) es[MODULE] = structuredClone(defaultSettings);
    // Read before defaults are filled in: settings from 1.0.x have no version.
    if (!Object.hasOwn(es[MODULE], 'pricesVersion')) es[MODULE].pricesVersion = 1;
    for (const k of Object.keys(defaultSettings)) {
        if (!Object.hasOwn(es[MODULE], k)) es[MODULE][k] = structuredClone(defaultSettings[k]);
    }
    const s = es[MODULE];
    if ((s.pricesVersion || 1) < PRICES_VERSION) {
        // Add new default rows without touching anything the user edited.
        const sig = (p) => `${String(p.model).toLowerCase()}|${p.from || ''}|${p.to || ''}`;
        const have = new Set(s.prices.map(sig));
        const added = DEFAULT_PRICES.filter(p => !have.has(sig(p))).map(p => structuredClone(p));
        s.prices = [...added, ...s.prices];
        s.pricesVersion = PRICES_VERSION;
    }
    // 1.2.0: lifetime spend per wallet (the daily map only keeps ~2 months).
    for (const w of s.wallets || []) {
        if (Number.isFinite(w.totalSpent)) continue;
        const days = Object.keys(w.daily || {}).sort();
        w.totalSpent = Object.values(w.daily || {}).reduce((a, v) => a + (Number(v) || 0), 0);
        w.totalSince = days.length ? new Date(`${days[0]}T00:00:00`).getTime() : Date.now();
    }
    // 1.2.8: the old log dropped its oldest records once full.
    if (!s.logHole && (s.entries || []).length >= 800) s.logHole = s.entries[0].t - 1;
    // 1.2.3: key names saved before may hold more of the key than intended
    // (ST shows full values when key exposure is on) — re-mask them.
    if ((s.keyMaskV || 0) < 1) {
        for (const e of s.entries || []) {
            if (!e.kl) continue;
            const m = /^([\s\S]*?) \(([\s\S]*)\)$/.exec(e.kl);
            e.kl = m ? `${safeLabel(m[1])} (${safeMask(m[2])})` : safeLabel(e.kl);
        }
        s.keyMaskV = 1;
    }
    return s;
}

/** Never show more than the last 3 characters of a key, and nothing of a JSON key. */
function safeMask(v, slot = '') {
    const t = String(v || '').trim();
    if (!t) return '';
    if (slot === 'vertexai_service_account_json' || t.startsWith('{') || /private_key|service_account|client_email/.test(t)) return 'JSON •••';
    const tail = t.replace(/\s+/g, '').replace(/[*•]+/g, '').slice(-3);
    return tail ? `•••${tail}` : '•••';
}

/** Key labels are the user's own, but a pasted key or JSON must not show up as a label. */
function safeLabel(l) {
    const t = String(l || 'Key').replace(/\s+/g, ' ').trim();
    if (t.startsWith('{') || /private_key|service_account|BEGIN [A-Z ]*KEY/.test(t)) return 'JSON 키';
    const masked = t.replace(/[A-Za-z0-9_\-]{24,}/g, '•••');
    return masked.length > 40 ? masked.slice(0, 39) + '…' : masked;
}
const save = () => { ctx().saveSettingsDebounced(); scheduleData(); };
const uid = () => Math.random().toString(36).slice(2, 10);

// ------------------------------------------------------------ log storage
//
// The request log lives in its own file in the user's data folder
// (data/<user>/user/files/credit-ledger-data.json), not in settings.json:
// SillyTavern re-sends the whole settings.json on every settings change, so a
// big log there slows everything down. Wallets, balances and prices stay in
// settings. If the file can't be used, everything stays in settings as before.

const DATA_FILE = 'credit-ledger-data.json';
const DATA_SAVE_MS = 1500;
const LOG_KEYS = ['entries', 'errors', 'archive', 'logHole'];
let dataState = 'loading'; // loading | file | legacy
let dataTimer = null;
let dataSig = '';
let dataBytes = 0;

const emptyArchive = () => ({ names: [], wallets: {}, days: {} });

/** Empty fields are dropped from the file; the code treats missing and empty the same. */
const SPARSE_KEYS = new Set(['chat', 'chatId', 'ext', 'keyId', 'host', 'think', 'cached', 'est', 'direct', 'extBy', 'kl', 'cancel']);
function compactEntry(e) {
    const o = {};
    for (const k in e) if (!(SPARSE_KEYS.has(k) && !e[k])) o[k] = e[k];
    return o;
}

function setLogKeysHidden(hidden) {
    for (const k of LOG_KEYS) {
        const v = S[k];
        delete S[k];
        if (hidden) Object.defineProperty(S, k, { value: v, writable: true, enumerable: false, configurable: true });
        else S[k] = v;
    }
}

function toBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
}

function strSig(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
    return `${str.length}:${h >>> 0}`;
}

async function writeData(force = false) {
    clearTimeout(dataTimer);
    dataTimer = null;
    if (dataState !== 'file') return false;
    const body = JSON.stringify({ v: 1, at: Date.now(), logHole: S.logHole || 0, entries: S.entries.map(compactEntry), errors: S.errors, archive: S.archive });
    const sig = strSig(body);
    if (!force && sig === dataSig) return true;
    try {
        const r = await fetch('/api/files/upload', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ name: DATA_FILE, data: toBase64(body) }),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        dataSig = sig;
        dataBytes = body.length;
        return true;
    } catch (e) {
        console.warn('[credit-ledger] could not save the log file', e);
        scheduleData();
        return false;
    }
}

function scheduleData() {
    if (dataState !== 'file' || dataTimer) return;
    dataTimer = setTimeout(() => writeData(), DATA_SAVE_MS);
}

function mergeById(a, b) {
    const m = new Map();
    for (const x of [...(a || []), ...(b || [])]) if (x?.id && !m.has(x.id)) m.set(x.id, x);
    return [...m.values()].sort((x, y) => x.t - y.t);
}

/** Loads the log file and moves an old log out of settings.json into it. */
async function loadData() {
    let file = null;
    try {
        const r = await fetch(`/user/files/${DATA_FILE}?t=${Date.now()}`, { cache: 'no-store' });
        if (r.status === 404) file = {};
        else if (!r.ok) throw new Error(`HTTP ${r.status}`);
        else file = await r.json();
        if (!file || typeof file !== 'object') throw new Error('bad file');
    } catch (e) {
        console.warn('[credit-ledger] log file unavailable, keeping the log in settings', e);
        dataState = 'legacy';
        return;
    }
    // Union: the file, plus anything still in settings (an older version, or requests made while loading).
    S.entries = mergeById(file.entries, S.entries);
    S.errors = mergeById(file.errors, S.errors).slice(-MAX_ERRORS);
    S.archive = file.archive?.days ? file.archive : (S.archive?.days ? S.archive : emptyArchive());
    S.logHole = Math.max(Number(file.logHole) || 0, Number(S.logHole) || 0);
    trimLog();
    dataState = 'file';
    if (await writeData(true)) {
        setLogKeysHidden(true);
        ctx().saveSettingsDebounced();
    } else {
        dataState = 'legacy';
    }
    renderAll();
}

// ------------------------------------------------------------ archive (totals that outlive the log)
//
// Records removed from the log (deleted, or the oldest when it is full) are
// folded into per-day totals by wallet, sender, chat and model, so summaries
// and balances don't change when records go.

let archIdx = null;
function nameId(name) {
    const a = S.archive;
    if (!archIdx || archIdx.src !== a) archIdx = { src: a, map: new Map(a.names.map((n, i) => [n, i])) };
    let i = archIdx.map.get(name);
    if (i === undefined) { i = a.names.push(name) - 1; archIdx.map.set(name, i); }
    return i;
}

const originKey = (e) => `${e.ext || ''}\u0001${e.gen || ''}\u0001${e.direct ? 1 : 0}${e.extBy === 'rule' ? '\u0001r' : ''}`;
function parseOrigin(k) {
    const [ext, gen, direct, by] = String(k).split('\u0001');
    return { ext, gen, direct: direct === '1', extBy: by === 'r' ? 'rule' : '' };
}

function archiveEntries(list) {
    if (!list.length) return;
    if (!S.archive?.days) S.archive = emptyArchive();
    for (const e of list) {
        const day = dayKey(e.t);
        const rows = (S.archive.days[day] ||= []);
        const ids = [nameId(e.w || ''), nameId(originKey(e)), nameId(e.chat || ''), nameId(e.model || '')];
        let row = rows.find(r => r[0] === ids[0] && r[1] === ids[1] && r[2] === ids[2] && r[3] === ids[3]);
        if (!row) rows.push(row = [...ids, 0, 0, 0, 0, 0, 0]);
        const v = entryValue(e);
        row[4]++;
        if (v === null) row[6]++; else row[5] += v;
        row[7] += e.in || 0;
        row[8] += (e.out || 0) + (e.think || 0);
        row[9] += e.cached || 0;
        const w = e.w ? S.wallets.find(x => x.id === e.w) : null;
        if (w) {
            S.archive.wallets[w.id] = { name: w.name, unit: walletUnit(w), rate: rateOf(w) };
            // What came off the balance since the reference balance must keep coming off.
            if (w.base && e.t >= w.base.at && Number.isFinite(e.cost) && Number.isFinite(e.tokenCost)) w.baseCarry = (w.baseCarry || 0) + e.cost;
        }
        S.logHole = Math.max(S.logHole || 0, e.t);
    }
}

/** Keeps the log at MAX_ENTRIES; the overflow goes into the archive. */
function trimLog() {
    const over = S.entries.length - MAX_ENTRIES;
    if (over > 0) archiveEntries(S.entries.splice(0, over));
}

/** True when no record after `at` has been removed from the log. */
const logCompleteAfter = (at) => (S.logHole || 0) <= at;

function deleteEntries(pred) {
    const gone = [];
    const keep = [];
    for (const e of S.entries) (pred(e) ? gone : keep).push(e);
    if (!gone.length) return 0;
    archiveEntries(gone);
    S.entries = keep;
    for (const e of gone) { picked.delete(e.id); cacheSnips.delete(e.id); }
    save();
    renderAll();
    return gone.length;
}

function dayKey(t = Date.now()) {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function hostOf(url) {
    try { return new URL(String(url)).host.toLowerCase(); } catch { return ''; }
}

// Wallet currencies. Token prices are in USD; "rate" converts USD into the
// wallet's currency (editable per wallet — defaults are rough).
const CURRENCIES = [
    { sym: '$', label: '달러 ($)', rate: 1 },
    { sym: '₩', label: '원 (₩)', rate: 1400 },
    { sym: '円', label: '엔 (円)', rate: 150 },
    { sym: '¥', label: '위안 (¥)', rate: 7.2 },
];
const BIG_UNITS = new Set(['₩', '円', '원']);
const SUFFIX_UNITS = new Set(['円', '원']);

function rateOf(w) {
    if (Number.isFinite(w?.rate) && w.rate > 0) return w.rate;
    return CURRENCIES.find(c => c.sym === (w?.unit || '$'))?.rate || 1;
}

function fmt(n, unit = '$') {
    if (n === null || n === undefined || !Number.isFinite(n)) return '—';
    const a = Math.abs(n);
    const digits = BIG_UNITS.has(unit)
        ? (a === 0 ? 0 : a < 10 ? 2 : a < 1000 ? 1 : 0)
        : (a === 0 ? 2 : a < 0.01 ? 5 : a < 1 ? 4 : a < 1000 ? 2 : 0);
    const s = n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    if (!unit) return s;
    if (SUFFIX_UNITS.has(unit)) return `${s}${unit}`;
    return unit.length === 1 && unit !== 'tok' ? `${unit}${s}` : `${s} ${unit}`;
}

function fmtTok(n) {
    if (!Number.isFinite(n)) return '?';
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function timeAgo(t) {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return `${s}초 전`;
    if (s < 3600) return `${Math.round(s / 60)}분 전`;
    if (s < 86400) return `${Math.round(s / 3600)}시간 전`;
    return new Date(t).toLocaleDateString();
}

// ------------------------------------------------------------ wallets

function aliasHosts(w) {
    return (Array.isArray(w.aliases) ? w.aliases : []).map(hostOf).filter(Boolean);
}

function keyLinks(w) {
    return (Array.isArray(w.keys) ? w.keys : []).map(k => k.id).filter(Boolean);
}

/**
 * Which wallet a request belongs to. Order:
 *  1. an address the user tied to a wallet (e.g. a personal Cloudflare Worker)
 *  2. the exact API key the user tied to a wallet (several Vertex accounts)
 *  3. a proxy wallet's own address
 *  4. the type's default wallet — one of that type with no keys tied to it
 */
function walletFor(meta) {
    const host = meta.host;
    if (host) {
        for (const w of S.wallets) if (aliasHosts(w).includes(host)) return w;
    }
    if (meta.keyId && !meta.viaProxy) {
        for (const w of S.wallets) if (keyLinks(w).includes(meta.keyId)) return w;
    }
    for (const w of S.wallets) {
        if ((w.type === 'newapi' || w.type === 'manual') && host && hostOf(w.url) === host) return w;
    }
    if (!meta.viaProxy) {
        const same = S.wallets.filter(w => TYPES[w.type]?.source && TYPES[w.type].source === meta.source);
        return same.find(w => !keyLinks(w).length) || null;
    }
    return null;
}

// ------------------------------------------------------------ active keys

// Which stored key ST will use right now, per slot. ST sends no key id with a
// normal generation — it uses the slot's active key — so we track it here from
// ST's own masked key list (labels and ids only, never values).
const KEY_SLOTS = {
    api_key_vertexai: 'Vertex 키 (Express)',
    vertexai_service_account_json: 'Vertex 서비스 계정',
    api_key_makersuite: 'AI Studio 키',
    api_key_deepseek: 'DeepSeek 키',
};
// Extra slots tracked only for the "per key" view (labels and masked values only).
const VIEW_KEY_SLOTS = {
    api_key_custom: '사용자 지정(Custom) 키',
    api_key_openai: 'OpenAI 키',
    api_key_claude: 'Claude 키',
    api_key_openrouter: 'OpenRouter 키',
};
let activeKeys = {};
let keyInfo = {};

async function refreshActiveKeys() {
    try {
        const res = await fetch('/api/secrets/read', { method: 'POST', headers: ctx().getRequestHeaders() });
        if (!res.ok) return;
        const state = await res.json();
        const act = {};
        const info = {};
        for (const slot of [...Object.keys(KEY_SLOTS), ...Object.keys(VIEW_KEY_SLOTS)]) {
            for (const k of Array.isArray(state?.[slot]) ? state[slot] : []) {
                info[k.id] = { slot, label: safeLabel(k.label), masked: safeMask(k.value, slot), active: !!k.active };
                if (k.active) act[slot] = k.id;
            }
        }
        activeKeys = act;
        keyInfo = info;
    } catch { /* keep the last known state */ }
}

function keySlotFor(body) {
    switch (body.chat_completion_source) {
        case 'vertexai': return body.vertexai_auth_mode === 'full' ? 'vertexai_service_account_json' : 'api_key_vertexai';
        case 'makersuite': return 'api_key_makersuite';
        case 'deepseek': return 'api_key_deepseek';
        case 'custom': return 'api_key_custom';
        case 'openai': return 'api_key_openai';
        case 'claude': return 'api_key_claude';
        case 'openrouter': return 'api_key_openrouter';
        default: return '';
    }
}

// ------------------------------------------------------------ where a request came from

const GEN_TYPES = {
    normal: '일반 답장', swipe: '스와이프', regenerate: '재생성', continue: '이어쓰기',
    impersonate: '대신 쓰기', quiet: '백그라운드', raw: '백그라운드 (직접)',
};
// Built-in extensions, by folder name.
const BUILTIN_EXT = {
    memory: '요약 (Summarize)', expressions: '표정 (Expressions)', 'stable-diffusion': '이미지 생성',
    vectors: '벡터 저장소', translate: '번역', 'quick-reply': '퀵 리플라이', caption: '이미지 캡션',
    tts: 'TTS', 'regex': '정규식', 'token-counter': '토큰 카운터', 'connection-manager': null, 'shared.js': null,
};
// Frames that only pass a request along — never "the caller".
const PASS_THROUGH = new Set(['SillyTavern-CreditLedger']);
let currentGen = null;
const extNames = {};

function onGenStarted(type, _opts, dryRun) {
    if (dryRun) return;
    currentGen = { type: type || 'normal', at: Date.now() };
}
function onGenEnded() { currentGen = null; }

// Names arrive one by one; redraw once after they settle, not once per name.
let nameRenderTimer = null;
function scheduleNameRender() {
    clearTimeout(nameRenderTimer);
    nameRenderTimer = setTimeout(() => { renderLog(); renderWho(); }, 300);
}

async function extDisplayName(folder) {
    if (extNames[folder] !== undefined) return extNames[folder];
    extNames[folder] = folder;
    try {
        const m = await fetch(`/scripts/extensions/third-party/${encodeURIComponent(folder)}/manifest.json`).then(r => r.ok ? r.json() : null);
        if (m?.display_name) extNames[folder] = String(m.display_name).slice(0, 40);
    } catch { /* keep folder name */ }
    scheduleNameRender();
    return extNames[folder];
}

// Extensions seen wrapping window.fetch (retry, logging…). They sit between
// the real caller and our hook on every request, so they are never "the caller".
const fetchWrappers = new Set();
const PROBE_URL = '/__credit-ledger-wrapper-probe__';
let hookFn = null;
let probedFetch = null;

/**
 * Finds exactly which extensions sit on top of our fetch hook: we send a fake
 * request through window.fetch, our hook answers it locally (nothing leaves the
 * browser), and every extension frame between the top and our hook is a wrapper.
 * Re-run whenever window.fetch changes (some extensions re-wrap themselves later).
 */
function probeWrappers() {
    if (!hookFn || window.fetch === probedFetch) return;
    probedFetch = window.fetch;
    if (window.fetch === hookFn) return;
    try { window.fetch(PROBE_URL).catch(() => {}); } catch { /* */ }
}

function learnWrappersFromProbe(stack) {
    const frames = stackFrames(stack);
    let i = 0;
    while (i < frames.length && frames[i].self) i++;
    for (; i < frames.length && !frames[i].self; i++) {
        if (frames[i].tp) fetchWrappers.add(frames[i].tp);
    }
}

// ST functions that send (or lead to) a generation request. Extensions sometimes
// replace them with a wrapper; such a wrapper shows up in the stack under this name.
const CORE_REQUEST_FNS = new Set(['fetch', 'sendRequest', 'processRequest', 'generateRaw', 'generateQuietPrompt', 'Generate', 'callback', 'sendOpenAIRequest']);

function isPatchedCoreFn(line) {
    const s = line.trim();
    let name = '';
    let member = false;
    const v8 = /^at (?:async )?(.+?) \(/.exec(s);
    if (v8) {
        const as = /\[as ([\w$]+)\]$/.exec(v8[1]);
        const full = v8[1].replace(/\s*\[as [\w$]+\]$/, '');
        member = full.includes('.');
        name = as ? as[1] : full.split('.').pop();
        if (as) member = true;
    } else {
        // Firefox / Safari: "name@url"
        const ff = /^([\w$./<]*)@/.exec(s);
        if (ff) { name = ff[1].split(/[./<]/).filter(Boolean).pop() || ''; member = true; }
    }
    return member && CORE_REQUEST_FNS.has(name);
}

/** Splits a stack into frames: { tp: folder } / { bi: folder } / { core: path } / null. */
function stackFrames(stack) {
    const out = [];
    for (const line of stack.split('\n').slice(1)) {
        const tp = /\/scripts\/extensions\/third-party\/([^/]+)\/([^:?#\s)]+)/.exec(line);
        if (tp) {
            let folder = tp[1];
            try { folder = decodeURIComponent(folder); } catch { /* */ }
            if (PASS_THROUGH.has(folder)) { out.push({ self: true }); continue; }
            if (folder === 'ST-ExtensionDoctor' && tp[2] === 'probe.js') continue;
            // An extension's replacement for one of ST's own request functions
            // (e.g. a patched ConnectionManagerRequestService.sendRequest) only passes
            // the call along — the extension that called it is the real sender.
            out.push({ tp: folder, patch: isPatchedCoreFn(line) });
            continue;
        }
        const bi = /\/scripts\/extensions\/([^/]+)\//.exec(line);
        if (bi && bi[1] !== 'third-party') { out.push({ bi: bi[1] }); continue; }
        const core = /https?:\/\/[^/\s]+(\/[^:?#\s)]+\.m?js)/.exec(line);
        if (core) {
            const fn = /^\s*at (?:async )?([\w$.]+)/.exec(line)?.[1] || /^\s*([\w$.]+)@/.exec(line)?.[1] || '';
            out.push({ core: core[1], fn: fn.split('.').pop() });
        }
    }
    return out;
}

/** Finds the extension (if any) whose code started this request. */
function callerFromStack() {
    const old = Error.stackTraceLimit;
    let stack = '';
    try {
        Error.stackTraceLimit = 80;
        stack = String(new Error().stack || '');
    } catch { /* */ } finally {
        Error.stackTraceLimit = old;
    }
    const frames = stackFrames(stack);
    if (window.__creditLedgerDebug) (window.__creditLedgerStacks ||= []).push({ stack, wrappers: [...fetchWrappers] });
    // Drop our own frames at the top.
    let i = 0;
    while (i < frames.length && frames[i].self) i++;
    // The frames right above our hook belong to whoever wrapped fetch after us.
    // If ST's own request code (or another extension) comes after them, they were
    // only passing the request along — remember them as wrappers.
    const run = [];
    let j = i;
    while (j < frames.length && frames[j].tp) run.push(frames[j++].tp);
    if (run.length && j < frames.length) {
        const lastOfRun = run[run.length - 1];
        const next = frames[j];
        const nextIsSender = next.core && /\/scripts\/(openai|textgen-settings|custom-request|nai-settings|kai-settings|horde)\.js$|\/script\.js$/.test(next.core);
        for (const f of run) if (f !== lastOfRun || nextIsSender) fetchWrappers.add(f);
    } else {
        // Ran out of frames: everything but the last folder of the run is a wrapper.
        for (const f of run.slice(0, -1)) fetchWrappers.add(f);
    }
    const route = frames.slice(i).filter(f => f.core && f.fn).slice(0, 5).map(f => f.fn).join('>');
    let viaSlash = false;
    for (let k = i; k < frames.length; k++) {
        const fr = frames[k];
        if (fr.self) continue;
        if (fr.tp) {
            if (fr.patch) continue;
            // A wrapper is skipped only where it wraps; deeper down it may be a real caller.
            if (k < j && fetchWrappers.has(fr.tp)) continue;
            return { kind: 'third', folder: fr.tp, route };
        }
        if (fr.bi && BUILTIN_EXT[fr.bi] !== null) return { kind: 'builtin', label: BUILTIN_EXT[fr.bi] || fr.bi, route };
        if (fr.core && /\/scripts\/slash-commands/.test(fr.core)) viaSlash = true;
    }
    return { kind: viaSlash ? 'slash' : 'none', route };
}

function captureOrigin() {
    const c = ctx();
    let chat = '';
    try {
        if (c.groupId) chat = c.groups?.find(g => g.id === c.groupId)?.name || '그룹 채팅';
        else if (c.characterId !== undefined && c.characters?.[c.characterId]) chat = c.characters[c.characterId].name;
    } catch { /* */ }
    let chatId = '';
    try { chatId = String(c.getCurrentChatId?.() || ''); } catch { /* */ }
    // One generation sends one successful request. Once that is recorded, later
    // requests (or a generation that died without an END event) are not "it".
    const g = currentGen && !currentGen.used && Date.now() - currentGen.at < 10 * 60 * 1000 ? currentGen : null;
    const gen = g ? g.type : 'raw';
    const caller = callerFromStack();
    let ext = '';
    if (caller?.kind === 'third') { ext = caller.folder; extDisplayName(caller.folder); }
    else if (caller?.kind === 'builtin') ext = `@${caller.label}`;
    else if (caller?.kind === 'slash') ext = '@슬래시 명령 / 퀵 리플라이';
    return { chat: String(chat).slice(0, 60), chatId: chatId.slice(0, 120), gen, ext, genRef: g, route: caller?.route || '' };
}

function extLabel(e) {
    if (!e.ext && !e.gen) return '(이전 기록)';
    if (!e.ext) return ['normal', 'swipe', 'regenerate', 'continue', 'impersonate'].includes(e.gen) ? '직접 채팅' : '알 수 없음';
    const mark = e.extBy === 'rule' ? ' (학습)' : '';
    if (e.ext.startsWith('@')) return e.ext.slice(1) + mark;
    if (extNames[e.ext] === undefined) extDisplayName(e.ext);
    return (extNames[e.ext] || e.ext) + mark;
}

// ------------------------------------------------------------ learning "who sent it"
//
// When the caller can't be found, the user can name it. We then remember a
// fingerprint of that request — hashes of its first and last message (an
// extension's own prompt text), its token limit, model and the ST functions it
// went through — and label look-alike requests the same way from then on.
// Only short hashes are kept, never the text itself.

function hashText(s) {
    let h = 0x811c9dc5;
    const str = String(s);
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36);
}

function msgText(m) {
    if (typeof m?.content === 'string') return m.content;
    if (Array.isArray(m?.content)) return m.content.map(p => p?.text || '').join('\n');
    return '';
}

function fingerprint(body, route) {
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const head = msgs.length ? `${msgs[0].role}:${msgText(msgs[0]).slice(0, 300)}` : '';
    const last = msgs.length > 1 ? msgs[msgs.length - 1] : null;
    const tail = last ? `${last.role}:${msgText(last).slice(0, 300)}` : '';
    return {
        h: head ? hashText(head) : '',
        t: tail ? hashText(tail) : '',
        mt: Number(body.max_tokens ?? body.max_completion_tokens) || 0,
        r: String(route || '').slice(0, 200),
    };
}

/** How well a learned rule fits a request (0 = not at all). */
function ruleScore(rule, gen, model, fp) {
    if (!fp || rule.gen !== gen) return 0;
    if (rule.r && fp.r && rule.r !== fp.r) return 0;
    let s = 0;
    if (rule.t && rule.t === fp.t) s += 3;
    if (rule.h && rule.h === fp.h) s += 2;
    if (rule.mt && rule.mt === fp.mt) s += 1;
    if (rule.model && rule.model === model) s += 1;
    return s >= 3 ? s : 0;
}

function findRule(gen, model, fp) {
    let best = null;
    let bestScore = 0;
    for (const rule of S.originRules) {
        const sc = ruleScore(rule, gen, model, fp);
        if (sc > bestScore || (sc && sc === bestScore && rule.at > best.at)) { best = rule; bestScore = sc; }
    }
    return best;
}

/** Labels unknown-sender entries (new or old) from the learned rules. */
function applyRules(entries) {
    let n = 0;
    for (const e of entries) {
        if (!e.fp || (e.ext && e.extBy !== 'rule')) continue;
        const rule = findRule(e.gen, e.model, e.fp);
        const ext = rule ? rule.ext : '';
        if (rule && e.ext !== ext) { e.ext = ext; e.extBy = 'rule'; n++; }
        else if (!rule && e.extBy === 'rule') { e.ext = ''; delete e.extBy; n++; }
    }
    return n;
}

let installedCache = null;

/** Installed extensions for the "who?" picker. Cached; names load in parallel. */
function installedExtensions() {
    if (!installedCache) installedCache = loadInstalledExtensions().catch(() => { installedCache = null; return []; });
    return installedCache;
}

async function loadInstalledExtensions() {
    const list = [];
    try {
        const res = await fetch('/api/extensions/discover', { headers: ctx().getRequestHeaders() });
        const found = res.ok ? await res.json() : [];
        for (const x of Array.isArray(found) ? found : []) {
            const name = String(x?.name || '');
            if (!name.startsWith('third-party/')) continue;
            const folder = name.slice('third-party/'.length);
            if (PASS_THROUGH.has(folder)) continue;
            list.push({ value: folder, label: folder });
        }
        await Promise.all(list.map(async x => { x.label = await extDisplayName(x.value); }));
    } catch { /* fall back to built-ins only */ }
    list.sort((a, b) => a.label.localeCompare(b.label, 'ko'));
    for (const label of new Set(Object.values(BUILTIN_EXT).filter(Boolean))) list.push({ value: `@${label}`, label: `${label} (기본 확장)` });
    list.push({ value: '@슬래시 명령 / 퀵 리플라이', label: '슬래시 명령 / 퀵 리플라이' });
    return list;
}

/** Lets the user say which extension sent a request, and learn from it. */
async function labelEntry(e) {
    const { Popup, POPUP_TYPE } = ctx();
    if (labelEntry.busy) return;
    labelEntry.busy = true;
    let exts;
    try {
        document.body.style.cursor = 'progress';
        exts = await installedExtensions();
    } finally {
        document.body.style.cursor = '';
        labelEntry.busy = false;
    }
    const sel = el('select', { class: 'text_pole' },
        el('option', { value: '', text: '— 고르세요 —' }),
        ...exts.map(x => el('option', { value: x.value, text: x.label, selected: e.ext === x.value })),
        el('option', { value: '@@custom', text: '직접 입력…' }),
        el('option', { value: '@@clear', text: '(지정 취소 — 알 수 없음으로)' }));
    const custom = el('input', { class: 'text_pole', type: 'text', placeholder: '이름 (예: 내 QR 스크립트)', hidden: true });
    sel.addEventListener('change', () => { custom.hidden = sel.value !== '@@custom'; });
    const learn = el('input', { type: 'checkbox', checked: !!e.fp });
    if (!e.fp) learn.disabled = true;
    const box = el('div', { class: 'cl-root', style: 'text-align:left' },
        el('h3', { text: '이 요청은 어느 확장이 보냈나요?' }),
        el('div', { class: 'cl-note', text: `${new Date(e.t).toLocaleString()} · ${e.model} · 입력 ${fmtTok(e.in)} / 출력 ${fmtTok(e.out)} · ${GEN_TYPES[e.gen] || ''}` }),
        sel, custom,
        e.fp ? el('label', { class: 'checkbox_label' }, learn, document.createTextNode(' 비슷한 요청도 앞으로 이 확장으로 표시 (학습)')) : null,
        el('div', { class: e.fp ? 'cl-note' : 'cl-note cl-warn-text', text: e.fp
            ? '같은 확장은 보통 매번 비슷한 지시문을 보내요. 그 지시문의 지문(짧은 해시)만 저장해서 다음부터 알아봐요. 내용 자체는 저장하지 않아요.'
            : '⚠️ 1.0.9 업데이트 전에 쌓인 기록이라 학습에 쓸 지문이 없어요. 이 줄 이름만 바뀌어요. 업데이트 후 새로 생긴 "알 수 없음" 기록에서 고르면 학습까지 돼요.' }));
    const ok = await themedPopup(new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: '저장', cancelButton: '취소' })).show();
    if (!ok) return;
    let ext = sel.value;
    if (ext === '@@custom') {
        const name = custom.value.trim().slice(0, 40);
        if (!name) { toastr.warning('이름을 입력해주세요.'); return; }
        ext = `@${name}`;
    }
    if (!ext) return;
    if (ext === '@@clear') {
        e.ext = ''; delete e.extBy;
        if (e.fp) S.originRules = S.originRules.filter(r => !(r.gen === e.gen && r.h === e.fp.h && r.t === e.fp.t && (r.r || '') === (e.fp.r || '')));
    } else {
        e.ext = ext;
        e.extBy = 'user';
        if (ext.startsWith('@') === false) extDisplayName(ext);
        if (e.fp && learn.checked) {
            const same = S.originRules.find(r => r.gen === e.gen && r.h === e.fp.h && r.t === e.fp.t && (r.r || '') === (e.fp.r || ''));
            if (same) { same.ext = ext; same.at = Date.now(); same.model = e.model; same.mt = e.fp.mt; }
            else S.originRules.push({ id: uid(), ext, gen: e.gen, model: e.model, ...e.fp, at: Date.now(), hits: 0 });
            if (S.originRules.length > 100) S.originRules.splice(0, S.originRules.length - 100);
        }
    }
    const n = applyRules(S.entries);
    save();
    renderAll();
    if (n) toastr.info(`비슷한 이전 기록 ${n}건도 같이 바꿨어요.`, '💳 크레딧 장부');
}

function originText(e, opts = S) {
    const parts = [];
    if (opts.showChat && e.chat) parts.push(`💬 ${e.chat}`);
    if (opts.showExt) parts.push(extLabel(e));
    if (opts.showGen && e.gen) parts.push(e.direct ? '🌐 외부 API 직접 호출' : (GEN_TYPES[e.gen] || e.gen));
    if (e.cancel) parts.push(e.cancel === 'early' ? '⛔ 답 오기 전 취소' : '⛔ 중간에 멈춤');
    if (opts.showModel && e.model) parts.push(e.model);
    return parts.join(' · ');
}

function keyName(id) {
    const k = keyInfo[id];
    return k ? `${k.label} (${k.masked})` : '지워진 키';
}

function walletUnit(w) {
    if (TYPES[w.type]?.lookup) return w.real?.unit || w.unit || '';
    return w.unit || '$';
}

function remainingOf(w) {
    if (TYPES[w.type]?.lookup) {
        if (!w.real) return { value: null, kind: 'none' };
        if (w.real.unlimited) return { value: null, kind: 'unlimited' };
        return { value: w.real.remaining, kind: 'real', at: w.real.at };
    }
    if (!w.base || !Number.isFinite(w.base.amount)) return { value: null, kind: 'none' };
    return { value: w.base.amount - (w.spentSinceBase || 0), kind: 'est' };
}

// What a wallet card shows in big: the balance, or the total spent so far.
const DISPLAY_MODES = [
    ['auto', '자동 (잔액을 모르면 누적 사용액)'],
    ['balance', '남은 잔액'],
    ['spent', '누적 사용액'],
];

/** Lifetime spend: the server's own counter for lookup wallets when it has one, else the ledger's. */
function spentTotalOf(w) {
    if (TYPES[w.type]?.lookup && Number.isFinite(w.real?.used)) return { value: w.real.used, kind: 'server', at: w.real.at };
    return { value: Number.isFinite(w.totalSpent) ? w.totalSpent : 0, kind: 'ledger', since: w.totalSince || 0 };
}

function showsSpent(w) {
    const m = w.display || 'auto';
    if (m === 'spent') return true;
    if (m === 'balance') return false;
    return remainingOf(w).value === null;
}

function spentSinceText(tot) {
    if (tot.kind === 'server') return '서버가 알려준 누적 사용';
    return tot.since ? `장부 기준 · ${new Date(tot.since).toLocaleDateString()}부터` : '장부 기준';
}

function remainingText(w, long = false) {
    const rem = remainingOf(w);
    const unit = walletUnit(w);
    if (rem.kind === 'real') return fmt(rem.value, unit);
    if (rem.kind === 'est') return `~${fmt(rem.value, unit)}`;
    if (rem.kind === 'unlimited') return long ? '무제한 키 (잔액 대신 사용액만 보여요)' : '무제한 키';
    if (!long) return '잔액 미설정';
    return TYPES[w.type]?.lookup ? '아직 조회 안 함' : '시작 잔액을 입력해주세요';
}

function addDaily(w, cost, t = Date.now()) {
    if (!Number.isFinite(cost) || cost <= 0) return;
    w.daily = w.daily || {};
    const k = dayKey(t);
    w.daily[k] = (w.daily[k] || 0) + cost;
    w.totalSpent = (Number.isFinite(w.totalSpent) ? w.totalSpent : 0) + cost;
    if (!w.totalSince) w.totalSince = t;
    const keys = Object.keys(w.daily).sort();
    while (keys.length > DAILY_KEEP_DAYS) delete w.daily[keys.shift()];
}

function spendStats(w) {
    const today = dayKey();
    const month = today.slice(0, 7);
    let t = 0;
    let m = 0;
    for (const [k, v] of Object.entries(w.daily || {})) {
        if (k === today) t += v;
        if (k.startsWith(month)) m += v;
    }
    return { today: t, month: m };
}

// ------------------------------------------------------------ pricing

function priceValidOn(p, day) {
    return (!p.from || day >= p.from) && (!p.to || day <= p.to);
}

function priceFor(model, t = Date.now()) {
    const id = String(model || '').toLowerCase().replace(/^models\//, '').split('/').pop();
    const day = dayKey(t);
    let best = null;
    let bestScore = -1;
    for (const p of S.prices) {
        const key = String(p.model || '').toLowerCase().trim();
        if (!key || !id.startsWith(key) || !priceValidOn(p, day)) continue;
        // Longer name wins; at equal length a dated row beats an open-ended one.
        const score = key.length * 10 + (p.from || p.to ? 1 : 0);
        if (score > bestScore) { best = { ...p, model: key }; bestScore = score; }
    }
    return best;
}

function costFromTokens(model, u, t = Date.now()) {
    const p = priceFor(model, t);
    if (!p) return null;
    const over = p.over && u.in > p.over;
    const pin = over && Number.isFinite(p.in2) ? p.in2 : p.in;
    const pout = over && Number.isFinite(p.out2) ? p.out2 : p.out;
    const cached = Math.min(u.cached || 0, u.in || 0);
    const pc = Number.isFinite(p.cached) ? p.cached : pin;
    return ((u.in - cached) * pin + cached * pc + ((u.out || 0) + (u.think || 0)) * pout) / 1e6;
}

// ------------------------------------------------------------ capture

// AI endpoints an extension may call directly from the browser, bypassing ST.
const DIRECT_PATHS = [
    /\/chat\/completions\/?$/i,
    /\/v1\/messages\/?$/i,
    /\/models\/[^/?:]+:(stream)?generatecontent\/?$/i,
];
const DIRECT_SOURCE = {
    'generativelanguage.googleapis.com': 'makersuite',
    'aiplatform.googleapis.com': 'vertexai',
    'api.deepseek.com': 'deepseek',
};

/** Text of a request body in any of the common formats (for token estimates). */
function promptTextOf(body) {
    const parts = [];
    const sys = body.system ?? body.systemInstruction ?? body.system_instruction;
    if (typeof sys === 'string') parts.push(sys);
    else if (Array.isArray(sys)) parts.push(sys.map(p => typeof p === 'string' ? p : p?.text || '').join('\n'));
    else if (Array.isArray(sys?.parts)) parts.push(sys.parts.map(p => p?.text || '').join('\n'));
    if (Array.isArray(body.messages)) parts.push(textOfMessages(body.messages));
    if (Array.isArray(body.contents)) parts.push(body.contents.map(c => (c?.parts || []).map(p => p?.text || '').join('\n')).join('\n'));
    if (typeof body.prompt === 'string') parts.push(body.prompt);
    else if (Array.isArray(body.prompt)) parts.push(textOfMessages(body.prompt));
    return parts.join('\n');
}

/** A generation request an extension sends straight to an AI service (or ST's text-completion endpoint). */
function inspectDirect(url, init) {
    if (String(init?.method || 'GET').toUpperCase() !== 'POST' || typeof init?.body !== 'string') return null;
    let u;
    try { u = new URL(String(url), location.origin); } catch { return null; }
    const same = u.origin === location.origin;
    let source;
    let host = '';
    if (same) {
        if (!u.pathname.includes('/api/backends/text-completions/generate')) return null;
        source = 'textgen';
    } else {
        if (!DIRECT_PATHS.some(rx => rx.test(u.pathname))) return null;
        host = u.host.toLowerCase();
        source = DIRECT_SOURCE[host] || 'direct';
    }
    let body;
    try { body = JSON.parse(init.body); } catch { return null; }
    if (same) host = hostOf(body.api_server || '');
    const model = String(body.model || /\/models\/([^/?:]+):/i.exec(u.pathname)?.[1] || '');
    let origin = {};
    try { probeWrappers(); } catch { /* */ }
    try { origin = captureOrigin(); } catch { /* */ }
    // ST's own generation never goes out this way, so it can't be "the chat".
    origin.gen = 'raw';
    origin.genRef = null;
    let fp = null;
    try { fp = fingerprint(body, origin.route); } catch { /* */ }
    return {
        source, model, host, viaProxy: false, keyId: '', origin, fp, direct: true,
        stream: !!body.stream || /streamgeneratecontent/i.test(u.pathname),
        messages: body.messages, promptText: promptTextOf(body), t: Date.now(),
    };
}

function inspectRequest(input, init) {
    const url = typeof input === 'string' ? input : input?.url;
    if (!url) return null;
    if (!String(url).includes(GEN_PATH)) return inspectDirect(url, init);
    if (typeof init?.body !== 'string') return null;
    const body = JSON.parse(init.body);
    const source = String(body.chat_completion_source || '');
    const viaProxy = !!body.reverse_proxy;
    let host = '';
    if (source === 'custom') host = hostOf(body.custom_url);
    else if (viaProxy) host = hostOf(body.reverse_proxy);
    const slot = viaProxy ? '' : keySlotFor(body);
    const keyId = slot ? (body.secret_id || activeKeys[slot] || '') : '';
    let origin = {};
    try { probeWrappers(); } catch { /* */ }
    try { origin = captureOrigin(); } catch { /* never block a request */ }
    let fp = null;
    try { fp = fingerprint(body, origin.route); } catch { /* */ }
    return { source, model: String(body.model || ''), host, viaProxy, keyId, origin, fp, stream: !!body.stream, messages: body.messages, t: Date.now() };
}

function readGeminiUsage(o) {
    const u = o?.usageMetadata;
    if (!u) return null;
    return {
        in: Number(u.promptTokenCount) || 0,
        out: Number(u.candidatesTokenCount) || 0,
        think: Number(u.thoughtsTokenCount) || 0,
        cached: Number(u.cachedContentTokenCount) || 0,
    };
}

function readOpenAiUsage(o) {
    const u = o?.usage;
    if (!u || typeof u !== 'object') return null;
    const inTok = Number(u.prompt_tokens ?? u.input_tokens) || 0;
    const outTok = Number(u.completion_tokens ?? u.output_tokens) || 0;
    const think = Number(u.completion_tokens_details?.reasoning_tokens) || 0;
    return {
        in: inTok,
        out: Math.max(0, outTok - think),
        think,
        cached: Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens) || 0,
    };
}

function textOfMessages(messages) {
    if (!Array.isArray(messages)) return '';
    return messages.map(m => {
        if (typeof m?.content === 'string') return m.content;
        if (Array.isArray(m?.content)) return m.content.map(p => p?.text || '').join('\n');
        return '';
    }).join('\n');
}

async function estimateUsage(meta, outText) {
    const c = ctx();
    const count = async (s) => {
        s = String(s || '');
        // Long prompts: use the characters-per-token learned from exact replies
        // instead of sending the whole prompt to the server tokenizer again.
        if (s.length > 4000 && S.tokRatio > 0.5) return Math.ceil(s.length / S.tokRatio);
        try { return await c.getTokenCountAsync(s); } catch { return Math.ceil(s.length / 3); }
    };
    return { in: await count(meta.promptText ?? textOfMessages(meta.messages)), out: await count(outText || ''), think: 0, cached: 0 };
}

/** Usage arrives in pieces (Anthropic) or cumulatively (Gemini): keep the largest of each. */
function mergeUsage(a, b) {
    if (!a) return { ...b };
    return {
        in: Math.max(a.in || 0, b.in || 0),
        out: Math.max(a.out || 0, b.out || 0),
        think: Math.max(a.think || 0, b.think || 0),
        cached: Math.max(a.cached || 0, b.cached || 0),
    };
}

// ------------------------------------------------------------ failed requests
//
// Google does not bill requests that fail with a 4xx/5xx error, so these are
// kept apart from the spend log and never touch a balance.

const ERR_KINDS = {
    rate: ['요청 한도 초과 (429)', '돈 안 나가요. 짧은 시간에 너무 많이 보냈거나 분당 한도에 걸렸어요.'],
    busy: ['서버 과부하 (503)', '돈 안 나가요. 서버가 바빠서 거절했어요. 잠시 뒤 다시 보내면 돼요.'],
    server: ['서버 오류 (500)', '돈 안 나가요. 서비스 쪽 내부 오류예요.'],
    timeout: ['시간 초과', '보통 안 나가요. 다만 중간 서버가 먼저 끊고 구글은 계속 답을 만들었다면 청구됐을 수 있어요.'],
    auth: ['키·권한 오류 (401/403)', '돈 안 나가요. 키가 틀렸거나 권한·결제 설정 문제예요.'],
    money: ['잔액·결제 문제', '돈 안 나가요. 잔액이 없거나 결제 계정 문제예요.'],
    bad: ['잘못된 요청 (400)', '돈 안 나가요. 설정(모델 이름, 파라미터 등)이 맞지 않아요.'],
    notfound: ['모델·주소 없음 (404)', '돈 안 나가요. 모델 이름이나 주소를 확인하세요.'],
    blocked: ['프롬프트 차단', '입력 요금이 청구될 수 있어요. 안전 필터가 프롬프트를 막았어요.'],
    empty: ['빈 답', '청구될 수 있어요. 모델이 생각만 하고 글을 안 냈거나 필터에 걸렸어요.'],
    network: ['연결 실패', '요청이 서버에 닿지 않았다면 돈 안 나가요.'],
    other: ['기타 오류', '보통 돈 안 나가요.'],
};
const errLabel = (k) => (ERR_KINDS[k] || ERR_KINDS.other)[0];

function errInfo(body) {
    const o = Array.isArray(body) ? body[0] : body;
    const er = o?.error;
    if (er && typeof er === 'object') return { code: Number(er.code) || 0, st: String(er.status || er.type || ''), msg: String(er.message || '') };
    return { code: 0, st: '', msg: typeof er === 'string' ? er : typeof o?.message === 'string' ? o.message : typeof body === 'string' ? body : '' };
}

function classifyError(status, info) {
    const c = info.code || status;
    const t = `${info.st} ${info.msg}`.toLowerCase();
    if (/prompt was blocked|blockreason|prohibited_content/.test(t)) return 'blocked';
    if (/candidate text empty|no candidate/.test(t)) return 'empty';
    if (c === 429 || /resource_exhausted|rate.?limit|too many requests/.test(t)) return 'rate';
    if ([408, 504, 524].includes(c) || /deadline_exceeded|timed? ?out|timeout/.test(t)) return 'timeout';
    if (c === 503 || c === 529 || /unavailable|overloaded/.test(t)) return 'busy';
    if (c === 402 || /insufficient|balance|billing|余额|额度/.test(t)) return 'money';
    if (c === 401 || c === 403 || /permission_denied|unauthenticated|api key not valid|invalid api key|无效的令牌/.test(t)) return 'auth';
    if (info.st === 'network') return 'network';
    if (c === 404 || /not_found/.test(t)) return 'notfound';
    if (c === 400 || /invalid_argument/.test(t)) return 'bad';
    if (c >= 500) return 'server';
    return 'other';
}

/** Error text without addresses, project ids, e-mails or anything key-like. */
function cleanMsg(m) {
    return String(m || '')
        .replace(/https?:\/\/[^\s"'<>)]+/g, (u) => { try { return maskHost(new URL(u).host); } catch { return '[주소]'; } })
        .replace(/projects\/[^/\s"']+/g, 'projects/•••')
        .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '•••@•••')
        .replace(/[A-Za-z0-9_\-]{24,}/g, '•••')
        .replace(/\s+/g, ' ').trim().slice(0, 200);
}

function recordError(meta, status, info) {
    if (meta.origin?.genRef) meta.origin.genRef.used = true;
    const w = walletFor(meta);
    const err = {
        id: uid(),
        t: Date.now(),
        w: w?.id || null,
        src: meta.source,
        host: meta.host,
        keyId: meta.keyId || '',
        chat: meta.origin?.chat || '',
        gen: meta.origin?.gen || '',
        ext: meta.origin?.ext || '',
        model: meta.model,
        err: classifyError(status, info),
        code: info.code || status || 0,
        msg: cleanMsg(info.msg),
    };
    if (meta.direct) err.direct = true;
    if (!err.ext && meta.fp) {
        const rule = findRule(err.gen, err.model, meta.fp);
        if (rule) err.ext = rule.ext;
    }
    S.errors.push(err);
    if (S.errors.length > MAX_ERRORS) S.errors.splice(0, S.errors.length - MAX_ERRORS);
    save();
    renderAll();
}

async function handleError(meta, res) {
    let text = '';
    try { text = (await res.text()).slice(0, 4000); } catch { /* */ }
    let body = text;
    try { body = JSON.parse(text); } catch { /* plain text */ }
    recordError(meta, res.status, errInfo(body));
}

async function handleResponse(meta, res) {
    if (!res.ok) return handleError(meta, res);
    if (meta.origin?.genRef) meta.origin.genRef.used = true;
    let usage = null;
    let outText = '';
    const ctype = res.headers.get('content-type') || '';
    let streamErr = null;
    if (meta.stream && !ctype.includes('application/json')) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        const onLine = (line) => {
            if (!line.startsWith('data:')) return;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') return;
            let o;
            try { o = JSON.parse(data); } catch { return; }
            const u = readGeminiUsage(o) || readOpenAiUsage(o) || readOpenAiUsage(o?.message);
            if (u) usage = mergeUsage(usage, u);
            if (o?.error && !streamErr) streamErr = errInfo(o);
            if (o?.type === 'content_block_delta' && typeof o.delta?.text === 'string') outText += o.delta.text;
            const parts = o?.candidates?.[0]?.content?.parts;
            if (Array.isArray(parts)) outText += parts.filter(p => !p.thought).map(p => p.text || '').join('');
            const delta = o?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string') outText += delta;
        };
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                let i;
                while ((i = buf.indexOf('\n')) >= 0) {
                    onLine(buf.slice(0, i).trimEnd());
                    buf = buf.slice(i + 1);
                }
            }
            if (buf) onLine(buf.trim());
        } catch {
            // Stopped mid-stream — whatever usage we saw is still useful.
            meta.cancel = 'mid';
        }
    } else {
        let j = null;
        try { j = await res.json(); } catch { return; }
        const hasError = (o) => o?.error && !readGeminiUsage(o) && !readOpenAiUsage(o);
        if (hasError(j) || (Array.isArray(j) && j.length && j.every(hasError))) return recordError(meta, 200, errInfo(j));
        const list = Array.isArray(j) ? j : [j];
        for (const o of list) {
            const u = readGeminiUsage(o) || readOpenAiUsage(o);
            if (u) usage = mergeUsage(usage, u);
            const parts = o?.candidates?.[0]?.content?.parts;
            if (Array.isArray(parts)) outText += parts.filter(p => !p.thought).map(p => p.text || '').join('');
            if (Array.isArray(o?.content)) outText += o.content.map(p => p?.text || '').join('');
        }
        outText ||= j?.choices?.[0]?.message?.content || '';
    }
    if (streamErr && !usage && !outText) return recordError(meta, 200, streamErr);
    let estimated = false;
    if (!usage) {
        usage = await estimateUsage(meta, outText);
        estimated = true;
    }
    record(meta, usage, estimated);
}

/** A request cancelled before any reply: Google may still bill the prompt it already read. */
async function handleCancelled(meta) {
    if (meta.origin?.genRef) meta.origin.genRef.used = true;
    meta.cancel = 'early';
    const usage = await estimateUsage(meta, '');
    record(meta, usage, true);
}

/** Correction multiplier learned from the user's balance corrections. */
function calibFactor(w) {
    const f = w?.calib?.factor;
    return S.autoCalib && Number.isFinite(f) && f > 0 ? f : 1;
}

/** Adds a token-priced cost to a non-lookup wallet. Returns the adjusted cost. */
function chargeTokens(w, tokenCost, t) {
    const local = tokenCost * rateOf(w);
    const adj = local * calibFactor(w);
    if (!w.base || t >= w.base.at) {
        w.spentSinceBase = (w.spentSinceBase || 0) + adj;
        w.rawSinceBase = (w.rawSinceBase || 0) + local;
        w.estCalls = (w.estCalls || 0) + 1;
    }
    addDaily(w, adj, t);
    return adj;
}

function notifyWithdraw(w, amount, entries = []) {
    if (!S.notify || !w || !Number.isFinite(amount) || amount <= 0) return;
    const unit = walletUnit(w);
    const rem = remainingOf(w);
    const remText = rem.kind === 'real' ? fmt(rem.value, unit) : rem.kind === 'est' ? `~${fmt(rem.value, unit)}` : '';
    const calls = entries.length || 1;
    const what = calls > 1 ? ` (최근 ${calls}회 합계)` : '';
    const line1 = `−${fmt(amount, unit)}${what}${remText ? ` · 잔액 ${remText}` : ''}`;
    const origins = [...new Set(entries.map(e => originText(e)).filter(Boolean))];
    const line2 = origins.length > 2 ? `${origins.slice(0, 2).join(' / ')} 외 ${origins.length - 2}곳` : origins.join(' / ');
    const html = escapeHtml(line1) + (line2 ? `<br><small>📍 ${escapeHtml(line2)}</small>` : '');
    try {
        toastr.info(html, `💳 ${escapeHtml(w.name)} 출금`, { timeOut: 5000, extendedTimeOut: 2000, toastClass: 'toast cl-bank-toast', preventDuplicates: false, escapeHtml: false });
    } catch { /* ignore */ }
}

// ------------------------------------------------------------ pre-send estimate
//
// Builds the next prompt the way ST would (a "dry run": nothing is sent), counts
// its tokens locally, and prices it with this model's recent averages for
// output, thinking and cache hits.

let estimating = false;

async function buildNextPrompt() {
    const c = ctx();
    const { eventSource, event_types } = c;
    let data = null;
    const grab = (d, dryRun) => { if (dryRun && d) data = d; };
    eventSource.on(event_types.GENERATE_AFTER_DATA, grab);
    try {
        await c.generate('normal', {}, true);
    } finally {
        eventSource.removeListener(event_types.GENERATE_AFTER_DATA, grab);
    }
    return data;
}

function recentChatStats(model) {
    const chatGens = ['normal', 'swipe', 'regenerate', 'continue'];
    const pick = (same) => S.entries.filter(e => chatGens.includes(e.gen) && !e.direct && (!same || e.model === model)).slice(-20);
    let list = pick(true);
    const sameModel = list.length > 0;
    if (!list.length) list = pick(false);
    const exact = list.filter(e => !e.est);
    const avg = (arr, f) => arr.length ? arr.reduce((a, e) => a + f(e), 0) / arr.length : 0;
    return {
        n: list.length,
        sameModel,
        out: Math.round(avg(list, e => e.out || 0)),
        think: Math.round(avg(exact, e => e.think || 0)),
        cacheRatio: exact.length ? Math.min(0.99, avg(exact.filter(e => e.in > 0), e => (e.cached || 0) / e.in)) : 0,
    };
}

async function estimateNext() {
    const c = ctx();
    if (estimating) return;
    if (c.mainApi && c.mainApi !== 'openai') { toastr.info('지금은 Chat Completion 연결에서만 계산할 수 있어요.', '💳 크레딧 장부'); return; }
    if (currentGen && !currentGen.used) { toastr.info('생성 중이에요. 끝난 뒤에 다시 눌러주세요.', '💳 크레딧 장부'); return; }
    if (c.characterId === undefined && !c.groupId) { toastr.info('채팅을 먼저 열어주세요.', '💳 크레딧 장부'); return; }
    estimating = true;
    const busy = toastr.info('프롬프트를 만들어 토큰을 세는 중… (AI는 부르지 않아요)', '🧮 비용 계산', { timeOut: 0 });
    try {
        const data = await buildNextPrompt();
        if (!data) throw new Error('프롬프트를 만들지 못했어요.');
        const typed = String(document.getElementById('send_textarea')?.value || '');
        const count = async (t) => { try { return await c.getTokenCountAsync(t); } catch { return Math.ceil(t.length / 3); } };
        const inTok = await count(promptTextOf(data) + (typed ? `\n${typed}` : ''));
        const model = String(data.model || c.getChatCompletionModel?.() || '');
        const st = recentChatStats(model);
        const maxOut = Number(data.max_tokens ?? data.max_completion_tokens ?? c.chatCompletionSettings?.openai_max_tokens) || 0;
        const outTyp = st.out || Math.min(maxOut || 1000, 1000);
        // The dry run's data has no connection details; take them from the API settings.
        const conn = { ...(c.chatCompletionSettings || {}), ...data };
        const source = String(conn.chat_completion_source || '');
        const viaProxy = !!conn.reverse_proxy;
        let host = '';
        if (source === 'custom') host = hostOf(conn.custom_url);
        else if (viaProxy) host = hostOf(conn.reverse_proxy);
        const slot = viaProxy ? '' : keySlotFor(conn);
        const w = walletFor({ source, host, viaProxy, keyId: slot ? (conn.secret_id || activeKeys[slot] || '') : '' });
        const typical = costFromTokens(model, { in: inTok, out: outTyp, think: st.think, cached: Math.round(inTok * st.cacheRatio) });
        const maxAll = Math.max(maxOut, outTyp);
        const worst = costFromTokens(model, { in: inTok, out: maxAll, think: st.think, cached: 0 });
        showEstimate({ model, inTok, typed: !!typed, st, outTyp, maxOut: maxAll, typical, worst, w });
    } catch (e) {
        toastr.error(String(e?.message || e), '🧮 비용 계산');
    } finally {
        estimating = false;
        try { toastr.clear(busy); } catch { /* */ }
    }
}

function showEstimate(r) {
    const { w, st } = r;
    const lookup = w && TYPES[w.type]?.lookup;
    const unit = w && !lookup ? walletUnit(w) : '$';
    const k = w && !lookup ? unitRate(w) * calibFactor(w) : 1;
    const money = (usd) => usd === null ? '단가 없음' : fmt(usd * k, unit);
    const rows = [
        ['모델', r.model || '알 수 없음'],
        ['지갑', w ? w.name : '연결된 지갑 없음'],
        ['보낼 입력', `${r.inTok.toLocaleString()} 토큰${r.typed ? ' (입력창 글 포함)' : ''}`],
        ['예상 출력', `${r.outTyp.toLocaleString()} 토큰${st.think ? ` + 생각 ${st.think.toLocaleString()}` : ''}${st.n ? ` (최근 ${st.n}회 평균${st.sameModel ? '' : ', 다른 모델 포함'})` : ' (기록이 없어 대충 잡은 값)'}`],
        ['캐시 적중', st.cacheRatio ? `약 ${Math.round(st.cacheRatio * 100)}% (최근 기록 기준)` : '없음으로 계산'],
    ];
    const box = el('div', { class: 'cl-root cl-report' },
        el('h3', { text: '🧮 지금 보내면' }),
        el('div', { class: 'cl-big', text: `약 ${money(r.typical)}` }),
        el('div', { class: 'cl-sub', text: `최대 ${money(r.worst)} (캐시 없이 출력을 끝까지 다 쓸 때${r.maxOut ? `: ${r.maxOut.toLocaleString()} 토큰` : ''})` }),
        el('table', { class: 'cl-table' }, ...rows.map(([a, b]) => el('tr', {}, el('th', { text: a }), el('td', { text: b })))),
        el('div', { class: 'cl-note', text: '스와이프·재생성도 한 번에 거의 같은 금액이에요. AI를 부르지 않고 실리태번이 만들 프롬프트를 미리 조립해서 세기만 했어요.' }),
        lookup ? el('div', { class: 'cl-note', text: '이 지갑은 잔액 조회형이라 달러 단가로만 보여줘요. 실제 차감은 프록시 요금제를 따라요.' }) : null,
        r.typical === null ? el('div', { class: 'cl-note cl-warn-text', text: '단가표에 이 모델이 없어요. "단가표" 탭에서 추가하면 금액이 나와요.' }) : null);
    const rem = w && !lookup ? remainingOf(w) : null;
    if (rem?.value !== null && rem?.value !== undefined && r.typical) {
        const times = Math.floor(rem.value / (r.typical * k));
        box.append(el('div', { class: 'cl-note', text: `남은 잔액 ${fmt(rem.value, unit)} → 이대로면 약 ${times.toLocaleString()}번 더 보낼 수 있어요.` }));
    }
    const { Popup, POPUP_TYPE } = ctx();
    themedPopup(new Popup(box, POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true })).show();
}

// ------------------------------------------------------------ budget

/** Units of the wallet's currency per 1 USD. */
function unitRate(w) {
    if (Number.isFinite(w?.rate) && w.rate > 0) return w.rate;
    return CURRENCIES.find(c => c.sym === walletUnit(w))?.rate || 1;
}

/** Units of the budget currency per 1 USD: a wallet's own rate if one uses it, else the default. */
function budgetRate() {
    const cur = S.budgetCur || '₩';
    const w = S.wallets.find(x => walletUnit(x) === cur && Number.isFinite(x.rate) && x.rate > 0);
    return w ? w.rate : (CURRENCIES.find(c => c.sym === cur)?.rate || 1);
}

/** Spend across all wallets today / this month, in the budget currency. */
function budgetSpend() {
    let today = 0;
    let month = 0;
    for (const w of S.wallets) {
        const st = spendStats(w);
        const k = budgetRate() / unitRate(w);
        today += st.today * k;
        month += st.month * k;
    }
    return { today, month };
}

function checkBudget() {
    if (!(S.budgetDay > 0) && !(S.budgetMonth > 0)) return;
    const sp = budgetSpend();
    const day = dayKey();
    const cur = S.budgetCur || '₩';
    const flags = S.budgetFlags || (S.budgetFlags = {});
    for (const k of Object.keys(flags)) if (!k.includes(day) && !k.includes(`m:${day.slice(0, 7)}`)) delete flags[k];
    const check = (limit, spent, label, key) => {
        if (!(limit > 0)) return;
        const pct = spent / limit * 100;
        for (const th of [100, 80]) {
            if (pct < th) continue;
            const f = `${key}:${th}`;
            if (flags[f]) break;
            flags[f] = true;
            if (th === 80 && flags[`${key}:100`]) break;
            const msg = `${label} ${fmt(spent, cur)} / ${fmt(limit, cur)} (${Math.round(pct)}%)`;
            if (th >= 100) toastr.error(`${msg}<br><small>예산을 넘었어요.</small>`, '💳 예산 초과', { timeOut: 10000, escapeHtml: false });
            else toastr.warning(`${msg}<br><small>예산의 80%를 썼어요.</small>`, '💳 예산 경고', { timeOut: 8000, escapeHtml: false });
            save();
            break;
        }
    };
    check(S.budgetDay, sp.today, '오늘', `d:${day}`);
    check(S.budgetMonth, sp.month, '이번 달', `m:${day.slice(0, 7)}`);
}

function renderBudget() {
    const box = document.getElementById('cl_budget');
    if (!box) return;
    box.replaceChildren();
    if (!(S.budgetDay > 0) && !(S.budgetMonth > 0)) return;
    const sp = budgetSpend();
    const cur = S.budgetCur || '₩';
    const bar = (label, spent, limit) => {
        if (!(limit > 0)) return null;
        const pct = spent / limit * 100;
        const cls = pct >= 100 ? 'cl-bar-over' : pct >= 80 ? 'cl-bar-warn' : '';
        return el('div', { class: 'cl-budget-row' },
            el('div', { class: 'cl-sub', text: `${label} ${fmt(spent, cur)} / ${fmt(limit, cur)} (${Math.round(pct)}%)` }),
            el('div', { class: 'cl-bar' }, el('div', { class: `cl-bar-fill ${cls}`, style: `width:${Math.min(100, pct).toFixed(1)}%` })));
    };
    box.append(el('div', { class: 'cl-card' },
        el('b', { text: '예산' }),
        bar('오늘', sp.today, S.budgetDay),
        bar('이번 달', sp.month, S.budgetMonth),
        el('div', { class: 'cl-note', text: '모든 지갑 합계예요. 다른 화폐 지갑은 환율로 바꿔서 더해요.' })));
}

// ------------------------------------------------------------ cache diagnosis
// A provider cache hit needs the start of the prompt to match a recent request
// exactly. We keep the last few prompts in memory only (never saved) and find
// where the new one first parts ways with the closest of them.

const CACHE_KEEP = 40;
const CACHE_WINDOW_MS = 60 * 60 * 1000;
const CACHE_MIN_TOK = 2048;
const CACHE_MAX_CHARS = 3_000_000;
const recentPrompts = [];
const cacheSnips = new Map(); // entry id → text around the split (memory only)

function canonPrompt(messages) {
    let text = '';
    const starts = [];
    const roles = [];
    for (const m of messages) {
        starts.push(text.length);
        roles.push(String(m?.role || ''));
        const c = typeof m?.content === 'string' ? m.content
            : Array.isArray(m?.content) ? m.content.map(x => x?.text ?? (x?.type ? `[${x.type}]` : '')).join('\n') : '';
        text += `\u0001${m?.role || ''}\u0002${m?.name || ''}\u0003${c}`;
    }
    return { text, starts, roles };
}

function commonPrefix(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    // Compare in chunks first; long prompts are mostly identical.
    while (i + 256 <= n && a.substr(i, 256) === b.substr(i, 256)) i += 256;
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return i;
}

const plainSnip = (t) => t
    .replace(/\u0001([^\u0002\u0003]*)\u0002[^\u0003]*\u0003/g, ' ⟨$1⟩ ')
    .replace(/[\u0001-\u0003]/g, '')
    .replace(/\s+/g, ' ').trim();

function diagnosePrefix(meta) {
    if (!Array.isArray(meta.messages) || !meta.messages.length) return null;
    const cur = canonPrompt(meta.messages);
    const key = `${meta.source}|${meta.host}|${meta.keyId}|${meta.model}`;
    const now = Date.now();
    while (recentPrompts.length && now - recentPrompts[0].t > CACHE_WINDOW_MS) recentPrompts.shift();
    // Requests whose first message is the same are "the same kind" (same extension task, or the main chat).
    const kind = meta.fp?.h || String(cur.text.length && cur.text.slice(0, 300));
    let best = null;
    let bestLen = -1;
    let sameKind = null;
    for (const r of recentPrompts) {
        if (r.key !== key) continue;
        const l = commonPrefix(r.text, cur.text);
        if (l > bestLen || (l === bestLen && r.t > best.t)) { best = r; bestLen = l; }
        if (r.kind === kind && (!sameKind || r.t > sameKind.t)) sameKind = r;
    }
    recentPrompts.push({ key, kind, text: cur.text, t: now, gen: meta.origin?.gen || '', ext: meta.origin?.ext || '' });
    if (recentPrompts.length > CACHE_KEEP) recentPrompts.shift();
    // Long chats on a phone: keep memory bounded (~6 MB of text at most).
    let chars = recentPrompts.reduce((a, r) => a + r.text.length, 0);
    while (recentPrompts.length > 2 && chars > CACHE_MAX_CHARS) chars -= recentPrompts.shift().text.length;
    if (!best) return { cd: { first: 1, tot: cur.text.length, n: cur.starts.length } };
    let mi = cur.starts.length - 1;
    while (mi > 0 && cur.starts[mi] > bestLen) mi--;
    const cd = {
        pre: bestLen, tot: cur.text.length, n: cur.starts.length,
        mi, role: cur.roles[mi] || '',
        gap: Math.round((now - best.t) / 1000),
        pg: best.gen, px: best.ext,
        dup: bestLen === cur.text.length && bestLen === best.text.length ? 1 : 0,
        other: best.kind !== kind ? 1 : 0,
    };
    if (sameKind && sameKind !== best) {
        cd.k = { pre: commonPrefix(sameKind.text, cur.text), gap: Math.round((now - sameKind.t) / 1000) };
    } else if (!sameKind) cd.k = 0;
    const snip = bestLen < cur.text.length && bestLen < best.text.length ? {
        before: plainSnip(cur.text.slice(Math.max(0, bestLen - 60), bestLen)),
        was: plainSnip(best.text.slice(bestLen, bestLen + 100)),
        now: plainSnip(cur.text.slice(bestLen, bestLen + 100)),
    } : null;
    return { cd, snip };
}

function cacheDiagnosis(e) {
    const d = e.cd;
    if (!d) return { code: 'none', head: '진단 정보가 없어요', lines: ['1.1.6 업데이트 전에 쌓인 기록이라 비교할 정보가 없어요.'] };
    const perChar = d.tot ? (e.in || 0) / d.tot : 0;
    const tok = (c) => Math.round(c * perChar);
    const hit = e.cached > 0;
    const lines = [];
    if (d.first) {
        return {
            code: 'first',
            head: '비교할 앞 요청이 없었어요',
            lines: [
                '최근 1시간 안에 같은 모델·같은 키로 보낸 요청이 (이 브라우저 탭에서는) 없었어요. 첫 요청은 캐시를 만들기만 하고, 적중은 다음 요청부터예요.',
                '페이지를 새로고침하면 비교 기록이 비워져서, 새로고침 직후 첫 요청도 여기에 해당해요.',
            ],
        };
    }
    let head;
    let code;
    const preTok = tok(d.pre);
    const pct = d.tot ? Math.round(d.pre / d.tot * 100) : 0;
    const prevLabel = extLabel({ ext: d.px, gen: d.pg }) + (!d.px && GEN_TYPES[d.pg] ? ` · ${GEN_TYPES[d.pg]}` : '');
    lines.push(`가장 비슷했던 앞 요청: ${prevLabel} · ${d.gap < 120 ? `${d.gap}초` : `${Math.round(d.gap / 60)}분`} 전`);
    lines.push(`그 요청과 똑같은 앞부분: 약 ${fmtTok(preTok)} 토큰 (이번 프롬프트의 ${pct}%)`);
    const ago = (g) => g < 120 ? `${g}초` : `${Math.round(g / 60)}분`;
    if (hit) {
        code = 'hit';
        head = `캐시가 걸렸어요 (입력의 ${Math.round(Math.min(e.cached, e.in) / e.in * 100)}%)`;
        if (e.cached < preTok * 0.7) lines.push('같은 앞부분보다 캐시된 양이 적어요. 버텍스는 앞부분을 일정 크기 단위로 끊어서 저장해서 조금 덜 잡히는 게 보통이에요.');
    } else if (d.dup && d.gap <= 120) {
        code = 'dup';
        head = '똑같은 요청을 연달아 보냈어요';
        lines.push(`${ago(d.gap)} 전 요청과 내용이 글자 하나까지 같아요. 같은 요청에 두 번 돈을 낸 거예요.`);
        lines.push('확장이 같은 요청을 두 번 보내거나(버튼 두 번 누름, 자동 재시도, 두 확장이 같은 일을 함) 실패한 요청을 다시 보낸 경우일 수 있어요. 앞 요청 직후라 캐시도 못 썼을 거예요.');
    } else if (pct >= 90 && d.gap <= 20) {
        code = 'simul';
        head = '앞 요청과 거의 동시에 보냈어요';
        lines.push(`앞부분은 같았지만 앞 요청이 겨우 ${d.gap}초 전이었어요. 버텍스는 요청을 다 처리한 뒤에야 캐시를 만들어서, 앞 요청이 끝나기 전이나 직후에 보낸 요청은 캐시를 못 써요.`);
        lines.push('채팅을 보내자마자 확장이 같은 내용으로 따로 요청을 보내는 경우에 자주 생겨요.');
    } else if (preTok < CACHE_MIN_TOK && pct < 60) {
        code = 'early';
        head = '앞부분이 일찍 달라졌어요';
        lines.push(`${d.mi + 1}번째 메시지(${d.role || '?'})부터 내용이 달라져서, 그 뒤는 전부 새로 읽어야 했어요.`);
        if (d.other) {
            lines.push('가장 비슷한 요청조차 첫 메시지(지시문)부터 달라요. 즉 최근 요청들과는 하는 일이 다른 요청이라 서로 캐시를 나눠 쓸 수 없어요. 확장 요청은 보통 "확장 지시문 + 채팅 내용" 순서라서 본 채팅과도 캐시가 공유되지 않아요.');
            if (d.k === 0) lines.push('최근 1시간 안에 같은 종류의 요청이 없었어요. 이 요청은 매번 처음부터 전부 읽고 있어요.');
        }
    } else if (preTok < CACHE_MIN_TOK) {
        code = 'short';
        head = '프롬프트가 짧아요';
        lines.push(`캐시는 같은 앞부분이 일정 길이(모델마다 대략 1천~4천 토큰) 이상일 때만 걸려요. 이번엔 약 ${fmtTok(preTok)} 토큰이라 모자랐을 수 있어요.`);
    } else if (d.gap > 600) {
        code = 'stale';
        head = '앞 요청과 시간 차이가 있었어요';
        lines.push(`앞부분은 같았지만 ${Math.round(d.gap / 60)}분이 지나서, 버텍스가 이미 잊었을 수 있어요.`);
    } else {
        code = 'vendor';
        head = '앞부분은 같았는데 버텍스가 캐시를 쓰지 않았어요';
        lines.push('보내는 쪽에는 문제가 없어요. 암묵적 캐싱은 버텍스가 "될 때 해주는" 방식이라, 조건이 맞아도 가끔 안 걸려요.');
        if (d.gap > 20) lines.push('계속 이렇다면: 연결 지역(region)이 global이면 요청이 매번 다른 서버로 가서 덜 걸릴 수 있어요. 특정 지역(예: us-central1)으로 바꿔서 비교해보세요.');
    }
    if (!hit && d.k && d.tot) {
        const kp = Math.round(d.k.pre / d.tot * 100);
        lines.push(`같은 종류(첫 메시지가 같은) 직전 요청은 ${ago(d.k.gap)} 전이었고, 그것과는 ${kp}% 같았어요.`);
    }
    if (!hit && ['swipe', 'regenerate'].includes(e.gen) && pct < 90) {
        lines.push('리롤은 원래 프롬프트가 거의 그대로라 캐시가 가장 잘 걸리는 경우예요. 그런데도 앞쪽이 달라졌다면 {{random}}·{{time}} 같은 매크로, 확률이 100%가 아닌 로어북 항목, 매번 다른 내용을 끼워 넣는 확장을 의심해보세요.');
    }
    return { code, head, lines, snip: cacheSnips.get(e.id), splitAt: !hit && pct < 90 ? `${d.mi + 1}번째 메시지 (${d.role || '?'}) — 전체 ${d.n}개 중` : '' };
}

function showCacheDiagnosis(e) {
    const r = cacheDiagnosis(e);
    const box = el('div', { class: 'cl-root cl-help' },
        el('h4', { text: r.head }),
        el('ul', {}, ...r.lines.map(t => el('li', { text: t }))));
    if (r.splitAt) {
        box.append(el('h4', { text: '어디서 달라졌나' }), el('div', { class: 'cl-note', text: r.splitAt }));
        if (r.snip) {
            box.append(
                el('div', { class: 'cl-diff' },
                    el('div', {}, el('b', { text: '같은 부분 끝: ' }), `…${r.snip.before}`),
                    el('div', {}, el('b', { text: '앞 요청: ' }), `${r.snip.was}…`),
                    el('div', {}, el('b', { text: '이번 요청: ' }), `${r.snip.now}…`)),
                el('div', { class: 'cl-note', text: '⟨system⟩·⟨user⟩·⟨assistant⟩는 새 메시지가 시작되는 곳이에요. 이 글은 브라우저 메모리에만 있고 저장되지 않아요.' }));
        } else {
            box.append(el('div', { class: 'cl-note', text: '달라진 글은 새로고침하면 지워져서 지금은 보여줄 수 없어요.' }));
        }
    }
    box.append(el('div', { class: 'cl-row' }, helpBtn('캐시 설명 보기')));
    const { Popup, POPUP_TYPE } = ctx();
    themedPopup(new Popup(box, POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true, leftAlign: true })).show();
}

function record(meta, usage, estimated) {
    const w = walletFor(meta);
    const lookup = w && TYPES[w.type]?.lookup;
    const now = Date.now();
    const tokenCost = costFromTokens(meta.model, usage, now);
    const entry = {
        id: uid(),
        t: now,
        w: w?.id || null,
        src: meta.source,
        host: meta.host,
        keyId: meta.keyId || '',
        chat: meta.origin?.chat || '',
        chatId: meta.origin?.chatId || '',
        gen: meta.origin?.gen || '',
        ext: meta.origin?.ext || '',
        model: meta.model,
        in: usage.in, out: usage.out, think: usage.think, cached: usage.cached,
        est: estimated,
        cost: lookup ? null : tokenCost,
        costSrc: lookup ? 'pending' : (tokenCost === null ? 'unpriced' : 'tokens'),
        tokenCost,
    };
    if (meta.cancel) entry.cancel = meta.cancel;
    if (!estimated && usage.in > 500) {
        const chars = (meta.promptText ?? textOfMessages(meta.messages)).length;
        const r = chars / usage.in;
        if (r > 0.5 && r < 12) S.tokRatio = S.tokRatio ? S.tokRatio * 0.8 + r * 0.2 : r;
    }
    const skipCharge = meta.cancel === 'early' && !S.countCancelled;
    if (skipCharge && entry.costSrc === 'tokens') { entry.cost = 0; entry.costSrc = 'cancelled'; }
    if (meta.fp) entry.fp = meta.fp;
    if (meta.direct) entry.direct = true;
    // Keep the key's name (label + masked tail only) so the per-key view still works after the key is deleted.
    if (entry.keyId && keyInfo[entry.keyId]) entry.kl = keyName(entry.keyId);
    try {
        const dg = diagnosePrefix(meta);
        if (dg) {
            entry.cd = dg.cd;
            if (dg.snip) { cacheSnips.set(entry.id, dg.snip); if (cacheSnips.size > 60) cacheSnips.delete(cacheSnips.keys().next().value); }
        }
    } catch { /* diagnosis is optional */ }
    if (!entry.ext && meta.fp) {
        const rule = findRule(entry.gen, entry.model, meta.fp);
        if (rule) { entry.ext = rule.ext; entry.extBy = 'rule'; rule.hits = (rule.hits || 0) + 1; rule.last = now; }
    }
    if (w && !lookup && tokenCost !== null && !skipCharge) {
        entry.cost = chargeTokens(w, tokenCost, now);
        if (entry.est) w.estApprox = (w.estApprox || 0) + 1;
    }
    if (w && !lookup && tokenCost === null && meta.model && !S.unpriced.includes(meta.model)) {
        S.unpriced.push(meta.model);
        if (S.unpriced.length > 20) S.unpriced.shift();
    }
    S.entries.push(entry);
    trimLog();
    save();
    if (w && lookup && w.auto !== false && pluginOk) scheduleRefresh(w, AUTO_DELAY_MS);
    else if (w && lookup && pluginOk === false) entry.costSrc = 'nolookup';
    renderAll();
    if (w && !lookup && entry.cost) notifyWithdraw(w, entry.cost, [entry]);
    checkBudget();
}

function installFetchHook() {
    if (window.__creditLedgerHooked) return;
    window.__creditLedgerHooked = true;
    const orig = window.fetch;
    hookFn = window.fetch = function (input, init) {
        if (input === PROBE_URL) {
            try {
                const old = Error.stackTraceLimit;
                Error.stackTraceLimit = 80;
                const stack = String(new Error().stack || '');
                Error.stackTraceLimit = old;
                learnWrappersFromProbe(stack);
            } catch { /* */ }
            return Promise.resolve(new Response('', { status: 204 }));
        }
        let meta = null;
        try { meta = inspectRequest(input, init); } catch { meta = null; }
        const p = orig.apply(this, arguments);
        if (meta) {
            p.then(res => {
                try { handleResponse(meta, res.clone()).catch(() => {}); } catch { /* ignore */ }
            }, (err) => {
                // Stopped before the first byte came back (often while the model was still thinking).
                const aborted = err?.name === 'AbortError' || init?.signal?.aborted;
                if (aborted) handleCancelled(meta).catch(() => {});
                else try { recordError(meta, 0, { code: 0, st: 'network', msg: String(err?.message || '') }); } catch { /* */ }
            });
        }
        return p;
    };
}

// ------------------------------------------------------------ plugin calls

async function pluginFetch(path, opts = {}) {
    const res = await fetch(PLUGIN + path, { ...opts, headers: { ...ctx().getRequestHeaders(), ...(opts.headers || {}) } });
    let j = null;
    try { j = await res.json(); } catch { /* */ }
    if (!res.ok) throw new Error(j?.error || `서버 플러그인 응답 오류 (HTTP ${res.status})`);
    return j;
}

async function checkPlugin() {
    try {
        await pluginFetch('/ping');
        pluginOk = true;
    } catch {
        pluginOk = false;
    }
    renderAll();
}

async function loadSources(force = false) {
    if (sourcesCache && !force) return sourcesCache;
    sourcesCache = await pluginFetch('/sources');
    return sourcesCache;
}

// A lookup wallet's request waits for the next balance lookup to learn its cost.
// If that lookup can't happen (no plugin, lookup error, no balance API behind the
// address), the request must not stay "checking…" forever.
const PENDING_STALE_MS = 3 * 60 * 1000;

/** Marks pending entries of w as "lookup didn't work" (all of them, or only those older than `olderThan`). */
function settlePending(w, olderThan = 0) {
    const cut = Date.now() - olderThan;
    let n = 0;
    for (const e of S.entries) {
        if (e.w !== w.id || e.costSrc !== 'pending' || e.t > cut) continue;
        e.costSrc = 'nolookup';
        n++;
    }
    return n;
}

/** Re-prices this wallet's unresolved entries by tokens (after it became a token-priced wallet). */
function repriceUnresolved(w) {
    if (TYPES[w.type]?.lookup) return 0;
    let n = 0;
    for (const e of S.entries) {
        if (e.w !== w.id || !['pending', 'nolookup', 'baseline'].includes(e.costSrc)) continue;
        if (Number.isFinite(e.tokenCost)) { e.cost = chargeTokens(w, e.tokenCost, e.t); e.costSrc = 'tokens'; }
        else { e.cost = null; e.costSrc = 'unpriced'; }
        n++;
    }
    return n;
}

function scheduleRefresh(w, delay) {
    clearTimeout(refreshTimers.get(w.id));
    const last = w.real?.at || 0;
    const wait = Math.max(delay, last + AUTO_MIN_GAP_MS - Date.now());
    refreshTimers.set(w.id, setTimeout(() => refreshBalance(w.id, false), wait));
}

async function refreshBalance(walletId, manual) {
    const w = S.wallets.find(x => x.id === walletId);
    if (!w || !TYPES[w.type]?.lookup || refreshing.has(w.id)) return;
    if (!pluginOk) {
        if (manual) toastr.warning('잔액 조회용 서버 플러그인이 설치되지 않았어요. 설치 안내를 확인해주세요.', '크레딧 장부');
        if (settlePending(w)) { save(); renderAll(); }
        return;
    }
    refreshing.add(w.id);
    renderAll();
    try {
        const body = w.type === 'deepseek'
            ? { kind: 'deepseek', secretId: w.secretId || '' }
            : w.keyRef?.slot === 'proxy'
                ? { kind: 'newapi', slot: 'proxy', proxyName: w.keyRef.name }
                : { kind: 'newapi', slot: 'custom', baseUrl: w.url, secretId: w.keyRef?.id || '' };
        const r = await pluginFetch('/balance', { method: 'POST', body: JSON.stringify(body) });
        applyBalance(w, r);
        w.lastError = '';
        // A cached (rate-limited) answer can't settle newer requests: look again once the gap has passed.
        settlePending(w, PENDING_STALE_MS);
        if (S.entries.some(e => e.w === w.id && e.costSrc === 'pending') && w.auto !== false) scheduleRefresh(w, AUTO_MIN_GAP_MS);
    } catch (e) {
        w.lastError = String(e.message || e).slice(0, 200);
        if (manual) toastr.error(w.lastError, `${w.name} 잔액 조회`);
        settlePending(w);
    } finally {
        refreshing.delete(w.id);
        save();
        renderAll();
    }
}

function applyBalance(w, r) {
    const prev = w.real;
    const next = { remaining: r.remaining, used: r.used, unlimited: !!r.unlimited, unit: r.unit || w.unit || '', at: r.at || Date.now() };
    if (r.siteName && !w.siteName) w.siteName = r.siteName;
    if (prev && !r.cached && next.at > prev.at) {
        let delta = null;
        if (Number.isFinite(next.used) && Number.isFinite(prev.used)) delta = next.used - prev.used;
        else if (Number.isFinite(next.remaining) && Number.isFinite(prev.remaining)) delta = prev.remaining - next.remaining;
        if (delta !== null && delta > -1e-9) {
            delta = Math.max(0, delta);
            const pending = S.entries.filter(e => e.w === w.id && e.costSrc === 'pending' && e.t <= next.at);
            if (pending.length === 1) {
                pending[0].cost = delta;
                pending[0].costSrc = 'balance';
            } else if (pending.length > 1) {
                for (const e of pending) { e.costSrc = 'group'; e.groupCost = delta; e.groupN = pending.length; }
            }
            if (delta > 0) addDaily(w, delta);
            w.lastDelta = { amount: delta, calls: pending.length, at: next.at };
            w.real = next;
            notifyWithdraw(w, delta, pending);
            checkBudget();
            return;
        }
    } else if (!prev) {
        for (const e of S.entries) if (e.w === w.id && e.costSrc === 'pending') e.costSrc = 'baseline';
    }
    if (!r.cached || !prev) w.real = next;
}

// ------------------------------------------------------------ UI: chip

function lastEntry() {
    return S.entries[S.entries.length - 1] || null;
}

function entryCostText(e, w) {
    const unit = w ? walletUnit(w) : '$';
    switch (e.costSrc) {
        case 'tokens': return `${fmt(e.cost, unit)}${e.est ? ' (추정)' : ''}`;
        case 'cancelled': return `${fmt((e.tokenCost || 0) * (w ? rateOf(w) : 1), unit)} (잔액 미반영)`;
        case 'balance': return fmt(e.cost, unit);
        case 'group': return `${e.groupN}회 합계 ${fmt(e.groupCost, unit)}`;
        case 'pending':
            if (Date.now() - e.t < PENDING_STALE_MS) return '잔액 확인 중…';
            return w?.auto === false ? '잔액 조회 대기 (자동 조회 꺼짐)' : '잔액 확인 안 됨';
        case 'nolookup': return Number.isFinite(e.tokenCost) ? `조회 안 됨 · 단가로 ≈${fmt(e.tokenCost, '$')}` : '조회 안 됨';
        case 'baseline': return '기준 잔액 기록';
        case 'unpriced': return '단가 미설정';
        default: return '—';
    }
}

function renderChip() {
    let chip = document.getElementById('cl_chip');
    if (!S.showChip) { chip?.remove(); return; }
    if (!chip) {
        const host = document.getElementById('form_sheld');
        if (!host) return;
        chip = document.createElement('div');
        chip.id = 'cl_chip';
        chip.title = '크레딧 장부 — 눌러서 자세히 보기';
        chip.addEventListener('click', () => openWindow());
        host.prepend(chip);
    }
    const e = lastEntry();
    if (!e) { chip.textContent = '💳 아직 기록 없음'; return; }
    const w = S.wallets.find(x => x.id === e.w);
    if (!w) {
        chip.textContent = `💳 지갑 미지정 연결 (${e.host || e.src}) — 눌러서 지갑 추가`;
        chip.classList.add('cl-warn');
        return;
    }
    chip.classList.toggle('cl-warn', e.costSrc === 'unpriced');
    const tail = showsSpent(w) ? `누적 ${fmt(spentTotalOf(w).value, walletUnit(w))}` : `남은 ${remainingText(w)}`;
    chip.textContent = `💳 ${w.name} · 방금 ${entryCostText(e, w)} · ${tail}`;
}

// ------------------------------------------------------------ UI: drawer + window

const ORIGIN_OPTS_HTML = `
      <div class="cl-subopts">
        <div class="cl-sub">출금 알림·사용 기록에 표시할 사용처</div>
        <label class="checkbox_label"><input class="cl-opt" data-opt="showChat" type="checkbox"> 채팅 (캐릭터·그룹 이름)</label>
        <label class="checkbox_label"><input class="cl-opt" data-opt="showExt" type="checkbox"> 보낸 곳 (채팅 / 확장 이름)</label>
        <label class="checkbox_label"><input class="cl-opt" data-opt="showGen" type="checkbox"> 생성 종류 (일반·스와이프·백그라운드 등)</label>
        <label class="checkbox_label"><input class="cl-opt" data-opt="showModel" type="checkbox"> 모델 이름</label>
      </div>`;

const DRAWER_HTML = `
<div id="cl_settings" class="cl-root">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>💳 크레딧 장부</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="cl-note cl-plugin-status"></div>
      <button id="cl_open_window" class="menu_button cl-wide-btn">💳 관리 창 열기</button>
      <div class="cl-note">입력창 위 요약 줄이나 왼쪽 아래 ✨ 메뉴의 "크레딧 장부"로도 열 수 있어요.</div>
      <label class="checkbox_label"><input class="cl-opt" data-opt="showChip" type="checkbox"> 입력창 위에 요약 줄 보이기</label>
      <label class="checkbox_label"><input class="cl-opt" data-opt="notify" type="checkbox"> 출금 알림 (채팅마다 차감 금액 알림)</label>
      ${ORIGIN_OPTS_HTML}
      <label class="checkbox_label"><input class="cl-opt" data-opt="autoCalib" type="checkbox"> 자동 보정 (잔액 보정할 때 오차를 배워서 다음 계산에 반영)</label>
    </div>
  </div>
</div>`;

const WINDOW_HTML = `
<div class="cl-win-head">
  <b>💳 크레딧 장부</b>
  <span class="cl-note cl-plugin-status"></span>
</div>
<div class="cl-tabs">
  <button class="menu_button cl-tab" data-tab="wallets">지갑</button>
  <button class="menu_button cl-tab" data-tab="links">연결 관리</button>
  <button class="menu_button cl-tab" data-tab="log">사용 기록</button>
  <button class="menu_button cl-tab" data-tab="sum">모아보기</button>
  <button class="menu_button cl-tab" data-tab="keys">키별 보기</button>
  <button class="menu_button cl-tab" data-tab="cache">캐시 분석</button>
  <button class="menu_button cl-tab" data-tab="who">보낸 곳 찾기<span class="cl-who-count"></span></button>
  <button class="menu_button cl-tab" data-tab="prices">단가표</button>
  <button class="menu_button cl-tab" data-tab="diag">진단·설정</button>
</div>
<section data-pane="wallets">
  <div id="cl_wallets" class="cl-grid"></div>
  <div id="cl_budget"></div>
  <div class="cl-row">
    <button id="cl_import" class="menu_button">＋ 연결 프로필에서 한 번에 가져오기</button>
    <button id="cl_add_current" class="menu_button">＋ 지금 연결된 API로 추가</button>
    <button class="menu_button cl-estimate-btn">🧮 보내기 전 비용 계산</button>
    <button id="cl_add" class="menu_button">＋ 직접 추가</button>
  </div>
  <div id="cl_editor" class="cl-editor" hidden></div>
</section>
<section data-pane="links" hidden>
  <div class="cl-note">같은 Vertex라도 <b>계정이 다르면 지갑을 따로</b> 만들고, 여기서 키와 주소를 각 지갑(그룹)에 묶어주세요. "기본"으로 두면 그 종류의 기본 지갑(키가 하나도 안 묶인 지갑)으로 들어가요. 묶은 뒤에 보내는 채팅부터 그 지갑에서 빠져요.</div>
  <div id="cl_links"></div>
</section>
<section data-pane="log" hidden>
  <div id="cl_log"></div>
</section>
<section data-pane="sum" hidden>
  <div id="cl_sum"></div>
</section>
<section data-pane="keys" hidden>
  <div id="cl_keys"></div>
</section>
<section data-pane="cache" hidden>
  <div id="cl_cache"></div>
</section>
<section data-pane="who" hidden>
  <div id="cl_who"></div>
</section>
<section data-pane="prices" hidden>
  <div class="cl-note">1백만 토큰당 가격(달러)이에요. 모델 이름은 앞부분만 맞으면 돼요 (예: <code>gemini-3.1-pro</code>는 <code>gemini-3.1-pro-preview</code>에도 적용). "20만↑"은 입력이 20만 토큰을 넘을 때 가격, "시작/끝"은 프로모션처럼 기간이 정해진 가격이에요(비우면 항상). 기본값은 커뮤니티에서 정리한 참고값이에요.</div>
  <div id="cl_unpriced" class="cl-note cl-warn-text"></div>
  <div id="cl_prices"></div>
  <div class="cl-row">
    <button id="cl_price_add" class="menu_button">＋ 모델 추가</button>
    <button id="cl_price_merge" class="menu_button">새 기본값 추가</button>
    <button id="cl_price_reset" class="menu_button">기본값으로 되돌리기</button>
  </div>
</section>
<section data-pane="diag" hidden>
  <div id="cl_diag"></div>
  <div class="cl-section">
    <b>설정</b>
    <label class="checkbox_label"><input class="cl-opt" data-opt="showChip" type="checkbox"> 입력창 위에 요약 줄 보이기</label>
    <label class="checkbox_label"><input class="cl-opt" data-opt="notify" type="checkbox"> 출금 알림 (채팅마다 차감 금액 알림)</label>
    ${ORIGIN_OPTS_HTML}
    <label class="checkbox_label"><input class="cl-opt" data-opt="autoCalib" type="checkbox"> 자동 보정</label>
    <label class="checkbox_label"><input class="cl-opt" data-opt="countCancelled" type="checkbox"> 답이 오기 전에 취소한 요청도 잔액에서 빼기 (입력 토큰 추정)</label>
  </div>
  <div class="cl-section">
    <b>기록 관리</b>
    <div id="cl_data"></div>
  </div>
  <div class="cl-section">
    <b>화면 테마</b>
    <div class="cl-row">
      <select id="cl_theme" class="text_pole cl-cur">
        <option value="st">실리태번 테마 따라가기</option>
        <option value="light">라이트</option>
        <option value="dark">다크</option>
        <option value="custom">커스텀</option>
      </select>
    </div>
    <div id="cl_theme_custom" class="cl-row" hidden>
      <label class="cl-color"><input type="color" data-k="bg"> 바탕</label>
      <label class="cl-color"><input type="color" data-k="fg"> 글자</label>
      <label class="cl-color"><input type="color" data-k="accent"> 강조</label>
      <button type="button" class="menu_button cl-mini cl-theme-reset">되돌리기</button>
    </div>
    <div class="cl-note">장부 창과 설명 창에만 적용돼요. 실리태번 다른 화면은 그대로예요.</div>
  </div>
  <div class="cl-section">
    <b>예산</b>
    <div class="cl-note">모든 지갑을 합쳐서 80%·100%가 되면 알려줘요. 0이면 꺼져요.</div>
    <div class="cl-row">
      <span>화폐</span>
      <select id="cl_budget_cur" class="text_pole cl-cur">
        <option value="₩">원 (₩)</option><option value="$">달러 ($)</option><option value="円">엔 (円)</option><option value="¥">위안 (¥)</option>
      </select>
    </div>
    <div class="cl-row"><span>하루</span><input id="cl_budget_day" class="text_pole cl-rate" type="number" min="0" step="any"></div>
    <div class="cl-row"><span>한 달</span><input id="cl_budget_month" class="text_pole cl-rate" type="number" min="0" step="any"></div>
  </div>
</section>`;

let windowPopup = null;
let currentTab = 'wallets';
try { currentTab = localStorage.getItem('cl_tab') || 'wallets'; } catch { /* */ }

function syncOptions() {
    document.querySelectorAll('.cl-opt').forEach(i => { i.checked = !!S[i.dataset.opt]; });
}

const THEMES = {
    light: { bg: '#f7f7f5', fg: '#1f2328', accent: '#2f6fb0' },
    dark: { bg: '#1b1d21', fg: '#e4e6ea', accent: '#7aa7d9' },
};

function themeColors() {
    if (S.theme === 'custom') return { ...THEMES.dark, ...(S.themeCustom || {}) };
    return THEMES[S.theme] || null;
}

/** Paint one of our popups; 'st' leaves SillyTavern's own theme alone. */
function applyTheme(dlg) {
    if (!dlg) return;
    const c = themeColors();
    dlg.classList.toggle('cl-themed', !!c);
    for (const k of ['bg', 'fg', 'accent']) {
        if (c) dlg.style.setProperty(`--cl-t-${k}`, c[k]); else dlg.style.removeProperty(`--cl-t-${k}`);
    }
}

function themedPopup(popup) {
    try { applyTheme(popup.dlg); } catch { /* */ }
    return popup;
}

function bindTheme(root) {
    const sel = root.querySelector('#cl_theme');
    const custom = root.querySelector('#cl_theme_custom');
    if (!sel) return;
    const inputs = [...custom.querySelectorAll('input[type=color]')];
    const sync = () => {
        sel.value = S.theme || 'st';
        custom.hidden = S.theme !== 'custom';
        const c = { ...THEMES.dark, ...(S.themeCustom || {}) };
        for (const i of inputs) i.value = c[i.dataset.k];
    };
    const repaint = () => { save(); sync(); applyTheme(windowPopup?.dlg); };
    sel.addEventListener('change', () => {
        // Start the custom palette from whatever was showing, so it's a tweak, not a blank slate.
        if (sel.value === 'custom' && S.theme !== 'custom' && THEMES[S.theme]) S.themeCustom = { ...THEMES[S.theme] };
        S.theme = sel.value;
        repaint();
    });
    for (const i of inputs) i.addEventListener('input', () => { S.themeCustom = { ...(S.themeCustom || {}), [i.dataset.k]: i.value }; repaint(); });
    custom.querySelector('.cl-theme-reset').addEventListener('click', () => { S.themeCustom = { ...THEMES.dark }; repaint(); });
    sync();
}

function bindBudget(root) {
    const cur = root.querySelector('#cl_budget_cur');
    const day = root.querySelector('#cl_budget_day');
    const month = root.querySelector('#cl_budget_month');
    if (!cur) return;
    cur.value = S.budgetCur || '₩';
    day.value = S.budgetDay || 0;
    month.value = S.budgetMonth || 0;
    const apply = () => {
        S.budgetCur = cur.value;
        S.budgetDay = Math.max(0, Number(day.value) || 0);
        S.budgetMonth = Math.max(0, Number(month.value) || 0);
        S.budgetFlags = {};
        save();
        renderBudget();
        checkBudget();
    };
    for (const i of [cur, day, month]) i.addEventListener('change', apply);
}

function bindOptions(root) {
    root.querySelectorAll('.cl-opt').forEach(i => {
        i.addEventListener('change', () => {
            S[i.dataset.opt] = i.checked;
            save();
            syncOptions();
            renderAll();
        });
    });
}

function selectTab(tab) {
    currentTab = tab;
    try { localStorage.setItem('cl_tab', tab); } catch { /* */ }
    document.querySelectorAll('.cl-window [data-pane]').forEach(p => { p.hidden = p.dataset.pane !== tab; });
    document.querySelectorAll('.cl-window .cl-tab').forEach(b => b.classList.toggle('cl-tab-on', b.dataset.tab === tab));
    if (tab === 'prices') renderPrices();
    if (tab === 'keys') refreshActiveKeys().then(() => { renderKeys(); labelTables(document.getElementById('cl_keys')); });
    if (tab === 'cache') renderCacheLab();
    if (tab === 'sum') renderSum();
    if (tab === 'links') refreshActiveKeys().then(renderLinks);
    labelTables(document.querySelector('.cl-window'));
    try { document.querySelector('.cl-window .cl-tab-on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* */ }
}

const KEY_TYPE = { api_key_vertexai: 'vertex', vertexai_service_account_json: 'vertex', api_key_makersuite: 'gemini', api_key_deepseek: 'deepseek' };

function maskHost(h) {
    // Personal relay names work like passwords, so don't print them in full.
    const m = /^([^.]+)\.((?:[^.]+\.)?(?:workers|pages)\.dev)$/i.exec(h);
    if (!m) return h;
    const sub = m[1];
    return `${sub.slice(0, 1)}${'•'.repeat(Math.max(3, sub.length - 2))}${sub.slice(-1)}.${m[2]}`;
}

function knownHosts() {
    const hosts = new Set();
    for (const p of ctx().extensionSettings.connectionManager?.profiles || []) {
        const h = hostOf(p?.['api-url']);
        if (h) hosts.add(h);
    }
    const o = ctx().chatCompletionSettings || {};
    for (const u of [o.custom_url, o.reverse_proxy]) if (hostOf(u)) hosts.add(hostOf(u));
    for (const e of S.entries) if (e.host) hosts.add(e.host);
    for (const w of S.wallets) for (const h of aliasHosts(w)) hosts.add(h);
    // A proxy wallet's own address is fixed to it — not something to re-tie.
    for (const w of S.wallets) if (w.type === 'newapi' || w.type === 'manual') hosts.delete(hostOf(w.url));
    return [...hosts].sort();
}

function newWalletOfType(type, name) {
    const w = { id: uid(), name: name || TYPES[type].label, type, url: '', unit: TYPES[type].lookup ? '' : '$', auto: true, aliases: [], keys: [], totalSpent: 0, totalSince: Date.now() };
    S.wallets.push(w);
    return w;
}

function tieKey(id, target) {
    for (const w of S.wallets) w.keys = (w.keys || []).filter(k => k.id !== id);
    if (target === 'default') return null;
    const info = keyInfo[id];
    const w = target === 'new' ? newWalletOfType(KEY_TYPE[info?.slot] || 'vertex', info?.label) : S.wallets.find(x => x.id === target);
    if (!w) return null;
    w.keys = [...(w.keys || []), { id, slot: info?.slot || '' }];
    return w;
}

function tieHost(host, target) {
    for (const w of S.wallets) w.aliases = (w.aliases || []).filter(a => hostOf(a) !== host);
    if (target === 'none') return null;
    const w = target === 'new' ? newWalletOfType('manual', maskHost(host)) : S.wallets.find(x => x.id === target);
    if (!w) return null;
    w.aliases = [...(w.aliases || []), `https://${host}`];
    return w;
}

function renderLinks() {
    const box = document.getElementById('cl_links');
    if (!box) return;
    box.replaceChildren();
    const after = (w) => {
        if (w) claimEntries(w);
        save();
        renderAll();
        renderLinks();
        if (w) toastr.success(`"${w.name}" 지갑에 묶었어요.`, '크레딧 장부');
    };

    const keyIds = Object.keys(keyInfo).filter(id => KEY_SLOTS[keyInfo[id].slot]);
    box.append(el('h4', { text: '🔑 저장된 키' }));
    if (!keyIds.length) box.append(el('div', { class: 'cl-note', text: '실리태번에 저장된 Vertex·AI Studio·DeepSeek 키가 없어요.' }));
    for (const id of keyIds) {
        const k = keyInfo[id];
        const type = KEY_TYPE[k.slot];
        const owner = S.wallets.find(w => keyLinks(w).includes(id));
        const sel = el('select', { class: 'text_pole' },
            el('option', { value: 'default', text: '기본 (그 종류의 기본 지갑)', selected: !owner }),
            ...S.wallets.filter(w => w.type === type).map(w => el('option', { value: w.id, text: `"${w.name}" 지갑에 묶기`, selected: owner?.id === w.id })),
            el('option', { value: 'new', text: '＋ 새 지갑을 만들어 묶기' }));
        sel.addEventListener('change', () => after(tieKey(id, sel.value)));
        const dflt = owner ? null : walletFor({ source: TYPES[type]?.source, keyId: id });
        box.append(el('div', { class: 'cl-link-row' },
            el('div', {},
                el('b', { text: k.label }), el('span', { class: 'cl-sub', text: ` ${k.masked}` }),
                el('div', { class: 'cl-sub', text: `${KEY_SLOTS[k.slot]}${k.active ? ' · 지금 사용 중' : ''}${dflt ? ` · 지금은 "${dflt.name}"으로 계산` : owner ? '' : ' · 지금은 지갑 없음'}` })),
            sel));
    }

    const hosts = knownHosts();
    box.append(el('h4', { text: '🌐 주소 (워커·프록시 우회 주소)' }));
    if (!hosts.length) box.append(el('div', { class: 'cl-note', text: '아직 본 주소가 없어요. 워커나 우회 주소로 한 번 채팅하거나, 연결 프로필에 저장하면 여기에 나와요.' }));
    for (const h of hosts) {
        const owner = S.wallets.find(w => aliasHosts(w).includes(h));
        const sel = el('select', { class: 'text_pole' },
            el('option', { value: 'none', text: '묶지 않음', selected: !owner }),
            ...S.wallets.map(w => el('option', { value: w.id, text: `"${w.name}" 지갑에 묶기 (${TYPES[w.type].label})`, selected: owner?.id === w.id })),
            el('option', { value: 'new', text: '＋ 새 지갑(기타)을 만들어 묶기' }));
        sel.addEventListener('change', () => after(tieHost(h, sel.value)));
        box.append(el('div', { class: 'cl-link-row' },
            el('div', {}, el('b', { text: maskHost(h) })),
            sel));
    }
}

function openWindow(tab) {
    installedExtensions(); // warm up the "who?" list in the background
    if (windowPopup) { if (tab) selectTab(tab); return; }
    const { Popup, POPUP_TYPE } = ctx();
    const root = el('div', { class: 'cl-root cl-window' });
    root.innerHTML = WINDOW_HTML;
    root.querySelectorAll('.cl-tab').forEach(b => b.addEventListener('click', () => selectTab(b.dataset.tab)));
    root.querySelector('#cl_add').addEventListener('click', () => openEditor(null));
    root.querySelector('#cl_add_current').addEventListener('click', () => openEditor(null, currentConnection()));
    root.querySelector('#cl_import').addEventListener('click', () => openImport());
    root.querySelector('#cl_price_add').addEventListener('click', () => { S.prices.unshift({ model: '', in: 0, out: 0 }); save(); renderPrices(); });
    root.querySelector('#cl_price_merge').addEventListener('click', () => {
        const sig = (p) => `${String(p.model).toLowerCase()}|${p.from || ''}|${p.to || ''}`;
        const have = new Set(S.prices.map(sig));
        const added = DEFAULT_PRICES.filter(p => !have.has(sig(p))).map(p => structuredClone(p));
        S.prices = [...added, ...S.prices];
        save();
        renderPrices();
        toastr.info(added.length ? `${added.length}개 모델을 추가했어요. 기존 값은 그대로예요.` : '추가할 새 기본값이 없어요.');
    });
    root.querySelector('#cl_price_reset').addEventListener('click', async () => {
        if (!await ctx().Popup.show.confirm('단가표 초기화', '기본 단가표로 되돌릴까요? 직접 넣은 값은 사라져요.')) return;
        S.prices = structuredClone(DEFAULT_PRICES);
        save();
        renderPrices();
    });
    bindOptions(root);
    bindBudget(root);
    bindTheme(root);
    root.querySelectorAll('.cl-estimate-btn').forEach(b => b.addEventListener('click', () => estimateNext()));
    windowPopup = new Popup(root, POPUP_TYPE.DISPLAY, null, {
        wide: true, large: true, allowVerticalScrolling: true, leftAlign: true,
        onClose: () => { windowPopup = null; },
    });
    applyTheme(windowPopup.dlg);
    windowPopup.dlg.classList.add('cl-win-popup');
    windowPopup.show().catch(() => { windowPopup = null; });
    syncOptions();
    selectTab(tab || currentTab);
    renderAll();
}

function el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids) if (k) n.append(k);
    return n;
}

function renderPluginStatus() {
    const needs = S.wallets.some(w => TYPES[w.type]?.lookup);
    const text = pluginOk === null ? '서버 플러그인 확인 중…'
        : pluginOk ? '✅ 서버 플러그인 연결됨 (DeepSeek·프록시 실제 잔액 조회 가능)'
            : needs ? '⚠️ 서버 플러그인이 없어서 DeepSeek·프록시 실제 잔액은 조회할 수 없어요. (Vertex 계산은 정상)'
                : 'ℹ️ 서버 플러그인 없음 (Vertex·AI Studio 계산에는 필요 없어요)';
    document.querySelectorAll('.cl-plugin-status').forEach(b => { b.textContent = text; });
}

function renderDiag() {
    const box = document.getElementById('cl_diag');
    if (!box) return;
    box.replaceChildren(
        el('div', { class: 'cl-note', text: '자동 보정은 이렇게 동작해요: 지갑의 "잔액 보정"에 콘솔에서 본 실제 잔액을 넣으면, 지난 보정 이후 장부가 계산한 금액과 실제로 줄어든 금액을 비교해요. 차이만큼 다음 계산에 배율을 곱해요. 보정할수록 정확해지고, 충전·최근 사용·너무 큰 차이처럼 믿기 어려운 경우는 자동으로 건너뛰어요. 가장 정확한 건 "콘솔 보고서로 맞추기"예요: 콘솔 결제 보고서의 날짜별 소계로 잔액과 배율을 한 번에 맞춰요. 처음 한 번 시작점(크레딧 받은 날·금액)을 넣으면, 다음부터는 지난번 이후 어제까지의 소계 하나만 넣으면 돼요.' }),
    );
    if (S.unpriced.length) box.append(el('div', { class: 'cl-note cl-warn-text', text: `⚠️ 단가표에 없는 모델: ${S.unpriced.join(', ')} → "단가표" 탭에서 추가하면 계산돼요.` }));
    const priced = S.wallets.filter(w => !TYPES[w.type]?.lookup);
    if (!priced.length) { box.append(el('div', { class: 'cl-note', text: '단가로 계산하는 지갑(Vertex·AI Studio·기타)이 없어요.' })); return; }
    for (const w of priced) {
        const unit = walletUnit(w);
        const f = w.calib?.factor;
        const calls = w.estCalls || 0;
        const approx = calls ? Math.round((w.estApprox || 0) / calls * 100) : 0;
        const lines = [
            f ? `보정 배율 ×${f.toFixed(2)} (${w.calib.n}번 보정, 마지막 ${timeAgo(w.calib.at)})${S.autoCalib ? '' : ' — 자동 보정 꺼짐이라 지금은 적용 안 함'}` : '아직 보정 기록 없음 (잔액 보정을 두 번 이상 하면 배워요)',
            w.base ? `마지막 잔액 입력 이후 ${calls}회, 장부 계산 ${fmt(w.spentSinceBase || 0, unit)}` : '시작 잔액이 없어요',
        ];
        if (calls && approx > 30) lines.push(`⚠️ ${approx}%가 토큰 추정(≈) 기록이에요. 스트리밍을 켜면 더 정확해요.`);
        box.append(el('div', { class: 'cl-card' },
            el('b', { text: w.name }),
            ...lines.map(l => el('div', { class: 'cl-sub', text: l })),
            el('div', { class: 'cl-row' },
                el('button', { class: 'menu_button', text: '잔액 보정', onclick: () => calibrate(w) }),
                el('button', { class: 'menu_button', text: '콘솔 보고서로 맞추기', title: '콘솔 결제 보고서의 소계로 잔액과 배율을 한 번에 맞춰요 (가장 정확)', onclick: () => calibrateByCost(w) }),
                f ? el('button', { class: 'menu_button', text: '보정 초기화', onclick: async () => {
                    if (!await ctx().Popup.show.confirm('보정 초기화', '배율을 ×1.00으로 되돌리고, 남아 있는 기록 금액을 전부 단가표 그대로 다시 계산할까요? 남은 잔액·오늘·이번 달·누적 사용액도 같이 바뀌어요.')) return;
                    w.calib = null;
                    const n = repriceSince(w, 0, 1);
                    save(); renderAll();
                    toastr.success(`배율을 ×1.00으로 되돌리고 기록 ${n}건을 다시 계산했어요.`, '크레딧 장부');
                } }) : null,
                el('button', { class: 'menu_button', text: '기록 다시 계산', title: '예전 배율로 계산된 기록을 지금 배율로 모두 다시 계산해요', onclick: async () => {
                    if (!await ctx().Popup.show.confirm('기록 다시 계산', `남아 있는 기록 금액을 지금 배율(×${calibFactor(w).toFixed(2)})로 전부 다시 계산할까요? 예전에 잘못된 배율로 계산된 기록이 섞여 있을 때 써요.`)) return;
                    const n = repriceSince(w, 0, calibFactor(w));
                    save(); renderAll();
                    toastr.success(n ? `기록 ${n}건을 다시 계산했어요.` : '바꿀 기록이 없었어요. 이미 모두 지금 배율이에요.', '크레딧 장부');
                } }))));
    }
}

/** Value of a cancelled-before-reply entry whether or not it was charged. */
function cancelValue(e, w) {
    if (e.costSrc === 'cancelled') return (e.tokenCost || 0) * rateOf(w);
    return entryValue(e) || 0;
}

function cancelLine(w, unit) {
    const list = periodEntries().filter(e => e.w === w.id && e.cancel);
    if (!list.length) return null;
    const early = list.filter(e => e.cancel === 'early');
    const parts = [`취소한 요청 ${list.length}회`];
    if (early.length) {
        const v = early.reduce((a, e) => a + cancelValue(e, w), 0);
        const skipped = early.filter(e => e.costSrc === 'cancelled').length;
        const note = !skipped ? '잔액에 포함' : skipped === early.length ? '잔액 미반영' : `잔액 반영 ${early.length - skipped}회, 미반영 ${skipped}회`;
        parts.push(`답 오기 전 ${early.length}회 · 약 ${fmt(v, unit)} (${note})`);
    }
    return el('div', { class: 'cl-sub', text: parts.join(' · '), title: '답이 오기 전에 취소한 요청은 입력 토큰만 추정했어요. 실제로 청구됐는지는 잔액 보정 때 비교해볼 수 있어요.' });
}

function cacheLine(w, unit) {
    const c = cacheStats(periodEntries().filter(e => e.w === w.id));
    if (!c.n) return c.unknown ? el('div', { class: 'cl-sub cl-cache-sum' }, `캐시 적중 알 수 없음 (${c.unknown}회 모두 추정 기록) `, helpBtn()) : null;
    const parts = [`캐시 적중 ${Math.round(c.rate * 100)}% (${c.hits}/${c.n}회)`];
    if (c.saved > 0) parts.push(`캐시로 아낀 금액 ${fmt(c.saved, unit)}`);
    else if (!c.hits) parts.push('이 기간엔 캐시가 안 걸렸어요');
    if (c.unknown) parts.push(`알 수 없음 ${c.unknown}회`);
    return el('div', { class: `cl-sub cl-cache-sum${c.hits ? ' cl-cache-line' : ''}` }, parts.join(' · ') + ' ', helpBtn());
}

/** For a lookup wallet whose lookups don't work: explain and offer token pricing instead. */
function stuckHint(w) {
    if (!TYPES[w.type]?.lookup) return null;
    const stuck = S.entries.filter(e => e.w === w.id && (e.costSrc === 'nolookup' || (e.costSrc === 'pending' && Date.now() - e.t >= PENDING_STALE_MS))).length;
    if (!stuck && !w.lastError) return null;
    return el('div', { class: 'cl-sub cl-warn-text' },
        `${stuck ? `잔액을 못 받아서 금액을 모르는 기록 ${stuck}건. ` : ''}잔액 조회가 안 되는 주소(예: 프록시·다른 경로로 연결한 Vertex)라면 토큰 단가로 계산하는 지갑으로 바꾸세요. `,
        el('button', { class: 'menu_button cl-mini', text: '단가로 계산하게 바꾸기', onclick: () => openEditor(w, { type: 'manual' }) }));
}

function renderWallets() {
    const box = document.getElementById('cl_wallets');
    if (!box) return;
    box.replaceChildren();
    const hs = budgetSpend();
    const hcur = S.budgetCur || '₩';
    box.append(el('div', { class: 'cl-card cl-hero' },
        el('div', { class: 'cl-hero-label', text: '이번 달 사용' }),
        el('div', { class: 'cl-hero-num', text: fmt(hs.month, hcur) }),
        el('div', { class: 'cl-sub', text: `오늘 ${fmt(hs.today, hcur)} · 지갑 ${S.wallets.length}개 합계` }),
        periodBar(renderAll)));
    if (!S.wallets.length) {
        box.append(el('div', { class: 'cl-note', text: '아직 지갑이 없어요. "지금 연결된 API로 추가"를 누르면 편해요.' }));
    }
    for (const w of S.wallets) {
        const unit = walletUnit(w);
        const rem = remainingOf(w);
        const st = spendStats(w);
        const spentMode = showsSpent(w);
        const tot = spentTotalOf(w);
        const bigText = spentMode ? `누적 ${fmt(tot.value, unit)}` : remainingText(w, true);
        const sub = [];
        if (spentMode) {
            sub.push(spentSinceText(tot));
            if (rem.value !== null) sub.push(`남은 ${remainingText(w)}`);
        } else if (tot.value > 0) {
            sub.push(`누적 사용 ${fmt(tot.value, unit)}`);
        }
        if (rem.kind === 'real') sub.push(`조회 ${timeAgo(rem.at)}`);
        if (rem.kind === 'est' && !spentMode) sub.push('추정치');
        if (keyLinks(w).length) sub.push(`🔑 ${keyLinks(w).map(id => keyInfo[id]?.label || '지워진 키').join(', ')}`);
        if (aliasHosts(w).length) sub.push(`묶인 주소 ${aliasHosts(w).length}개`);
        if (TYPES[w.type]?.source && !keyLinks(w).length && S.wallets.some(x => x !== w && x.type === w.type)) sub.push('기본 지갑');
        if (!TYPES[w.type]?.lookup && calibFactor(w) !== 1) sub.push(`보정 ×${calibFactor(w).toFixed(2)}`);
        if (w.lastDelta) sub.push(`최근 변동 ${fmt(w.lastDelta.amount, unit)}${w.lastDelta.calls > 1 ? ` (${w.lastDelta.calls}회)` : ''}`);

        const modeSel = el('select', { class: 'text_pole cl-cur cl-mode', title: '카드에 크게 보여줄 값' },
            ...DISPLAY_MODES.map(([v, t]) => el('option', { value: v, text: `표시: ${t}`, selected: (w.display || 'auto') === v })));
        modeSel.addEventListener('change', () => { w.display = modeSel.value; save(); renderAll(); });
        const card = el('div', { class: 'cl-card' },
            el('div', { class: 'cl-card-head' },
                el('b', { text: w.name }),
                el('span', { class: 'cl-type', text: TYPES[w.type]?.label || w.type })),
            el('div', { class: `cl-big${spentMode ? ' cl-big-spent' : ''}`, text: bigText }),
            sub.length ? el('div', { class: 'cl-sub', text: sub.join(' · ') }) : null,
            el('div', { class: 'cl-sub', text: `오늘 ${fmt(st.today, unit)} · 이번 달 ${fmt(st.month, unit)}` }),
            period === 'today' || period === 'month' ? null : el('div', { class: 'cl-sub cl-period-spend', text: `${periodLabel()} 사용 ${fmt(periodSpend(w), unit)}` }),
            cacheLine(w, unit),
            cancelLine(w, unit),
            errorLine(w),
            w.lastError ? el('div', { class: 'cl-sub cl-warn-text', text: `⚠️ ${w.lastError}` }) : null,
            stuckHint(w),
            el('div', { class: 'cl-row' },
                TYPES[w.type]?.lookup ? el('button', {
                    class: 'menu_button', text: refreshing.has(w.id) ? '조회 중…' : '잔액 조회',
                    disabled: refreshing.has(w.id), onclick: () => refreshBalance(w.id, true),
                }) : el('button', { class: 'menu_button', text: '잔액 보정', onclick: () => calibrate(w) }),
                TYPES[w.type]?.lookup ? null : el('button', { class: 'menu_button', text: '콘솔 보고서로 맞추기', title: '콘솔 결제 보고서의 소계로 잔액과 배율을 한 번에 맞춰요', onclick: () => calibrateByCost(w) }),
                el('button', { class: 'menu_button', text: '편집', onclick: () => openEditor(w) }),
                el('button', { class: 'menu_button', text: '삭제', onclick: () => removeWallet(w) }),
                modeSel),
        );
        box.append(card);
    }
}

const CALIB_MIN_CALLS = 5;
const CALIB_MIN_SPEND = 0.05;
const CALIB_RECENT_MS = 3 * 60 * 60 * 1000;

function resetBase(w, amount, at = Date.now()) {
    w.base = { amount, at };
    w.baseCarry = 0;
    w.spentSinceBase = 0;
    w.rawSinceBase = 0;
    w.estCalls = 0;
    w.estApprox = 0;
}

/** Start of the current Google billing day (US Pacific midnight), as a local timestamp. */
function billingDayStart(now = Date.now()) {
    try {
        const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
        const p = Object.fromEntries(f.formatToParts(new Date(now)).map(x => [x.type, Number(x.value)]));
        const ptAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
        const offset = Math.round((ptAsUtc - now) / 60000) * 60000;
        return Date.UTC(p.year, p.month - 1, p.day) - offset;
    } catch {
        const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime();
    }
}

const toLocalInput = (t) => {
    const d = new Date(t - new Date(t).getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
};
const fmtWhen = (t) => new Date(t).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Ledger spend on this wallet after `at` (exclusive), from the kept entries. */
function spendAfter(w, at) {
    const rate = rateOf(w);
    const r = { raw: 0, adj: 0, calls: 0, approx: 0 };
    for (const e of S.entries) {
        if (e.w !== w.id || e.t <= at || !Number.isFinite(e.cost) || !Number.isFinite(e.tokenCost)) continue;
        r.raw += e.tokenCost * rate;
        // Use today's factor: a record keeps the factor of the day it was made, which may have been wrong.
        r.adj += e.costSrc === 'tokens' ? e.tokenCost * rate * calibFactor(w) : e.cost;
        r.calls++;
        if (e.est) r.approx++;
    }
    // Records can be deleted or pushed out of the log; then some spend after `at` is missing.
    r.complete = logCompleteAfter(at);
    return r;
}

async function askBalance(w) {
    const { Popup, POPUP_TYPE } = ctx();
    const cur = remainingOf(w);
    // Never prefill the ledger's own estimate: saving it unchanged would make the next comparison meaningless.
    const amount = el('input', { class: 'text_pole', type: 'text', inputmode: 'decimal', value: '', placeholder: cur.value !== null ? `장부 추정 ${fmt(cur.value, walletUnit(w))} — 콘솔 숫자를 직접 넣어주세요` : '콘솔에서 본 숫자' });
    const when = el('input', { class: 'text_pole', type: 'datetime-local', value: toLocalInput(Date.now()) });
    const quick = (label, t) => el('button', { type: 'button', class: 'menu_button cl-mini', text: label, onclick: () => { when.value = toLocalInput(t()); } });
    const box = el('div', { class: 'cl-root cl-help' },
        el('h4', { text: `${w.name} 잔액 보정` }),
        el('label', { class: 'cl-field' }, el('span', { text: '콘솔에서 본 남은 금액' }), amount),
        el('label', { class: 'cl-field' }, el('span', { text: '이 금액이 언제까지 반영된 숫자인가요?' }), when),
        el('div', { class: 'cl-row' },
            quick('지금', () => Date.now()),
            quick('구글 결제일 오늘 시작', () => billingDayStart()),
            quick('오늘 0시', () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })),
        el('div', { class: 'cl-note', text: '구글 콘솔은 사용 금액이 몇 시간~하루 늦게 반영돼요. "지금"으로 넣으면 아직 반영 안 된 사용분이 장부에서 빠지지 않아요. 콘솔의 날짜별 비용에서 마지막으로 다 반영된 날을 보고, 그날이 끝난 시각을 넣으면 가장 정확해요.' }),
        el('div', { class: 'cl-note', text: '구글 결제의 하루는 미국 태평양 시간 기준이라, 한국 시간으로는 오후 4~5시에 날짜가 바뀌어요. "구글 결제일 오늘 시작"이 그 시각(= 어제 결제일의 끝)이에요.' }));
    const ok = await themedPopup(new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: '저장', cancelButton: '취소' })).show();
    if (!ok) return null;
    const n = Number(String(amount.value).replace(/[^0-9.\-]/g, ''));
    if (!String(amount.value).trim() || !Number.isFinite(n)) { toastr.warning('금액을 숫자로 입력해주세요.'); return null; }
    let at = when.value ? new Date(when.value).getTime() : Date.now();
    if (!Number.isFinite(at)) at = Date.now();
    if (at > Date.now() + 60000) { toastr.warning('미래 시각은 넣을 수 없어요.'); return null; }
    return { n, at: Math.min(at, Date.now()) };
}

/** The balance went up: a top-up, or the previous reference balance was wrong. Only the user knows. */
async function askTopup(w, r) {
    const { Popup, POPUP_TYPE } = ctx();
    const unit = walletUnit(w);
    const box = el('div', { class: 'cl-root cl-help' },
        el('h4', { text: '잔액이 지난번보다 늘었어요' }),
        el('div', { class: 'cl-note', text: `지난번 기준 잔액 ${fmt(w.base.amount, unit)} (${fmtWhen(w.base.at)}) → 이번 ${fmt(w.base.amount - r.actual, unit)}` }),
        el('div', { class: 'cl-note', text: '그 사이에 충전하거나 크레딧(무료 크레딧·환불 등)이 추가됐나요?' }));
    return !!await themedPopup(new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: '네, 충전·추가했어요', cancelButton: '아니요' })).show();
}

async function calibrate(w) {
    const input = await askBalance(w);
    if (!input) return;
    const { n, at } = input;
    const now = Date.now();
    const after = spendAfter(w, at);
    let report = null;
    if (w.base && Number.isFinite(w.base.amount)) {
        const lastUse = Math.max(0, ...S.entries.filter(e => e.w === w.id && e.t <= at).map(e => e.t));
        report = {
            from: w.base.at, to: at,
            actual: w.base.amount - n,
            // Accumulators run from the old base to now; drop what came after the new as-of time.
            raw: Math.max(0, (w.rawSinceBase || 0) - after.raw),
            shown: Math.max(0, (w.spentSinceBase || 0) - after.adj),
            calls: Math.max(0, (w.estCalls || 0) - after.calls),
            approx: Math.max(0, (w.estApprox || 0) - after.approx),
            reason: '',
        };
        const cancelled = S.entries.filter(e => e.w === w.id && e.cancel === 'early' && e.t > w.base.at && e.t <= at);
        const inc = cancelled.filter(e => e.costSrc !== 'cancelled');
        const exc = cancelled.filter(e => e.costSrc === 'cancelled');
        report.cancelIn = { n: inc.length, v: inc.reduce((a, e) => a + cancelValue(e, w), 0) };
        report.cancelOut = { n: exc.length, v: exc.reduce((a, e) => a + cancelValue(e, w), 0) };
        if (at <= w.base.at) report.reason = 'order';
        else if (!after.complete) report.reason = 'gone';
        else if (report.actual < 0) report.reason = await askTopup(w, report) ? 'topup' : 'badbase';
        else if (report.calls < CALIB_MIN_CALLS || report.raw / rateOf(w) < CALIB_MIN_SPEND) report.reason = 'small';
        else if (now - at < CALIB_RECENT_MS && at - lastUse < CALIB_RECENT_MS) report.reason = 'recent';
        else {
            const measured = report.actual / report.raw;
            report.measured = measured;
            if (measured < 0.2 || measured > 5) report.reason = 'outlier';
            else {
                const prev = w.calib?.factor;
                const next = prev ? prev * 0.4 + measured * 0.6 : measured;
                report.newFactor = Math.min(5, Math.max(0.2, next));
                if (S.autoCalib) w.calib = { factor: report.newFactor, at: now, n: (w.calib?.n || 0) + 1, last: measured };
            }
        }
    }
    resetBase(w, n, at);
    // Spend the console hasn't seen yet still comes off the balance.
    w.spentSinceBase = after.adj;
    repriceSince(w, at, calibFactor(w));
    w.rawSinceBase = after.raw;
    w.estCalls = after.calls;
    w.estApprox = after.approx;
    save();
    renderAll();
    if (!after.complete) toastr.warning('그 시각 이후 기록 중 오래된 일부가 이미 지워져서, 남은 잔액이 조금 높게 나올 수 있어요.');
    if (report) showCalibReport(w, report, after);
    else if (after.calls) toastr.info(`${fmtWhen(at)} 이후 장부에 쌓인 ${after.calls}회(${fmt(after.adj, walletUnit(w))})를 빼고 잔액을 계산해요.`);
}

// ------------------------------------------------------------ calibrate from the console's cost report
// Comparing balances needs two correct reference balances and no top-ups in between.
// The console's cost for a range of billing days needs neither, so it is the sturdier check.

/** Google billing-day (US Pacific) date of a timestamp, as YYYY-MM-DD. */
function ptYmd(t = Date.now()) {
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
    } catch { return dayKey(t); }
}

/** Start of a Pacific billing day given as YYYY-MM-DD. */
function ptDayStart(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    // 14:00 UTC is always inside that Pacific day (06:00 or 07:00 there).
    return billingDayStart(Date.UTC(y, m - 1, d, 14));
}

function nextYmd(ymd) {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** Ledger's token-price total (no correction) for this wallet between two times. */
function rawBetween(w, from, to) {
    const rate = rateOf(w);
    const r = { raw: 0, calls: 0, approx: 0 };
    for (const e of S.entries) {
        // Requests cancelled before a reply aren't charged by the ledger (unless set to), so leave them out too.
        if (e.w !== w.id || e.t < from || e.t >= to || !Number.isFinite(e.tokenCost) || e.costSrc === 'cancelled') continue;
        r.raw += e.tokenCost * rate;
        r.calls++;
        if (e.est) r.approx++;
    }
    r.complete = logCompleteAfter(from - 1);
    return r;
}

/** Re-prices this wallet's token-priced records from `since` with a new factor, keeping day totals in step. */
function repriceSince(w, since, factor) {
    const rate = rateOf(w);
    let n = 0;
    for (const e of S.entries) {
        if (e.w !== w.id || e.t < since || e.costSrc !== 'tokens' || !Number.isFinite(e.tokenCost) || !Number.isFinite(e.cost)) continue;
        const next = e.tokenCost * rate * factor;
        const delta = next - e.cost;
        if (!delta) continue;
        e.cost = next;
        const k = dayKey(e.t);
        if (w.daily && Number.isFinite(w.daily[k])) w.daily[k] = Math.max(0, w.daily[k] + delta);
        if (Number.isFinite(w.totalSpent)) w.totalSpent = Math.max(0, w.totalSpent + delta);
        n++;
    }
    if (w.base) {
        // Same rule as chargeTokens: only records from the reference time on count against the balance.
        w.spentSinceBase = (w.baseCarry || 0) + S.entries.filter(e => e.w === w.id && e.t >= w.base.at && Number.isFinite(e.cost) && Number.isFinite(e.tokenCost)).reduce((a, e) => a + e.cost, 0);
    }
    return n;
}

/**
 * Reconcile with the console's cost report, a day at a time (Google billing days, US Pacific).
 * The wallet keeps a checkpoint: the balance at the start of a billing day. Each time the user
 * types the report's subtotal from that day to yesterday, the checkpoint moves to today's start:
 * the balance is set from it, the correction factor is learned from the same days, and only
 * records since today's start are taken off by the ledger.
 */
async function calibrateByCost(w) {
    const { Popup, POPUP_TYPE } = ctx();
    const unit = walletUnit(w);
    const today = ptYmd();
    const yest = ptYmd(billingDayStart() - 3600e3);
    const firstDay = S.entries.find(e => e.w === w.id)?.t;
    const okCp = (x) => x && /^\d{4}-\d{2}-\d{2}$/.test(x.day) && Number.isFinite(x.amount) ? x : null;
    let cp = okCp(w.cp);
    // Already reconciled through yesterday: redo the last one instead (e.g. to fix a typo).
    const redo = !!(cp && cp.day > yest);
    if (redo) {
        cp = okCp(w.cpPrev);
        if (!cp) { toastr.info('어제까지 이미 맞췄어요. 내일(구글 결제일 기준) 다시 해주세요.', '크레딧 장부'); return; }
    }

    const startDay = el('input', { class: 'text_pole cl-date', type: 'date', value: cp?.day || (firstDay ? ptYmd(firstDay) : yest), max: today });
    const startAmt = el('input', { class: 'text_pole', type: 'text', inputmode: 'decimal', value: cp ? String(Math.round(cp.amount * 100) / 100) : '', placeholder: '예: 40000' });
    const to = el('input', { class: 'text_pole cl-date', type: 'date', value: yest, max: yest });
    const cost = el('input', { class: 'text_pole', type: 'text', inputmode: 'decimal', placeholder: `보고서의 소계 (${unit || '$'})` });
    const preview = el('div', { class: 'cl-note' });
    const num = (v) => Number(String(v).replace(/[^0-9.\-]/g, ''));
    const startBox = el('div', { class: 'cl-card' },
        el('b', { text: redo ? '오늘 이미 맞췄어요 — 다시 맞추기' : cp ? '시작점 (지난번에 맞춘 곳)' : '처음 한 번만: 시작점' }),
        el('div', { class: 'cl-note', text: redo
            ? '어제까지 이미 맞췄어요. 숫자를 잘못 넣었다면 지난번과 같은 기간으로 다시 맞출 수 있어요.'
            : cp
            ? '지난번에 맞춘 날과 그날 시작 때 잔액이에요. 보통 고칠 필요 없어요.'
            : '크레딧을 받은 날과 받은 금액을 넣어주세요 (콘솔 → 결제 → 크레딧에서 "원래 금액"). 또는 어떤 날짜와 그날 시작 때 남아 있던 금액이어도 돼요. 다음부터는 자동으로 채워져요.' }),
        el('div', { class: 'cl-row' }, el('span', { text: '날짜' }), startDay),
        el('label', { class: 'cl-field' }, el('span', { text: '그날 시작 때 잔액' }), startAmt));
    const upd = () => {
        const a = startDay.value;
        const b = to.value;
        if (!a || !b || a > b) { preview.textContent = '시작 날짜가 끝 날짜보다 늦어요. 끝 날짜는 어제까지만 고를 수 있어요.'; return; }
        const r = rawBetween(w, ptDayStart(a), ptDayStart(nextYmd(b)));
        const lines = [`이 기간 장부 기록: ${r.calls}회, 단가표 그대로 ${fmt(r.raw, unit)}${r.complete ? '' : ' (오래된 기록은 지워져서 일부만 있어요 — 잔액 계산엔 상관없어요)'}`];
        const s0 = num(startAmt.value);
        const c = num(cost.value);
        if (String(startAmt.value).trim() && String(cost.value).trim() && Number.isFinite(s0) && Number.isFinite(c)) {
            lines.push(`→ ${nextYmd(b)} 시작 때 잔액 ${fmt(s0 - c, unit)}`);
        }
        preview.replaceChildren(...lines.map(t => el('div', { text: t })));
    };
    for (const i of [startDay, startAmt, to, cost]) { i.addEventListener('input', upd); i.addEventListener('change', upd); }
    upd();
    const box = el('div', { class: 'cl-root cl-help' },
        el('h4', { text: `${w.name} — 콘솔 보고서로 맞추기` }),
        el('div', { class: 'cl-note', text: '구글 콘솔 → 결제 → 보고서에서 아래와 같은 기간을 고르고 "소계"를 넣으면, 잔액과 보정 배율을 한 번에 맞춰요. 프로모션 할인("기타 절감")은 빠진 금액(소계)이 맞아요. 무료 크레딧("크레딧" 칸)이 빠졌다면 그만큼은 다시 더해주세요.' }),
        el('div', { class: 'cl-note', text: '보고서는 날짜 단위라, 장부도 구글 결제일(미국 태평양 시간, 한국 시간 오후 4~5시에 날짜가 바뀜) 단위로 끊어서 비교해요. 오늘은 콘솔에 아직 다 안 잡혀서 어제까지만 넣고, 오늘 쓴 건 장부가 빼요.' }),
        startBox,
        el('div', { class: 'cl-row' }, el('b', { text: '보고서 기간' }), el('span', { text: '시작 날짜' }), el('span', { text: '~' }), to),
        el('label', { class: 'cl-field' }, el('span', { text: '그 기간 소계' }), cost),
        preview);
    const ok = await themedPopup(new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: '맞추기', cancelButton: '취소', allowVerticalScrolling: true })).show();
    if (!ok) return;

    const s0 = num(startAmt.value);
    const c = num(cost.value);
    const a = startDay.value;
    const b = to.value;
    if (!String(startAmt.value).trim() || !Number.isFinite(s0)) { toastr.warning('시작점 잔액을 숫자로 입력해주세요.'); return; }
    if (!String(cost.value).trim() || !Number.isFinite(c) || c < 0) { toastr.warning('소계를 숫자로 입력해주세요.'); return; }
    if (!a || !b || a > b || b > yest) { toastr.warning('날짜를 확인해주세요. 끝 날짜는 어제까지예요.'); return; }

    const start = ptDayStart(a);
    const end = ptDayStart(nextYmd(b));
    const r = rawBetween(w, start, end);
    // The ledger may not have been running on the first days (e.g. the day the credit was granted).
    const firstRec = S.entries.find(e => e.w === w.id)?.t;
    if (!firstRec || firstRec > start + 86400e3) r.complete = false;
    const lines = [
        `기간: ${a} ~ ${b} (구글 결제일 기준)`,
        `콘솔 소계: ${fmt(c, unit)} · 장부 (단가표 그대로): ${fmt(r.raw, unit)}, ${r.calls}회`,
    ];

    // 1. Correction factor, from the same days — only when the ledger saw all of them.
    const prev = calibFactor(w);
    const measured = r.raw > 0 ? c / r.raw : NaN;
    let factorNote = '';
    if (!r.complete) factorNote = '그 기간 앞쪽은 장부에 기록이 없어서(장부를 쓰기 전이거나 오래돼서 지워짐) 배율은 비교하지 않았어요. 다음부터는 기간이 짧아서 배율도 맞춰요.';
    else if (r.calls < CALIB_MIN_CALLS || r.raw / rateOf(w) < CALIB_MIN_SPEND) factorNote = '그 기간 기록이 적어서 배율은 그대로 뒀어요.';
    else if (measured < 0.2 || measured > 5) factorNote = `장부와 5배 넘게 달라서 배율은 그대로 뒀어요 (같은 결제 계정의 다른 서비스 비용이 섞였거나 기간·지갑이 맞는지 확인해주세요).`;
    else if (!S.autoCalib) factorNote = `자동 보정이 꺼져 있어서 배율은 그대로예요. 켜면 ×${measured.toFixed(2)}로 계산해요.`;
    else w.calib = { factor: measured, at: Date.now(), n: (w.calib?.n || 0) + 1, last: measured, by: 'cost' };
    if (Number.isFinite(measured) && r.complete && r.calls) lines.push(`오차: 단가표 기준 ${measured >= 1 ? '+' : ''}${Math.round((measured - 1) * 100)}%`);
    lines.push(factorNote ? `ℹ️ ${factorNote}` : `✅ 보정 배율 ×${prev.toFixed(2)} → ×${calibFactor(w).toFixed(2)}`);

    // 2. Balance: the start of the day after the range, then the ledger takes off what came since.
    const bal = s0 - c;
    resetBase(w, bal, end);
    const after = spendAfter(w, end - 1);
    w.rawSinceBase = after.raw;
    w.estCalls = after.calls;
    w.estApprox = after.approx;
    const n = repriceSince(w, Math.min(start, end), calibFactor(w));
    w.cpPrev = { day: a, amount: s0 };
    w.cp = { day: nextYmd(b), amount: bal };
    lines.push(`✅ ${nextYmd(b)} 시작 때 잔액 ${fmt(bal, unit)}`);
    if (after.calls) lines.push(`그 뒤 장부 기록 ${after.calls}회(${fmt(w.spentSinceBase || 0, unit)})를 빼서, 지금 남은 잔액은 ~${fmt(remainingOf(w).value, unit)}이에요.`);
    else lines.push(`그 뒤로는 기록이 없어서 지금 남은 잔액도 ${fmt(bal, unit)}이에요.`);
    if (n) lines.push(`기록 ${n}건의 금액과 오늘·이번 달·누적 사용액도 새 배율로 다시 계산했어요.`);
    lines.push(`다음엔 ${nextYmd(b)}부터 어제까지의 소계만 넣으면 돼요.`);
    if (r.calls && r.approx / r.calls > 0.3) lines.push(`⚠️ 기록의 ${Math.round(r.approx / r.calls * 100)}%가 토큰 수 추정(≈)이에요. 스트리밍을 켜면 배율이 더 정확해져요.`);
    save();
    renderAll();
    ctx().Popup.show.text(`${w.name} 맞춘 결과`, `<div class="cl-report">${lines.map(l => `<p>${escapeHtml(l)}</p>`).join('')}</div>`);
}

function showCalibReport(w, r, after) {
    const unit = walletUnit(w);
    const lines = [
        `비교 기간: ${fmtWhen(r.from)} → ${fmtWhen(r.to)}`,
        `그 사이 장부 계산: ${fmt(r.shown, unit)} (단가표 그대로면 ${fmt(r.raw, unit)}, ${r.calls}회)`,
        `실제로 줄어든 금액: ${fmt(r.actual, unit)}`,
    ];
    if (r.measured) lines.push(`오차: 단가표 기준 ${r.measured >= 1 ? '+' : ''}${Math.round((r.measured - 1) * 100)}%`);
    const why = {
        topup: '충전·크레딧 추가가 있어서 이 구간은 비교에 못 써요. 잔액만 맞췄어요.',
        badbase: '충전이 없었는데 잔액이 늘었다면, 지난번에 넣은 기준 잔액이 실제보다 낮았던 거예요 (예: 장부 추정치가 채워진 채로 저장됨). 이 구간은 비교에 못 써서 잔액만 맞췄어요. 배율이 틀린 것 같으면 진단·설정 탭의 "콘솔 보고서로 맞추기"를 써주세요. 기준 잔액이 틀려도 정확하게 맞출 수 있어요.',
        small: `아직 사용량이 적어서(${CALIB_MIN_CALLS}회 또는 ${fmt(CALIB_MIN_SPEND * rateOf(w), unit)} 미만) 비교하기 일러요. 잔액만 맞춰뒀어요.`,
        recent: '기준 시각이 지금이고 그 직전 3시간 안에 사용 기록이 있어요. 구글 결제는 늦게 반영돼서 이번엔 자동 보정을 건너뛰고 잔액만 맞췄어요. 다음엔 기준 시각을 "구글 결제일 오늘 시작"처럼 다 반영된 시각으로 넣어주세요.',
        order: '기준 시각이 지난번 보정 시각보다 앞이라 비교할 수 없어요. 잔액만 맞췄어요.',
        gone: '비교 기간의 기록 일부가 이미 지워져서(최근 기록만 보관) 정확히 비교할 수 없어요. 잔액만 맞췄어요.',
        outlier: '차이가 너무 커요(5배 이상). 같은 결제 계정에서 다른 서비스를 썼거나, 단가표에 없는/틀린 모델이 있을 수 있어요. 자동 보정하지 않았어요.',
    }[r.reason];
    if (why) lines.push(`ℹ️ ${why}`);
    if (why && calibFactor(w) !== 1) lines.push(`지금 적용 중인 보정 배율은 ×${calibFactor(w).toFixed(2)}예요. 장부가 계속 많이(또는 적게) 세고 있다면 이 배율 때문일 수 있어요.`);
    else if (r.newFactor) {
        lines.push(S.autoCalib
            ? `✅ 자동 보정 적용: 앞으로 계산에 ×${r.newFactor.toFixed(2)}를 곱해요.`
            : `자동 보정이 꺼져 있어요. 켜면 앞으로 ×${r.newFactor.toFixed(2)}를 곱해서 계산해요.`);
    }
    if (r.cancelIn?.n) lines.push(`장부 계산에는 답이 오기 전에 취소한 요청 ${r.cancelIn.n}회(약 ${fmt(r.cancelIn.v, unit)})가 들어 있어요. 이걸 빼면 ${fmt(r.shown - r.cancelIn.v, unit)}이에요. 실제로 줄어든 금액이 이쪽에 더 가까우면, 취소한 요청은 청구되지 않은 거예요.`);
    if (r.cancelOut?.n) lines.push(`답이 오기 전에 취소한 요청 ${r.cancelOut.n}회(약 ${fmt(r.cancelOut.v, unit)})는 잔액에서 빼지 않았어요. 이걸 넣으면 장부 계산은 ${fmt(r.shown + r.cancelOut.v, unit)}이에요. 실제로 줄어든 금액이 이쪽에 더 가까우면, 취소한 요청도 청구된 거예요.`);
    if (after?.calls) lines.push(`기준 시각 이후 장부에 쌓인 ${after.calls}회(${fmt(after.adj, unit)})는 콘솔에 아직 안 잡힌 걸로 보고 잔액에서 빼요.`);
    if (r.calls && r.approx / r.calls > 0.3) lines.push(`⚠️ 기록의 ${Math.round(r.approx / r.calls * 100)}%가 토큰 수 추정(≈)이에요. 스트리밍을 켜면 훨씬 정확해져요.`);
    const html = `<div class="cl-report">${lines.map(l => `<p>${escapeHtml(l)}</p>`).join('')}</div>`;
    ctx().Popup.show.text(`${w.name} 진단 결과`, html);
}

async function removeWallet(w) {
    const { Popup } = ctx();
    const ok = await Popup.show.confirm('지갑 삭제', `"${w.name}" 지갑과 그 통계를 지울까요? (API 키나 실리태번 연결은 건드리지 않아요)`);
    if (!ok) return;
    S.wallets = S.wallets.filter(x => x.id !== w.id);
    for (const e of S.entries) if (e.w === w.id) e.w = null;
    save();
    renderAll();
}

function currentConnection() {
    const o = ctx().chatCompletionSettings || {};
    const source = String(o.chat_completion_source || '');
    const viaProxy = !!o.reverse_proxy;
    const relay = (u) => /\.workers\.dev$/i.test(hostOf(u)) || /\.pages\.dev$/i.test(hostOf(u));
    if (source === 'custom') return { type: relay(o.custom_url) ? 'manual' : 'newapi', url: o.custom_url || '', source };
    if (viaProxy) return { type: relay(o.reverse_proxy) ? 'manual' : 'newapi', url: o.reverse_proxy, source, proxy: true };
    if (source === 'vertexai') return { type: 'vertex', source };
    if (source === 'makersuite') return { type: 'gemini', source };
    if (source === 'deepseek') return { type: 'deepseek', source };
    return { type: 'manual', url: '', source };
}

const isRelay = (u) => /\.(workers|pages)\.dev$/i.test(hostOf(u));
const SRC_ALIAS = { google: 'makersuite', oai: 'openai' };
const SRC_TYPE = { vertexai: 'vertex', makersuite: 'gemini', deepseek: 'deepseek' };

/** Moves unassigned past records that belong to wallet w into it. */
function claimEntries(w) {
    const lookup = TYPES[w.type]?.lookup;
    let n = 0;
    for (const e of S.entries) {
        if (e.w) continue;
        const hit = walletFor({ source: e.src, host: e.host, viaProxy: !!e.host && e.src !== 'custom', keyId: e.keyId }) === w;
        if (!hit) continue;
        e.w = w.id;
        n++;
        if (!lookup && Number.isFinite(e.tokenCost)) {
            e.cost = chargeTokens(w, e.tokenCost, e.t);
            e.costSrc = 'tokens';
        }
    }
    return n;
}

async function proxyHostsByName() {
    const map = {};
    try {
        const s = await loadSources(true);
        for (const p of s.proxies || []) map[p.name] = p.host;
        return { map, sources: s };
    } catch { /* plugin missing */ }
    try {
        const mod = await import('../../../openai.js');
        for (const p of mod.proxies || []) if (p?.name && p.url) map[p.name] = hostOf(p.url);
    } catch { /* layout changed */ }
    return { map, sources: null };
}

async function openImport() {
    if (windowPopup) selectTab('wallets');
    const box = document.getElementById('cl_editor');
    if (!box) return;
    const profiles = (ctx().extensionSettings.connectionManager?.profiles || []).filter(p => p && p.mode !== 'tc' && p.api);
    box.hidden = false;
    box.replaceChildren();
    await refreshActiveKeys();
    if (!profiles.length) {
        box.append(el('div', { class: 'cl-note', text: '채팅 완성(Chat Completion) 연결 프로필이 없어요. 실리태번 API 연결 화면의 "연결 프로필"에서 먼저 저장해주세요.' }),
            el('button', { class: 'menu_button', text: '닫기', onclick: () => { box.hidden = true; } }));
        return;
    }
    const { map: proxyHost, sources } = await proxyHostsByName();
    const keyLabel = (id) => (sources?.custom || []).concat(sources?.deepseek || []).find(k => k.id === id);
    const seen = new Set();

    const rows = profiles.map(p => {
        const source = SRC_ALIAS[p.api] || p.api;
        const proxyName = p.proxy && p.proxy !== 'None' ? p.proxy : '';
        let host = '';
        let url = '';
        if (source === 'custom') { url = p['api-url'] || ''; host = hostOf(url); }
        else if (proxyName && proxyHost[proxyName]) { host = proxyHost[proxyName]; url = `https://${host}`; }
        const viaProxy = !!proxyName;
        const type = SRC_TYPE[source];
        // A saved key id tells different accounts of the same kind apart.
        const sid = !host && type ? (p['secret-id'] || '') : '';
        const k = host || (sid ? `${source}|${sid}` : source);
        const existing = sid
            ? S.wallets.find(w => keyLinks(w).includes(sid))
            : walletFor({ source, host, viaProxy });
        const opts = [['skip', '가져오지 않기']];
        if (host) {
            opts.push(['new:newapi', '새 지갑: 프록시 (잔액 조회)'], ['new:manual', '새 지갑: 기타 (단가로 계산)'],
                ['join:vertex', 'Vertex 지갑에 묶기 (같은 Vertex 계정)'], ['join:gemini', 'AI Studio 지갑에 묶기 (같은 구글 키)']);
            for (const w of S.wallets) if (!TYPES[w.type].lookup && w.type !== 'vertex' && w.type !== 'gemini') opts.push([`join:${w.id}`, `"${w.name}" 지갑에 묶기`]);
        } else if (type) {
            opts.push([`new:${type}`, sid ? `새 지갑 (이 계정 전용): ${TYPES[type].label}` : `새 지갑: ${TYPES[type].label}`]);
            if (sid) for (const w of S.wallets.filter(x => x.type === type)) opts.push([`join:${w.id}`, `"${w.name}" 지갑에 묶기 (같은 계정)`]);
        }
        let def = 'skip';
        let note = '';
        const sameType = type ? S.wallets.filter(x => x.type === type) : [];
        if (existing) note = `이미 "${existing.name}" 지갑에 들어가요`;
        else if (seen.has(k)) note = '위 프로필과 같은 연결이에요';
        else if (!host && proxyName) note = '프록시 프리셋 주소를 못 찾았어요';
        else if (host) def = isRelay(url) ? 'join:vertex' : 'new:newapi';
        else if (sid && sameType.length === 1 && !keyLinks(sameType[0]).length) {
            def = `join:${sameType[0].id}`;
            note = `"${sameType[0].name}" 지갑과 같은 계정인지 확인해주세요. 다른 계정이면 "새 지갑"을 고르세요.`;
        } else if (type) def = `new:${type}`;
        else note = `${source}는 아직 지원하지 않아요`;
        if (sid && keyInfo[sid]) note = [`키: ${keyName(sid)}`, note].filter(Boolean).join(' · ');
        if (!existing) seen.add(k);
        let keyRef = null;
        if (source === 'custom') {
            const sid = p['secret-id'] || ((sources?.custom || []).length === 1 ? sources.custom[0].id : '');
            if (sid) keyRef = { slot: 'custom', id: sid };
        } else if (proxyName) keyRef = { slot: 'proxy', name: proxyName };
        const desc = [source, host || '', keyRef?.slot === 'custom' ? `키: ${keyLabel(keyRef.id)?.label || '이름 모름'}` : proxyName ? `프록시: ${proxyName}` : '', p.model || ''].filter(Boolean).join(' · ');
        const sel = el('select', { class: 'text_pole' }, ...opts.map(([v, t]) => el('option', { value: v, text: t, selected: v === def })));
        return { p, source, host, url, keyRef, sel, desc, note, sid };
    });

    const list = el('div', { class: 'cl-import' });
    for (const r of rows) {
        list.append(el('div', { class: 'cl-import-row' },
            el('div', {}, el('b', { text: r.p.name || '(이름 없음)' }), el('div', { class: 'cl-sub', text: r.desc }),
                r.note ? el('div', { class: 'cl-sub cl-warn-text', text: r.note }) : null),
            r.sel));
    }

    const apply = el('button', {
        class: 'menu_button', text: '선택한 대로 추가', onclick: () => {
            const created = [];
            const findOrMake = (type) => {
                let w = S.wallets.find(x => x.type === type);
                if (!w) {
                    w = newWalletOfType(type, type === 'vertex' ? 'Vertex' : 'AI Studio');
                    created.push(w);
                }
                return w;
            };
            let joined = 0;
            for (const r of rows) {
                const v = r.sel.value;
                if (v === 'skip') continue;
                if (v.startsWith('new:')) {
                    const type = v.slice(4);
                    if (TYPES[type].source && !r.sid && S.wallets.some(x => x.type === type)) continue;
                    if (r.sid && S.wallets.some(x => keyLinks(x).includes(r.sid))) continue;
                    if (!TYPES[type].source && S.wallets.some(x => hostOf(x.url) === r.host || aliasHosts(x).includes(r.host))) continue;
                    const w = newWalletOfType(type, r.p.name || TYPES[type].label);
                    if (!TYPES[type].source) w.url = r.url;
                    if (type === 'newapi') w.keyRef = r.keyRef;
                    if (type === 'deepseek') w.secretId = r.sid;
                    if (r.sid) w.keys = [{ id: r.sid, slot: keyInfo[r.sid]?.slot || '' }];
                    created.push(w);
                } else if (v.startsWith('join:')) {
                    const target = v.slice(5);
                    const w = (target === 'vertex' || target === 'gemini') ? findOrMake(target) : S.wallets.find(x => x.id === target);
                    if (!w) continue;
                    if (r.sid) {
                        if (S.wallets.some(x => keyLinks(x).includes(r.sid))) continue;
                        w.keys = [...(w.keys || []), { id: r.sid, slot: keyInfo[r.sid]?.slot || '' }];
                    } else {
                        if (S.wallets.some(x => aliasHosts(x).includes(r.host))) continue;
                        w.aliases = [...(w.aliases || []), r.url];
                    }
                    joined++;
                }
            }
            let moved = 0;
            for (const w of S.wallets) moved += claimEntries(w);
            box.hidden = true;
            save();
            renderAll();
            toastr.success(`지갑 ${created.length}개 추가, 주소 ${joined}개 묶음${moved ? `, 예전 기록 ${moved}건 정리` : ''}.`, '크레딧 장부');
            if (created.some(w => !TYPES[w.type].lookup)) toastr.info('Vertex/AI Studio/기타 지갑은 "잔액 보정"으로 지금 남은 금액을 넣어주세요.', '크레딧 장부');
            if (pluginOk) {
                (async () => {
                    for (const w of created) {
                        if (w.type === 'deepseek' || (w.type === 'newapi' && w.keyRef)) await refreshBalance(w.id, false);
                    }
                })();
            }
        },
    });
    box.append(
        el('b', { text: '연결 프로필에서 가져오기' }),
        el('div', { class: 'cl-note', text: '프로필마다 어떻게 할지 골라주세요. 내 클라우드플레어 워커처럼 전달만 하는 주소는 "Vertex 지갑에 묶기"를 고르면 돼요. 키 값은 읽지 않고 이름만 봐요.' }),
        list,
        el('div', { class: 'cl-row' }, apply, el('button', { class: 'menu_button', text: '취소', onclick: () => { box.hidden = true; } })),
    );
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function openEditor(existing, preset) {
    if (windowPopup) selectTab('wallets');
    const box = document.getElementById('cl_editor');
    if (!box) return;
    const w = existing ? { ...structuredClone(existing), ...(preset?.type ? { type: preset.type } : {}) } : {
        id: uid(), name: '', type: preset?.type || 'vertex', url: preset?.url || '', unit: '', auto: true, keyRef: null, secretId: '',
    };
    if (!existing && preset?.url) {
        const h = hostOf(preset.url);
        w.name = h.replace(/^api\./, '');
    } else if (!existing) {
        w.name = TYPES[w.type].label.split(' (')[0];
    }

    let sources = null;
    let sourcesErr = '';
    if (pluginOk) {
        try { sources = await loadSources(true); } catch (e) { sourcesErr = e.message; }
    }

    box.hidden = false;
    box.replaceChildren();
    const name = el('input', { class: 'text_pole', value: w.name, placeholder: '예: 돼지족발찜' });
    const type = el('select', { class: 'text_pole' }, ...Object.entries(TYPES).map(([k, v]) => el('option', { value: k, text: v.label, selected: k === w.type })));
    const url = el('input', { class: 'text_pole', value: w.url || '', placeholder: 'https://api.example.com/v1' });
    const keySel = el('select', { class: 'text_pole' });
    const dsSel = el('select', { class: 'text_pole' });
    const startBal = el('input', { class: 'text_pole', type: 'number', step: 'any', value: existing?.base?.amount ?? '', placeholder: '예: 287.40' });
    const curNow = w.unit || '$';
    const known = CURRENCIES.find(c => c.sym === curNow);
    const curSel = el('select', { class: 'text_pole cl-cur' },
        ...CURRENCIES.map(c => el('option', { value: c.sym, text: c.label, selected: known?.sym === c.sym })),
        el('option', { value: 'custom', text: '직접 입력', selected: !known }));
    const unit = el('input', { class: 'text_pole cl-unit', value: known ? '' : curNow, placeholder: '예: €' });
    const rate = el('input', { class: 'text_pole cl-rate', type: 'number', step: 'any', min: '0', value: String(rateOf(w)) });
    const rateLabel = el('span', { class: 'cl-sub' });
    const syncCur = (fromSelect) => {
        const custom = curSel.value === 'custom';
        unit.hidden = !custom;
        const sym = custom ? (unit.value.trim() || '?') : curSel.value;
        if (fromSelect && !custom) rate.value = String(CURRENCIES.find(c => c.sym === sym).rate);
        rateLabel.textContent = `1달러 = `;
        rate.hidden = sym === '$';
        rateLabel.hidden = sym === '$';
        rateSuffix.textContent = sym === '$' ? '' : sym;
    };
    const rateSuffix = el('span', { class: 'cl-sub' });
    curSel.addEventListener('change', () => syncCur(true));
    unit.addEventListener('input', () => syncCur(false));
    const auto = el('input', { type: 'checkbox', checked: w.auto !== false });
    const aliases = el('textarea', { class: 'text_pole', rows: '2', placeholder: 'https://내워커.workers.dev/v1' });
    aliases.value = (w.aliases || []).join('\n');

    function fillKeys() {
        keySel.replaceChildren(el('option', { value: '', text: '— 키를 골라주세요 —' }));
        for (const k of sources?.custom || []) {
            const v = `custom:${k.id}`;
            keySel.append(el('option', { value: v, text: `[사용자 지정 키] ${k.label} (${k.masked})${k.active ? ' · 현재 사용 중' : ''}`, selected: w.keyRef?.slot === 'custom' && w.keyRef.id === k.id }));
        }
        for (const p of sources?.proxies || []) {
            const v = `proxy:${p.name}`;
            keySel.append(el('option', { value: v, text: `[프록시 프리셋] ${p.name} (${p.host})`, selected: w.keyRef?.slot === 'proxy' && w.keyRef.name === p.name }));
        }
        dsSel.replaceChildren(el('option', { value: '', text: '현재 사용 중인 키' }));
        for (const k of sources?.deepseek || []) {
            dsSel.append(el('option', { value: k.id, text: `${k.label} (${k.masked})`, selected: w.secretId === k.id }));
        }
    }
    fillKeys();

    const rowUrl = el('label', { class: 'cl-field' }, el('span', { text: 'API 주소 (실리태번에 넣은 주소 그대로)' }), url);
    const rowKey = el('label', { class: 'cl-field' }, el('span', { text: '잔액 조회에 쓸 키 (실리태번에 저장된 것 중에서)' }), keySel,
        el('small', { text: '키 값은 서버 밖으로 나오지 않아요. 여기엔 이름과 끝 3글자만 보여요. 이 주소에 맞는 키를 골라야 해요.' }));
    const rowDs = el('label', { class: 'cl-field' }, el('span', { text: 'DeepSeek 키' }), dsSel);
    const rowBal = el('div', { class: 'cl-field' },
        el('span', { text: '화폐 단위 (콘솔에 보이는 잔액 기준)' }),
        el('div', { class: 'cl-row' }, curSel, unit, rateLabel, rate, rateSuffix),
        el('small', { text: '단가표는 달러 기준이라, 원·엔·위안이면 환율로 바꿔서 계산해요. 환율이 조금 틀려도 자동 보정이 맞춰가요.' }),
        el('span', { text: '지금 남은 잔액 (콘솔에서 확인한 값)' }), startBal,
        el('small', { text: '잔액을 모르면 비워두세요. 아래 "카드에 보여줄 값"이 자동이면 누적 사용액으로 보여줘요.' }));
    const display = el('select', { class: 'text_pole' },
        ...DISPLAY_MODES.map(([v, t]) => el('option', { value: v, text: t, selected: (w.display || 'auto') === v })));
    const resetTotal = el('input', { type: 'checkbox' });
    const totNow = existing ? spentTotalOf(existing) : null;
    const rowDisplay = el('div', { class: 'cl-field' },
        el('span', { text: '카드에 크게 보여줄 값' }), display,
        el('small', { text: '누적 사용액은 이 지갑으로 계산된 금액을 모두 더한 값이에요 (프록시는 서버가 알려주는 누적 사용액이 있으면 그걸 써요).' }),
        existing && totNow?.kind === 'ledger' ? el('label', { class: 'checkbox_label' }, resetTotal,
            el('span', { text: `누적 사용액을 0부터 다시 세기 (지금 ${fmt(totNow.value, walletUnit(existing))})` })) : null);
    syncCur(false);
    const rowAuto = el('label', { class: 'checkbox_label' }, auto, el('span', { text: '답장 후 자동으로 잔액 조회 (같은 지갑은 1분에 최대 1번)' }));
    const rowAlias = el('label', { class: 'cl-field' },
        el('span', { text: '같은 계정으로 계산할 다른 주소 (한 줄에 하나, 선택)' }), aliases,
        el('small', { text: '예: 같은 Vertex 계정으로 연결된 내 클라우드플레어 워커 주소. 이 주소로 보낸 요청도 이 지갑에서 빠져요. 주소는 이 실리태번 설정 안에만 저장돼요.' }));
    const noPlugin = el('div', { class: 'cl-note cl-warn-text', text: pluginOk ? (sourcesErr ? `키 목록을 못 읽었어요: ${sourcesErr}` : '') : '서버 플러그인이 없으면 이 종류는 실제 잔액 조회가 안 돼요. 기록과 토큰 수는 남아요.' });

    function sync() {
        const t = type.value;
        rowUrl.hidden = !(t === 'newapi' || t === 'manual');
        rowKey.hidden = t !== 'newapi';
        rowDs.hidden = t !== 'deepseek' || (sources?.deepseek || []).length < 2;
        rowBal.hidden = TYPES[t].lookup;
        rowAuto.hidden = !TYPES[t].lookup;
        noPlugin.hidden = !TYPES[t].lookup || (pluginOk && !sourcesErr);
    }
    type.addEventListener('change', sync);
    sync();

    const saveBtn = el('button', {
        class: 'menu_button', text: '저장', onclick: () => {
            const t = type.value;
            const out = {
                ...w,
                name: name.value.trim() || TYPES[t].label,
                type: t,
                url: url.value.trim(),
                unit: TYPES[t].lookup ? (w.unit || '') : (curSel.value === 'custom' ? unit.value.trim().slice(0, 4) : curSel.value),
                rate: TYPES[t].lookup ? undefined : (curSel.value === '$' ? 1 : Number(rate.value)),
                auto: auto.checked,
                display: display.value,
                aliases: aliases.value.split(/\s+/).map(s => s.trim()).filter(Boolean),
            };
            if (!TYPES[t].lookup) {
                if (!out.unit) { toastr.warning('화폐 단위를 입력해주세요.'); return; }
                if (!(out.rate > 0)) { toastr.warning('환율을 숫자로 입력해주세요. (예: 1달러 = 1400원)'); return; }
                if (existing?.base && existing.unit && existing.unit !== out.unit && startBal.value === String(existing.base.amount)) {
                    toastr.info('화폐 단위가 바뀌었어요. 남은 잔액도 새 단위로 다시 입력해주세요.', '크레딧 장부', { timeOut: 8000 });
                }
            }
            const badAlias = out.aliases.find(a => !hostOf(a));
            if (badAlias) { toastr.warning(`주소 형식을 확인해주세요: ${badAlias.slice(0, 40)}`); return; }
            const taken = S.wallets.find(x => x.id !== out.id && aliasHosts(x).some(h => aliasHosts(out).includes(h)));
            if (taken) { toastr.warning(`그 주소는 이미 "${taken.name}" 지갑에 묶여 있어요.`); return; }
            if ((t === 'newapi' || t === 'manual') && !hostOf(out.url)) { toastr.warning('API 주소를 확인해주세요.'); return; }
            if (t === 'newapi') {
                const v = keySel.value;
                out.keyRef = v.startsWith('custom:') ? { slot: 'custom', id: v.slice(7) } : v.startsWith('proxy:') ? { slot: 'proxy', name: v.slice(6) } : null;
            }
            if (t === 'deepseek') out.secretId = dsSel.value || '';
            // Requests may have landed while the editor was open: keep the live counters.
            const live = S.wallets.find(x => x.id === out.id);
            const wasLookup = !!(live && TYPES[live.type]?.lookup);
            if (live) { out.daily = live.daily; out.totalSpent = live.totalSpent; out.totalSince = live.totalSince; }
            if (resetTotal.checked) { out.totalSpent = 0; out.totalSince = Date.now(); }
            if (!Number.isFinite(out.totalSpent)) { out.totalSpent = 0; out.totalSince = Date.now(); }
            if (!TYPES[t].lookup) {
                const n = Number(startBal.value);
                if (startBal.value !== '' && Number.isFinite(n) && n !== existing?.base?.amount) {
                    resetBase(out, n);
                }
            }
            if (existing?.type !== t || existing?.url !== out.url || JSON.stringify(existing?.keyRef) !== JSON.stringify(out.keyRef)) {
                out.real = null;
                out.lastDelta = null;
                out.lastError = '';
            }
            const i = S.wallets.findIndex(x => x.id === out.id);
            if (i >= 0) S.wallets[i] = out; else S.wallets.push(out);
            // Past unassigned requests that belong here now get counted.
            claimEntries(out);
            // Was waiting on balance lookups, now priced by tokens: price what never got a cost.
            if (wasLookup && !TYPES[t].lookup) {
                const n = repriceUnresolved(out);
                if (n) toastr.info(`잔액을 못 받았던 기록 ${n}건을 단가표로 다시 계산했어요.`, '크레딧 장부');
            }
            const dupe = S.wallets.find(x => x.id !== out.id && x.type === out.type && (TYPES[t].source ? true : hostOf(x.url) === hostOf(out.url)));
            if (dupe && TYPES[t].source) toastr.info(`같은 종류 지갑이 여러 개예요. 계정마다 나누려면 관리 창의 "연결 관리" 탭에서 키를 각 지갑에 묶어주세요.`, '크레딧 장부', { timeOut: 8000 });
            else if (dupe) toastr.info(`"${dupe.name}"과 같은 주소라, 기록은 먼저 만든 지갑으로 들어가요.`);
            box.hidden = true;
            save();
            renderAll();
            if (TYPES[t].lookup && pluginOk && (t === 'deepseek' || out.keyRef)) refreshBalance(out.id, true);
        },
    });
    const cancel = el('button', { class: 'menu_button', text: '취소', onclick: () => { box.hidden = true; } });

    box.append(
        el('b', { text: existing ? '지갑 편집' : '새 지갑' }),
        el('label', { class: 'cl-field' }, el('span', { text: '이름' }), name),
        el('label', { class: 'cl-field' }, el('span', { text: '종류' }), type),
        rowUrl, rowKey, rowDs, rowBal, rowDisplay, rowAuto, rowAlias, noPlugin,
        el('div', { class: 'cl-row' }, saveBtn, cancel),
    );
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}


// ------------------------------------------------------- period filtering

let period = 'month';   // today | yest | d7 | d30 | month | lastmonth | all | custom
try { period = localStorage.getItem('cl_period') || 'month'; } catch { /* */ }
let customFrom = '';
let customTo = '';
/** Entry ids ticked in the log table, for the "selected" subtotal. */
const picked = new Set();

const PERIODS = [
    ['today', '오늘'],
    ['yest', '어제'],
    ['d7', '최근 7일'],
    ['d30', '최근 30일'],
    ['d90', '최근 90일'],
    ['month', '이번 달'],
    ['lastmonth', '지난달'],
    ['year', '올해'],
    ['all', '전체'],
    ['custom', '직접 고르기'],
];

function shiftDay(n) {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return dayKey(d.getTime());
}

/** Inclusive day-key range for the chosen period; null on a side means open. */
function periodRange() {
    const today = dayKey();
    switch (period) {
        case 'today': return { from: today, to: today };
        case 'yest': return { from: shiftDay(-1), to: shiftDay(-1) };
        case 'd7': return { from: shiftDay(-6), to: today };
        case 'd30': return { from: shiftDay(-29), to: today };
        case 'd90': return { from: shiftDay(-89), to: today };
        case 'year': return { from: today.slice(0, 4) + '-01-01', to: today };
        case 'month': return { from: today.slice(0, 7) + '-01', to: today };
        case 'lastmonth': {
            const now = new Date();
            const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
            const last = new Date(now.getFullYear(), now.getMonth(), 0);
            return { from: dayKey(first.getTime()), to: dayKey(last.getTime()) };
        }
        case 'custom': return { from: customFrom || null, to: customTo || null };
        default: return { from: null, to: null };
    }
}

function inPeriod(t) {
    const { from, to } = periodRange();
    const k = dayKey(t);
    return (!from || k >= from) && (!to || k <= to);
}

function periodLabel() {
    if (period !== 'custom') return (PERIODS.find(p => p[0] === period) || [])[1] || '';
    const { from, to } = periodRange();
    if (!from && !to) return '전체';
    return (from || '처음') + ' ~ ' + (to || '오늘');
}

const periodEntries = () => S.entries.filter(e => inPeriod(e.t));

/** Wallets can hold different currencies, so totals stay separated per unit. */
function sumByUnit(entries) {
    const byUnit = new Map();
    let unknown = 0;
    for (const e of entries) {
        const w = S.wallets.find(x => x.id === e.w);
        const unit = w ? walletUnit(w) : '$';
        const v = entryValue(e);
        if (v === null) { unknown++; continue; }
        byUnit.set(unit, (byUnit.get(unit) || 0) + v);
    }
    return { byUnit, unknown, n: entries.length };
}

function sumText(s) {
    const parts = [...s.byUnit.entries()].map(([unit, v]) => fmt(v, unit));
    if (!parts.length) parts.push(fmt(0));
    return parts.join(' · ') + ' — ' + s.n + '건' + (s.unknown ? ', 금액 모름 ' + s.unknown + '건' : '');
}

/** Per-wallet spend across the chosen period, taken from the daily totals. */
function periodSpend(w) {
    const { from, to } = periodRange();
    const inR = (k) => (!from || k >= from) && (!to || k <= to);
    const daily = w.daily || {};
    let sum = 0;
    for (const [k, v] of Object.entries(daily)) if (inR(k)) sum += v;
    // The daily table keeps ~2 months; older days come from the log and the archive.
    const oldest = Object.keys(daily).sort()[0] || '9999-99-99';
    if (!from || from < oldest) for (const r of summaryRows()) if (r.w === w.id && r.day < oldest && inR(r.day)) sum += r.cost;
    return sum;
}

function periodBar(onChange) {
    const sel = el('select', { class: 'text_pole cl-cur' },
        ...PERIODS.map(([v, t]) => el('option', { value: v, text: t, selected: period === v })));
    sel.addEventListener('change', () => {
        period = sel.value;
        try { localStorage.setItem('cl_period', period); } catch { /* */ }
        if (period === 'custom' && !customFrom && !customTo) { customFrom = shiftDay(-29); customTo = dayKey(); }
        onChange();
    });
    const row = el('div', { class: 'cl-row' }, el('b', { text: '기간' }), sel);
    if (period === 'custom') {
        const a = el('input', { type: 'date', class: 'text_pole cl-date', value: customFrom });
        const b = el('input', { type: 'date', class: 'text_pole cl-date', value: customTo });
        a.addEventListener('change', () => { customFrom = a.value; onChange(); });
        b.addEventListener('change', () => { customTo = b.value; onChange(); });
        row.append(a, el('span', { text: '~' }), b);
    }
    return row;
}

function entryValue(e) {
    if (Number.isFinite(e.cost)) return e.cost;
    if (e.costSrc === 'group' && Number.isFinite(e.groupCost) && e.groupN) return e.groupCost / e.groupN;
    return null;
}

/** What this entry would have cost without the cache, minus what it did cost — in the wallet's unit. */
function cacheSaving(e) {
    if (!(e.cached > 0) || e.est) return 0;
    const v = entryValue(e);
    if (v === null) return 0;
    const paid = costFromTokens(e.model, e, e.t);
    const full = costFromTokens(e.model, { ...e, cached: 0 }, e.t);
    if (!(paid > 0) || !(full > paid)) return 0;
    return v * (full / paid - 1);
}

/** Cache hits over exact (non-estimated) entries; estimated ones can't tell either way. */
function cacheStats(entries) {
    const exact = entries.filter(e => !e.est && e.in > 0);
    let inTok = 0, cachedTok = 0, hits = 0, saved = 0;
    for (const e of exact) {
        inTok += e.in;
        cachedTok += Math.min(e.cached || 0, e.in);
        if (e.cached > 0) hits++;
        saved += cacheSaving(e);
    }
    return { n: exact.length, unknown: entries.length - exact.length, hits, rate: inTok ? cachedTok / inTok : 0, saved };
}

const CACHE_HELP = [
    ['캐시가 뭐예요?', [
        '매번 보내는 프롬프트의 앞부분(시스템 프롬프트, 캐릭터 카드, 앞선 대화)은 거의 그대로예요. 버텍스·제미니는 최근에 받은 앞부분을 잠깐 기억해 두었다가, 같은 앞부분이 또 오면 기억해 둔 걸 다시 써요. 이걸 "캐시 적중"이라고 해요.',
        '캐시로 읽힌 입력은 보통 입력 단가의 10%만 내요. 단가표의 "캐시 $" 칸이 그 가격이에요.',
        '버텍스는 따로 설정하지 않아도 알아서 캐시해 줘요(암묵적 캐싱). 대신 걸린다는 보장은 없어요. DeepSeek도 비슷하게 자동으로 캐시돼요.',
    ]],
    ['언제 걸려요?', [
        '앞부분이 이전 요청과 글자 하나까지 똑같아야 해요. 처음으로 달라진 곳부터 뒤쪽은 전부 새로 읽어요.',
        '프롬프트가 너무 짧으면 안 걸려요. 모델마다 최소 길이가 있어요 (대략 1천~4천 토큰).',
        '시간이 지나면 잊어버려요. 정확한 시간은 공개되지 않았지만 보통 몇 분 정도예요. 오래 쉬었다가 보내면 안 걸릴 수 있어요.',
        '같은 모델로 보내야 해요.',
    ]],
    ['계속 ⚪만 나온다면', [
        '프롬프트 앞쪽에 매번 바뀌는 게 들어가 있을 수 있어요. 예: {{time}}·{{date}}·{{random}} 매크로, 앞쪽에 끼워지는 로어북·요약·작가 노트.',
        '컨텍스트가 꽉 차서 오래된 메시지가 하나씩 밀려나면, 그때마다 앞부분이 바뀌어서 캐시가 깨져요.',
        '모델이나 프리셋을 바꾼 직후의 첫 요청은 캐시가 안 걸려요.',
    ]],
    ['표시 읽는 법', [
        '🟢 72% — 입력 중 72%를 캐시로 읽었어요.',
        '⚪ — 캐시가 안 걸렸어요.',
        '? — 알 수 없어요. 응답에 토큰 정보가 없어서 추정한 기록이에요. 버텍스·제미니는 스트리밍을 끄고 보내면 실리태번이 이 정보를 버려서, 스트리밍을 켠 요청만 캐시를 확인할 수 있어요.',
        '지갑 카드의 "캐시 적중 %"는 고른 기간의 입력 토큰 중 캐시로 읽힌 비율이에요. "아낀 금액"은 캐시가 없었다면 더 냈을 금액이에요. ? 기록은 둘 다 빼고 계산해요.',
    ]],
];

function showCacheHelp() {
    const box = el('div', { class: 'cl-root cl-help' });
    for (const [title, lines] of CACHE_HELP) {
        box.append(el('h4', { text: title }), el('ul', {}, ...lines.map(t => el('li', { text: t }))));
    }
    const { Popup, POPUP_TYPE } = ctx();
    themedPopup(new Popup(box, POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true, leftAlign: true })).show();
}

const helpBtn = (text = '캐시란?') => el('button', { class: 'cl-help-btn', type: 'button', text, title: '캐시 설명 보기', onclick: (ev) => { ev.stopPropagation(); showCacheHelp(); } });

function cacheBadge(e) {
    if (e.cancel === 'early') return el('span', { class: 'cl-cache cl-cache-unk', text: '—', title: '답이 오기 전에 취소한 요청이에요' });
    if (e.est) return el('span', { class: 'cl-cache cl-cache-unk', text: '?', title: '응답에 토큰 정보가 없어서 캐시가 걸렸는지 알 수 없어요 (스트리밍을 끄고 보낸 요청 등)' });
    if (e.cached > 0) {
        const pct = e.in ? Math.round(Math.min(e.cached, e.in) / e.in * 100) : 0;
        return el('button', { type: 'button', class: 'cl-cache cl-cache-hit cl-cache-btn', text: `🟢 ${pct}%`, title: `입력 ${fmtTok(e.in)} 중 ${fmtTok(e.cached)}가 캐시에서 읽혔어요. 눌러서 자세히 보기`, onclick: () => showCacheDiagnosis(e) });
    }
    return el('button', { type: 'button', class: 'cl-cache cl-cache-miss cl-cache-btn', text: '⚪ 왜?', title: '캐시가 왜 안 걸렸는지 보기', onclick: () => showCacheDiagnosis(e) });
}

function isUnknown(e) {
    return !e.ext && !!e.gen && !['normal', 'swipe', 'regenerate', 'continue', 'impersonate'].includes(e.gen);
}

function renderRules() {
    const card = el('div', { class: 'cl-card' }, el('b', { text: '학습한 사용처' }));
    if (!S.originRules.length) {
        card.append(el('div', { class: 'cl-note', text: '아직 없어요. 위에서 "누구? ✎"를 눌러 보낸 확장을 지정하면 여기에 쌓여요.' }));
        return card;
    }
    const tbl = el('table', { class: 'cl-table' },
        el('tr', {}, ...['확장', '종류', '모델', '맞힌 횟수', ''].map(h => el('th', { text: h }))));
    for (const r of [...S.originRules].reverse()) {
        tbl.append(el('tr', {},
            el('td', { text: extLabel({ ext: r.ext, gen: r.gen }) }),
            el('td', { text: GEN_TYPES[r.gen] || r.gen }),
            el('td', { text: r.model || '', class: 'cl-model' }),
            el('td', { text: String(r.hits || 0) }),
            el('td', {}, el('button', {
                class: 'menu_button cl-mini', text: '✕', title: '이 학습 지우기',
                onclick: () => { S.originRules = S.originRules.filter(x => x !== r); applyRules(S.entries); save(); renderAll(); },
            }))));
    }
    card.append(tbl, el('div', { class: 'cl-note', text: '지우면 이 학습으로 붙인 이름도 "알 수 없음"으로 돌아가요. 잘못 붙은 기록은 사용 기록에서 ✎로 바로 고칠 수 있어요.' }));
    return card;
}

function renderWho() {
    const unknown = S.entries.filter(isUnknown);
    document.querySelectorAll('.cl-who-count').forEach(b => { b.textContent = unknown.length ? ` (${unknown.length})` : ''; });
    const box = document.getElementById('cl_who');
    if (!box) return;
    box.replaceChildren(el('div', { class: 'cl-note', text: '보낸 확장을 찾지 못한 기록이에요. "누구?"를 눌러 그때 쓴 확장을 고르면, 비슷한 요청은 다음부터 알아서 그 확장으로 표시해요. 요청 내용은 저장하지 않고 짧은 지문만 기억해요.' }));
    const card = el('div', { class: 'cl-card' }, el('b', { text: `이름이 필요한 기록 ${unknown.length}건` }));
    if (!unknown.length) card.append(el('div', { class: 'cl-note', text: '지금은 없어요 👍' }));
    else {
        const tbl = el('table', { class: 'cl-table' },
            el('tr', {}, ...['시간', '채팅', '모델', '입력/출력', '비용', ''].map(h => el('th', { text: h }))));
        for (const e of unknown.slice(-60).reverse()) {
            const w = S.wallets.find(x => x.id === e.w);
            const d = new Date(e.t);
            const time = (dayKey(e.t) === dayKey() ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            tbl.append(el('tr', {},
                el('td', { text: time + (e.fp ? '' : ' (이전)'), title: e.fp ? '' : '업데이트 전 기록: 이름만 바꿀 수 있고 학습은 안 돼요' }),
                el('td', { text: e.chat || '—' }),
                el('td', { text: e.model, class: 'cl-model' }),
                el('td', { text: `${fmtTok(e.in)} / ${fmtTok(e.out + (e.think || 0))}${e.est ? ' ≈' : ''}` }),
                el('td', { text: entryCostText(e, w) }),
                el('td', {}, el('button', { class: 'menu_button cl-mini cl-who', text: '누구? ✎', onclick: () => labelEntry(e) }))));
        }
        card.append(tbl);
        if (unknown.some(e => !e.fp)) card.append(el('div', { class: 'cl-note', text: '"(이전)" 표시는 1.0.9 전에 쌓인 기록이에요. 지문이 없어서 그 줄 이름만 바뀌고 학습은 안 돼요. 학습은 표시가 없는 줄에서 해주세요.' }));
    }
    box.append(card, renderRules());
}

let totalsBox = null;

const LOG_VIEWS = [['spend', '요금 기록'], ['cancel', '취소한 요청만'], ['errors', '오류만 (요금 없음)'], ['all', '전부 (오류 포함)']];
let logView = 'spend';
try { logView = localStorage.getItem('cl_log_view') || 'spend'; } catch { /* */ }
const periodErrors = () => (S.errors || []).filter(e => inPeriod(e.t));

function setLogView(v) {
    logView = v;
    try { localStorage.setItem('cl_log_view', v); } catch { /* */ }
}

function logViewBar() {
    const n = periodErrors().length;
    const sel = el('select', { class: 'text_pole cl-cur' },
        ...LOG_VIEWS.map(([v, t]) => el('option', { value: v, text: v === 'errors' && n ? `${t} · ${n}건` : t, selected: logView === v })));
    sel.addEventListener('change', () => { setLogView(sel.value); renderLog(); });
    return el('div', { class: 'cl-row' }, el('b', { text: '보기' }), sel);
}

function timeText(t, today = dayKey()) {
    const d = new Date(t);
    return (dayKey(t) === today ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

function walletCell(e, w) {
    return w ? document.createTextNode(w.name) : el('span', { class: 'cl-warn-text', text: e.host ? maskHost(e.host) : (e.src || '?') });
}

function errorSummary(list) {
    const card = el('div', { class: 'cl-card' }, el('b', { text: `${periodLabel()} 오류 ${list.length}건` }));
    if (!list.length) {
        card.append(el('div', { class: 'cl-note', text: '이 기간엔 실패한 요청이 없어요 👍' }));
        return card;
    }
    const ul = el('ul', { class: 'cl-tips' });
    for (const [k, l] of groupEntries(list, e => e.err)) {
        ul.append(el('li', {}, el('b', { text: `${errLabel(k)} ${l.length}회` }), ` — ${(ERR_KINDS[k] || ERR_KINDS.other)[1]}`));
    }
    card.append(ul,
        el('div', { class: 'cl-note', text: '구글은 400·500번대 오류로 실패한 요청에는 요금을 매기지 않아요. 그래서 이 기록은 잔액·합계에 들어가지 않아요. 오류는 최근 ' + MAX_ERRORS + '건만 보관하고, 오류 내용의 주소·키처럼 보이는 부분은 가려서 저장해요.' }),
        el('div', { class: 'cl-row' }, el('button', {
            class: 'menu_button cl-mini', text: '오류 기록 지우기',
            onclick: async () => {
                if (!await ctx().Popup.show.confirm('오류 기록 지우기', '저장된 오류 기록을 모두 지울까요? 요금 기록은 그대로예요.')) return;
                S.errors = [];
                save();
                renderAll();
            },
        })));
    return card;
}

function renderErrorLog(box) {
    const list = filtered(periodErrors());
    box.append(errorSummary(list));
    if (!list.length) return;
    const today = dayKey();
    const tbl = el('table', { class: 'cl-table' },
        el('tr', {}, ...['시간', '지갑', '사용처', '모델', '오류', '내용'].map(h => el('th', { text: h }))));
    for (const e of list.slice(-LOG_ROWS).reverse()) {
        const w = S.wallets.find(x => x.id === e.w);
        tbl.append(el('tr', {},
            el('td', { text: timeText(e.t, today), class: 'cl-nowrap' }),
            el('td', {}, walletCell(e, w)),
            el('td', { text: originText(e, { ...S, showModel: false }) || '—' }),
            el('td', { text: e.model || '—', class: 'cl-model' }),
            el('td', { class: 'cl-err-cell', text: errLabel(e.err), title: (ERR_KINDS[e.err] || ERR_KINDS.other)[1] }),
            el('td', { class: 'cl-err-msg', text: e.msg || (e.code ? `HTTP ${e.code}` : '—') })));
    }
    box.append(el('div', { class: 'cl-card' }, el('div', { class: 'cl-scroll' }, tbl)));
}

/** Wallet card line: failed requests in the period (no charge). */
function errorLine(w) {
    const list = periodErrors().filter(e => e.w === w.id);
    if (!list.length) return null;
    const by = groupEntries(list, e => e.err).slice(0, 3).map(([k, l]) => `${errLabel(k).replace(/ \(.*\)$/, '')} ${l.length}`);
    return el('div', { class: 'cl-sub' }, `⚠️ 실패한 요청 ${list.length}회 (${by.join(' · ')}) · 요금 없음 `,
        el('button', { class: 'cl-help-btn', type: 'button', text: '보기', onclick: () => { setLogView('errors'); selectTab('log'); renderLog(); } }));
}

/** Grand total for the period, the subtotal of whatever is ticked, and delete tools. */
// ------------------------------------------------------------ log filter
// Every condition must hold (they stack). Kept per device.

const LOG_FILTER_DIMS = [
    ['wallet', '지갑', (e) => S.wallets.find(x => x.id === e.w)?.name || '(지갑 없음)'],
    ['chat', '채팅', (e) => e.chat || '(채팅 없음)'],
    ['ext', '확장 (보낸 곳)', (e) => extLabel(e)],
    ['gen', '생성 종류', (e) => e.direct ? '외부 API 직접 호출' : (GEN_TYPES[e.gen] || e.gen || '(이전 기록)')],
    ['model', '모델', (e) => e.model || '(모름)'],
    ['status', '결과', (e) => e.err ? `오류 · ${errLabel(e.err).replace(/ \(.*\)$/, '')}` : e.cancel === 'early' ? '취소 (답 오기 전)' : e.cancel ? '취소 (중간에 멈춤)' : '정상'],
    ['cache', '캐시', (e) => e.err ? '(오류)' : e.cancel === 'early' ? '(답 전 취소)' : e.est ? '알 수 없음' : e.cached > 0 ? '🟢 적중' : '⚪ 안 걸림'],
    ['think', '생각 토큰', (e) => e.err ? '(오류)' : e.think > 0 ? '있음' : '없음'],
    ['est', '토큰 값', (e) => e.err ? '(오류)' : e.est ? '≈ 추정값' : '실제값'],
];
const LOG_FILTER_RANGES = [
    ['cost', '비용', (e) => e.err ? null : entryValue(e)],
    ['in', '입력 토큰', (e) => e.err ? null : (e.in || 0)],
    ['out', '출력 토큰', (e) => e.err ? null : (e.out || 0)],
    ['cached', '캐시 토큰', (e) => e.err ? null : (e.cached || 0)],
];
let logFilter = { sel: {}, min: {}, max: {}, q: '' };
try { logFilter = { ...logFilter, ...JSON.parse(localStorage.getItem('cl_log_filter') || '{}') }; } catch { /* */ }
let filterOpen = false;
const saveLogFilter = () => { try { localStorage.setItem('cl_log_filter', JSON.stringify(logFilter)); } catch { /* */ } };
const numOk = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v));

function filterCount() {
    let n = Object.values(logFilter.sel || {}).filter(v => v).length;
    for (const [k] of LOG_FILTER_RANGES) n += (numOk(logFilter.min?.[k]) ? 1 : 0) + (numOk(logFilter.max?.[k]) ? 1 : 0);
    if ((logFilter.q || '').trim()) n++;
    return n;
}

function matchLog(e, skip = null) {
    for (const [k, , f] of LOG_FILTER_DIMS) {
        if (k === skip) continue;
        const want = logFilter.sel?.[k];
        if (want && f(e) !== want) return false;
    }
    for (const [k, , f] of LOG_FILTER_RANGES) {
        const lo = logFilter.min?.[k], hi = logFilter.max?.[k];
        if (!numOk(lo) && !numOk(hi)) continue;
        const v = f(e);
        if (v === null || !Number.isFinite(v)) return false;
        if (numOk(lo) && v < Number(lo)) return false;
        if (numOk(hi) && v > Number(hi)) return false;
    }
    const q = (logFilter.q || '').trim().toLowerCase();
    if (q) {
        const w = S.wallets.find(x => x.id === e.w);
        const hay = [fullOrigin(e), e.model, w?.name, e.msg, e.err ? errLabel(e.err) : ''].join(' ').toLowerCase();
        if (!q.split(/\s+/).every(t => hay.includes(t))) return false;
    }
    return true;
}

const filtered = (list) => filterCount() ? list.filter(matchLog) : list;

/** The filter panel; option lists come from the rows the current period/view shows. */
function filterCard(base) {
    const n = filterCount();
    const change = () => { saveLogFilter(); picked.clear(); renderLog(); };
    const grid = el('div', { class: 'cl-filter-grid' });
    for (const [k, label, f] of LOG_FILTER_DIMS) {
        const counts = new Map();
        // Counts respect the other filters, so each number is what you'd get by picking it.
        for (const e of base) { if (!matchLog(e, k)) continue; const v = f(e); counts.set(v, (counts.get(v) || 0) + 1); }
        const cur = logFilter.sel?.[k] || '';
        if (cur && !counts.has(cur)) counts.set(cur, 0);
        const sel = el('select', { class: `text_pole${cur ? ' cl-filter-on' : ''}` },
            el('option', { value: '', text: '전체' }),
            ...[...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
                .map(([v, c]) => el('option', { value: v, text: `${v} (${c})`, selected: v === cur })));
        sel.addEventListener('change', () => { logFilter.sel = { ...logFilter.sel, [k]: sel.value }; change(); });
        grid.append(el('label', { class: 'cl-filter-item' }, el('span', { text: label }), sel));
    }
    for (const [k, label] of LOG_FILTER_RANGES) {
        const mk = (side, ph) => {
            const v = logFilter[side]?.[k];
            const inp = el('input', { type: 'number', step: 'any', min: '0', class: `text_pole${numOk(v) ? ' cl-filter-on' : ''}`, placeholder: ph, value: numOk(v) ? String(v) : '' });
            inp.addEventListener('change', () => { logFilter[side] = { ...(logFilter[side] || {}), [k]: inp.value === '' ? '' : Number(inp.value) }; change(); });
            return inp;
        };
        grid.append(el('label', { class: 'cl-filter-item' }, el('span', { text: `${label} 범위` }),
            el('div', { class: 'cl-filter-range' }, mk('min', '이상'), el('span', { text: '~' }), mk('max', '이하'))));
    }
    const q = el('input', { type: 'search', class: `text_pole${(logFilter.q || '').trim() ? ' cl-filter-on' : ''}`, placeholder: '채팅·확장·모델·지갑·오류 내용에서 찾기 (띄어 쓰면 모두 포함)', value: logFilter.q || '' });
    q.addEventListener('change', () => { logFilter.q = q.value; change(); });
    const det = el('details', { class: 'cl-card cl-filter' },
        el('summary', {},
            el('b', { text: '🔍 필터' }),
            el('span', { class: n ? 'cl-filter-badge' : 'cl-sub', text: n ? `${n}개 적용 중 · 모두 맞는 것만` : '눌러서 열기 · 여러 개 걸면 모두 맞는 것만 나와요' }),
            n ? el('button', { type: 'button', class: 'menu_button cl-mini', text: '필터 모두 풀기', onclick: (ev) => { ev.preventDefault(); logFilter = { sel: {}, min: {}, max: {}, q: '' }; change(); } }) : null),
        el('label', { class: 'cl-filter-item cl-filter-q' }, el('span', { text: '검색' }), q),
        grid,
        el('div', { class: 'cl-note', text: '비용 범위는 그 기록의 지갑 화폐 기준이에요 ($ 지갑이면 달러, ₩ 지갑이면 원). 목록 옆 숫자는 다른 필터까지 걸었을 때 그걸 고르면 나오는 건수예요.' }));
    det.open = filterOpen || n > 0;
    det.addEventListener('toggle', () => { filterOpen = det.open; });
    return det;
}

function refreshTotals() {
    if (!totalsBox) return;
    const fOn = filterCount() > 0;
    const all = filtered(periodEntries());
    const mine = all.filter(e => picked.has(e.id));
    totalsBox.replaceChildren(
        el('div', { class: 'cl-total-line' },
            el('b', { text: `${periodLabel()}${fOn ? ' 필터 결과' : ''} 합계: ` }),
            document.createTextNode(sumText(sumByUnit(all)))),
        el('div', { class: `cl-total-line${mine.length ? ' cl-total-sel' : ' cl-note'}` },
            el('b', { text: '체크한 것만: ' }),
            document.createTextNode(mine.length ? sumText(sumByUnit(mine)) : '표에서 체크하면 그것만 따로 더하고, 지울 수도 있어요.')),
        el('div', { class: 'cl-row' },
            mine.length ? el('button', { class: 'menu_button cl-mini', text: '체크 해제', onclick: () => { picked.clear(); renderLog(); } }) : null,
            mine.length ? el('button', { class: 'menu_button cl-mini', text: `체크한 ${mine.length}건 지우기`, onclick: () => askDelete(mine.length, `체크한 ${mine.length}건`, e => picked.has(e.id)) }) : null,
            all.length ? el('button', { class: 'menu_button cl-mini', text: fOn ? `필터에 맞는 ${all.length}건 지우기` : `${periodLabel()} 기록 지우기`, onclick: () => fOn
                ? askDelete(all.length, `${periodLabel()} 중 필터에 맞는 기록 ${all.length}건`, e => inPeriod(e.t) && matchLog(e))
                : askDelete(all.length, `${periodLabel()} 기록 ${all.length}건`, e => inPeriod(e.t)) }) : null));
}

const DELETE_NOTE = '잔액·오늘/이번 달 사용액·모아보기 합계는 그대로 남아요. 지운 기록은 표에서 사라지고, 캐시 진단·보낸 곳 지정·콘솔 보정 비교에는 더 쓸 수 없어요.';

async function askDelete(n, what, pred) {
    if (!n) return;
    if (!await ctx().Popup.show.confirm('기록 지우기', `${what}을 사용 기록에서 지울까요? ${DELETE_NOTE}`)) return;
    const done = deleteEntries(pred);
    toastr.success(`${done}건을 지웠어요. 합계와 잔액은 그대로예요.`, '크레딧 장부');
}

function renderLog() {
    renderLogInner();
    labelTables(document.getElementById('cl_log'));
}

function renderLogInner() {
    const box = document.getElementById('cl_log');
    if (!box) return;
    box.replaceChildren();

    totalsBox = el('div', { class: 'cl-totals' });
    box.append(el('div', { class: 'cl-card' }, periodBar(renderLog), logViewBar(), totalsBox));
    refreshTotals();

    if (logView === 'errors') { box.append(filterCard(periodErrors())); renderErrorLog(box); return; }

    let inRange = periodEntries();
    if (logView === 'cancel') inRange = inRange.filter(e => e.cancel);
    if (logView === 'all') inRange = [...inRange, ...periodErrors()].sort((a, b) => a.t - b.t);
    box.append(filterCard(inRange));
    const before = inRange.length;
    inRange = filtered(inRange);
    const allRows = inRange.slice(-LOG_ROWS).reverse();
    const rows = allRows.filter(e => !e.err);
    if (!allRows.length) {
        box.append(el('div', { class: 'cl-note', text: before && filterCount() ? `필터에 맞는 기록이 없어요. (${periodLabel()} ${before}건 중 0건)` : logView === 'cancel' ? `${periodLabel()} 취소한 요청이 없어요.` : `${periodLabel()} 기록이 없어요.` }));
        return;
    }

    const allBox = el('input', { type: 'checkbox', title: '보이는 줄 전체 선택' });
    allBox.checked = rows.every(e => picked.has(e.id));
    allBox.addEventListener('change', () => {
        for (const e of rows) { if (allBox.checked) picked.add(e.id); else picked.delete(e.id); }
        renderLog();
    });

    const today = dayKey();
    const cols = logCols();
    const tbl = el('table', { class: 'cl-table cl-log' },
        el('tr', {}, el('th', { class: 'cl-pick c-pick' }, allBox),
            ...cols.map((k, i) => {
                const th = el('th', { class: LOG_COLS[k].cls, 'data-col': k }, el('span', { class: 'cl-th-t' }, ...(k === 'cache' ? ['캐시 ', helpBtn('?')] : [LOG_COLS[k].head || LOG_COLS[k].label])));
                if (logWidths[k]) th.style.width = `${logWidths[k]}px`;
                if (i < cols.length - 1) th.append(resizeHandle(th, k));
                return th;
            })));
    for (const e of allRows) {
        const w = S.wallets.find(x => x.id === e.w);
        let cb = null;
        if (!e.err) {
            cb = el('input', { type: 'checkbox' });
            cb.checked = picked.has(e.id);
            // Only the totals change, so the table is left alone to keep scroll position.
            cb.addEventListener('change', () => {
                if (cb.checked) picked.add(e.id); else picked.delete(e.id);
                tr.classList.toggle('cl-picked', cb.checked);
                refreshTotals();
            });
        }
        const tr = el('tr', { class: `cl-logrow${e.err ? ' cl-err-row' : ''}${cb?.checked ? ' cl-picked' : ''}`, title: '눌러서 자세히 보기' },
            el('td', { class: 'cl-pick c-pick' }, cb),
            ...cols.map(k => LOG_COLS[k].cell(e, w, today)));
        const detail = el('tr', { class: 'cl-detail' }, el('td', { colspan: String(cols.length + 1) }, entryDetail(e, w)));
        detail.hidden = !openRows.has(e.id);
        tr.classList.toggle('cl-open', !detail.hidden);
        tr.addEventListener('click', (ev) => {
            if (ev.target.closest('input, button, a, select')) return;
            detail.hidden = !detail.hidden;
            tr.classList.toggle('cl-open', !detail.hidden);
            if (detail.hidden) openRows.delete(e.id); else openRows.add(e.id);
        });
        tbl.append(tr, detail);
    }
    const more = (inRange.length > allRows.length ? ` (${inRange.length}건 중 최근 ${allRows.length}건만 표시)` : '') + (filterCount() ? ` 필터: ${before}건 중 ${inRange.length}건.` : '');
    box.append(
        el('div', { class: 'cl-row cl-log-tools' },
            el('span', { class: 'cl-note', text: '줄을 누르면 시간·사용처·모델이 펼쳐져요.' }),
            el('button', { class: 'menu_button cl-mini', text: '⚙ 보일 칸 고르기', onclick: () => pickLogCols() })),
        el('div', { class: 'cl-card cl-log-card' }, tbl),
        el('div', { class: 'cl-note', text: `≈ 표시는 응답에 토큰 수가 없어서 실리태번 토큰 계산기로 추정한 값이에요 (생각 토큰은 빠져요).${more}` }),
        el('div', { class: 'cl-note' }, '캐시: 🟢 = 입력 중 캐시로 읽힌 비율, ⚪ = 안 걸림, ? = 알 수 없음. ', helpBtn('캐시 설명 보기')));
    // Widths saved on a wider screen must not push the table sideways here.
    requestAnimationFrame(() => {
        if (tbl.scrollWidth > tbl.parentElement.clientWidth + 2) for (const c of tbl.rows[0].cells) c.style.width = '';
    });
}

// Column widths the user dragged, per device (a phone and a PC want different ones).
let logWidths = {};
try { logWidths = JSON.parse(localStorage.getItem('cl_log_widths') || '{}') || {}; } catch { /* */ }
const saveLogWidths = () => { try { localStorage.setItem('cl_log_widths', JSON.stringify(logWidths)); } catch { /* */ } };

function resizeHandle(th, key) {
    const h = el('span', { class: 'cl-col-grip', title: '끌어서 칸 넓이 조절 · 두 번 누르면 원래대로' });
    h.addEventListener('click', (ev) => ev.stopPropagation());
    h.addEventListener('dblclick', (ev) => {
        ev.stopPropagation();
        delete logWidths[key]; saveLogWidths(); renderLog();
    });
    h.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const table = th.closest('table');
        const ths = [...table.rows[0].cells];
        // Fixed columns keep their width; the free ("flex") ones give up room, down to a floor.
        const slack = ths.filter(c => c !== th && c.classList.contains('c-flex') && !c.style.width)
            .reduce((a, c) => a + Math.max(0, c.getBoundingClientRect().width - 70), 0);
        const startX = ev.clientX;
        const startW = th.getBoundingClientRect().width;
        const max = startW + slack;
        h.setPointerCapture?.(ev.pointerId);
        h.classList.add('cl-dragging');
        const move = (e2) => { th.style.width = `${Math.round(Math.min(max, Math.max(32, startW + e2.clientX - startX)))}px`; };
        const up = () => {
            h.removeEventListener('pointermove', move);
            h.removeEventListener('pointerup', up);
            h.removeEventListener('pointercancel', up);
            h.classList.remove('cl-dragging');
            logWidths[key] = Math.round(th.getBoundingClientRect().width);
            saveLogWidths();
        };
        h.addEventListener('pointermove', move);
        h.addEventListener('pointerup', up);
        h.addEventListener('pointercancel', up);
    });
    return h;
}

/** Rows opened to show details (kept across re-renders). */
const openRows = new Set();

const walletText = (e, w) => w ? w.name : `지갑 없음 (${e.host ? maskHost(e.host) : e.src || '?'})`;
const tokText = (e) => `${fmtTok(e.in)}/${fmtTok(e.out)}${e.think ? `(${fmtTok(e.think)})` : ''}${e.est ? '≈' : ''}`;

const fullOrigin = (e) => originText(e, { ...S, showChat: true, showExt: true, showGen: true, showModel: false }) || '—';

const LOG_COLS = {
    time: { label: '시간', cls: 'c-time', cell: (e, w, today) => el('td', { class: 'c-time', text: timeText(e.t, today) }) },
    wallet: { label: '지갑', cls: 'c-wallet', cell: (e, w) => el('td', { class: `c-wallet${w ? '' : ' cl-warn-text'}`, text: w ? w.name : '없음', title: walletText(e, w) }) },
    orig: { label: '사용처 (채팅·확장·종류 전부)', head: '사용처', cls: 'c-orig c-flex', cell: (e) => el('td', { class: `c-orig c-flex${isUnknown(e) ? ' cl-warn-text' : ''}`, text: fullOrigin(e), title: fullOrigin(e) }) },
    ext: { label: '확장 (보낸 곳만)', head: '확장', cls: 'c-ext', cell: (e) => el('td', { class: `c-ext${isUnknown(e) ? ' cl-warn-text' : ''}`, text: extLabel(e), title: extLabel(e) }) },
    model: { label: '모델', cls: 'c-model c-flex', cell: (e) => el('td', { class: 'c-model c-flex', text: e.model || '—' }) },
    tok: { label: '입력/출력(생각)', head: '입력/출력(생각)', cls: 'c-tok c-flex', cell: (e) => el('td', { class: 'c-tok c-flex', text: e.err ? '—' : tokText(e) }) },
    cache: { label: '캐시', cls: 'c-cache', cell: (e) => el('td', { class: 'c-cache' }, e.err ? '—' : cacheBadge(e)) },
    cost: { label: '비용', cls: 'c-cost', cell: (e, w) => e.err
        ? el('td', { class: 'c-cost cl-err-cell', text: `⚠️ ${errLabel(e.err).replace(/ \(.*\)$/, '')}` })
        : el('td', { class: 'c-cost', text: entryCostText(e, w).replace(' (추정)', '≈') }) },
};

function logCols() {
    const list = (Array.isArray(S.logCols) ? S.logCols : []).filter(k => LOG_COLS[k]);
    return list.length ? list : ['wallet', 'tok', 'cache', 'cost'];
}

/** What a row shows when tapped. */
function entryDetail(e, w) {
    const d = new Date(e.t);
    const lines = [
        ['시간', d.toLocaleString([], { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })],
        ['사용처', fullOrigin(e)],
        ['모델', e.model || '—'],
        ['지갑', walletText(e, w)],
    ];
    if (e.err) {
        lines.push(['오류', `${errLabel(e.err)} — ${(ERR_KINDS[e.err] || ERR_KINDS.other)[1]}`]);
        if (e.msg) lines.push(['내용', e.msg]);
    } else {
        lines.push(['토큰', `입력 ${(e.in || 0).toLocaleString()}${e.cached ? ` (캐시 ${(e.cached).toLocaleString()})` : ''} · 출력 ${(e.out || 0).toLocaleString()}${e.think ? ` · 생각 ${e.think.toLocaleString()}` : ''}${e.est ? ' · 추정값' : ''}`]);
        lines.push(['비용', entryCostText(e, w)]);
    }
    const tools = e.err ? null : el('div', { class: 'cl-row' },
        el('button', { class: `menu_button cl-mini${isUnknown(e) ? ' cl-who' : ''}`, text: isUnknown(e) ? '누구? ✎ 보낸 곳 지정' : '✎ 보낸 곳 고치기', onclick: () => labelEntry(e) }),
        !e.est && e.cancel !== 'early' ? el('button', { class: 'menu_button cl-mini', text: e.cached > 0 ? '캐시 자세히' : '캐시 왜 안 됐지?', onclick: () => showCacheDiagnosis(e) }) : null,
        !w ? el('button', {
            class: 'menu_button cl-mini', text: '지갑 만들기',
            onclick: () => openEditor(null, e.host ? { type: 'newapi', url: `https://${e.host}/v1` } : { type: ({ vertexai: 'vertex', makersuite: 'gemini', deepseek: 'deepseek' })[e.src] || 'manual' }),
        }) : null);
    return el('div', { class: 'cl-detail-box' },
        el('dl', {}, ...lines.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])),
        tools);
}

async function pickLogCols() {
    const { Popup, POPUP_TYPE } = ctx();
    let order = [...logCols(), ...Object.keys(LOG_COLS).filter(k => !logCols().includes(k))];
    const on = new Set(logCols());
    const list = el('div', { class: 'cl-colpick' });
    const draw = () => {
        list.replaceChildren(...order.map((k, i) => {
            const cb = el('input', { type: 'checkbox' });
            cb.checked = on.has(k);
            cb.addEventListener('change', () => { if (cb.checked) on.add(k); else on.delete(k); });
            const move = (d) => { const j = i + d; if (j < 0 || j >= order.length) return; [order[i], order[j]] = [order[j], order[i]]; draw(); };
            return el('div', { class: 'cl-colpick-row' },
                el('label', { class: 'checkbox_label' }, cb, ` ${LOG_COLS[k].label}`),
                el('button', { type: 'button', class: 'menu_button cl-mini', text: '▲', title: '앞으로', disabled: i === 0, onclick: () => move(-1) }),
                el('button', { type: 'button', class: 'menu_button cl-mini', text: '▼', title: '뒤로', disabled: i === order.length - 1, onclick: () => move(1) }));
        }));
    };
    draw();
    const box = el('div', { class: 'cl-root cl-help' },
        el('h4', { text: '사용 기록에 보일 칸' }),
        el('div', { class: 'cl-note', text: '체크한 칸만 위에서부터 왼쪽→오른쪽 순서로 보여요. 안 보이는 내용은 줄을 누르면 펼쳐져요. 칸 넓이는 표 머리글의 칸 경계선을 끌어서 바꿀 수 있고, 그 기기에 저장돼요 (경계선을 두 번 누르면 원래대로).' }),
        list,
        el('div', { class: 'cl-row' }, el('button', { type: 'button', class: 'menu_button cl-mini', text: '칸 넓이만 원래대로', onclick: () => { logWidths = {}; saveLogWidths(); toastr.info('저장하면 표에 적용돼요.'); } }),
        el('button', { type: 'button', class: 'menu_button cl-mini', text: '기본값으로', onclick: () => {
            order = ['wallet', 'tok', 'cache', 'cost', 'time', 'orig', 'ext', 'model'];
            logWidths = {}; saveLogWidths();
            on.clear(); ['wallet', 'tok', 'cache', 'cost'].forEach(k => on.add(k)); draw();
        } })));
    const ok = await themedPopup(new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: '저장', cancelButton: '취소' })).show();
    if (!ok) return;
    const chosen = order.filter(k => on.has(k));
    if (!chosen.length) { toastr.warning('한 칸 이상은 골라주세요.'); return; }
    S.logCols = chosen;
    save();
    renderLog();
}

// ------------------------------------------------------------ summary ("모아보기")
//
// Totals over any period, from the log plus the archive of removed records,
// grouped by one or two of: sender, chat, model, wallet, kind, month, day.

const SUM_DIMS = [['ext', '보낸 곳 (확장)'], ['chat', '채팅'], ['model', '모델'], ['wallet', '지갑'], ['gen', '생성 종류'], ['month', '월별'], ['day', '날짜별']];
let sumOpt = { by1: 'ext', by2: 'chat', wallet: 'all', view: 'list' };
try { sumOpt = { ...sumOpt, ...JSON.parse(localStorage.getItem('cl_sum') || '{}') }; } catch { /* */ }

/** Every record and archived day total in the period, as uniform rows. */
function summaryRows() {
    const { from, to } = periodRange();
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const out = [];
    const wById = new Map(S.wallets.map(w => [w.id, w]));
    for (const e of S.entries) {
        const day = dayKey(e.t);
        if (!inR(day)) continue;
        const w = wById.get(e.w);
        const v = entryValue(e);
        out.push({
            day, w: e.w || '', wname: w?.name || '', o: e, chat: e.chat || '', model: e.model || '',
            n: 1, cost: v ?? 0, unk: v === null ? 1 : 0, in: e.in || 0, out: (e.out || 0) + (e.think || 0),
            unit: w ? walletUnit(w) : '$', rate: w ? rateOf(w) : 1,
        });
    }
    const a = S.archive;
    if (a?.days) {
        for (const [day, rows] of Object.entries(a.days)) {
            if (!inR(day)) continue;
            for (const r of rows) {
                const wid = a.names[r[0]] || '';
                const w = wById.get(wid);
                const snap = a.wallets?.[wid];
                out.push({
                    day, w: wid, wname: w?.name || snap?.name || '', o: parseOrigin(a.names[r[1]]), chat: a.names[r[2]] || '', model: a.names[r[3]] || '',
                    n: r[4], cost: r[5], unk: r[6], in: r[7], out: r[8],
                    unit: w ? walletUnit(w) : snap?.unit || '$', rate: w ? rateOf(w) : snap?.rate || 1,
                });
            }
        }
    }
    return out;
}

function dimLabel(r, dim) {
    switch (dim) {
        case 'ext': return extLabel(r.o);
        case 'chat': return r.chat || '(채팅 밖)';
        case 'model': return r.model || '?';
        case 'wallet': return r.wname || '지갑 없음';
        case 'gen': return r.o.direct ? '외부 직접 호출' : (GEN_TYPES[r.o.gen] || '알 수 없음');
        case 'month': return r.day.slice(0, 7);
        case 'day': return r.day;
        default: return '';
    }
}

function groupRows(rows, dim) {
    const m = new Map();
    for (const r of rows) {
        const label = dimLabel(r, dim);
        let g = m.get(label);
        if (!g) m.set(label, g = { label, n: 0, unk: 0, usd: 0, in: 0, out: 0, byUnit: new Map(), rows: [] });
        g.n += r.n;
        g.unk += r.unk;
        g.in += r.in;
        g.out += r.out;
        g.usd += r.cost / (r.rate || 1);
        g.byUnit.set(r.unit, (g.byUnit.get(r.unit) || 0) + r.cost);
        g.rows.push(r);
    }
    const list = [...m.values()];
    if (dim === 'none') return list;
    if (dim === 'day' || dim === 'month') list.sort((x, y) => y.label.localeCompare(x.label));
    else list.sort((x, y) => y.usd - x.usd || y.n - x.n);
    return list;
}

const unitsText = (byUnit) => [...byUnit.entries()].map(([u, v]) => fmt(v, u)).join(' · ') || fmt(0);

function sumLine(g, total, sub = false) {
    const pct = total > 0 ? Math.round(g.usd / total * 100) : 0;
    return el('div', { class: `cl-sumrow${sub ? ' cl-sumrow-sub' : ''}` },
        el('span', { class: 'cl-sl', text: g.label, title: g.label }),
        el('span', { class: 'cl-sn', text: `${g.n.toLocaleString()}회${g.unk ? ` (금액 모름 ${g.unk})` : ''}` }),
        el('span', { class: 'cl-sv', text: unitsText(g.byUnit) }),
        el('span', { class: 'cl-sp', text: `${pct}%` }),
        el('div', { class: 'cl-sbar' }, el('i', { style: `width:${Math.max(pct, g.usd > 0 ? 1 : 0)}%` })));
}

function renderSum() {
    const box = document.getElementById('cl_sum');
    if (!box) return;
    const keep = () => { try { localStorage.setItem('cl_sum', JSON.stringify(sumOpt)); } catch { /* */ } renderSum(); };
    const dimSel = (key, withNone) => {
        const sel = el('select', { class: 'text_pole cl-cur' },
            ...(withNone ? [['none', '없음']] : []).concat(SUM_DIMS).map(([v, t]) => el('option', { value: v, text: t, selected: sumOpt[key] === v })));
        sel.addEventListener('change', () => { sumOpt[key] = sel.value; keep(); });
        return sel;
    };
    const wSel = el('select', { class: 'text_pole cl-cur' },
        el('option', { value: 'all', text: '모든 지갑', selected: sumOpt.wallet === 'all' }),
        ...S.wallets.map(w => el('option', { value: w.id, text: w.name, selected: sumOpt.wallet === w.id })));
    wSel.addEventListener('change', () => { sumOpt.wallet = wSel.value; keep(); });

    let rows = summaryRows();
    if (sumOpt.wallet !== 'all') rows = rows.filter(r => r.w === sumOpt.wallet);
    const all = groupRows(rows, 'none')[0] || { n: 0, unk: 0, usd: 0, in: 0, out: 0, byUnit: new Map() };

    box.replaceChildren(el('div', { class: 'cl-card' },
        periodBar(renderSum),
        el('div', { class: 'cl-row' }, el('b', { text: '묶기' }), dimSel('by1'), el('span', { text: '→ 그 안에서' }), dimSel('by2', true), wSel),
        el('div', { class: 'cl-seg' }, ...[['list', '☰ 목록'], ['donut', '◔ 원형 그래프']].map(([v, t]) => el('button', {
            type: 'button', class: `cl-seg-btn${(sumOpt.view || 'list') === v ? ' cl-seg-on' : ''}`, text: t,
            onclick: () => { sumOpt.view = v; keep(); },
        }))),
        el('div', { class: 'cl-total-line' }, el('b', { text: `${periodLabel()} 합계: ` }),
            `${unitsText(all.byUnit)} · ${all.n.toLocaleString()}회 · 토큰 입력 ${fmtTok(all.in)} / 출력 ${fmtTok(all.out)}${all.unk ? ` · 금액 모름 ${all.unk}회` : ''}`)));

    if (!rows.length) {
        box.append(el('div', { class: 'cl-note', text: `${periodLabel()} 기록이 없어요.` }));
        return;
    }
    const groups = groupRows(rows, sumOpt.by1);
    if (sumOpt.view === 'donut') { box.append(donutCard(groups, all), el('div', { class: 'cl-note', text: '지운 기록과 밀려난 기록도 하루 단위 합계로 포함돼요. 비율은 금액(달러 환산) 기준이고, 6위 아래는 "기타"로 묶었어요.' })); return; }
    const list = el('div', { class: 'cl-card cl-sumlist' });
    const by2 = sumOpt.by2 !== 'none' && sumOpt.by2 !== sumOpt.by1 ? sumOpt.by2 : null;
    for (const g of groups) {
        if (!by2) { list.append(sumLine(g, all.usd)); continue; }
        const subs = groupRows(g.rows, by2);
        const det = el('details', { class: 'cl-sumdet' }, el('summary', {}, sumLine(g, all.usd)));
        for (const sg of subs) det.append(sumLine(sg, g.usd, true));
        list.append(det);
    }
    box.append(list, el('div', { class: 'cl-note', text: '사용 기록을 지우거나 오래돼서 밀려난 기록도 하루 단위 합계로 남아서 여기 계속 포함돼요. 그래서 "전체"로 고르면 장부를 쓴 뒤 전부가 나와요. 비율(%)은 금액 기준이에요. 줄을 누르면 안쪽 묶음이 펼쳐져요.' }));
}

// Categorical slots, fixed order (validated set); "기타" is always neutral gray.
const DONUT_COLORS = {
    light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#6a4ce2'],
    dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#9887ef'],
};
const DONUT_OTHER = { light: '#a3a3a3', dark: '#6b6b6b' };
const DONUT_MAX = 6;

function isDarkSurface() {
    const node = windowPopup?.dlg || document.body;
    const c = getComputedStyle(node).color.match(/\d+(\.\d+)?/g)?.map(Number) || [0, 0, 0];
    // Light text means a dark background.
    return (0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]) > 140;
}

function donutCard(groups, all) {
    const mode = isDarkSurface() ? 'dark' : 'light';
    const pos = groups.filter(g => g.usd > 0);
    let parts = pos.slice(0, DONUT_MAX).map((g, i) => ({ g, color: DONUT_COLORS[mode][i] }));
    const rest = pos.slice(DONUT_MAX);
    if (rest.length) {
        const o = { label: `기타 ${rest.length}개`, n: 0, unk: 0, usd: 0, byUnit: new Map() };
        for (const g of rest) {
            o.n += g.n; o.unk += g.unk; o.usd += g.usd;
            for (const [u, v] of g.byUnit) o.byUnit.set(u, (o.byUnit.get(u) || 0) + v);
        }
        parts.push({ g: o, color: DONUT_OTHER[mode] });
    }
    const total = parts.reduce((a, p) => a + p.g.usd, 0);
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 120 120');
    svg.setAttribute('class', 'cl-donut');
    svg.setAttribute('role', 'img');
    const R = 46, W = 16, C = 2 * Math.PI * R;
    const ring = document.createElementNS(NS, 'circle');
    Object.entries({ cx: 60, cy: 60, r: R, fill: 'none', class: 'cl-donut-track', 'stroke-width': W }).forEach(([k, v]) => ring.setAttribute(k, v));
    svg.append(ring);
    // A 2px surface gap between slices; tiny slices keep at least a sliver.
    const GAP = parts.length > 1 ? 1.6 : 0;
    let at = 0;
    for (const p of parts) {
        const len = total > 0 ? p.g.usd / total * C : 0;
        const seg = document.createElementNS(NS, 'circle');
        const draw = Math.max(len - GAP, Math.min(len, 0.8));
        Object.entries({
            cx: 60, cy: 60, r: R, fill: 'none', stroke: p.color, 'stroke-width': W,
            'stroke-dasharray': `${draw} ${C - draw}`, 'stroke-dashoffset': String(-at), transform: 'rotate(-90 60 60)', class: 'cl-donut-seg',
        }).forEach(([k, v]) => seg.setAttribute(k, v));
        const t = document.createElementNS(NS, 'title');
        t.textContent = `${p.g.label} · ${unitsText(p.g.byUnit)} · ${total > 0 ? Math.round(p.g.usd / total * 100) : 0}% · ${p.g.n.toLocaleString()}회`;
        seg.append(t);
        svg.append(seg);
        at += len;
    }
    svg.setAttribute('aria-label', parts.map(p => `${p.g.label} ${total > 0 ? Math.round(p.g.usd / total * 100) : 0}%`).join(', '));
    const center = el('div', { class: 'cl-donut-center' },
        el('div', { class: 'cl-donut-k', text: periodLabel() }),
        el('div', { class: 'cl-donut-v', text: unitsText(all.byUnit) }),
        el('div', { class: 'cl-donut-k', text: `${all.n.toLocaleString()}회` }));
    const legend = el('div', { class: 'cl-legend' }, ...parts.map(p => el('div', { class: 'cl-legend-row', title: p.g.label },
        el('i', { class: 'cl-swatch', style: `background:${p.color}` }),
        el('span', { class: 'cl-legend-name', text: p.g.label }),
        el('span', { class: 'cl-legend-val', text: unitsText(p.g.byUnit) }),
        el('span', { class: 'cl-legend-pct', text: `${total > 0 ? Math.round(p.g.usd / total * 100) : 0}%` }))));
    if (!parts.length) legend.append(el('div', { class: 'cl-note', text: '금액이 있는 기록이 없어요.' }));
    const zero = groups.filter(g => !(g.usd > 0)).length;
    if (zero) legend.append(el('div', { class: 'cl-note', text: `금액 0 또는 모름: ${zero}개 묶음 (그래프에 안 나와요)` }));
    return el('div', { class: 'cl-card cl-donut-card' }, el('div', { class: 'cl-donut-box' }, svg, center), legend);
}

// ------------------------------------------------------------ per-key view

const SRC_NAMES = { vertexai: 'Vertex', makersuite: 'AI Studio', deepseek: 'DeepSeek', custom: '사용자 지정', openai: 'OpenAI', claude: 'Claude', openrouter: 'OpenRouter', textgen: '텍스트 생성', direct: '외부 직접 호출' };

function keyGroupOf(e) {
    if (e.keyId) {
        const k = keyInfo[e.keyId];
        return {
            id: `key:${e.keyId}`,
            label: k ? keyName(e.keyId) : (e.kl ? `${e.kl} · 지워짐` : '지워진 키'),
            kind: (k && (KEY_SLOTS[k.slot] || VIEW_KEY_SLOTS[k.slot])) || `${SRC_NAMES[e.src] || e.src} 키`,
            active: !!k?.active,
        };
    }
    if (e.host) {
        const w = S.wallets.find(x => x.id === e.w);
        const preset = w?.keyRef?.slot === 'proxy' ? ` · 프리셋 "${w.keyRef.name}"` : '';
        return { id: `host:${e.host}`, label: maskHost(e.host), kind: (e.direct ? '외부 직접 호출 주소' : '프록시·우회 주소 (그 주소에 넣은 키)') + preset };
    }
    return { id: `src:${e.src}`, label: `${SRC_NAMES[e.src] || e.src || '?'} — 어떤 키인지 모름`, kind: '키 기록이 없는 요청 (1.2.0 전 기록 등)' };
}

function pctText(hits, n) {
    return n ? `${Math.round(hits / n * 100)}% (${hits}/${n}회)` : '—';
}

function tokenRateText(c) {
    if (!c.n) return c.unknown ? '알 수 없음 (≈ 기록만)' : '—';
    return `${Math.round(c.rate * 100)}% · 적중 ${c.hits}/${c.n}회`;
}

function smallTable(heads, rows) {
    return el('div', { class: 'cl-scroll cl-scroll-sm' }, el('table', { class: 'cl-table' },
        el('tr', {}, ...heads.map(h => el('th', { text: h }))),
        ...rows.map(r => el('tr', {}, ...r.map((c, i) => el('td', { text: String(c), class: i === 0 ? 'cl-model' : '' }))))));
}

/** Groups entries with a key function and returns rows sorted by count. */
function groupEntries(entries, keyFn) {
    const m = new Map();
    for (const e of entries) {
        const k = keyFn(e);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(e);
    }
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
}

function renderKeys() {
    const box = document.getElementById('cl_keys');
    if (!box) return;
    box.replaceChildren(
        el('div', { class: 'cl-card' }, periodBar(renderKeys)),
        el('div', { class: 'cl-note', text: '요청을 보낼 때 쓴 API 키별로 모아봐요. 키 값은 저장하지 않고 이름과 끝 몇 글자만 보여요. 프록시·워커처럼 실리태번이 키를 따로 고르지 않는 연결은 주소별로 묶여요.' }));
    const entries = periodEntries();
    if (!entries.length) { box.append(el('div', { class: 'cl-note', text: `${periodLabel()} 기록이 없어요.` })); return; }

    const groups = new Map();
    for (const e of entries) {
        const g = keyGroupOf(e);
        if (!groups.has(g.id)) groups.set(g.id, { ...g, list: [] });
        groups.get(g.id).list.push(e);
    }
    const list = [...groups.values()].sort((a, b) => b.list.length - a.list.length);
    const errsBy = new Map(groupEntries(periodErrors(), e => keyGroupOf(e).id));
    for (const g of list) {
        const errs = errsBy.get(g.id) || [];
        const wallets = [...new Set(g.list.map(e => S.wallets.find(x => x.id === e.w)?.name || '지갑 없음'))];
        const c = cacheStats(g.list);
        const inTok = g.list.reduce((a, e) => a + (e.in || 0), 0);
        const outTok = g.list.reduce((a, e) => a + (e.out || 0) + (e.think || 0), 0);
        const last = Math.max(...g.list.map(e => e.t));
        const byModel = groupEntries(g.list, e => e.model || '?').map(([m, l]) => [m, l.length, sumText(sumByUnit(l)).split(' — ')[0], tokenRateText(cacheStats(l))]);
        const byOrigin = groupEntries(g.list, e => extLabel(e)).map(([o, l]) => [o, l.length, sumText(sumByUnit(l)).split(' — ')[0]]);
        box.append(el('div', { class: 'cl-card' },
            el('div', { class: 'cl-card-head' },
                el('b', { text: `🔑 ${g.label}` }),
                el('span', { class: 'cl-type', text: g.kind + (g.active ? ' · 지금 사용 중' : '') })),
            el('div', { class: 'cl-big cl-big-sm', text: sumText(sumByUnit(g.list)) }),
            el('div', { class: 'cl-sub', text: `지갑: ${wallets.join(', ')} · 마지막 사용 ${timeAgo(last)}` }),
            el('div', { class: 'cl-sub', text: `토큰 입력 ${fmtTok(inTok)} / 출력 ${fmtTok(outTok)} · 캐시 ${tokenRateText(c)}` }),
            errs.length ? el('div', { class: 'cl-sub' }, `⚠️ 실패한 요청 ${errs.length}회 (${groupEntries(errs, e => e.err).slice(0, 3).map(([k, l]) => `${errLabel(k).replace(/ \(.*\)$/, '')} ${l.length}`).join(' · ')}) · 요금 없음`) : null,
            el('details', {},
                el('summary', { text: '모델별 · 사용처별 자세히' }),
                smallTable(['모델', '횟수', '합계', '캐시'], byModel),
                smallTable(['사용처', '횟수', '합계'], byOrigin))));
    }
}

// ------------------------------------------------------------ cache lab

const MISS_LABELS = {
    first: '비교할 앞 요청 없음 (첫 요청·새로고침 직후)',
    early: '앞부분이 일찍 달라짐 (다른 작업·앞쪽이 바뀜)',
    dup: '똑같은 요청을 연달아 보냄',
    simul: '앞 요청과 거의 동시에 보냄',
    short: '프롬프트가 짧음',
    stale: '앞 요청과 10분 넘게 차이남',
    vendor: '조건은 맞았는데 안 걸림 (서버 사정)',
    none: '진단 정보 없음 (1.1.6 전 기록)',
};

const GAP_BUCKETS = [
    [20, '20초 이하'], [60, '20초~1분'], [300, '1~5분'], [600, '5~10분'], [1800, '10~30분'], [Infinity, '30분 넘게'],
];
const SIZE_BUCKETS = [
    [4000, '4천 토큰 미만'], [16000, '4천~1.6만'], [64000, '1.6만~6.4만'], [200000, '6.4만~20만'], [Infinity, '20만 넘게'],
];

/** For a miss: what it would have cost less if the shared prefix had been read from the cache (wallet unit). */
function missedSaving(e) {
    const d = e.cd;
    if (e.est || e.cached > 0 || !d || d.first || !d.tot || !(e.in > 0)) return 0;
    const v = entryValue(e);
    if (v === null) return 0;
    const preTok = Math.min(e.in, Math.round(d.pre * e.in / d.tot));
    if (preTok < CACHE_MIN_TOK) return 0;
    const paid = costFromTokens(e.model, e, e.t);
    const could = costFromTokens(e.model, { ...e, cached: preTok }, e.t);
    if (!(paid > 0) || !(could < paid)) return 0;
    return v * (1 - could / paid);
}

function unitSum(entries, fn) {
    const m = new Map();
    for (const e of entries) {
        const x = fn(e);
        if (!x) continue;
        const w = S.wallets.find(y => y.id === e.w);
        const u = w ? walletUnit(w) : '$';
        m.set(u, (m.get(u) || 0) + x);
    }
    return m.size ? [...m.entries()].map(([u, v]) => fmt(v, u)).join(' · ') : '없음';
}

function cacheRow(label, list) {
    const exact = list.filter(e => !e.est && e.in > 0);
    const c = cacheStats(list);
    return [label, exact.length, pctText(c.hits, c.n), c.n ? `${Math.round(c.rate * 100)}%` : '—', unitSum(exact, cacheSaving)];
}

function cacheTips(exact, all, misses) {
    const tips = [];
    const est = all.length - exact.length;
    if (all.length && est / all.length > 0.3) tips.push(`기록의 ${Math.round(est / all.length * 100)}%가 ≈ 추정이라 캐시를 확인할 수 없어요. 스트리밍을 켜면 정확해져요.`);
    const count = (code) => misses.filter(e => cacheDiagnosis(e).code === code).length;
    const n = misses.length;
    if (n >= 5) {
        if (count('early') / n > 0.4) tips.push('안 걸린 요청 대부분이 "앞부분이 일찍 달라짐"이에요. 프롬프트 앞쪽의 {{time}}·{{random}} 매크로, 확률 로어북, 앞쪽에 끼워지는 요약·작가 노트를 뒤로 옮겨보세요. 확장 요청이 많다면 확장끼리는 원래 캐시를 나눠 쓰지 못해요.');
        if (count('stale') / n > 0.3) tips.push('오래 쉬었다 보낸 요청이 많아요. 아래 "앞 요청과의 간격별" 표에서 몇 분까지 잘 걸리는지 확인해보세요.');
        if (count('simul') + count('dup') >= 3) tips.push('채팅과 거의 동시에 나가거나 똑같이 반복된 요청이 있어요. 답장 직후 자동으로 도는 확장(요약·표정 등)을 확인해보세요.');
        if (count('vendor') / n > 0.4) tips.push('보내는 쪽 조건은 맞는데 서버가 캐시를 안 쓴 경우가 많아요. Vertex 지역이 global이면 특정 지역(예: us-central1)으로 바꿔 비교해보세요.');
    }
    if (!tips.length) tips.push(exact.length < 10 ? '아직 기록이 적어요. 채팅을 더 하면 분석이 정확해져요.' : '특별히 눈에 띄는 문제는 없어요 👍');
    return tips;
}

function downloadCacheCsv(entries) {
    const head = ['time', 'wallet', 'key', 'origin', 'gen', 'model', 'in', 'cached', 'out', 'think', 'estimated', 'cost', 'reason', 'gap_sec', 'same_prefix_pct', 'messages'];
    const q = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = entries.map(e => {
        const d = e.cd || {};
        return [
            new Date(e.t).toISOString(), S.wallets.find(x => x.id === e.w)?.name || '', keyGroupOf(e).label, extLabel(e), e.gen, e.model,
            e.in, e.cached, e.out, e.think || 0, e.est ? 1 : 0, entryValue(e) ?? '',
            e.est ? '' : cacheDiagnosis(e).code, d.gap ?? '', d.tot && !d.first ? Math.round(d.pre / d.tot * 100) : '', d.n ?? '',
        ].map(q).join(',');
    });
    const blob = new Blob(['﻿' + [head.join(','), ...rows].join('\n')], { type: 'text/csv' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `credit-ledger-cache-${dayKey()}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function renderCacheLab() {
    const box = document.getElementById('cl_cache');
    if (!box) return;
    const all = periodEntries();
    const exact = all.filter(e => !e.est && e.in > 0);
    const hits = exact.filter(e => e.cached > 0);
    const misses = exact.filter(e => !(e.cached > 0));
    const c = cacheStats(all);
    box.replaceChildren(
        el('div', { class: 'cl-card' }, periodBar(renderCacheLab)),
        el('div', { class: 'cl-note' }, 'AI를 부르지 않고, 이미 쌓인 사용 기록만으로 캐시가 언제 걸리고 왜 안 걸리는지 모아 보여줘요. 프롬프트 내용은 저장하지 않아요. ', helpBtn('캐시란?')));
    if (!exact.length) {
        box.append(el('div', { class: 'cl-note', text: all.length ? `${periodLabel()} 기록 ${all.length}건이 모두 ≈ 추정이라 캐시를 알 수 없어요. 스트리밍을 켜고 보내면 모이기 시작해요.` : `${periodLabel()} 기록이 없어요.` }));
        return;
    }

    box.append(el('div', { class: 'cl-card' },
        el('b', { text: '요약' }),
        el('div', { class: 'cl-big cl-big-sm', text: `입력의 ${Math.round(c.rate * 100)}%를 캐시로 읽었어요` }),
        el('div', { class: 'cl-sub', text: `적중 ${pctText(hits.length, exact.length)}${c.unknown ? ` · ≈ 추정 ${c.unknown}건은 제외` : ''}` }),
        el('div', { class: 'cl-sub', text: `캐시로 아낀 금액: ${unitSum(exact, cacheSaving)}` }),
        el('div', { class: 'cl-sub', text: `캐시가 걸렸다면 더 아낄 수 있었던 금액 (추정): ${unitSum(misses, missedSaving)}` })));

    const tips = cacheTips(exact, all, misses);
    box.append(el('div', { class: 'cl-card' }, el('b', { text: '💡 살펴볼 점' }), el('ul', { class: 'cl-tips' }, ...tips.map(t => el('li', { text: t })))));

    // Miss reasons
    const reasons = groupEntries(misses, e => cacheDiagnosis(e).code);
    box.append(el('div', { class: 'cl-card' },
        el('b', { text: `안 걸린 이유 (${misses.length}건)` }),
        reasons.length ? smallTable(['이유', '횟수', '비율', '놓친 금액'],
            reasons.map(([code, l]) => [MISS_LABELS[code] || code, l.length, `${Math.round(l.length / misses.length * 100)}%`, unitSum(l, missedSaving)]))
            : el('div', { class: 'cl-note', text: '모두 캐시가 걸렸어요 👍' }),
        el('div', { class: 'cl-note', text: '사용 기록 탭의 "⚪ 왜?"와 같은 기준으로 나눴어요. "놓친 금액"은 앞 요청과 똑같았던 앞부분이 캐시로 읽혔다면 덜 냈을 금액의 추정치예요.' })));

    // Gap to the closest previous request
    const withGap = exact.filter(e => e.cd && !e.cd.first && Number.isFinite(e.cd.gap));
    const gapRows = [];
    let lo = 0;
    for (const [hi, label] of GAP_BUCKETS) {
        const l = withGap.filter(e => (e.cd.gap > lo || (lo === 0 && e.cd.gap === 0)) && e.cd.gap <= hi);
        if (l.length) gapRows.push(cacheRow(label, l));
        lo = hi;
    }
    box.append(el('div', { class: 'cl-card' },
        el('b', { text: '앞 요청과의 간격별 적중률' }),
        gapRows.length ? smallTable(['간격', '횟수', '적중', '토큰 적중률', '아낀 금액'], gapRows) : el('div', { class: 'cl-note', text: '간격 정보가 있는 기록이 아직 없어요.' }),
        el('div', { class: 'cl-note', text: '가장 비슷했던 앞 요청과 몇 초 차이였는지로 나눴어요. 간격이 길어지면서 적중률이 뚝 떨어지는 지점이 대략 캐시가 유지되는 시간이에요. (이 브라우저 탭 기준, 새로고침하면 비교가 새로 시작돼요)' })));

    const sizeRows = [];
    lo = 0;
    for (const [hi, label] of SIZE_BUCKETS) {
        const l = exact.filter(e => e.in >= lo && e.in < hi);
        if (l.length) sizeRows.push(cacheRow(label, l));
        lo = hi;
    }
    const table = (title, heads, rows, note) => el('div', { class: 'cl-card' }, el('b', { text: title }), smallTable(heads, rows), note ? el('div', { class: 'cl-note', text: note }) : null);
    const heads = ['', '횟수', '적중', '토큰 적중률', '아낀 금액'];
    box.append(
        table('사용처별', ['사용처', ...heads.slice(1)], groupEntries(exact, e => extLabel(e)).map(([k, l]) => cacheRow(k, l)), '확장 요청은 보통 확장 지시문이 맨 앞이라 본 채팅과 캐시를 나눠 쓰지 못해요. 같은 확장끼리는 나눠 써요.'),
        table('생성 종류별', ['종류', ...heads.slice(1)], groupEntries(exact, e => GEN_TYPES[e.gen] || '알 수 없음').map(([k, l]) => cacheRow(k, l))),
        table('모델별', ['모델', ...heads.slice(1)], groupEntries(exact, e => e.model || '?').map(([k, l]) => cacheRow(k, l))),
        table('키별', ['키', ...heads.slice(1)], groupEntries(exact, e => keyGroupOf(e).label).map(([k, l]) => cacheRow(k, l))),
        table('입력 크기별', ['입력', ...heads.slice(1)], sizeRows, '너무 짧은 프롬프트(모델마다 대략 1천~4천 토큰 미만)는 캐시가 걸리지 않아요.'));

    // Costliest misses
    const top = misses.map(e => ({ e, m: missedSaving(e) })).filter(x => x.m > 0).sort((a, b) => b.m - a.m).slice(0, 10);
    if (top.length) {
        const tbl = el('table', { class: 'cl-table' },
            el('tr', {}, ...['시간', '사용처', '모델', '입력', '놓친 금액', ''].map(h => el('th', { text: h }))));
        for (const { e, m } of top) {
            const w = S.wallets.find(x => x.id === e.w);
            tbl.append(el('tr', {},
                el('td', { text: fmtWhen(e.t), class: 'cl-nowrap' }),
                el('td', { text: extLabel(e) }),
                el('td', { text: e.model, class: 'cl-model' }),
                el('td', { text: fmtTok(e.in) }),
                el('td', { text: fmt(m, w ? walletUnit(w) : '$') }),
                el('td', {}, el('button', { type: 'button', class: 'cl-cache cl-cache-miss cl-cache-btn', text: '⚪ 왜?', onclick: () => showCacheDiagnosis(e) }))));
        }
        box.append(el('div', { class: 'cl-card' }, el('b', { text: '가장 아까운 캐시 미스' }), el('div', { class: 'cl-scroll' }, tbl)));
    }

    box.append(el('div', { class: 'cl-card' },
        el('b', { text: '모은 정보 내보내기' }),
        el('div', { class: 'cl-note', text: '고른 기간의 기록을 CSV(엑셀로 열 수 있음)로 저장해요. 토큰 수·캐시 양·안 걸린 이유·간격만 들어가고, 프롬프트 내용이나 키 값은 들어가지 않아요.' }),
        el('div', { class: 'cl-row' }, el('button', { class: 'menu_button', text: '📥 CSV로 저장', onclick: () => downloadCacheCsv(all) }))));
}

function renderPrices() {
    const box = document.getElementById('cl_prices');
    if (!box) return;
    box.replaceChildren();
    const un = document.getElementById('cl_unpriced');
    if (un) un.textContent = S.unpriced.length ? `⚠️ 단가가 없는 모델: ${S.unpriced.join(', ')} — 아래에 추가해주세요.` : '';
    const cols = [['in', '입력 $'], ['out', '출력 $'], ['cached', '캐시 $'], ['in2', '입력 20만↑'], ['out2', '출력 20만↑'], ['from', '시작일'], ['to', '종료일'], ['note', '메모']];
    const today = dayKey();
    const list = el('div', { class: 'cl-prices' });
    S.prices.forEach((p, i) => {
        const on = priceValidOn(p, today);
        const card = el('div', { class: `cl-price${on ? '' : ' cl-off'}` });
        const fields = el('div', { class: 'cl-price-fields' });
        const mkInput = (k) => {
            const text = k === 'model' || k === 'note' || k === 'from' || k === 'to';
            const inp = el('input', { class: 'text_pole', value: p[k] ?? '', type: text ? 'text' : 'number', step: 'any', placeholder: k === 'from' || k === 'to' ? '비우면 항상' : k === 'model' ? '모델 이름 (예: gemini-4-argon)' : '' });
            inp.addEventListener('change', () => {
                if (k === 'model' || k === 'note') p[k] = inp.value.trim();
                else if (k === 'from' || k === 'to') {
                    const v = inp.value.trim();
                    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) { toastr.warning('날짜는 2026-12-01 형식으로 써주세요.'); inp.value = p[k] || ''; return; }
                    p[k] = v || undefined;
                } else {
                    const n = inp.value === '' ? undefined : Number(inp.value);
                    p[k] = Number.isFinite(n) ? n : undefined;
                    if (k === 'in2' || k === 'out2') p.over = 200000;
                }
                S.unpriced = S.unpriced.filter(m => !priceFor(m));
                save();
                renderPrices();
            });
            return inp;
        };
        for (const [k, label] of cols) fields.append(el('label', {}, el('span', { text: label }), mkInput(k)));
        card.append(
            el('div', { class: 'cl-price-head' }, mkInput('model'),
                on ? null : el('span', { class: 'cl-sub', text: '오늘 미적용' }),
                el('button', { class: 'menu_button cl-mini', text: '✕', title: '이 줄 삭제', onclick: () => { S.prices.splice(i, 1); save(); renderPrices(); } })),
            fields);
        list.append(card);
    });
    box.append(list);
}

function renderDataBox() {
    const box = document.getElementById('cl_data');
    if (!box) return;
    const days = Object.keys(S.archive?.days || {}).length;
    const where = dataState === 'file' ? `서버 파일 (user/files/${DATA_FILE})${dataBytes ? ` · 약 ${Math.max(1, Math.round(dataBytes / 1024))}KB` : ''}`
        : dataState === 'loading' ? '불러오는 중…' : '설정 파일(settings.json) — 파일 저장을 쓸 수 없어서 예전 방식으로 보관 중';
    box.replaceChildren(
        el('div', { class: 'cl-sub', text: `사용 기록 ${S.entries.length}건 (최대 ${MAX_ENTRIES}건, 넘치면 오래된 것부터 합계로 옮겨요) · 오류 ${S.errors.length}건 · 합계로 남은 날 ${days}일` }),
        el('div', { class: 'cl-sub', text: `보관 위치: ${where}` }),
        el('div', { class: 'cl-row' },
            el('button', { class: 'menu_button', text: '사용 기록 비우기', title: '표의 기록만 지우고 잔액·모아보기 합계는 남겨요', onclick: async () => {
                if (!await ctx().Popup.show.confirm('사용 기록 비우기', `사용 기록 ${S.entries.length}건과 오류 기록을 모두 지울까요? ${DELETE_NOTE}`)) return;
                S.errors = [];
                const n = deleteEntries(() => true);
                save(); renderAll();
                toastr.success(`${n}건을 지웠어요. 합계와 잔액은 그대로예요.`, '크레딧 장부');
            } }),
            el('button', { class: 'menu_button', text: '모아보기 합계까지 초기화', title: '기록과 모아보기 합계를 모두 지워요. 잔액은 그대로예요.', onclick: async () => {
                if (!await ctx().Popup.show.confirm('모아보기 합계까지 초기화', '사용 기록, 오류 기록, 모아보기 합계를 모두 처음부터 다시 셀까요? 지갑과 남은 잔액은 그대로예요. 지갑 카드의 "누적 사용액"은 지갑 편집에서 따로 0부터 다시 셀 수 있어요. 되돌릴 수 없어요.')) return;
                archiveEntries(S.entries); // keeps balances right
                S.entries = [];
                S.errors = [];
                S.archive = emptyArchive();
                S.logHole = Date.now();
                picked.clear();
                cacheSnips.clear();
                save(); renderAll();
                toastr.success('처음부터 다시 세요. 잔액은 그대로예요.', '크레딧 장부');
            } })));
}

/** Phones: wide tables (5+ columns) turn into stacked cards; each cell gets its column name. */
function labelTables(root) {
    if (!root) return;
    for (const t of root.querySelectorAll('table.cl-table:not(.cl-resp):not(.cl-log)')) {
        const head = t.rows[0];
        if (!head || head.cells.length < 5 || ![...head.cells].every(c => c.tagName === 'TH')) continue;
        const names = [...head.cells].map(c => c.textContent.replace(/\s*\?$/, '').trim());
        t.classList.add('cl-resp');
        for (const r of [...t.rows].slice(1)) [...r.cells].forEach((c, i) => { if (names[i]) c.dataset.l = names[i]; });
    }
}

function renderAll() {
    try {
        renderChip();
        renderPluginStatus();
        renderWallets();
        renderLog();
        renderWho();
        renderDiag();
        renderBudget();
        // Heavier views: only while their tab is open.
        if (windowPopup && currentTab === 'keys') renderKeys();
        if (windowPopup && currentTab === 'cache') renderCacheLab();
        if (windowPopup && currentTab === 'sum') renderSum();
        if (windowPopup && currentTab === 'diag') renderDataBox();
        labelTables(document.querySelector('.cl-window'));
    } catch (e) {
        console.warn('[credit-ledger] render failed', e);
    }
}

function mountPanel() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (host && !document.getElementById('cl_settings')) {
        host.insertAdjacentHTML('beforeend', DRAWER_HTML);
        const root = document.getElementById('cl_settings');
        root.querySelector('#cl_open_window').addEventListener('click', () => openWindow());
        bindOptions(root);
        syncOptions();
    }
    const menu = document.getElementById('extensionsMenu');
    if (menu && !document.getElementById('cl_menu_item')) {
        const item = el('div', { id: 'cl_menu_item', class: 'list-group-item flex-container flexGap5', title: '크레딧 장부 열기' },
            el('div', { class: 'fa-solid fa-wallet extensionsMenuExtensionButton' }),
            document.createTextNode('크레딧 장부'));
        item.addEventListener('click', () => openWindow());
        const est = el('div', { id: 'cl_menu_estimate', class: 'list-group-item flex-container flexGap5', title: '지금 보내면 얼마쯤 드는지 계산 (AI 호출 없음)' },
            el('div', { class: 'fa-solid fa-calculator extensionsMenuExtensionButton' }),
            document.createTextNode('보내기 전 비용 계산'));
        est.addEventListener('click', () => estimateNext());
        menu.append(item, est);
    }
}

// ------------------------------------------------------------ init

(function init() {
    try {
        S = settings();
        loadData().catch(() => { dataState = 'legacy'; });
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && dataTimer) writeData(); });
        // Requests left "checking…" by an earlier session will never get a lookup now.
        for (const w of S.wallets) settlePending(w, PENDING_STALE_MS);
        installFetchHook();
        const { eventSource, event_types } = ctx();
        const start = () => {
            try {
                mountPanel();
                renderAll();
                checkPlugin();
            } catch (e) {
                console.warn('[credit-ledger] init failed', e);
            }
        };
        if (document.getElementById('extensions_settings')) start();
        eventSource.on(event_types.APP_READY, start);
        refreshActiveKeys().then(() => renderAll());
        eventSource.on(event_types.APP_READY, refreshActiveKeys);
        eventSource.on(event_types.APP_READY, () => setTimeout(probeWrappers, 3000));
        eventSource.on(event_types.GENERATION_STARTED, onGenStarted);
        for (const ev of ['GENERATION_ENDED', 'GENERATION_STOPPED']) if (event_types[ev]) eventSource.on(event_types[ev], onGenEnded);
        for (const ev of ['SECRET_WRITTEN', 'SECRET_DELETED', 'SECRET_ROTATED', 'SECRET_EDITED']) {
            if (event_types[ev]) eventSource.on(event_types[ev], () => { refreshActiveKeys().then(() => { if (windowPopup) renderLinks(); }); });
        }
        setInterval(() => { try { renderChip(); } catch { /* */ } }, 60_000);
    } catch (e) {
        console.warn('[credit-ledger] failed to start', e);
    }
})();
