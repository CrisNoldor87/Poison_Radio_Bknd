# Poison Radio — Backend (`Poison_Radio_Bknd`)

Proxy de streaming de audio en **Node.js + Express** que conecta el frontend web de **Poison Radio** ([Poison_Radio](https://github.com/CrisNoldor87/Poison_Radio)) con una librería musical alojada en **Google Drive** mediante **Google Drive API v3** y una **cuenta de servicio de Google Cloud** con permisos de solo lectura.

---

## Tabla de contenidos

- [Arquitectura general](#arquitectura-general)
- [Flujo de datos y streaming](#flujo-de-datos-y-streaming)
- [Estructura del proyecto](#estructura-del-proyecto)
- [Diseño técnico interno](#diseño-técnico-interno)
- [Contrato de la API REST](#contrato-de-la-api-rest)
- [Configuración de Google Cloud y Drive](#configuración-de-google-cloud-y-drive)
- [Variables de entorno](#variables-de-entorno)
- [Ejecución local y pruebas](#ejecución-local-y-pruebas)
- [Despliegue en producción (Render + Vercel)](#despliegue-en-producción-render--vercel)
- [Ventajas, limitaciones y escalado](#ventajas-limitaciones-y-escalado)

---

## Arquitectura general

```text
┌────────────────────────────┐         HTTPS (CORS)         ┌───────────────────────────────────┐       Drive API v3 (OAuth SA)       ┌──────────────────────────┐
│  Frontend (Poison_Radio)   │  ── GET /api/tracks ───────▶ │  Backend (Poison_Radio_Bknd)      │  ── files.list (BFS por lotes) ───▶ │   Google Drive           │
│  React 19 + Vite 6         │  ◀─ JSON { genres, tracks }  │  Node.js (>=20) + Express 4       │  ◀─ árbol de carpetas y pistas      │   Carpeta raíz de música │
│  Desplegado en Vercel      │                              │  Proxy de streaming (Render)      │                                     │   (Género / Artista /    │
│  <audio controls src=...>  │  ── GET /api/stream/:id ───▶ │  googleapis (responseType:stream) │  ── files.get?alt=media + Range ──▶ │    Álbum / Audio)        │
│                            │  ◀─ 206 Partial Content      │  Caché en memoria (tracks + meta) │  ◀─ Readable Stream de bytes        │   Solo lectura (Lector)  │
└────────────────────────────┘                              └───────────────────────────────────┘                                     └──────────────────────────┘
```

**Principio central:** el navegador **nunca** se comunica directamente con Google Drive ni recibe credenciales o enlaces directos de Drive. Todo el listado y el streaming pasan por Express, lo que evita bloqueos CORS/CORB y habilita barra de progreso y *seek* nativo en `<audio>`.

---

## Flujo de datos y streaming

1. El cliente React solicita `GET /api/tracks` al backend.
2. El backend autentica contra Google Cloud usando la cuenta de servicio (`https://www.googleapis.com/auth/drive.readonly`) y recorre recursivamente la carpeta configurada en `GOOGLE_DRIVE_FOLDER_ID`.
3. El backend responde con la lista normalizada de pistas (`id`, `title`, `name`, `genre`, `folder`, `mimeType`, `size`, `streamUrl: "/api/stream/:id"`) y el catálogo de géneros detectados.
4. Al seleccionar una pista, el navegador apunta `<audio controls src="<API_BASE>/api/stream/:fileId">`.
5. Express valida que `:fileId` sea válido y pertenezca al árbol de la carpeta configurada, parsea el header HTTP `Range` del navegador, reenvía `Range: bytes=start-end` a Google Drive API v3 (`alt: 'media'`, `responseType: 'stream'`) y transmite el flujo con:
   - `206 Partial Content` (o `200 OK` si no se envió `Range`)
   - `Content-Range: bytes <start>-<end>/<totalSize>`
   - `Accept-Ranges: bytes`
   - `Content-Length`
   - `Content-Type`
6. Si el usuario pausa, cambia de canción o salta a otro minuto (*seek*), Express detecta los eventos `aborted` / `close` y destruye inmediatamente el stream hacia Google Drive para evitar fugas de memoria o conexiones colgadas.

---

## Estructura del proyecto

```text
Poison_Radio_Bknd/
├── .env.example                 # Plantilla de variables de entorno
├── .gitignore                   # Ignora node_modules/, .env y credentials/
├── package.json                 # ESM ("type": "module"), scripts dev/start/test y dependencias
├── README.md                    # Documentación técnica y de despliegue
├── credentials/                 # (Local, ignorado por Git) Archivo JSON de la cuenta de servicio
├── src/
│   ├── server.js                # Punto de entrada HTTP, logs de arranque y apagado limpio (SIGINT/SIGTERM)
│   ├── app.js                   # Fábrica de la app Express: CORS, morgan, rutas /api y manejo global de errores
│   ├── config/
│   │   └── env.js               # Carga de .env desde la raíz del repo, parseo de CORS y TTLs de caché
│   ├── routes/
│   │   └── api.js               # Endpoints /api/health, /api/tracks, GET y HEAD /api/stream/:fileId
│   ├── services/
│   │   └── driveService.js      # Cliente Google Drive v3, escaneo BFS recursivo, caché, seguridad de ancestros y streaming
│   └── utils/
│       └── rangeParser.js       # Parser y validador de headers HTTP Range según RFC 9110
└── test/
    ├── api.test.js              # Pruebas de integración HTTP (200, 206, 416, HEAD, subcarpetas, CORS, seguridad, credenciales)
    └── rangeParser.test.js      # Pruebas unitarias del parser de rangos de bytes
```

### Stack y dependencias

- **Runtime:** Node.js `>= 20` (ES Modules nativos, `node --watch` para desarrollo y `node --test` para pruebas sin frameworks externos).
- **Framework HTTP:** `express` `^4.21.2`, `cors` `^2.8.5`, `morgan` `^1.10.0`.
- **Integración Google Cloud:** `googleapis` `^144.0.0`.
- **Configuración:** `dotenv` `^16.4.7`.

---

## Diseño técnico interno

### 1. Escaneo recursivo por lotes (BFS)
En [src/services/driveService.js](./src/services/driveService.js), la librería musical puede tener múltiples niveles (por ejemplo: `Música → Género → Artista → Álbum → Pistas`):
- Recorre el árbol nivel por nivel (hasta `MAX_FOLDER_DEPTH = 8`) consultando hasta **20 carpetas padre por petición** (`('id1' in parents or 'id2' in parents ...) and trashed = false`) con `pageSize: 1000`, `supportsAllDrives: true` e `includeItemsFromAllDrives: true`. Esto permite indexar más de 1,000 canciones en pocos segundos y con un consumo mínimo de llamadas a la API.
- La subcarpeta de primer nivel debajo de `GOOGLE_DRIVE_FOLDER_ID` se expone como `genre` (o `"General"` si el archivo está en la raíz), y la ruta completa relativa se expone en `folder` (ej. `"Metal / Maiden / [1980] Iron Maiden"`).
- El orden final usa comparación natural numérica (`localeCompare` con `{ numeric: true, sensitivity: 'base' }`) por `genre → folder → name`.

### 2. Formatos de audio y normalización MIME
Soporta cualquier archivo cuyo `mimeType` comience con `audio/` o cuya extensión pertenezca a:
`.mp3`, `.flac`, `.m4a`, `.wav`, `.ogg`, `.oga`, `.opus`, `.aac`, `.webm`.
- Si Google Drive devuelve `application/octet-stream` para un audio (común con `.flac`), se deduce el MIME correcto por extensión.
- `audio/x-m4a` y `audio/m4a` se normalizan a `audio/mp4` para máxima compatibilidad entre navegadores.

### 3. Streaming parcial RFC 9110 (`Range`)
En [src/utils/rangeParser.js](./src/utils/rangeParser.js) y [src/routes/api.js](./src/routes/api.js):
- Soporta rangos acotados (`bytes=0-1023`), abiertos (`bytes=65536-`) y de sufijo (`bytes=-500`).
- Ajusta `end` a `totalSize - 1` si el rango excede el tamaño del archivo y responde `416 Range Not Satisfiable` con `Content-Range: bytes */<totalSize>` si el rango es inválido o fuera de límites.
- `HEAD /api/stream/:fileId` entrega `Content-Type`, `Accept-Ranges: bytes` y `Content-Length` sin abrir un stream de media en Drive.

### 4. Seguridad y caché
- **Aislamiento de carpeta:** antes de transmitir cualquier `fileId`, `getTrackMetadata()` verifica que el archivo no esté en la papelera, sea un formato de audio soportado y que alguno de sus ancestros coincida con `GOOGLE_DRIVE_FOLDER_ID` (usando `allowedFolderIds` en caché o subiendo por la cadena de `parents` en arranque en frío). Así se bloquea el acceso a archivos fuera de la carpeta de música (`404`).
- **Validación de parámetros:** `fileId` se valida contra `/^[a-zA-Z0-9_-]{5,128}$/` (`400` si es inválido).
- **Caché en memoria:** `tracksCache` (TTL `TRACKS_CACHE_TTL_SECONDS`) y `metadataCache` (TTL `METADATA_CACHE_TTL_SECONDS`, precargado al listar pistas) reducen latencia en *play*/*seek* y protegen las cuotas de Google Drive API.
- **CORS estricto:** `CORS_ORIGIN` acepta uno o varios orígenes separados por coma, elimina barras `/` finales automáticamente y expone los headers de rango necesarios.
- **Parser flexible de credenciales:** `parseServiceAccountJson()` acepta JSON plano, Base64, comillas externas, UTF-8 BOM, saltos de línea accidentales y normaliza `\n` en `private_key`.

---

## Contrato de la API REST

| Método | Ruta | Query / Headers | Respuesta exitosa | Descripción |
| --- | --- | --- | --- | --- |
| `GET` | `/` | — | `200 OK` | Información básica del servicio y mapa de endpoints |
| `GET` | `/api/health` | — | `200 OK` | Estado del servicio y bandera `driveConfigured` |
| `GET` | `/api/tracks` | `?refresh=true`, `?genre=<nombre>` | `200 OK` | Lista de pistas de audio, total, bandera `cached` y array `genres` |
| `HEAD` | `/api/stream/:fileId` | — | `200 OK` | Headers `Content-Type`, `Accept-Ranges: bytes`, `Content-Length` sin cuerpo |
| `GET` | `/api/stream/:fileId` | `Range: bytes=<start>-<end>` (opcional) | `206 Partial Content` / `200 OK` | Stream binario de audio desde Google Drive |

### Ejemplo de respuesta de `GET /api/tracks`

```json
{
  "count": 1203,
  "cached": false,
  "genres": ["Indie", "Metal", "Post punk", "Rock esp", "Vaporwave"],
  "tracks": [
    {
      "id": "1pUMP4uP-cUo8Zt4jNSwbtt3Uxs9oAASO",
      "name": "01 - Prowler.mp3",
      "title": "01 - Prowler",
      "genre": "Metal",
      "folder": "Metal / Maiden / [1980] Iron Maiden [1998 Remastered]",
      "mimeType": "audio/mpeg",
      "size": 9448010,
      "modifiedTime": "2026-09-14T02:16:12.000Z",
      "streamUrl": "/api/stream/1pUMP4uP-cUo8Zt4jNSwbtt3Uxs9oAASO"
    }
  ]
}
```

### Códigos de error manejados

| Código | Motivo |
| --- | --- |
| `400` | `fileId` con formato inválido |
| `403` | Origen bloqueado por CORS o cuenta de servicio sin permisos de lectura en Drive |
| `404` | Ruta inexistente, pista no encontrada o archivo fuera de la carpeta raíz configurada |
| `416` | Header `Range` inválido o fuera del tamaño del archivo |
| `429` | Límite de cuota temporal de Google Drive API (`rateLimitExceeded`) |
| `502` | Error de comunicación o corte del stream con Google Drive |
| `503` | Credenciales sin configurar (`code: "DRIVE_NOT_CONFIGURED"`) o Google Drive API deshabilitada (`accessNotConfigured`) |

---

## Configuración de Google Cloud y Drive

1. Crea un proyecto en [Google Cloud Console](https://console.cloud.google.com/).
   > **Nota sobre organizaciones:** si usas una cuenta corporativa o universitaria de Google Workspace, puede existir la política `iam.disableServiceAccountKeyCreation` que impide descargar claves JSON. Para proyectos personales, crea el proyecto en una cuenta personal `@gmail.com` (**Sin organización**).
2. En **APIs y servicios → Biblioteca**, habilita **Google Drive API**.
3. En **IAM y administración → Cuentas de servicio**, crea una cuenta de servicio (ej. `poison-radio-reader`, sin roles IAM extra en el proyecto).
4. En la cuenta creada → pestaña **Claves → Agregar clave → Crear clave nueva → JSON**, descarga el archivo y guárdalo en `Poison_Radio_Bknd/credentials/` (carpeta ignorada por `.gitignore`).
5. Copia el campo `"client_email"` del JSON (ej. `poison-radio-reader@tu-proyecto.iam.gserviceaccount.com`).
6. En **Google Drive**, abre tu carpeta raíz de música → **Compartir** → pega ese `client_email` con permiso **Lector** (solo lectura). Todos los archivos y subcarpetas heredan acceso de lectura.
7. Copia el ID de la carpeta desde su URL: `https://drive.google.com/drive/folders/<GOOGLE_DRIVE_FOLDER_ID>`.

---

## Variables de entorno

| Variable | Requerida | Valor por defecto | Descripción |
| --- | --- | --- | --- |
| `PORT` | No | `3001` | Puerto HTTP del servidor (Render lo inyecta automáticamente) |
| `NODE_ENV` | No | `development` | `development`, `production` o `test` (en `test` se omite `morgan`) |
| `CORS_ORIGIN` | Sí (prod) | `http://localhost:5173` | Orígenes permitidos separados por coma (ej. `https://tu-app.vercel.app`) |
| `GOOGLE_DRIVE_FOLDER_ID` | Sí | — | ID de la carpeta raíz de música en Google Drive |
| `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | Una de las dos | — | Ruta local o absoluta al archivo JSON (ej. `./credentials/sa.json` o `/etc/secrets/service-account.json`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Una de las dos | — | Contenido del JSON en una línea o codificado en Base64 (ideal para despliegues cloud) |
| `TRACKS_CACHE_TTL_SECONDS` | No | `60` (`600` recomendado en prod) | Segundos de caché para `GET /api/tracks` |
| `METADATA_CACHE_TTL_SECONDS` | No | `300` (`900` recomendado en prod) | Segundos de caché para metadatos por `fileId` |

---

## Ejecución local y pruebas

```bash
# 1. Instalar dependencias
npm install

# 2. Crear archivo de entorno y completar GOOGLE_DRIVE_FOLDER_ID y ruta del JSON
copy .env.example .env

# 3. Ejecutar en modo desarrollo (recarga automática con node --watch)
npm run dev

# 4. Ejecutar suite de pruebas automatizadas (21 tests con node --test)
npm test
```

---

## Despliegue en producción (Render + Vercel)

### Configuración en Render (Web Service)
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Health Check Path:** `/api/health`
- **Environment Variables:**
  - `NODE_ENV=production`
  - `CORS_ORIGIN=https://<tu-frontend>.vercel.app`
  - `GOOGLE_DRIVE_FOLDER_ID=<id_de_tu_carpeta>`
  - `TRACKS_CACHE_TTL_SECONDS=600`
  - `METADATA_CACHE_TTL_SECONDS=900`
  - **Credenciales (elige una opción):**
    - **Opción A (Base64):** define `GOOGLE_SERVICE_ACCOUNT_JSON` con el JSON codificado en Base64 en una sola línea. En Windows PowerShell puedes generarlo y copiarlo al portapapeles sin imprimir la clave con:
      ```powershell
      [Convert]::ToBase64String([IO.File]::ReadAllBytes(".\credentials\tu-clave.json")) | Set-Clipboard
      ```
    - **Opción B (Render Secret File):** crea un Secret File en `/etc/secrets/service-account.json` con el JSON tal cual y define `GOOGLE_SERVICE_ACCOUNT_KEY_FILE=/etc/secrets/service-account.json`.

> En el frontend (Vercel), define `VITE_API_URL=https://<tu-backend>.onrender.com` y haz **Redeploy** para que Vite compile la URL del backend en el bundle.

---

## Ventajas, limitaciones y escalado

- **Ventajas:** evita bloqueos CORS/CORB, soporta *seek* y barra de progreso real (`206`), oculta Google Drive y las credenciales del cliente, usa JavaScript ESM en todo el stack y permite organizar la radio por carpetas de género/artista directamente en Drive.
- **Limitaciones:**
  - Google Drive no es un CDN de streaming: respeta los límites de tráfico y términos de servicio de Google Drive.
  - En el plan gratuito de Render, el contenedor se suspende tras ~15 min de inactividad (el primer arranque en frío tarda ~30–50 s).
- **Ruta de escalado:** si la audiencia concurrente crece, se puede reemplazar únicamente la capa [src/services/driveService.js](./src/services/driveService.js) por almacenamiento de objetos con CDN (**Cloudflare R2** o **Amazon S3**) o un servidor de radio continua (**Icecast**), sin cambiar el contrato REST ni el frontend.
