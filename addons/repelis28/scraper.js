"use strict";

const crypto = require("crypto");
const { DEFAULT_UA, stripTags, findBestMatch } = require("../../common/util");
const { isExternalId, baseId, parseSeasonEpisode } = require("../../common/ids");
const { resolveTitle, resolveLocalizedTitle } = require("../../common/cinemeta");
const { buildStream, finalizeStreams } = require("../../common/ranking");
const { buildProxyPath } = require("../../common/proxy");
const { resolveFirstEmbed } = require("../../common/embed-race");
const { needsProxyForStream } = require("../../common/hls");
const { probeStreamPlayable, probeHeadersFor } = require("../../common/hls-probe");
const { TTLCache } = require("../../common/cache");
const { fetchHtml, fetchJson } = require("./fetch");
const { resolveEmbed } = require("./browser");

const BASE = (process.env.REPELIS28_URL || "https://repelis28.org").replace(/\/+$/, "");
const PUBLIC_BASE = (process.env.REPELIS28_PUBLIC_URL || "").replace(/\/+$/, "");
const STREAM_TIMEOUT = Number(process.env.STREAM_TIMEOUT_MS || 60000);
const STREAM_TTL = Number(process.env.CACHE_TTL_STREAM_MS || 45 * 60 * 1000);
// Prefer Direct Play when the CDN needs no special headers (no proxy overhead,
// no forced remux). Set REPELIS28_DIRECT_PLAY=0 to always proxy.
const DIRECT_PLAY = process.env.REPELIS28_DIRECT_PLAY !== "0";
// Skip resolved streams whose segments don't actually load (dead CDN) and fall
// through to the next embed/server. VALIDATE_STREAM_PLAYABLE=0 disables it.
const VALIDATE_PLAYABLE = process.env.VALIDATE_STREAM_PLAYABLE !== "0";

const cache = new TTLCache(45 * 60 * 1000, 2000);

const SERVER_ORDER = {
  vidhide: 0,
  streamingembed: 1,
  vidara: 2,
  streamwish: 3,
  filemoon: 4,
  voe: 5,
  doodstream: 6,
};

function proxyUrl(url, referer, base, xvs, kind) {
  const ext = kind === "mp4" ? "mp4" : "m3u8";
  const path = buildProxyPath(url, referer, DEFAULT_UA, ext, undefined, xvs);
  const root = (PUBLIC_BASE || base || "").replace(/\/+$/, "");
  return root ? `${root}${path}` : path;
}

// ---------------- AES decrypt de /vidurl/{code}/ ----------------
function extractDataLink(html) {
  const challenge = (html.match(/LINK_CHALLENGE\s*=\s*'([^']+)'/) || [])[1];
  const salt = (html.match(/LINK_SALT\s*=\s*'([^']+)'/) || [])[1];
  const m = html.match(/let\s+dataLink\s*=\s*(\[[\s\S]*?\]);/);
  if (!challenge || !salt || !m) return null;
  let dataLink;
  try {
    dataLink = JSON.parse(m[1]);
  } catch (_) {
    return null;
  }
  const key = crypto.createHash("sha256").update(challenge + salt).digest();
  return { key, dataLink };
}

function decryptLink(encrypted, key) {
  try {
    const raw = Buffer.from(encrypted, "base64");
    const iv = raw.slice(0, 16);
    const ct = raw.slice(16);
    const d = crypto.createDecipheriv("aes-256-cbc", key.slice(0, 32), iv);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8").replace(/`/g, "").trim();
  } catch (_) {
    return null;
  }
}

function mapLanguage(code) {
  const upper = String(code || "").toUpperCase();
  if (upper === "LAT" || upper === "LATINO") return "Latino";
  if (upper === "ESP" || upper === "CAS" || upper === "CASTELLANO") return "Castellano";
  if (upper === "SUB" || upper === "VOSE") return "Subtitulado";
  return code || "Latino";
}

// ---------------- Search (fallback para tmdb ids o vidurl no directo) ----------------
function parseSearchResults(html) {
  const out = [];
  const cardRe = /<a[^>]+href="(\/(?:pelicula|serie|anime)\/[^"#?]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = cardRe.exec(html))) {
    const url = m[1];
    const body = m[2];
    const titleMatch =
      body.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i) ||
      body.match(/<span>([^<]+)<\/span>/i) ||
      body.match(/alt="([^"]+)"/i);
    if (!titleMatch) continue;
    const yearMatch = body.match(/<small>\s*(\d{4})\s*<\/small>/i);
    out.push({
      url,
      title: stripTags(titleMatch[1]).trim(),
      year: yearMatch ? yearMatch[1] : undefined,
      type: /^\/(?:serie|anime)\//i.test(url) ? "series" : "movie",
    });
  }
  return out;
}

