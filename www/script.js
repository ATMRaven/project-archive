// ============================================================================
// Selected Work — 90s IE5 / Win98 Time Capsule (Cloudflare D1 + Capacitor)
// ============================================================================

const APP_VERSION = "1.9.0";

const API_BASE_URL =
  window.location.origin.includes("localhost") ||
  window.location.origin.includes("127.0.0.1") ||
  window.location.protocol === "file:" ||
  (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform())
    ? "https://project-archive.atmr.workers.dev"
    : "";

const ADMIN_PASSWORD_HASHES = [
  "37b049e345aaf2c5bba83fa43054427eac0a7a6018c6c4db722b7f6d4f6c5366", // atmr
  "4ae84b3129a7b28b2855306d50a413373ac5b261a592b706c3d002f3e715700f", // 0440
];

const CACHE_KEY = "projects_cache";
const CACHE_ORDERS_KEY = "category_orders_cache";
const STAR_KEY = "starred_projects";
const SEMANTIC_CACHE_KEY = "semantic_search_cache_v1";

// ============================================================================
// State
// ============================================================================
let projects = [];
let categoryOrders = [];
let tempCategories = [];
let isAdmin = sessionStorage.getItem("isAdmin") === "true";
let pendingDeleteId = null;
let pendingPostLoginAction = null;
let searchQuery = "";
let selectedCategory = "all";
let selectedSortMode = localStorage.getItem("sortMode") || "newest";
let activeQrProject = null;
let activeContextProject = null;
let backPressExitTimer = null;

// Tier 2 Semantic Fallback State
let semanticState = { query: "", loading: false, matches: [] };
let semanticDebounceTimer = null;
let semanticAbortController = null;
const semanticCache = new Map();
try {
  const savedSem = JSON.parse(sessionStorage.getItem(SEMANTIC_CACHE_KEY) || "{}");
  for (const [k, v] of Object.entries(savedSem)) {
    if (Array.isArray(v)) semanticCache.set(k, v);
  }
} catch {}

function saveSemanticCache(key, matches) {
  semanticCache.set(key, matches);
  try {
    const obj = {};
    const entries = [...semanticCache.entries()].slice(-40);
    for (const [k, v] of entries) obj[k] = v;
    sessionStorage.setItem(SEMANTIC_CACHE_KEY, JSON.stringify(obj));
  } catch {}
}

// ============================================================================
// Tier 1 Offline Multilingual Normalization & Fuzzy Token Matching
// ============================================================================
function normalizeSearchText(str = "") {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .toLowerCase()
    .trim();
}

function levenshteinBounded(a, b, maxDist) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  let prev = new Uint8Array(lb + 1);
  let curr = new Uint8Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    [prev, curr] = [curr, prev];
  }
  return prev[lb];
}

