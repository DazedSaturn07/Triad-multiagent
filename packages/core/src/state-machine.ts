import type { MissionStatus, RunStatus, TaskStatus } from '@triad/contracts';

export class StateTransitionError extends Error {
  readonly code = 'INVALID_STATE_TRANSITION';
  readonly entity: 'mission' | 'task' | 'run';
  readonly from: string;
  readonly to: string;

  constructor(entity: 'mission' | 'task' | 'run', from: string, to: string, reason?: string) {
    super(`Invalid ${entity} transition: ${from} -> ${to}${reason ? ` (${reason})` : ''}`);
    this.name = 'StateTransitionError';
    this.entity = entity;
    this.from = from;
    this.to = to;
  }
}

export class DagValidationError extends Error {
  readonly code = 'INVALID_TASK_DAG';
  constructor(message: string) {
    super(message);
    this.name = 'DagValidationError';
  }
}

export const MISSION_TRANSITIONS: Readonly<Record<MissionStatus, readonly MissionStatus[]>> = {
  draft: ['planning', 'paused', 'failed', 'cancelled'],
  planning: ['awaiting_approval', 'paused', 'failed', 'cancelled'],
  awaiting_approval: ['planning', 'executing', 'paused', 'failed', 'cancelled'],
  executing: ['reviewing', 'planning', 'paused', 'failed', 'cancelled'],
  reviewing: ['completed', 'executing', 'paused', 'failed', 'cancelled'],
  paused: ['planning', 'awaiting_approval', 'executing', 'reviewing', 'cancelled'],
  completed: [],
  failed: ['planning', 'executing', 'cancelled'],
  cancelled: [],
};

export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ['ready', 'cancelled'],
  ready: ['leased', 'blocked', 'cancelled'],
  leased: ['running', 'ready', 'blocked', 'failed', 'cancelled'],
  running: ['review', 'blocked', 'failed', 'cancelled'],
  review: ['integration', 'blocked', 'failed', 'cancelled'],
  integration: ['done', 'blocked', 'failed', 'cancelled'],
  done: [],
  blocked: ['ready', 'review', 'cancelled'],
  failed: ['ready', 'cancelled'],
  cancelled: [],
};

export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ['starting', 'failed', 'cancelled', 'unknown'],
  starting: ['running', 'failed', 'timed_out', 'cancelled', 'unknown'],
  running: ['succeeded', 'failed', 'timed_out', 'cancelled', 'unknown'],
  succeeded: [],
  failed: [],
  timed_out: [],
  cancelled: [],
  unknown: ['failed', 'cancelled'],
};

export function canTransitionMission(from: MissionStatus, to: MissionStatus): boolean {
  return MISSION_TRANSITIONS[from].includes(to);
}

export function assertMissionTransition(from: MissionStatus, to: MissionStatus): void {
  if (!canTransitionMission(from, to)) {
    throw new StateTransitionError('mission', from, to);
  }
}

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) {
    throw new StateTransitionError('task', from, to);
  }
}

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransitionRun(from, to)) {
    throw new StateTransitionError('run', from, to);
  }
}

export interface DagNode {
  readonly id: string;
  readonly dependencies: readonly string[];
}

/**
 * Validates that a set of tasks forms a well-formed acyclic DAG.
 * Returns a deterministic topological ordering of task IDs.
 */
export function validateTaskDag(nodes: readonly DagNode[]): string[] {
  const nodeMap = new Map<string, DagNode>();
  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      throw new DagValidationError(`Duplicate task ID in DAG: ${node.id}`);
    }
    nodeMap.set(node.id, node);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const node of nodes) {
    inDegree.set(node.id, 0);
    dependents.set(node.id, []);
  }

  for (const node of nodes) {
    const seen = new Set<string>();
    for (const dep of node.dependencies) {
      if (dep === node.id) {
        throw new DagValidationError(`Task "${node.id}" cannot depend on itself`);
      }
      if (!nodeMap.has(dep)) {
        throw new DagValidationError(`Task "${node.id}" depends on unknown task "${dep}"`);
      }
      if (seen.has(dep)) {
        throw new DagValidationError(`Task "${node.id}" has duplicate dependency "${dep}"`);
      }
      seen.add(dep);
      dependents.get(dep)?.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  // Deterministic Kahn's topological sort
  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
    }
  }
  queue.sort();

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    order.push(current);

    const children = dependents.get(current) ?? [];
    for (const child of children) {
      const nextDeg = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }

  if (order.length !== nodes.length) {
    const stuck = nodes.filter((n) => !order.includes(n.id)).map((n) => n.id);
    throw new DagValidationError(`Cycle detected involving tasks: ${stuck.join(', ')}`);
  }

  return order;
}

/**
 * Checks whether adding edge (taskId depends on dependsOnTaskId) introduces a cycle
 * given existing adjacency edges (taskId -> dependsOnTaskIds[]).
 */
export function wouldCreateCycle(
  existingEdges: ReadonlyMap<string, readonly string[]>,
  taskId: string,
  dependsOnTaskId: string,
): boolean {
  if (taskId === dependsOnTaskId) {
    return true;
  }
  // If dependsOnTaskId can already reach taskId, adding taskId -> dependsOnTaskId creates a cycle.
  const visited = new Set<string>();
  const stack: string[] = [dependsOnTaskId];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (!curr || visited.has(curr)) continue;
    if (curr === taskId) return true;
    visited.add(curr);
    const deps = existingEdges.get(curr);
    if (deps) {
      for (const d of deps) {
        stack.push(d);
      }
    }
  }
  return false;
}
