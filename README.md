# addons-latinos

Addons tipo [Stremio](https://www.stremio.com/) / AIOStreams para fuentes en espanol latino, con un
proxy HLS integrado compatible con **Jellyfin / Gelato**. Cada addon es Node.js + Express, usa
**Playwright** cuando el sitio lo requiere para resolver embeds protegidos, y expone `/proxy` para
reescribir playlists HLS y servir los segmentos con los headers correctos.

> Compatible con **amd64** y **arm64** (Playwright usa Chromium, que tiene builds oficiales ARM64).

---

## Addons

| Addon | Sitio | Puerto | Motor |
|---|---|---|---|
| `animeav1` | animeav1.com | `3002` | `fetch` |
| `cinecalidad` | cinecalidad.am | `3003` | Playwright + `fetch` |
| `repelis28` | repelis28.org | `3004` | Playwright + `fetch` |
| `mhdflix` | mhdflix.com | `3005` | Playwright + `fetch` |
| `vorek` | vorek.lat | `3006` | Playwright + `fetch` |

---

## Requisitos

- **Docker Engine** con BuildKit y **Docker Compose V2** (`docker compose`).
- **Git**.
- ~3 GB de disco por imagen Playwright y ~4 GB de RAM para correr los addons Playwright.
- (Opcional) API key de TMDB para mejores coincidencias de titulos en espanol e ids `tmdb:`.

---

## Instalacion y ejecucion

```bash
git clone https://github.com/marcol016/addons-aiostream.git
cd addons-aiostream

cp .env.example .env            # Linux / macOS
# Copy-Item .env.example .env   # Windows PowerShell

docker compose up -d --build
```

Verifica que queden `healthy`:

```bash
docker compose ps
```

La primera construccion tarda varios minutos (descarga Chromium). Para levantar un solo addon:

```bash
docker compose up -d --build repelis28-addon
```

---

## Verificacion

```bash
curl -s http://127.0.0.1:3003/health
curl -s http://127.0.0.1:3003/manifest.json
curl -s "http://127.0.0.1:3003/stream/movie/tt0133093.json"
```

En `/health` deberia responder `{"status":"ok","service":"com.custom.cinecalidad",...}`.

---

## Conectar con AIOStreams / Jellyfin

Agrega cada addon a AIOStreams usando su `manifest.json`. Si AIOStreams corre en la misma red Docker,
usa el nombre del servicio:

```
http://animeav1-addon:3002/manifest.json
http://cinecalidad-addon:3003/manifest.json
http://repelis28-addon:3004/manifest.json
http://mhdflix-addon:3005/manifest.json
http://vorek-addon:3006/manifest.json
```

Si el reproductor corre en otro host, cambia `BIND_IP` a `0.0.0.0` y usa
`http://<IP-del-servidor>:<puerto>/manifest.json`. Verifica que `*_PUBLIC_URL` apunte a una URL
alcanzable por el reproductor (se usa para construir los enlaces de `/proxy`).

Asi deberia verse la configuracion en AIOStreams:

![Addons configurados en AIOStreams](capturas/addons-aiostream.png)

Y los resultados en Jellyfin:

![Resultados en Jellyfin](capturas/resultados-jellyfin.png)

---

## Configuracion (.env)

| Variable | Default | Descripcion |
|---|---|---|
| `BIND_IP` | `127.0.0.1` | IP de enlace (`0.0.0.0` para acceso externo) |
| `*_PORT` | `3002`..`3006` | Puerto publicado de cada addon |
| `*_PUBLIC_URL` | `http://<servicio>:<puerto>` | Base para las URLs de `/proxy` |
| `TMDB_API_KEY` | vacio | API key de TMDB (recomendada) |
| `*_PROXY_URL` | vacio | Proxy HTTP saliente opcional (vacio = salida directa) |
| `STREAM_TIMEOUT_MS` | `45000` | Timeout de resolucion de embeds |
| `MAX_CONCURRENT_PAGES` | `4` | Paginas concurrentes de Playwright por addon |

> `.env` contiene secretos y ya esta excluido del repositorio. **No lo subas a Git.**

---

## Estructura

```
common/     server, proxy, HLS, utilidades, cache, ids, cinemeta, ranking, embeds, guards
addons/     un directorio por fuente (index, manifest, scraper, browser, fetch)
docker/     un Dockerfile por addon
compose.yml stack de servicios (solo addons)
.env.example configuracion de ejemplo
```

- `GET /manifest.json`, `/catalog/:type/:id.json`, `/meta/:type/:id.json`, `/stream/:type/:id.json`.
- `GET /proxy|/proxy/:name?url=...` reescribe la playlist HLS y sirve los segmentos en streaming, con
  proteccion SSRF.
- Los ids externos `tt...` y `tmdb:...` se resuelven con Cinemeta/TMDB.

---

## Aviso

Proyecto de uso personal/educativo. No esta afiliado a los sitios de origen ni a Stremio, AIOStreams,
Jellyfin o Gelato. El contenido se obtiene de terceros; respeta las leyes y terminos aplicables en tu
pais.