function matchesTier1(project, normQuery, queryTokens) {
  const hay = normalizeSearchText(
    `${project.title || ""} ${project.description || ""} ${normCat(project.category)} ${project.url || ""} ${project.search_keywords || ""}`
  );
  if (!normQuery) return true;
  if (hay.includes(normQuery)) return true;
  if (queryTokens.length === 0) return false;

  const words = hay.split(/[\s,،./\-_|()]+/).filter((w) => w.length >= 2);
  for (const tok of queryTokens) {
    if (hay.includes(tok)) continue;
    if (tok.length < 4) return false;
    const maxDist = tok.length >= 7 ? 2 : 1;
    let matched = false;
    for (const w of words) {
      if (w.startsWith(tok) || levenshteinBounded(tok, w, maxDist) <= maxDist) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

function cancelSemanticSearch() {
  clearTimeout(semanticDebounceTimer);
  semanticDebounceTimer = null;
  if (semanticAbortController) {
    try { semanticAbortController.abort(); } catch {}
    semanticAbortController = null;
  }
  semanticState = { query: "", loading: false, matches: [] };
}

function scheduleSemanticFallback(rawQuery) {
  const trimmed = rawQuery.trim();
  const normQ = normalizeSearchText(trimmed);
  if (trimmed.length < 3 || navigator.onLine === false) {
    cancelSemanticSearch();
    return;
  }

  const cacheKey = `${isAdmin}:${normQ}`;
  if (semanticCache.has(cacheKey)) {
    clearTimeout(semanticDebounceTimer);
    semanticState = { query: normQ, loading: false, matches: semanticCache.get(cacheKey) };
    return;
  }

  if (semanticState.query === normQ && semanticState.loading) return;

  clearTimeout(semanticDebounceTimer);
  if (semanticAbortController) {
    try { semanticAbortController.abort(); } catch {}
    semanticAbortController = null;
  }

  semanticState = { query: normQ, loading: true, matches: [] };
  semanticDebounceTimer = setTimeout(async () => {
    if (normalizeSearchText(searchQuery) !== normQ) return;
    const controller = new AbortController();
    semanticAbortController = controller;
    const timeoutId = setTimeout(() => controller.abort(), 2500);

    try {
      const res = await fetch(`${API_BASE_URL}/api/search/semantic`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: trimmed, isAdmin, limit: 8, threshold: 0.45 }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (normalizeSearchText(searchQuery) !== normQ) return;

      const matches = data?.ok && Array.isArray(data.matches) ? data.matches : [];
      if (data?.ok) saveSemanticCache(cacheKey, matches);
      semanticState = { query: normQ, loading: false, matches };
      render();
    } catch {
      clearTimeout(timeoutId);
      if (normalizeSearchText(searchQuery) !== normQ) return;
      semanticState = { query: normQ, loading: false, matches: [] };
      render();
    }
  }, 450);
}

// ============================================================================
// DOM Helper & Native Haptics
// ============================================================================
const $ = (id) => document.getElementById(id);

async function triggerHaptic(type = "light") {
  try {
    if (window.Capacitor && window.Capacitor.isPluginAvailable && window.Capacitor.isPluginAvailable("Haptics")) {
      const Haptics = window.Capacitor.Plugins.Haptics;
      if (!Haptics) return;
      if (type === "medium") await Haptics.impact({ style: "MEDIUM" });
      else if (type === "heavy") await Haptics.impact({ style: "HEAVY" });
      else if (type === "success") await Haptics.notification({ type: "SUCCESS" });
      else await Haptics.impact({ style: "LIGHT" });
    }
  } catch {}
}

let toastTimer = null;
function showToast(message, duration = 2400) {
  const t = $("toast");
  if (!t) return;
  t.textContent = message;
  t.classList.add("is-shown");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("is-shown"), duration);
}

// ============================================================================
// Formatting & Utilities
// ============================================================================
function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(str = "") {
  return escapeHtml(str);
}

function ensureAbsoluteUrl(url) {
  if (!url) return "";
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

function displayDomain(url) {
  try {
    const u = new URL(ensureAbsoluteUrl(url));
    return u.hostname.replace(/^www\./, "") + (u.pathname !== "/" && u.pathname.length < 26 ? u.pathname : "");
  } catch {
    return url;
  }
}

function hostBadge(url) {
  const u = String(url || "").toLowerCase();
  if (u.endsWith(".apk") || u.includes("releases/download")) return "Android APK";
  if (u.includes("workers.dev")) return "CF Workers";
  if (u.includes("pages.dev")) return "CF Pages";
  if (u.includes("netlify.app")) return "Netlify";
  return "Live Web";
}

function normCat(cat) {
  const raw = String(cat || "Archive").trim();
  if (!raw) return "Archive";
  if (raw.toLowerCase() === "web app" || raw.toLowerCase() === "web apps") return "Web Apps";
  return raw;
}

function formatEntryDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

async function copyTextSafe(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// ============================================================================
// Pure-JS Offline ISO/IEC 18004 QR Code Generator (Byte Mode, ECC-M, V1-V10)
// ============================================================================
function makeQrMatrix(text) {
  const bytes = Array.from(new TextEncoder().encode(String(text || "")));
  const SPECS = [
    null,
    [10, [[1, 16]], []],
    [16, [[1, 28]], [6, 18]],
    [26, [[1, 44]], [6, 22]],
    [18, [[2, 32]], [6, 26]],
    [24, [[2, 43]], [6, 30]],
    [16, [[4, 27]], [6, 34]],
    [18, [[4, 31]], [6, 22, 38]],
    [22, [[2, 38], [2, 39]], [6, 24, 42]],
    [22, [[3, 36], [2, 37]], [6, 26, 46]],
    [26, [[4, 43], [1, 44]], [6, 28, 50]],
  ];

  let ver = 1;
  for (; ver <= 10; ver++) {
    const capBytes = SPECS[ver][1].reduce((s, g) => s + g[0] * g[1], 0);
    const lenBits = ver <= 9 ? 8 : 16;
    if (4 + lenBits + bytes.length * 8 <= capBytes * 8) break;
  }
  if (ver > 10) return makeQrMatrix(String(text).slice(0, 180));

  const [ecLen, groups, align] = SPECS[ver];
  const totalDataBytes = groups.reduce((s, g) => s + g[0] * g[1], 0);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalDataBytes * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const PAD = [0xec, 0x11];
  let pi = 0;
  while (bits.length < maxBits) pushBits(PAD[pi++ % 2], 8);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes.push(v);
  }

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  function rsGenerator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsCompute(data, ecCount) {
    const gen = rsGenerator(ecCount);
    const res = new Array(ecCount).fill(0);
    for (const b of data) {
      const factor = b ^ res[0];
      res.shift();
      res.push(0);
      for (let j = 0; j < ecCount; j++) res[j] ^= gfMul(gen[j + 1], factor);
    }
    return res;
  }

  const blocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i++) {
      const blk = dataBytes.slice(offset, offset + len);
      offset += len;
      blocks.push(blk);
      ecBlocks.push(rsCompute(blk, ecLen));
    }
  }

  const codewords = [];
  const maxDataLen = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const b of blocks) if (i < b.length) codewords.push(b[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const e of ecBlocks) codewords.push(e[i]);
  }

  const size = ver * 4 + 17;
  const mat = Array.from({ length: size }, () => new Int8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setMod = (r, c, black, func = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mat[r][c] = black ? 1 : 0;
    if (func) isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setMod(r, c, inOuter && (onBorder || inCenter), true);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (const r0 of align) {
    for (const c0 of align) {
      if (isFunc[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setMod(r0 + dr, c0 + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1, true);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    const b = i % 2 === 0;
    if (!isFunc[6][i]) setMod(6, i, b, true);
    if (!isFunc[i][6]) setMod(i, 6, b, true);
  }

  setMod(size - 8, 8, true, true);
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { isFunc[8][i] = 1; isFunc[i][8] = 1; }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
    if (i < 7) isFunc[size - 1 - i][8] = 1;
  }

  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setMod(a, b, bit, true);
      setMod(b, a, bit, true);
    }
  }

  const stream = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) stream.push((cw >>> b) & 1);
  }
  let bitIdx = 0;
  let up = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (!isFunc[r][c]) mat[r][c] = bitIdx < stream.length ? stream[bitIdx++] : 0;
      }
    }
    up = !up;
  }

  const maskBit = (m, r, c) => {
    switch (m) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  const applyFormat = (grid, m) => {
    const data = (0b00 << 3) | m;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits15 = ((data << 10) | rem) ^ 0x5412;
    const b = (idx) => (bits15 >>> idx) & 1;
    grid[8][0] = b(14); grid[8][1] = b(13); grid[8][2] = b(12);
    grid[8][3] = b(11); grid[8][4] = b(10); grid[8][5] = b(9);
    grid[8][7] = b(8);  grid[8][8] = b(7);  grid[7][8] = b(6);
    for (let i = 0; i <= 5; i++) grid[5 - i][8] = b(5 - i);
    for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = b(14 - i);
    for (let i = 0; i < 8; i++) grid[8][size - 8 + i] = b(7 - i);
  };

  const penaltyScore = (grid) => {
    let score = 0;
    for (let r = 0; r < size; r++) {
      let runC = 1, runR = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r][c] === grid[r][c - 1]) { runC++; if (runC === 5) score += 3; else if (runC > 5) score++; }
        else runC = 1;
        if (grid[c][r] === grid[c - 1][r]) { runR++; if (runR === 5) score += 3; else if (runR > 5) score++; }
        else runR = 1;
      }
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r][c];
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
      }
    }
    const checkLine = (arr) => {
      for (let i = 0; i <= size - 11; i++) {
        const p1 = arr[i]===1 && arr[i+1]===0 && arr[i+2]===1 && arr[i+3]===1 && arr[i+4]===1 && arr[i+5]===0 && arr[i+6]===1 && arr[i+7]===0 && arr[i+8]===0 && arr[i+9]===0 && arr[i+10]===0;
        const p2 = arr[i]===0 && arr[i+1]===0 && arr[i+2]===0 && arr[i+3]===0 && arr[i+4]===1 && arr[i+5]===0 && arr[i+6]===1 && arr[i+7]===1 && arr[i+8]===1 && arr[i+9]===0 && arr[i+10]===1;
        if (p1 || p2) score += 40;
      }
    };
    for (let r = 0; r < size; r++) {
      checkLine(grid[r]);
      const col = new Uint8Array(size);
      for (let c = 0; c < size; c++) col[c] = grid[c][r];
      checkLine(col);
    }
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (grid[r][c]) dark++;
    score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
    return score;
  };

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = mat.map((row, r) => row.map((v, c) => (isFunc[r][c] ? v : v ^ (maskBit(m, r, c) ? 1 : 0))));
    applyFormat(g, m);
    const sc = penaltyScore(g);
    if (sc < bestScore) { bestScore = sc; bestGrid = g; }
  }
  return bestGrid;
}

