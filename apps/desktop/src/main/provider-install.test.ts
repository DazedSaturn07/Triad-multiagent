import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installAntigravity } from './provider-install.js';

const url = 'https://storage.googleapis.com/test-fixture/agy.exe';
const binary = 'test binary bytes';
const sha512 = createHash('sha512').update(binary).digest('hex');
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'triad-installer-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it('installs only verified bytes and rejects redirects on both requests', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ url, sha512 }))
    .mockResolvedValueOnce(new Response(binary));
  await installAntigravity(folder, 'amd64', request);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenNthCalledWith(
    1,
    expect.stringMatching(/windows_amd64\.json$/),
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(request).toHaveBeenNthCalledWith(
    2,
    new URL(url),
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(readFileSync(join(folder, 'bin', 'agy.exe'), 'utf8')).toBe(binary);
});

it('checks the download origin and bounds manifest and download sizes', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ url: 'https://example.test/agy.exe', sha512 }));
  await expect(installAntigravity(folder, 'amd64', request)).rejects.toThrow(/unexpected origin/);
  expect(request).toHaveBeenCalledTimes(1);
  request.mockResolvedValueOnce(new Response('x'.repeat(65_537)));
  await expect(installAntigravity(folder, 'amd64', request)).rejects.toThrow(
    /manifest is too large/,
  );
  request
    .mockResolvedValueOnce(Response.json({ url, sha512 }))
    .mockResolvedValueOnce(new Response(binary, { headers: { 'content-length': '735000000' } }));
  await expect(installAntigravity(folder, 'amd64', request)).rejects.toThrow(/size limit/);
  expect(readdirSync(folder)).toEqual([]);
});

it('removes staged downloads when checksums disagree', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ url, sha512 }))
    .mockResolvedValueOnce(new Response('wrong bytes'));
  await expect(installAntigravity(folder, 'amd64', request)).rejects.toThrow(/checksum/);
  expect(readdirSync(join(folder, 'bin'))).toEqual([]);
});

it('wraps malformed manifests and invalid URLs in OrchestratorError', async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('not-json'))
    .mockResolvedValueOnce(
      Response.json({ url: 'https://storage.googleapis.com/b/not-exe.bin', sha512 }),
    );
  await expect(installAntigravity(folder, 'amd64', request)).rejects.toMatchObject({
    code: 'CLI_INSTALL_FAILED',
  });
  await expect(installAntigravity(folder, 'amd64', request)).rejects.toMatchObject({
    code: 'CLI_INSTALL_FAILED',
  });
});
