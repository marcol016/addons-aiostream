"use strict";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function decodeHtmlEntities(input) {
  if (!input) return "";
  return String(input)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(input) {
  return decodeHtmlEntities(String(input || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function jsonUnescape(raw) {
  try {
    return JSON.parse('"' + raw.replace(/"/g, '\\"').replace(/\\\\"/g, '\\"') + '"');
  } catch (_) {
    return raw.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\//g, "/");
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const external = options.signal;
  let onAbort;
  if (external) {
    if (external.aborted) {
      controller.abort();
    } else {
      onAbort = () => controller.abort();
      external.addEventListener("abort", onAbort, { once: true });
    }
  }
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      redirect: options.redirect || "follow",
    });
    return res;
  } finally {
    clearTimeout(timer);
    if (external && onAbort) external.removeEventListener("abort", onAbort);
  }
}

async function fetchJson(url, options = {}, timeoutMs = 10000) {
  const res = await fetchWithTimeout(url, options, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchText(url, options = {}, timeoutMs = 10000) {
  const res = await fetchWithTimeout(url, options, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function normalizeTitle(text) {
  return slugify(stripTags(text)).replace(/-/g, " ");
}

function similarity(a, b) {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const xs = new Set(x.split(" "));
  const ys = new Set(y.split(" "));
  let inter = 0;
  for (const w of xs) if (ys.has(w)) inter++;
  const union = new Set([...xs, ...ys]).size || 1;
  const jaccard = inter / union;
  const contains = x.includes(y) || y.includes(x) ? 0.25 : 0;
  const prefix = x.startsWith(y) || y.startsWith(x) ? 0.15 : 0;
  return Math.min(1, jaccard + contains + prefix);
}

function extractJsonLd(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (parsed && parsed["@graph"]) out.push(...parsed["@graph"]);
      else out.push(parsed);
    } catch (_) {
      /* ignore malformed blocks */
    }
  }
  return out;
}

function findJsonLd(html, type) {
  const nodes = extractJsonLd(html);
  return nodes.find((n) => {
    const t = n && n["@type"];
    if (Array.isArray(t)) return t.includes(type);
    return t === type;
  });
}

function toIsoDate(value) {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves with `fallback` after `ms`, or with the promise result if faster.
// Never leaks an unhandled rejection: the guarded promise always has a catch handler.
function withTimeout(promise, ms, fallback) {
  let timer;
  // Un rechazo interno debe caer al fallback (aislar el fallo de un embed) y no
  // tumbar toda la peticion, que descartaria streams ya resueltos.
  const guard = Promise.resolve().then(() => promise).catch(() => fallback);
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([guard, timeout]).finally(() => clearTimeout(timer));
}

// Selects the best matching item from search results by title similarity and optional year/type.
function findBestMatch(results, { name, year, type } = {}) {
  if (!Array.isArray(results) || !results.length) return null;
  const wantMovie = type === "movie";
  const filtered = type ? results.filter((r) => (wantMovie ? r.type === "movie" : r.type === "series")) : results;
  const pool = filtered.length ? filtered : results;

  const normYear = year ? String(year).slice(0, 4) : "";
  const pick = (list, threshold) => {
    let best = null;
    let bestScore = -1;
    for (const r of list) {
      let score = similarity(r.title, name);
      if (normYear && r.year && String(r.year).slice(0, 4) === normYear) score += 0.3;
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    return bestScore >= threshold ? best : null;
  };

  if (normYear) {
    const yearPool = pool.filter((r) => r.year && String(r.year).slice(0, 4) === normYear);
    if (yearPool.length) return pick(yearPool, 0.2);
    return pick(pool, 0.85);
  }
  return pick(pool, 0.25);
}

module.exports = {
  DEFAULT_UA,
  decodeHtmlEntities,
  stripTags,
  jsonUnescape,
  fetchWithTimeout,
  fetchJson,
  fetchText,
  slugify,
  normalizeTitle,
  similarity,
  findBestMatch,
  extractJsonLd,
  findJsonLd,
  toIsoDate,
  sleep,
  withTimeout,
};