function renderQrSvg(url, fg = "#000000", bg = "#ffffff") {
  const mat = makeQrMatrix(url);
  const n = mat.length;
  const pad = 4;
  const total = n + pad * 2;
  let d = "";
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (mat[r][c]) {
        let end = c + 1;
        while (end < n && mat[r][end]) end++;
        d += `M${c + pad} ${r + pad}h${end - c}v1h-${end - c}z`;
        c = end;
      } else c++;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code for ${escapeAttr(url)}"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${d}" fill="${fg}"/></svg>`;
}

function downloadQrPng(url, title) {
  const mat = makeQrMatrix(url);
  const n = mat.length;
  const pad = 4;
  const scale = 10;
  const size = (n + pad * 2) * scale;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#000000";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c]) ctx.fillRect((c + pad) * scale, (r + pad) * scale, scale, scale);
    }
  }
  const a = document.createElement("a");
  const slug = String(title || "project").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  a.download = `${slug || "project"}-qr.png`;
  a.href = canvas.toDataURL("image/png");
  a.click();
}

// ============================================================================
// Starred / Cache
// ============================================================================
function getStarredIds() {
  try {
    const raw = localStorage.getItem(STAR_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function toggleStar(id) {
  let starred = getStarredIds();
  const strId = String(id);
  if (starred.includes(strId)) {
    starred = starred.filter((s) => s !== strId);
    showToast("Removed from Saved.");
  } else {
    starred.push(strId);
    showToast("Added to Saved.");
    triggerHaptic("success");
  }
  localStorage.setItem(STAR_KEY, JSON.stringify(starred));
  render();
}

function saveToCache(data) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch {}
}

function loadFromCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

// ============================================================================
// Load Data from Cloudflare D1 API (Offline Cache Fallback)
// ============================================================================
async function loadProjects() {
  const adminBar = $("adminBar");
  if (adminBar) adminBar.hidden = !isAdmin;

  try {
    const res = await fetch(`${API_BASE_URL}/api/projects?isAdmin=${isAdmin}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    projects = data.projects || [];
    categoryOrders = data.categoryOrders || [];

    if (projects.length === 0 && !window.location.origin.includes("project-archive.atmr.workers.dev")) {
      try {
        const prodRes = await fetch(`https://project-archive.atmr.workers.dev/api/projects?isAdmin=${isAdmin}`);
        if (prodRes.ok) {
          const prodData = await prodRes.json();
          if (prodData.projects?.length) {
            projects = prodData.projects;
            if (prodData.categoryOrders) categoryOrders = prodData.categoryOrders;
          }
        }
      } catch {}
    }

    saveToCache(projects);
    try {
      localStorage.setItem(CACHE_ORDERS_KEY, JSON.stringify(categoryOrders));
    } catch {}
    updateCategorySuggestions();
    render();
  } catch (err) {
    console.error("API load failed:", err);
    const cached = loadFromCache();
    try {
      const cachedOrders = localStorage.getItem(CACHE_ORDERS_KEY);
      if (cachedOrders) categoryOrders = JSON.parse(cachedOrders);
    } catch {}

    if (cached.length > 0) {
      projects = isAdmin ? cached : cached.filter((p) => !p.hidden);
      showToast("Offline — showing cached directory.");
    } else {
      projects = [];
      showToast("Could not load projects.");
    }
    render();
  }
}

function updateCategorySuggestions() {
  const dl = $("categorySuggestions");
  if (!dl) return;
  const cats = [...new Set(projects.map((p) => normCat(p.category)).filter(Boolean))];
  dl.innerHTML = cats.map((c) => `<option value="${escapeAttr(c)}">`).join("");
}

function getOrderedCategories() {
  const counts = {};
  for (const p of projects) {
    const label = normCat(p.category);
    const key = label.toLowerCase();
    if (!counts[key]) counts[key] = { label, count: 0 };
    counts[key].count++;
  }
  return Object.entries(counts)
    .sort((a, b) => {
      const oa = categoryOrders.find((o) => o.category.toLowerCase() === a[0]);
      const ob = categoryOrders.find((o) => o.category.toLowerCase() === b[0]);
      const va = oa ? oa.display_order : 999999;
      const vb = ob ? ob.display_order : 999999;
      return va !== vb ? va - vb : a[1].label.localeCompare(b[1].label);
    })
    .map(([, v]) => v);
}

