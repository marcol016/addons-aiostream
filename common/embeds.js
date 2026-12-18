"use strict";

const { chromium } = require("playwright");
const { ProxyAgent, fetch: undiciFetch } = require("undici");
const { DEFAULT_UA } = require("./util");

const MAX_CONCURRENT_PAGES = Number(process.env.MAX_CONCURRENT_PAGES || 2);
const PAGE_ACQUIRE_TIMEOUT_MS = Number(process.env.PAGE_ACQUIRE_TIMEOUT_MS || 20000);
// Optional: set PLAYWRIGHT_CHANNEL (e.g. "chrome") to override Chromium.
// Google Chrome is not available on linux/arm64, so Chromium is the default.
const PLAYWRIGHT_CHANNEL = process.env.PLAYWRIGHT_CHANNEL || undefined;
const AD_HOST_RE = /doubleclick|googlesyndication|google-analytics|tiktokcdn|adservice|analytics/i;
const MEDIA_URL_RE = /(?:master|playlist|index[^/]*)\.(?:m3u8|txt)(\?|$)|\.mp4(\?|$)/i;

function parseProxyOption(proxyUrl) {
  if (!proxyUrl) return undefined;
  try {
    const u = new URL(proxyUrl);
    const opt = { server: `${u.protocol}//${u.host}` };
    if (u.username) opt.username = decodeURIComponent(u.username);
    if (u.password) opt.password = decodeURIComponent(u.password);
    return opt;
  } catch (_) {
    return undefined;
  }
}

function makeProxyAgent(proxyUrl) {
  if (!proxyUrl) return undefined;
  try {
    return new ProxyAgent(proxyUrl.replace(/\/+$/, ""));
  } catch (_) {
    return undefined;
  }
}

function safeOriginReferer(url, fallback) {
  try {
    return new URL(url).origin + "/";
  } catch (_) {
    return fallback;
  }
}

