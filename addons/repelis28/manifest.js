"use strict";

const manifest = {
  id: "com.custom.repelis28",
  version: "1.0.0",
  name: "Repelis28",
  description: "Peliculas y series en espanol latino desde Repelis28 (metadatos por TMDb)",
  types: ["movie", "series"],
  idPrefixes: ["tt", "tmdb:"],
  resources: [
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] },
  ],
  behaviorHints: { configurable: false, configurationRequired: false },
};

module.exports = manifest;