// ============================================================================
// Render Time Capsule Directory
// ============================================================================
function render() {
  const adminBar = $("adminBar");
  if (adminBar) adminBar.hidden = !isAdmin;

  const cats = getOrderedCategories();
  const starred = getStarredIds();

  $("allN").textContent = String(projects.length);
  $("favN").textContent = String(starred.length);
  $("tbAll").classList.toggle("is-active", selectedCategory === "all");
  $("tbFavs").classList.toggle("is-active", selectedCategory === "favorites");
  $("tbAdd").textContent = isAdmin ? "+ New" : "Console";

  const catItems = [{ key: "all", label: "All", count: projects.length }].concat(
    cats.map((c) => ({ key: c.label.toLowerCase(), label: c.label, count: c.count }))
  );

  $("catLinks").innerHTML = catItems
    .map(
      (c) =>
        `<button class="dir-chip ${selectedCategory === c.key ? "is-active" : ""}" data-cat="${escapeAttr(c.key)}" type="button">${escapeHtml(c.label)} (${c.count})</button>`
    )
    .join("");

  $("startItems").innerHTML =
    catItems
      .map(
        (c) =>
          `<button class="start-item ${selectedCategory === c.key ? "is-active" : ""}" data-cat="${escapeAttr(c.key)}" type="button"><span>${escapeHtml(c.label)}</span><span>${c.count}</span></button>`
      )
      .join("") +
    `
      <hr class="start-sep">
      <button class="start-item ${selectedCategory === "favorites" ? "is-active" : ""}" data-start-action="favs" type="button"><span>★ Saved Favorites</span><span>${starred.length}</span></button>
      <button class="start-item" data-start-action="refresh" type="button"><span>↻ Refresh Archive</span></button>
      ${
        isAdmin
          ? `
        <button class="start-item" data-start-action="add" type="button"><span>+ New Directory Entry</span></button>
        <button class="start-item" data-start-action="categories" type="button"><span>⇅ Category Order</span></button>
        <button class="start-item" data-start-action="ai" type="button"><span>✦ Raven AI Assistant</span></button>
        <button class="start-item" data-start-action="trash" type="button"><span>🗑 Recycle Bin</span></button>
        <button class="start-item" data-start-action="logout" type="button"><span>Log Out Admin</span></button>
      `
          : `<button class="start-item" data-start-action="admin" type="button"><span>Admin Console Login</span></button>`
      }
      <a class="start-item" href="/ping"><span>⚡ Edge Keep-Alive Ping</span></a>
    `;

  const normQuery = normalizeSearchText(searchQuery);
  const queryTokens = normQuery ? normQuery.split(/\s+/).filter((t) => t.length >= 2) : [];

  let list = projects.filter((p) => {
    if (selectedCategory === "favorites") {
      if (!starred.includes(String(p.id))) return false;
    } else if (selectedCategory !== "all") {
      if (normCat(p.category).toLowerCase() !== selectedCategory) return false;
    }
    if (normQuery) {
      if (!matchesTier1(p, normQuery, queryTokens)) return false;
    }
    return true;
  });

  let showingSemantic = false;
  if (normQuery && list.length === 0) {
    if (normQuery.length >= 3 && navigator.onLine !== false) {
      const cacheKey = `${isAdmin}:${normQuery}`;
      if (semanticCache.has(cacheKey)) {
        semanticState = { query: normQuery, loading: false, matches: semanticCache.get(cacheKey) };
      } else if (semanticState.query !== normQuery) {
        scheduleSemanticFallback(searchQuery);
      }

      if (semanticState.query === normQuery && semanticState.matches.length > 0) {
        const byId = new Map(projects.map((p) => [String(p.id), p]));
        list = semanticState.matches
          .map((m) => byId.get(String(m.id)))
          .filter(Boolean);
        showingSemantic = list.length > 0;
      }
    } else {
      cancelSemanticSearch();
    }
  } else {
    if (semanticState.query || semanticDebounceTimer) cancelSemanticSearch();
  }

  if (!showingSemantic) {
    list.sort((a, b) => {
      if (selectedSortMode === "oldest") return new Date(a.created_at || 0) - new Date(b.created_at || 0);
      if (selectedSortMode === "popular") return (b.clicks || 0) - (a.clicks || 0);
      if (selectedSortMode === "alpha") return (a.title || "").localeCompare(b.title || "");
      return new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
  }

  const semBanner = $("semanticBanner");
  const semBannerText = $("semanticBannerText");
  if (semBanner && semBannerText) {
    if (showingSemantic) {
      semBannerText.textContent = `Related matches (${list.length}) for “${searchQuery.trim()}”`;
      semBanner.hidden = false;
    } else {
      semBanner.hidden = true;
    }
  }

  const isSearchingSemantic = Boolean(normQuery && list.length === 0 && semanticState.loading && semanticState.query === normQuery);
  $("dirSub").textContent = isSearchingSemantic
    ? "Searching related matches…"
    : showingSemantic
      ? `${list.length} related matches found`
      : `${list.length} of ${projects.length} entries displayed`;
  $("statusText").textContent = isSearchingSemantic
    ? "Searching related concepts…"
    : `Done (${list.length} items)`;
  $("emptyState").hidden = list.length > 0 || isSearchingSemantic;
  if ($("searchClear")) $("searchClear").hidden = !searchQuery;

  $("grid").innerHTML = list
    .map((p) => {
      const absUrl = ensureAbsoluteUrl(p.url);
      const isStarred = starred.includes(String(p.id));
      const hiddenBadge = isAdmin && p.hidden ? '<span class="entry-tag entry-tag--hidden">Hidden</span>' : "";
      return `
      <article class="entry-box ${isAdmin && p.hidden ? "is-hidden-entry" : ""}" data-id="${escapeAttr(p.id)}">
        <div class="entry-head">
          <a class="entry-link" href="${escapeAttr(absUrl)}" target="_blank" rel="noopener noreferrer" data-id="${escapeAttr(p.id)}">${escapeHtml(p.title || "Untitled")}</a>
          <div class="entry-badges">
            ${hiddenBadge}
            <span class="entry-tag">${escapeHtml(hostBadge(absUrl))}</span>
          </div>
        </div>
        ${p.description ? `<p class="entry-desc" data-action="details" data-id="${escapeAttr(p.id)}" title="Tap for full details">${escapeHtml(p.description)}</p>` : ""}
        <div class="entry-url">${escapeHtml(displayDomain(absUrl))}</div>
        <div class="entry-acts">
          <button class="w98-btn" data-action="qr" data-id="${escapeAttr(p.id)}" type="button" aria-label="Show QR code for ${escapeAttr(p.title)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3zM18 14h3M14 20h7M18 17v4"/></svg>
            <span>QR</span>
          </button>
          <button class="w98-btn" data-action="copy" data-id="${escapeAttr(p.id)}" type="button" aria-label="Copy URL for ${escapeAttr(p.title)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="12" height="12"/><path d="M5 15H4V4h11v1"/></svg>
            <span class="copy-lbl">Copy URL</span>
          </button>
          <button class="w98-btn" data-action="star" data-id="${escapeAttr(p.id)}" type="button" aria-label="${isStarred ? "Remove bookmark" : "Bookmark"} ${escapeAttr(p.title)}" aria-pressed="${isStarred}">${isStarred ? "★" : "☆"}</button>
          <a class="w98-btn w98-btn--primary w98-btn--open" href="${escapeAttr(absUrl)}" target="_blank" rel="noopener noreferrer" data-id="${escapeAttr(p.id)}">Open ↗</a>
        </div>
        ${
          isAdmin
            ? `
          <div class="entry-admin-acts">
            <button class="w98-btn" data-action="edit" data-id="${escapeAttr(p.id)}" type="button">Edit</button>
            <button class="w98-btn" data-action="toggle" data-id="${escapeAttr(p.id)}" type="button">${p.hidden ? "Show" : "Hide"}</button>
            <button class="w98-btn w98-btn--danger" data-action="delete" data-id="${escapeAttr(p.id)}" type="button">Trash</button>
          </div>
        `
            : ""
        }
      </article>
    `;
    })
    .join("");
}

function trackClick(id) {
  if (!id) return;
  fetch(`${API_BASE_URL}/api/projects/${id}/click`, { method: "POST" }).catch(() => {});
}

// ============================================================================
// QR Code Modal & Entry Properties Modal & Context Menu
// ============================================================================
function openQrModal(project) {
  activeQrProject = project;
  const url = ensureAbsoluteUrl(project.url);
  $("qrWinTitle").textContent = `QR Pass - ${project.title}`;
  $("qrTitle").textContent = project.title;
  $("qrBox").innerHTML = renderQrSvg(url, "#000000", "#ffffff");
  $("qrUrl").textContent = url;
  $("qrOpen").href = url;
  $("qrOpen").dataset.id = project.id;
  $("qrBack").hidden = false;
  triggerHaptic("light");
}

function closeQrModal() {
  $("qrBack").hidden = true;
}

function openCardDetailModal(project) {
  activeContextProject = project;
  const absUrl = ensureAbsoluteUrl(project.url);
  $("cardDetailTitle").textContent = project.title || "Untitled";
  $("detailDesc").textContent = project.description || "No description provided.";
  $("detailCategory").textContent = normCat(project.category);
  $("detailDate").textContent = formatEntryDate(project.created_at);
  $("detailClicks").textContent = `${project.clicks || 0} visits`;
  $("detailUrlBtn").href = absUrl;
  $("detailUrlBtn").dataset.id = project.id;
  $("cardDetailOverlay").hidden = false;
  triggerHaptic("light");
}

function closeCardDetailModal() {
  $("cardDetailOverlay").hidden = true;
}

function openContextMenu(project) {
  activeContextProject = project;
  $("ctxProjectTitle").textContent = project.title || "Project Actions";
  document.querySelectorAll(".ctx-admin-only").forEach((el) => {
    el.hidden = !isAdmin;
  });
  $("contextMenuOverlay").hidden = false;
  triggerHaptic("medium");
}

function closeContextMenu() {
  $("contextMenuOverlay").hidden = true;
}

// ============================================================================
// Card Grid Interactions + Long Press
// ============================================================================
$("grid").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (btn) {
    const id = btn.dataset.id;
    const action = btn.dataset.action;
    const proj = projects.find((p) => String(p.id) === String(id));
    if (!proj) return;

    triggerHaptic("light");
    if (action === "star") return toggleStar(proj.id);
    if (action === "qr") return openQrModal(proj);
    if (action === "details") return openCardDetailModal(proj);
    if (action === "copy") {
      const url = ensureAbsoluteUrl(proj.url);
      await copyTextSafe(url);
      btn.classList.add("w98-btn--copied");
      const lbl = btn.querySelector(".copy-lbl");
      if (lbl) lbl.textContent = "Copied ✓";
      showToast("Copied " + displayDomain(url));
      triggerHaptic("success");
      setTimeout(() => {
        btn.classList.remove("w98-btn--copied");
        if (lbl) lbl.textContent = "Copy URL";
      }, 1800);
      return;
    }
    if (action === "edit") return openProjectModal(proj);
    if (action === "delete") return openDeleteModal(proj);
    if (action === "toggle") return toggleHidden(proj);
    return;
  }

  const link = e.target.closest("a[data-id]");
  if (link) {
    trackClick(link.dataset.id);
  }
});

