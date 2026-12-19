import type Database from 'better-sqlite3';
import crypto from 'crypto';
import { ExecutionJournalManager } from '../journal.js';
import { redactSecrets } from '../security.js';
import type { PermissionMode, TaskStore } from './taskStore.js';
import {
  ToolValidationError,
  parseStoredJsonObject,
  type DiffPresentationMetadata,
  type FileBaselineSnapshot,
  type FileDiffPresentation,
  type ToolPermissionOperation,
} from './toolRegistry.js';

export const MAX_PROPOSED_CHANGES_CHARS = 64_000;

export type PermissionDecision = 'allow' | 'require_approval' | 'deny';

export interface OperationPermissionConfig {
  read?: PermissionDecision;
  search?: PermissionDecision;
  create?: PermissionDecision;
  modify?: PermissionDecision;
  inspect?: PermissionDecision;
  execute?: PermissionDecision;
}

export interface ApprovalRequestRecord {
  id: string;
  session_id: string;
  task_id: string;
  operation_id: string;
  proposal_operation_id: string | null;
  execution_operation_id: string | null;
  tool_name: string;
  target_file: string | null;
  intended_action: string;
  reason: string;
  proposed_changes: string | null;
  diff_metadata: string | null;
  diffMetadata?: DiffPresentationMetadata | null;
  tool_arguments: string;
  tool_call_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  decided_by: string | null;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

/**
 * Internal approval row including unredacted `raw_tool_arguments`.
 * NEVER serialize or return this type from HTTP API endpoints or logs.
 */
export interface InternalApprovalRequestRecord extends ApprovalRequestRecord {
  raw_tool_arguments: string | null;
}

export class ApprovalError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number = 400) {
    super(message);
    this.name = 'ApprovalError';
    this.statusCode = statusCode;
  }
}

function parseDiffMetadataSafe(raw: unknown): DiffPresentationMetadata | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as DiffPresentationMetadata) : null;
  } catch {
    return null;
  }
}

function sanitizeApprovalForPublic(row: any): ApprovalRequestRecord {
  const { raw_tool_arguments: _raw, ...pub } = row;
  return {
    ...(pub as ApprovalRequestRecord),
    diff_metadata: typeof pub.diff_metadata === 'string' ? pub.diff_metadata : null,
    diffMetadata: parseDiffMetadataSafe(pub.diff_metadata),
  };
}

const DEFAULT_POLICY_MATRIX: Record<PermissionMode, Required<OperationPermissionConfig>> = {
  read_only: {
    inspect: 'allow',
    read: 'allow',
    search: 'allow',
    create: 'deny',
    modify: 'deny',
    execute: 'deny',
  },
  approval_required: {
    inspect: 'allow',
    read: 'allow',
    search: 'allow',
    create: 'require_approval',
    modify: 'require_approval',
    execute: 'require_approval',
  },
  autonomous_editing: {
    inspect: 'allow',
    read: 'allow',
    search: 'allow',
    create: 'allow',
    modify: 'allow',
    execute: 'require_approval',
  },
};

/**
 * Manages tool permission policies and durable approval requests.
 *
 * Secret & argument integrity invariant:
 * Exact unredacted tool arguments are stored internally in `approval_requests.raw_tool_arguments`
 * (SQLite) so approved executions survive process restarts without data corruption.
 * Redacted copies are stored in `approval_requests.tool_arguments`, journal metadata, and agent logs,
 * and `raw_tool_arguments` is stripped from all public getters and API responses.
 */
export class ApprovalManager {
  private readonly database: Database.Database;
  private readonly taskStore: TaskStore;
  private readonly journal: ExecutionJournalManager;
  private readonly overrides: OperationPermissionConfig;

  constructor(
    taskStore: TaskStore,
    overrides: OperationPermissionConfig = {}
  ) {
    this.taskStore = taskStore;
    this.database = taskStore.getDatabase();
    this.journal = taskStore.getJournal();
    this.overrides = overrides;
  }

