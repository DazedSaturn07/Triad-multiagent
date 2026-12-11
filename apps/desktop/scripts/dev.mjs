/* global process, fetch, setTimeout */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const devUrl = 'http://127.0.0.1:5173';

async function waitForServer(url, server, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error('Vite exited before the renderer became ready.');
    }
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Retry until Vite binds
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Vite dev server did not become ready at ${url}`);
}

const viteEntry = resolve(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
const viteProc = spawn(process.execPath, [viteEntry, '--port', '5173', '--strictPort'], {
  cwd: desktopDir,
  shell: false,
  stdio: 'inherit',
});

let electronProc;
const shutdown = () => {
  viteProc.kill();
  electronProc?.kill();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await waitForServer(devUrl, viteProc);
  const electronExe = require('electron');
  electronProc = spawn(String(electronExe), [desktopDir], {
    cwd: desktopDir,
    shell: false,
    stdio: 'inherit',
    env: { ...process.env, TRIAD_DEV_URL: devUrl },
  });
  process.exitCode = await new Promise((resolveDone, reject) => {
    electronProc.once('error', reject);
    electronProc.once('close', (code) => resolveDone(code ?? 0));
  });
} finally {
  shutdown();
}
