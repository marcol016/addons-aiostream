"use strict";

const express = require("express");
const dns = require("dns").promises;
const { Readable } = require("stream");
const { fetchWithTimeout, DEFAULT_UA } = require("./util");
const {
  normalizeHost,
  buildProxyPath,
  buildProxyUrl,
  analyzePlaylist,
  renderPlaylist,
  rewriteM3u8,
  configFromEnv,
} = require("./hls");
const {
  validateVariantsEnabled,
  validateSegmentsEnabled,
  probeTimeoutMs,
  validateVariants,
  probeSegments,
  cacheGetProbe,
  cacheSetProbe,
  fetchUpstreamWithRetry,
  safeLogTarget,
} = require("./hls-probe");

function logDropped(dropped) {
  if (!dropped.length) return;
  const reasons = {};
  for (const d of dropped) reasons[d.reason] = (reasons[d.reason] || 0) + 1;
  const summary = Object.entries(reasons)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  // eslint-disable-next-line no-console
  console.warn(
    `[proxy] sanitized playlist: dropped=${dropped.length} (${summary}) sample=${safeLogTarget(
      dropped[0].url
    )}`
  );
}

// ---------------- SSRF protection ----------------
function isPrivateIPv4(ip) {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
  const [a, b] = parts;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(ip) {
  const addr = ip.toLowerCase().split("%")[0];
  if (addr === "::1" || addr === "::") return true;
  const mapped = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1]);
  const firstGroup = addr.split(":")[0];
  const head = parseInt(firstGroup || "0", 16);
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  return false;
}

function isPrivateIp(ip) {
  const family = ip.includes(":") ? 6 : 4;
  return family === 6 ? isPrivateIPv6(ip) : isPrivateIPv4(ip);
}

async function assertSafeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    throw new Error("invalid_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("blocked_scheme");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("blocked_host");
  if (/^(localhost|.*\.localhost)$/i.test(host)) throw new Error("blocked_host");

  // Literal IP?
  const isLiteralIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  const isLiteralIpv6 = host.includes(":");
  if (isLiteralIpv4 || isLiteralIpv6) {
    if (isPrivateIp(host)) throw new Error("blocked_private_ip");
    return parsed;
  }

  // Resolve DNS and reject if ANY record points to a private range (DNS rebinding guard).
  const records = await dns.lookup(host, { all: true });
  if (!records.length) throw new Error("dns_failed");
  for (const r of records) {
    if (isPrivateIp(r.address)) throw new Error("blocked_private_ip");
  }
  return parsed;
}

// Vimeos (cinecalidad): anti-hotlink por cabecera x-xvs-playback (NO ligado a IP, verificado).
const VIMEOS_HOST = /(^|\.)vimeos\.(net|zip)$/i;

function isVimeosHost(hostname) {
  return VIMEOS_HOST.test(String(hostname || ""));
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x49, 0x45, 0x4e, 0x44]);

// Some hosts (e.g. vidhide/morencius) prepend a 1x1 PNG header before MPEG-TS
// packets. Returns the byte offset where MPEG-TS (0x47 sync) begins, or 0.
function findTsAfterPng(buf) {
  if (!buf || buf.length < 16 || !buf.subarray(0, 8).equals(PNG_SIG)) return 0;
  const iend = buf.indexOf(PNG_IEND, 8);
  if (iend !== -1 && iend + 8 < buf.length && buf[iend + 8] === 0x47) {
    return iend + 8;
  }
  const limit = Math.min(buf.length - 377, 4096);
  for (let i = 8; i <= limit; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      return i;
    }
  }
  return 0;
}

