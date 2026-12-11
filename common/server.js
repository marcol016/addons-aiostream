"use strict";

const express = require("express");
const { proxyRouter } = require("./proxy");
const { withTimeout } = require("./util");

function parseExtra(req) {
  const extra = {};
  if (req.params && req.params.extra) {
    for (const pair of String(req.params.extra).split("&")) {
      const idx = pair.indexOf("=");
      if (idx === -1) {
        if (pair) extra[decodeURIComponent(pair)] = "true";
      } else {
        extra[decodeURIComponent(pair.slice(0, idx))] = decodeURIComponent(pair.slice(idx + 1));
      }
    }
  }
  for (const [k, v] of Object.entries(req.query || {})) {
    if (k === "id" || k === "type") continue;
    extra[k] = Array.isArray(v) ? v[v.length - 1] : v;
  }
  return extra;
}

function requestBase(req) {
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
  const host = req.headers["x-forwarded-host"] || req.get("host");
  return host ? `${String(proto).split(",")[0].trim()}://${String(host).split(",")[0].trim()}` : "";
}

function createAddonServer({ manifest, handlers, defaultTimeoutMs = 9000 }) {
  const app = express();
  app.disable("x-powered-by");

  app.use((req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    next();
  });

  const sendJson = (res, body) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.status(200).send(JSON.stringify(body));
  };

  app.use(proxyRouter());

  app.get("/", (_req, res) => {
    res.redirect("/manifest.json");
  });

  app.get("/health", (_req, res) => {
    sendJson(res, { status: "ok", service: manifest.id, time: new Date().toISOString() });
  });

  app.get("/manifest.json", (_req, res) => {
    sendJson(res, manifest);
  });

  app.get(["/catalog/:type/:id.json", "/catalog/:type/:id/:extra.json"], async (req, res) => {
    const fallback = { metas: [] };
    try {
      const extra = parseExtra(req);
      const result = await withTimeout(
        handlers.catalog({ type: req.params.type, id: req.params.id, extra, base: requestBase(req) }),
        defaultTimeoutMs + 2000,
        fallback
      );
      sendJson(res, result || fallback);
    } catch (_err) {
      sendJson(res, fallback);
    }
  });

  app.get("/meta/:type/:id.json", async (req, res) => {
    const fallback = { meta: null };
    try {
      const result = await withTimeout(
        handlers.meta({ type: req.params.type, id: req.params.id, base: requestBase(req) }),
        defaultTimeoutMs + 2000,
        fallback
      );
      sendJson(res, result || fallback);
    } catch (_err) {
      sendJson(res, fallback);
    }
  });

  app.get("/stream/:type/:id.json", async (req, res) => {
    const fallback = { streams: [] };
    try {
      const result = await withTimeout(
        handlers.stream({ type: req.params.type, id: req.params.id, base: requestBase(req) }),
        defaultTimeoutMs + 3000,
        fallback
      );
      sendJson(res, result || fallback);
    } catch (_err) {
      sendJson(res, fallback);
    }
  });

  app.use((_req, res) => res.status(404).json({ error: "not_found" }));

  return app;
}

function startServer(app, port) {
  const server = app.listen(port, "0.0.0.0", () => {
    // eslint-disable-next-line no-console
    console.log(`[addon] listening on 0.0.0.0:${port}`);
  });
  return server;
}

module.exports = { createAddonServer, startServer };
