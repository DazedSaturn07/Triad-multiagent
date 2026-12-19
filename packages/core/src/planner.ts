import { createHash, randomUUID } from 'node:crypto';
import {
  AgentTaskSchema,
  CritiqueFindingSchema,
  PlanSchema,
  type CritiqueFinding,
  type CritiqueReport,
  type Plan,
  type ProviderId,
} from '@triad/contracts';
import type { AdapterPort } from './ports.js';
import { ROLE_PROMPTS } from './prompts.js';
import { validateTaskDag } from './state-machine.js';

function extractJsonObject(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) {
    candidates.push(trimmed.slice(first, last + 1));
  }
  for (const c of candidates) {
    try {
      return JSON.parse(c) as unknown;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/** Replaces provider preferences the model invented with `auto` before validation. */
function normalizeProviderPreferences(raw: unknown, providers: readonly string[]): unknown {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { tasks?: unknown }).tasks)) {
    return raw;
  }
  const allowed = new Set(providers);
  const tasks = (raw as { tasks: unknown[] }).tasks.map((task) => {
    if (!task || typeof task !== 'object') return task;
    const pref = (task as { providerPreference?: unknown }).providerPreference;
    const normalized = typeof pref === 'string' ? pref.trim().toLowerCase() : '';
    return { ...task, providerPreference: allowed.has(normalized) ? normalized : 'auto' };
  });
  return { ...(raw as Record<string, unknown>), tasks };
}

/**
 * Attempts live read-only plan generation via a real provider adapter.
 * Strictly validates output against PlanSchema and acyclic DAG rules; returns null on failure.
 */