  public evaluatePermission(
    mode: PermissionMode,
    operation: ToolPermissionOperation
  ): PermissionDecision {
    const base = DEFAULT_POLICY_MATRIX[mode]?.[operation] ?? 'deny';
    // Never silently escalate read_only mode into allowing writes or command execution
    if (
      mode === 'read_only' &&
      (operation === 'create' || operation === 'modify' || operation === 'execute')
    ) {
      return 'deny';
    }
    // Phase 3 invariant: every command execution always requires explicit operator approval
    // (never auto-approved by autonomous_editing or overrides; no trusted_workspace mode).
    if (operation === 'execute') {
      return 'require_approval';
    }
    const override = this.overrides[operation];
    if (override) {
      return override;
    }
    return base;
  }

  public createApprovalRequest(input: {
    sessionId: string;
    taskId: string;
    toolCallId: string;
    toolName: string;
    proposalOperationId?: string;
    targetFile?: string;
    intendedAction: string;
    reason: string;
    proposedChanges?: string;
    diffMetadata?: DiffPresentationMetadata;
    baselineHashes?: Record<string, FileBaselineSnapshot>;
    toolArguments: Record<string, any>;
    provider?: string;
    model?: string;
  }): ApprovalRequestRecord {
    const id = `appr-${crypto.randomUUID()}`;
    const rawArgsJson = JSON.stringify(input.toolArguments ?? {});
    const safeArgs = redactSecrets(rawArgsJson);

    let safeChanges: string | null = null;
    let finalDiffMeta: DiffPresentationMetadata | null = null;

    // Redact and bound any per-file diffs (used by apply_multi_edit) and roll up aggregate safety flags.
    let safeFileDiffs: FileDiffPresentation[] | undefined;
    let anyFileRedacted = false;
    let anyFileTruncated = false;
    let anyFileIncomplete = false;
    const perFileReasons: string[] = [];

    if (Array.isArray(input.diffMetadata?.fileDiffs) && input.diffMetadata!.fileDiffs.length > 0) {
      const perFileBudget = Math.max(
        2_000,
        Math.floor(MAX_PROPOSED_CHANGES_CHARS / Math.max(1, input.diffMetadata!.fileDiffs.length))
      );
      safeFileDiffs = input.diffMetadata!.fileDiffs.map((fd) => {
        const rawText = typeof fd.diffText === 'string' ? fd.diffText : '';
        const originalBytes = fd.originalBytes ?? Buffer.byteLength(rawText, 'utf8');
        const redactedText = redactSecrets(rawText);
        const fileWasRedacted = redactedText !== rawText || Boolean(fd.redacted);
        const fileWasTruncated = redactedText.length > perFileBudget || Boolean(fd.truncated);
        const displayedText = redactedText.length > perFileBudget
          ? redactedText.slice(0, perFileBudget)
          : redactedText;
        const displayedBytes = Buffer.byteLength(displayedText, 'utf8');
        const fileIsFull = Boolean(fd.isFullDiff) && !fileWasRedacted && !fileWasTruncated && fd.format !== 'unavailable' && fd.format !== 'summary';

        const fileReasons: string[] = [];
        if (fd.reason) fileReasons.push(fd.reason);
        if (fileWasRedacted) {
          anyFileRedacted = true;
          fileReasons.push('Sensitive values were redacted from this file diff.');
        }
        if (fileWasTruncated) {
          anyFileTruncated = true;
          fileReasons.push(`File diff truncated to ${displayedBytes.toLocaleString()} of ${originalBytes.toLocaleString()} bytes.`);
        }
        if (!fileIsFull) {
          anyFileIncomplete = true;
          perFileReasons.push(`${fd.path}: ${fileReasons.join(' ') || fd.format}`);
        }

        return {
          path: fd.path,
          format: fd.format,
          isFullDiff: fileIsFull,
          redacted: fileWasRedacted,
          truncated: fileWasTruncated,
          originalBytes,
          displayedBytes,
          beforeBytes: fd.beforeBytes,
          afterBytes: fd.afterBytes,
          ...(fileReasons.length > 0 ? { reason: fileReasons.join(' ') } : {}),
          diffText: displayedText,
        };
      });
    }

    let safeCommandPreview = input.diffMetadata?.commandPreview;
    let commandPreviewRedacted = false;
    if (safeCommandPreview) {
      const redactStr = (val: string): string => {
        const next = redactSecrets(val);
        if (next !== val) commandPreviewRedacted = true;
        return next;
      };
      const safeEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(safeCommandPreview.env || {})) {
        safeEnv[k] = redactStr(String(v));
      }
      const safePackageScripts = safeCommandPreview.packageScripts?.map((ps) => ({
        name: redactStr(ps.name),
        phase: ps.phase,
        command: redactStr(ps.command),
      }));
      safeCommandPreview = {
        ...safeCommandPreview,
        command: redactStr(safeCommandPreview.command),
        args: (safeCommandPreview.args || []).map((a) => redactStr(String(a))),
        resolvedExecutablePath: redactStr(safeCommandPreview.resolvedExecutablePath),
        cwd: redactStr(safeCommandPreview.cwd),
        env: safeEnv,
        ...(safePackageScripts ? { packageScripts: safePackageScripts } : {}),
        ...(safeCommandPreview.packageScriptNote
          ? { packageScriptNote: redactStr(safeCommandPreview.packageScriptNote) }
          : {}),
      };
    }