// Fast HTTP resolver for Vidara embeds (vidara.to/e/<code> -> redirected host /api/stream).
async function resolveVidara(embedUrl, proxyUrl, timeoutMs = 12000, signal) {
  if (signal && signal.aborted) return null;
  let u;
  try {
    u = new URL(embedUrl);
  } catch (_) {
    return null;
  }
  if (!/(^|\.)vidara\.(to|so|sx)$/i.test(u.hostname)) return null;
  const codeMatch = u.pathname.match(/\/(?:e|v)\/([a-z0-9_-]+)/i);
  if (!codeMatch) return null;
  const filecode = codeMatch[1];

  const dispatcher = makeProxyAgent(proxyUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let onAbort;
  if (signal) {
    onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const pageRes = await undiciFetch(embedUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": DEFAULT_UA },
      dispatcher,
      signal: controller.signal,
    });
    const finalOrigin = new URL(pageRes.url || embedUrl).origin;
    const apiRes = await undiciFetch(`${finalOrigin}/api/stream`, {
      method: "POST",
      headers: {
        "User-Agent": DEFAULT_UA,
        "Content-Type": "application/json",
        Referer: pageRes.url || embedUrl,
        Origin: finalOrigin,
      },
      body: JSON.stringify({ filecode }),
      dispatcher,
      signal: controller.signal,
    });
    if (!apiRes.ok) return null;
    const data = await apiRes.json();
    if (!data || !data.streaming_url) return null;
    return {
      masterUrl: data.streaming_url,
      referer: `${finalOrigin}/`,
      kind: /\.mp4(\?|$)/i.test(data.streaming_url) ? "mp4" : "hls",
    };
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function createBrowserManager({ proxyUrl = "", name = "addon" } = {}) {
  let contextPromise = null;
  let activePages = 0;
  const waiters = [];

  function acquireSlot() {
    if (activePages < MAX_CONCURRENT_PAGES) {
      activePages++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`[${name}] page acquire timeout`));
      }, PAGE_ACQUIRE_TIMEOUT_MS);
      const entry = {
        resolve: () => {
          clearTimeout(timer);
          activePages++;
          resolve();
        },
      };
      waiters.push(entry);
    });
  }

  function releaseSlot() {
    activePages = Math.max(0, activePages - 1);
    const next = waiters.shift();
    if (next) next.resolve();
  }

  function getContext() {
    if (!contextPromise) {
      const launchOptions = {
        headless: true,
        proxy: parseProxyOption(proxyUrl),
        userAgent: DEFAULT_UA,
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

  async function resolveEmbed(embedUrl, { timeoutMs = 45000, signal } = {}) {
    if (signal && signal.aborted) return null;
    // Try fast HTTP Vidara resolver first when applicable.
    const vidara = await resolveVidara(embedUrl, proxyUrl, 12000, signal);
    if (vidara && vidara.masterUrl) return vidara;
    if (signal && signal.aborted) return null;

    await acquireSlot();
    let page;
    let onAbort;
    let masterUrl = null;
    let xvs = null;
    let capturedReferer = null;
    let kind = "hls";

    try {
      if (signal && signal.aborted) return null;
      const ctx = await getContext();
      page = await ctx.newPage();
      if (signal) {
        onAbort = () => {
          page.close().catch(() => {});
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      // Embeds often open ad pop-unders via window.open. Close them immediately so they
      // don't accumulate across episodes in the shared persistent browser context.
      page.on("popup", (popup) => {
        popup.close().catch(() => {});
      });

      const recordHit = (url, headers, contentType) => {
        if (masterUrl || !url || AD_HOST_RE.test(url)) return;
        const isM3u8Ct = /mpegurl/i.test(contentType || "");
        if (!isM3u8Ct && !MEDIA_URL_RE.test(url)) return;
        masterUrl = url;
        xvs = (headers && headers["x-xvs-playback"]) || null;
        capturedReferer = (headers && headers.referer) || null;
        kind = !isM3u8Ct && /\.mp4(\?|$)/i.test(url) ? "mp4" : "hls";
      };

      page.on("request", (r) => {
        if (r.method() === "GET") recordHit(r.url(), r.headers(), "");
      });
      page.on("response", (r) => {
        if (r.status() >= 200 && r.status() < 400) {
          recordHit(r.url(), r.request().headers(), r.headers()["content-type"] || "");
        }
      });

      await page.goto(embedUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch(() => {});

      const deadline = Date.now() + timeoutMs;
      let nextClickAt = Date.now() + 1200;
      while (!masterUrl && Date.now() < deadline && !(signal && signal.aborted)) {
        await page.waitForTimeout(400);
        if (masterUrl) break;
        // Check JWPlayer / <video> for players using preload="none" (e.g. nupload)
        const domUrl = await page
          .evaluate(() => {
            try {
              if (typeof window.jwplayer === "function") {
                const pl = window.jwplayer().getPlaylist();
                const src = pl && pl[0] && pl[0].sources && pl[0].sources[0] && pl[0].sources[0].file;
                if (src) return src;
              }
            } catch (_) {
              /* ignore */
            }
            const k = document.querySelector("#kahs");
            if (k) k.remove();
            const v = document.querySelector("video");
            const vs = v && (v.currentSrc || v.src || (v.querySelector("source") && v.querySelector("source").src));
            if (vs && /^https?:/i.test(vs)) return vs;
            return null;
          })
          .catch(() => null);
        if (domUrl && /^https?:/i.test(domUrl)) {
          masterUrl = domUrl;
          capturedReferer = safeOriginReferer(page.url(), null);
          kind = /\.mp4(\?|$)/i.test(domUrl) ? "mp4" : "hls";
          break;
        }
        if (Date.now() >= nextClickAt) {
          nextClickAt = Date.now() + 1200;
          const playButton = page.locator("button").filter({ hasText: /^play video$/i }).first();
          const clickedButton = await playButton
            .click({ timeout: 500 })
            .then(() => true)
            .catch(() => false);
          if (!clickedButton) {
            await page.mouse.click(640, 360).catch(() => {});
          }
        }
      }

      const finalPageUrl = page.url();
      if (!masterUrl) return null;
      return {
        masterUrl,
        xvs: xvs || undefined,
        referer: capturedReferer || safeOriginReferer(finalPageUrl, safeOriginReferer(embedUrl, undefined)),
        kind,
      };
    } catch (_) {
      return null;
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (page) await page.close().catch(() => {});
      releaseSlot();
    }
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

  function prewarm() {
    getContext()
      .then(() => {
        // eslint-disable-next-line no-console
        console.log(`[${name}] chrome prewarmed`);
      })
      .catch((err) => {
        // eslint-disable-next-line no-console
        console.warn(`[${name}] prewarm failed:`, String(err && err.message));
      });
  }

  return { resolveEmbed, closeBrowser, prewarm };
}

module.exports = { createBrowserManager, resolveVidara };
