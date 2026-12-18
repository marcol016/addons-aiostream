"use strict";

const { fetchText, similarity, stripTags, toIsoDate, DEFAULT_UA } = require("../../common/util");
const { customId, parseCustomId, parseSeasonEpisode, isExternalId } = require("../../common/ids");
const { buildStream, finalizeStreams } = require("../../common/ranking");
const { needsProxyForStream } = require("../../common/hls");
const { resolveTitle, resolveMeta, resolveLocalizedTitle, resolveAlternativeTitles } = require("../../common/cinemeta");
const { TTLCache } = require("../../common/cache");
const { buildProxyPath } = require("../../common/proxy");

const BASE = (process.env.ANIMEAV1_URL || "https://animeav1.com").replace(/\/+$/, "");
const UA = process.env.USER_AGENT || DEFAULT_UA;
const CDN = "https://cdn.animeav1.com";
const REQUEST_TIMEOUT = Number(process.env.REQUEST_TIMEOUT_MS || 9000);
const PUBLIC_BASE = (process.env.ANIMEAV1_PUBLIC_URL || "").replace(/\/+$/, "");
const DIRECT_PLAY = process.env.ANIMEAV1_DIRECT_PLAY !== "0";

const cache = new TTLCache(30 * 60 * 1000);

function headers(referer) {
  return {
    "User-Agent": UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    ...(referer ? { Referer: referer } : {}),
  };
}

function proxyUrl(url, referer, base, extHint) {
  const path = buildProxyPath(url, referer, UA, extHint);
  const root = (base || PUBLIC_BASE || "").replace(/\/+$/, "");
  return root ? `${root}${path}` : path;
}

function extractObjectAfter(html, marker) {
  const start = html.indexOf(marker);
  if (start === -1) return null;
  const braceStart = html.indexOf("{", start + marker.length - 1);
  if (braceStart === -1) return null;
  let depth = 0;
  let inStr = false;
  let quote = "";
  for (let i = braceStart; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        inStr = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return html.slice(braceStart, i + 1);
    }
  }
  return null;
}

function parseJsString(raw) {
  if (!raw || raw === "null") return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return raw.replace(/^"|"$/g, "");
  }
}

function parseCatalog(html) {
  const items = [];
  const seen = new Set();
  const re =
    /<a class="absolute inset-0 z-20 grid place-content-center" href="\/media\/([^"]+)"><span class="sr-only">Ver ([\s\S]*?)<\/span>/g;
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    seen.add(slug);
    const windowText = html.slice(Math.max(0, m.index - 1600), m.index);
    const h3Matches = [...windowText.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/g)];
    const titleFromH3 = h3Matches.length ? stripTags(h3Matches[h3Matches.length - 1][1]) : "";
    const title = titleFromH3 || stripTags(m[2]);
    const coverMatch = windowText.match(/covers\/(\d+)\.jpg/g);
    const coverId = coverMatch && coverMatch.length ? coverMatch[coverMatch.length - 1].match(/(\d+)/)[1] : null;
    const catMatch = windowText.match(/text-subs">([^<]+)<\/div>/);
    let category = "";
    if (catMatch) {
      category = stripTags(catMatch[1]);
    }
    const isMovie = /movie|pel[ií]cula/i.test(category);
    items.push({ slug, title, coverId, category, isMovie });
  }
  return items;
}

async function fetchCatalogPage(page, query, isMovie) {
  let url;
  if (query) {
    url = `${BASE}/catalogo?search=${encodeURIComponent(query)}&page=${page}`;
  } else if (isMovie) {
    url = `${BASE}/catalogo?category=pelicula&page=${page}`;
  } else {
    url = `${BASE}/catalogo?page=${page}`;
  }
  const html = await fetchText(url, { headers: headers(BASE) }, REQUEST_TIMEOUT);
  return html;
}