    if (typeof input.proposedChanges === 'string') {
      const rawChanges = input.proposedChanges;
      const originalBytes = input.diffMetadata?.originalBytes ?? Buffer.byteLength(rawChanges, 'utf8');
      const redactedChanges = redactSecrets(rawChanges);
      const wasRedacted = redactedChanges !== rawChanges;
      const wasTruncated = redactedChanges.length > MAX_PROPOSED_CHANGES_CHARS;
      safeChanges = wasTruncated
        ? redactedChanges.slice(0, MAX_PROPOSED_CHANGES_CHARS)
        : redactedChanges;
      const displayedBytes = Buffer.byteLength(safeChanges, 'utf8');

      const base = input.diffMetadata;
      const reasons: string[] = [];
      if (base?.reason) reasons.push(base.reason);
      if (wasRedacted || anyFileRedacted || commandPreviewRedacted) {
        reasons.push('Sensitive values were redacted from this preview; this is not the full unmodified content.');
      }
      if (wasTruncated || anyFileTruncated) {
        reasons.push(
          `Preview exceeded the ${MAX_PROPOSED_CHANGES_CHARS.toLocaleString()}-character display limit and was truncated (${displayedBytes.toLocaleString()} of ${originalBytes.toLocaleString()} bytes shown).`
        );
      }
      if (perFileReasons.length > 0) {
        reasons.push(`Incomplete file diffs: ${perFileReasons.join('; ')}`);
      }

      const combinedRedacted = Boolean(base?.redacted || wasRedacted || anyFileRedacted || commandPreviewRedacted);
      const combinedTruncated = Boolean(base?.truncated || wasTruncated || anyFileTruncated);
      const isFullDiff =
        (base ? base.isFullDiff : true) && !combinedRedacted && !combinedTruncated && !anyFileIncomplete;

      finalDiffMeta = {
        format: base?.format ?? 'summary',
        isFullDiff,
        redacted: combinedRedacted,
        truncated: combinedTruncated,
        originalBytes,
        displayedBytes,
        beforeBytes: base?.beforeBytes ?? 0,
        afterBytes: base?.afterBytes ?? 0,
        ...(reasons.length > 0 ? { reason: reasons.join(' ') } : {}),
        ...(safeFileDiffs ? { fileDiffs: safeFileDiffs } : {}),
        ...(safeCommandPreview ? { commandPreview: safeCommandPreview } : {}),
      };
    } else if (input.diffMetadata) {
      finalDiffMeta = {
        ...input.diffMetadata,
        redacted: Boolean(input.diffMetadata.redacted || anyFileRedacted || commandPreviewRedacted),
        truncated: Boolean(input.diffMetadata.truncated || anyFileTruncated),
        isFullDiff: false,
        ...(safeFileDiffs ? { fileDiffs: safeFileDiffs } : {}),
        ...(safeCommandPreview ? { commandPreview: safeCommandPreview } : {}),
      };
    }

