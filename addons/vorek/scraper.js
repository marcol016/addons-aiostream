"use strict";

const { DEFAULT_UA, findBestMatch } = require("../../common/util");
const { isExternalId, baseId, parseSeasonEpisode } = require("../../common/ids");
const { resolveTitle, resolveLocalizedTitle } = require("../../common/cinemeta");
const { buildStream, finalizeStreams } = require("../../common/ranking");
const { buildProxyPath } = require("../../common/proxy");
const { needsProxyForStream } = require("../../common/hls");
const { resolveFirstEmbed } = require("../../common/embed-race");
const { probeStreamPlayable, probeHeadersFor } = require("../../common/hls-probe");
const { TTLCache } = require("../../common/cache");
const { fetchText, fetchJson, BASE, PLAYER_BASE, REFERER } = require("./fetch");
const { resolveVimeos } = require("./browser");

const PUBLIC_BASE = (process.env.VOREK_PUBLIC_URL || "").replace(/\/+$/, "");
const STREAM_TIMEOUT = Number(process.env.STREAM_TIMEOUT_MS || 45000);
const STREAM_TTL = Number(process.env.CACHE_TTL_STREAM_MS || 45 * 60 * 1000);
// Prefer Direct Play when the CDN needs no special headers. VOREK_DIRECT_PLAY=0 forces proxy.
const DIRECT_PLAY = process.env.VOREK_DIRECT_PLAY !== "0";
// Skip resolved streams whose segments don't actually load (dead CDN) and fall through.
const VALIDATE_PLAYABLE = process.env.VALIDATE_STREAM_PLAYABLE !== "0";

const cache = new TTLCache(45 * 60 * 1000, 2000);

function proxyUrl(url, referer, base, xvs, kind) {
  const ext = kind === "mp4" ? "mp4" : "m3u8";
  const path = buildProxyPath(url, referer, DEFAULT_UA, ext, undefined, xvs);
  const root = (PUBLIC_BASE || base || "").replace(/\/+$/, "");
  return root ? `${root}${path}` : path;
}

function kindToType(kind) {
  return kind === "movie" ? "movie" : "series";
}

async function search(title) {
  const res = await fetchJson(`${BASE}/api/rest/v1/search?q=${encodeURIComponent(title)}`);
  const rows = res && Array.isArray(res.items) ? res.items : [];
  return rows.map((item) => ({
    title: item.title || "",
    year: item.year ? String(item.year) : "",
    kind: item.kind || "",
    type: kindToType(item.kind),
    tmdbId: item.tmdb_id,
    catalogItemId: item.catalog_item_id,
    slug: item.slug || "",
  }));
}

async function findEpisodePlayerUrl(catalogItemId, season, episode) {
  for (let page = 1; page <= 5; page++) {
    const res = await fetchJson(
      `${BASE}/api/rest/v1/episodes?item_id=${encodeURIComponent(catalogItemId)}&season=${encodeURIComponent(season)}&limit=30&page=${page}`
    );
    const eps = res && Array.isArray(res.episodes) ? res.episodes : [];
    if (!eps.length) break;
    const ep = eps.find((e) => Number(e.episode) === Number(episode));
    if (ep && ep.player_url) return ep.player_url;
  }
  return null;
}

// Extrae las URLs de los iframes (embeds) de la pagina del player de Vorek.
function extractEmbeds(html) {
  const out = [];
  const re = /<iframe[^>]+src="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) {
    const src = m[1].replace(/&amp;/g, "&");
    if (/^https?:\/\//i.test(src)) out.push(src);
  }
  return out;
}

async function resolvePlayer(playerUrl, base) {
  const html = await fetchText(playerUrl, { referer: REFERER });
  if (!html) return [];
  const embeds = extractEmbeds(html);
  if (!embeds.length) return [];

  const winner = await resolveFirstEmbed(
    embeds.slice(0, 3),
    (url, { signal, timeoutMs }) => resolveVimeos(url, { signal, timeoutMs }),
    {
      timeoutMs: STREAM_TIMEOUT,
      validate: VALIDATE_PLAYABLE
        ? (resolved, _url, { signal }) =>
            probeStreamPlayable(resolved.masterUrl, probeHeadersFor(resolved, DEFAULT_UA), signal)
        : undefined,
    }
  );
  if (!winner) return [];

  const resolved = winner.value;
  const kind = resolved.kind || "hls";
  const url = needsProxyForStream(resolved, { directPlay: DIRECT_PLAY })
    ? proxyUrl(resolved.masterUrl, resolved.referer, base, resolved.xvs, kind)
    : resolved.masterUrl;
  return finalizeStreams([
    buildStream({
      provider: "Vorek",
      url,
      language: "Latino",
      quality: "HLS",
      server: "Vimeos",
      kind,
      referer: resolved.referer,
      userAgent: DEFAULT_UA,
    }),
  ]);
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
      const resolved = await resolveTitle(type, id);
      if (!resolved || !resolved.name) return [];

      const titles = [resolved.name];
      for (const lang of ["es-MX", "es-ES"]) {
        const loc = await resolveLocalizedTitle(id, type, lang);
        if (loc && !titles.includes(loc)) titles.push(loc);
      }

      let match = null;
      const normYear = resolved.year ? String(resolved.year).slice(0, 4) : "";
      for (const t of titles) {
        const results = await search(t);
        if (!results.length) continue;
        match = findBestMatch(results, { name: t, year: normYear, type });
        if (match) break;
      }
      if (!match || !match.tmdbId) return [];

      let playerUrl;
      if (type === "movie") {
        playerUrl = `${PLAYER_BASE}/e/movie/${match.tmdbId}`;
      } else {
        if (season == null || episode == null) return [];
        playerUrl = await findEpisodePlayerUrl(match.catalogItemId, season, episode);
        if (!playerUrl) return [];
      }

      return resolvePlayer(playerUrl, base);
    },
    (v) => Array.isArray(v) && v.length > 0
  );

  return { streams };
}

module.exports = { stream, search, extractEmbeds };
