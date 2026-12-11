import type React from 'react';
import { useState } from 'react';
import type { ContextRecordKind, MissionDetail } from '@triad/contracts';
import { StatusBadge } from '../components/StatusBadge.js';
import { Button, EmptyState, Mono, PageHeader, Panel, Section } from '../components/ui.js';

interface ContextExplorerScreenProps {
  detail: MissionDetail | null;
  onRecordDecision: (input: {
    key: string;
    question: string;
    choice: string;
    rationale: string;
  }) => Promise<void>;
}

const KINDS: Array<ContextRecordKind | 'all'> = [
  'all',
  'requirement',
  'decision',
  'contract',
  'artifact',
  'test',
  'research',
  'note',
];

const FIELDS = [
  { name: 'key', label: 'Key', placeholder: 'auth-strategy' },
  { name: 'choice', label: 'Decision', placeholder: 'HTTP-only session cookies' },
  { name: 'question', label: 'Question', placeholder: 'How are sessions stored?' },
  { name: 'rationale', label: 'Rationale', placeholder: 'Evidence and trade-offs' },
] as const;

type DecisionDraft = Record<(typeof FIELDS)[number]['name'], string>;
const EMPTY_DRAFT: DecisionDraft = { key: '', choice: '', question: '', rationale: '' };

export function ContextExplorerScreen({ detail, onRecordDecision }: ContextExplorerScreenProps) {
  const [filterKind, setFilterKind] = useState<ContextRecordKind | 'all'>('all');
  const [draft, setDraft] = useState<DecisionDraft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);

  if (!detail) {
    return (
      <EmptyState title="No mission selected">
        Select a mission to inspect shared context records and decisions.
      </EmptyState>
    );
  }

  const records =
    filterKind === 'all'
      ? detail.contextRecords
      : detail.contextRecords.filter((r) => r.kind === filterKind);
  const complete = FIELDS.every((f) => draft[f.name].trim());

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!complete) return;
    setSaving(true);
    try {
      await onRecordDecision({
        key: draft.key.trim(),
        question: draft.question.trim(),
        choice: draft.choice.trim(),
        rationale: draft.rationale.trim(),
      });
      setDraft(EMPTY_DRAFT);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8">
      <PageHeader
        title="Context Explorer"
        description="Approved requirements, verified contracts, decisions, and worker proposals. A new decision revision supersedes the previous one and flags in-flight tasks built on it as stale."
      />

      <Section title="Record decision">
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            {FIELDS.map((f) => (
              <label key={f.name} className="space-y-1">
                <span className="text-xs text-fg-muted">{f.label}</span>
                <input
                  type="text"
                  value={draft[f.name]}
                  onChange={(e) => setDraft({ ...draft, [f.name]: e.target.value })}
                  placeholder={f.placeholder}
                  className="field"
                />
              </label>
            ))}
          </div>
          <Button variant="primary" type="submit" disabled={saving || !complete}>
            {saving ? 'Recording…' : 'Record Decision'}
          </Button>
        </form>
      </Section>

      <Section
        title="Records"
        count={records.length}
        actions={
          <div
            role="group"
            aria-label="Filter by kind"
            className="flex flex-wrap gap-px rounded-md border border-line p-0.5"
          >
            {KINDS.map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={filterKind === k}
                onClick={() => setFilterKind(k)}
                className={`h-6 rounded px-2 text-xs capitalize transition-colors ${
                  filterKind === k ? 'bg-hover text-fg' : 'text-fg-muted hover:text-fg'
                }`}
              >
                {k}
              </button>
            ))}
          </div>
        }
      >
        {records.length === 0 ? (
          <EmptyState title="No records match this filter" />
        ) : (
          <Panel>
            <ul className="divide-y divide-line">
              {records.map((rec) => (
                <li key={rec.id} className="space-y-2 px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <h3 className="text-sm font-medium">{rec.title}</h3>
                      <Mono className="text-2xs">
                        {rec.kind} · v{rec.revision}
                      </Mono>
                      <StatusBadge status={rec.verificationStatus} />
                    </div>
                    <Mono className="text-2xs text-fg-subtle">
                      {rec.sha256.slice(0, 12)}
                      {rec.sourceCommit ? ` · ${rec.sourceCommit.slice(0, 8)}` : ''}
                    </Mono>
                  </div>
                  <pre className="whitespace-pre-wrap break-words rounded-md bg-raised px-3 py-2 text-xs leading-relaxed text-fg-muted">
                    {rec.bodyOrPath}
                  </pre>
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </Section>
    </div>
  );
}
