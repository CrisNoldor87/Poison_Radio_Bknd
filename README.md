# Poison Radio — Backend (Express + Google Drive API v3)

Proxy de streaming de audio en **Node.js + Express** que conecta el frontend React con una carpeta de música en **Google Drive** mediante una **cuenta de servicio de Google Cloud** (solo lectura).

## Arquitectura y flujo

1. `GET /api/tracks` lista los archivos de audio dentro de la carpeta configurada en Google Drive (con caché en memoria para cuidar las cuotas de la API).
2. `GET /api/stream/:fileId` valida que el archivo pertenezca a la carpeta de música configurada, reenvía el header `Range` a Google Drive API v3 (`responseType: 'stream'`) y responde con:
   - `206 Partial Content`
   - `Content-Range`
   - `Accept-Ranges: bytes`
   - `Content-Length`
   - `Content-Type`
3. `HEAD /api/stream/:fileId` devuelve únicamente los metadatos HTTP (`Accept-Ranges`, `Content-Length`, `Content-Type`) sin abrir un stream de media.
4. El navegador nunca accede directamente a enlaces de Google Drive, evitando bloqueos CORS/CORB y habilitando barra de progreso y *seek*.

## Configuración de Google Cloud (paso a paso)

1. Ve a [Google Cloud Console](https://console.cloud.google.com/) y crea un proyecto (o selecciona uno existente).
2. En **APIs y servicios → Biblioteca**, busca y habilita **Google Drive API**.
3. Ve a **IAM y administración → Cuentas de servicio** y crea una nueva cuenta de servicio (por ejemplo, `poison-radio-reader`).
4. Abre la cuenta de servicio creada, ve a la pestaña **Claves → Agregar clave → Crear clave nueva → JSON** y guarda el archivo descargado en:
   ```text
   Poison_Radio_Bknd/credentials/service-account.json
   ```
   > Este directorio está ignorado por `.gitignore`; nunca subas el JSON a Git.
5. Copia el correo `client_email` que aparece dentro del JSON (algo como `poison-radio-reader@tu-proyecto.iam.gserviceaccount.com`).
6. En **Google Drive**, abre tu carpeta de música, haz clic en **Compartir**, pega el `client_email` y asígnale el rol **Lector** (solo lectura).
7. Copia el **ID de la carpeta** desde la URL de Google Drive:
   ```text
   https://drive.google.com/drive/folders/ESTE_ES_EL_ID_DE_LA_CARPETA
   ```

## Instalación y ejecución local

```bash
npm install
copy .env.example .env
```

Edita `.env` con tus valores:

```env
PORT=3001
CORS_ORIGIN=http://localhost:5173
GOOGLE_DRIVE_FOLDER_ID=tu_folder_id_aqui
GOOGLE_SERVICE_ACCOUNT_KEY_FILE=./credentials/service-account.json
```

> Para despliegues en nube (Render, Railway, Fly.io, etc.) donde no quieras montar archivos JSON, puedes usar `GOOGLE_SERVICE_ACCOUNT_JSON` con el JSON en una línea o codificado en Base64.

Inicia el servidor en modo desarrollo:

```bash
npm run dev
```

Ejecuta las pruebas automatizadas:

```bash
npm test
```

## Endpoints

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/api/health` | Estado del servicio y verificación de configuración de Drive |
| `GET` | `/api/tracks` | Lista de archivos de audio (soporta `?refresh=true` para omitir caché) |
| `GET` | `/api/stream/:fileId` | Proxy de streaming de audio con soporte `Range` / `206 Partial Content` |
| `HEAD` | `/api/stream/:fileId` | Metadatos de tamaño y tipo MIME sin consumir stream |

## Notas y limitaciones

- Google Drive no es un CDN de streaming: para tráfico alto o muchos oyentes concurrentes conviene migrar el almacenamiento de audio a **Cloudflare R2**, **Amazon S3** o un servidor **Icecast**.
- Respeta siempre los límites de cuotas y términos de servicio de Google Drive.