let lpTimer = null;
$("grid").addEventListener(
  "touchstart",
  (e) => {
    const card = e.target.closest(".entry-box");
    if (!card || e.target.closest("button, a")) return;
    const proj = projects.find((p) => String(p.id) === String(card.dataset.id));
    if (!proj) return;
    clearTimeout(lpTimer);
    lpTimer = setTimeout(() => openContextMenu(proj), 520);
  },
  { passive: true }
);
$("grid").addEventListener("touchend", () => clearTimeout(lpTimer), { passive: true });
$("grid").addEventListener("touchmove", () => clearTimeout(lpTimer), { passive: true });
$("grid").addEventListener("contextmenu", (e) => {
  const card = e.target.closest(".entry-box");
  if (!card || e.target.closest("a")) return;
  const proj = projects.find((p) => String(p.id) === String(card.dataset.id));
  if (!proj) return;
  e.preventDefault();
  openContextMenu(proj);
});

// ============================================================================
// Admin Visibility, Login & Shake Gesture
// ============================================================================
async function toggleHidden(project) {
  try {
    const res = await fetch(`${API_BASE_URL}/api/projects/${project.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hidden: !project.hidden }),
    });
    if (!res.ok) throw new Error("API error");
    triggerHaptic("success");
    showToast(project.hidden ? "Entry shown publicly." : "Entry hidden.");
    await loadProjects();
  } catch {
    showToast("Could not update visibility.");
  }
}

function openLoginModal(nextAction = null) {
  pendingPostLoginAction = nextAction;
  $("loginError").hidden = true;
  $("passwordInput").value = "";
  $("loginOverlay").hidden = false;
  setTimeout(() => $("passwordInput").focus(), 60);
}

function closeLoginModal() {
  $("loginOverlay").hidden = true;
  pendingPostLoginAction = null;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const hash = await sha256($("passwordInput").value);
  if (ADMIN_PASSWORD_HASHES.includes(hash)) {
    isAdmin = true;
    sessionStorage.setItem("isAdmin", "true");
    const nextAction = pendingPostLoginAction;
    closeLoginModal();
    triggerHaptic("success");
    showToast("Admin console unlocked.");
    await loadProjects();

    if (nextAction === "add") openProjectModal();
    else if (nextAction === "ai") openAiAgentModal();
    else if (nextAction === "categories") openCategoriesModal();
    else if (nextAction === "trash") openTrashModal();
  } else {
    triggerHaptic("heavy");
    $("loginError").hidden = false;
    $("passwordInput").value = "";
    $("passwordInput").focus();
  }
});

$("logoutBtn").addEventListener("click", async () => {
  triggerHaptic("light");
  isAdmin = false;
  sessionStorage.removeItem("isAdmin");
  showToast("Logged out of Admin.");
  await loadProjects();
});

$("secretTrigger").addEventListener("click", () => {
  if (isAdmin) {
    $("adminBar")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  triggerHaptic("medium");
  openLoginModal();
});

function initShakeGesture() {
  if (typeof window === "undefined" || !("DeviceMotionEvent" in window)) return;
  let lx = null, ly = null, lz = null, lastShake = 0;
  const handleMotion = (e) => {
    if (isAdmin) return;
    const accel = e.accelerationIncludingGravity || e.acceleration;
    if (!accel || accel.x === null) return;
    if (lx !== null) {
      const total = Math.abs(accel.x - lx) + Math.abs(accel.y - ly) + Math.abs(accel.z - lz);
      if (total > 22 && Date.now() - lastShake > 1500) {
        lastShake = Date.now();
        triggerHaptic("heavy");
        showToast("Admin access prompt opened.");
        openLoginModal();
      }
    }
    lx = accel.x; ly = accel.y; lz = accel.z;
  };
  if (typeof DeviceMotionEvent.requestPermission !== "function") {
    window.addEventListener("devicemotion", handleMotion, true);
  }
}
initShakeGesture();

// ============================================================================
// Add / Edit Project Dialog
// ============================================================================
function setHiddenSwitchUI(checked) {
  const sw = $("hiddenSwitch");
  sw.setAttribute("aria-checked", String(Boolean(checked)));
  const lbl = sw.querySelector(".w98-switch__lbl");
  if (lbl) lbl.textContent = checked ? "Yes" : "No";
}

function openProjectModal(project = null) {
  if (!isAdmin) return openLoginModal("add");
  $("projectForm").reset();
  setHiddenSwitchUI(false);

  if (project) {
    $("projectModalTitle").textContent = `Edit Entry — ${project.title}`;
    $("projectId").value = project.id;
    $("titleInput").value = project.title || "";
    $("descriptionInput").value = project.description || "";
    $("urlInput").value = project.url || "";
    $("categoryInput").value = project.category || "";
    setHiddenSwitchUI(Boolean(project.hidden));
  } else {
    $("projectModalTitle").textContent = "Add Directory Entry";
    $("projectId").value = "";
  }
  $("projectOverlay").hidden = false;
  setTimeout(() => $("titleInput").focus(), 60);
}

function closeProjectModal() {
  $("projectOverlay").hidden = true;
}

$("hiddenSwitch").addEventListener("click", () => {
  triggerHaptic("light");
  const cur = $("hiddenSwitch").getAttribute("aria-checked") === "true";
  setHiddenSwitchUI(!cur);
});

$("projectForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const payload = {
    title: $("titleInput").value.trim(),
    description: $("descriptionInput").value.trim(),
    url: $("urlInput").value.trim(),
    category: $("categoryInput").value.trim() || null,
    hidden: $("hiddenSwitch").getAttribute("aria-checked") === "true",
  };
  if (!payload.title || !payload.url) {
    showToast("Title and URL are required.");
    return;
  }

  try {
    let res;
    if ($("projectId").value) {
      res = await fetch(`${API_BASE_URL}/api/projects/${$("projectId").value}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error("Update failed");
      showToast("Entry updated.");
    } else {
      res = await fetch(`${API_BASE_URL}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error("Create failed");
      selectedSortMode = "newest";
      $("sortSelect").value = "newest";
      localStorage.setItem("sortMode", "newest");
      showToast("Entry added to directory!");
    }
    triggerHaptic("success");
    closeProjectModal();
    await loadProjects();
  } catch {
    showToast("Could not save entry.");
  }
});

// ============================================================================
// Category Order, Delete & Recycle Bin Dialogs
// ============================================================================
function openCategoriesModal() {
  if (!isAdmin) return openLoginModal("categories");
  const uniqueCats = [...new Set(projects.map((p) => (p.category ? p.category.trim() : "")).filter(Boolean))];
  uniqueCats.sort((a, b) => {
    const oa = categoryOrders.find((co) => co.category.toLowerCase() === a.toLowerCase());
    const ob = categoryOrders.find((co) => co.category.toLowerCase() === b.toLowerCase());
    const va = oa ? oa.display_order : 999999;
    const vb = ob ? ob.display_order : 999999;
    return va !== vb ? va - vb : a.localeCompare(b);
  });
  tempCategories = uniqueCats;
  renderCategoriesOrderList();
  $("categoriesOverlay").hidden = false;
}

function renderCategoriesOrderList() {
  $("categoriesOrderList").innerHTML = tempCategories
    .map(
      (cat, index) => `
      <li class="order-item">
        <span class="order-item__label">
          <span class="order-item__index">${String(index + 1).padStart(2, "0")}</span>${escapeHtml(cat)}
        </span>
        <div class="order-item__actions">
          <button class="w98-btn category-move-btn" data-direction="up" data-index="${index}" ${index === 0 ? "disabled" : ""} type="button" aria-label="Move up">↑</button>
          <button class="w98-btn category-move-btn" data-direction="down" data-index="${index}" ${index === tempCategories.length - 1 ? "disabled" : ""} type="button" aria-label="Move down">↓</button>
        </div>
      </li>
    `
    )
    .join("");
}

$("categoriesOrderList").addEventListener("click", (e) => {
  const btn = e.target.closest(".category-move-btn");
  if (!btn) return;
  const idx = parseInt(btn.dataset.index, 10);
  const dir = btn.dataset.direction;
  if (dir === "up" && idx > 0) {
    [tempCategories[idx - 1], tempCategories[idx]] = [tempCategories[idx], tempCategories[idx - 1]];
    renderCategoriesOrderList();
  } else if (dir === "down" && idx < tempCategories.length - 1) {
    [tempCategories[idx + 1], tempCategories[idx]] = [tempCategories[idx], tempCategories[idx + 1]];
    renderCategoriesOrderList();
  }
});

$("categoriesSave").addEventListener("click", async () => {
  const payload = tempCategories.map((cat, idx) => ({ category: cat, display_order: idx }));
  try {
    const res = await fetch(`${API_BASE_URL}/api/categories/orders`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ categoryOrders: payload }),
    });
    if (!res.ok) throw new Error();
    triggerHaptic("success");
    showToast("Category order saved.");
    $("categoriesOverlay").hidden = true;
    await loadProjects();
  } catch {
    showToast("Failed to save order.");
  }
});

function openDeleteModal(project) {
  pendingDeleteId = project.id;
  $("deleteProjectName").textContent = project.title;
  $("deleteOverlay").hidden = false;
}

$("deleteConfirm").addEventListener("click", async () => {
  if (!pendingDeleteId) return;
  try {
    const res = await fetch(`${API_BASE_URL}/api/projects/${pendingDeleteId}`, { method: "DELETE" });
    if (!res.ok) throw new Error();
    triggerHaptic("success");
    showToast("Moved to Recycle Bin.");
    $("deleteOverlay").hidden = true;
    pendingDeleteId = null;
    await loadProjects();
  } catch {
    showToast("Could not delete entry.");
  }
});

function openTrashModal() {
  if (!isAdmin) return openLoginModal("trash");
  $("trashOverlay").hidden = false;
  loadDeletedProjects();
}

async function loadDeletedProjects() {
  const container = $("trashListContainer");
  container.innerHTML = `<p style="padding:10px;margin:0;">Loading Recycle Bin…</p>`;
  try {
    const res = await fetch(`${API_BASE_URL}/api/projects/deleted?isAdmin=${isAdmin}`);
    const data = await res.json();
    const list = data.deletedProjects || [];
    if (list.length === 0) {
      container.innerHTML = `<p style="padding:16px;text-align:center;margin:0;">Recycle Bin is empty.</p>`;
      return;
    }
    container.innerHTML = list
      .map(
        (p) => `
      <div class="trash-item">
        <div class="trash-item__info">
          <div>${escapeHtml(p.title)}</div>
          <div class="trash-item__meta">${escapeHtml(p.category || "Archive")} · ${formatEntryDate(p.deleted_at)}</div>
        </div>
        <button class="w98-btn" data-restore="${escapeAttr(p.id)}" type="button">Restore</button>
      </div>
    `
      )
      .join("");
  } catch {
    container.innerHTML = `<p style="padding:12px;color:#991b1b;margin:0;">Failed to load Recycle Bin.</p>`;
  }
}

$("trashListContainer").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-restore]");
  if (!btn) return;
  try {
    const res = await fetch(`${API_BASE_URL}/api/projects/${btn.dataset.restore}/restore`, { method: "POST" });
    if (res.ok) {
      showToast("Entry restored.");
      triggerHaptic("success");
      await loadDeletedProjects();
      await loadProjects();
    }
  } catch {
    showToast("Restore failed.");
  }
});

// ============================================================================
// Raven AI Assistant Dialog
// ============================================================================
function openAiAgentModal() {
  if (!isAdmin) return openLoginModal("ai");
  $("aiAgentOverlay").hidden = false;
  setTimeout(() => $("aiCommandInput").focus(), 60);
}

function appendAiMessage(text, isUser = false) {
  const div = document.createElement("div");
  div.className = `ai-msg ${isUser ? "ai-msg--user" : "ai-msg--agent"}`;
  div.innerHTML = isUser ? escapeHtml(text) : text;
  $("aiChatContainer").appendChild(div);
  $("aiChatContainer").scrollTop = $("aiChatContainer").scrollHeight;
}

async function sendAiCommand(cmdText) {
  if (!cmdText.trim()) return;
  appendAiMessage(cmdText, true);
  $("aiCommandInput").value = "";
  const loading = document.createElement("div");
  loading.className = "ai-msg ai-msg--agent";
  loading.textContent = "Raven is working…";
  $("aiChatContainer").appendChild(loading);

  try {
    const res = await fetch(`${API_BASE_URL}/api/ai/command`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: cmdText }),
    });
    if (loading.parentNode) loading.remove();
    if (!res.ok) throw new Error();
    const data = await res.json();
    appendAiMessage(data.reply || "Done.");
    if (data.pendingConfirmation) {
      const card = document.createElement("div");
      card.className = "ai-confirm-card";
      card.id = `pendingCard_${data.pendingConfirmation.pendingId}`;
      card.innerHTML = `
        <div class="ai-confirm-card__title">Proposed Changes</div>
        <div class="ai-confirm-card__summary">${escapeHtml(data.pendingConfirmation.summary)}</div>
        <div class="ai-confirm-actions">
          <button class="w98-btn w98-btn--primary" data-ai-confirm="${escapeAttr(data.pendingConfirmation.pendingId)}" data-approve="true" type="button">Approve</button>
          <button class="w98-btn" data-ai-confirm="${escapeAttr(data.pendingConfirmation.pendingId)}" data-approve="false" type="button">Discard</button>
        </div>
      `;
      $("aiChatContainer").appendChild(card);
      $("aiChatContainer").scrollTop = $("aiChatContainer").scrollHeight;
    }
    if (data.sortMode) {
      selectedSortMode = data.sortMode;
      $("sortSelect").value = data.sortMode;
    }
    triggerHaptic("success");
    await loadProjects();
  } catch {
    if (loading.parentNode) loading.remove();
    appendAiMessage("Command failed. Try again.");
  }
}

$("aiChatContainer").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-ai-confirm]");
  if (!btn) return;
  const pendingId = btn.dataset.aiConfirm;
  const confirm = btn.dataset.approve === "true";
  const card = $(`pendingCard_${pendingId}`);
  if (card) card.innerHTML = `<div class="ai-confirm-card__summary">${confirm ? "Applying…" : "Discarded."}</div>`;
  try {
    const res = await fetch(`${API_BASE_URL}/api/ai/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pendingId, confirm }),
    });
    const data = await res.json();
    appendAiMessage(data.reply || (confirm ? "Applied." : "Discarded."));
    await loadProjects();
  } catch {
    appendAiMessage("Could not confirm action.");
  }
});

