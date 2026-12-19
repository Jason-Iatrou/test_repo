export type AgentState =
  | 'pending'
  | 'planning'
  | 'executing'
  | 'awaiting_approval'
  | 'validating'
  | 'debugging'
  | 'completed'
  | 'completed_with_warnings'
  | 'partially_completed'
  | 'failed'
  | 'cancelled'
  | 'paused_recovery';

export const ALL_AGENT_STATES: ReadonlyArray<AgentState> = [
  'pending',
  'planning',
  'executing',
  'awaiting_approval',
  'validating',
  'debugging',
  'completed',
  'completed_with_warnings',
  'partially_completed',
  'failed',
  'cancelled',
  'paused_recovery',
];

export const TERMINAL_AGENT_STATES: ReadonlySet<AgentState> = new Set([
  'completed',
  'completed_with_warnings',
  'partially_completed',
  'failed',
  'cancelled',
]);

export const EVIDENCE_REQUIRED_STATES: ReadonlySet<AgentState> = new Set([
  'completed',
  'completed_with_warnings',
]);

export const ALLOWED_AGENT_TRANSITIONS: Record<AgentState, ReadonlyArray<AgentState>> = {
  pending: ['planning', 'cancelled', 'failed', 'paused_recovery'],
  planning: ['executing', 'validating', 'failed', 'cancelled', 'paused_recovery'],
  executing: ['awaiting_approval', 'validating', 'partially_completed', 'failed', 'cancelled', 'paused_recovery'],
  awaiting_approval: ['executing', 'failed', 'cancelled', 'paused_recovery'],
  validating: ['debugging', 'completed', 'completed_with_warnings', 'partially_completed', 'failed', 'cancelled', 'paused_recovery'],
  debugging: ['executing', 'validating', 'partially_completed', 'failed', 'cancelled', 'paused_recovery'],
  completed: [],
  completed_with_warnings: [],
  partially_completed: ['executing', 'validating', 'cancelled'],
  failed: [],
  cancelled: [],
  paused_recovery: ['planning', 'executing', 'validating', 'failed', 'cancelled'],
};

export class AgentStateTransitionError extends Error {
  public readonly fromState: AgentState;
  public readonly toState: AgentState;

  constructor(fromState: AgentState, toState: AgentState, message?: string) {
    super(
      message ||
        `Invalid agent state transition from '${fromState}' to '${toState}'.`
    );
    this.name = 'AgentStateTransitionError';
    this.fromState = fromState;
    this.toState = toState;
  }
}

export function isAgentState(value: unknown): value is AgentState {
  return typeof value === 'string' && (ALL_AGENT_STATES as ReadonlyArray<string>).includes(value);
}

export function isTerminalAgentState(state: AgentState): boolean {
  return TERMINAL_AGENT_STATES.has(state);
}

export function isValidAgentTransition(fromState: AgentState, toState: AgentState): boolean {
  return ALLOWED_AGENT_TRANSITIONS[fromState]?.includes(toState) ?? false;
}

export interface TransitionValidationContext {
  validationEvidence?: unknown;
  reason?: string;
}

export function assertValidAgentTransition(
  fromState: AgentState,
  toState: AgentState,
  context: TransitionValidationContext = {}
): void {
  if (!isValidAgentTransition(fromState, toState)) {
    throw new AgentStateTransitionError(
      fromState,
      toState,
      `Transition from '${fromState}' to '${toState}' is not permitted by the agent state machine.`
    );
  }

  if (EVIDENCE_REQUIRED_STATES.has(toState)) {
    const evidence = context.validationEvidence;
    const hasEvidence =
      evidence !== undefined &&
      evidence !== null &&
      (typeof evidence !== 'string' || evidence.trim().length > 0) &&
      (!Array.isArray(evidence) || evidence.length > 0);

    if (!hasEvidence) {
      throw new AgentStateTransitionError(
        fromState,
        toState,
        `Cannot mark task as '${toState}' without independent validation evidence.`
      );
    }
  }
}
