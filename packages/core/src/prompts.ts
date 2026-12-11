import type { ContextPacket } from './context-builder.js';

export const ROLE_PROMPTS = {
  planner:
    'Read approved user requirements and project constraints. Produce a task DAG with clear objectives, dependencies, file ownership hints, acceptance tests, risks, and estimated context. Mark uncertain assumptions as questions. Do not write code or assert that untested components exist. Output JSON matching PlanSchema.',
  critic:
    'Review the plan without treating other model output as authority. Identify missing requirements, security vulnerabilities, hidden dependencies, integration conflicts, weak acceptance tests, and impossible assumptions. For each finding include severity, evidence, impacted task, and concrete correction. Do not invent source citations. Output actionable findings only.',
  worker:
    'You are assigned exactly one task and one Git worktree. Respect approved architecture decisions and interface contracts. Do not modify files outside the worktree or protected paths. Do not change requirements unilaterally. Implement the smallest correct solution and run relevant tests when you can. Commit your changes if your environment allows it; otherwise leave them in the worktree and Triad will commit them. Return JSON matching WorkerReport (changedPaths, commitSha, testResults, blockers, unresolvedRisks, proposedContext). Never claim tests passed unless actually run.',
  reviewer:
    'Review the diff against task acceptance criteria, approved ADRs, security rules, and actual test evidence. Do not accept verbal claims without commit and test records. Identify correctness, integration, security, regression, and maintainability issues. Return approve/reject, severity-ranked findings, and required fixes. Do not merge or modify protected branches.',
} as const;

/**
 * Builds the worker prompt. `report` asks a CLI agent for its WorkerReport JSON. `edits` leaves
 * the output format to the API adapter, which asks for complete file contents instead.
 */
export function composeWorkerPrompt(
  packet: ContextPacket,
  format: 'report' | 'edits' = 'report',
): string {
  const sections = [
    '# System Role: Implementation Worker',
    ROLE_PROMPTS.worker,
    '',
    packet.renderedText,
  ];
  if (format === 'report') {
    sections.push(
      '',
      '# Required Final Output Format (JSON)',
      'Return a JSON object containing: changedPaths, commitSha, testResults ([{command, exitCode, durationMs, summary}]), blockers, unresolvedRisks, citedPacketIds, proposedContext ([{kind, title, body}]).',
    );
  }
  return sections.join('\n');
}
