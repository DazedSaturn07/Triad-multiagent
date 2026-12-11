import { readFileSync } from 'node:fs';
import { safeStorage } from 'electron';
import { writeJsonAtomically } from './atomic-json.js';

/** Stores API credentials in the main process. The renderer receives only status. */
export interface SecretStore {
  isAvailable(): Promise<boolean>;
  get(providerId: string): Promise<string | null>;
  set(providerId: string, secret: string): Promise<void>;
  delete(providerId: string): Promise<boolean>;
  list(): Promise<string[]>;
}

/**
 * API keys encrypted with Electron safeStorage (DPAPI on Windows, Keychain on macOS, the
 * desktop keyring on Linux) and kept as base64 in a JSON file. Uses the asynchronous
 * safeStorage API; the synchronous one is deprecated in Electron 45 and removed in 46.
 */
export class SafeStorageSecretStore implements SecretStore {
  constructor(private readonly filePath: string) {}

  async isAvailable(): Promise<boolean> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    // On Linux without a keyring, safeStorage falls back to a hardcoded password.
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text';
  }

  async get(providerId: string): Promise<string | null> {
    if (!(await this.isAvailable())) return null;
    const encoded = this.read().get(providerId);
    if (!encoded) return null;
    try {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
        Buffer.from(encoded, 'base64'),
      );
      const replacement = shouldReEncrypt ? await safeStorage.encryptStringAsync(result) : null;
      const data = this.read();
      if (data.get(providerId) !== encoded) return null;
      if (replacement) {
        data.set(providerId, replacement.toString('base64'));
        this.write(data);
      }
      return result;
    } catch {
      // Unreadable after an OS profile change; the user has to store the key again.
      return null;
    }
  }

  async set(providerId: string, secret: string): Promise<void> {
    if (!(await this.isAvailable())) {
      throw new Error(
        'OS encryption is not available on this machine. Set the key in an environment variable instead.',
      );
    }
    const encrypted = await safeStorage.encryptStringAsync(secret);
    const data = this.read();
    data.set(providerId, encrypted.toString('base64'));
    this.write(data);
  }

  async delete(providerId: string): Promise<boolean> {
    const data = this.read();
    if (!data.delete(providerId)) return false;
    this.write(data);
    return true;
  }

  async list(): Promise<string[]> {
    return [...this.read().keys()];
  }

  private read(): Map<string, string> {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
      return new Map(
        Object.entries(parsed).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return new Map();
      throw error;
    }
  }

  private write(data: Map<string, string>): void {
    writeJsonAtomically(this.filePath, Object.fromEntries(data));
  }
}
