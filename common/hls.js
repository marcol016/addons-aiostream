"use strict";

// Pure HLS parsing/sanitization/rewrite helpers shared by the proxy.
// Nothing here performs network I/O, so it is deterministic and unit-testable.
//
// Goal: never forward an "envenenada" playlist to ffmpeg/Jellyfin. Segments and
// variants pointing at known ad/tracker hosts or clearly non-media files are
// dropped before the playlist is rewritten to /proxy/...
//
// NOTE: tiktokcdn `.image` segments are kept on purpose: streamwish/audinifer
// serves real MPEG-TS traffic as PNG-wrapped payloads under that path. The
// proxy strips the PNG header (and turns PNG-only ad placeholders into empty
// TS) when the mapped proxy path ends in `.ts`.

// Extensions that ffmpeg's HLS demuxer accepts for segments/sub-resources.
const ALLOWED_EXT = new Set([
  "ts", "m4s", "mp4", "m4v", "m4a", "mp3", "aac", "ac3", "ec3",
  "key", "vtt", "webvtt", "cmfv", "cmfa", "ogg", "opus", "m3u8",
]);

const DEFAULT_BLOCK_EXT = new Set([
  "img", "jpg", "jpeg", "png", "gif", "webp", "bmp", "ico", "svg",
  "css", "js", "ttf", "otf",
]);

// Hosts known to serve ads/trackers or non-video content. Merged with the
// user-provided HLS_BLOCK_HOSTS list.
const DEFAULT_BLOCK_HOSTS = [
  "doubleclick.net", "googlesyndication.com", "google-analytics.com",
  "googletagmanager.com", "adservice.google.com", "amazon-adsystem.com",
  "adnxs.com", "adsystem.com", "popads.net", "popcash.net",
  "propellerads.com", "exoclick.com", "juicyads.com", "trafficjunky.net",
  "adsterra.com", "clickadu.com", "onclickads.net", "ad-site",
];

