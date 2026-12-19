import type { ReactNode } from 'react';
import { useState } from 'react';
import type { CapabilityReport, ProviderConfig } from '@triad/contracts';
import { Plus, Trash2 } from 'lucide-react';
import { API_PRESETS, providerFromPreset, providerLabel } from '../lib/providers.js';
import { StatusBadge } from './StatusBadge.js';
import { Button, ConfirmDangerButton, Mono } from './ui.js';

interface ProvidersEditorProps {
  providers: ProviderConfig[];
  /** Providers as last saved; keys can only be stored for saved API providers. */
  savedIds: ReadonlySet<string>;
  capabilities: CapabilityReport[];
  secretStatus: { available: boolean; storedProviderIds: string[] };
  onChange: (providers: ProviderConfig[]) => void;
  onSetApiKey: (providerId: string, apiKey: string) => Promise<boolean>;
  onClearApiKey: (providerId: string) => Promise<void>;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs text-fg-muted">{label}</span>
      {children}
      {hint && <span className="block text-2xs text-fg-subtle">{hint}</span>}
    </label>
  );
}

function ApiKeyControl({
  providerId,
  envName,
  saved,
  stored,
  available,
  onSet,
  onClear,
}: {
  providerId: string;
  envName: string;
  saved: boolean;
  stored: boolean;
  available: boolean;
  onSet: (providerId: string, apiKey: string) => Promise<boolean>;
  onClear: (providerId: string) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const source = stored
    ? 'A key is stored with OS encryption.'
    : envName
      ? `No stored key. Triad reads ${envName} if it is set.`
      : 'No key. Local servers usually do not need one.';

  return (
    <div className="space-y-1.5">
      <span className="text-xs text-fg-muted">API key</span>
      <div className="flex gap-2">
        <input
          type="password"
          value={value}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setValue(e.target.value)}
          placeholder={stored ? 'Replace stored key' : 'Paste key'}
          aria-label={`API key for ${providerId}`}
          disabled={!saved || !available || busy}
          className="field font-mono text-xs"
        />
        <Button
          disabled={!saved || !available || busy || value.trim().length < 8}
          onClick={async () => {
            setBusy(true);
            const ok = await onSet(providerId, value.trim());
            setBusy(false);
            if (ok) setValue('');
          }}
        >
          Store
        </Button>
        {stored && (
          <ConfirmDangerButton
            label="Remove"
            confirmLabel="Confirm remove"
            onConfirm={() => onClear(providerId)}
          />
        )}
      </div>
      <span className="block text-2xs text-fg-subtle">
        {!saved
          ? 'Save settings before storing a key for a new provider.'
          : !available
            ? `OS encryption is unavailable here. ${envName ? `Set ${envName} instead.` : 'Use an environment variable instead.'}`
            : source}
      </span>
    </div>
  );
}

