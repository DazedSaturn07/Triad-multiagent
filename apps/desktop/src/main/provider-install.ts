import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { SubscriptionVendor } from '@triad/contracts';
import { resolveExecutable, runProbeCommand } from '@triad/adapters';
import { OrchestratorError } from '@triad/core';

const WINGET_IDS = { codex: 'OpenAI.Codex', claude: 'Anthropic.ClaudeCode' } as const;
const GOOGLE_MANIFEST =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/';
const MAX_CLI_BYTES = 700 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

export async function installProviderCli(
  vendor: SubscriptionVendor,
  dataDir: string,
): Promise<void> {
  if (process.platform !== 'win32') {
    throw new OrchestratorError(
      'INSTALL_WINDOWS_ONLY',
      'Use the provider installation guide on this platform.',
    );
  }
  if (vendor === 'antigravity') {
    const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : null;
    if (!arch) {
      throw new OrchestratorError(
        'UNSUPPORTED_ARCH',
        'Google Antigravity requires 64-bit Windows.',
      );
    }
    await installAntigravity(dataDir, arch);
    return;
  }
  const winget = resolveExecutable('winget');
  if (!winget)
    throw new OrchestratorError(
      'WINGET_MISSING',
      'Windows Package Manager is unavailable. Open the provider installation guide.',
    );
  const result = await runProbeCommand(
    winget,
    [
      'install',
      '--id',
      WINGET_IDS[vendor],
      '--exact',
      '--source',
      'winget',
      '--scope',
      'user',
      '--silent',
      '--disable-interactivity',
      '--accept-source-agreements',
      '--accept-package-agreements',
    ],
    240_000,
  );
  if (result.exitCode !== 0) {
    throw new OrchestratorError(
      'CLI_INSTALL_FAILED',
      result.timedOut
        ? 'Windows Package Manager timed out. Open the provider installation guide.'
        : 'Windows Package Manager could not finish. Open the provider installation guide.',
    );
  }
}

export async function installAntigravity(
  dataDir: string,
  arch: 'amd64' | 'arm64',
  request: typeof fetch = fetch,
): Promise<void> {
  const signal = AbortSignal.timeout(240_000);
  const manifestResponse = await request(GOOGLE_MANIFEST + 'windows_' + arch + '.json', {
    redirect: 'error',
    signal,
  });
  if (!manifestResponse.ok || !manifestResponse.body)
    throw new OrchestratorError('CLI_INSTALL_FAILED', 'Google’s release manifest is unavailable.');
  const manifestReader = manifestResponse.body.getReader();
  const manifestChunks: Uint8Array[] = [];
  let manifestSize = 0;
  try {
    for (;;) {
      const { done, value } = await manifestReader.read();
      if (done) break;
      manifestSize += value.byteLength;
      if (manifestSize > MAX_MANIFEST_BYTES) {
        throw new OrchestratorError(
          'CLI_INSTALL_FAILED',
          'Google’s release manifest is too large.',
        );
      }
      manifestChunks.push(value);
    }
  } finally {
    await manifestReader.cancel().catch(() => undefined);
  }
  let manifest: { url?: unknown; sha512?: unknown } | null;
  try {
    manifest = JSON.parse(Buffer.concat(manifestChunks).toString('utf8')) as {
      url?: unknown;
      sha512?: unknown;
    } | null;
  } catch {
    throw new OrchestratorError(
      'CLI_INSTALL_FAILED',
      'Google’s release manifest is not valid JSON.',
    );
  }
  if (
    typeof manifest?.url !== 'string' ||
    typeof manifest.sha512 !== 'string' ||
    !/^[a-f0-9]{128}$/i.test(manifest.sha512)
  ) {
    throw new OrchestratorError('CLI_INSTALL_FAILED', 'Google’s release manifest is incomplete.');
  }
  let url: URL;
  try {
    url = new URL(manifest.url);
  } catch {
    throw new OrchestratorError(
      'CLI_INSTALL_FAILED',
      'Google’s release manifest contains an invalid download URL.',
    );
  }
  if (
    url.protocol !== 'https:' ||
    url.origin !== 'https://storage.googleapis.com' ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    !/^\/[a-z0-9._-]+\/.+\.exe$/i.test(url.pathname)
  ) {
    throw new OrchestratorError(
      'CLI_INSTALL_FAILED',
      'Google’s release download has an unexpected origin.',
    );
  }
  const response = await request(url, { redirect: 'error', signal });
  if (!response.ok || !response.body)
    throw new OrchestratorError('CLI_INSTALL_FAILED', 'The Antigravity download did not start.');
  if (Number(response.headers.get('content-length')) > MAX_CLI_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new OrchestratorError(
      'CLI_INSTALL_FAILED',
      'The Antigravity download exceeds the size limit.',
    );
  }

  const binDir = join(dataDir, 'bin');
  await mkdir(binDir, { recursive: true });
  const staging = join(binDir, 'agy-' + randomUUID() + '.download');
  const file = await open(staging, 'wx', 0o600);
  try {
    const reader = response.body.getReader();
    const checksum = createHash('sha512');
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_CLI_BYTES) {
          throw new OrchestratorError(
            'CLI_INSTALL_FAILED',
            'The Antigravity download exceeds the size limit.',
          );
        }
        checksum.update(value);
        await file.write(value);
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      await file.close();
    }
    if (checksum.digest('hex') !== manifest.sha512.toLowerCase()) {
      throw new OrchestratorError(
        'CLI_INSTALL_FAILED',
        'The Antigravity checksum did not match Google’s release manifest.',
      );
    }
    try {
      await rename(staging, join(binDir, 'agy.exe'));
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String(err.code) : '';
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        throw new OrchestratorError(
          'CLI_INSTALL_FAILED',
          'Could not replace agy.exe because it is currently in use. Close running Antigravity sessions and try again.',
        );
      }
      throw err;
    }
  } finally {
    await rm(staging, { force: true });
  }
}
