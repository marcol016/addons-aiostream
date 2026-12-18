# AGENTS.md

Guia para que una IA entienda este proyecto y pueda continuarlo sin releer todo el codigo.

## Que es

Addons tipo Stremio/AIOStreams (Node.js + Express + Playwright) para fuentes en espanol latino.
Cada addon expone un endpoint `/proxy` que reescribe playlists HLS y sirve los segmentos al
reproductor con los headers correctos (Referer, User-Agent, CORS).

## Addons

| Addon | Sitio | Puerto | Motor |
|---|---|---|---|
| `animeav1` | animeav1.com | 3002 | `fetch` (sin Playwright) |
| `cinecalidad` | cinecalidad.am | 3003 | Playwright + `fetch` |
| `repelis28` | repelis28.org | 3004 | Playwright + `fetch` |
| `mhdflix` | mhdflix.com | 3005 | Playwright + `fetch` |
| `vorek` | vorek.lat | 3006 | Playwright + `fetch` |

## Mapa de archivos

```
compose.yml            # stack (solo addons). Red addons_net
.env / .env.example    # configuracion (nunca commitear .env)
common/
  server.js    Express: /health, /manifest.json, /catalog, /meta, /stream, monta /proxy, CORS
  proxy.js     /proxy: SSRF guard, reescritura HLS, streaming binario, PNG-strip, reintentos
  hls.js       (puro) saneo de playlists, allow/block hosts+ext, render, reorderMasterVariants
  hls-probe.js (red) probe de variantes/segmentos, reintentos acotados, cache
  embed-race.js resolveFirstEmbed(): race de embeds en paralelo con AbortController + validate
  embeds.js    createBrowserManager(): Chrome persistente, semaforo de paginas, resolveEmbed()
  util.js      fetch/timeouts, DEFAULT_UA, stripTags, similarity, withTimeout
  ids.js       ids externos (tt/tmdb) y custom; baseId(), parseSeasonEpisode()
  cinemeta.js  meta desde Cinemeta + TMDB (resolveTitle, resolveLocalizedTitle, resolveMeta)
  ranking.js   buildStream / finalizeStreams (idioma, calidad, dedupe)
  cache.js     TTLCache (TTL + cota LRU)
  guards.js    unhandledRejection / uncaughtException

addons/<nombre>/
  index.js     arranque del puerto + cierre limpio
  manifest.js  manifest Stremio
  scraper.js   catalog/meta/stream + parseo del sitio
  browser.js   Playwright / captura de embeds
  fetch.js     HTTP del sitio (opcionalmente via *_PROXY_URL)

docker/<nombre>.Dockerfile
```

## Flujo de una peticion

1. AIOStreams/Gelato llama `/catalog`, `/meta` o `/stream`.
2. id externo (`tt...` / `tmdb:...`) -> `resolveTitle` (Cinemeta/TMDB) -> buscar en el sitio.
3. `stream` devuelve URLs que apuntan a `/proxy?...` del mismo addon.
4. `/proxy` descarga la playlist, la **reescribe** a `/proxy/...` (propagando `referer`, `ua`,
   `cookie`, `xvs`) y sirve los segmentos en streaming.

## Decisiones / fixes importantes

- **SSRF guard** (`assertSafeUrl`): solo `http(s)`, bloquea IP privada/localhost y valida DNS
  (anti rebinding). Devuelve 403 `forbidden_target`.
- **Sin buffer en RAM**: los binarios se hacen pipe y se cancela al desconectar el cliente.
- **Reescritura HLS** (`rewriteM3u8`): mapea extensiones (`EXT-X-MAP`->`.mp4`, fMP4->`.m4s`,
  TS->`.ts`, `EXT-X-KEY`->`.key`). Para vimeos hereda el query firmado (`inheritQuery`).
- **PNG-wrapped TS**: algunos CDNs anteponen un PNG 1x1; `findTsAfterPng` recorta el PNG sin
  bufferear. Los segmentos "ad" solo-PNG se responden como TS vacio.
- **Reintentos** (`fetchUpstreamWithRetry`): ante 403/429/5xx/corte reintenta con backoff; nunca 404.
- **Reordenar variantes** (`reorderMasterVariants`): el master se sirve con la mayor calidad primero
  porque Jellyfin elige la primera variante (si no, reproduce la mas baja).
- **Validacion al resolver** (`probeStreamPlayable` + `VALIDATE_STREAM_PLAYABLE`): antes de devolver
  un stream se comprueba que sus segmentos carguen; si el CDN esta caido se salta al siguiente embed.
- **`resolveFirstEmbed`**: race en paralelo de hasta 3 embeds, devuelve el primero que resuelve y
  valida; acepta `signal` y una ventana de gracia (`EMBED_PREFERRED_WAIT_MS`).
- **`withTimeout`** captura rechazos internos y cae al fallback (no descarta streams ya resueltos).
- **Cache key**: usar `baseId(id)` (evita colision entre todos los `tmdb:*`).
- **Playwright**: un Chrome persistente por addon, semaforo `MAX_CONCURRENT_PAGES`, cierre de
  pop-ups al instante, cada pagina se cierra en `finally`.

## Construir / probar

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f <addon>

curl -s http://127.0.0.1:3004/health
curl -s http://127.0.0.1:3004/manifest.json
curl -s "http://127.0.0.1:3004/stream/movie/tt0133093.json"

node --test
```

## Variables de entorno (principales)

- `*_PORT`, `*_URL`, `*_PUBLIC_URL`, `*_PROXY_URL` (vacio = salida directa).
- `TMDB_API_KEY` (opcional, recomendada).
- `STREAM_TIMEOUT_MS=45000`, `REQUEST_TIMEOUT_MS=9000`.
- `MAX_CONCURRENT_PAGES=4`, `PAGE_ACQUIRE_TIMEOUT_MS=20000`.
- `*_DIRECT_PLAY=1` (URL directa solo si no hay referer/xvs/cookie).
- `VALIDATE_STREAM_PLAYABLE=1`, `EMBED_PREFERRED_WAIT_MS=5000`.
- HLS: `HLS_BLOCK_HOSTS`, `HLS_ALLOW_HOSTS`, `HLS_VALIDATE_VARIANTS`, `HLS_VALIDATE_SEGMENTS`,
  `PROXY_TIMEOUT_MS`.

## Gotchas

- **NO** commitear `.env` (secretos).
- **NO** martillar los sitios/CDNs (rate-limit por IP).
- **NO** asumir IP/nombre fijos de contenedores: usar nombres DNS (`*-addon`).
- El proyecto Compose fija `name: addons-latinos`; renombrar la carpeta no cambia el proyecto.
- Vorek usa el player de `player.vorek.lat` con reto PlayGuard de `vimeos.net`; el `Referer`
  esperado es `player.vorek.lat` (sin el, el reto no resuelve).