export function ProvidersEditor({
  providers,
  savedIds,
  capabilities,
  secretStatus,
  onChange,
  onSetApiKey,
  onClearApiKey,
}: ProvidersEditorProps) {
  const [presetKey, setPresetKey] = useState(API_PRESETS[0]?.key ?? 'openai');
  const caps = new Map(capabilities.map((c) => [c.provider, c]));
  const update = (index: number, next: ProviderConfig) =>
    onChange(providers.map((p, i) => (i === index ? next : p)));

  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Connection settings</h2>
          <p className="text-xs text-fg-muted">
            Choose models, edit provider details, or add a hosted API or local model.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={presetKey}
            onChange={(e) => setPresetKey(e.target.value)}
            aria-label="Provider to add"
            className="field w-48"
          >
            <optgroup label="API and local models">
              {API_PRESETS.map((preset) => (
                <option key={preset.key} value={preset.key}>
                  {preset.label}
                  {preset.local ? ' (local)' : ''}
                </option>
              ))}
            </optgroup>
          </select>
          <Button
            onClick={() => {
              const preset = API_PRESETS.find((p) => p.key === presetKey);
              if (preset) onChange([...providers, providerFromPreset(preset, providers)]);
            }}
          >
            <Plus /> Add API or local model
          </Button>
        </div>
      </div>

      <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
        {providers.map((provider, index) => {
          const cap = caps.get(provider.id);
          const models = cap?.models ?? [];
          const listId = `models-${provider.id}`;
          const managed =
            provider.type === 'cli' &&
            Boolean(
              provider.codexHome || provider.claudeHome || provider.adapter === 'antigravity',
            );
          return (
            <li key={provider.id} className="space-y-3 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-3">
                  {!managed && (
                    <input
                      type="checkbox"
                      checked={provider.enabled}
                      onChange={(e) => update(index, { ...provider, enabled: e.target.checked })}
                      aria-label={`Enable ${providerLabel(provider)}`}
                      className="size-4 accent-[var(--color-fg)]"
                    />
                  )}
                  <span className="truncate text-sm font-medium">{providerLabel(provider)}</span>
                  <Mono className="text-2xs">
                    {provider.id} ·{' '}
                    {provider.type === 'cli'
                      ? 'CLI'
                      : provider.protocol === 'anthropic'
                        ? 'Anthropic API'
                        : 'OpenAI-compatible API'}
                  </Mono>
                  {cap && <StatusBadge status={cap.status} />}
                </div>
                {!managed && (provider.type === 'api' || provider.adapter) && (
                  <Button
                    variant="ghost"
                    aria-label={`Remove ${providerLabel(provider)}`}
                    onClick={() => onChange(providers.filter((_, i) => i !== index))}
                  >
                    <Trash2 /> Remove
                  </Button>
                )}
              </div>

              {models.length > 0 && (
                <datalist id={listId}>
                  {models.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              )}

              <details className="rounded-md border border-line p-2">
                <summary className="cursor-pointer px-1 py-1 text-xs text-fg-muted">
                  Model and connection details ·{' '}
                  <span className="font-mono text-fg-subtle">
                    {provider.model || (provider.type === 'cli' ? 'CLI default' : 'Model required')}
                  </span>
                </summary>
                <div className="p-2">
                  {provider.type === 'cli' ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Profile name">
                        <input
                          value={provider.label ?? ''}
                          placeholder={providerLabel(provider)}
                          onChange={(event) =>
                            update(index, { ...provider, label: event.target.value })
                          }
                          className="field"
                        />
                      </Field>
                      {(provider.adapter ?? provider.id) === 'claude' && (
                        <Field
                          label="Claude profile directory"
                          hint="Created automatically with in-app sign-in."
                        >
                          <input
                            value={provider.claudeHome ?? ''}
                            spellCheck={false}
                            className="field font-mono text-xs"
                            onChange={(event) =>
                              update(index, {
                                ...provider,
                                claudeHome: event.target.value || undefined,
                              })
                            }
                          />
                        </Field>
                      )}
                      {(provider.adapter ?? provider.id) === 'codex' && (
                        <Field
                          label="CODEX_HOME"
                          hint="Absolute directory used when signing this account in with Codex CLI."
                        >
                          <input
                            value={provider.codexHome ?? ''}
                            onChange={(e) =>
                              update(index, { ...provider, codexHome: e.target.value || undefined })
                            }
                            spellCheck={false}
                            className="field font-mono text-xs"
                          />
                        </Field>
                      )}
                      <Field label="Executable" hint="Name on PATH or a full path.">
                        <input
                          value={provider.binary}
                          onChange={(e) => update(index, { ...provider, binary: e.target.value })}
                          spellCheck={false}
                          className="field font-mono text-xs"
                        />
                      </Field>
                      <Field
                        label="Model"
                        hint={
                          models.length > 0
                            ? `Leave empty for the CLI default. ${models.length} models reported.`
                            : 'Leave empty for the CLI default.'
                        }
                      >
                        <input
                          value={provider.model}
                          list={models.length > 0 ? listId : undefined}
                          onChange={(e) => update(index, { ...provider, model: e.target.value })}
                          spellCheck={false}
                          placeholder="CLI default"
                          className="field font-mono text-xs"
                        />
                      </Field>
                    </div>
                  ) : (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="Name">
                        <input
                          value={provider.label}
                          onChange={(e) => update(index, { ...provider, label: e.target.value })}
                          className="field"
                        />
                      </Field>
                      <Field
                        label="Model"
                        hint={
                          models.length > 0
                            ? `${models.length} models reported by the endpoint.`
                            : 'Probe the provider to list its models.'
                        }
                      >
                        <input
                          value={provider.model}
                          list={models.length > 0 ? listId : undefined}
                          onChange={(e) => update(index, { ...provider, model: e.target.value })}
                          spellCheck={false}
                          placeholder="Required"
                          className="field font-mono text-xs"
                        />
                      </Field>
                      <Field
                        label="Base URL"
                        hint="https, or http for localhost and private network addresses."
                      >
                        <input
                          value={provider.baseUrl}
                          onChange={(e) => update(index, { ...provider, baseUrl: e.target.value })}
                          spellCheck={false}
                          className="field font-mono text-xs"
                        />
                      </Field>
                      <Field label="Protocol">
                        <select
                          value={provider.protocol}
                          onChange={(e) =>
                            update(index, {
                              ...provider,
                              protocol: e.target.value as 'openai' | 'anthropic',
                            })
                          }
                          className="field"
                        >
                          <option value="openai">OpenAI-compatible Chat Completions</option>
                          <option value="anthropic">Anthropic Messages</option>
                        </select>
                      </Field>
                      <Field
                        label="Key environment variable"
                        hint="Optional. A stored key takes precedence."
                      >
                        <input
                          value={provider.apiKeyEnv}
                          onChange={(e) =>
                            update(index, { ...provider, apiKeyEnv: e.target.value })
                          }
                          spellCheck={false}
                          placeholder="OPENAI_API_KEY"
                          className="field font-mono text-xs"
                        />
                      </Field>
                      {provider.protocol === 'anthropic' && (
                        <Field
                          label="Max output tokens"
                          hint="Required by the Anthropic Messages API."
                        >
                          <input
                            type="number"
                            min={256}
                            max={200000}
                            value={provider.maxOutputTokens}
                            onChange={(e) =>
                              update(index, {
                                ...provider,
                                maxOutputTokens: Number(e.target.value),
                              })
                            }
                            className="field text-right font-mono tabular-nums"
                          />
                        </Field>
                      )}
                      <div className="sm:col-span-2">
                        <ApiKeyControl
                          providerId={provider.id}
                          envName={provider.apiKeyEnv}
                          saved={savedIds.has(provider.id)}
                          stored={secretStatus.storedProviderIds.includes(provider.id)}
                          available={secretStatus.available}
                          onSet={onSetApiKey}
                          onClear={onClearApiKey}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
