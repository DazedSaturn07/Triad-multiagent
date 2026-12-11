import type {
  AgentEvent,
  AgentTask,
  CapabilityReport,
  FailureClass,
  ProviderId,
  ProviderKind,
} from '@triad/contracts';

export interface AgentRunRequest {
  readonly runId: string;
  readonly task: AgentTask;
  readonly prompt: string;
  readonly readOnly?: boolean;
  readonly maxLogBytes?: number;
  readonly envOverrides?: Record<string, string>;
}

export interface AgentRunOutcome {
  readonly runId: string;
  readonly status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  readonly exitCode: number | null;
  readonly errorClass: FailureClass | null;
  readonly providerSessionId: string | null;
  readonly finalText: string;
  readonly stderrSummary: string;
  readonly durationMs: number;
}

export interface AgentRunHandle {
  readonly runId: string;
  readonly pid: number | null;
  readonly done: Promise<AgentRunOutcome>;
}

export interface AgentAdapter {
  readonly id: ProviderId;
  /** CLI agents edit files themselves; API models return edits that Triad applies. */
  readonly kind?: ProviderKind;
  probe(): Promise<CapabilityReport>;
  start(request: AgentRunRequest, emit: (event: AgentEvent) => void): Promise<AgentRunHandle>;
  cancel(runId: string): Promise<void>;
  resume?(
    sessionId: string,
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void,
  ): Promise<AgentRunHandle>;
}
