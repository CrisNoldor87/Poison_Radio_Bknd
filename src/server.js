import { loadConfig } from './config/env.js';
import { createApp } from './app.js';
import { createDriveService } from './services/driveService.js';

const config = loadConfig();
const driveService = createDriveService(config);
const app = createApp(config, { driveService });

const server = app.listen(config.port, () => {
  const driveStatus = driveService.getConfigurationStatus();
  console.log(`\n[Schizoid Radio Backend] Escuchando en http://localhost:${config.port}`);
  console.log(`[CORS] Orígenes permitidos: ${config.corsOrigins.join(', ')}`);
  console.log(`[Admin] Usuario configurado: ${config.adminUsername}`);
  console.log(`[Clips] Directorio de grabaciones: ${config.clipsStorageDir}`);

  if (driveStatus.configured) {
    console.log(`[Google Drive] Carpeta configurada: ${config.googleDriveFolderId}`);
  } else {
    console.warn('[Google Drive] Pendiente de configuración:');
    for (const item of driveStatus.missing) {
      console.warn(`  - ${item}`);
    }
    console.warn('  Copia .env.example a .env y sigue las instrucciones de README.md.\n');
  }
});

function shutdown(signal) {
  console.log(`\nRecibida señal ${signal}, cerrando servidor de Schizoid Radio...`);
  app.locals.services?.broadcastService?.stop();
  server.close(() => {
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