$("aiAgentForm").addEventListener("submit", (e) => {
  e.preventDefault();
  sendAiCommand($("aiCommandInput").value);
});

$("aiChips").addEventListener("click", (e) => {
  const chip = e.target.closest(".ai-chip");
  if (chip) sendAiCommand(chip.dataset.cmd);
});

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SpeechRecognition) {
  const rec = new SpeechRecognition();
  rec.lang = "en-US";
  rec.onstart = () => $("aiVoiceBtn").classList.add("is-listening");
  rec.onresult = (ev) => {
    const txt = ev.results[0][0].transcript;
    $("aiCommandInput").value = txt;
    sendAiCommand(txt);
  };
  rec.onerror = () => $("aiVoiceBtn").classList.remove("is-listening");
  rec.onend = () => $("aiVoiceBtn").classList.remove("is-listening");
  $("aiVoiceBtn").addEventListener("click", () => {
    try { rec.start(); } catch { rec.stop(); }
  });
} else {
  $("aiVoiceBtn").addEventListener("click", () => showToast("Voice input unsupported here."));
}

// ============================================================================
// Capacitor Native Navigation (LIFO Back Stack, Update Check, Status Bar)
// ============================================================================
function isCapacitorNativeApp() {
  if (typeof window === "undefined") return false;
  if (window.location.search.includes("testUpdate=true")) return true;
  if (window.Capacitor) {
    if (typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform()) return true;
    if (typeof window.Capacitor.getPlatform === "function") {
      const p = window.Capacitor.getPlatform();
      if (p === "android" || p === "ios") return true;
    }
  }
  return window.location.protocol === "file:";
}

