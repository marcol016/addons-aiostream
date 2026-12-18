"use strict";

const { chromium } = require("playwright");
const { DEFAULT_UA } = require("../../common/util");

const PROXY_URL = process.env.VOREK_PROXY_URL || "";
const UA = process.env.USER_AGENT || DEFAULT_UA;
// Optional: set PLAYWRIGHT_CHANNEL (e.g. "chrome") to override Chromium.
// Google Chrome is not available on linux/arm64, so Chromium is the default.
const PLAYWRIGHT_CHANNEL = process.env.PLAYWRIGHT_CHANNEL || undefined;
// El reto PlayGuard de vimeos fija el referer esperado (player.vorek.lat) en el
// pg_context; sin el Referer correcto el reto no resuelve.
const PLAYER_ORIGIN = (process.env.VOREK_PLAYER_URL || "https://player.vorek.lat").replace(/\/+$/, "") + "/";

function proxyOption() {
  try {
    const u = new URL(PROXY_URL);
    const opt = { server: `${u.protocol}//${u.host}` };
    if (u.username) opt.username = decodeURIComponent(u.username);
    if (u.password) opt.password = decodeURIComponent(u.password);
    return opt;
  } catch (_) {
    return undefined;
  }
}

let contextPromise = null;

function getContext() {
  if (!contextPromise) {
    const launchOptions = {
      headless: true,
      proxy: proxyOption(),
      userAgent: UA,
      args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
    };
    if (PLAYWRIGHT_CHANNEL) launchOptions.channel = PLAYWRIGHT_CHANNEL;

    contextPromise = chromium
      .launchPersistentContext("", launchOptions)
      .then((ctx) => {
        ctx.on("close", () => {
          contextPromise = null;
        });
        return ctx;
      })
      .catch((err) => {
        contextPromise = null;
        throw err;
      });
  }
  return contextPromise;
}

// Resuelve el reto PlayGuard de un embed de vimeos.net y devuelve:
// { masterUrl, xvs, referer }. Cierra la pagina al terminar (sin frames vivos).
async function resolveVimeos(embedUrl, { timeoutMs = 45000, signal } = {}) {
  if (signal && signal.aborted) return null;
  const ctx = await getContext();
  if (signal && signal.aborted) return null;
  const page = await ctx.newPage();
  let masterUrl = null;
  let xvs = null;
  let onAbort;

  page.on("popup", (popup) => {
    popup.close().catch(() => {});
  });
  page.on("request", (r) => {
    if (/master\.m3u8/.test(r.url()) && r.method() === "GET" && !masterUrl) {
      masterUrl = r.url();
      xvs = r.headers()["x-xvs-playback"] || null;
    }
  });

  if (signal) {
    onAbort = () => {
      page.close().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    await page
      .goto(embedUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs, referer: PLAYER_ORIGIN })
      .catch(() => {});
    // Espera a que el reto PlayGuard se resuelva y el player pida el master.
    const deadline = Date.now() + timeoutMs;
    while (!masterUrl && Date.now() < deadline && !(signal && signal.aborted)) {
      await page.waitForTimeout(1000);
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    await page.close().catch(() => {});
  }

  if (!masterUrl) return null;
  return {
    masterUrl,
    xvs: xvs || undefined,
    referer: "https://vimeos.net/",
  };
}

async function closeBrowser() {
  try {
    if (contextPromise) {
      const ctx = await contextPromise;
      await ctx.close();
    }
  } catch (_) {
    /* ignore */
  }
  contextPromise = null;
}

// Lanza Chrome en segundo plano para que la primera resolucion no pague el arranque (~2-3 s).
function prewarm() {
  getContext()
    .then(() => {
      // eslint-disable-next-line no-console
      console.log("[vorek] chrome prewarmed");
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.warn("[vorek] prewarm failed:", String(err && err.message));
    });
}

module.exports = { resolveVimeos, closeBrowser, prewarm };
