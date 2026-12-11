import type { ApiProtocol, ApiProviderConfig, ProviderConfig } from '@triad/contracts';

export interface ApiPreset {
  readonly key: string;
  readonly label: string;
  readonly protocol: ApiProtocol;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
  readonly local: boolean;
}

/** Endpoints verified against each provider's OpenAI-compatibility or API documentation. */
export const API_PRESETS: readonly ApiPreset[] = [
  {
    key: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    local: false,
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    local: false,
  },
  {
    key: 'gemini-api',
    label: 'Google Gemini',
    protocol: 'openai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GEMINI_API_KEY',
    local: false,
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    local: false,
  },
  {
    key: 'groq',
    label: 'Groq',
    protocol: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnv: 'GROQ_API_KEY',
    local: false,
  },
  {
    key: 'mistral',
    label: 'Mistral',
    protocol: 'openai',
    baseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnv: 'MISTRAL_API_KEY',
    local: false,
  },
  {
    key: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    baseUrl: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    local: false,
  },
  {
    key: 'ollama',
    label: 'Ollama',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: '',
    local: true,
  },
  {
    key: 'lmstudio',
    label: 'LM Studio',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:1234/v1',
    apiKeyEnv: '',
    local: true,
  },
  {
    key: 'custom',
    label: 'Custom endpoint',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8000/v1',
    apiKeyEnv: '',
    local: true,
  },
];

export const CLI_LABELS: Record<string, string> = {
  codex: 'Codex CLI',
  claude: 'Claude Code',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity CLI',
  mock: 'Offline mock worker',
};

export function providerLabel(provider: ProviderConfig): string {
  return provider.label || CLI_LABELS[provider.id] || provider.id;
}

/** Resolves a provider id to its human-friendly configured label or built-in name. */
export function resolveProviderLabel(providers: readonly ProviderConfig[], id: string): string {
  const configured = providers.find((entry) => entry.id === id);
  return configured ? providerLabel(configured) : (CLI_LABELS[id] ?? id);
}

/** Creates an API provider from a preset with an id that does not clash with existing ones. */
export function providerFromPreset(
  preset: ApiPreset,
  existing: readonly ProviderConfig[],
): ApiProviderConfig {
  const taken = new Set(existing.map((p) => p.id));
  let id = preset.key;
  for (let n = 2; taken.has(id); n += 1) id = `${preset.key}-${n}`;
  return {
    id,
    type: 'api',
    label: id === preset.key ? preset.label : `${preset.label} ${id.slice(preset.key.length + 1)}`,
    protocol: preset.protocol,
    baseUrl: preset.baseUrl,
    model: '',
    apiKeyEnv: preset.apiKeyEnv,
    maxOutputTokens: 16_384,
    enabled: true,
  };
}