function compareVersions(v1, v2) {
  const p1 = String(v1).replace(/^v/i, "").split(".").map(Number);
  const p2 = String(v2).replace(/^v/i, "").split(".").map(Number);
  for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
    if ((p1[i] || 0) > (p2[i] || 0)) return 1;
    if ((p1[i] || 0) < (p2[i] || 0)) return -1;
  }
  return 0;
}

async function checkAppUpdates() {
  if (!isCapacitorNativeApp()) return;
  try {
    let res = await fetch(`${API_BASE_URL}/api/version`).catch(() => null);
    if (!res || !res.ok) res = await fetch("/api/version").catch(() => null);
    if (!res || !res.ok) return;
    const data = await res.json();
    if (data?.latestVersion && compareVersions(data.latestVersion, APP_VERSION) > 0) {
      const dismissed = sessionStorage.getItem("dismissedUpdateVersion");
      if (dismissed !== data.latestVersion || data.forceUpdate) {
        window._currentUpdateVersion = data.latestVersion;
        $("updateBadge").textContent = `v${data.latestVersion}`;
        $("updateDesc").textContent = data.title || "New build ready";
        $("updateNotesList").innerHTML = (data.releaseNotes || []).map((n) => `<li>${escapeHtml(n)}</li>`).join("");
        $("updateNowBtn").href = data.apkUrl || data.downloadUrl || "#";
        setTimeout(() => { $("updateOverlay").hidden = false; }, 600);
      }
    }
  } catch {}
}

function dismissTopmostOverlay() {
  if (!$("startMenu").hidden) {
    $("startMenu").hidden = true;
    $("startBtn").setAttribute("aria-expanded", "false");
    return true;
  }
  const order = [
    "contextMenuOverlay",
    "qrBack",
    "cardDetailOverlay",
    "deleteOverlay",
    "categoriesOverlay",
    "projectOverlay",
    "aiAgentOverlay",
    "trashOverlay",
    "loginOverlay",
    "updateOverlay",
  ];
  for (const id of order) {
    const el = $(id);
    if (el && !el.hidden) {
      el.hidden = true;
      return true;
    }
  }
  return false;
}

function initNativeCapacitor() {
  const apkBanner = $("apkDownloadBanner");
  if (apkBanner) apkBanner.hidden = isCapacitorNativeApp();

  if (window.Capacitor?.Plugins?.StatusBar) {
    const sb = window.Capacitor.Plugins.StatusBar;
    sb.setBackgroundColor({ color: "#000080" }).catch(() => {});
    sb.setStyle({ style: "DARK" }).catch(() => {});
  }
  if (window.Capacitor?.Plugins?.Keyboard) {
    window.Capacitor.Plugins.Keyboard.setResizeMode({ mode: "body" }).catch(() => {});
  }
  if (window.Capacitor?.Plugins?.App) {
    window.Capacitor.Plugins.App.addListener("backButton", () => {
      if (dismissTopmostOverlay()) { triggerHaptic("light"); return; }
      if (searchQuery.trim() !== "") {
        searchQuery = "";
        $("searchInput").value = "";
        render();
        triggerHaptic("light");
        return;
      }
      if (selectedCategory !== "all") {
        selectedCategory = "all";
        render();
        triggerHaptic("light");
        return;
      }
      if (backPressExitTimer) {
        clearTimeout(backPressExitTimer);
        backPressExitTimer = null;
        window.Capacitor.Plugins.App.exitApp();
      } else {
        showToast("Press back again to exit", 2000);
        triggerHaptic("medium");
        backPressExitTimer = setTimeout(() => { backPressExitTimer = null; }, 2000);
      }
    });
  }
}

// ============================================================================
// Wire Navigation, Controls & Modals
// ============================================================================
document.addEventListener("click", (e) => {
  const catBtn = e.target.closest("[data-cat]");
  if (catBtn) {
    selectedCategory = catBtn.dataset.cat;
    $("startMenu").hidden = true;
    $("startBtn").setAttribute("aria-expanded", "false");
    triggerHaptic("light");
    render();
    return;
  }

  const startAct = e.target.closest("[data-start-action]");
  if (startAct) {
    const act = startAct.dataset.startAction;
    $("startMenu").hidden = true;
    $("startBtn").setAttribute("aria-expanded", "false");
    triggerHaptic("light");
    if (act === "favs") { selectedCategory = "favorites"; render(); }
    else if (act === "refresh") { loadProjects(); showToast("Directory refreshed."); }
    else if (act === "add") { openProjectModal(); }
    else if (act === "categories") { openCategoriesModal(); }
    else if (act === "ai") { openAiAgentModal(); }
    else if (act === "trash") { openTrashModal(); }
    else if (act === "admin") { openLoginModal(); }
    else if (act === "logout") { $("logoutBtn").click(); }
    return;
  }

  const menuBtn = e.target.closest("[data-menu]");
  if (menuBtn) {
    const act = menuBtn.dataset.menu;
    if (act === "all") { selectedCategory = "all"; render(); }
    else if (act === "favs") { selectedCategory = "favorites"; render(); }
    else if (act === "refresh") { $("refreshBtn").click(); }
    else if (act === "add") { openProjectModal(); }
    else if (act === "admin") { isAdmin ? $("adminBar")?.scrollIntoView({ behavior: "smooth" }) : openLoginModal(); }
    return;
  }

  if (!e.target.closest("#startMenu") && !e.target.closest("#startBtn")) {
    $("startMenu").hidden = true;
    $("startBtn").setAttribute("aria-expanded", "false");
  }
});

$("startBtn").addEventListener("click", () => {
  const open = $("startMenu").hidden;
  $("startMenu").hidden = !open;
  $("startBtn").setAttribute("aria-expanded", String(open));
  triggerHaptic("light");
});

