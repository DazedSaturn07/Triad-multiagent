import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SafeStorageSecretStore } from './safe-secret-store.js';

const storage = vi.hoisted(() => ({
  isAsyncEncryptionAvailable: vi.fn(async () => true),
  getSelectedStorageBackend: vi.fn(() => 'keyring'),
  encryptStringAsync: vi.fn(async (value: string) => Buffer.from(`cipher:${value}`).reverse()),
  decryptStringAsync: vi.fn(async (buffer: Buffer) => ({
    result: Buffer.from(buffer).reverse().toString('utf8').slice(7),
    shouldReEncrypt: false,
  })),
}));
vi.mock('electron', () => ({ safeStorage: storage }));

let folder: string;
let path: string;
let store: SafeStorageSecretStore;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'triad-secret-store-'));
  path = join(folder, 'secrets.json');
  store = new SafeStorageSecretStore(path);
});
afterEach(() => {
  vi.clearAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

it('stores ciphertext and reads it with a fresh store instance', async () => {
  await store.set('constructor', 'test-secret');
  expect(readFileSync(path, 'utf8')).not.toContain('test-secret');
  expect(await new SafeStorageSecretStore(path).get('constructor')).toBe('test-secret');
  expect(await store.delete('constructor')).toBe(true);
  expect(await store.delete('constructor')).toBe(false);
});

it('refreshes stale encryption without restoring credentials removed during a read', async () => {
  await store.set('demo', 'test-secret');
  storage.decryptStringAsync.mockResolvedValueOnce({
    result: 'test-secret',
    shouldReEncrypt: true,
  });
  await expect(store.get('demo')).resolves.toBe('test-secret');
  expect(storage.encryptStringAsync).toHaveBeenCalledTimes(2);
  storage.decryptStringAsync.mockImplementationOnce(async () => {
    await store.delete('demo');
    return { result: 'test-secret', shouldReEncrypt: true };
  });
  await expect(store.get('demo')).resolves.toBeNull();
  expect(await store.list()).toEqual([]);
});

it('refuses the Linux fallback when no real keyring is available', async () => {
  const initial = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux' });
  storage.getSelectedStorageBackend.mockReturnValueOnce('basic_text');
  try {
    await expect(store.set('demo', 'test-secret')).rejects.toThrow(/encryption is not available/);
    expect(storage.encryptStringAsync).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', { value: initial });
  }
});

it('serializes concurrent mutations and recovers from corrupted JSON', async () => {
  await Promise.all([store.set('p1', 'secret-1'), store.set('p2', 'secret-2')]);
  expect(await store.list()).toEqual(expect.arrayContaining(['p1', 'p2']));
  writeFileSync(path, '{corrupted json', 'utf8');
  expect(await store.list()).toEqual([]);
  await store.set('p3', 'secret-3');
  expect(await store.get('p3')).toBe('secret-3');
});
