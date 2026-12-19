import type Database from 'better-sqlite3';
import crypto from 'crypto';
import { getDefaultDb } from './db.js';
import { redactSecrets } from './security.js';

export type JournalStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'outcome_unknown';

export type JournalOperationType =
  | 'state_transition'
  | 'model_request'
  | 'tool_proposal'
  | 'tool_call'
  | 'approval_request'
  | 'validation'
  | 'recovery';

export interface JournalRecord {
  operation_id: string;
  session_id: string;
  task_id: string | null;
  operation_type: JournalOperationType;
  tool_name: string;
  arguments: string;
  input_metadata: string | null;
  output_metadata: string | null;
  provider: string | null;
  model: string | null;
  status: JournalStatus;
  result: string | null;
  error: string | null;
  recovery_reason: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateTraceOperationInput {
  sessionId: string;
  taskId?: string | null;
  operationType: JournalOperationType;
  name: string;
  inputMetadata?: unknown;
  provider?: string | null;
  model?: string | null;
  initialStatus?: 'pending' | 'running';
}

export class JournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JournalError';
  }
}

const ALLOWED_TRANSITIONS: Record<JournalStatus, ReadonlyArray<JournalStatus>> = {
  pending: ['running', 'failed', 'outcome_unknown'],
  running: ['succeeded', 'failed', 'outcome_unknown'],
  succeeded: [],
  failed: [],
  // Unknown outcomes must never be automatically retried or overwritten blindly
  outcome_unknown: [],
};

export class ExecutionJournalManager {
  private readonly database: Database.Database;

  constructor(database?: Database.Database) {
    this.database = database ?? getDefaultDb();
  }

  public static isValidTransition(fromStatus: JournalStatus, toStatus: JournalStatus): boolean {
    return ALLOWED_TRANSITIONS[fromStatus]?.includes(toStatus) ?? false;
  }

  public createOperation(sessionId: string, toolName: string, args: unknown): string {
    return this.createTraceOperation({
      sessionId,
      operationType: 'tool_call',
      name: toolName,
      inputMetadata: args,
      initialStatus: 'pending',
    });
  }

  public createTraceOperation(input: CreateTraceOperationInput): string {
    if (!input.sessionId || !input.name) {
      throw new JournalError('sessionId and name are required.');
    }

    const operationId = crypto.randomUUID();
    const argsStr = redactSecrets(JSON.stringify(input.inputMetadata ?? {}));
    const status = input.initialStatus ?? 'pending';
    const startedAtExpr = status === 'running' ? 'CURRENT_TIMESTAMP' : 'NULL';

    const stmt = this.database.prepare(`
      INSERT INTO execution_journal (
        operation_id, session_id, task_id, operation_type, tool_name,
        arguments, input_metadata, provider, model, status, started_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${startedAtExpr})
    `);
    stmt.run(
      operationId,
      input.sessionId,
      input.taskId ?? null,
      input.operationType,
      input.name,
      argsStr,
      argsStr,
      input.provider ?? null,
      input.model ?? null,
      status
    );
    return operationId;
  }

  public getOperation(operationId: string): JournalRecord | undefined {
    const stmt = this.database.prepare(`
      SELECT * FROM execution_journal WHERE operation_id = ?
    `);
    return stmt.get(operationId) as JournalRecord | undefined;
  }

  private static getAllowedSourceStatuses(toStatus: JournalStatus): JournalStatus[] {
    return (Object.keys(ALLOWED_TRANSITIONS) as JournalStatus[]).filter((fromStatus) =>
      ALLOWED_TRANSITIONS[fromStatus].includes(toStatus)
    );
  }

