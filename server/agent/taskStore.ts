import type Database from 'better-sqlite3';
import crypto from 'crypto';
import { getDefaultDb } from '../db.js';
import { ExecutionJournalManager } from '../journal.js';
import type { ProviderToolCall } from '../providers.js';
import { redactSecrets } from '../security.js';
import {
  assertValidAgentTransition,
  isTerminalAgentState,
  type AgentState,
} from './stateMachine.js';
import type { DurableTaskEventType, StreamEndReason, TaskEventService } from './taskEvents.js';

export type PermissionMode = 'read_only' | 'approval_required' | 'autonomous_editing';

export type AgentLogCategory =
  | 'lifecycle'
  | 'state_transition'
  | 'provider_request'
  | 'tool_invocation'
  | 'approval'
  | 'validation'
  | 'error'
  | 'recovery';

export interface AgentTaskLimits {
  maxIterations?: number;
  maxToolCalls?: number;
  maxDurationMs?: number;
  maxContextTokens?: number;
  maxToolOutputChars?: number;
}

export interface AgentTaskRecord {
  id: string;
  session_id: string;
  project_id: string;
  goal: string;
  state: AgentState;
  permission_mode: PermissionMode;
  provider: string;
  model: string;
  max_iterations: number;
  max_tool_calls: number;
  max_duration_ms: number;
  max_context_tokens: number;
  max_tool_output_chars: number;
  iterations_used: number;
  tool_calls_used: number;
  tokens_used: number;
  prompt_tokens_used: number;
  completion_tokens_used: number;
  active_run_token: string | null;
  last_error: string | null;
  completion_summary: string | null;
  validation_evidence: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TokenUsageSummary {
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  taskCount?: number;
}

export interface TaskStateTransitionRecord {
  id: string;
  task_id: string;
  session_id: string;
  from_state: AgentState;
  to_state: AgentState;
  reason: string | null;
  error_details: string | null;
  created_at: string;
}

export interface PlanStepInput {
  id: string;
  title: string;
  description: string;
  dependencies: string[];
  expectedOutput: string;
  acceptanceCriteria: string;
  relatedFiles: string[];
  status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  completionEvidence?: string;
}

export interface StructuredPlanInput {
  intendedOutcome: string;
  relevantFiles: string[];
  risks: string[];
  requiredTools: string[];
  steps: PlanStepInput[];
}

export interface ExecutionPlanRecord {
  id: string;
  session_id: string;
  task_id: string;
  task_description: string;
  intended_outcome: string | null;
  relevant_files: string | null;
  risks: string | null;
  required_tools: string | null;
  plan_json: string | null;
  validated: number;
  status: string;
  created_at: string;
  updated_at: string | null;
}

export interface TaskItemRecord {
  id: string;
  plan_id: string;
  title: string;
  description: string | null;
  status: string;
  dependencies: string | null;
  expected_output: string | null;
  acceptance_criteria: string | null;
  related_files: string | null;
  completion_evidence: string | null;
  step_order: number;
}

export interface ToolExecutionRecord {
  id: string;
  operation_id: string;
  task_id: string;
  session_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments_json: string;
  approval_id: string | null;
  proposal_operation_id: string | null;
  status:
    | 'pending'
    | 'awaiting_approval'
    | 'proposed'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'rejected'
    | 'cancelled'
    | 'timed_out_cancelled'
    | 'outcome_unknown';
  output_text: string | null;
  output_truncated: number;
  error_message: string | null;
  duration_ms: number;
  created_at: string;
  completed_at: string | null;
}

/**
 * Internal tool execution row including unredacted `raw_arguments_json` for SHA-256 reconciliation.
 * Never expose `raw_arguments_json` over HTTP endpoints or logs.
 */
export interface InternalToolExecutionRecord extends ToolExecutionRecord {
  raw_arguments_json: string | null;
}

export type TurnToolCallStatus =
  | 'pending'
  | 'awaiting_approval'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'cancelled'
  | 'timed_out_cancelled'
  | 'outcome_unknown';

export interface TurnToolCallRecord {
  id: string;
  task_id: string;
  session_id: string;
  assistant_message_id: string;
  call_index: number;
  tool_call_id: string;
  tool_name: string;
  raw_arguments_json: string;
  status: TurnToolCallStatus;
  approval_id: string | null;
  operation_id: string | null;
  result_json: string | null;
  is_error: number;
  results_flushed: number;
  created_at: string;
  updated_at: string;
}

export interface FileModificationRecord {
  id: string;
  project_id: string;
  session_id: string;
  task_id: string;
  operation_id: string;
  relative_path: string;
  action: 'created' | 'modified';
  existed_before: number;
  before_sha256: string | null;
  after_sha256: string;
  created_at: string;
}

export interface ContextSnapshotRecord {
  id: string;
  session_id: string;
  task_id: string;
  iteration: number;
  estimated_tokens: number;
  max_tokens: number;
  compacted: number;
  included_files: string | null;
  omitted_items: string | null;
  summary_text: string | null;
  created_at: string;
}

export interface AgentLogRecord {
  id: string;
  session_id: string;
  task_id: string | null;
  category: AgentLogCategory;
  level: 'info' | 'warn' | 'error';
  message: string;
  metadata: string | null;
  created_at: string;
}

export interface CreateAgentTaskInput {
  sessionId: string;
  goal: string;
  permissionMode?: PermissionMode;
  provider?: string;
  model?: string;
  limits?: AgentTaskLimits;
  id?: string;
}

export class TaskConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskConflictError';
  }
}