async function resolveVidurlPath(vidurlPath, base) {
  const cleanPath = vidurlPath.startsWith("/") ? vidurlPath : `/${vidurlPath}`;
  const html = await fetchHtml(`${BASE}${cleanPath}`);
  if (!html) return [];

  const parsed = extractDataLink(html);
  if (!parsed || !Array.isArray(parsed.dataLink) || !parsed.dataLink.length) return [];

  // Ordenar grupos por idioma: LAT primero, luego ESP, luego SUB/otros.
  const langRank = { LAT: 0, LATINO: 0, ESP: 1, CAS: 1, SUB: 2, VOSE: 2 };
  const groups = [...parsed.dataLink].sort(
    (a, b) => (langRank[String(a.video_language || "").toUpperCase()] ?? 9) -
              (langRank[String(b.video_language || "").toUpperCase()] ?? 9)
  );

  const streams = [];
  for (const file of groups) {
    if (!Array.isArray(file.sortedEmbeds)) continue;
    const embeds = file.sortedEmbeds
      .map((e) => ({ server: e.servername, url: decryptLink(e.link, parsed.key) }))
      .filter((e) => e.url && /^https?:/i.test(e.url))
      .sort((a, b) => (SERVER_ORDER[a.server] ?? 9) - (SERVER_ORDER[b.server] ?? 9));

    const language = mapLanguage(file.video_language);
    const winner = await resolveFirstEmbed(
      embeds.slice(0, 3),
      (embed, { signal, timeoutMs }) => resolveEmbed(embed.url, { signal, timeoutMs }),
      {
        timeoutMs: STREAM_TIMEOUT,
        validate: VALIDATE_PLAYABLE
          ? (resolved, _embed, { signal }) =>
              probeStreamPlayable(resolved.masterUrl, probeHeadersFor(resolved, DEFAULT_UA), signal)
          : undefined,
      }
    );
    if (!winner) continue;
    const embed = winner.item;
    const resolved = winner.value;
    const kind = resolved.kind || "hls";
    const url = needsProxyForStream(resolved, { directPlay: DIRECT_PLAY })
      ? proxyUrl(resolved.masterUrl, resolved.referer, base, resolved.xvs, kind)
      : resolved.masterUrl;
    streams.push(
      buildStream({
        provider: "Repelis28",
        url,
        language,
        quality: kind === "mp4" ? "MP4" : "HLS",
        server: embed.server || "Embed69",
        kind,
        referer: resolved.referer,
        userAgent: DEFAULT_UA,
      })
    );
    break;
  }
  return streams;
}

async function resolveByVidurlCandidates(candidates, base) {
  for (const path of candidates) {
    const streams = await resolveVidurlPath(path, base);
    if (streams.length) return streams;
  }
  return [];
}

async function findFallbackVidurls(type, id, season, episode) {
  const resolved = await resolveTitle(type, id);
  if (!resolved || !resolved.name) return [];

  const titles = [resolved.name];
  const es = await resolveLocalizedTitle(id, type, "es-MX");
  if (es && es !== resolved.name) titles.push(es);

  let match = null;
  for (const t of titles) {
    const html = await fetchHtml(`${BASE}/search?s=${encodeURIComponent(t)}`);
    if (!html) continue;
    const results = parseSearchResults(html);
    if (!results.length) continue;
    match = findBestMatch(results, { name: t, year: resolved.year, type });
    if (match) break;
  }
  if (!match) return [];

  const paths = [];
  if (type === "series" && season != null && episode != null) {
    const parts = match.url.split("/").filter(Boolean);
    const itemType = parts[0] === "anime" ? "anime" : "serie";
    const slug = parts[1];
    if (slug) {
      const epData = await fetchJson(
        `${BASE}/api/episodio/${itemType}/${encodeURIComponent(slug)}/${season}/${episode}`,
        { headers: { Referer: `${BASE}${match.url}` } }
      );
      if (epData && epData.html) {
        const re = /(?:data-url|src)="(\/vidurl\/[^"]+)"/gi;
        let m;
        while ((m = re.exec(epData.html))) {
          if (!paths.includes(m[1])) paths.push(m[1]);
        }
      }
    }
  } else {
    const detail = await fetchHtml(`${BASE}${match.url}`);
    const re = /\/vidurl\/([^/"'\s<>]+)\/?/gi;
    let m;
    while ((m = re.exec(detail))) {
      const p = `/vidurl/${m[1]}/`;
      if (!paths.includes(p)) paths.push(p);
    }
  }
  return paths;
}

async function stream({ type, id, base }) {
  if (!isExternalId(id)) return { streams: [] };

  const idBase = baseId(id);
  const { season, episode } = parseSeasonEpisode(id);
  const cacheKey = `stream:${type}:${idBase}:${season || 0}:${episode || 0}`;

  const streams = await cache.wrap(
    cacheKey,
    STREAM_TTL,
    async () => {
      // 1. Camino rapido por /vidurl/{imdb}/ o /vidurl/{imdb}-{season}x{ep}/
      if (/^tt\d+$/.test(idBase)) {
        const candidates = [];
        if (type === "series") {
          if (season == null || episode == null) return [];
          const padded = String(episode).padStart(2, "0");
          candidates.push(`/vidurl/${idBase}-${season}x${padded}/`);
          if (padded !== String(episode)) {
            candidates.push(`/vidurl/${idBase}-${season}x${episode}/`);
          }
        } else {
          candidates.push(`/vidurl/${idBase}/`);
        }
        const direct = await resolveByVidurlCandidates(candidates, base);
        if (direct.length) return finalizeStreams(direct);
      }

      // 2. Fallback: busqueda por titulo (tmdb: o series con codigo personalizado)
      const fallbackPaths = await findFallbackVidurls(type, id, season, episode);
      if (!fallbackPaths.length) return [];
      const fallbackStreams = await resolveByVidurlCandidates(fallbackPaths, base);
      return finalizeStreams(fallbackStreams);
    },
    (v) => Array.isArray(v) && v.length > 0
  );

  return { streams };
}

module.exports = { stream, parseSearchResults };
