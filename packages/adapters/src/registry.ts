import { CLI_PROVIDER_IDS, type ProviderConfig } from '@triad/contracts';
import { ApiModelAdapter } from './api-adapter.js';
import { createCliAdapter } from './cli-adapters.js';
import { MockAgentAdapter, type MockWorkerOptions } from './mock-adapter.js';
import type { AgentAdapter } from './types.js';

export interface AdapterRegistryOptions {
  /** Returns an API key stored by the host for a provider id. */
  readonly getStoredKey?: (providerId: string) => Promise<string | null> | string | null;
  readonly mock?: MockWorkerOptions;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Builds one adapter per enabled provider, plus the offline mock worker. Any combination
 * works: a single CLI, several API models, local models only, or none (mock mode).
 */
export function buildAdapterRegistry(
  providers: readonly ProviderConfig[],
  options: AdapterRegistryOptions = {},
): Map<string, AgentAdapter> {
  const registry = new Map<string, AgentAdapter>();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    if (provider.type === 'cli') {
      const adapter = provider.adapter ?? CLI_PROVIDER_IDS.find((id) => id === provider.id);
      if (!adapter) throw new Error(`Missing CLI adapter for provider "${provider.id}".`);
      registry.set(
        provider.id,
        createCliAdapter(adapter, {
          id: provider.id,
          label: provider.label,
          binary: provider.binary,
          model: provider.model,
          codexHome: adapter === 'codex' ? provider.codexHome : undefined,
          claudeHome: adapter === 'claude' ? provider.claudeHome : undefined,
          antigravityHome: adapter === 'antigravity' ? provider.antigravityHome : undefined,
        }),
      );
      continue;
    }
    registry.set(
      provider.id,
      new ApiModelAdapter({
        id: provider.id,
        label: provider.label,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        model: provider.model,
        apiKeyEnv: provider.apiKeyEnv,
        maxOutputTokens: provider.maxOutputTokens,
        getStoredKey: () => options.getStoredKey?.(provider.id) ?? null,
        fetchImpl: options.fetchImpl,
      }),
    );
  }
  registry.set('mock', new MockAgentAdapter(options.mock ?? { delayMs: 350 }));
  return registry;
}