  public updateStatus(
    operationId: string,
    newStatus: JournalStatus,
    result?: unknown,
    error?: string
  ): JournalRecord {
    const allowedFrom = ExecutionJournalManager.getAllowedSourceStatuses(newStatus);
    if (allowedFrom.length === 0) {
      const existing = this.getOperation(operationId);
      if (!existing) {
        throw new JournalError(`Operation '${operationId}' does not exist.`);
      }
      throw new JournalError(
        `Invalid journal state transition from '${existing.status}' to '${newStatus}' for operation '${operationId}'.`
      );
    }

    const hasResult = result !== undefined ? 1 : 0;
    const serializedResult = result !== undefined ? redactSecrets(JSON.stringify(result)) : null;
    const hasError = error !== undefined ? 1 : 0;
    const nextError = error !== undefined ? redactSecrets(error) : null;
    const placeholders = allowedFrom.map(() => '?').join(', ');
    const markStarted = newStatus === 'running' ? 1 : 0;
    const markEnded =
      newStatus === 'succeeded' || newStatus === 'failed' || newStatus === 'outcome_unknown' ? 1 : 0;

    const stmt = this.database.prepare(`
      UPDATE execution_journal
      SET status = ?,
          result = CASE WHEN ? = 1 THEN ? ELSE result END,
          output_metadata = CASE WHEN ? = 1 THEN ? ELSE output_metadata END,
          error = CASE WHEN ? = 1 THEN ? ELSE error END,
          started_at = CASE WHEN ? = 1 THEN COALESCE(started_at, CURRENT_TIMESTAMP) ELSE started_at END,
          ended_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE ended_at END,
          updated_at = CURRENT_TIMESTAMP
      WHERE operation_id = ? AND status IN (${placeholders})
    `);
    const info = stmt.run(
      newStatus,
      hasResult,
      serializedResult,
      hasResult,
      serializedResult,
      hasError,
      nextError,
      markStarted,
      markEnded,
      operationId,
      ...allowedFrom
    );

    if (info.changes === 0) {
      const existing = this.getOperation(operationId);
      if (!existing) {
        throw new JournalError(`Operation '${operationId}' does not exist.`);
      }
      throw new JournalError(
        `Invalid journal state transition from '${existing.status}' to '${newStatus}' for operation '${operationId}'.`
      );
    }

    const updated = this.getOperation(operationId);
    if (!updated) {
      throw new JournalError(`Failed to reload updated operation '${operationId}'.`);
    }
    return updated;
  }

  public canRetryOperation(operationId: string): boolean {
    const existing = this.getOperation(operationId);
    if (!existing) return false;
    return existing.status === 'failed';
  }

  /**
   * Explicitly reconciles an interrupted 'outcome_unknown' operation after human/system verification.
   * This prevents blindly repeating operations whose previous execution outcome is uncertain.
   */
  public reconcileUnknownOperation(
    operationId: string,
    resolution: 'succeeded' | 'failed',
    note: string
  ): JournalRecord {
    const cleanNote = redactSecrets(note || `Reconciled as ${resolution}.`);
    const stmt = this.database.prepare(`
      UPDATE execution_journal
      SET status = ?,
          output_metadata = ?,
          error = CASE WHEN ? = 'failed' THEN ? ELSE error END,
          ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP),
          updated_at = CURRENT_TIMESTAMP
      WHERE operation_id = ? AND status = 'outcome_unknown'
    `);
    const info = stmt.run(
      resolution,
      JSON.stringify({ reconciled: true, resolution, note: cleanNote }),
      resolution,
      cleanNote,
      operationId
    );

    if (info.changes === 0) {
      const existing = this.getOperation(operationId);
      if (!existing) {
        throw new JournalError(`Operation '${operationId}' does not exist.`);
      }
      throw new JournalError(
        `Only 'outcome_unknown' operations can be reconciled (current status: '${existing.status}').`
      );
    }

    return this.getOperation(operationId)!;
  }

  /**
   * Task-scoped idempotent crash recovery.
   * Recovers ONLY pending/running non-approval operations belonging to a task confirmed
   * to be interrupted ('planning', 'executing', 'validating', 'debugging', or 'paused_recovery').
   * Never modifies pending approvals, unrelated tasks, or completed/cancelled tasks.
   */
  public recoverTaskOperations(
    taskId: string,
    reason: string = 'Task execution interrupted before completion.'
  ): number {
    const task = this.database
      .prepare(`SELECT id, state FROM agent_tasks WHERE id = ?`)
      .get(taskId) as { id: string; state: string } | undefined;

    if (!task) {
      return 0;
    }

    const recoverableTaskStates = new Set([
      'planning',
      'executing',
      'validating',
      'debugging',
      'paused_recovery',
    ]);
    if (!recoverableTaskStates.has(task.state)) {
      return 0;
    }

    const safeReason = redactSecrets(reason);
    const inFlight = this.database
      .prepare(
        `SELECT operation_id, status, output_metadata FROM execution_journal
         WHERE task_id = ?
           AND status IN ('pending', 'running')
           AND operation_type != 'approval_request'`
      )
      .all(taskId) as Array<{ operation_id: string; status: string; output_metadata: string | null }>;

    if (inFlight.length === 0) {
      return 0;
    }

    const updateStmt = this.database.prepare(`
      UPDATE execution_journal
      SET status = 'outcome_unknown',
          recovery_reason = ?,
          error = COALESCE(error, ?),
          output_metadata = ?,
          ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP),
          updated_at = CURRENT_TIMESTAMP
      WHERE operation_id = ? AND status IN ('pending', 'running')
    `);

    let updatedCount = 0;
    const tx = this.database.transaction(() => {
      for (const op of inFlight) {
        const meta = JSON.stringify({
          recovered: true,
          taskId,
          previousStatus: op.status,
          recoveryReason: safeReason,
        });
        const info = updateStmt.run(safeReason, safeReason, meta, op.operation_id);
        updatedCount += info.changes;
      }
    });
    tx();
    return updatedCount;
  }

