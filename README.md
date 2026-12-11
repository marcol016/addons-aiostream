# addons-latinos

Addons tipo [Stremio](https://www.stremio.com/) / AIOStreams para fuentes en espanol latino, con
proxy HLS integrado compatible con **Jellyfin / Gelato**.

Cada addon esta construido en **Node.js + Express**, usa **Playwright** cuando el sitio lo requiere
para resolver embeds protegidos, y expone un endpoint `/proxy` que reescribe playlists HLS y sirve los
segmentos al reproductor con los headers correctos (Referer, User-Agent, CORS).

## Fuentes incluidas

| Addon | Sitio | Puerto local | Motor |
|---|---|---|---|
| `animeav1-addon` | animeav1.com | `3002` | `fetch` |
| `cinecalidad-addon` | cinecalidad.am | `3003` | Playwright + `fetch` |
| `repelis28-addon` | repelis28.org | `3004` | Playwright + `fetch` |
| `mhdflix-addon` | mhdflix.com | `3005` | Playwright + `fetch` |

## Arquitectura

```
AIOStreams  ->  /catalog, /meta, /stream  ->  Addon (Express)
                                                 |
                                                 +-- scraper (Playwright / fetch)  ->  sitio
                                                 +-- /proxy  ->  CDN del video (HLS)
                                                                  |
                                                        Jellyfin / Gelato (reproductor)
```

- `GET /manifest.json`, `/catalog/:type/:id.json`, `/meta/:type/:id.json`, `/stream/:type/:id.json`.
- `GET /proxy|/proxy/:name?url=...` reescribe la playlist HLS y hace de proxy de segmentos (streaming
  sin bufferear en memoria), con proteccion SSRF.
- Los ids externos `tt...` y `tmdb:...` se resuelven con Cinemeta/TMDB para buscar en el sitio.

## Requisitos

- Docker Engine con BuildKit
- Docker Compose V2 (`docker compose`)

## Inicio rapido

```bash
cp .env.example .env
# Opcional: agrega TMDB_API_KEY en .env para mejores coincidencias de titulos

docker compose up -d --build
docker compose ps
```

Cada servicio queda expuesto en `127.0.0.1` por defecto:

```
http://127.0.0.1:3002/manifest.json   # animeav1
http://127.0.0.1:3003/manifest.json   # cinecalidad
http://127.0.0.1:3004/manifest.json   # repelis28
http://127.0.0.1:3005/manifest.json   # mhdflix
```

## Configuracion

Copia `.env.example` a `.env` y ajusta lo necesario. Las variables mas relevantes:

| Variable | Default | Descripcion |
|---|---|---|
| `BIND_IP` | `127.0.0.1` | IP de enlace en el host |
| `*_PORT` | `3002`..`3005` | Puertos publicados en el host |
| `*_PUBLIC_URL` | `http://<servicio>:<puerto>` | URL base usada en las URLs de `/proxy` |
| `TMDB_API_KEY` | `""` | API key de TMDB (recomendada para titulos en espanol e ids `tmdb:`) |
| `*_PROXY_URL` | `""` | Proxy HTTP saliente opcional (vacio = salida directa) |
| `STREAM_TIMEOUT_MS` | `45000` | Timeout de resolucion de embeds |
| `CACHE_TTL_STREAM_MS` | `2700000` | TTL de cache de streams (45 min) |
| `MAX_CONCURRENT_PAGES` | `4` | Paginas concurrentes de Playwright por addon |
| `PAGE_ACQUIRE_TIMEOUT_MS` | `20000` | Espera maxima por una pagina disponible |

> `.env` contiene secretos y esta excluido del repositorio. No lo subas.

## Comandos utiles

```bash
docker compose ps                 # estado / healthchecks
docker compose logs -f            # logs en vivo
docker compose logs -f repelis28-addon
docker compose down               # detener
docker compose up -d --build      # reconstruir y levantar
```

Pruebas rapidas:

```bash
curl -s http://127.0.0.1:3004/health
curl -s http://127.0.0.1:3004/stream/movie/tt0133093.json
```

## Estructura del proyecto

```
common/     server, proxy, utilidades, cache, ids, cinemeta, ranking, embeds, guards
addons/     un directorio por fuente (index, manifest, scraper, browser, fetch)
docker/     un Dockerfile por addon
compose.yml stack de servicios
.env.example configuracion de ejemplo
```

## Solucion de problemas

- **Streams vacios**: revisa `docker compose logs -f <addon>`. Un embed puede estar caido o el sitio
  cambio su markup.
- **403 / cortes al reproducir**: algunos CDNs devuelven 403 transitorios; el proxy reintenta con
  backoff. Si persiste, identifica el host del segmento en los logs de Jellyfin.
- **Jellyfin no alcanza el stream**: verifica que `*_PUBLIC_URL` apunte al nombre del servicio dentro
  de la red Docker (por defecto `http://<servicio>:<puerto>`).

## Aviso

Proyecto de uso personal/educativo. No esta afiliado a los sitios de origen ni a Stremio, AIOStreams,
Jellyfin o Gelato. El contenido se obtiene de terceros; respeta las leyes y terminos aplicables en tu
pais.