    const serializedDiffMeta = finalDiffMeta ? JSON.stringify(finalDiffMeta) : null;

    const createTx = this.database.transaction(() => {
      const operationId = this.journal.createTraceOperation({
        sessionId: input.sessionId,
        taskId: input.taskId,
        operationType: 'approval_request',
        name: `approve:${input.toolName}`,
        inputMetadata: {
          lifecycle: 'pending_approval',
          approvalId: id,
          proposalOperationId: input.proposalOperationId ?? null,
          toolCallId: input.toolCallId,
          toolName: input.toolName,
          targetFile: input.targetFile ?? null,
          intendedAction: input.intendedAction,
          reason: input.reason,
          diffMetadata: finalDiffMeta,
          ...(input.baselineHashes ? { approvedFileBaselines: input.baselineHashes } : {}),
        },
        provider: input.provider ?? null,
        model: input.model ?? null,
        // Durable wait state: stays 'pending' across restarts so crash recovery never marks it outcome_unknown
        initialStatus: 'pending',
      });

      this.database
        .prepare(
          `INSERT INTO approval_requests (
            id, session_id, task_id, operation_id, proposal_operation_id, tool_name, target_file,
            intended_action, reason, proposed_changes, diff_metadata, tool_arguments, raw_tool_arguments, tool_call_id, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
        )
        .run(
          id,
          input.sessionId,
          input.taskId,
          operationId,
          input.proposalOperationId ?? null,
          input.toolName,
          input.targetFile ?? null,
          redactSecrets(input.intendedAction),
          redactSecrets(input.reason),
          safeChanges,
          serializedDiffMeta,
          safeArgs,
          rawArgsJson,
          input.toolCallId
        );

      this.taskStore.logEvent({
        sessionId: input.sessionId,
        taskId: input.taskId,
        category: 'approval',
        level: 'info',
        message: `Approval requested for '${input.toolName}' on '${input.targetFile || '(workspace)'}'.`,
        metadata: {
          approvalId: id,
          operationId,
          proposalOperationId: input.proposalOperationId ?? null,
          toolName: input.toolName,
          targetFile: input.targetFile,
        },
      });
    });

    createTx();
    const created = this.getApproval(id)!;
    this.taskStore.emitEvent({
      taskId: created.task_id,
      sessionId: created.session_id,
      type: 'approval.requested',
      payload: {
        approvalId: created.id,
        operationId: created.operation_id,
        proposalOperationId: created.proposal_operation_id,
        toolCallId: created.tool_call_id,
        toolName: created.tool_name,
        targetFile: created.target_file,
        intendedAction: created.intended_action,
        reason: created.reason,
        diffMetadata: created.diffMetadata ?? null,
      },
    });
    return created;
  }

  public getApproval(approvalId: string): ApprovalRequestRecord | undefined {
    const row = this.database
      .prepare(`SELECT * FROM approval_requests WHERE id = ?`)
      .get(approvalId);
    return row ? sanitizeApprovalForPublic(row) : undefined;
  }

  public listApprovalsForTask(taskId: string): ApprovalRequestRecord[] {
    const rows = this.database
      .prepare(`SELECT * FROM approval_requests WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId);
    return rows.map(sanitizeApprovalForPublic);
  }

  public getPendingApprovalsForTask(taskId: string): ApprovalRequestRecord[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM approval_requests WHERE task_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC`
      )
      .all(taskId);
    return rows.map(sanitizeApprovalForPublic);
  }

  /**
   * Internal-only getter that preserves `raw_tool_arguments` for tool execution.
   */
  public getInternalApproval(approvalId: string): InternalApprovalRequestRecord | undefined {
    return this.database
      .prepare(`SELECT * FROM approval_requests WHERE id = ?`)
      .get(approvalId) as InternalApprovalRequestRecord | undefined;
  }

  /**
   * Internal-only task listing that preserves `raw_tool_arguments` for orchestrator execution.
   */
  public listInternalApprovalsForTask(taskId: string): InternalApprovalRequestRecord[] {
    return this.database
      .prepare(`SELECT * FROM approval_requests WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId) as InternalApprovalRequestRecord[];
  }

