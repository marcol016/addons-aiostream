"use strict";

const { DEFAULT_UA, stripTags, similarity, withTimeout, fetchJson } = require("../../common/util");
const { isExternalId, parseSeasonEpisode } = require("../../common/ids");
const { resolveTitle } = require("../../common/cinemeta");
const { buildStream, finalizeStreams } = require("../../common/ranking");
const { buildProxyPath } = require("../../common/proxy");
const { TTLCache } = require("../../common/cache");
const { fetchHtml } = require("./fetch");
const { resolveVimeos } = require("./browser");

const BASE = (process.env.CINECALIDAD_URL || "https://www.cinecalidad.am").replace(/\/+$/, "");
const PUBLIC_BASE = (process.env.CINECALIDAD_PUBLIC_URL || "").replace(/\/+$/, "");
const STREAM_TIMEOUT = Number(process.env.STREAM_TIMEOUT_MS || 60000);
// El token PlayGuard expira (e=10800 ~3h). Cache < 1h para no servir tokens vencidos.
const STREAM_TTL = Number(process.env.CACHE_TTL_STREAM_MS || 45 * 60 * 1000);

const cache = new TTLCache(45 * 60 * 1000, 2000);

function proxyUrl(url, referer, base, xvs) {
  const path = buildProxyPath(url, referer, DEFAULT_UA, "m3u8", undefined, xvs);
  const root = (base || PUBLIC_BASE || "").replace(/\/+$/, "");
  return root ? `${root}${path}` : path;
}

// ---------------- Search / hoster extraction ----------------
function parseSearchResults(html) {
  const out = [];
  const re = /<a href="(https:\/\/www\.cinecalidad\.am\/ver-(?:pelicula|serie)\/[^"]+)"[^>]*>\s*<div class="home_post_content">\s*<div class="in_title">([^<]+)<\/div>[\s\S]*?<p>(\d{4})<\/p>/g;
  let m;
  while ((m = re.exec(html))) {
    out.push({
      url: m[1],
      title: stripTags(m[2]).trim(),
      year: m[3],
      type: m[1].includes("/ver-serie/") ? "series" : "movie",
    });
  }
  return out;
}

async function search(title) {
  const url = `${BASE}/?s=${encodeURIComponent(title)}`;
  const html = await fetchHtml(url);
  if (!html) return [];
  return parseSearchResults(html);
}

// Titulo en espanol desde TMDb (para matchear titulos traducidos, p.ej. "El hombre araña").
// Requiere TMDB_API_KEY. Convierte tt -> tmdb via la API /find.
async function spanishTitle(id, type) {
  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) return null;
  try {
    const parts = String(id).split(":");
    const head = parts[0];
    let tmdbId;
    if (/^tt\d+$/.test(head)) {
      const findUrl = `https://api.themoviedb.org/3/find/${head}?api_key=${apiKey}&external_source=imdb_id`;
      const f = await fetchJson(findUrl, {}, 8000);
      const arr = (f && (f.movie_results || f.tv_results)) || [];
      if (!arr.length) return null;
      tmdbId = arr[0].id;
    } else if (head === "tmdb" && parts[1]) {
      tmdbId = parts[1];
    } else {
      return null;
    }
    const t = type === "movie" ? "movie" : "tv";
    // es-MX (latino) coincide con los titulos localizados de cinecalidad
    // (p.ej. "El hombre araña"), mientras es-ES a menudo mantiene el original.
    const url = `https://api.themoviedb.org/3/${t}/${tmdbId}?api_key=${apiKey}&language=es-MX`;
    const d = await fetchJson(url, {}, 8000);
    return d ? d.title || d.name || null : null;
  } catch (_) {
    return null;
  }
}

function findBestMatch(results, { name, year, type }) {
  if (!results.length) return null;
  const wantMovie = type === "movie";
  const filtered = results.filter((r) => (wantMovie ? r.type === "movie" : r.type === "series"));
  const pool = filtered.length ? filtered : results;

  const pick = (list, threshold) => {
    let best = null;
    let bestScore = -1;
    for (const r of list) {
      let score = similarity(r.title, name);
      if (year && r.year && String(r.year) === String(year)) score += 0.3;
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    return bestScore >= threshold ? best : null;
  };

  if (year) {
    // Preferir coincidencia exacta de año.
    const yearPool = pool.filter((r) => r.year && String(r.year) === String(year));
    if (yearPool.length) return pick(yearPool, 0.2);
    // Sin coincidencia de año: solo aceptar título casi exacto (evita película equivocada).
    return pick(pool, 0.85);
  }
  return pick(pool, 0.25);
}

function extractEmbed(html) {
  // Prioriza vimeos.net (audio latino); fallback videoapp.zip.
  const vimeos = html.match(/https:\/\/vimeos\.net\/embed-[a-z0-9]+\.html/i);
  if (vimeos) return vimeos[0];
  const videoapp = html.match(/https:\/\/videoapp\.zip\/[^"'\s<>]+/i);
  if (videoapp) return videoapp[0];
  return null;
}

async function resolveBySlug({ slug, type, base }, providerLabel = "Cinecalidad") {
  const cacheKey = `stream:${type}:${slug}`;
  return cache.wrap(
    cacheKey,
    STREAM_TTL,
    async () => {
      const detailUrl = `${BASE}/ver-${type === "movie" ? "pelicula" : "serie"}/${slug}/`;
      const html = await fetchHtml(detailUrl);
      if (!html) return [];

      const embedUrl = extractEmbed(html);
      if (!embedUrl) return [];

      const resolved = await withTimeout(resolveVimeos(embedUrl), STREAM_TIMEOUT, null);
      if (!resolved || !resolved.masterUrl) return [];

      const stream = buildStream({
        provider: providerLabel,
        url: proxyUrl(resolved.masterUrl, resolved.referer, base, resolved.xvs),
        language: "Latino",
        quality: "HLS",
        server: "Vimeos",
        kind: "hls",
        referer: resolved.referer,
        userAgent: DEFAULT_UA,
      });
      return finalizeStreams([stream]);
    },
    (v) => Array.isArray(v) && v.length > 0
  );
}

async function stream({ type, id, base }) {
  if (!isExternalId(id)) return { streams: [] };
  const { season, episode } = parseSeasonEpisode(id);
  const resolved = await resolveTitle(type, id);
  if (!resolved || !resolved.name) return { streams: [] };

  // Busca con el titulo en ingles y, si no matchea, con el titulo en espanol.
  const titles = [resolved.name];
  const es = await spanishTitle(id, type);
  if (es && es !== resolved.name) titles.push(es);

  let match = null;
  for (const t of titles) {
    const results = await search(t);
    if (!results.length) continue;
    match = findBestMatch(results, { name: t, year: resolved.year, type });
    if (match) break;
  }
  if (!match) return { streams: [] };

  const slug = match.url.split("/").filter(Boolean).pop();
  const streams = await resolveBySlug({ slug, type, base }, "Cinecalidad");
  return { streams };
}

module.exports = { stream, search, parseSearchResults, findBestMatch, extractEmbed };
