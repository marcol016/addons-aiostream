"use strict";

const { ProxyAgent, fetch: undiciFetch } = require("undici");
const { DEFAULT_UA } = require("../../common/util");

const BASE = (process.env.VOREK_URL || "https://vorek.lat").replace(/\/+$/, "");
const PLAYER_BASE = (process.env.VOREK_PLAYER_URL || "https://player.vorek.lat").replace(/\/+$/, "");
const REFERER = `${BASE}/`;
const PROXY_URL = (
  process.env.VOREK_PROXY_URL !== undefined
    ? process.env.VOREK_PROXY_URL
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

async function fetchText(url, { timeoutMs = 15000, headers = {}, referer = REFERER } = {}) {
  const reqHeaders = {
    "User-Agent": DEFAULT_UA,
    Accept: "application/json, text/html;q=0.9, */*;q=0.8",
    "Accept-Language": "es-MX,es;q=0.9,en;q=0.8",
    ...(referer ? { Referer: referer } : {}),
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

module.exports = { fetchText, fetchJson, BASE, PLAYER_BASE, REFERER };