export async function tryGenerateLivePlan(params: {
  adapter: AdapterPort;
  repoPath: string;
  baseSha: string;
  missionId: string;
  prompt: string;
  revision: number;
  /** Provider ids the plan may assign. Anything else becomes `auto`. */
  availableProviders?: readonly string[];
  minimumTasks?: number;
}): Promise<Plan | null> {
  const providers = params.availableProviders ?? [];
  const promptText = [
    ROLE_PROMPTS.planner,
    '',
    `Mission ID: ${params.missionId}`,
    `Revision: ${params.revision}`,
    `User Request: ${params.prompt}`,
    '',
    `Available providers for providerPreference: ${[...providers, 'auto'].join(', ')}.`,
    ...(params.minimumTasks
      ? [
          `Create at least ${params.minimumTasks} meaningful implementation or test tasks so both workers can contribute.`,
        ]
      : []),
    'Return ONLY a single JSON object matching PlanSchema: {missionId, revision, summary, questions, tasks:[{id, title, objective, dependencies, acceptanceCriteria, fileOwnershipHints, providerPreference}]}.',
  ].join('\n');

  const packetHash = createHash('sha256').update(promptText).digest('hex');
  const task = AgentTaskSchema.parse({
    taskId: `plan-rev-${params.revision}`,
    missionId: params.missionId,
    planRevision: params.revision,
    objective: 'Produce structured JSON mission plan DAG (read-only)',
    acceptanceCriteria: ['Valid PlanSchema JSON with acyclic dependencies'],
    worktreePath: params.repoPath,
    baseSha: params.baseSha,
    contextPacketHash: packetHash,
    timeoutSeconds: 90,
  });

  try {
    const handle = await params.adapter.start(
      { runId: randomUUID(), task, prompt: promptText, readOnly: true },
      () => undefined,
    );
    const outcome = await handle.done;
    if (outcome.status !== 'succeeded') return null;

    const rawObj = extractJsonObject(outcome.finalText);
    if (!rawObj) return null;

    const parsed = PlanSchema.safeParse(normalizeProviderPreferences(rawObj, providers));
    if (!parsed.success || parsed.data.tasks.length < (params.minimumTasks ?? 1)) return null;

    const normalized: Plan = {
      ...parsed.data,
      missionId: params.missionId,
      revision: params.revision,
    };
    validateTaskDag(normalized.tasks);
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Attempts an independent read-only critique via a real provider adapter.
 * Returns null if provider fails or returns invalid JSON so caller can degrade gracefully.
 */
export async function tryRunLiveCritique(params: {
  adapter: AdapterPort;
  criticId: string;
  focus: string;
  repoPath: string;
  baseSha: string;
  plan: Plan;
}): Promise<CritiqueReport | null> {
  const promptText = [
    ROLE_PROMPTS.critic,
    `Audit Focus: ${params.focus}`,
    '',
    'Plan JSON:',
    JSON.stringify(params.plan, null, 2),
    '',
    'Return ONLY a single JSON object: {"summary":"...","findings":[{"id":"...","severity":"critical|high|medium|low","impactedTaskId":"T1 or null","evidence":"...","issue":"...","correction":"..."}]}.',
  ].join('\n');

  const packetHash = createHash('sha256').update(promptText).digest('hex');
  const task = AgentTaskSchema.parse({
    taskId: `critique-${params.criticId}-v${params.plan.revision}`,
    missionId: params.plan.missionId,
    planRevision: params.plan.revision,
    objective: `Independent critique (${params.focus})`,
    acceptanceCriteria: ['Actionable JSON findings'],
    worktreePath: params.repoPath,
    baseSha: params.baseSha,
    contextPacketHash: packetHash,
    timeoutSeconds: 90,
  });

  try {
    const handle = await params.adapter.start(
      { runId: randomUUID(), task, prompt: promptText, readOnly: true },
      () => undefined,
    );
    const outcome = await handle.done;
    if (outcome.status !== 'succeeded') return null;

    const raw = extractJsonObject(outcome.finalText) as Record<string, unknown> | null;
    if (!raw || typeof raw.summary !== 'string' || !Array.isArray(raw.findings)) return null;

    const validFindings = CritiqueFindingSchema.array().safeParse(raw.findings);
    if (!validFindings.success) return null;

    return {
      criticId: params.criticId,
      provider: params.adapter.id,
      planRevision: params.plan.revision,
      summary: raw.summary,
      findings: validFindings.data,
      createdAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function escapePlanMd(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function normalizeHint(hint: string): string {
  return hint
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function hintsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function formatPlanMarkdown(plan: Plan, critiques: readonly CritiqueReport[]): string {
  const lines: string[] = [
    `# Mission Plan — Revision ${plan.revision}`,
    '',
    escapePlanMd(plan.summary),
    '',
    '## Task DAG',
    '',
  ];

  for (const t of plan.tasks) {
    const deps = t.dependencies.length > 0 ? t.dependencies.map(escapePlanMd).join(', ') : 'none';
    const provider = t.providerPreference ?? 'auto';
    lines.push(`### ${escapePlanMd(t.id)}: ${escapePlanMd(t.title)} (${escapePlanMd(provider)})`);
    lines.push(`- **Objective:** ${escapePlanMd(t.objective)}`);
    lines.push(`- **Dependencies:** ${deps}`);
    if (t.fileOwnershipHints && t.fileOwnershipHints.length > 0) {
      lines.push(`- **Ownership hints:** ${t.fileOwnershipHints.map(escapePlanMd).join(', ')}`);
    }
    lines.push('- **Acceptance criteria:**');
    for (const c of t.acceptanceCriteria) {
      lines.push(`  - ${escapePlanMd(c)}`);
    }
    lines.push('');
  }

  if (plan.questions.length > 0) {
    lines.push('## Open Questions');
    for (const q of plan.questions) {
      lines.push(`- ${escapePlanMd(q)}`);
    }
    lines.push('');
  }

  if (critiques.length > 0) {
    lines.push('## Independent Critiques');
    for (const c of critiques) {
      lines.push(`### Critic: ${escapePlanMd(c.criticId)} (${escapePlanMd(c.provider)})`);
      lines.push(escapePlanMd(c.summary));
      for (const f of c.findings) {
        lines.push(
          `- **[${f.severity.toUpperCase()}]** (${escapePlanMd(f.impactedTaskId ?? 'plan')}): ${escapePlanMd(f.issue)} — _Fix:_ ${escapePlanMd(f.correction)}`,
        );
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Generates a validated structured Plan DAG from a user mission prompt.
 * Produces parallelizable work slices with explicit contract/schema upstream dependency
 * and downstream integration verification, matching Triad's planning contract.
 */
export function buildStructuredPlan(
  missionId: string,
  prompt: string,
  revision: number,
  availableProviders: readonly ProviderId[],
): Plan {
  // Spread tasks across the available providers; with none, the scheduler decides.
  const live = availableProviders.filter((p) => p !== 'mock');
  const pick = (index: number): ProviderId => live[index % Math.max(1, live.length)] ?? 'auto';

  const trimmed = prompt.trim();
  const shortSummary = trimmed.length > 180 ? `${trimmed.slice(0, 177)}...` : trimmed;

  const plan: Plan = PlanSchema.parse({
    missionId,
    revision,
    summary: `Execution plan (rev ${revision}) for: ${shortSummary}`,
    questions: [],
    tasks: [
      {
        id: 'T1',
        title: 'Contracts, Types & Core Data Layer',
        objective: `Define interfaces, schemas, and core data contracts required for: ${shortSummary}`,
        dependencies: [],
        acceptanceCriteria: [
          'Shared contracts and data structures are defined and typechecked',
          'Changes are committed cleanly in isolated worktree',
        ],
        fileOwnershipHints: ['src/contracts', 'src/schema'],
        providerPreference: pick(0),
      },
      {
        id: 'T2',
        title: 'Backend Logic & Service Implementation',
        objective: `Implement business logic, validation, and service layer building on T1 contracts for: ${shortSummary}`,
        dependencies: ['T1'],
        acceptanceCriteria: [
          'Core implementation satisfies T1 contracts without modifying shared schema files',
          'Unit tests cover happy paths and failure handling',
        ],
        fileOwnershipHints: ['src/services', 'src/api'],
        providerPreference: pick(1),
      },
      {
        id: 'T3',
        title: 'Client Interface & User Workflows',
        objective: `Implement user-facing interface, accessibility states, and error handling building on T1 contracts for: ${shortSummary}`,
        dependencies: ['T1'],
        acceptanceCriteria: [
          'Interface consumes verified T1 contract types',
          'Keyboard accessibility and clear error states verified',
        ],
        fileOwnershipHints: ['src/ui', 'src/components'],
        providerPreference: pick(2),
      },
      {
        id: 'T4',
        title: 'End-to-End Verification & Regression Suite',
        objective: `Add integration and regression tests verifying T2 and T3 work together cleanly for: ${shortSummary}`,
        dependencies: ['T2', 'T3'],
        acceptanceCriteria: [
          'All unit and integration tests pass with exit code 0',
          'No regressions introduced on protected target branch',
        ],
        fileOwnershipHints: ['tests', 'src/__tests__'],
        providerPreference: pick(3),
      },
    ],
  });

  validateTaskDag(plan.tasks);
  return plan;
}

/**
 * Runs two independent deterministic structural/security critiques over a plan.
 * Neither critic shares hidden state with the other; findings are evidence-linked.
 */
export function runIndependentCritiques(plan: Plan): [CritiqueReport, CritiqueReport] {
  const now = new Date().toISOString();

  // Critic 1: Security, isolation & contract dependency audit
  const securityFindings: CritiqueFinding[] = [];
  const taskHints = plan.tasks.map((t) => ({
    id: t.id,
    hints: (t.fileOwnershipHints ?? []).map(normalizeHint).filter(Boolean),
  }));
  const reportedOverlaps = new Set<string>();
  for (let i = 0; i < taskHints.length; i += 1) {
    const a = taskHints[i];
    if (!a) continue;
    for (let j = i + 1; j < taskHints.length; j += 1) {
      const b = taskHints[j];
      if (!b) continue;
      const overlap = a.hints.find((ha) => b.hints.some((hb) => hintsOverlap(ha, hb)));
      if (overlap) {
        const key = `${a.id}:${b.id}`;
        if (!reportedOverlaps.has(key)) {
          reportedOverlaps.add(key);
          securityFindings.push({
            id: randomUUID(),
            severity: 'high',
            impactedTaskId: b.id,
            evidence: `Tasks ${a.id}, ${b.id} have overlapping fileOwnershipHints ("${overlap}").`,
            issue:
              'Parallel tasks editing overlapping paths increase integration merge conflict risk.',
            correction: 'Split ownership hints or sequence dependent tasks explicitly in the DAG.',
          });
        }
      }
    }
  }
  for (const t of plan.tasks) {
    if (t.acceptanceCriteria.every((c) => !/test|verif|typecheck|commit/i.test(c))) {
      securityFindings.push({
        id: randomUUID(),
        severity: 'medium',
        impactedTaskId: t.id,
        evidence: `Task ${t.id} acceptanceCriteria lacks explicit verification/test check.`,
        issue: 'Weak verification criteria can allow unverified changes into review.',
        correction: 'Require explicit test execution or typecheck evidence before review approval.',
      });
    }
  }
  if (securityFindings.length === 0) {
    securityFindings.push({
      id: randomUUID(),
      severity: 'low',
      impactedTaskId: null,
      evidence: `Verified ${plan.tasks.length} tasks have disjoint ownership hints and acyclic DAG.`,
      issue: 'Ensure worker runs remain confined to worktrees with protected-path policy enforced.',
      correction: 'Enforce isolated worktrees and human approval before target-branch merge.',
    });
  }

  // Critic 2: Testability, scope & integration ordering audit
  const testFindings: CritiqueFinding[] = [];
  const roots = plan.tasks.filter((t) => t.dependencies.length === 0);
  const leaves = plan.tasks.filter(
    (t) => !plan.tasks.some((other) => other.dependencies.includes(t.id)),
  );
  if (roots.length > 3) {
    testFindings.push({
      id: randomUUID(),
      severity: 'medium',
      impactedTaskId: null,
      evidence: `${roots.length} independent root tasks exceed the default concurrency cap of 3.`,
      issue: 'Too many uncoordinated root tasks can cause early architectural drift.',
      correction: 'Anchor shared interfaces in a single upstream contract task.',
    });
  }
  if (
    leaves.length === 0 ||
    !leaves.some((l) => /test|verif|integrat/i.test(`${l.title} ${l.objective}`))
  ) {
    testFindings.push({
      id: randomUUID(),
      severity: 'medium',
      impactedTaskId: leaves[0]?.id ?? null,
      evidence: 'No terminal verification task detected among DAG leaf nodes.',
      issue: 'Cross-task integration regressions may go undetected.',
      correction:
        'Include a terminal verification task depending on parallel implementation branches.',
    });
  }
  if (testFindings.length === 0) {
    testFindings.push({
      id: randomUUID(),
      severity: 'low',
      impactedTaskId: leaves[0]?.id ?? null,
      evidence: `DAG has ${roots.length} root contract task(s) and terminal verification task "${leaves[0]?.id ?? 'none'}".`,
      issue:
        'Confirm integration tests run against merged integration branch before target fast-forward.',
      correction: 'Keep serialized integration queue enabled with explicit user merge approval.',
    });
  }

  return [
    {
      criticId: 'critic-security-architecture',
      provider: 'mock',
      planRevision: plan.revision,
      summary: `Local architecture checks covered ${plan.tasks.length} tasks (${securityFindings.length} finding(s)).`,
      findings: securityFindings,
      createdAt: now,
    },
    {
      criticId: 'critic-integration-testability',
      provider: 'mock',
      planRevision: plan.revision,
      summary: `Local integration checks covered ${plan.tasks.length} tasks (${testFindings.length} finding(s)).`,
      findings: testFindings,
      createdAt: now,
    },
  ];
}
