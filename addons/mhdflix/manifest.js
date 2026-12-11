"use strict";

const manifest = {
  id: "com.custom.mhdflix",
  version: "1.0.0",
  name: "Mhdflix",
  description: "Peliculas, series y anime en espanol latino desde Mhdflix (metadatos por TMDb)",
  types: ["movie", "series"],
  idPrefixes: ["tt", "tmdb:"],
  resources: [
    { name: "stream", types: ["movie", "series"], idPrefixes: ["tt", "tmdb:"] },
  ],
  behaviorHints: { configurable: false, configurationRequired: false },
};

module.exports = manifest;
