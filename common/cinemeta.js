"use strict";

const { fetchJson, toIsoDate } = require("./util");

const CINEMETA = "https://v3-cinemeta.strem.io";
const TMDB = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p";

function tmdbImage(path, size) {
  return path ? `${TMDB_IMG}/${size}${path}` : undefined;
}

function baseExternalId(id) {
  const s = String(id || "");
  if (/^tt\d+/.test(s)) return s.split(":")[0];
  if (s.startsWith("tmdb:")) return "tmdb:" + s.split(":")[1];
  return s;
}

async function fetchCinemetaMeta(type, id) {
  const t = type === "movie" ? "movie" : "series";
  const url = `${CINEMETA}/meta/${t}/${encodeURIComponent(id)}.json`;
  const data = await fetchJson(url, {}, 8000);
  return data && data.meta ? data.meta : null;
}

async function tmdbLookup(id, type) {
  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) return null;
  const tmdbId = String(id).replace(/^tmdb:/, "");
  const t = type === "movie" ? "movie" : "tv";
  const url = `${TMDB}/${t}/${tmdbId}?api_key=${apiKey}&language=es-ES`;
  const data = await fetchJson(url, {}, 8000);
  if (!data) return null;
  const date = data.release_date || data.first_air_date || "";
  return {
    name: data.title || data.name,
    year: date.slice(0, 4),
    type: t === "movie" ? "movie" : "series",
    poster: tmdbImage(data.poster_path, "w500"),
    background: tmdbImage(data.backdrop_path, "w1280"),
    description: data.overview || "",
    releaseInfo: date.slice(0, 4),
  };
}

async function resolveTitle(type, id) {
  // Returns { name, year, type, meta } for a standard tt/tmdb id
  const base = baseExternalId(id);
  try {
    if (base.startsWith("tt")) {
      const meta = await fetchCinemetaMeta(type, base);
      if (meta) {
        return {
          name: meta.name,
          year: meta.year || (meta.releaseInfo || "").slice(0, 4),
          type: type,
          meta,
        };
      }
    }
  } catch (_) {
    /* ignore */
  }
  try {
    const lookup = await tmdbLookup(base, type);
    if (lookup) return { name: lookup.name, year: lookup.year, type, meta: null };
  } catch (_) {
    /* ignore */
  }
  return null;
}

// Builds a Stremio meta object for an external (tt/tmdb) id, stripping any season/episode suffix.
async function resolveMeta(type, id) {
  const base = baseExternalId(id);
  if (base.startsWith("tt")) {
    try {
      const meta = await fetchCinemetaMeta(type, base);
      if (meta) return cleanMeta(meta);
    } catch (_) {
      /* ignore */
    }
    return null;
  }
  if (base.startsWith("tmdb:")) {
    try {
      const lookup = await tmdbLookup(base, type);
      if (!lookup || !lookup.name) return null;
      return {
        id: base,
        type: lookup.type,
        name: lookup.name,
        poster: lookup.poster,
        background: lookup.background || lookup.poster,
        description: lookup.description || "",
        releaseInfo: lookup.releaseInfo || "",
      };
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

function cleanMeta(meta) {
  if (!meta) return null;
  const out = {
    id: meta.id,
    type: meta.type === "movie" ? "movie" : "series",
    name: meta.name,
    poster: meta.poster,
    background: meta.background || meta.poster,
    description: meta.description || "",
    releaseInfo: meta.releaseInfo || meta.year || "",
  };
  if (Array.isArray(meta.genres) && meta.genres.length) out.genres = meta.genres;
  if (meta.imdbRating) out.imdbRating = meta.imdbRating;
  if (Array.isArray(meta.videos) && meta.videos.length) {
    out.videos = meta.videos
      .filter((v) => v && v.id)
      .map((v) => ({
        id: v.id,
        title: v.title || v.name || "",
        season: Number.isFinite(v.season) ? v.season : undefined,
        episode: Number.isFinite(v.episode) ? v.episode : undefined,
        released: toIsoDate(v.released) || v.released,
        thumbnail: v.thumbnail,
      }));
  }
  return out;
}

// Resolves localized title from TMDB (e.g. es-MX for Latino titles) given an external tt/tmdb id.
async function resolveLocalizedTitle(id, type, language = "es-MX") {
  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) return null;
  try {
    const parts = String(id || "").split(":");
    const head = parts[0];
    let tmdbId;
    if (/^tt\d+$/.test(head)) {
      const findUrl = `${TMDB}/find/${head}?api_key=${apiKey}&external_source=imdb_id`;
      const f = await fetchJson(findUrl, {}, 8000);
      const arr =
        type === "movie"
          ? (f && f.movie_results && f.movie_results.length ? f.movie_results : f && f.tv_results) || []
          : (f && f.tv_results && f.tv_results.length ? f.tv_results : f && f.movie_results) || [];
      if (!arr.length) return null;
      tmdbId = arr[0].id;
    } else if (head === "tmdb" && parts[1]) {
      tmdbId = parts[1];
    } else {
      return null;
    }
    const t = type === "movie" ? "movie" : "tv";
    const url = `${TMDB}/${t}/${tmdbId}?api_key=${apiKey}&language=${encodeURIComponent(language)}`;
    const d = await fetchJson(url, {}, 8000);
    return d ? d.title || d.name || null : null;
  } catch (_) {
    return null;
  }
}

// Fetches Latin-script alternative titles from TMDB (e.g. Romaji "Shingeki no Kyojin" for anime).
async function resolveAlternativeTitles(id, type) {
  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) return [];
  try {
    const parts = String(id || "").split(":");
    const head = parts[0];
    let tmdbId;
    if (/^tt\d+$/.test(head)) {
      const findUrl = `${TMDB}/find/${head}?api_key=${apiKey}&external_source=imdb_id`;
      const f = await fetchJson(findUrl, {}, 8000);
      const arr =
        type === "movie"
          ? (f && f.movie_results && f.movie_results.length ? f.movie_results : f && f.tv_results) || []
          : (f && f.tv_results && f.tv_results.length ? f.tv_results : f && f.movie_results) || [];
      if (!arr.length) return [];
      tmdbId = arr[0].id;
    } else if (head === "tmdb" && parts[1]) {
      tmdbId = parts[1];
    } else {
      return [];
    }
    const t = type === "movie" ? "movie" : "tv";
    const data = await fetchJson(`${TMDB}/${t}/${tmdbId}/alternative_titles?api_key=${apiKey}`, {}, 8000);
    const list = (data && (data.results || data.titles)) || [];
    return list
      .map((x) => x && x.title)
      .filter((t) => t && /^[a-zA-Z0-9\s:'"!?.,\-–]+$/.test(t));
  } catch (_) {
    return [];
  }
}

module.exports = {
  fetchCinemetaMeta,
  tmdbLookup,
  resolveTitle,
  resolveMeta,
  cleanMeta,
  resolveLocalizedTitle,
  resolveAlternativeTitles,
};
