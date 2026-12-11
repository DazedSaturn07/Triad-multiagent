import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, session, type IpcMainInvokeEvent } from 'electron';
import {
  IpcSchemas,
  sanitizeStreamText,
  TriadConfigSchema,
  type IpcChannel,
  type ProviderConfig,
  type TriadConfig,
} from '@triad/contracts';
import { buildAdapterRegistry } from '@triad/adapters';
import { TriadOrchestrator } from '@triad/core';
import { GitWorktreeManager } from '@triad/git';
import { SqliteTriadRepository } from '@triad/storage';
import { TypedIpcRouter } from './ipc-router.js';
import { AccountSignIn } from './account-sign-in.js';
import { SafeStorageSecretStore } from './safe-secret-store.js';
import { writeJsonAtomically } from './atomic-json.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const devUrl =
  !app.isPackaged && process.env.TRIAD_DEV_URL === 'http://127.0.0.1:5173'
    ? process.env.TRIAD_DEV_URL
    : null;
const rendererPath = join(__dirname, '..', 'renderer', 'index.html');
const rendererUrl = devUrl ? `${devUrl}/` : pathToFileURL(rendererPath).href;

let mainWindow: BrowserWindow | null = null;
let repo: SqliteTriadRepository | null = null;
let router: TypedIpcRouter | null = null;
let accounts: AccountSignIn | null = null;

function loadPersistedConfig(configPath: string): TriadConfig {
  const defaults = TriadConfigSchema.parse(
    process.env.TRIAD_EXEC_MODE === 'mock' ? { executionMode: 'mock' } : {},
  );
  if (!existsSync(configPath)) return defaults;
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    const parsed = TriadConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : defaults;
  } catch {
    return defaults;
  }
}

/** Ids of providers that are new or whose settings differ between two configs. */
function changedProviderIds(
  before: readonly ProviderConfig[],
  after: readonly ProviderConfig[],
): string[] {
  const previous = new Map(before.map((p) => [p.id, JSON.stringify(p)]));
  return after.filter((p) => previous.get(p.id) !== JSON.stringify(p)).map((p) => p.id);
}

function createOrchestrator(): { repository: SqliteTriadRepository; ipcRouter: TypedIpcRouter } {
  const dataDir = join(app.getPath('userData'), 'triad-data');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'triad.db');
  const configPath = join(dataDir, 'config.json');
  const backupDir = join(dataDir, 'backups');

  let config = loadPersistedConfig(configPath);
  const secrets = new SafeStorageSecretStore(join(dataDir, 'secrets.json'));
  const buildAdapters = (cfg: TriadConfig) =>
    buildAdapterRegistry(cfg.providers, {
      getStoredKey: (providerId) => secrets.get(providerId),
      mock: { delayMs: 350 },
    });

  const repository = new SqliteTriadRepository(dbPath);
  const orchestrator: TriadOrchestrator = new TriadOrchestrator({
    repo: repository,
    git: new GitWorktreeManager(),
    adapters: buildAdapters(config),
    config,
    onConfigUpdated: (next) => {
      const adapters = buildAdapters(next);
      writeJsonAtomically(configPath, next);
      const changed = changedProviderIds(config.providers, next.providers);
      const removed = config.providers.filter((p) => !next.providers.some((n) => n.id === p.id));
      config = next;
      orchestrator.setAdapters(adapters, changed);
      for (const provider of removed) void secrets.delete(provider.id).catch(() => undefined);
    },
    backupDir,
    preferMockExecution: process.env.TRIAD_EXEC_MODE === 'mock',
  });

  orchestrator.reconcileOnStartup();
  accounts = new AccountSignIn(dataDir, orchestrator);
  const ipcRouter = new TypedIpcRouter(orchestrator, {
    secrets,
    accounts,
    // A new key can change a provider's status, so drop its cached probe result.
    onSecretsChanged: (providerId) => orchestrator.setAdapters(buildAdapters(config), [providerId]),
  });
  return { repository, ipcRouter };
}

function registerIpcHandlers(ipcRouter: TypedIpcRouter): void {
  const isTrustedSender = (event: IpcMainInvokeEvent): boolean =>
    event.sender === mainWindow?.webContents &&
    event.senderFrame?.parent === null &&
    event.senderFrame.url === rendererUrl;
  const forbidden = {
    ok: false,
    error: { code: 'INVALID_SENDER', message: 'Untrusted desktop frame.', retryable: false },
  };
  const channels = Object.keys(IpcSchemas) as IpcChannel[];

  for (const channel of channels) {
    ipcMain.handle(`triad:${channel}`, async (event, payload: unknown) => {
      if (!isTrustedSender(event)) return forbidden;
      const sender = event.sender;
      return ipcRouter.handle(channel, payload, {
        send: (evt) => {
          if (!sender.isDestroyed()) {
            sender.send('triad:event', evt);
          }
        },
      });
    });
  }

  ipcMain.handle('triad:dialog.pickRepo', async (event) => {
    if (!isTrustedSender(event)) return forbidden;
    if (!mainWindow) return { ok: true, data: null };
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a Project Folder',
      properties: ['openDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { ok: true, data: null };
    }
    return { ok: true, data: result.filePaths[0] ?? null };
  });
}

function createWindow(): void {
  const preloadPath = join(__dirname, '..', 'preload', 'index.cjs');

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 768,
    minHeight: 600,
    title: 'Triad',
    backgroundColor: '#0b0b0c',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== rendererUrl) e.preventDefault();
  });
  mainWindow.webContents.on('will-redirect', (e) => e.preventDefault());
  mainWindow.webContents.on('did-start-loading', () => router?.cleanupAllSubscriptions());
  mainWindow.webContents.on('render-process-gone', () => router?.cleanupAllSubscriptions());

  mainWindow.on('closed', () => {
    router?.cleanupAllSubscriptions();
    mainWindow = null;
  });

  if (devUrl) {
    void mainWindow.loadURL(rendererUrl);
  } else {
    void mainWindow.loadFile(rendererPath);
  }
}

function startDesktop(): void {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = devUrl
      ? "default-src 'self' http://127.0.0.1:5173 ws://127.0.0.1:5173; script-src 'self' 'unsafe-inline' http://127.0.0.1:5173; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none';"
      : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none';";

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });

  const booted = createOrchestrator();
  repo = booted.repository;
  router = booted.ipcRouter;
  registerIpcHandlers(router);
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (!mainWindow) {
      if (app.isReady() && router) createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  void app
    .whenReady()
    .then(startDesktop)
    .catch((error: unknown) => {
      const message = sanitizeStreamText(
        error instanceof Error ? error.message : String(error),
        500,
      );
      dialog.showErrorBox('Triad could not start', message);
      app.quit();
    });
} else {
  app.quit();
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  void accounts?.cancel();
  router?.cleanupAllSubscriptions();
  repo?.close();
});