export class TaskNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskNotFoundError';
  }
}

export class TaskStore {
  private readonly database: Database.Database;
  private readonly journal: ExecutionJournalManager;
  private eventService: TaskEventService | null = null;

  constructor(
    database?: Database.Database,
    journal?: ExecutionJournalManager,
    eventService?: TaskEventService
  ) {
    this.database = database ?? getDefaultDb();
    this.journal = journal ?? new ExecutionJournalManager(this.database);
    this.eventService = eventService ?? null;
  }

  public getDatabase(): Database.Database {
    return this.database;
  }

  public getJournal(): ExecutionJournalManager {
    return this.journal;
  }

  public setEventService(service: TaskEventService | null): void {
    this.eventService = service;
  }

  public getEventService(): TaskEventService | null {
    return this.eventService;
  }

  public emitEvent(params: {
    taskId: string;
    sessionId: string;
    type: DurableTaskEventType;
    payload: Record<string, unknown>;
    extraSecrets?: Array<string | undefined>;
  }): void {
    this.eventService?.recordAndEmit(params);
  }

  public flushDeferredEvents(): void {
    this.eventService?.flushDeferredPublishes();
  }

  public createTask(input: CreateAgentTaskInput): AgentTaskRecord {
    const session = this.database
      .prepare(`SELECT id, project_id, provider, model, permission_mode FROM sessions WHERE id = ?`)
      .get(input.sessionId) as
      | { id: string; project_id: string; provider: string; model: string; permission_mode: PermissionMode }
      | undefined;

    if (!session) {
      throw new TaskNotFoundError(`Session '${input.sessionId}' not found.`);
    }

    const goal = input.goal?.trim();
    if (!goal) {
      throw new Error('Task goal must be a non-empty string.');
    }

    const taskId = input.id || `task-${crypto.randomUUID()}`;
    const permissionMode: PermissionMode =
      input.permissionMode || session.permission_mode || 'approval_required';
    const provider = (input.provider || session.provider).trim();
    const model = (input.model || session.model).trim();

    const maxIterations = Math.max(1, Math.min(100, input.limits?.maxIterations ?? 15));
    const maxToolCalls = Math.max(1, Math.min(200, input.limits?.maxToolCalls ?? 40));
    const maxDurationMs = Math.max(500, Math.min(3_600_000, input.limits?.maxDurationMs ?? 120_000));
    const maxContextTokens = Math.max(500, Math.min(200_000, input.limits?.maxContextTokens ?? 16_000));
    const maxToolOutputChars = Math.max(200, Math.min(200_000, input.limits?.maxToolOutputChars ?? 12_000));

    const insertTx = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO agent_tasks (
            id, session_id, project_id, goal, state, permission_mode, provider, model,
            max_iterations, max_tool_calls, max_duration_ms, max_context_tokens, max_tool_output_chars
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          taskId,
          session.id,
          session.project_id,
          goal,
          permissionMode,
          provider,
          model,
          maxIterations,
          maxToolCalls,
          maxDurationMs,
          maxContextTokens,
          maxToolOutputChars
        );

      this.logEvent({
        sessionId: session.id,
        taskId,
        category: 'lifecycle',
        level: 'info',
        message: `Task created in 'pending' state (${provider}/${model}, mode=${permissionMode}).`,
        metadata: { permissionMode, provider, model, maxIterations, maxToolCalls, maxDurationMs },
      });
    });

    insertTx();
    return this.getTask(taskId)!;
  }

  public getTask(taskId: string): AgentTaskRecord | undefined {
    return this.database.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(taskId) as
      | AgentTaskRecord
      | undefined;
  }

  public listTasksForSession(sessionId: string): AgentTaskRecord[] {
    return this.database
      .prepare(`SELECT * FROM agent_tasks WHERE session_id = ? ORDER BY created_at DESC, rowid DESC`)
      .all(sessionId) as AgentTaskRecord[];
  }

  public listTasksForProject(projectId: string, limit: number = 20): AgentTaskRecord[] {
    return this.database
      .prepare(`SELECT * FROM agent_tasks WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(projectId, limit) as AgentTaskRecord[];
  }

  public acquireExecutionLock(taskId: string): string {
    const lockToken = crypto.randomUUID();
    const info = this.database
      .prepare(
        `UPDATE agent_tasks
         SET active_run_token = ?,
             started_at = COALESCE(started_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND active_run_token IS NULL`
      )
      .run(lockToken, taskId);

    if (info.changes === 0) {
      const existing = this.getTask(taskId);
      if (!existing) {
        throw new TaskNotFoundError(`Task '${taskId}' not found.`);
      }
      throw new TaskConflictError(`Task '${taskId}' is already executing.`);
    }
    return lockToken;
  }

  public releaseExecutionLock(taskId: string, lockToken: string): void {
    this.database
      .prepare(
        `UPDATE agent_tasks
         SET active_run_token = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND active_run_token = ?`
      )
      .run(taskId, lockToken);
  }

  public transitionTaskState(
    taskId: string,
    toState: AgentState,
    reason: string,
    options: {
      errorDetails?: string;
      completionSummary?: string;
      validationEvidence?: unknown;
    } = {}
  ): AgentTaskRecord {
    const task = this.getTask(taskId);
    if (!task) {
      throw new TaskNotFoundError(`Task '${taskId}' not found.`);
    }

    const fromState = task.state;
    const serializedEvidence =
      options.validationEvidence !== undefined
        ? typeof options.validationEvidence === 'string'
          ? options.validationEvidence
          : JSON.stringify(options.validationEvidence)
        : undefined;

    assertValidAgentTransition(fromState, toState, {
      validationEvidence: serializedEvidence ?? task.validation_evidence,
      reason,
    });

    const safeReason = redactSecrets(reason || `Transitioned to ${toState}`);
    const safeError = options.errorDetails ? redactSecrets(options.errorDetails) : undefined;
    const safeSummary = options.completionSummary ? redactSecrets(options.completionSummary) : undefined;
    const isTerminal = isTerminalAgentState(toState);

    const tx = this.database.transaction(() => {
      const info = this.database
        .prepare(
          `UPDATE agent_tasks
           SET state = ?,
               last_error = CASE WHEN ? IS NOT NULL THEN ? ELSE last_error END,
               completion_summary = CASE WHEN ? IS NOT NULL THEN ? ELSE completion_summary END,
               validation_evidence = CASE WHEN ? IS NOT NULL THEN ? ELSE validation_evidence END,
               completed_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE completed_at END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND state = ?`
        )
        .run(
          toState,
          safeError ?? null,
          safeError ?? null,
          safeSummary ?? null,
          safeSummary ?? null,
          serializedEvidence ?? null,
          serializedEvidence ?? null,
          isTerminal ? 1 : 0,
          taskId,
          fromState
        );

      if (info.changes === 0) {
        throw new TaskConflictError(
          `Concurrent state modification detected while transitioning task '${taskId}' from '${fromState}' to '${toState}'.`
        );
      }

      this.database
        .prepare(
          `INSERT INTO task_state_transitions (id, task_id, session_id, from_state, to_state, reason, error_details)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          crypto.randomUUID(),
          taskId,
          task.session_id,
          fromState,
          toState,
          safeReason,
          safeError ?? null
        );

      const opId = this.journal.createTraceOperation({
        sessionId: task.session_id,
        taskId,
        operationType: 'state_transition',
        name: `${fromState}->${toState}`,
        inputMetadata: { fromState, toState, reason: safeReason },
        provider: task.provider,
        model: task.model,
        initialStatus: 'running',
      });
      this.journal.updateStatus(
        opId,
        toState === 'failed' ? 'failed' : 'succeeded',
        { fromState, toState, reason: safeReason },
        safeError
      );

      this.logEvent({
        sessionId: task.session_id,
        taskId,
        category: 'state_transition',
        level: toState === 'failed' ? 'error' : toState === 'completed_with_warnings' || toState === 'partially_completed' ? 'warn' : 'info',
        message: `${fromState} -> ${toState}: ${safeReason}`,
        metadata: { fromState, toState, ...(safeError ? { error: safeError } : {}) },
      });
    });

    tx();

    const updated = this.getTask(taskId)!;
    this.emitEvent({
      taskId,
      sessionId: updated.session_id,
      type: 'task.state_changed',
      payload: {
        fromState,
        toState,
        reason: safeReason,
        ...(safeError ? { error: safeError } : {}),
        ...(safeSummary ? { completionSummary: safeSummary } : {}),
      },
    });
    if (toState === 'cancelled') {
      this.emitEvent({
        taskId,
        sessionId: updated.session_id,
        type: 'task.cancelled',
        payload: { reason: safeReason },
      });
    } else if (toState === 'failed' && safeError) {
      this.emitEvent({
        taskId,
        sessionId: updated.session_id,
        type: 'task.error',
        payload: { state: toState, message: safeError },
      });
    }
    if (isTerminal) {
      const endReason: StreamEndReason = toState === 'cancelled' ? 'cancelled' : 'terminal_state';
      this.emitEvent({
        taskId,
        sessionId: updated.session_id,
        type: 'stream.end',
        payload: { reason: endReason, state: toState },
      });
    }
    return updated;
  }

  public getTransitionsForTask(taskId: string): TaskStateTransitionRecord[] {
    return this.database
      .prepare(
        `SELECT * FROM task_state_transitions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`
      )
      .all(taskId) as TaskStateTransitionRecord[];
  }

  public incrementCounters(
    taskId: string,
    deltas: {
      iterations?: number;
      toolCalls?: number;
      tokensUsed?: number;
      promptTokens?: number;
      completionTokens?: number;
    }
  ): AgentTaskRecord {
    const itDelta = Math.max(0, Math.floor(deltas.iterations ?? 0));
    const tcDelta = Math.max(0, Math.floor(deltas.toolCalls ?? 0));
    const promptDelta = Math.max(0, Math.floor(deltas.promptTokens ?? 0));
    const completionDelta = Math.max(0, Math.floor(deltas.completionTokens ?? 0));
    const totalDelta = Math.max(
      0,
      Math.floor(deltas.tokensUsed ?? promptDelta + completionDelta)
    );
    this.database
      .prepare(
        `UPDATE agent_tasks
         SET iterations_used = iterations_used + ?,
             tool_calls_used = tool_calls_used + ?,
             tokens_used = tokens_used + ?,
             prompt_tokens_used = prompt_tokens_used + ?,
             completion_tokens_used = completion_tokens_used + ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(itDelta, tcDelta, totalDelta, promptDelta, completionDelta, taskId);
    const updated = this.getTask(taskId)!;
    if (totalDelta > 0 || promptDelta > 0 || completionDelta > 0) {
      this.emitEvent({
        taskId,
        sessionId: updated.session_id,
        type: 'token.usage',
        payload: {
          deltaTotalTokens: totalDelta,
          deltaPromptTokens: promptDelta,
          deltaCompletionTokens: completionDelta,
          totalTokens: updated.tokens_used,
          promptTokens: updated.prompt_tokens_used,
          completionTokens: updated.completion_tokens_used,
        },
      });
    }
    return updated;
  }

  public getTaskTokenUsage(taskId: string): TokenUsageSummary {
    const task = this.getTask(taskId);
    return {
      totalTokens: task?.tokens_used ?? 0,
      promptTokens: task?.prompt_tokens_used ?? 0,
      completionTokens: task?.completion_tokens_used ?? 0,
    };
  }

  public getSessionTokenSummary(sessionId: string): TokenUsageSummary {
    const row = this.database
      .prepare(
        `SELECT
           COALESCE(SUM(tokens_used), 0) AS total_tokens,
           COALESCE(SUM(prompt_tokens_used), 0) AS prompt_tokens,
           COALESCE(SUM(completion_tokens_used), 0) AS completion_tokens,
           COUNT(*) AS task_count
         FROM agent_tasks
         WHERE session_id = ?`
      )
      .get(sessionId) as
      | { total_tokens: number; prompt_tokens: number; completion_tokens: number; task_count: number }
      | undefined;

    return {
      totalTokens: row?.total_tokens ?? 0,
      promptTokens: row?.prompt_tokens ?? 0,
      completionTokens: row?.completion_tokens ?? 0,
      taskCount: row?.task_count ?? 0,
    };
  }

  public getAppSetting(key: string): string | null {
    const row = this.database
      .prepare(`SELECT value FROM app_settings WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  public setAppSetting(key: string, value: string | null): void {
    if (value === null) {
      this.database.prepare(`DELETE FROM app_settings WHERE key = ?`).run(key);
      return;
    }
    this.database
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
      )
      .run(key, value);
  }

  public savePlan(
    taskId: string,
    sessionId: string,
    goal: string,
    plan: StructuredPlanInput,
    validated: boolean
  ): { plan: ExecutionPlanRecord; items: TaskItemRecord[] } {
    const planId = `plan-${crypto.randomUUID()}`;
    const serializedPlan = JSON.stringify(plan);

    const tx = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO execution_plans (
            id, session_id, task_id, task_description, intended_outcome,
            relevant_files, risks, required_tools, plan_json, validated, status, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
        )
        .run(
          planId,
          sessionId,
          taskId,
          goal,
          plan.intendedOutcome,
          JSON.stringify(plan.relevantFiles),
          JSON.stringify(plan.risks),
          JSON.stringify(plan.requiredTools),
          serializedPlan,
          validated ? 1 : 0,
          validated ? 'validated' : 'pending'
        );

      const itemStmt = this.database.prepare(
        `INSERT INTO task_items (
          id, plan_id, title, description, status, dependencies,
          expected_output, acceptance_criteria, related_files, completion_evidence, step_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      plan.steps.forEach((step, idx) => {
        itemStmt.run(
          `${planId}:${step.id}`,
          planId,
          step.title,
          step.description,
          step.status || 'pending',
          JSON.stringify(step.dependencies || []),
          step.expectedOutput,
          step.acceptanceCriteria,
          JSON.stringify(step.relatedFiles || []),
          step.completionEvidence ?? null,
          idx
        );
      });
    });

    tx();
    const saved = this.getPlanByTask(taskId)!;
    this.emitEvent({
      taskId,
      sessionId,
      type: 'plan.updated',
      payload: {
        planId: saved.plan.id,
        intendedOutcome: saved.plan.intended_outcome,
        validated,
        steps: saved.items.map((item) => ({
          id: item.id,
          title: item.title,
          status: item.status,
          stepOrder: item.step_order,
        })),
      },
    });
    return saved;
  }

  public getPlanByTask(
    taskId: string
  ): { plan: ExecutionPlanRecord; items: TaskItemRecord[] } | undefined {
    const plan = this.database
      .prepare(`SELECT * FROM execution_plans WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(taskId) as ExecutionPlanRecord | undefined;

    if (!plan) return undefined;

    const items = this.database
      .prepare(`SELECT * FROM task_items WHERE plan_id = ? ORDER BY step_order ASC, rowid ASC`)
      .all(plan.id) as TaskItemRecord[];

    return { plan, items };
  }

  public updatePlanStepStatuses(
    planId: string,
    status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped',
    evidenceByRelatedFile?: Map<string, string>,
    options: { onlyFiles?: Set<string> } = {}
  ): void {
    const items = this.database
      .prepare(`SELECT * FROM task_items WHERE plan_id = ? ORDER BY step_order ASC`)
      .all(planId) as TaskItemRecord[];

    const stmt = this.database.prepare(
      `UPDATE task_items SET status = ?, completion_evidence = COALESCE(?, completion_evidence) WHERE id = ?`
    );

    const tx = this.database.transaction(() => {
      for (const item of items) {
        let files: string[] = [];
        try {
          files = JSON.parse(item.related_files || '[]');
        } catch {
          files = [];
        }
        if (options.onlyFiles && options.onlyFiles.size > 0) {
          const touchesTarget =
            files.some((f) => options.onlyFiles!.has(f)) ||
            /\b(write|create|edit|modify|update|patch)\b/i.test(`${item.title} ${item.description || ''}`);
          if (!touchesTarget) {
            continue;
          }
        }
        let evidence: string | null = null;
        if (evidenceByRelatedFile) {
          const matched = files.map((f) => evidenceByRelatedFile.get(f)).filter(Boolean);
          if (matched.length > 0) {
            evidence = matched.join('; ');
          }
        }
        stmt.run(status, evidence, item.id);
      }
    });

    tx();
    const planRow = this.database
      .prepare(`SELECT id, task_id, session_id, intended_outcome, validated FROM execution_plans WHERE id = ?`)
      .get(planId) as
      | { id: string; task_id: string; session_id: string; intended_outcome: string | null; validated: number }
      | undefined;
    if (planRow) {
      const updatedItems = this.database
        .prepare(`SELECT id, title, status, step_order FROM task_items WHERE plan_id = ? ORDER BY step_order ASC, rowid ASC`)
        .all(planId) as Array<{ id: string; title: string; status: string; step_order: number }>;
      this.emitEvent({
        taskId: planRow.task_id,
        sessionId: planRow.session_id,
        type: 'plan.updated',
        payload: {
          planId: planRow.id,
          intendedOutcome: planRow.intended_outcome,
          validated: Boolean(planRow.validated),
          steps: updatedItems.map((it) => ({
            id: it.id,
            title: it.title,
            status: it.status,
            stepOrder: it.step_order,
          })),
        },
      });
    }
  }

  public recordToolExecutionStart(params: {
    operationId: string;
    taskId: string;
    sessionId: string;
    toolCallId: string;
    toolName: string;
    argumentsJson: string;
    status: 'pending' | 'awaiting_approval' | 'proposed' | 'running';
    approvalId?: string | null;
    proposalOperationId?: string | null;
  }): string {
    const existing = this.database
      .prepare(`SELECT id, status FROM tool_executions WHERE operation_id = ?`)
      .get(params.operationId) as { id: string; status: string } | undefined;

    if (existing) {
      if (existing.status !== params.status) {
        this.database
          .prepare(`UPDATE tool_executions SET status = ? WHERE id = ?`)
          .run(params.status, existing.id);
        if (params.status === 'running') {
          this.emitEvent({
            taskId: params.taskId,
            sessionId: params.sessionId,
            type: 'tool.started',
            payload: {
              operationId: params.operationId,
              toolCallId: params.toolCallId,
              toolName: params.toolName,
              status: params.status,
              argumentsPreview: params.argumentsJson,
              ...(params.approvalId ? { approvalId: params.approvalId } : {}),
              ...(params.proposalOperationId ? { proposalOperationId: params.proposalOperationId } : {}),
            },
          });
        }
      }
      return existing.id;
    }

    const id = `tex-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO tool_executions (
          id, operation_id, task_id, session_id, tool_call_id, tool_name,
          arguments_json, raw_arguments_json, approval_id, proposal_operation_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.operationId,
        params.taskId,
        params.sessionId,
        params.toolCallId,
        params.toolName,
        redactSecrets(params.argumentsJson),
        params.argumentsJson,
        params.approvalId ?? null,
        params.proposalOperationId ?? null,
        params.status
      );
    this.emitEvent({
      taskId: params.taskId,
      sessionId: params.sessionId,
      type: params.status === 'running' ? 'tool.started' : 'tool.proposed',
      payload: {
        operationId: params.operationId,
        toolCallId: params.toolCallId,
        toolName: params.toolName,
        status: params.status,
        argumentsPreview: params.argumentsJson,
        ...(params.approvalId ? { approvalId: params.approvalId } : {}),
        ...(params.proposalOperationId ? { proposalOperationId: params.proposalOperationId } : {}),
      },
    });
    return id;
  }

  public updateToolExecutionResult(params: {
    operationId: string;
    status:
      | 'running'
      | 'succeeded'
      | 'failed'
      | 'rejected'
      | 'cancelled'
      | 'timed_out_cancelled'
      | 'outcome_unknown';
    outputText?: string;
    outputTruncated?: boolean;
    errorMessage?: string;
    durationMs?: number;
  }): void {
    const isTerminal = params.status !== 'running';
    this.database
      .prepare(
        `UPDATE tool_executions
         SET status = ?,
             output_text = CASE WHEN ? IS NOT NULL THEN ? ELSE output_text END,
             output_truncated = CASE WHEN ? IS NOT NULL THEN ? ELSE output_truncated END,
             error_message = CASE WHEN ? IS NOT NULL THEN ? ELSE error_message END,
             duration_ms = COALESCE(?, duration_ms),
             completed_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE completed_at END
         WHERE operation_id = ?`
      )
      .run(
        params.status,
        params.outputText ?? null,
        params.outputText ? redactSecrets(params.outputText) : null,
        params.outputTruncated !== undefined ? 1 : null,
        params.outputTruncated ? 1 : 0,
        params.errorMessage ?? null,
        params.errorMessage ? redactSecrets(params.errorMessage) : null,
        params.durationMs ?? null,
        isTerminal ? 1 : 0,
        params.operationId
      );

    if (isTerminal) {
      const row = this.database
        .prepare(
          `SELECT task_id, session_id, tool_call_id, tool_name, approval_id FROM tool_executions WHERE operation_id = ?`
        )
        .get(params.operationId) as
        | {
            task_id: string;
            session_id: string;
            tool_call_id: string;
            tool_name: string;
            approval_id: string | null;
          }
        | undefined;
      if (row) {
        this.emitEvent({
          taskId: row.task_id,
          sessionId: row.session_id,
          type: 'tool.finished',
          payload: {
            operationId: params.operationId,
            toolCallId: row.tool_call_id,
            toolName: row.tool_name,
            status: params.status,
            outputTruncated: Boolean(params.outputTruncated),
            ...(params.outputText ? { outputPreview: params.outputText } : {}),
            ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
            ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
            ...(row.approval_id ? { approvalId: row.approval_id } : {}),
          },
        });
      }
    }
  }

  public getToolExecutionsForTask(taskId: string): ToolExecutionRecord[] {
    const rows = this.database
      .prepare(`SELECT * FROM tool_executions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId) as any[];
    return rows.map(({ raw_arguments_json: _raw, ...pub }) => pub as ToolExecutionRecord);
  }

  /**
   * Internal-only query that preserves `raw_arguments_json` for crash reconciliation
   * and unredacted validation checks.
   */
  public getInternalToolExecutionsForTask(taskId: string): InternalToolExecutionRecord[] {
    return this.database
      .prepare(`SELECT * FROM tool_executions WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId) as InternalToolExecutionRecord[];
  }

  public enqueueTurnToolCalls(
    taskId: string,
    sessionId: string,
    assistantMessageId: string,
    calls: ProviderToolCall[]
  ): TurnToolCallRecord[] {
    const stmt = this.database.prepare(
      `INSERT INTO task_turn_tool_calls (
        id, task_id, session_id, assistant_message_id, call_index,
        tool_call_id, tool_name, raw_arguments_json, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
    );

    const tx = this.database.transaction(() => {
      calls.forEach((tc, idx) => {
        const rawArgs =
          typeof tc.arguments === 'string'
            ? tc.arguments
            : JSON.stringify(tc.arguments ?? {});
        stmt.run(
          `ttc-${crypto.randomUUID()}`,
          taskId,
          sessionId,
          assistantMessageId,
          idx,
          tc.id,
          tc.name,
          rawArgs
        );
      });
    });

    tx();
    return this.getTurnToolCallsForAssistantMessage(taskId, assistantMessageId);
  }

  public getTurnToolCallsForAssistantMessage(
    taskId: string,
    assistantMessageId: string
  ): TurnToolCallRecord[] {
    return this.database
      .prepare(
        `SELECT * FROM task_turn_tool_calls
         WHERE task_id = ? AND assistant_message_id = ?
         ORDER BY call_index ASC`
      )
      .all(taskId, assistantMessageId) as TurnToolCallRecord[];
  }

  public getPendingTurnToolCallQueue(taskId: string): TurnToolCallRecord[] {
    const firstBatch = this.database
      .prepare(
        `SELECT assistant_message_id FROM task_turn_tool_calls
         WHERE task_id = ? AND results_flushed = 0
         ORDER BY created_at ASC, rowid ASC
         LIMIT 1`
      )
      .get(taskId) as { assistant_message_id: string } | undefined;

    if (!firstBatch) return [];
    return this.getTurnToolCallsForAssistantMessage(taskId, firstBatch.assistant_message_id);
  }

  public hasUnprocessedTurnToolCalls(taskId: string): boolean {
    const row = this.database
      .prepare(
        `SELECT 1 AS found FROM task_turn_tool_calls
         WHERE task_id = ?
           AND (results_flushed = 0 OR status IN ('pending', 'awaiting_approval', 'running', 'outcome_unknown'))
         LIMIT 1`
      )
      .get(taskId) as { found: number } | undefined;
    return Boolean(row);
  }

  public updateTurnToolCallState(
    id: string,
    updates: {
      status?: TurnToolCallStatus;
      approvalId?: string | null;
      operationId?: string | null;
      resultJson?: string | null;
      isError?: boolean;
    }
  ): void {
    this.database
      .prepare(
        `UPDATE task_turn_tool_calls
         SET status = COALESCE(?, status),
             approval_id = CASE WHEN ? = 1 THEN ? ELSE approval_id END,
             operation_id = CASE WHEN ? = 1 THEN ? ELSE operation_id END,
             result_json = CASE WHEN ? = 1 THEN ? ELSE result_json END,
             is_error = CASE WHEN ? = 1 THEN ? ELSE is_error END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(
        updates.status ?? null,
        updates.approvalId !== undefined ? 1 : 0,
        updates.approvalId ?? null,
        updates.operationId !== undefined ? 1 : 0,
        updates.operationId ?? null,
        updates.resultJson !== undefined ? 1 : 0,
        updates.resultJson ?? null,
        updates.isError !== undefined ? 1 : 0,
        updates.isError ? 1 : 0,
        id
      );
  }

  public updateTurnToolCallByOperationId(
    operationId: string,
    updates: {
      status?: TurnToolCallStatus;
      resultJson?: string | null;
      isError?: boolean;
    }
  ): void {
    this.database
      .prepare(
        `UPDATE task_turn_tool_calls
         SET status = COALESCE(?, status),
             result_json = CASE WHEN ? = 1 THEN ? ELSE result_json END,
             is_error = CASE WHEN ? = 1 THEN ? ELSE is_error END,
             updated_at = CURRENT_TIMESTAMP
         WHERE operation_id = ?`
      )
      .run(
        updates.status ?? null,
        updates.resultJson !== undefined ? 1 : 0,
        updates.resultJson ?? null,
        updates.isError !== undefined ? 1 : 0,
        updates.isError ? 1 : 0,
        operationId
      );
  }

  public markTurnBatchResultsFlushed(taskId: string, assistantMessageId: string): void {
    this.database
      .prepare(
        `UPDATE task_turn_tool_calls
         SET results_flushed = 1, updated_at = CURRENT_TIMESTAMP
         WHERE task_id = ? AND assistant_message_id = ?`
      )
      .run(taskId, assistantMessageId);
  }

  public cancelRemainingTurnToolCalls(taskId: string, reason: string): number {
    const cancelResult = JSON.stringify({
      error: redactSecrets(reason),
      errorType: 'cancelled',
      outcomeStatus: 'cancelled_before_execution',
      confirmedCancelled: true,
    });
    const info = this.database
      .prepare(
        `UPDATE task_turn_tool_calls
         SET status = 'cancelled',
             result_json = COALESCE(result_json, ?),
             is_error = 1,
             results_flushed = 1,
             updated_at = CURRENT_TIMESTAMP
         WHERE task_id = ? AND status IN ('pending', 'awaiting_approval')`
      )
      .run(cancelResult, taskId);
    return info.changes;
  }

  public recordFileModification(params: {
    projectId: string;
    sessionId: string;
    taskId: string;
    operationId: string;
    relativePath: string;
    action: 'created' | 'modified';
    existedBefore: boolean;
    beforeSha256: string | null;
    afterSha256: string;
  }): FileModificationRecord {
    const id = `fmod-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO file_modifications (
          id, project_id, session_id, task_id, operation_id,
          relative_path, action, existed_before, before_sha256, after_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.projectId,
        params.sessionId,
        params.taskId,
        params.operationId,
        params.relativePath,
        params.action,
        params.existedBefore ? 1 : 0,
        params.beforeSha256,
        params.afterSha256
      );
    return this.database.prepare(`SELECT * FROM file_modifications WHERE id = ?`).get(id) as FileModificationRecord;
  }

  public getFileModificationsForTask(taskId: string): FileModificationRecord[] {
    return this.database
      .prepare(`SELECT * FROM file_modifications WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId) as FileModificationRecord[];
  }

  public getFileModificationsForProject(projectId: string): FileModificationRecord[] {
    return this.database
      .prepare(`SELECT * FROM file_modifications WHERE project_id = ? ORDER BY created_at DESC, rowid DESC`)
      .all(projectId) as FileModificationRecord[];
  }

  public saveContextSnapshot(params: {
    sessionId: string;
    taskId: string;
    iteration: number;
    estimatedTokens: number;
    maxTokens: number;
    compacted: boolean;
    includedFiles: string[];
    omittedItems: string[];
    summaryText: string;
  }): ContextSnapshotRecord {
    const id = `ctx-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO context_snapshots (
          id, session_id, task_id, iteration, estimated_tokens, max_tokens,
          compacted, included_files, omitted_items, summary_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.sessionId,
        params.taskId,
        params.iteration,
        params.estimatedTokens,
        params.maxTokens,
        params.compacted ? 1 : 0,
        JSON.stringify(params.includedFiles),
        JSON.stringify(params.omittedItems),
        redactSecrets(params.summaryText)
      );
    return this.database.prepare(`SELECT * FROM context_snapshots WHERE id = ?`).get(id) as ContextSnapshotRecord;
  }

  public getContextSnapshotsForTask(taskId: string): ContextSnapshotRecord[] {
    return this.database
      .prepare(`SELECT * FROM context_snapshots WHERE task_id = ? ORDER BY iteration ASC, rowid ASC`)
      .all(taskId) as ContextSnapshotRecord[];
  }

  public getContextSnapshotsForSession(sessionId: string): ContextSnapshotRecord[] {
    return this.database
      .prepare(`SELECT * FROM context_snapshots WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(sessionId) as ContextSnapshotRecord[];
  }

  public logEvent(params: {
    sessionId: string;
    taskId?: string | null;
    category: AgentLogCategory;
    level: 'info' | 'warn' | 'error';
    message: string;
    metadata?: unknown;
  }): void {
    const safeMsg = redactSecrets(params.message).slice(0, 2000);
    const safeMeta =
      params.metadata !== undefined ? redactSecrets(JSON.stringify(params.metadata)).slice(0, 4000) : null;
    this.database
      .prepare(
        `INSERT INTO agent_logs (id, session_id, task_id, category, level, message, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `log-${crypto.randomUUID()}`,
        params.sessionId,
        params.taskId ?? null,
        params.category,
        params.level,
        safeMsg,
        safeMeta
      );
  }

  public getLogsForTask(taskId: string): AgentLogRecord[] {
    return this.database
      .prepare(`SELECT * FROM agent_logs WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId) as AgentLogRecord[];
  }

  /**
   * Task-scoped idempotent recovery for a single confirmed interrupted task.
   * Never touches pending approvals or unrelated tasks in the same session.
   */
  public recoverInterruptedTask(
    taskId: string,
    reason: string = 'Execution interrupted before completion; reconciled into paused_recovery for safe inspection.'
  ): boolean {
    const activeStates = new Set(['planning', 'executing', 'validating', 'debugging']);
    const recoverSingle = this.database.transaction(() => {
      const task = this.getTask(taskId);
      if (!task) {
        return false;
      }

      if (!activeStates.has(task.state)) {
        // Already paused/terminal/awaiting_approval -> idempotent no-op (only clear stale lock if any)
        if (task.active_run_token) {
          this.database
            .prepare(`UPDATE agent_tasks SET active_run_token = NULL WHERE id = ?`)
            .run(task.id);
        }
        return false;
      }

      const previousState = task.state;
      this.database
        .prepare(`UPDATE agent_tasks SET active_run_token = NULL WHERE id = ?`)
        .run(task.id);

      this.transitionTaskState(task.id, 'paused_recovery', reason, {
        errorDetails: 'Interrupted during active execution; verify journal outcomes before resuming.',
      });

      this.database
        .prepare(
          `UPDATE tool_executions
           SET status = 'outcome_unknown',
               error_message = COALESCE(error_message, ?),
               completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
           WHERE task_id = ? AND status IN ('pending', 'running')`
        )
        .run(redactSecrets(reason), task.id);

      this.database
        .prepare(
          `UPDATE task_turn_tool_calls
           SET status = 'outcome_unknown',
               updated_at = CURRENT_TIMESTAMP
           WHERE task_id = ? AND status = 'running'`
        )
        .run(task.id);

      const recoveredOps = this.journal.recoverTaskOperations(task.id, reason);

      this.logEvent({
        sessionId: task.session_id,
        taskId: task.id,
        category: 'recovery',
        level: 'warn',
        message: `Recovered interrupted task '${task.id}' from '${previousState}' into 'paused_recovery' (${recoveredOps} journal operation(s) marked outcome_unknown).`,
        metadata: { previousState, recoveredOps, reason },
      });

      return true;
    });

    return recoverSingle();
  }

  /**
   * Transitions confirmed active/interrupted tasks on server startup to 'paused_recovery',
   * clears stale execution locks (including awaiting_approval without altering approval status),
   * and recovers ONLY those interrupted tasks' in-flight journal rows (never pending approvals or unrelated tasks).
   */
  public recoverInterruptedTasks(sessionId?: string): number {
    const activeStates = ['planning', 'executing', 'validating', 'debugging'];
    const placeholders = activeStates.map(() => '?').join(', ');
    const whereClause = sessionId
      ? `state IN (${placeholders}) AND session_id = ?`
      : `state IN (${placeholders})`;
    const queryArgs = sessionId ? [...activeStates, sessionId] : activeStates;

    const interrupted = this.database
      .prepare(`SELECT id FROM agent_tasks WHERE ${whereClause}`)
      .all(...queryArgs) as Array<{ id: string }>;

    let recoveredCount = 0;

    const recoverTx = this.database.transaction(() => {
      for (const task of interrupted) {
        if (this.recoverInterruptedTask(task.id)) {
          recoveredCount++;
        }
      }

      // Clear stale locks on awaiting_approval / pending / paused tasks without losing their state or pending approvals
      if (sessionId) {
        this.database
          .prepare(
            `UPDATE agent_tasks SET active_run_token = NULL WHERE session_id = ? AND active_run_token IS NOT NULL AND state NOT IN ('planning', 'executing', 'validating', 'debugging')`
          )
          .run(sessionId);
      } else {
        this.database
          .prepare(
            `UPDATE agent_tasks SET active_run_token = NULL WHERE active_run_token IS NOT NULL AND state NOT IN ('planning', 'executing', 'validating', 'debugging')`
          )
          .run();
      }

      // Recover any remaining interrupted-task operations or Phase 1 legacy (task_id IS NULL) rows
      this.journal.recoverInterruptedOperations(sessionId);
    });

    recoverTx();
    return recoveredCount;
  }
}
