"use strict";

const manifest = require("./manifest");
const scraper = require("./scraper");
const { createAddonServer, startServer } = require("../../common/server");
const { installProcessGuards } = require("../../common/guards");

const PORT = Number(process.env.ANIMEAV1_PORT || process.env.PORT || 3002);

installProcessGuards("animeav1");

const app = createAddonServer({
  manifest,
  handlers: {
    catalog: scraper.catalog,
    meta: scraper.meta,
    stream: scraper.stream,
  },
});

startServer(app, PORT);
