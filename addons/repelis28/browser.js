"use strict";

const { createBrowserManager } = require("../../common/embeds");

const PROXY_URL = process.env.REPELIS28_PROXY_URL || "";

const manager = createBrowserManager({ proxyUrl: PROXY_URL, name: "repelis28" });

module.exports = {
  resolveEmbed: manager.resolveEmbed,
  closeBrowser: manager.closeBrowser,
  prewarm: manager.prewarm,
};