$("tbAll").addEventListener("click", () => {
  selectedCategory = "all";
  triggerHaptic("light");
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("tbFavs").addEventListener("click", () => {
  selectedCategory = selectedCategory === "favorites" ? "all" : "favorites";
  triggerHaptic("light");
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

$("tbAdd").addEventListener("click", () => {
  triggerHaptic("light");
  if (isAdmin) openProjectModal();
  else openLoginModal("add");
});

$("searchInput").addEventListener("input", (e) => {
  searchQuery = e.target.value;
  render();
});

$("searchClear").addEventListener("click", () => {
  searchQuery = "";
  $("searchInput").value = "";
  render();
  $("searchInput").focus();
});

$("sortSelect").value = selectedSortMode;
$("sortSelect").addEventListener("change", (e) => {
  selectedSortMode = e.target.value;
  localStorage.setItem("sortMode", selectedSortMode);
  render();
});

$("emptyReset").addEventListener("click", () => {
  selectedCategory = "all";
  searchQuery = "";
  $("searchInput").value = "";
  render();
});

$("refreshBtn").addEventListener("click", async () => {
  triggerHaptic("light");
  const icon = $("refreshBtn").querySelector("svg");
  if (icon) icon.classList.add("is-spinning");
  await loadProjects();
  setTimeout(() => {
    if (icon) icon.classList.remove("is-spinning");
    showToast("Directory refreshed.");
  }, 350);
});

if ($("semanticClearBtn")) {
  $("semanticClearBtn").addEventListener("click", () => {
    searchQuery = "";
    $("searchInput").value = "";
    cancelSemanticSearch();
    render();
    $("searchInput").focus();
  });
}

// Wire Admin Bar buttons
$("addProjectBtn").addEventListener("click", () => openProjectModal());
$("manageCategoriesBtn").addEventListener("click", () => openCategoriesModal());
$("aiAgentToggleBtn").addEventListener("click", () => openAiAgentModal());
$("trashBtn").addEventListener("click", () => openTrashModal());

// Wire QR Modal
$("qrClose").addEventListener("click", closeQrModal);
$("qrBack").addEventListener("click", (e) => { if (e.target.id === "qrBack") closeQrModal(); });
$("qrCopy").addEventListener("click", async () => {
  if (activeQrProject) {
    await copyTextSafe(ensureAbsoluteUrl(activeQrProject.url));
    showToast("URL copied.");
    triggerHaptic("success");
  }
});
$("qrSave").addEventListener("click", () => {
  if (activeQrProject) {
    downloadQrPng(ensureAbsoluteUrl(activeQrProject.url), activeQrProject.title);
    showToast("Saved QR PNG.");
    triggerHaptic("success");
  }
});
$("qrOpen").addEventListener("click", () => {
  if (activeQrProject) trackClick(activeQrProject.id);
});

// Wire Card Detail & Context Menu
$("cardDetailClose").addEventListener("click", closeCardDetailModal);
$("cardDetailOverlay").addEventListener("click", (e) => { if (e.target.id === "cardDetailOverlay") closeCardDetailModal(); });
$("detailQrBtn").addEventListener("click", () => {
  if (activeContextProject) {
    closeCardDetailModal();
    openQrModal(activeContextProject);
  }
});
$("detailCopyBtn").addEventListener("click", async () => {
  if (activeContextProject) {
    await copyTextSafe(ensureAbsoluteUrl(activeContextProject.url));
    showToast("URL copied.");
    triggerHaptic("success");
  }
});
$("detailUrlBtn").addEventListener("click", () => {
  if (activeContextProject) trackClick(activeContextProject.id);
});

$("ctxClose").addEventListener("click", closeContextMenu);
$("ctxCancel").addEventListener("click", closeContextMenu);
$("contextMenuOverlay").addEventListener("click", (e) => { if (e.target.id === "contextMenuOverlay") closeContextMenu(); });
$("ctxViewDetails").addEventListener("click", () => { closeContextMenu(); if (activeContextProject) openCardDetailModal(activeContextProject); });
$("ctxQrCode").addEventListener("click", () => { closeContextMenu(); if (activeContextProject) openQrModal(activeContextProject); });
$("ctxOpenUrl").addEventListener("click", () => {
  if (activeContextProject) {
    trackClick(activeContextProject.id);
    window.open(ensureAbsoluteUrl(activeContextProject.url), "_blank", "noopener,noreferrer");
  }
  closeContextMenu();
});
$("ctxCopyUrl").addEventListener("click", async () => {
  if (activeContextProject) {
    await copyTextSafe(ensureAbsoluteUrl(activeContextProject.url));
    showToast("URL copied.");
    triggerHaptic("success");
  }
  closeContextMenu();
});
$("ctxEditProject").addEventListener("click", () => { closeContextMenu(); if (activeContextProject) openProjectModal(activeContextProject); });
$("ctxDeleteProject").addEventListener("click", () => { closeContextMenu(); if (activeContextProject) openDeleteModal(activeContextProject); });

// Wire Admin / Form Modals
$("loginClose").addEventListener("click", closeLoginModal);
$("loginCancel").addEventListener("click", closeLoginModal);
$("loginOverlay").addEventListener("click", (e) => { if (e.target.id === "loginOverlay") closeLoginModal(); });

$("projectClose").addEventListener("click", closeProjectModal);
$("projectCancel").addEventListener("click", closeProjectModal);
$("projectOverlay").addEventListener("click", (e) => { if (e.target.id === "projectOverlay") closeProjectModal(); });

$("categoriesClose").addEventListener("click", () => { $("categoriesOverlay").hidden = true; });
$("categoriesCancel").addEventListener("click", () => { $("categoriesOverlay").hidden = true; });
$("categoriesOverlay").addEventListener("click", (e) => { if (e.target.id === "categoriesOverlay") e.target.hidden = true; });

$("deleteClose").addEventListener("click", () => { $("deleteOverlay").hidden = true; });
$("deleteCancel").addEventListener("click", () => { $("deleteOverlay").hidden = true; });
$("deleteOverlay").addEventListener("click", (e) => { if (e.target.id === "deleteOverlay") e.target.hidden = true; });

$("trashClose").addEventListener("click", () => { $("trashOverlay").hidden = true; });
$("trashOverlay").addEventListener("click", (e) => { if (e.target.id === "trashOverlay") e.target.hidden = true; });

$("aiAgentClose").addEventListener("click", () => { $("aiAgentOverlay").hidden = true; });
$("aiAgentOverlay").addEventListener("click", (e) => { if (e.target.id === "aiAgentOverlay") e.target.hidden = true; });

$("updateClose").addEventListener("click", () => { $("updateOverlay").hidden = true; });
$("updateLaterBtn").addEventListener("click", () => {
  if (window._currentUpdateVersion) sessionStorage.setItem("dismissedUpdateVersion", window._currentUpdateVersion);
  $("updateOverlay").hidden = true;
});
$("updateOverlay").addEventListener("click", (e) => { if (e.target.id === "updateOverlay") e.target.hidden = true; });

// Keyboard shortcuts (Escape / Ctrl+K / "/")
document.addEventListener("keydown", (e) => {
  const target = e.target;
  const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("searchInput").focus();
    return;
  }
  if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    $("searchInput").focus();
    return;
  }
  if (e.key === "Escape") dismissTopmostOverlay();
});

// ============================================================================
// Boot Application
// ============================================================================
initNativeCapacitor();
const cachedInit = loadFromCache();
if (cachedInit.length > 0) {
  projects = isAdmin ? cachedInit : cachedInit.filter((p) => !p.hidden);
  try {
    const co = localStorage.getItem(CACHE_ORDERS_KEY);
    if (co) categoryOrders = JSON.parse(co);
  } catch {}
  render();
}
loadProjects();
checkAppUpdates();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker
    .register("/sw.js")
    .then((reg) => {
      reg.addEventListener("updatefound", () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener("statechange", () => {
          if (nw.state === "installed" && navigator.serviceWorker.controller) {
            showToast("New Time Capsule build ready — reload to update.", 5000);
          }
        });
      });
    })
    .catch(() => {});
}
