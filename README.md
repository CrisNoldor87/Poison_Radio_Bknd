# Schizoid Radio — Backend (`schizoid-radio-bknd`)

Motor de emisión continua sincronizada, proxy de streaming de audio en **Node.js + Express** conectado a **Google Drive API v3** (cuenta de servicio de solo lectura) y API de administración para carga de conectores, jingles, publicidades y audios de utilidad de **Schizoid Radio**.

---

## Arquitectura general

```text
┌──────────────────────────────┐       HTTPS + SSE (CORS)        ┌─────────────────────────────────────┐       Drive API v3 (OAuth SA)       ┌──────────────────────────┐
│  Frontend — Schizoid Radio   │  ── GET /api/broadcast/now ───▶ │  Backend — Schizoid Radio           │  ── files.list (BFS por lotes) ───▶ │   Google Drive           │
│  React 19 + Vite 6 (Vercel)  │  ◀─ SSE /api/broadcast/events   │  Node.js (>=20) + Express 4 (Render)│  ◀─ árbol de géneros y pistas       │   Carpeta raíz de música │
│  Emisión única sincronizada  │  ── GET /api/stream/:fileId ──▶ │  Motor Broadcast + Proxy Range 206  │  ── files.get?alt=media + Range ──▶ │   (Género/Artista/Audio) │
│  Ecualizador Digital 7-Band  │  ── GET /api/clips/:id/stream ▶ │  Almacén de cuñas/conectores        │                                     │   Solo lectura (Lector)  │
│  Cabina Admin (Bearer Auth)  │  ── /api/admin/* (multipart) ─▶ │  multer + manifest.json             │                                     └──────────────────────────┘
└──────────────────────────────┘                                 └─────────────────────────────────────┘
```

**Principios clave:**
- **Transmisión única continua (Broadcasting):** el servidor mantiene un único reloj maestro de emisión. Todos los oyentes reciben la misma canción o cuña en el mismo segundo exacto (`offsetSeconds`) y se sincronizan en tiempo real mediante **Server-Sent Events (SSE)**.
- **Proxy seguro de Google Drive:** el navegador nunca se comunica directamente con Google Drive ni recibe credenciales o enlaces directos de Drive.

---

## Estructura del proyecto

```text
├── .env.example                    # Plantilla de variables de entorno
├── .gitignore                      # Ignora node_modules/, .env, credentials/ y storage/
├── package.json                    # ESM ("type": "module"), scripts dev/start/test
├── README.md                       # Documentación técnica y de despliegue
├── credentials/                    # (Local, ignorado por Git) JSON de cuenta de servicio
├── storage/clips/                  # (Local, ignorado por Git) Grabaciones subidas + manifest.json
├── src/
│   ├── server.js                   # Arranque HTTP y apagado limpio (SIGINT/SIGTERM)
│   ├── app.js                      # App Express: CORS ampliado, rutas /api y /api/admin
│   ├── config/
│   │   └── env.js                  # Carga de .env, CORS, credenciales admin y ruta de clips
│   ├── routes/
│   │   ├── api.js                  # /health, /tracks, /broadcast/*, /stream/:id y /clips/:id/stream
│   │   └── admin.js                # /admin/login, /admin/me, CRUD de clips y control de cabina
│   ├── services/
│   │   ├── driveService.js         # Google Drive API v3, BFS recursivo por lotes, caché y seguridad
│   │   ├── authService.js          # Login admin con comparación timing-safe y tokens HMAC-SHA256
│   │   ├── clipsService.js         # Almacenamiento de conectores/jingles/publicidades y config
│   │   └── broadcastService.js     # Reloj maestro de emisión única, rotación, SSE e inyección de cuñas
│   └── utils/
│       ├── audioTagReader.js       # Lector binario ligero ID3v2/ID3v1/FLAC/MP4/OGG (64 KB Range)
│       ├── genreSchedule.js        # Programador de 24 franjas horarias por género (máx. 2 Reggae)
│       ├── rangeParser.js          # Parser y validador HTTP Range (RFC 9110)
│       └── trackMetadata.js        # Normalizador profesional de metadatos musicales
└── test/
    ├── api.test.js                 # Pruebas de integración (broadcast, Drive 206, admin, clips, CORS)
    ├── genreSchedule.test.js       # Pruebas de las 24 franjas por género y límite de Reggae
    ├── rangeParser.test.js         # Pruebas unitarias de rangos de bytes
    └── trackMetadata.test.js       # Pruebas de tags binarios y separación de metadatos público vs admin
```

---

## Endpoints principales

