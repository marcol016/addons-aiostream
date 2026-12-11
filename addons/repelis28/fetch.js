"use strict";

const { ProxyAgent, fetch: undiciFetch } = require("undici");
const { DEFAULT_UA } = require("../../common/util");

const PROXY_URL = (
  process.env.REPELIS28_PROXY_URL ||
  ""
).replace(/\/+$/, "");

let _agent;
function agent() {
  if (_agent !== undefined) return _agent;
  _agent = null;
  if (!PROXY_URL) return _agent;
  try {
    _agent = new ProxyAgent(PROXY_URL);
  } catch (_) {
    /* proxy no valido */
  }
  return _agent;
}

async function fetchRaw(url, { timeoutMs = 15000, headers = {} } = {}) {
  const reqHeaders = {
    "User-Agent": DEFAULT_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    ...headers,
  };
  for (const disp of [undefined, agent()]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await undiciFetch(url, {
        method: "GET",
        redirect: "follow",
        headers: reqHeaders,
        dispatcher: disp,
        signal: controller.signal,
      });
      if (res.ok) return await res.text();
    } catch (_) {
      /* fallback to proxy */
    } finally {
      clearTimeout(timer);
    }
    if (!agent()) break;
  }
  return "";
}

async function fetchHtml(url, opts) {
  return fetchRaw(url, opts);
}

async function fetchJson(url, opts = {}) {
  const text = await fetchRaw(url, {
    ...opts,
    headers: { Accept: "application/json", ...(opts.headers || {}) },
  });
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

module.exports = { fetchHtml, fetchJson };
