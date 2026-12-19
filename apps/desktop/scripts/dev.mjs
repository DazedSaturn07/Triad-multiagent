/* global process, fetch, setTimeout, AbortSignal, clearTimeout, console */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { terminateProcessTree } from '@triad/core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const devUrl = 'http://127.0.0.1:5173';

function waitForViteReady(server, timeoutMs = 20_000) {
  return new Promise((resolveReady, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolveReady();
    };
    const timer = setTimeout(
      () => finish(new Error(`Vite dev server did not become ready at ${devUrl}`)),
      timeoutMs,
    );
    const onData = (chunk) => {
      process.stdout.write(chunk);
      buffer = (buffer + chunk.toString('utf8')).slice(-4096);
      if (buffer.includes('127.0.0.1:5173')) {
        void fetch(devUrl, { signal: AbortSignal.timeout(2_000) })
          .then((res) => {
            if (res.ok && server.exitCode === null && server.signalCode === null) finish();
          })
          .catch(() => undefined);
      }
    };
    server.stdout?.on('data', onData);
    server.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    server.once('error', (err) => finish(err));
    server.once('exit', () => finish(new Error('Vite exited before the renderer became ready.')));
  });
}

const viteEntry = resolve(dirname(require.resolve('vite/package.json')), 'bin', 'vite.js');
const viteProc = spawn(
  process.execPath,
  [viteEntry, '--host', '127.0.0.1', '--port', '5173', '--strictPort'],
  {
    cwd: desktopDir,
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
viteProc.on('error', (err) => {
  console.error('Vite failed to start:', err.message);
});

let electronProc;
const shutdown = () => {
  void terminateProcessTree(viteProc).catch(() => undefined);
  if (electronProc) void terminateProcessTree(electronProc).catch(() => undefined);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

try {
  await waitForViteReady(viteProc);
  const electronExe = require('electron');
  electronProc = spawn(String(electronExe), [desktopDir], {
    cwd: desktopDir,
    shell: false,
    detached: process.platform !== 'win32',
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
