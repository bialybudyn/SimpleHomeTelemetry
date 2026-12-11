import { AngularNodeAppEngine, createNodeRequestHandler, isMainModule, writeResponseToNodeResponse } from '@angular/ssr/node';
import express from 'express';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { config } from './backend/config';
import { basicAuthMiddleware, isUpgradeAuthorized } from './backend/auth';
import { createBackend, type Backend } from './backend/context';
import { initImgw } from './backend/imgw';
import { startWeatherServices, stopWeatherServices } from './backend/weather/services';
import { createPanelListener } from './backend/tls';
import { devicesRouter } from './backend/routes/devices';
import { inverterRouter } from './backend/routes/inverter';
import { cctvRouter } from './backend/routes/cctv';
import { handleCctvSocket } from './backend/cctv/socket';
import { systemRouter } from './backend/routes/system';
import { weatherRouter } from './backend/routes/weather';
import { wifiRouter } from './backend/routes/wifi';
import { rulesRouter } from './backend/routes/rules';
import { heatingRouter } from './backend/routes/heating';
import { pushRouter } from './backend/routes/push';
import { updateRouter } from './backend/routes/update';

const browserDistFolder = join(import.meta.dirname, '../browser');

/**
 * Backend (baza, sterowniki) startuje tylko przy faktycznym uruchomieniu serwera
 * (`node dist/app/server/server.mjs`) lub w trybie deweloperskim z NG_DEV_BACKEND=1.
 * Podczas `ng build` moduł jest ładowany do ekstrakcji tras — wtedy nie łączymy się z niczym.
 */
const runBackend = isMainModule(import.meta.url) || process.env['NG_DEV_BACKEND'] === '1';
const backend: Backend | null = runBackend ? createBackend() : null;

const app = express();
app.disable('x-powered-by');

if (config.tlsCert && config.tlsKey) {
  // Przeglądarka ma wracać tylko po HTTPS (bez includeSubDomains — panel bywa pod samym IP)
  app.use((_req, res, next) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
}

if (config.panelPassword) {
  const auth = basicAuthMiddleware(config.panelUser, config.panelPassword);
  // Publiczne zasoby PWA bez logowania: Chrome sprawdzając instalowalność pobiera manifest i
  // ikony BEZ poświadczeń — przy 401 uznaje aplikację za nieinstalowalną. To statyczne,
  // niewrażliwe pliki, więc wpuszczamy je przed autoryzacją. Reszta (panel, API) dalej chroniona.
  const publicPwa = new Set(['/manifest.webmanifest', '/sw.js', '/favicon.ico', '/simplehome-ca.crt']);
  app.use((req, res, next) => {
    if (publicPwa.has(req.path) || req.path.startsWith('/icons/') || req.path.startsWith('/fonts/')) return next();
    return auth(req, res, next);
  });
} else if (runBackend) {
  console.warn('[AUTH] PANEL_PASSWORD nie jest ustawione — panel jest dostępny bez logowania dla całej sieci.');
}

app.use(express.json({ limit: '5mb' }));

if (backend) {
  app.use(devicesRouter(backend));
  app.use(wifiRouter(backend));
  app.use(systemRouter(backend));
  app.use(inverterRouter(backend));
  app.use(cctvRouter(backend));
  app.use(weatherRouter());
  app.use(rulesRouter(backend));
  app.use(heatingRouter(backend));
  app.use(pushRouter(backend));
  app.use(updateRouter(backend));
}
app.use('/api', (_req, res) => {
  res.status(404).json({ detail: 'Nieznany endpoint API.' });
});

app.use(express.static(browserDistFolder, { maxAge: '1y', index: false, redirect: false }));

// Panel działa w sieci lokalnej pod dowolnym IP/nazwą hosta. Ograniczenie: zmienna NG_ALLOWED_HOSTS.
const angularApp = new AngularNodeAppEngine({ allowedHosts: ['*'] });
app.use((req, res, next) => {
  angularApp
    .handle(req)
    .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
    .catch(next);
});

if (isMainModule(import.meta.url) && backend) {
  const { server, listener, secure } = createPanelListener(app, { cert: config.tlsCert, key: config.tlsKey });
  if (!secure && config.panelPassword) {
    console.warn('[HTTP] Brak TLS_CERT/TLS_KEY — login i hasło do panelu idą przez sieć otwartym tekstem.');
  }
  const wss = new WebSocketServer({ noServer: true });
  backend.events.attachWebSocketServer(wss);

  // Obraz z kamer: osobne gniazdo, żeby klatki nie szły do wszystkich kart z pulpitem
  const cctvWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const known = req.url === '/ws' || req.url === '/ws/cctv';
    if (!known || !isUpgradeAuthorized(req, config.panelUser, config.panelPassword)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.url === '/ws/cctv') {
      cctvWss.handleUpgrade(req, socket, head, (ws) => handleCctvSocket(ws, backend.cctv));
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'system_hello' }));
      ws.on('message', (data) => {
        if (data.toString().includes('"ping"')) ws.send(JSON.stringify({ type: 'pong', time: new Date().toISOString() }));
      });
    });
  });

  backend.start();
  initImgw();
  startWeatherServices();

  // Np. EADDRINUSE: kończymy proces, żeby systemd pokazał błąd i ponowił start,
  // zamiast zostawić żywy proces bez serwera HTTP (Angular SSR łapie uncaughtException).
  listener.on('error', (err) => {
    console.error(`[HTTP] Nie można uruchomić serwera na ${config.host}:${config.port}:`, err.message);
    process.exit(1);
  });
  listener.listen(config.port, config.host, () => {
    console.log(`[HTTP] Panel SimpleHome działa na ${secure ? 'https' : 'http'}://${config.host}:${config.port} (dane: ${config.dataDir})`);
  });

  const shutdown = (signal: string) => {
    console.log(`[HTTP] ${signal} — zamykanie...`);
    backend.stop();
    stopWeatherServices();
    backend.db.close();
    listener.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} else if (backend) {
  // Tryb deweloperski (ng serve): bez własnego serwera HTTP, zdarzenia przez SSE
  backend.start();
  initImgw();
}

export const reqHandler = createNodeRequestHandler(app);
