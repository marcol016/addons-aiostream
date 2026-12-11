"use strict";

const manifest = require("./manifest");
const scraper = require("./scraper");
const { createAddonServer, startServer } = require("../../common/server");
const { installProcessGuards } = require("../../common/guards");
const { closeBrowser, prewarm } = require("./browser");

const PORT = Number(process.env.CINECALIDAD_PORT || process.env.PORT || 3003);

installProcessGuards("cinecalidad");

const app = createAddonServer({
  manifest,
  handlers: {
    catalog: async () => ({ metas: [] }),
    meta: async () => ({ meta: null }),
    stream: scraper.stream,
  },
  defaultTimeoutMs: 60000,
});

startServer(app, PORT);

// Lanza Chrome en segundo plano para reducir la latencia del primer stream.
prewarm();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await closeBrowser();
    process.exit(0);
  });
}