function parseHostList(raw) {
  return String(raw || "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function normalizeHost(hostname) {
  return String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function hostMatches(host, domain) {
  const h = normalizeHost(host);
  const d = normalizeHost(domain);
  if (!h || !d) return false;
  if (h === d || h.endsWith(`.${d}`)) return true;
  // Also match an exact DNS label (e.g. "ad-site.example" against "ad-site").
  if (!d.includes(".") && !d.includes(":")) {
    return h.split(".").includes(d);
  }
  return false;
}

function hostInList(host, list) {
  return Array.isArray(list) && list.some((d) => hostMatches(host, d));
}

// Builds the sanitization config from env. HLS_BLOCK_HOSTS extends the built-in
// ad list; HLS_ALLOW_HOSTS (optional) restricts the kept hosts to the playlist
// origin plus the listed domains.
function configFromEnv(originHost, env = process.env) {
  return {
    originHost,
    blockHosts: [...DEFAULT_BLOCK_HOSTS, ...parseHostList(env.HLS_BLOCK_HOSTS)],
    allowHosts: parseHostList(env.HLS_ALLOW_HOSTS),
    blockExts: DEFAULT_BLOCK_EXT,
  };
}

function targetExt(absoluteUrl) {
  try {
    const m = new URL(absoluteUrl).pathname.match(/\.([a-z0-9]{1,8})$/i);
    return m ? m[1].toLowerCase() : "";
  } catch (_) {
    return "";
  }
}

// Builds the relative proxy path. When the real extension is not on ffmpeg's
// allowlist (e.g. zilla serves fMP4 segments as .html) we substitute `extHint`.
function buildProxyPath(absoluteUrl, referer, ua, extHint, cookie, xvs) {
  const params = new URLSearchParams();
  params.set("url", absoluteUrl);
  if (referer) params.set("referer", referer);
  if (ua) params.set("ua", ua);
  if (cookie) params.set("cookie", cookie);
  if (xvs) params.set("xvs", xvs);
  const real = targetExt(absoluteUrl);
  const ext = ALLOWED_EXT.has(real) ? real : extHint || "";
  const path = ext ? `/proxy/stream.${ext}` : "/proxy";
  return `${path}?${params.toString()}`;
}

function buildProxyUrl(absoluteUrl, referer, ua, extHint, cookie, xvs) {
  return buildProxyPath(absoluteUrl, referer, ua, extHint, cookie, xvs);
}

function uriHintFor(line, hasFmp4) {
  if (/^#EXT-X-MAP/i.test(line)) return "mp4";
  if (/^#EXT-X-KEY/i.test(line)) return "key";
  if (/^#EXT-X-MEDIA/i.test(line)) return "m3u8";
  if (/^#EXT-X-I-FRAME/i.test(line)) return "m4s";
  return hasFmp4 ? "m4s" : "ts";
}

function isMasterPlaylist(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

// Should this absolute URI be kept? Rejects invalid schemes, ad hosts, hosts
// outside an explicit allowlist, and obviously non-media extensions.
function shouldKeepUri(absoluteUrl, config = {}) {
  let parsed;
  try {
    parsed = new URL(absoluteUrl);
  } catch (_) {
    return { keep: false, reason: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { keep: false, reason: "blocked_scheme" };
  }
  const host = normalizeHost(parsed.hostname);
  if (hostInList(host, config.blockHosts)) return { keep: false, reason: "blocked_host" };

  const originHost = normalizeHost(config.originHost);
  const allowHosts = config.allowHosts || [];
  if (allowHosts.length && host !== originHost && !hostInList(host, allowHosts)) {
    return { keep: false, reason: "host_not_allowed" };
  }

  const ext = targetExt(absoluteUrl);
  if (ext && config.blockExts && config.blockExts.has(ext)) {
    return { keep: false, reason: "blocked_ext" };
  }
  return { keep: true };
}

function resolveUri(uri, baseUrl, inheritQuery) {
  const abs = new URL(uri, baseUrl);
  // vimeos.net sometimes returns relative URIs without the signed query; inherit
  // the master's query so the CDN keeps accepting them.
  if (inheritQuery && !abs.search) {
    try {
      const base = new URL(baseUrl);
      if (base.search) abs.search = base.search;
    } catch (_) {
      /* ignore */
    }
  }
  return abs.toString();
}

// Parses a playlist into entries while preserving the original structure.
// An entry groups the leading tags/blanks (anchor) with the URI they describe,
// so a blocked segment or variant drops together with its tags.
//
// Entry shape: { anchor: string[], tags: string[], uri, kind, hint }
//   kind: "segment" | "variant" | "attr" | "tag"
function analyzePlaylist(text, baseUrl, config = {}) {
  const hasFmp4 = /#EXT-X-MAP/i.test(text);
  const master = isMasterPlaylist(text);
  const originHost = (() => {
    try {
      return normalizeHost(new URL(baseUrl).hostname);
    } catch (_) {
      return "";
    }
  })();
  const cfg = {
    originHost,
    blockHosts: config.blockHosts || [],
    allowHosts: config.allowHosts || [],
    blockExts: config.blockExts || DEFAULT_BLOCK_EXT,
  };

  const entries = [];
  let pending = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      pending.push(rawLine);
      continue;
    }
    if (trimmed.startsWith("#")) {
      const isVariantTag = /^#EXT-X-STREAM-INF/i.test(trimmed);
      const hasUriAttr =
        /^#EXT-X-(?:KEY|MAP|MEDIA|I-FRAME-STREAM-INF)/i.test(trimmed) && /URI="/i.test(trimmed);

      if (hasUriAttr && !isVariantTag) {
        let uri = null;
        try {
          const m = trimmed.match(/URI="([^"]+)"/i);
          if (m) uri = resolveUri(m[1], baseUrl, config.inheritQuery);
        } catch (_) {
          uri = null;
        }
        entries.push({
          anchor: pending,
          tags: [rawLine],
          uri,
          kind: "attr",
          hint: uriHintFor(trimmed, hasFmp4),
        });
        pending = [];
      } else {
        pending.push(rawLine);
      }
      continue;
    }

    // Non-comment line: a segment or a variant URI.
    const isVariant = master && pending.some((l) => /^#EXT-X-STREAM-INF/i.test(l.trim()));
    let uri = null;
    try {
      uri = resolveUri(trimmed, baseUrl, config.inheritQuery);
    } catch (_) {
      uri = null;
    }
    entries.push({
      anchor: pending,
      tags: [],
      uri,
      kind: isVariant ? "variant" : "segment",
      hint: isVariant ? "m3u8" : hasFmp4 ? "m4s" : "ts",
    });
    pending = [];
  }
  if (pending.length) entries.push({ anchor: pending, tags: [], uri: null, kind: "tag", hint: "" });

  const kept = [];
  const dropped = [];
  const segments = [];
  const variants = [];
  for (const entry of entries) {
    if (!entry.uri) {
      kept.push(entry);
      continue;
    }
    const verdict = shouldKeepUri(entry.uri, cfg);
    if (!verdict.keep) {
      dropped.push({ url: entry.uri, reason: verdict.reason, kind: entry.kind });
      continue;
    }
    kept.push(entry);
    if (entry.kind === "segment") segments.push(entry.uri);
    if (entry.kind === "variant") variants.push(entry.uri);
  }

  return { isMaster: master, entries: kept, segments, variants, dropped };
}

// Reorders master variants in descending bandwidth so the highest quality comes
// first. Jellyfin's ffmpeg picks the FIRST video stream of a master playlist
// (lowest when listed ascending); highest-first makes it select the best one.
// hls.js is unaffected because it sorts levels by bandwidth internally.
function reorderMasterVariants(entries) {
  const idxs = [];
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].kind === "variant") idxs.push(i);
  }
  if (idxs.length < 2) return;
  const bandwidth = (entry) => {
    for (const line of entry.anchor || []) {
      const m = /BANDWIDTH=(\d+)/i.exec(line);
      if (m) return parseInt(m[1], 10);
    }
    return 0;
  };
  const sorted = idxs.map((i) => entries[i]).sort((a, b) => bandwidth(b) - bandwidth(a));
  idxs.forEach((idx, k) => {
    entries[idx] = sorted[k];
  });
}

// Serializes an analyzed playlist back to text, rewriting every playable URI to
// the local /proxy path. `variantAllow` (Set) optionally restricts which variant
// URIs are emitted (used after network validation).
function renderPlaylist(analysis, ctx = {}, { variantAllow } = {}) {
  const { referer, ua, cookie, xvs } = ctx;
  if (analysis.isMaster) reorderMasterVariants(analysis.entries);
  const out = [];
  for (const entry of analysis.entries) {
    if (entry.kind === "variant" && variantAllow && !variantAllow.has(entry.uri)) continue;
    if (entry.anchor && entry.anchor.length) out.push(...entry.anchor);
    for (const tag of entry.tags || []) {
      if (entry.uri) {
        out.push(
          tag.replace(
            /URI="([^"]*)"/gi,
            () => `URI="${buildProxyPath(entry.uri, referer, ua, entry.hint, cookie, xvs)}"`
          )
        );
      } else {
        out.push(tag);
      }
    }
    if (entry.uri && entry.kind !== "attr") {
      out.push(buildProxyPath(entry.uri, referer, ua, entry.hint, cookie, xvs));
    }
  }
  return out.join("\n");
}

function rewriteM3u8(text, baseUrl, referer, ua, cookie, xvs, inheritQuery, config = {}) {
  const analysis = analyzePlaylist(text, baseUrl, { ...config, inheritQuery });
  return renderPlaylist(analysis, { referer, ua, cookie, xvs });
}

// Decides whether a resolved stream really needs the HLS proxy. Direct Play is
// preferred only when no special headers are required at all: any Referer
// (even same-origin), PlayGuard token (xvs) or cookie means the CDN will reject
// bare ffmpeg/Jellyfin requests, so it must go through /proxy.
function needsProxyForStream(resolved = {}, { directPlay = true } = {}) {
  if (!directPlay) return true;
  if (resolved.xvs || resolved.cookie || resolved.referer) return true;
  return false;
}

module.exports = {
  ALLOWED_EXT,
  DEFAULT_BLOCK_EXT,
  DEFAULT_BLOCK_HOSTS,
  parseHostList,
  normalizeHost,
  hostMatches,
  hostInList,
  configFromEnv,
  targetExt,
  buildProxyPath,
  buildProxyUrl,
  uriHintFor,
  isMasterPlaylist,
  shouldKeepUri,
  analyzePlaylist,
  renderPlaylist,
  rewriteM3u8,
  needsProxyForStream,
};
