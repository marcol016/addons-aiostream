"use strict";

const { ProxyAgent, fetch: undiciFetch } = require("undici");
const { DEFAULT_UA } = require("../../common/util");

// Proxy HTTP de salida para cinecalidad (Cloudflare). Configurable por env.
const PROXY_URL = (
  process.env.CINECALIDAD_PROXY_URL ||
  ""
).replace(/\/+$/, "");

let _agent;
function agent() {
  if (_agent !== undefined) return _agent;
  _agent = null;
  if (!PROXY_URL) return _agent;
  try {
    // undici ProxyAgent acepta la URL completa con credenciales user:pass@host:port.
    _agent = new ProxyAgent(PROXY_URL);
  } catch (_) {
    /* proxy no valido: fetch directo */
  }
  return _agent;
}

async function fetchHtml(url, { timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await undiciFetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": DEFAULT_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
      },
      dispatcher: agent() || undefined,
      signal: controller.signal,
    });
    if (!res.ok) return "";
    return await res.text();
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { fetchHtml, PROXY_URL };
