"use strict";

const manifest = {
  id: "com.custom.animeav1",
  version: "1.0.0",
  name: "AnimeAV1",
  description: "Anime y peliculas subtituladas al espanol desde AnimeAV1.com",
  types: ["movie", "series"],
  idPrefixes: ["tt", "tmdb:", "animeav1:"],
  resources: [
    "catalog",
    { name: "meta", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:", "animeav1:"] },
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:", "animeav1:"] },
  ],
  catalogs: [
    {
      type: "series",
      id: "animeav1-series",
      name: "AnimeAV1 - Anime (Sub)",
      extra: [
        { name: "search", isRequired: false },
        { name: "skip", isRequired: false },
        { name: "genre", isRequired: false },
      ],
    },
    {
      type: "movie",
      id: "animeav1-movies",
      name: "AnimeAV1 - Peliculas",
      extra: [
        { name: "search", isRequired: false },
        { name: "skip", isRequired: false },
        { name: "genre", isRequired: false },
      ],
    },
  ],
  behaviorHints: { configurable: false, configurationRequired: false },
};

module.exports = manifest;
