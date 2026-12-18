"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const hls = require("../common/hls");
const probe = require("../common/hls-probe");

const FIXTURES = path.join(__dirname, "fixtures");
const load = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

const BASE = "https://cdn.morencius.com/hls/720/index.m3u8";
const CLEAN_CFG = { originHost: "cdn.morencius.com", blockHosts: hls.DEFAULT_BLOCK_HOSTS, allowHosts: [], blockExts: hls.DEFAULT_BLOCK_EXT };

test("clean master playlist keeps all variants and rewrites to /proxy", () => {
  const text = load("clean-master.m3u8");
  const analysis = hls.analyzePlaylist(text, BASE, CLEAN_CFG);
  assert.equal(analysis.isMaster, true);
  assert.equal(analysis.variants.length, 2);
  assert.equal(analysis.dropped.length, 0);

  const body = hls.renderPlaylist(analysis, { ua: "UA", referer: "https://embed.test/" });
  assert.match(body, /\/proxy\/stream\.m3u8\?url=https%3A%2F%2Fcdn\.morencius\.com%2Fhls%2F720%2Findex\.m3u8/);
  assert.match(body, /#EXT-X-STREAM-INF/);
});

test("ads master playlist drops blocked-host and image-extension variants", () => {
  const text = load("ads-master.m3u8");
  const analysis = hls.analyzePlaylist(text, BASE, CLEAN_CFG);
  assert.deepEqual(
    analysis.variants.map((u) => new URL(u).pathname),
    ["/hls/720/index.m3u8", "/hls/480/index.m3u8"]
  );
  const reasons = analysis.dropped.map((d) => d.reason).sort();
  assert.deepEqual(reasons, ["blocked_ext", "blocked_host"]);

  const body = hls.renderPlaylist(analysis, { ua: "UA" });
  assert.doesNotMatch(body, /doubleclick\.net/);
  assert.doesNotMatch(body, /promo\.png/);
  // The dropped variant's EXT-X-STREAM-INF tag must not linger either.
  assert.equal((body.match(/#EXT-X-STREAM-INF/g) || []).length, 2);
});

test("PNG-wrapped TS .image segments on tiktokcdn are kept and mapped to .ts proxy", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10.0,",
    "https://p19-ad-site-sign-sg.tiktokcdn.com/ad-site-i18n-sg/x~tplv-y.image?lk3s=1",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const segBase = "https://audinifer.com/stream/abc/index-f1-v1-a1.m3u8";
  const cfg = { ...CLEAN_CFG, originHost: "audinifer.com" };
  const analysis = hls.analyzePlaylist(text, segBase, cfg);
  assert.equal(analysis.dropped.length, 0);
  assert.equal(analysis.segments.length, 1);
  const body = hls.renderPlaylist(analysis, { ua: "UA" });
  assert.match(body, /\/proxy\/stream\.ts\?url=https%3A%2F%2Fp19-ad-site-sign-sg\.tiktokcdn\.com/);
});

test("vidhide woff/woff2 fMP4 init and segments are kept and mapped to mp4/m4s", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-MAP:URI=\"init-s1080p-v1.woff\"",
    "#EXTINF:8.008,",
    "seg-1-s1080p-v1.woff2",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const segBase = "https://s2.crystalwaveworks.online/dilvzzh2/play/1cl21/index-s1080p-v1.txt";
  const cfg = { ...CLEAN_CFG, originHost: "s2.crystalwaveworks.online" };
  const analysis = hls.analyzePlaylist(text, segBase, cfg);
  assert.equal(analysis.dropped.length, 0);
  assert.equal(analysis.segments.length, 1);
  const body = hls.renderPlaylist(analysis, { ua: "UA" });
  assert.match(body, /\/proxy\/stream\.mp4\?url=https%3A%2F%2Fs2\.crystalwaveworks\.online%2Fdilvzzh2%2Fplay%2F1cl21%2Finit-s1080p-v1\.woff/);
  assert.match(body, /\/proxy\/stream\.m4s\?url=https%3A%2F%2Fs2\.crystalwaveworks\.online%2Fdilvzzh2%2Fplay%2F1cl21%2Fseg-1-s1080p-v1\.woff2/);
  const bareLines = body.split("\n").filter((l) => l && !l.startsWith("#"));
  assert.equal(bareLines.length, 1);
  assert.match(bareLines[0], /^\/proxy\/stream\.m4s\?/);
});

test("ads media playlist drops segments on blocked hosts/ext and keeps relative segments", () => {
  const text = load("ads-media.m3u8");
  const analysis = hls.analyzePlaylist(text, BASE, CLEAN_CFG);
  const keptPaths = analysis.segments.map((u) => new URL(u).pathname);
  assert.deepEqual(keptPaths, ["/hls/720/seg-0.ts", "/hls/720/seg-1.ts"]);
  assert.equal(analysis.dropped.length, 3);
  assert.ok(analysis.dropped.some((d) => d.reason === "blocked_host"));
  assert.ok(analysis.dropped.some((d) => d.reason === "blocked_ext"));

  const body = hls.renderPlaylist(analysis, { ua: "UA" });
  assert.doesNotMatch(body, /doubleclick\.net|ad-site|banner\.png/);
  assert.match(body, /seg-0\.ts/);
  assert.match(body, /seg-1\.ts/);
});

test("allowlist rejects hosts outside origin + allowlist", () => {
  const text = [
    "#EXTM3U",
    "#EXT-X-TARGETDURATION:10",
    "#EXTINF:10,",
    "https://evil.example/seg.ts",
    "#EXTINF:10,",
    "seg-ok.ts",
    "#EXT-X-ENDLIST",
  ].join("\n");
  const cfg = { ...CLEAN_CFG, allowHosts: ["cdn.morencius.com"] };
  const analysis = hls.analyzePlaylist(text, BASE, cfg);
  assert.equal(analysis.dropped.length, 1);
  assert.equal(analysis.dropped[0].reason, "host_not_allowed");
  assert.equal(analysis.segments.length, 1);
});

test("playlist reduced to zero valid segments is detected as broken", () => {
  const analysis = hls.analyzePlaylist(load("all-ads-media.m3u8"), BASE, CLEAN_CFG);
  assert.equal(analysis.segments.length, 0);
  assert.equal(analysis.dropped.length, 2);
});

test("variantAllow removes dead variants from rendered master", () => {
  const analysis = hls.analyzePlaylist(load("clean-master.m3u8"), BASE, CLEAN_CFG);
  const allow = new Set([analysis.variants[1]]);
  const body = hls.renderPlaylist(analysis, { ua: "UA" }, { variantAllow: allow });
  const decoded = decodeURIComponent(body);
  assert.doesNotMatch(decoded, /hls\/720\/index\.m3u8/);
  assert.match(decoded, /hls\/1080\/index\.m3u8/);
  assert.equal((body.match(/#EXT-X-STREAM-INF/g) || []).length, 1);
});

test("direct-play selection: no headers -> direct; referer/xvs -> proxy", () => {
  assert.equal(
    hls.needsProxyForStream({ masterUrl: "https://cdn.morencius.com/x.m3u8" }, { directPlay: true }),
    false
  );
  // Any referer (even same-host, e.g. audinifer embed) means the CDN expects
  // headers that bare Jellyfin/ffmpeg does not send -> proxy.
  assert.equal(
    hls.needsProxyForStream(
      { masterUrl: "https://audinifer.com/x.m3u8", referer: "https://audinifer.com/e/abc" },
      { directPlay: true }
    ),
    true
  );
  assert.equal(
    hls.needsProxyForStream(
      { masterUrl: "https://cdn.morencius.com/x.m3u8", referer: "https://morencius.com/" },
      { directPlay: true }
    ),
    true
  );
  assert.equal(
    hls.needsProxyForStream(
      { masterUrl: "https://cdn.morencius.com/x.m3u8", xvs: "token" },
      { directPlay: true }
    ),
    true
  );
  assert.equal(
    hls.needsProxyForStream(
      { masterUrl: "https://cdn.morencius.com/x.m3u8" },
      { directPlay: false }
    ),
    true
  );
});

// ---- Network probing against a local fixture server (no external deps) ----
function startFixtureServer() {
  const hits = { missing: 0, deadPlaylist: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/good.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n/good0.ts\n#EXT-X-ENDLIST\n`);
      return;
    }
    if (url.pathname === "/good0.ts") {
      res.writeHead(200, { "Content-Type": "video/mp2t" });
      res.end(Buffer.alloc(512, 0x47));
      return;
    }
    if (url.pathname === "/dead.m3u8") {
      res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n/missing0.ts\n#EXT-X-ENDLIST\n`);
      return;
    }
    if (url.pathname === "/missing0.ts") {
      hits.missing++;
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }
    if (url.pathname === "/deadplaylist.m3u8") {
      hits.deadPlaylist++;
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}`, hits });
    });
  });
}

test("probePlaylist accepts good playlist, rejects dead segments/404, does not retry 404", async () => {
  probe.clearProbeCache();
  const { server, base, hits } = await startFixtureServer();
  try {
    const headers = { "User-Agent": "test" };
    const cfg = { ...CLEAN_CFG, originHost: "127.0.0.1" };

    assert.equal(await probe.probePlaylist(`${base}/good.m3u8`, headers, cfg), true);
    assert.equal(await probe.probePlaylist(`${base}/dead.m3u8`, headers, cfg), false);
    assert.equal(await probe.probePlaylist(`${base}/deadplaylist.m3u8`, headers, cfg), false);

    // A definitive 404 must not be retried.
    assert.equal(hits.missing, 1);
    assert.equal(hits.deadPlaylist, 1);

    // Master variant validation keeps only the working variant.
    const variants = [`${base}/good.m3u8`, `${base}/dead.m3u8`];
    const allowed = await probe.validateVariants(variants, headers, cfg);
    assert.deepEqual([...allowed], [`${base}/good.m3u8`]);
  } finally {
    probe.clearProbeCache();
    await new Promise((resolve) => server.close(resolve));
  }
});