async function catalog({ type, id, extra }) {
  const isMovieCatalog = id === "animeav1-movies" || type === "movie";
  const query = (extra && extra.search) || "";
  const skip = parseInt((extra && extra.skip) || "0", 10) || 0;
  const page = Math.floor(skip / 20) + 1;
  const cacheKey = `catalog:${isMovieCatalog ? "movie" : "series"}:${query}:${page}`;
  return cache.wrap(cacheKey, 30 * 60 * 1000, async () => {
    const html = await fetchCatalogPage(page, query, isMovieCatalog);
    let items = parseCatalog(html);
    items = items.filter((it) => (isMovieCatalog ? it.isMovie : !it.isMovie));
    const metas = items.map((it) => ({
      id: customId("animeav1", isMovieCatalog ? "movie" : "series", it.slug),
      type: isMovieCatalog ? "movie" : "series",
      name: it.title,
      poster: it.coverId ? `${CDN}/covers/${it.coverId}.jpg` : undefined,
      background: it.coverId ? `${CDN}/backdrops/${it.coverId}.jpg` : undefined,
    }));
    return { metas };
  });
}

function parseMedia(html) {
  const obj = extractObjectAfter(html, "media:{");
  if (!obj) return null;
  const idMatch = obj.match(/(?:^|[{,])id:(\d+)/);
  const titleMatch = obj.match(/title:("(?:[^"\\]|\\.)*")/);
  const synopsisMatch = obj.match(/synopsis:("(?:[^"\\]|\\.)*")/);
  const startMatch = obj.match(/startDate:("(?:[^"\\]|\\.)*"|null)/);
  const catMatch = obj.match(/category:\{[^}]*name:("(?:[^"\\]|\\.)*")/);
  const categoryName = catMatch ? parseJsString(catMatch[1]) : "";
  const episodes = [];
  const epsMatch = obj.match(/episodes:\[([\s\S]*?)\]/);
  if (epsMatch) {
    const numRe = /number:(\d+)/g;
    let nm;
    while ((nm = numRe.exec(epsMatch[1]))) episodes.push(parseInt(nm[1], 10));
  }
  if (!episodes.length) {
    const countMatch = obj.match(/episodesCount:(\d+)/);
    if (countMatch) {
      const count = parseInt(countMatch[1], 10);
      for (let i = 1; i <= Math.min(count, 3000); i++) episodes.push(i);
    }
  }
  episodes.sort((a, b) => a - b);
  const mediaId = idMatch ? parseInt(idMatch[1], 10) : null;
  const isMovie = /movie|pel[ií]cula/i.test(categoryName);
  return {
    mediaId,
    title: titleMatch ? parseJsString(titleMatch[1]) : null,
    synopsis: synopsisMatch ? parseJsString(synopsisMatch[1]) : "",
    startDate: startMatch ? parseJsString(startMatch[1]) : null,
    categoryName,
    isMovie,
    episodes,
  };
}

async function fetchMediaPage(slug) {
  return fetchText(`${BASE}/media/${slug}`, { headers: headers(BASE) }, REQUEST_TIMEOUT);
}

async function meta({ type, id }) {
  if (isExternalId(id)) {
    try {
      const resolved = await resolveMeta(type, id);
      if (resolved) return { meta: resolved };
    } catch (_) {
      /* ignore */
    }
    return { meta: null };
  }
  const parsed = parseCustomId(id);
  if (!parsed) return { meta: null };
  const cacheKey = `meta:${parsed.slug}`;
  const media = await cache.wrap(cacheKey, 30 * 60 * 1000, async () => {
    const html = await fetchMediaPage(parsed.slug);
    return parseMedia(html);
  });
  if (!media) return { meta: null };

  const kind = media.isMovie ? "movie" : "series";
  const metaObj = {
    id: customId("animeav1", kind, parsed.slug),
    type: kind,
    name: media.title,
    poster: media.mediaId ? `${CDN}/covers/${media.mediaId}.jpg` : undefined,
    background: media.mediaId ? `${CDN}/backdrops/${media.mediaId}.jpg` : undefined,
    description: media.synopsis || "",
    releaseInfo: (media.startDate || "").slice(0, 4),
  };

  if (kind === "series") {
    const released = toIsoDate(media.startDate) || `${(media.startDate || "1970-01-01").slice(0, 10)}T00:00:00.000Z`;
    metaObj.videos = media.episodes.map((ep) => ({
      id: `${customId("animeav1", "series", parsed.slug)}:1:${ep}`,
      title: `Episodio ${ep}`,
      season: 1,
      episode: ep,
      released,
    }));
  }
  return { meta: metaObj };
}

function parseEmbeds(html) {
  const obj = extractObjectAfter(html, "embeds:{");
  const result = [];
  if (!obj) return result;
  const langRe = /([A-Za-z_]+):\[([\s\S]*?)\]/g;
  let lm;
  while ((lm = langRe.exec(obj))) {
    const lang = lm[1];
    const arr = lm[2];
    const srvRe = /\{server:("(?:[^"\\]|\\.)*"),url:("(?:[^"\\]|\\.)*")\}/g;
    let sm;
    while ((sm = srvRe.exec(arr))) {
      const server = parseJsString(sm[1]);
      const url = parseJsString(sm[2]);
      if (server && url) result.push({ lang, server, url });
    }
  }
  return result;
}

function resolveEmbed(embed) {
  const { url, server } = embed;
  if (!url) return null;
  if (/player\.zilla-networks\.com\/play\//.test(url)) {
    const id = url.split("/play/")[1];
    if (id && id.length === 32) {
      return {
        url: `https://player.zilla-networks.com/m3u8/${id}`,
        kind: "hls",
        referer: "https://player.zilla-networks.com/",
      };
    }
  }
  if (/\.m3u8(\?|$)/i.test(url)) return { url, kind: "hls", referer: BASE + "/" };
  if (/\.mp4(\?|$)/i.test(url)) return { url, kind: "mp4", referer: BASE + "/" };
  // Unsupported embed hosts are skipped to never return non-playable iframes.
  void server;
  return null;
}

async function fetchEpisodeEmbeds(slug, episode) {
  const html = await fetchText(`${BASE}/media/${slug}/${episode}`, { headers: headers(BASE) }, REQUEST_TIMEOUT);
  let embeds = parseEmbeds(html);
  if (!embeds.length) {
    const mediaHtml = await fetchMediaPage(slug);
    embeds = parseEmbeds(mediaHtml);
  }
  return embeds;
}

function languageFromEmbed(lang) {
  const l = String(lang || "").toUpperCase();
  if (l === "LAT" || l === "MX") return "Latino";
  if (l === "SUB" || l === "ENG" || l === "JPN" || l === "RAW") return "Original (Sub Español)";
  if (l === "CAS" || l === "SPA" || l === "ES") return "Castellano";
  return "Original (Sub Español)";
}

async function resolveBySlug({ slug, kind, episode, base }, providerLabel = "AnimeAV1") {
  const ep = kind === "series" ? episode || 1 : 1;
  const cacheKey = `stream:${base || PUBLIC_BASE}:${slug}:${ep}`;
  return cache.wrap(cacheKey, 10 * 60 * 1000, async () => {
    const embeds = await fetchEpisodeEmbeds(slug, ep);
    const streams = [];
    for (const embed of embeds) {
      const resolved = resolveEmbed(embed);
      if (!resolved) continue;
      const kind = resolved.kind || "hls";
      const url = needsProxyForStream(resolved, { directPlay: DIRECT_PLAY })
        ? proxyUrl(resolved.url, resolved.referer, base, kind === "hls" ? "m3u8" : "mp4")
        : resolved.url;
      streams.push(
        buildStream({
          provider: providerLabel,
          url,
          language: languageFromEmbed(embed.lang),
          quality: kind === "mp4" ? "MP4" : "HLS",
          server: embed.server || "Zilla",
          kind,
          referer: resolved.referer,
          userAgent: UA,
        })
      );
    }
    return finalizeStreams(streams);
  });
}

// Extrae el numero de temporada de un item del catalogo (slug + titulo), o 0 si
// no hay marca explicita (se trata como temporada 1 / serie base).
function seasonFromTitle(item) {
  const haystack = `${item.slug} ${item.title}`;
  const m =
    haystack.match(/season[-_\s]*(\d+)/i) ||
    haystack.match(/temporada[-_\s]*(\d+)/i) ||
    haystack.match(/(\d+)(?:st|nd|rd|th)[-_ ]*(?:season|temporada)/i);
  return m ? parseInt(m[1], 10) : 0;
}

// "Season 3 Part 2"/"Temporada 3 Parte 2" son continuaciones con episodios propios
// (no la temporada base), asi que deben puntuar por debajo de la temporada exacta.
function hasPartMarker(item) {
  return /(?:part|parte)[-_ ]*\d+/i.test(`${item.slug} ${item.title}`);
}

async function findBestSlug(title, year, wantMovie, season) {
  const html = await fetchCatalogPage(1, title);
  const items = parseCatalog(html).filter((it) => (wantMovie ? it.isMovie : !it.isMovie));
  if (!items.length) return null;

  const hasSeason = season != null && season >= 1;

  let best = null;
  let bestScore = -1;
  for (const it of items) {
    let score = similarity(it.title, title);
    if (hasSeason) {
      const itSeason = seasonFromTitle(it);
      if (itSeason === season) {
        score += 2; // temporada exacta gana
        if (hasPartMarker(it)) score -= 0.5; // pero "Part 2" pierde ante la base
      } else if (itSeason !== 0 && itSeason !== season) {
        score -= 2; // otra temporada pierde
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  void year;
  if (bestScore >= 0.55) return best;

  // Fallback para animes indexados en romaji (ej. "Attack on Titan" -> "Shingeki no Kyojin"):
  // Verifica en la ficha si el titulo buscado aparece como alias (media.aka). Los candidatos
  // con la temporada solicitada se prueban primero para no devolver la S1 de una S3.
  const normQuery = title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!normQuery) return null;
  const candidates = [...items]
    .sort((a, b) => {
      if (hasSeason) {
        const sa = seasonFromTitle(a) === season ? 0 : 1;
        const sb = seasonFromTitle(b) === season ? 0 : 1;
        if (sa !== sb) return sa - sb;
      }
      const pa = hasPartMarker(a) ? 1 : 0;
      const pb = hasPartMarker(b) ? 1 : 0;
      if (pa !== pb) return pa - pb;
      return a.slug.length - b.slug.length;
    })
    .slice(0, 5);
  for (const it of candidates) {
    try {
      const detail = await fetchText(`${BASE}/media/${it.slug}`, { headers: headers(BASE) }, REQUEST_TIMEOUT);
      const normDetail = detail.toLowerCase().replace(/[^a-z0-9]+/g, " ");
      if (normDetail.includes(normQuery)) return it;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

async function stream({ type, id, base }) {
  if (isExternalId(id)) {
    const { season, episode } = parseSeasonEpisode(id);
    const resolved = await resolveTitle(type, id);
    if (!resolved || !resolved.name) return { streams: [] };
    const titles = [resolved.name];
    for (const lang of ["es-MX", "es-ES"]) {
      const loc = await resolveLocalizedTitle(id, type, lang);
      if (loc && !titles.includes(loc)) titles.push(loc);
    }
    let found = null;
    for (const t of titles) {
      found = await findBestSlug(t, resolved.year, type === "movie", type === "series" ? season : undefined);
      if (found) break;
    }
    if (!found) {
      const alts = await resolveAlternativeTitles(id, type);
      for (const alt of alts.slice(0, 6)) {
        if (titles.includes(alt)) continue;
        found = await findBestSlug(alt, resolved.year, type === "movie", type === "series" ? season : undefined);
        if (found) break;
      }
    }
    if (!found) return { streams: [] };
    const streams = await resolveBySlug(
      { slug: found.slug, kind: type === "movie" ? "movie" : "series", episode: episode || season || 1, base },
      "AnimeAV1"
    );
    return { streams };
  }

  const parsed = parseCustomId(id);
  if (!parsed) return { streams: [] };
  const streams = await resolveBySlug(
    { slug: parsed.slug, kind: parsed.kind, episode: parsed.episode, base },
    "AnimeAV1"
  );
  return { streams };
}

module.exports = { catalog, meta, stream, parseCatalog, parseMedia, parseEmbeds };
