"use strict";

const manifest = {
  id: "com.custom.cinecalidad",
  version: "1.0.0",
  name: "Cinecalidad",
  description: "Peliculas y series en espanol latino desde Cinecalidad (metadatos por TMDb)",
  types: ["movie", "series"],
  idPrefixes: ["tt", "tmdb:"],
  resources: [
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] },
  ],
  behaviorHints: { configurable: false, configurationRequired: false },
};

module.exports = manifest;
