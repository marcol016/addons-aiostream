# addons-latinos

Addons tipo [Stremio](https://www.stremio.com/) / AIOStreams para fuentes en espanol latino, con
proxy HLS integrado compatible con **Jellyfin / Gelato**.

Cada addon esta construido en **Node.js + Express**, usa **Playwright** cuando el sitio lo requiere
para resolver embeds protegidos, y expone un endpoint `/proxy` que reescribe playlists HLS y sirve los
segmentos al reproductor con los headers correctos (Referer, User-Agent, CORS).

> Funciona en servidores **amd64 (x86_64)** y **arm64** (Raspberry Pi 4/5, VPS ARM, Apple Silicon).
> Playwright usa **Chromium**, que si tiene builds oficiales para ARM64.

---

## Tabla de contenido

1. [Que vas a levantar](#1-que-vas-a-levantar)
2. [Antes de empezar](#2-antes-de-empezar)
3. [Paso 1 - Clonar el repositorio](#3-paso-1---clonar-el-repositorio)
4. [Paso 2 - Crear el archivo .env](#4-paso-2---crear-el-archivo-env)
5. [Paso 3 - Construir y levantar](#5-paso-3---construir-y-levantar)
6. [Paso 4 - Verificar que funciona](#6-paso-4---verificar-que-funciona)
7. [Paso 5 - Conectar con AIOStreams / Jellyfin](#7-paso-5---conectar-con-aiostreams--jellyfin)
8. [Paso 6 - Actualizar el stack](#8-paso-6---actualizar-el-stack)
9. [Configuracion (.env)](#9-configuracion-env)
10. [Comandos utiles](#10-comandos-utiles)
11. [Solucion de problemas](#11-solucion-de-problemas)
12. [Estructura del proyecto](#12-estructura-del-proyecto)

---

## 1. Que vas a levantar

| Addon | Sitio | Puerto local | Motor |
|---|---|---|---|
| `animeav1-addon` | animeav1.com | `3002` | `fetch` |
| `cinecalidad-addon` | cinecalidad.am | `3003` | Playwright + `fetch` |
| `repelis28-addon` | repelis28.org | `3004` | Playwright + `fetch` |
| `mhdflix-addon` | mhdflix.com | `3005` | Playwright + `fetch` |

Flujo general:

```
AIOStreams  ->  /catalog, /meta, /stream  ->  Addon (Express)
                                                 |
                                                 +-- scraper (Playwright / fetch)  ->  sitio
                                                 +-- /proxy  ->  CDN del video (HLS)
                                                                  |
                                                        Jellyfin / Gelato (reproductor)
```

---

## 2. Antes de empezar

Marca lo que ya tengas instalado:

- [ ] **Docker Engine** con BuildKit (Docker Desktop en Windows/macOS tambien sirve).
- [ ] **Docker Compose V2** (`docker compose`, no `docker-compose`).
- [ ] **Git** para clonar el repositorio.
- [ ] **Espacio en disco**: ~3 GB por imagen Playwright (cinecalidad, repelis28, mhdflix).
- [ ] **RAM recomendada**: 4 GB o mas si vas a correr los 3 addons Playwright a la vez.
- [ ] (Opcional) **API key de TMDB** para mejores coincidencias de titulos en espanol.

Comprueba las versiones:

```bash
docker --version
docker compose version
git --version
```

> **ARM64:** no necesitas hacer nada especial. Docker construye para la arquitectura del servidor y
> el Dockerfile instala el Chromium correspondiente. Solo **no** definas `PLAYWRIGHT_CHANNEL`.

---

## 3. Paso 1 - Clonar el repositorio

```bash
git clone https://github.com/marcol016/addons-aiostream.git
cd addons-aiostream
```

Verifica que estas en la raiz correcta (debe aparecer `compose.yml`):

```bash
ls          # Linux / macOS
dir         # Windows (PowerShell o CMD)
```

> Resultado esperado: `compose.yml`, `docker/`, `addons/`, `common/`, `.env.example`, etc.

---

## 4. Paso 2 - Crear el archivo .env

Copia el ejemplo:

```bash
cp .env.example .env          # Linux / macOS
Copy-Item .env.example .env   # Windows PowerShell
```

(Opcional) abre `.env` y agrega tu API key de TMDB:

```env
TMDB_API_KEY=tu_api_key_aqui
```

> `.env` contiene secretos y ya esta excluido del repositorio. **No lo subas a Git.**

---

## 5. Paso 3 - Construir y levantar

```bash
docker compose up -d --build
```

- `-d` deja los contenedores en segundo plano.
- `--build` fuerza a construir las imagenes con el codigo actual (usalo siempre la primera vez).

La primera construccion tarda varios minutos porque descarga Chromium y dependencias del sistema.
Sigue el progreso con:

```bash
docker compose ps
docker compose logs -f
```

> Resultado esperado: los 4 servicios en estado `Up ... (healthy)`. Puede tardar ~40 s el primer
> healthcheck de los addons con Playwright.

### Levantar solo un addon (opcional)

```bash
docker compose up -d --build cinecalidad-addon
```

---

## 6. Paso 4 - Verificar que funciona

| Servicio | Manifest |
|---|---|
| animeav1 | http://127.0.0.1:3002/manifest.json |
| cinecalidad | http://127.0.0.1:3003/manifest.json |
| repelis28 | http://127.0.0.1:3004/manifest.json |
| mhdflix | http://127.0.0.1:3005/manifest.json |

Prueba con `curl` (Linux / macOS):

```bash
curl -s http://127.0.0.1:3003/health
curl -s http://127.0.0.1:3003/manifest.json
```

Prueba con PowerShell (Windows):

```powershell
Invoke-RestMethod http://127.0.0.1:3003/health
Invoke-RestMethod http://127.0.0.1:3003/manifest.json
```

> Resultado esperado en `/health`: `{"status":"ok","service":"com.custom.cinecalidad",...}`.
>
> En los logs deberias ver `[addon] listening on 0.0.0.0:<puerto>` y `chrome prewarmed`, lo que
> confirma que Chromium arranco correctamente.

Prueba de resolucion de stream (usa Matrix como ejemplo):

```bash
curl -s "http://127.0.0.1:3003/stream/movie/tt0133093.json"
```

---

## 7. Paso 5 - Conectar con AIOStreams / Jellyfin

1. En AIOStreams, agrega cada addon usando su URL de `manifest.json`.
2. Si AIOStreams corre en **el mismo `compose.yml` / red Docker**, usa el nombre del servicio:

   ```
   http://animeav1-addon:3002/manifest.json
   http://cinecalidad-addon:3003/manifest.json
   http://repelis28-addon:3004/manifest.json
   http://mhdflix-addon:3005/manifest.json
   ```

3. Si AIOStreams corre en **otro host**, cambia `BIND_IP` en `.env` a `0.0.0.0` (o a la IP del
   servidor) y usa `http://<IP-del-servidor>:<puerto>/manifest.json`.
4. Verifica que las variables `*_PUBLIC_URL` apunten a una URL alcanzable por el reproductor
   (Jellyfin / Gelato), porque se usan para construir los enlaces de `/proxy`.

---

## 8. Paso 6 - Actualizar el stack

```bash
git pull
docker compose up -d --build
docker compose ps
```

Siempre incluye `--build` para que los cambios de codigo se reflejen en las imagenes.

---

## 9. Configuracion (.env)

Las variables mas relevantes:

| Variable | Default | Descripcion |
|---|---|---|
| `BIND_IP` | `127.0.0.1` | IP de enlace en el host (`0.0.0.0` para acceso externo) |
| `*_PORT` | `3002`..`3005` | Puertos publicados en el host |
| `*_PUBLIC_URL` | `http://<servicio>:<puerto>` | URL base usada en las URLs de `/proxy` |
| `TMDB_API_KEY` | `""` | API key de TMDB (recomendada para titulos en espanol e ids `tmdb:`) |
| `*_PROXY_URL` | `""` | Proxy HTTP saliente opcional (vacio = salida directa) |
| `STREAM_TIMEOUT_MS` | `45000` | Timeout de resolucion de embeds |
| `CACHE_TTL_STREAM_MS` | `2700000` | TTL de cache de streams (45 min) |
| `MAX_CONCURRENT_PAGES` | `4` | Paginas concurrentes de Playwright por addon |
| `PAGE_ACQUIRE_TIMEOUT_MS` | `20000` | Espera maxima por una pagina disponible |
| `PLAYWRIGHT_CHANNEL` | vacio | Fuerza otro canal (ej. `chrome`) en amd64. **Dejalo vacio en ARM64.** |

---

## 10. Comandos utiles

| Comando | Para que sirve |
|---|---|
| `docker compose ps` | Ver estado y healthchecks |
| `docker compose logs -f` | Logs de todos los servicios en vivo |
| `docker compose logs -f repelis28-addon` | Logs de un servicio |
| `docker compose restart cinecalidad-addon` | Reiniciar un servicio |
| `docker compose down` | Detener y eliminar contenedores |
| `docker compose up -d --build` | Reconstruir y levantar |
| `docker compose build --no-cache` | Forzar build sin cache |

Pruebas rapidas:

```bash
curl -s http://127.0.0.1:3004/health
curl -s http://127.0.0.1:3004/stream/movie/tt0133093.json
```

---

## 11. Solucion de problemas

### El build falla con "not supported on Linux Arm64" o "Failed to install chrome"

Estas usando una version vieja del repositorio o una imagen en cache. Este proyecto instala solo
**Chromium** (Chrome oficial no tiene build para Linux ARM64):

```bash
git pull
docker compose build --no-cache cinecalidad-addon
docker compose up -d --build
```

### Chromium se reinicia o el contenedor queda "unhealthy"

Los servicios Playwright ya incluyen `init: true` y `shm_size: "512m"`. Si el host tiene poca RAM,
baja `MAX_CONCURRENT_PAGES` en `.env` (por ejemplo a `2`) y reinicia:

```bash
docker compose up -d --force-recreate
```

### Streams vacios

Revisa los logs del addon concreto:

```bash
docker compose logs -f <addon>
```

Un embed puede estar caido o el sitio cambio su markup.

### 403 / cortes al reproducir

Algunos CDNs devuelven 403 transitorios; el proxy reintenta con backoff. Si persiste, identifica el
host del segmento en los logs de Jellyfin.

### Jellyfin no alcanza el stream

Verifica que `*_PUBLIC_URL` apunte al nombre del servicio dentro de la red Docker (por defecto
`http://<servicio>:<puerto>`) o a una IP accesible desde el reproductor.

### El puerto ya esta en uso

Cambia el `*_PORT` correspondiente en `.env` y vuelve a levantar:

```bash
docker compose up -d
```

---

## 12. Estructura del proyecto

```
common/     server, proxy, utilidades, cache, ids, cinemeta, ranking, embeds, guards
addons/     un directorio por fuente (index, manifest, scraper, browser, fetch)
docker/     un Dockerfile por addon
compose.yml stack de servicios
.env.example configuracion de ejemplo
```

- `GET /manifest.json`, `/catalog/:type/:id.json`, `/meta/:type/:id.json`, `/stream/:type/:id.json`.
- `GET /proxy|/proxy/:name?url=...` reescribe la playlist HLS y hace de proxy de segmentos (streaming
  sin bufferear en memoria), con proteccion SSRF.
- Los ids externos `tt...` y `tmdb:...` se resuelven con Cinemeta/TMDB para buscar en el sitio.

---

## Aviso

Proyecto de uso personal/educativo. No esta afiliado a los sitios de origen ni a Stremio, AIOStreams,
Jellyfin o Gelato. El contenido se obtiene de terceros; respeta las leyes y terminos aplicables en tu
pais.
