"use strict";

const manifest = require("./manifest");
const scraper = require("./scraper");
const { createAddonServer, startServer } = require("../../common/server");
const { installProcessGuards } = require("../../common/guards");
const { closeBrowser, prewarm } = require("./browser");

const PORT = Number(process.env.REPELIS28_PORT || process.env.PORT || 3004);

installProcessGuards("repelis28");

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

prewarm();

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await closeBrowser();
    process.exit(0);
  });
}
