"use strict";

const manifest = {
  id: "com.custom.vorek",
  version: "1.0.0",
  name: "Vorek",
  description: "Peliculas, series, novelas y anime en espanol latino desde Vorek (metadatos por TMDb)",
  types: ["movie", "series"],
  idPrefixes: ["tt", "tmdb:"],
  resources: [
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] },
  ],
  behaviorHints: { configurable: false, configurationRequired: false },
};

module.exports = manifest;