  /**
   * Parses exact unredacted arguments for execution and fails closed if stored JSON is corrupt.
   * Falls back to `tool_arguments` ONLY for pre-v4 legacy rows where `raw_tool_arguments` is NULL.
   */
  public parseApprovalArguments(record: InternalApprovalRequestRecord): Record<string, any> {
    if (record.raw_tool_arguments !== null && record.raw_tool_arguments !== undefined) {
      return parseStoredJsonObject(
        record.raw_tool_arguments,
        `approval_requests.raw_tool_arguments (${record.id})`
      );
    }
    if (typeof record.tool_arguments === 'string' && /\[REDACTED(?:_[A-Z0-9_]+)?\]/.test(record.tool_arguments)) {
      throw new ToolValidationError(
        `Legacy approval '${record.id}' only contains redacted arguments without raw_tool_arguments; refusing corrupted execution.`
      );
    }
    return parseStoredJsonObject(record.tool_arguments, `approval_requests.tool_arguments (${record.id})`);
  }

  /**
   * Returns pre-approval file baseline hashes (captured when the approval card was created)
   * so approved multi-file edits refuse to overwrite files modified after approval.
   */
  public getApprovedFileBaselines(
    approvalId: string
  ): Record<string, FileBaselineSnapshot> | undefined {
    const appr = this.getInternalApproval(approvalId);
    if (!appr) return undefined;
    const op = this.journal.getOperation(appr.operation_id);
    if (!op?.input_metadata) return undefined;
    try {
      const parsed = JSON.parse(op.input_metadata);
      if (parsed?.approvedFileBaselines && typeof parsed.approvedFileBaselines === 'object') {
        return parsed.approvedFileBaselines as Record<string, FileBaselineSnapshot>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  public decideApproval(params: {
    approvalId: string;
    decision: 'approved' | 'rejected';
    sessionId?: string;
    taskId?: string;
    decidedBy?: string;
    note?: string;
  }): ApprovalRequestRecord {
    const existing = this.getApproval(params.approvalId);
    if (!existing) {
      throw new ApprovalError(`Approval request '${params.approvalId}' not found.`, 404);
    }

    if (params.sessionId && existing.session_id !== params.sessionId) {
      throw new ApprovalError(
        `Unauthorized: approval '${params.approvalId}' does not belong to session '${params.sessionId}'.`,
        403
      );
    }

    if (params.taskId && existing.task_id !== params.taskId) {
      throw new ApprovalError(
        `Unauthorized: approval '${params.approvalId}' does not belong to task '${params.taskId}'.`,
        403
      );
    }

    if (existing.status !== 'pending') {
      throw new ApprovalError(
        `Approval request '${params.approvalId}' has already been decided (status: '${existing.status}').`,
        409
      );
    }

    const safeNote = params.note ? redactSecrets(params.note) : null;
    const decidedBy = params.decidedBy || 'operator';

    const tx = this.database.transaction(() => {
      const info = this.database
        .prepare(
          `UPDATE approval_requests
           SET status = ?, decided_by = ?, decision_note = ?, decided_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'pending'`
        )
        .run(params.decision, decidedBy, safeNote, params.approvalId);

      if (info.changes === 0) {
        throw new ApprovalError(
          `Approval request '${params.approvalId}' is no longer pending.`,
          409
        );
      }

      const journalOp = this.journal.getOperation(existing.operation_id);
      if (journalOp && journalOp.status === 'pending') {
        this.journal.updateStatus(existing.operation_id, 'running');
      }

      if (params.decision === 'approved') {
        this.journal.updateStatus(existing.operation_id, 'succeeded', {
          lifecycle: 'approved',
          approvalId: existing.id,
          proposalOperationId: existing.proposal_operation_id,
          decision: 'approved',
          decidedBy,
          note: safeNote,
        });
      } else {
        this.journal.updateStatus(
          existing.operation_id,
          'failed',
          {
            lifecycle: 'rejected',
            approvalId: existing.id,
            proposalOperationId: existing.proposal_operation_id,
            decision: 'rejected',
            decidedBy,
            note: safeNote,
          },
          safeNote || 'Operation rejected by operator.'
        );
      }

      this.taskStore.logEvent({
        sessionId: existing.session_id,
        taskId: existing.task_id,
        category: 'approval',
        level: params.decision === 'approved' ? 'info' : 'warn',
        message: `Approval '${existing.id}' (${existing.tool_name}) ${params.decision} by ${decidedBy}.`,
        metadata: {
          approvalId: existing.id,
          operationId: existing.operation_id,
          proposalOperationId: existing.proposal_operation_id,
          decision: params.decision,
          note: safeNote,
        },
      });
    });

    tx();
    const decided = this.getApproval(params.approvalId)!;
    this.taskStore.emitEvent({
      taskId: decided.task_id,
      sessionId: decided.session_id,
      type: 'approval.decided',
      payload: {
        approvalId: decided.id,
        operationId: decided.operation_id,
        proposalOperationId: decided.proposal_operation_id,
        toolCallId: decided.tool_call_id,
        toolName: decided.tool_name,
        targetFile: decided.target_file,
        decision: decided.status,
        decidedBy,
        note: safeNote,
      },
    });
    return decided;
  }

  /**
   * Atomically claims an approved request for a single tool execution operation.
   * Returns false if already claimed or not in 'approved' status, preventing duplicate execution.
   */
  public claimApprovedExecution(approvalId: string, executionOperationId: string): boolean {
    const info = this.database
      .prepare(
        `UPDATE approval_requests
         SET execution_operation_id = ?
         WHERE id = ? AND status = 'approved' AND execution_operation_id IS NULL`
      )
      .run(executionOperationId, approvalId);
    return info.changes === 1;
  }

  /**
   * Links a terminal rejection/cancellation operation ID to the approval record.
   */
  public linkExecutionOperation(approvalId: string, executionOperationId: string): void {
    this.database
      .prepare(
        `UPDATE approval_requests
         SET execution_operation_id = ?
         WHERE id = ? AND execution_operation_id IS NULL`
      )
      .run(executionOperationId, approvalId);
  }

  /**
   * Marks any remaining 'pending' approvals for a cancelled task as 'cancelled'.
   */
  public cancelPendingApprovalsForTask(
    taskId: string,
    reason: string = 'Task cancelled by operator.'
  ): number {
    const pending = this.getPendingApprovalsForTask(taskId);
    if (pending.length === 0) return 0;

    const safeReason = redactSecrets(reason);
    let cancelledCount = 0;

    const tx = this.database.transaction(() => {
      for (const appr of pending) {
        const info = this.database
          .prepare(
            `UPDATE approval_requests
             SET status = 'cancelled',
                 decided_by = COALESCE(decided_by, 'system'),
                 decision_note = COALESCE(decision_note, ?),
                 decided_at = COALESCE(decided_at, CURRENT_TIMESTAMP)
             WHERE id = ? AND status = 'pending'`
          )
          .run(safeReason, appr.id);

        if (info.changes === 1) {
          cancelledCount++;
          const journalOp = this.journal.getOperation(appr.operation_id);
          if (journalOp && journalOp.status === 'pending') {
            this.journal.updateStatus(appr.operation_id, 'running');
          }
          if (journalOp && (journalOp.status === 'pending' || journalOp.status === 'running')) {
            this.journal.updateStatus(
              appr.operation_id,
              'failed',
              { lifecycle: 'cancelled', approvalId: appr.id, reason: safeReason },
              safeReason
            );
          }
        }
      }
    });

    tx();
    return cancelledCount;
  }
}
