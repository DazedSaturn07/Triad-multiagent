import { vi } from 'vitest';
import { TriadConfigSchema } from '@triad/contracts';

export const project = {
  id: 'p1',
  name: 'First',
  repoPath: '/first',
  defaultBranch: 'main',
  createdAt: new Date(0).toISOString(),
};
export const second = { ...project, id: 'p2', name: 'Second', repoPath: '/second' };
export const mission = {
  id: 'm1',
  projectId: project.id,
  prompt: 'Build a task board',
  status: 'executing',
  updatedAt: project.createdAt,
  createdAt: project.createdAt,
};
export const event = (sequence: number, type = 'agent.output') => ({
  id: 'e' + sequence,
  missionId: mission.id,
  sequence,
  type,
  actor: 'worker',
  payload: {},
  createdAt: project.createdAt,
});
export const detail = {
  mission,
  tasks: [],
  attempts: [],
  approvals: [],
  recentEvents: [event(1)],
  contextRecords: [],
  artifacts: [],
  decisions: [],
  plans: [],
  worktrees: [],
};
export const config = TriadConfigSchema.parse({ executionMode: 'mock' });
export const ok = (data: unknown) => ({ ok: true, data });
export const failure = {
  ok: false,
  error: { code: 'FAILED', message: 'Request failed', retryable: true },
};

export function bridge() {
  const responses: Record<string, unknown> = {
    'accounts.list': [],
    'accounts.status': null,
    'project.list': [project, second],
    'project.open': project,
    'project.initialize': second,
    'mission.list': [mission],
    'config.get': config,
    'secrets.status': { available: true, storedProviderIds: [] },
    'providers.probe': [],
    'providers.status': [],
    'mission.get': detail,
    'mission.create': mission,
    'events.subscribe': { subscriptionId: 'sub1', replayed: [] },
  };
  const invoke = vi.fn(async (channel: string, _payload?: unknown): Promise<unknown> =>
    ok(responses[channel]),
  );
  const unsubscribe = vi.fn();
  const pickRepo = vi.fn(async () => ok(second.repoPath));
  const onEvent = vi.fn((_listener: (e: ReturnType<typeof event>) => void) => unsubscribe);
  vi.stubGlobal('triad', { invoke, pickRepo, onEvent });
  return {
    invoke,
    responses,
    pickRepo,
    unsubscribe,
    emit: (e: ReturnType<typeof event>) => onEvent.mock.calls.at(-1)?.[0](e),
  };
}
