import { describe, expect, it } from 'vitest';
import { MissionStatusSchema, RunStatusSchema, TaskStatusSchema } from '@triad/contracts';
import {
  DagValidationError,
  MISSION_TRANSITIONS,
  RUN_TRANSITIONS,
  StateTransitionError,
  TASK_TRANSITIONS,
  assertMissionTransition,
  assertRunTransition,
  assertTaskTransition,
  canTransitionMission,
  canTransitionRun,
  canTransitionTask,
  validateTaskDag,
  wouldCreateCycle,
} from './state-machine.js';

describe('state machine 100% transition matrix', () => {
  it('validates every mission status pair accurately', () => {
    const all = MissionStatusSchema.options;
    for (const from of all) {
      const allowed = new Set(MISSION_TRANSITIONS[from]);
      for (const to of all) {
        if (allowed.has(to)) {
          expect(canTransitionMission(from, to)).toBe(true);
          expect(() => assertMissionTransition(from, to)).not.toThrow();
        } else {
          expect(canTransitionMission(from, to)).toBe(false);
          expect(() => assertMissionTransition(from, to)).toThrow(StateTransitionError);
        }
      }
    }
  });

  it('validates every task status pair and forbids running -> done shortcut', () => {
    const all = TaskStatusSchema.options;
    expect(canTransitionTask('running', 'done')).toBe(false);
    expect(canTransitionTask('review', 'done')).toBe(false);
    expect(canTransitionTask('integration', 'done')).toBe(true);

    for (const from of all) {
      const allowed = new Set(TASK_TRANSITIONS[from]);
      for (const to of all) {
        if (allowed.has(to)) {
          expect(canTransitionTask(from, to)).toBe(true);
          expect(() => assertTaskTransition(from, to)).not.toThrow();
        } else {
          expect(canTransitionTask(from, to)).toBe(false);
          expect(() => assertTaskTransition(from, to)).toThrow(StateTransitionError);
        }
      }
    }
  });

  it('validates every run status pair and keeps unknown non-auto-succeeding', () => {
    const all = RunStatusSchema.options;
    expect(canTransitionRun('unknown', 'succeeded')).toBe(false);

    for (const from of all) {
      const allowed = new Set(RUN_TRANSITIONS[from]);
      for (const to of all) {
        if (allowed.has(to)) {
          expect(canTransitionRun(from, to)).toBe(true);
          expect(() => assertRunTransition(from, to)).not.toThrow();
        } else {
          expect(canTransitionRun(from, to)).toBe(false);
          expect(() => assertRunTransition(from, to)).toThrow(StateTransitionError);
        }
      }
    }
  });
});

describe('DAG validation and cycle detection', () => {
  it('topologically sorts valid diamond DAG deterministically', () => {
    const order = validateTaskDag([
      { id: 'T5', dependencies: ['T4'] },
      { id: 'T4', dependencies: ['T2', 'T3'] },
      { id: 'T3', dependencies: ['T1'] },
      { id: 'T2', dependencies: ['T1'] },
      { id: 'T1', dependencies: [] },
    ]);
    expect(order).toEqual(['T1', 'T2', 'T3', 'T4', 'T5']);
  });

  it('rejects self-dependency, missing target, duplicate id, and cycles', () => {
    expect(() => validateTaskDag([{ id: 'T1', dependencies: ['T1'] }])).toThrow(DagValidationError);
    expect(() => validateTaskDag([{ id: 'T1', dependencies: ['T9'] }])).toThrow(DagValidationError);
    expect(() =>
      validateTaskDag([
        { id: 'T1', dependencies: [] },
        { id: 'T1', dependencies: [] },
      ]),
    ).toThrow(DagValidationError);
    expect(() =>
      validateTaskDag([
        { id: 'T1', dependencies: ['T3'] },
        { id: 'T2', dependencies: ['T1'] },
        { id: 'T3', dependencies: ['T2'] },
      ]),
    ).toThrow(DagValidationError);
  });

  it('detects cycle introduction incrementally', () => {
    const edges = new Map<string, string[]>([
      ['T2', ['T1']],
      ['T3', ['T2']],
    ]);
    expect(wouldCreateCycle(edges, 'T1', 'T3')).toBe(true);
    expect(wouldCreateCycle(edges, 'T4', 'T3')).toBe(false);
  });
});
