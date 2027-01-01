import { AngularNodeAppEngine, createNodeRequestHandler, isMainModule, writeResponseToNodeResponse } from '@angular/ssr/node';
import express from 'express';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { config } from './backend/config';
import { PanelAuth, accountsRouter, loginRouter, clientIp } from './backend/auth';
import { createBackend, type Backend } from './backend/context';
import { initImgw } from './backend/imgw';
import { startWeatherServices, stopWeatherServices } from './backend/weather/services';
import { createPanelListener } from './backend/tls';
import { devicesRouter } from './backend/routes/devices';
import { inverterRouter } from './backend/routes/inverter';
import { cctvRouter } from './backend/routes/cctv';
import { announceRouter } from './backend/routes/announce';
import { stormRouter, weatherAlertsRouter } from './backend/routes/weather-alerts';
import { handleCctvSocket } from './backend/cctv/socket';
import { handleVoiceSocket } from './backend/voice/socket';
import { systemRouter } from './backend/routes/system';
import { weatherRouter } from './backend/routes/weather';
import { wifiRouter } from './backend/routes/wifi';
import { tvRouter } from './backend/routes/tv';
import { rulesRouter } from './backend/routes/rules';
import { armRouter } from './backend/routes/arm';
import { heatingRouter } from './backend/routes/heating';
import { pushRouter } from './backend/routes/push';
import { updateRouter } from './backend/routes/update';
import { appUpdateRouter } from './backend/routes/app-update';
import { voiceRouter } from './backend/routes/voice';
import { uptimeRouter } from './backend/routes/uptime';
import { presenceRouter } from './backend/routes/presence';
import { chatRouter } from './backend/routes/chat';
import { calendarRouter } from './backend/routes/calendar';
import { assistantPluginRouter, assistantRouter } from './backend/routes/assistant';
import { dashboardRouter } from './backend/routes/dashboard';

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

const auth = backend ? new PanelAuth(backend.accounts, { secureCookies: !!(config.tlsCert && config.tlsKey) }) : null;
if (auth) {
  // Aktualizacja ze starego logowania HTTP Basic: pierwsze konto = dotychczasowe PANEL_USER/PANEL_PASSWORD
  auth.ready = backend!.accounts.seedFromEnv(config.panelUser, config.panelPassword).then((acc) => {
    if (acc) console.log(`[AUTH] Utworzono konto administratora „${acc.username}” z PANEL_USER/PANEL_PASSWORD.`);
    else if (!auth.enabled) console.warn('[AUTH] Brak kont — panel jest dostępny bez logowania. Utwórz konto w Ustawienia serwera → Konta.');
  }).catch((err) => console.error('[AUTH] Nie udało się utworzyć konta z PANEL_PASSWORD:', err));
  auth.device = (id) => backend!.registry.get(id);
  app.use(assistantPluginRouter(backend!));
  app.use(loginRouter(auth));
  app.use(auth.middleware());
  // Obecność domowników: zapamiętaj, z jakiego adresu (dom / poza domem) konto rozmawia z panelem.
  app.use((req, _res, next) => {
    if (req.account && backend) backend.presence.observe(req.account.id, clientIp(req));
    next();
  });
}

app.use(express.json({ limit: '5mb' }));
if (auth) app.use(accountsRouter(auth));

if (backend) {
  app.use(devicesRouter(backend));
  app.use(wifiRouter(backend));
  app.use(tvRouter(backend));
  app.use(systemRouter(backend));
  app.use(inverterRouter(backend));
  app.use(cctvRouter(backend));
  app.use(announceRouter(backend));
  app.use(weatherAlertsRouter(backend));
  app.use(stormRouter(backend));
  app.use(weatherRouter());
  app.use(rulesRouter(backend));
  app.use(armRouter(backend));
  app.use(heatingRouter(backend));
  app.use(pushRouter(backend));
  app.use(updateRouter(backend));
  app.use(appUpdateRouter(undefined, backend.notifier));
  app.use(voiceRouter(backend));
  app.use(uptimeRouter(backend));
  app.use(presenceRouter(backend));
  app.use(chatRouter(backend));
  app.use(calendarRouter(backend));
  app.use(dashboardRouter(backend));
  app.use(assistantRouter(backend));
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
  if (!secure && auth?.enabled) {
    console.warn('[HTTP] Brak TLS_CERT/TLS_KEY — login i hasło do panelu idą przez sieć otwartym tekstem.');
  }
  const wss = new WebSocketServer({ noServer: true });
  backend.events.attachWebSocketServer(wss);

  // Obraz z kamer: osobne gniazdo, żeby klatki nie szły do wszystkich kart z pulpitem
  const cctvWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  // Mikrofon przeglądarki / aplikacji dla „hej dom”: PCM w małych kawałkach
  const voiceWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', async (req, socket, head) => {
    const known = req.url === '/ws' || req.url === '/ws/cctv' || req.url === '/ws/voice';
    const check = known ? await auth!.upgradeCheck(req).catch(() => ({ ok: false as const, filter: undefined })) : { ok: false as const, filter: undefined };
    if (!check.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.url === '/ws/voice') {
      voiceWss.handleUpgrade(req, socket, head, (ws) =>
        handleVoiceSocket(ws, {
          listener: backend.cameraListener,
          synth: (text) => (backend.tts.available() ? backend.tts.synth(text, backend.announcer.settings().voice, false) : Promise.resolve(null)),
          access: check.access ?? null,
        }),
      );
      return;
    }
    if (req.url === '/ws/cctv') {
      cctvWss.handleUpgrade(req, socket, head, (ws) => handleCctvSocket(ws, backend.cctv));
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (check.filter) backend.events.setClientFilter(ws, check.filter);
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
    // Otwarte podglądy kamer i pulpity mają liczniki czytające bazę — rozłączamy je od razu
    for (const c of [...cctvWss.clients, ...voiceWss.clients, ...wss.clients]) c.terminate();
    // Bazę zamykamy dopiero, gdy nie ma już żadnego zapytania HTTP (keep-alive z przeglądarek)
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        backend.db.close();
      } catch {
        // już zamknięta
      }
      process.exit(0);
    };
    listener.close(finish);
    server.closeIdleConnections();
    setTimeout(finish, 3000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
} else if (backend) {
  // Tryb deweloperski (ng serve): bez własnego serwera HTTP, zdarzenia przez SSE
  backend.start();
  initImgw();
}

export const reqHandler = createNodeRequestHandler(app);
