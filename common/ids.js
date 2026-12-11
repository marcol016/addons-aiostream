"use strict";

function isExternalId(id) {
  return /^tt\d+/.test(id) || id.startsWith("tmdb:");
}

function baseId(id) {
  // tt123:1:1 -> tt123 ; tmdb:123:1:1 -> tmdb:123
  const parts = String(id || "").split(":");
  if (/^tt\d+$/.test(parts[0])) return parts[0];
  if (parts[0] === "tmdb") return `${parts[0]}:${parts[1]}`;
  return String(id);
}

function parseSeasonEpisode(id) {
  const parts = String(id || "").split(":");
  // External: tt123:1:1 or tmdb:123:1:1. Se descarta el segmento del id
  // (parts[0] para tt, parts[1] para tmdb) para no confundir un id de pelicula
  // como "tmdb:123" con un episodio.
  let tail = null;
  if (/^tt\d+$/.test(parts[0])) tail = parts.slice(1);
  else if (parts[0] === "tmdb" && /^\d+$/.test(parts[1] || "")) tail = parts.slice(2);
  if (!tail) return { season: undefined, episode: undefined };
  const nums = tail.filter((p) => /^\d+$/.test(p));
  const season = nums.length >= 2 ? parseInt(nums[nums.length - 2], 10) : undefined;
  const episode = nums.length >= 1 ? parseInt(nums[nums.length - 1], 10) : undefined;
  return { season, episode };
}

function customId(provider, kind, slug) {
  return `${provider}:${kind === "movie" ? "m" : "s"}:${slug}`;
}

function parseCustomId(id) {
  const parts = String(id || "").split(":");
  if (parts.length < 3) return null;
  const [provider, kind, ...rest] = parts;
  // Last two numeric segments (if present) are season/episode
  let season;
  let episode;
  let slugParts = rest.slice();
  if (slugParts.length >= 2 && /^\d+$/.test(slugParts[slugParts.length - 1]) && /^\d+$/.test(slugParts[slugParts.length - 2])) {
    episode = parseInt(slugParts.pop(), 10);
    season = parseInt(slugParts.pop(), 10);
  }
  return {
    provider,
    kind: kind === "m" ? "movie" : "series",
    slug: slugParts.join(":"),
    season,
    episode,
  };
}

function normalizeType(type) {
  if (type === "movie") return "movie";
  return "series";
}

module.exports = {
  isExternalId,
  baseId,
  parseSeasonEpisode,
  customId,
  parseCustomId,
  normalizeType,
};