function proxyRouter() {
  const router = express.Router();

  router.get(["/proxy", "/proxy/:name"], async (req, res) => {
    const target = req.query.url;
    if (!target) return res.status(400).json({ error: "missing url" });

    try {
      await assertSafeUrl(String(target));
    } catch (err) {
      return res.status(403).json({ error: "forbidden_target", reason: String(err && err.message) });
    }

    const referer = req.query.referer || undefined;
    const ua = req.query.ua || DEFAULT_UA;
    const cookie = req.query.cookie || undefined;
    const xvs = req.query.xvs || undefined;
    let vimeos = false;
    try {
      vimeos = isVimeosHost(new URL(String(target)).hostname);
    } catch (_) {
      vimeos = false;
    }

    const headers = {
      "User-Agent": ua,
      Accept: "*/*",
      "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
      "Accept-Encoding": "identity",
    };
    if (cookie) headers.Cookie = cookie;
    if (xvs && vimeos) headers["x-xvs-playback"] = xvs;
    if (referer) {
      headers.Referer = referer;
      try {
        const refOrigin = new URL(referer).origin;
        const targetOrigin = new URL(target).origin;
        headers.Origin = refOrigin;
        headers["Sec-Fetch-Site"] = refOrigin === targetOrigin ? "same-origin" : "cross-site";
      } catch (_) {
        /* ignore */
      }
      headers["Sec-Fetch-Mode"] = "cors";
      headers["Sec-Fetch-Dest"] = "empty";
    }
    if (req.headers.range) headers.Range = req.headers.range;

    // Abort upstream work if the player disconnects (keepalive/abort hygiene).
    const abortController = new AbortController();
    const abort = () => {
      try {
        abortController.abort();
      } catch (_) {
        /* ignore */
      }
    };
    req.once("aborted", abort);
    const onResClose = () => {
      if (!res.writableEnded) abort();
    };
    res.once("close", onResClose);

    try {
      let upstream;
      try {
        upstream = await fetchUpstreamWithRetry(
          target,
          headers,
          Number(process.env.PROXY_TIMEOUT_MS || 20000),
          3,
          abortController.signal
        );
      } catch (err) {
        if (abortController.signal.aborted) return;
        return res.status(502).json({ error: "proxy_failed", message: String(err && err.message) });
      }

      if (!upstream.ok && upstream.status !== 206) {
        // eslint-disable-next-line no-console
        console.warn(`[proxy] upstream ${safeLogTarget(target)} status=${upstream.status}`);
        res.status(upstream.status).end();
        return;
      }

      const finalUrl = upstream.url || target;
      const contentType = upstream.headers.get("content-type") || "";
      const isMediaBinary = /^(video|audio|image)\//i.test(contentType);
      const maybeHls =
        /mpegurl|text\/plain/i.test(contentType) ||
        (!isMediaBinary && (
          /\.(m3u8|txt)(\?|$)/i.test(finalUrl) ||
          /\.(m3u8|txt)(\?|$)/i.test(target) ||
          /\/p\.php/i.test(finalUrl)
        ));

      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "*");

      if (maybeHls) {
        const text = await upstream.text();
        if (text.includes("#EXTM3U")) {
          let originHost = "";
          try {
            originHost = normalizeHost(new URL(finalUrl).hostname);
          } catch (_) {
            originHost = "";
          }
          const config = configFromEnv(originHost);
          const analysis = analyzePlaylist(text, finalUrl, { ...config, inheritQuery: vimeos });
          logDropped(analysis.dropped);

          const ctx = { referer, ua, cookie, xvs };

          if (analysis.isMaster) {
            let variantAllow = null;
            if (validateVariantsEnabled() && analysis.variants.length) {
              variantAllow = await validateVariants(
                analysis.variants,
                headers,
                config,
                abortController.signal
              );
              if (variantAllow.size === 0) {
                // eslint-disable-next-line no-console
                console.warn(
                  `[proxy] no viable variant for ${safeLogTarget(finalUrl)} (variants=${analysis.variants.length})`
                );
                res.status(502).json({ error: "hls_no_viable_variant" });
                return;
              }
            }
            const body = renderPlaylist(analysis, ctx, variantAllow ? { variantAllow } : {});
            res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
            res.status(upstream.status === 206 ? 206 : 200).send(body);
            return;
          }

          // Media playlist: must contain at least one non-blocked segment.
          if (!analysis.segments.length) {
            // eslint-disable-next-line no-console
            console.warn(`[proxy] empty media playlist for ${safeLogTarget(finalUrl)}`);
            res.status(502).json({ error: "hls_no_segments" });
            return;
          }
          if (validateSegmentsEnabled()) {
            const cached = cacheGetProbe(finalUrl);
            let ok = cached;
            if (ok === undefined) {
              ok = await probeSegments(
                analysis.segments,
                headers,
                probeTimeoutMs(),
                abortController.signal
              );
              if (!abortController.signal.aborted) cacheSetProbe(finalUrl, ok);
            }
            if (!ok) {
              // eslint-disable-next-line no-console
              console.warn(`[proxy] broken media playlist for ${safeLogTarget(finalUrl)}`);
              res.status(502).json({ error: "hls_broken_segments" });
              return;
            }
          }
          const body = renderPlaylist(analysis, ctx);
          res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
          res.status(upstream.status === 206 ? 206 : 200).send(body);
          return;
        }
        res.setHeader("Content-Type", contentType || "text/plain; charset=utf-8");
        res.status(upstream.status === 206 ? 206 : 200).send(text);
        return;
      }

      if (!upstream.body) {
        res.status(upstream.status);
        res.setHeader("Content-Type", contentType || "application/octet-stream");
        res.end();
        return;
      }

      const len = upstream.headers.get("content-length");
      const cr = upstream.headers.get("content-range");

      // Strip fake PNG wrapper from disguised MPEG-TS segments without buffering.
      const rangeHeader = String(req.headers.range || "").trim();
      const canStripPng = !rangeHeader || /^bytes=0-$/i.test(rangeHeader);
      if (canStripPng && /\.ts$/i.test(req.params.name || "")) {
        const reader = upstream.body.getReader();
        let closed = false;
        res.on("close", () => {
          closed = true;
          reader.cancel().catch(() => {});
        });

        const chunks = [];
        let total = 0;
        while (total < 1024) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            chunks.push(Buffer.from(value));
            total += value.length;
          }
        }
        const head = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        const offset = findTsAfterPng(head);

        // PNG-only "ad" placeholders (~70 bytes, no MPEG-TS payload) make ffmpeg
        // fail with png_pipe/Invalid data. Reply with an empty TS to skip them.
        const isPngAd =
          offset === 0 &&
          head.length >= PNG_SIG.length &&
          head.subarray(0, PNG_SIG.length).equals(PNG_SIG);
        if (isPngAd) {
          try {
            await reader.cancel();
          } catch (_) {
            /* ignore */
          }
          res.status(200);
          res.setHeader("Content-Type", "video/mp2t");
          res.setHeader("Content-Length", "0");
          res.end();
          return;
        }

        res.status(upstream.status);
        res.setHeader("Content-Type", offset > 0 ? "video/mp2t" : (contentType || "application/octet-stream"));
        if (len) {
          const adj = Number(len) - offset;
          if (Number.isFinite(adj) && adj >= 0) res.setHeader("Content-Length", String(adj));
        }
        if (cr) res.setHeader("Content-Range", cr);
        res.setHeader("Accept-Ranges", "bytes");

        const payload = offset > 0 ? head.subarray(offset) : head;
        if (payload.length && !closed) res.write(payload);

        const rest = Readable.from((async function* () {
          while (!closed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.length) yield value;
          }
        })());
        rest.on("error", () => {
          try {
            res.destroy();
          } catch (_) {
            /* ignore */
          }
        });
        rest.pipe(res);
        return;
      }

      // Binary (MP4/segments/etc.): stream straight through, never buffer in RAM.
      res.status(upstream.status);
      res.setHeader("Content-Type", contentType || "application/octet-stream");
      if (len) res.setHeader("Content-Length", len);
      if (cr) res.setHeader("Content-Range", cr);
      res.setHeader("Accept-Ranges", "bytes");

      const nodeStream = Readable.fromWeb(upstream.body);
      // Cancel upstream if the client disconnects mid-transfer.
      res.on("close", () => {
        try {
          nodeStream.destroy();
        } catch (_) {
          /* ignore */
        }
      });
      nodeStream.on("error", () => {
        try {
          res.destroy();
        } catch (_) {
          /* ignore */
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      if (abortController.signal.aborted) return;
      if (!res.headersSent) {
        res.status(502).json({ error: "proxy_failed", message: String(err && err.message) });
      } else {
        try {
          res.destroy();
        } catch (_) {
          /* ignore */
        }
      }
    } finally {
      req.removeListener("aborted", abort);
      res.removeListener("close", onResClose);
    }
  });

  return router;
}

module.exports = {
  proxyRouter,
  buildProxyUrl,
  buildProxyPath,
  rewriteM3u8,
  assertSafeUrl,
  isPrivateIp,
  // exported for tests / reuse
  findTsAfterPng,
};
