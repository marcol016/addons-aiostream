"use strict";

const { ProxyAgent, fetch: undiciFetch } = require("undici");
const { DEFAULT_UA } = require("../../common/util");

const BASE_REFERER = (process.env.MHDFLIX_URL || "https://ww2.mhdflix.com").replace(/\/+$/, "") + "/";
const PROXY_URL = (
  process.env.MHDFLIX_PROXY_URL !== undefined
    ? process.env.MHDFLIX_PROXY_URL
    : ""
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

async function fetchText(url, { timeoutMs = 15000, headers = {} } = {}) {
  const reqHeaders = {
    "User-Agent": DEFAULT_UA,
    Accept: "application/json, text/html;q=0.9, */*;q=0.8",
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    Referer: BASE_REFERER,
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

async function fetchJson(url, opts = {}) {
  const text = await fetchText(url, opts);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

module.exports = { fetchText, fetchJson };