  /**
   * Transitions interrupted 'pending' or 'running' operations to 'outcome_unknown'.
   * - Never touches 'approval_request' operations (pending approvals stay recoverable).
   * - When taskId is specified, recovers strictly that task.
   * - When sessionId (or global) is specified, identifies confirmed interrupted tasks first
   *   and recovers only their operations (plus legacy Phase 1 rows where task_id IS NULL).
   */
  public recoverInterruptedOperations(
    sessionId?: string,
    options: { taskId?: string; reason?: string } = {}
  ): number {
    const safeReason = redactSecrets(
      options.reason || 'Session interrupted due to server restart.'
    );

    if (options.taskId) {
      return this.recoverTaskOperations(options.taskId, safeReason);
    }

    let totalRecovered = 0;

    const tx = this.database.transaction(() => {
      // 1. Recover ONLY confirmed interrupted Phase 2 tasks (never pending/awaiting_approval/completed/cancelled/failed)
      const interruptedTasks = (
        sessionId
          ? this.database
              .prepare(
                `SELECT id FROM agent_tasks
                 WHERE session_id = ?
                   AND state IN ('planning', 'executing', 'validating', 'debugging', 'paused_recovery')`
              )
              .all(sessionId)
          : this.database
              .prepare(
                `SELECT id FROM agent_tasks
                 WHERE state IN ('planning', 'executing', 'validating', 'debugging', 'paused_recovery')`
              )
              .all()
      ) as Array<{ id: string }>;

      for (const t of interruptedTasks) {
        totalRecovered += this.recoverTaskOperations(t.id, safeReason);
      }

      // 2. Recover legacy Phase 1 journal entries (task_id IS NULL), never touching approval_request rows
      const legacyStmt = sessionId
        ? this.database.prepare(`
            UPDATE execution_journal
            SET status = 'outcome_unknown',
                recovery_reason = ?,
                error = COALESCE(error, ?),
                ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP),
                updated_at = CURRENT_TIMESTAMP
            WHERE task_id IS NULL
              AND operation_type != 'approval_request'
              AND status IN ('pending', 'running')
              AND session_id = ?
          `)
        : this.database.prepare(`
            UPDATE execution_journal
            SET status = 'outcome_unknown',
                recovery_reason = ?,
                error = COALESCE(error, ?),
                ended_at = COALESCE(ended_at, CURRENT_TIMESTAMP),
                updated_at = CURRENT_TIMESTAMP
            WHERE task_id IS NULL
              AND operation_type != 'approval_request'
              AND status IN ('pending', 'running')
          `);

      const legacyInfo = sessionId
        ? legacyStmt.run(safeReason, safeReason, sessionId)
        : legacyStmt.run(safeReason, safeReason);
      totalRecovered += legacyInfo.changes;
    });

    tx();
    return totalRecovered;
  }

  public getUnknownOperationsForTask(taskId: string): JournalRecord[] {
    return this.database
      .prepare(
        `SELECT * FROM execution_journal WHERE task_id = ? AND status = 'outcome_unknown' ORDER BY created_at ASC, rowid ASC`
      )
      .all(taskId) as JournalRecord[];
  }

  public getJournalForSession(sessionId: string): JournalRecord[] {
    const stmt = this.database.prepare(`
      SELECT * FROM execution_journal WHERE session_id = ? ORDER BY created_at ASC, rowid ASC
    `);
    return stmt.all(sessionId) as JournalRecord[];
  }

  public getJournalForTask(taskId: string): JournalRecord[] {
    const stmt = this.database.prepare(`
      SELECT * FROM execution_journal WHERE task_id = ? ORDER BY created_at ASC, rowid ASC
    `);
    return stmt.all(taskId) as JournalRecord[];
  }
}
