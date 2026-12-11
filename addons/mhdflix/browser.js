"use strict";

const { createBrowserManager } = require("../../common/embeds");

const PROXY_URL =
  process.env.MHDFLIX_PROXY_URL !== undefined
    ? process.env.MHDFLIX_PROXY_URL
    : "";

const manager = createBrowserManager({ proxyUrl: PROXY_URL, name: "mhdflix" });

module.exports = {
  resolveEmbed: manager.resolveEmbed,
  closeBrowser: manager.closeBrowser,
  prewarm: manager.prewarm,
};
