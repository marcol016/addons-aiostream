"use strict";

// Network probing for HLS playlists/segments. Kept separate from proxy.js so it
// has no Express dependency and can be exercised by local fixture servers.

const { fetchWithTimeout, DEFAULT_UA } = require("./util");
const { analyzePlaylist, configFromEnv, normalizeHost } = require("./hls");

const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const probeCache = new Map();

function cacheGetProbe(key) {
  const entry = probeCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.exp) {
    probeCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function cacheSetProbe(key, value) {
  probeCache.set(key, { value, exp: Date.now() + PROBE_CACHE_TTL_MS });
  if (probeCache.size > 2000) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
}

function clearProbeCache() {
  probeCache.clear();
}

function envEnabled(name, defaultOn = true, env = process.env) {
  const raw = env[name];
  if (raw === undefined || raw === "") return defaultOn;
  return !/^(0|false|no|off)$/i.test(String(raw).trim());
}

const validateVariantsEnabled = () => envEnabled("HLS_VALIDATE_VARIANTS", true);
const validateSegmentsEnabled = () => envEnabled("HLS_VALIDATE_SEGMENTS", true);
const probeTimeoutMs = () => Number(process.env.HLS_PROBE_TIMEOUT_MS || 5000);
const probeConcurrency = () => Math.max(1, Number(process.env.HLS_PROBE_CONCURRENCY || 4));
const maxVariants = () => Math.max(1, Number(process.env.HLS_MAX_VARIANTS || 8));

// Log upstream hosts/paths only (never the query string: it may carry signed
// tokens or credentials).
function safeLogTarget(raw) {
  try {
    const u = new URL(raw);
    return `${u.host}${u.pathname}`;
  } catch (_) {
    return "invalid-url";
  }
}

function logProbeFailure(url, status) {
  // eslint-disable-next-line no-console
  console.warn(`[proxy] dead ${safeLogTarget(url)} status=${status}`);
}

function isRetryableStatus(status) {
  return status === 403 || status === 429 || (status >= 500 && status <= 599);
}

// Some segment CDNs (e.g. acek-cdn) intermittently answer 403/429/5xx or reset
// the connection under load. Retry those with backoff; never retry a 404.
async function fetchUpstreamWithRetry(target, headers, timeoutMs, attempts = 3, signal) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, attempt === 1 ? 300 : 900));
    }
    try {
      const resp = await fetchWithTimeout(
        target,
        { headers, redirect: "follow", signal },
        timeoutMs
      );
      if (!isRetryableStatus(resp.status) || attempt === attempts - 1) return resp;
      try {
        if (resp.body) await resp.body.cancel();
      } catch (_) {
        /* ignore */
      }
    } catch (err) {
      if (signal && signal.aborted) throw err;
      if (attempt === attempts - 1) throw err;
    }
  }
  // Unreachable: last attempt always returns or throws.
  throw new Error("upstream_retry_exhausted");
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length || 1)).fill(0).map(async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function probeSegments(segments, headers, timeoutMs, signal) {
  const limit = Math.min(Number(process.env.HLS_PROBE_SEGMENTS || 2), segments.length);
  for (let i = 0; i < limit; i++) {
    const segment = segments[i];
    try {
      const resp = await fetchUpstreamWithRetry(
        segment,
        { ...headers, Range: "bytes=0-1023" },
        timeoutMs,
        2,
        signal
      );
      const ok = resp.ok || resp.status === 206;
      try {
        if (resp.body) await resp.body.cancel();
      } catch (_) {
        /* ignore */
      }
      if (ok) return true;
      logProbeFailure(segment, resp.status);
    } catch (err) {
      if (signal && signal.aborted) return false;
      logProbeFailure(segment, `err:${String(err && err.message)}`);
    }
  }
  return false;
}

// Fetches a variant/media playlist, sanitizes it and checks it still has at
// least one playable segment (first bytes load). Verdict is cached per URL.
async function probePlaylist(url, headers, config, signal) {
  const cached = cacheGetProbe(url);
  if (cached !== undefined) return cached;

  const timeout = probeTimeoutMs();
  try {
    const resp = await fetchUpstreamWithRetry(url, headers, timeout, 2, signal);
    if (!resp.ok) {
      if (!(signal && signal.aborted)) {
        logProbeFailure(url, resp.status);
        cacheSetProbe(url, false);
      }
      return false;
    }
    const text = await resp.text();
    if (!text.includes("#EXTM3U")) {
      if (!(signal && signal.aborted)) cacheSetProbe(url, false);
      return false;
    }
    const analysis = analyzePlaylist(text, resp.url || url, config);
    if (!analysis.segments.length) {
      if (!(signal && signal.aborted)) cacheSetProbe(url, false);
      return false;
    }
    const ok = validateSegmentsEnabled()
      ? await probeSegments(analysis.segments, headers, timeout, signal)
      : true;
    if (!(signal && signal.aborted)) cacheSetProbe(url, ok);
    return ok;
  } catch (err) {
    if (signal && signal.aborted) return false;
    logProbeFailure(url, `err:${String(err && err.message)}`);
    cacheSetProbe(url, false);
    return false;
  }
}

// Probes all variants in parallel (bounded) and returns the Set that stays alive.
async function validateVariants(variants, headers, config, signal) {
  const list = variants.slice(0, maxVariants());
  const results = await mapLimit(list, probeConcurrency(), (url) =>
    probePlaylist(url, headers, config, signal)
  );
  const allowed = new Set();
  results.forEach((ok, i) => {
    if (ok) allowed.add(list[i]);
  });
  return allowed;
}

// Builds the upstream request headers for probing a resolved stream. Mirrors the
// headers the /proxy would use so the probe result matches real playback.
function probeHeadersFor(resolved, ua) {
  const headers = {
    "User-Agent": ua || DEFAULT_UA,
    Accept: "*/*",
    "Accept-Encoding": "identity",
  };
  if (resolved && resolved.referer) headers.Referer = resolved.referer;
  if (resolved && resolved.xvs) headers["x-xvs-playback"] = resolved.xvs;
  if (resolved && resolved.cookie) headers.Cookie = resolved.cookie;
  return headers;
}

// Fetches a media playlist and always probes its first segments (independent of
// the HLS_VALIDATE_* proxy flags). Returns true if at least one segment loads.
async function probeMediaPlaylist(url, headers, config, signal) {
  const timeout = probeTimeoutMs();
  let resp;
  try {
    resp = await fetchUpstreamWithRetry(url, headers, timeout, 2, signal);
  } catch (err) {
    if (signal && signal.aborted) return false;
    logProbeFailure(url, `err:${String(err && err.message)}`);
    return false;
  }
  if (!resp.ok) {
    if (!(signal && signal.aborted)) logProbeFailure(url, resp.status);
    return false;
  }
  const text = await resp.text();
  if (!text.includes("#EXTM3U")) return false;
  const analysis = analyzePlaylist(text, resp.url || url, config);
  if (!analysis.segments.length) return false;
  return probeSegments(analysis.segments, headers, timeout, signal);
}

// Resolve-time check: is this master/media playlist actually playable right now?
// Used by the scrapers so a stream pointing at a dead CDN (e.g. TLS-failing
// redirector) is skipped in favour of the next embed/server instead of being
// returned to the player. Cached verdicts live in the probe cache (5 min).
async function probeStreamPlayable(url, headers, signal) {
  let originHost = "";
  try {
    originHost = normalizeHost(new URL(url).hostname);
  } catch (_) {
    /* ignore */
  }
  const config = configFromEnv(originHost);
  const timeout = probeTimeoutMs();
  let resp;
  try {
    resp = await fetchUpstreamWithRetry(url, headers, timeout, 2, signal);
  } catch (err) {
    if (signal && signal.aborted) return false;
    logProbeFailure(url, `err:${String(err && err.message)}`);
    return false;
  }
  if (!resp.ok) {
    if (!(signal && signal.aborted)) logProbeFailure(url, resp.status);
    return false;
  }
  const text = await resp.text();
  if (!text.includes("#EXTM3U")) return false;
  const analysis = analyzePlaylist(text, resp.url || url, config);
  if (analysis.isMaster) {
    if (!analysis.variants.length) return false;
    const results = await mapLimit(
      analysis.variants.slice(0, maxVariants()),
      probeConcurrency(),
      (vurl) => probeMediaPlaylist(vurl, headers, config, signal)
    );
    return results.some(Boolean);
  }
  if (!analysis.segments.length) return false;
  return probeSegments(analysis.segments, headers, timeout, signal);
}

module.exports = {
  envEnabled,
  validateVariantsEnabled,
  validateSegmentsEnabled,
  probeTimeoutMs,
  probeConcurrency,
  maxVariants,
  safeLogTarget,
  isRetryableStatus,
  fetchUpstreamWithRetry,
  mapLimit,
  probeSegments,
  probePlaylist,
  probeMediaPlaylist,
  probeStreamPlayable,
  probeHeadersFor,
  validateVariants,
  cacheGetProbe,
  cacheSetProbe,
  clearProbeCache,
};
