"use strict";

const { DEFAULT_UA, findBestMatch, withTimeout } = require("../../common/util");
const { isExternalId, baseId, parseSeasonEpisode } = require("../../common/ids");
const { resolveTitle, resolveLocalizedTitle } = require("../../common/cinemeta");
const { classifyLanguage, buildStream, finalizeStreams } = require("../../common/ranking");
const { buildProxyPath } = require("../../common/proxy");
const { TTLCache } = require("../../common/cache");
const { fetchJson } = require("./fetch");
const { resolveEmbed } = require("./browser");

const BASE = (process.env.MHDFLIX_URL || "https://ww2.mhdflix.com").replace(/\/+$/, "");
const PUBLIC_BASE = (process.env.MHDFLIX_PUBLIC_URL || "").replace(/\/+$/, "");
const STREAM_TIMEOUT = Number(process.env.STREAM_TIMEOUT_MS || 60000);
const STREAM_TTL = Number(process.env.CACHE_TTL_STREAM_MS || 45 * 60 * 1000);

const cache = new TTLCache(45 * 60 * 1000, 2000);

// Prioridad segun tasa de exito real verificada en los hosters de mhdflix.
const SERVER_PRIORITY = {
  vidara: 0,
  morencius: 1,
  nupload: 2,
  vidhidepro: 3,
  vidhide: 3,
  vimeos: 3,
  streamwish: 4,
  flaswish: 4,
  sfastwish: 4,
  filemoon: 5,
  voe: 6,
};

const SKIP_SERVERS = new Set(["netu", "abyssplayer", "vudeo", "youtube"]);

function proxyUrl(url, referer, base, xvs, kind) {
  const ext = kind === "mp4" ? "mp4" : "m3u8";
  const path = buildProxyPath(url, referer, DEFAULT_UA, ext, undefined, xvs);
  const root = (PUBLIC_BASE || base || "").replace(/\/+$/, "");
  return root ? `${root}${path}` : path;
}

function normalizeLanguage(label) {
  const raw = String(label || "").trim();
  if (!raw) return "Latino";
  if (/^dual$/i.test(raw)) return "Latino / Dual";
  return raw;
}

function normalizeQuality(label) {
  const raw = String(label || "").trim();
  if (/full\s*hd/i.test(raw)) return "1080p";
  if (/^hd$/i.test(raw)) return "720p";
  return raw || "HLS";
}

async function search(title) {
  const res = await fetchJson(`${BASE}/api/search?q=${encodeURIComponent(title)}`);
  const rows = res && Array.isArray(res.data) ? res.data : [];
  return rows.map((item) => ({
    id: item.id,
    title: item.title || "",
    year: String(item.date || "").slice(0, 4),
    type: item.type === "movie" ? "movie" : "series",
    slug: item.slug || "",
  }));
}

async function findEpisodeId(seriesId, seasonNum, episodeNum) {
  const sRes = await fetchJson(`${BASE}/api/series/${seriesId}/seasons`);
  const seasons = sRes && Array.isArray(sRes.data) ? sRes.data : [];
  const seasonObj = seasons.find((s) => Number(s.seasonNumber) === Number(seasonNum));
  if (!seasonObj || !seasonObj.id) return null;

  for (let page = 1; page <= 10; page++) {
    const eRes = await fetchJson(`${BASE}/api/series/season/${seasonObj.id}/episodes?page=${page}`);
    const episodes = eRes && Array.isArray(eRes.data) ? eRes.data : [];
    if (!episodes.length) break;
    const ep = episodes.find((e) => Number(e.numEpisode) === Number(episodeNum));
    if (ep && ep.idEpisodios) return ep.idEpisodios;
  }
  return null;
}

async function resolveLinks(links, base) {
  if (!Array.isArray(links) || !links.length) return [];

  const candidates = links
    .filter((l) => l && l.url && /^https?:/i.test(l.url))
    .map((l) => {
      const serverName = String((l.server && l.server.name) || "").toLowerCase();
      const langLabel = normalizeLanguage(l.language && l.language.name);
      const langTier = classifyLanguage(langLabel).tier;
      const srvRank = SERVER_PRIORITY[serverName] ?? 20;
      return {
        url: l.url.replace(/&amp;/g, "&"),
        server: (l.server && l.server.name) || "Embed",
        serverKey: serverName,
        language: langLabel,
        quality: normalizeQuality(l.quality && l.quality.name),
        score: langTier * 30 + srvRank,
      };
    })
    .filter((c) => !SKIP_SERVERS.has(c.serverKey))
    .sort((a, b) => a.score - b.score);

  const streams = [];
  for (const item of candidates.slice(0, 5)) {
    const resolved = await withTimeout(resolveEmbed(item.url), STREAM_TIMEOUT, null);
    if (!resolved || !resolved.masterUrl) continue;
    const kind = resolved.kind || "hls";
    streams.push(
      buildStream({
        provider: "Mhdflix",
        url: proxyUrl(resolved.masterUrl, resolved.referer, base, resolved.xvs, kind),
        language: item.language,
        quality: item.quality,
        server: item.server,
        kind,
        referer: resolved.referer,
        userAgent: DEFAULT_UA,
      })
    );
    if (streams.length >= 2) break;
  }
  return finalizeStreams(streams);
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

      // Mhdflix suele indexar titulos traducidos al espanol (p.ej. "El origen").
      const titles = [resolved.name];
      for (const lang of ["es-MX", "es-ES"]) {
        const localized = await resolveLocalizedTitle(id, type, lang);
        if (localized && !titles.includes(localized)) titles.push(localized);
      }

      let match = null;
      const normYear = resolved.year ? String(resolved.year).slice(0, 4) : "";
      for (const t of titles) {
        const results = await search(t);
        if (!results.length) continue;
        match = findBestMatch(results, { name: t, year: normYear, type });
        if (!match && results.length === 1 && results[0].type === type && (!normYear || results[0].year === normYear)) {
          match = results[0];
        }
        if (match) break;
      }
      if (!match || !match.id) return [];

      let targetId = match.id;
      const isMovie = type === "movie";
      if (!isMovie) {
        if (season == null || episode == null) return [];
        targetId = await findEpisodeId(match.id, season, episode);
        if (!targetId) return [];
      }

      const links = await fetchJson(
        `${BASE}/api/links?id=${encodeURIComponent(targetId)}&type=${isMovie ? "movie" : "episode"}`
      );
      return resolveLinks(links, base);
    },
    (v) => Array.isArray(v) && v.length > 0
  );

  return { streams };
}

module.exports = { stream, search, findEpisodeId };