### Públicos (`/api`)

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/api/health` | Estado del servicio, Drive y resumen de emisión en vivo |
| `GET` | `/api/broadcast/now` | Estado sincronizado actual (`currentItem`, `nextItem`, `offsetSeconds`, `history`, `listenersCount`) |
| `GET` | `/api/broadcast/events` | Stream **SSE** (`broadcast_update`, `listeners`, `heartbeat`) para sincronización instantánea |
| `POST` | `/api/broadcast/sync-duration` | Calibración exacta de duración desde `loadedmetadata` del reproductor |
| `GET` / `HEAD` | `/api/stream/:fileId` | Proxy de audio desde Google Drive con soporte `Range` / `206 Partial Content` |
| `GET` / `HEAD` | `/api/clips/:clipId/stream` | Stream `206 Partial Content` de grabaciones subidas por el administrador |
| `GET` | `/api/tracks` | Catálogo recursivo de audio de Google Drive (`?refresh=true`, `?genre=<nombre>`) |

### Cabina Admin (`/api/admin`)

| Método | Ruta | Auth | Descripción |
| --- | --- | --- | --- |
| `POST` | `/api/admin/login` | Pública | Autentica credenciales admin y retorna token Bearer firmado (24h) |
| `GET` | `/api/admin/me` | Bearer | Verifica sesión activa |
| `GET` | `/api/admin/broadcast/state` | Bearer | Estado completo con ficha técnica interna (`name`, `folder`, `size`, `metadataSource`, `totalTracks`) |
| `GET` | `/api/admin/clips` | Bearer | Lista grabaciones subidas y reglas de programación |
| `POST` | `/api/admin/clips` | Bearer | Sube grabación (`multipart/form-data`: `file`, `title`, `category`, `durationSeconds`, `notes`, `enabled`) |
| `PATCH` | `/api/admin/clips/:clipId` | Bearer | Activa/pausa en rotación o edita metadatos |
| `DELETE` | `/api/admin/clips/:clipId` | Bearer | Elimina grabación del disco y del manifiesto |
| `GET` / `PATCH` | `/api/admin/broadcast/config` | Bearer | Configura frecuencia de inserción (`insertClipEveryNSongs`), categorías y bloque de género |
| `POST` | `/api/admin/broadcast/skip` | Bearer | Salta inmediatamente a la siguiente pista para todos los oyentes |
| `POST` | `/api/admin/broadcast/trigger-clip` | Bearer | Emite una grabación al instante (`mode: "now"`) o como siguiente (`mode: "next"`) |
| `POST` | `/api/admin/broadcast/refresh-library` | Bearer | Reindexa Google Drive sin reiniciar el servidor |

Categorías soportadas para grabaciones: `connector` (Conector), `jingle` (Jingle / Identificador), `ad` (Publicidad), `utility` (Audio de utilidad).

---

## Variables de entorno

| Variable | Requerida | Por defecto | Descripción |
| --- | --- | --- | --- |
| `PORT` | No | `3001` | Puerto HTTP (Render lo asigna automáticamente) |
| `NODE_ENV` | No | `development` | `development` \| `production` \| `test` |
| `CORS_ORIGIN` | Sí (prod) | `http://localhost:5173` | Orígenes permitidos separados por coma (ej. `https://tu-app.vercel.app`) |
| `GOOGLE_DRIVE_FOLDER_ID` | Sí | — | ID de la carpeta raíz de música en Google Drive |
| `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | Una de las dos | — | Ruta al JSON de la cuenta de servicio (local o `/etc/secrets/service-account.json`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Una de las dos | — | Contenido JSON en una línea o codificado en Base64 |
| `TRACKS_CACHE_TTL_SECONDS` | No | `600` | TTL de caché del listado de pistas |
| `METADATA_CACHE_TTL_SECONDS` | No | `900` | TTL de caché de metadatos por `fileId` |
| `ADMIN_USERNAME` | No | `admin72` | Usuario de la cabina de administración |
| `ADMIN_PASSWORD` | No | `schizoid@27` | Contraseña de la cabina de administración |
| `ADMIN_JWT_SECRET` | Recomendada (prod) | *(derivado)* | Secreto HMAC-SHA256 para firmar tokens de sesión admin |
| `CLIPS_STORAGE_DIR` | No | `./storage/clips` | Directorio de grabaciones subidas (en Render Persistent Disk ej. `/var/data/clips`) |
| `BROADCAST_TIMEZONE` | No | `America/Bogota` | Zona horaria IANA para las 24 franjas horarias por género |

---

## Ejecución local y pruebas

```bash
npm install
copy .env.example .env
npm run dev
npm test
```

## Notas de producción (Render + Vercel)

- **Render (Backend):** Build `npm install`, Start `npm start`, Health Check `/api/health`. En el plan gratuito de Render el disco local es efímero (se limpia en reinicios/redespliegues); para conservar grabaciones permanentemente usa un **Render Persistent Disk** montado en `CLIPS_STORAGE_DIR` o almacenamiento de objetos futuro (ej. Cloudflare R2).
- **Google Drive:** comparte tu carpeta raíz con el `client_email` de tu cuenta de servicio en rol **Lector** (solo lectura). Para grandes volúmenes de oyentes concurrentes, considera migrar el origen de audio a **Cloudflare R2**, **S3** o **Icecast**.
