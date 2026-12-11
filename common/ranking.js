"use strict";

// Language tiers: 0 = Latino (es-419), 1 = Original + Sub Español, 2 = Castellano, 3 = other
function classifyLanguage(label) {
  const raw = String(label || "").toLowerCase();
  if (/(latino|es-419|es_419|latin|mx)\b/.test(raw) || /latino/.test(raw)) {
    return { tier: 0, tag: "Latino", code: "es-419", emoji: "🇲🇽" };
  }
  if (/(castellano|es-es|es_es|españa|spain)/.test(raw)) {
    return { tier: 2, tag: "Castellano", code: "es-ES", emoji: "🇪🇸" };
  }
  if (/(original|sub|subtitul|vose|jap|jpn|eng|ingles|inglés|raw)/.test(raw)) {
    return { tier: 1, tag: "Original (Sub Español)", code: "ja", emoji: "🇯🇵" };
  }
  return { tier: 3, tag: label || "Desconocido", code: "und", emoji: "🌐" };
}

function qualityTier(label) {
  const raw = String(label || "").toLowerCase();
  if (/(2160|4k|uhd)/.test(raw)) return 4;
  if (/1080/.test(raw)) return 3;
  if (/720/.test(raw)) return 2;
  if (/480|360|sd/.test(raw)) return 1;
  return 0;
}

// Higher serverRank = more reliable/direct. Direct HLS/MP4 first.
function serverRank(kind, serverName) {
  const name = String(serverName || "").toLowerCase();
  const k = String(kind || "").toLowerCase();
  if (name.includes("zilla") || k === "hls") return 100;
  if (k === "mp4") return 90;
  if (name.includes("voe")) return 60;
  if (name.includes("filemoon") || name.includes("streamwish") || name.includes("hglink")) return 50;
  if (name.includes("mp4upload") || name.includes("upnshare") || name.includes("byse")) return 40;
  return 30;
}

function buildStream({ provider, url, language, quality, server, kind, referer, userAgent, subtitles }) {
  const lang = classifyLanguage(language);
  const qTier = qualityTier(quality);
  const sRank = serverRank(kind, server);
  const qualityLabel = quality || "Auto";
  const kindLabel = String(kind || "HLS").toUpperCase();

  const requestHeaders = {};
  if (referer) requestHeaders.Referer = referer;
  if (userAgent) requestHeaders["User-Agent"] = userAgent;

  const stream = {
    url,
    name: `${provider} | ${qualityLabel}`,
    description:
      `${lang.emoji} ${qualityLabel} • ${lang.tag} • Servidor: ${server || "Directo"}\n` +
      `📦 ${kindLabel}`,
    behaviorHints: {
      notWebReady: false,
      bingeGroup: `${provider}-${lang.code}-${qTier}-${sRank}`,
      ...(Object.keys(requestHeaders).length
        ? { proxyHeaders: { request: requestHeaders } }
        : {}),
    },
    _sort: {
      langTier: lang.tier,
      qualityTier: qTier,
      serverRank: sRank,
    },
  };

  if (Array.isArray(subtitles) && subtitles.length) {
    stream.subtitles = subtitles;
  }
  return stream;
}

function finalizeStreams(streams) {
  const seen = new Set();
  return streams
    .filter((s) => s && s.url)
    .filter((s) => {
      const key = s.url;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      const x = a._sort || {};
      const y = b._sort || {};
      if ((x.langTier ?? 9) !== (y.langTier ?? 9)) return (x.langTier ?? 9) - (y.langTier ?? 9);
      if ((x.qualityTier ?? 0) !== (y.qualityTier ?? 0)) return (y.qualityTier ?? 0) - (x.qualityTier ?? 0);
      return (y.serverRank ?? 0) - (x.serverRank ?? 0);
    })
    .map(({ _sort, ...rest }) => rest);
}

module.exports = {
  classifyLanguage,
  qualityTier,
  serverRank,
  buildStream,
  finalizeStreams,
};
