import crypto from 'crypto';
import type {
  ModelProvider,
  ProviderCapability,
  ProviderMessageResponse,
  ToolResult,
} from '../providers.js';
import { FilesystemSandbox } from '../sandbox.js';
import { redactSecrets } from '../security.js';
import { SessionService } from '../sessionService.js';
import { ApprovalManager } from './approvalManager.js';
import { getMaxCommandsPerTask } from './commandTool.js';
import { ContextManager } from './contextManager.js';
import { PlanningError, PlanningService } from './planningService.js';
import { DETACHED_PROCESS_WARNING } from './processSecurity.js';
import { invokeProviderWithStreamingEvents } from './providerStream.js';
import { isTerminalAgentState, type AgentState } from './stateMachine.js';
import {
  TaskConflictError,
  TaskNotFoundError,
  TaskStore,
  type AgentTaskRecord,
} from './taskStore.js';
import {
  ToolValidationError,
  parseStoredJsonObject,
  type MutationExpectation,
  type ToolExecutionContext,
  type ToolRegistry,
} from './toolRegistry.js';

export type ProviderResolver = (
  providerName: string,
  modelName: string,
  context?: { sessionId?: string; taskId?: string }
) => ModelProvider | Promise<ModelProvider>;

export type ReconciliationClassification =
  | 'confirmed_success'
  | 'confirmed_no_side_effect'
  | 'partially_applied'
  | 'outcome_still_unknown';

export interface TargetReconciliationDiagnostic {
  targetPath: string;
  classification: ReconciliationClassification;
  existedBefore: boolean | null;
  beforeSha256: string | null;
  expectedAfterSha256: string | null;
  expectedSizeBytes: number | null;
  actualState: {
    inspected: boolean;
    exists?: boolean;
    isFile?: boolean;
    size?: number;
    sha256?: string;
    inspectionError?: string;
  };
}

export interface ReconciliationDiagnostic {
  operationId: string;
  toolName: string;
  targetPath: string | null;
  classification: ReconciliationClassification;
  explanation: string;
  mutationStarted: boolean | null;
  mutationCommitted: boolean | null;
  expectedState: {
    existedBefore: boolean | null;
    beforeSha256: string | null;
    expectedAfterSha256: string | null;
    expectedSizeBytes: number | null;
  };
  actualState: {
    inspected: boolean;
    exists?: boolean;
    isFile?: boolean;
    size?: number;
    sha256?: string;
    inspectionError?: string;
  };
  targetDiagnostics?: TargetReconciliationDiagnostic[];
  childPid?: number | null;
  commandInfo?: {
    command: string;
    args: string[];
    resolvedExecutablePath: string;
    cwd: string;
  } | null;
  recordedFileModificationId: string | null;
}

export interface ReconciliationEntry {
  operationId: string;
  resolution: 'succeeded' | 'failed';
  note?: string;
}

export interface AgentOrchestratorOptions {
  taskStore: TaskStore;
  toolRegistry: ToolRegistry;
  approvalManager: ApprovalManager;
  contextManager: ContextManager;
  planningService: PlanningService;
  sessionService: SessionService;
  providerResolver: ProviderResolver;
  verifyCapabilities?: boolean;
  maxCommandsPerTask?: number;
}

export class OrchestratorError extends Error {
  public readonly statusCode: number;
  public readonly details?: unknown;

  constructor(message: string, statusCode: number = 400, details?: unknown) {
    super(message);
    this.name = 'OrchestratorError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

interface ValidationOutcome {
  passed: boolean;
  warnings: string[];
  failures: string[];
  evidence: string[];
  nonRecoverableRejection?: boolean;
  rejectedWritePaths?: string[];
  testsPassedAfterLastChange?: boolean;
}

export class AgentOrchestrator {
  private readonly taskStore: TaskStore;
  private readonly toolRegistry: ToolRegistry;
  private readonly approvalManager: ApprovalManager;
  private readonly contextManager: ContextManager;
  private readonly planningService: PlanningService;
  private readonly sessionService: SessionService;
  private readonly providerResolver: ProviderResolver;
  private readonly verifyCapabilities: boolean;
  private readonly maxCommandsPerTask: number;

  private readonly capabilityCache = new Map<string, ProviderCapability>();
  private readonly cancellationSignals = new Set<string>();
  private readonly activeTaskAbortControllers = new Map<string, AbortController>();

  constructor(options: AgentOrchestratorOptions) {
    this.taskStore = options.taskStore;
    this.toolRegistry = options.toolRegistry;
    this.approvalManager = options.approvalManager;
    this.contextManager = options.contextManager;
    this.planningService = options.planningService;
    this.sessionService = options.sessionService;
    this.providerResolver = options.providerResolver;
    this.verifyCapabilities = options.verifyCapabilities ?? true;
    this.maxCommandsPerTask = options.maxCommandsPerTask ?? getMaxCommandsPerTask();
  }

  private isCommandToolName(toolName: string): boolean {
    return toolName === 'execute_command' || toolName === 'run_tests';
  }

  private countExecutedCommandsForTask(taskId: string): number {
    const row = this.taskStore
      .getDatabase()
      .prepare(
        `SELECT COUNT(*) AS cnt FROM tool_executions
         WHERE task_id = ?
           AND tool_name IN ('execute_command', 'run_tests')
           AND status IN ('running', 'succeeded', 'failed', 'cancelled', 'timed_out_cancelled', 'outcome_unknown')`
      )
      .get(taskId) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  private getSandboxForTask(task: AgentTaskRecord): FilesystemSandbox {
    const project = this.sessionService.getProject(task.project_id);
    if (!project) {
      throw new OrchestratorError(`Project '${task.project_id}' not found.`, 404);
    }
    return new FilesystemSandbox(project.root_path);
  }

  public clearCapabilityCache(): void {
    this.capabilityCache.clear();
  }

  private async ensureModelSupportsTools(
    task: AgentTaskRecord,
    provider: ModelProvider
  ): Promise<void> {
    if (!this.verifyCapabilities) return;

    const endpointSuffix =
      typeof (provider as any).getEndpoint === 'function'
        ? `@${String((provider as any).getEndpoint())}`
        : '';
    const cacheKey = `${provider.name}${endpointSuffix}:${task.model}`;
    let caps = this.capabilityCache.get(cacheKey);
    if (!caps) {
      caps = await provider.probeCapabilities(task.model);
      this.capabilityCache.set(cacheKey, caps);
    }

    if (!caps.functionalProbePassed || !caps.supportsTools) {
      const reason =
        caps.warning ||
        caps.error ||
        caps.notes ||
        `Model '${provider.name}/${task.model}' does not pass functional tool-calling verification.`;
      throw new OrchestratorError(
        `Model '${provider.name}/${task.model}' rejected for autonomous execution: ${reason}`,
        422,
        caps.rawProbe ? { rawProbe: caps.rawProbe } : undefined
      );
    }
  }

  public cancelTask(taskId: string, reason: string = 'Cancelled by operator.'): AgentTaskRecord {
    const task = this.taskStore.getTask(taskId);
    if (!task) {
      throw new TaskNotFoundError(`Task '${taskId}' not found.`);
    }

    if (isTerminalAgentState(task.state) && task.state !== 'partially_completed') {
      if (task.state === 'cancelled') return task;
      throw new TaskConflictError(
        `Task '${taskId}' is already in terminal state '${task.state}' and cannot be cancelled.`
      );
    }

    // Signal active in-flight loop and trigger cooperative AbortController on active tools
    this.cancellationSignals.add(taskId);
    const activeController = this.activeTaskAbortControllers.get(taskId);
    if (activeController && !activeController.signal.aborted) {
      activeController.abort(new Error(reason));
    }

    // Cancel any remaining pending approval requests and queued turn calls cleanly
    this.approvalManager.cancelPendingApprovalsForTask(taskId, reason);

    // If not actively locked, immediately transition in SQLite
    const fresh = this.taskStore.getTask(taskId)!;
    if (!fresh.active_run_token) {
      this.taskStore.cancelRemainingTurnToolCalls(taskId, reason);
      return this.taskStore.transitionTaskState(taskId, 'cancelled', reason);
    }

    this.taskStore.logEvent({
      sessionId: task.session_id,
      taskId,
      category: 'lifecycle',
      level: 'warn',
      message: `Cancellation requested for running task '${taskId}': ${reason}`,
    });

    return this.taskStore.getTask(taskId)!;
  }

  public async startTask(taskId: string): Promise<AgentTaskRecord> {
    const initial = this.taskStore.getTask(taskId);
    if (!initial) {
      throw new TaskNotFoundError(`Task '${taskId}' not found.`);
    }
    if (initial.state !== 'pending') {
      throw new TaskConflictError(
        `Task '${taskId}' cannot be started from state '${initial.state}'. Use resume for paused or awaiting_approval tasks.`
      );
    }

    const lockToken = this.taskStore.acquireExecutionLock(taskId);
    const controller = new AbortController();
    this.activeTaskAbortControllers.set(taskId, controller);
    try {
      return await this.runLifecycle(taskId, false);
    } finally {
      this.activeTaskAbortControllers.delete(taskId);
      this.cancellationSignals.delete(taskId);
      this.taskStore.releaseExecutionLock(taskId, lockToken);
    }
  }

  public async resumeTask(
    taskId: string,
    options: { reconciliations?: ReconciliationEntry[] } = {}
  ): Promise<AgentTaskRecord> {
    const initial = this.taskStore.getTask(taskId);
    if (!initial) {
      throw new TaskNotFoundError(`Task '${taskId}' not found.`);
    }

    const resumableStates: AgentState[] = ['awaiting_approval', 'paused_recovery', 'partially_completed'];
    if (!resumableStates.includes(initial.state)) {
      throw new TaskConflictError(
        `Task '${taskId}' cannot be resumed from state '${initial.state}'.`
      );
    }

    const lockToken = this.taskStore.acquireExecutionLock(taskId);
    const controller = new AbortController();
    this.activeTaskAbortControllers.set(taskId, controller);
    try {
      const journal = this.taskStore.getJournal();

      // Reconcile any interrupted outcome_unknown journal operations before proceeding
      if (options.reconciliations && options.reconciliations.length > 0) {
        const reconciledLines: string[] = [];
        const reconciledToolResults: ToolResult[] = [];
        const existingMessages = this.sessionService.getSessionMessages(initial.session_id);
        const assistantCallIds = new Set<string>();
        const existingToolResultIds = new Set<string>();
        for (const m of existingMessages) {
          if (m.role === 'assistant' && m.tool_calls) {
            try {
              const parsed = JSON.parse(m.tool_calls);
              if (Array.isArray(parsed)) {
                for (const tc of parsed) {
                  if (tc?.id) assistantCallIds.add(String(tc.id));
                }
              }
            } catch {
              // ignore malformed historical metadata
            }
          } else if (m.role === 'tool' && m.tool_results) {
            try {
              const parsed = JSON.parse(m.tool_results);
              if (Array.isArray(parsed)) {
                for (const tr of parsed) {
                  if (tr?.callId) existingToolResultIds.add(String(tr.callId));
                }
              }
            } catch {
              // ignore malformed historical metadata
            }
          }
        }

        for (const rec of options.reconciliations) {
          const op = journal.getOperation(rec.operationId);
          if (!op || op.task_id !== taskId) {
            throw new OrchestratorError(
              `Operation '${rec.operationId}' does not belong to task '${taskId}'.`,
              400
            );
          }

          const diag = this.inspectUnknownOperation(rec.operationId);
          const note = rec.note || `Reconciled as ${rec.resolution} (${diag.classification}) on resume.`;

          // Never allow converting contradicted or unverified mutating operations into 'succeeded'
          if (rec.resolution === 'succeeded') {
            if (diag.classification === 'confirmed_no_side_effect' || diag.classification === 'partially_applied') {
              throw new OrchestratorError(
                `Cannot reconcile operation '${rec.operationId}' as 'succeeded': disk inspection classified it as '${diag.classification}' (${diag.explanation}). Reconcile as 'failed' after inspecting/cleaning up workspace.`,
                409,
                { diagnostic: diag }
              );
            }
            if (diag.classification === 'outcome_still_unknown') {
              throw new OrchestratorError(
                `Cannot convert operation '${rec.operationId}' to 'succeeded' without hash/commit evidence (${diag.explanation}). Preserve 'paused_recovery' or resolve as 'failed'.`,
                409,
                { diagnostic: diag }
              );
            }
          }

          journal.reconcileUnknownOperation(rec.operationId, rec.resolution, note);
          // Persist detailed reconciliation diagnostic classification into journal output_metadata
          this.taskStore
            .getDatabase()
            .prepare(`UPDATE execution_journal SET output_metadata = ? WHERE operation_id = ?`)
            .run(
              redactSecrets(
                JSON.stringify({
                  reconciled: true,
                  resolution: rec.resolution,
                  classification: diag.classification,
                  note,
                  diagnostic: diag,
                })
              ),
              rec.operationId
            );

          const matchingExec = this.taskStore
            .getToolExecutionsForTask(taskId)
            .find((te) => te.operation_id === rec.operationId);
          if (matchingExec && matchingExec.status === 'outcome_unknown') {
            this.taskStore.updateToolExecutionResult({
              operationId: rec.operationId,
              status: rec.resolution,
              errorMessage: rec.resolution === 'failed' ? note : undefined,
            });
          }

          const reconciledResultJson = JSON.stringify({
            reconciled: true,
            resolution: rec.resolution,
            classification: diag.classification,
            note,
          });

          // If this operation belongs to an active turn queue batch, update that queue item in place
          // so remaining calls in the batch finish and flush together in original order.
          const matchingQueueRow = this.taskStore
            .getPendingTurnToolCallQueue(taskId)
            .find((q) => q.operation_id === rec.operationId);
          if (matchingQueueRow) {
            this.taskStore.updateTurnToolCallState(matchingQueueRow.id, {
              status: rec.resolution,
              resultJson: reconciledResultJson,
              isError: rec.resolution === 'failed',
            });
          }

          // Legacy pre-queue repair: if an assistant message emitted this tool call without any saved toolResult
          const callId = matchingExec?.tool_call_id;
          if (!matchingQueueRow && callId && assistantCallIds.has(callId) && !existingToolResultIds.has(callId)) {
            reconciledToolResults.push({
              callId,
              name: op.tool_name,
              result: reconciledResultJson,
              isError: rec.resolution === 'failed',
            });
            existingToolResultIds.add(callId);
          }

          reconciledLines.push(
            `- Operation '${rec.operationId}' (${op.tool_name}) reconciled as '${rec.resolution}' [classification=${diag.classification}]: ${note}`
          );
          this.taskStore.logEvent({
            sessionId: initial.session_id,
            taskId,
            category: 'recovery',
            level: 'info',
            message: `Reconciled interrupted operation '${rec.operationId}' as '${rec.resolution}' (${diag.classification}).`,
            metadata: { operationId: rec.operationId, resolution: rec.resolution, diagnostic: diag },
          });
        }

        if (reconciledToolResults.length > 0) {
          this.sessionService.saveToolResults(
            initial.session_id,
            reconciledToolResults,
            initial.provider,
            initial.model
          );
        }
        if (reconciledLines.length > 0) {
          this.sessionService.saveUserMessage(
            initial.session_id,
            `[RECOVERY RECONCILIATION]\n${reconciledLines.join('\n')}\nInspect workspace state with read_file/list_directory if needed and do not blindly repeat already-succeeded operations.`,
            initial.provider,
            initial.model
          );
        }
      }

      const remainingUnknown = journal.getUnknownOperationsForTask(taskId);
      if (remainingUnknown.length > 0) {
        const diagnostics = this.getUnknownOperationsDiagnostics(taskId);
        throw new OrchestratorError(
          `Cannot resume task '${taskId}': ${remainingUnknown.length} interrupted operation(s) still have status 'outcome_unknown' (${remainingUnknown
            .map((o) => o.operation_id)
            .join(', ')}). Reconcile them explicitly before resuming.`,
          409,
          { reconciliationDiagnostics: diagnostics }
        );
      }

      const pendingApprovals = this.approvalManager.getPendingApprovalsForTask(taskId);
      if (pendingApprovals.length > 0) {
        throw new OrchestratorError(
          `Cannot resume task '${taskId}': ${pendingApprovals.length} approval request(s) remain pending.`,
          409
        );
      }

      return await this.runLifecycle(taskId, true);
    } finally {
      this.activeTaskAbortControllers.delete(taskId);
      this.cancellationSignals.delete(taskId);
      this.taskStore.releaseExecutionLock(taskId, lockToken);
    }
  }

  private checkCancelled(taskId: string): boolean {
    return this.cancellationSignals.has(taskId);
  }

  private async runLifecycle(taskId: string, isResume: boolean): Promise<AgentTaskRecord> {
    const runStartedMs = Date.now();
    let task = this.taskStore.getTask(taskId)!;
    const provider = await this.providerResolver(task.provider, task.model, {
      sessionId: task.session_id,
      taskId,
    });
    const sandbox = this.getSandboxForTask(task);

    // 1. Verify provider/model tool-calling capability before autonomous execution
    try {
      await this.ensureModelSupportsTools(task, provider);
    } catch (err: any) {
      if (this.checkCancelled(taskId)) {
        return this.taskStore.transitionTaskState(taskId, 'cancelled', 'Task cancelled during capability check.');
      }
      const msg = redactSecrets(err?.message || 'Capability verification failed.');
      return this.taskStore.transitionTaskState(taskId, 'failed', msg, {
        errorDetails: msg,
      });
    }

    if (this.checkCancelled(taskId)) {
      return this.taskStore.transitionTaskState(taskId, 'cancelled', 'Task cancelled before planning.');
    }

    // 2. Planning phase (or transition resumed task back to planning/executing)
    let planBundle = this.taskStore.getPlanByTask(taskId);

    if (!isResume) {
      task = this.taskStore.transitionTaskState(
        taskId,
        'planning',
        'Generating and validating structured execution plan.'
      );
      this.sessionService.saveUserMessage(task.session_id, task.goal, provider.name, task.model);
    } else if (task.state === 'paused_recovery') {
      if (!planBundle) {
        task = this.taskStore.transitionTaskState(
          taskId,
          'planning',
          'Resuming interrupted task into planning phase.'
        );
      } else {
        task = this.taskStore.transitionTaskState(
          taskId,
          'executing',
          'Resuming recovered task after journal reconciliation.'
        );
        if (this.taskStore.getPendingTurnToolCallQueue(taskId).length > 0) {
          const queueOutcome = await this.processPendingTurnToolCallQueue(
            taskId,
            provider.name,
            task.model,
            sandbox,
            runStartedMs
          );
          if (queueOutcome.halted) {
            return queueOutcome.task;
          }
        } else {
          const recoveredApprovalOutcome = await this.processDecidedApprovalsBeforeNextModelTurn(task, sandbox);
          if (recoveredApprovalOutcome.failedClosedReason) {
            return this.taskStore.transitionTaskState(
              taskId,
              'failed',
              recoveredApprovalOutcome.failedClosedReason,
              { errorDetails: recoveredApprovalOutcome.failedClosedReason }
            );
          }
          if (recoveredApprovalOutcome.haltForRecovery) {
            return this.taskStore.transitionTaskState(
              taskId,
              'paused_recovery',
              recoveredApprovalOutcome.reason ||
                'Approved tool timed out with possible side effects; reconciliation required.',
              { errorDetails: recoveredApprovalOutcome.reason }
            );
          }
        }
        task = this.taskStore.getTask(taskId)!;
      }
    } else if (task.state === 'awaiting_approval') {
      task = this.taskStore.transitionTaskState(
        taskId,
        'executing',
        'Resuming task after operator approval decision.'
      );
      if (this.taskStore.getPendingTurnToolCallQueue(taskId).length > 0) {
        const queueOutcome = await this.processPendingTurnToolCallQueue(
          taskId,
          provider.name,
          task.model,
          sandbox,
          runStartedMs
        );
        if (queueOutcome.halted) {
          return queueOutcome.task;
        }
      } else {
        const approvalOutcome = await this.processDecidedApprovalsBeforeNextModelTurn(task, sandbox);
        if (approvalOutcome.failedClosedReason) {
          return this.taskStore.transitionTaskState(
            taskId,
            'failed',
            approvalOutcome.failedClosedReason,
            { errorDetails: approvalOutcome.failedClosedReason }
          );
        }
        if (approvalOutcome.haltForRecovery) {
          return this.taskStore.transitionTaskState(
            taskId,
            'paused_recovery',
            approvalOutcome.reason || 'Approved tool timed out with possible side effects; reconciliation required.',
            { errorDetails: approvalOutcome.reason }
          );
        }
      }
      task = this.taskStore.getTask(taskId)!;
    } else if (task.state === 'partially_completed') {
      task = this.taskStore.transitionTaskState(
        taskId,
        'executing',
        'Resuming partially completed task.'
      );
      if (this.taskStore.getPendingTurnToolCallQueue(taskId).length > 0) {
        const queueOutcome = await this.processPendingTurnToolCallQueue(
          taskId,
          provider.name,
          task.model,
          sandbox,
          runStartedMs
        );
        if (queueOutcome.halted) {
          return queueOutcome.task;
        }
        task = this.taskStore.getTask(taskId)!;
      }
    }

    if (!planBundle) {
      if (this.checkCancelled(taskId)) {
        this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Cancelled during planning.');
        return this.taskStore.transitionTaskState(taskId, 'cancelled', 'Cancelled during planning.');
      }

      const projectSummary = JSON.stringify({
        entries: sandbox.listDirectory('.').slice(0, 40),
      });

      try {
        planBundle = await this.planningService.createAndValidatePlan({
          task,
          provider,
          projectSummary,
          abortSignal: this.activeTaskAbortControllers.get(taskId)?.signal,
        });
      } catch (err: any) {
        if (this.checkCancelled(taskId) || err?.name === 'AbortError') {
          this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Cancelled during planning.');
          return this.taskStore.transitionTaskState(taskId, 'cancelled', 'Cancelled during planning.');
        }
        const msg = redactSecrets(
          err instanceof PlanningError ? err.message : err?.message || 'Planning failed.'
        );
        return this.taskStore.transitionTaskState(taskId, 'failed', msg, { errorDetails: msg });
      }

      task = this.taskStore.transitionTaskState(
        taskId,
        'executing',
        `Plan '${planBundle.plan.id}' validated; entering execution loop.`
      );
      this.taskStore.updatePlanStepStatuses(planBundle.plan.id, 'in_progress');
    }

    // 3. Iterative reasoning + tool execution + validation loop
    let validationDirective: string | undefined;

    while (true) {
      // Drain any unprocessed queued tool calls before issuing another model request
      if (this.taskStore.getPendingTurnToolCallQueue(taskId).length > 0) {
        const queueOutcome = await this.processPendingTurnToolCallQueue(
          taskId,
          provider.name,
          task.model,
          sandbox,
          runStartedMs
        );
        if (queueOutcome.halted) {
          return queueOutcome.task;
        }
      }

      task = this.taskStore.getTask(taskId)!;

      if (this.checkCancelled(taskId)) {
        this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Task cancelled by operator.');
        return this.taskStore.transitionTaskState(taskId, 'cancelled', 'Task cancelled by operator.');
      }

      // Check execution safety limits
      const elapsedMs = Date.now() - runStartedMs;
      if (task.iterations_used >= task.max_iterations) {
        return this.finishOnLimit(
          task,
          `Maximum model iteration limit reached (${task.iterations_used}/${task.max_iterations}).`
        );
      }
      if (task.tool_calls_used >= task.max_tool_calls) {
        return this.finishOnLimit(
          task,
          `Maximum tool call limit reached (${task.tool_calls_used}/${task.max_tool_calls}).`
        );
      }
      if (elapsedMs >= task.max_duration_ms) {
        return this.finishOnLimit(
          task,
          `Maximum execution duration reached (${elapsedMs}ms >= ${task.max_duration_ms}ms).`
        );
      }

      // Build compacted context
      const currentIteration = task.iterations_used + 1;
      const projectMeta = this.sessionService.getProject(task.project_id);
      const topEntries = sandbox
        .listDirectory('.')
        .slice(0, 30)
        .map((e) => (e.isDirectory ? `${e.name}/` : e.name));
      const projectInfoSummary = `Project: ${projectMeta?.name || task.project_id} | Workspace entries: ${JSON.stringify(topEntries)}`;

      const ctxBuild = this.contextManager.buildContext({
        task,
        iteration: currentIteration,
        projectInfoSummary,
        planBundle: this.taskStore.getPlanByTask(taskId),
        pendingApprovals: this.approvalManager.getPendingApprovalsForTask(taskId),
        fileModifications: this.taskStore.getFileModificationsForTask(taskId),
        rawMessages: this.sessionService.getSessionMessages(task.session_id),
        extraDirective: validationDirective,
        persistSnapshot: true,
      });
      validationDirective = undefined;

      // Record and invoke provider
      const modelOpId = this.taskStore.getJournal().createTraceOperation({
        sessionId: task.session_id,
        taskId,
        operationType: 'model_request',
        name: `iteration_${currentIteration}`,
        inputMetadata: {
          iteration: currentIteration,
          estimatedTokens: ctxBuild.estimatedTokens,
          compacted: ctxBuild.compacted,
        },
        provider: provider.name,
        model: task.model,
        initialStatus: 'running',
      });

      this.taskStore.logEvent({
        sessionId: task.session_id,
        taskId,
        category: 'provider_request',
        level: 'info',
        message: `Iteration ${currentIteration}: sending ${ctxBuild.messages.length} messages (~${ctxBuild.estimatedTokens} tokens) to ${provider.name}/${task.model}.`,
      });

      let response: ProviderMessageResponse;
      try {
        response = await invokeProviderWithStreamingEvents({
          eventService: this.taskStore.getEventService(),
          taskId,
          sessionId: task.session_id,
          phase: 'execution',
          iteration: currentIteration,
          provider,
          request: {
            model: task.model,
            systemInstruction: ctxBuild.systemInstruction,
            messages: ctxBuild.messages,
            tools: this.toolRegistry.getToolDefinitions(),
            abortSignal: this.activeTaskAbortControllers.get(taskId)?.signal,
          },
        });
        const responseToolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
        const responseContent = typeof response.content === 'string' ? response.content : '';
        response = { ...response, toolCalls: responseToolCalls, content: responseContent };
        const promptTokens = response.promptTokens ?? 0;
        const completionTokens = response.completionTokens ?? 0;
        const totalTokens = response.tokensUsed ?? (promptTokens + completionTokens);
        this.taskStore.getJournal().updateStatus(modelOpId, 'succeeded', {
          toolCallCount: responseToolCalls.length,
          contentLength: responseContent.length,
          tokensUsed: totalTokens,
          promptTokens,
          completionTokens,
        });
      } catch (err: any) {
        const safeErr = redactSecrets(err?.message || 'Model provider error.');
        this.taskStore.getJournal().updateStatus(modelOpId, 'failed', undefined, safeErr);
        if (this.checkCancelled(taskId) || err?.name === 'AbortError') {
          this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Task cancelled by operator.');
          this.taskStore.logEvent({
            sessionId: task.session_id,
            taskId,
            category: 'lifecycle',
            level: 'warn',
            message: `Provider request cancelled on iteration ${currentIteration}: ${safeErr}`,
          });
          return this.taskStore.transitionTaskState(taskId, 'cancelled', 'Task cancelled by operator.');
        }
        this.taskStore.logEvent({
          sessionId: task.session_id,
          taskId,
          category: 'error',
          level: 'error',
          message: `Provider request failed on iteration ${currentIteration}: ${safeErr}`,
        });
        this.taskStore.emitEvent({
          taskId,
          sessionId: task.session_id,
          type: 'task.error',
          payload: {
            phase: 'execution',
            iteration: currentIteration,
            message: safeErr,
          },
        });
        return this.finishOnProviderFailure(task, safeErr);
      }

      const iterPromptTokens = response.promptTokens ?? 0;
      const iterCompletionTokens = response.completionTokens ?? 0;
      const iterTotalTokens = response.tokensUsed ?? (iterPromptTokens + iterCompletionTokens);
      this.taskStore.incrementCounters(taskId, {
        iterations: 1,
        tokensUsed: iterTotalTokens,
        promptTokens: iterPromptTokens,
        completionTokens: iterCompletionTokens,
      });
      const assistantMessage = this.sessionService.saveAssistantMessage(
        task.session_id,
        response.content,
        response.toolCalls,
        provider.name,
        task.model,
        response.tokensUsed ?? 0,
        response.rawSteps
      );

      // Branch A: Model returned tool calls -> durably enqueue ALL calls and process in exact order
      if (response.toolCalls.length > 0) {
        this.taskStore.enqueueTurnToolCalls(
          task.id,
          task.session_id,
          assistantMessage.id,
          response.toolCalls
        );
        const queueOutcome = await this.processPendingTurnToolCallQueue(
          taskId,
          provider.name,
          task.model,
          sandbox,
          runStartedMs
        );
        if (queueOutcome.halted) {
          return queueOutcome.task;
        }
        continue;
      }

      // Branch B: Model returned no tool calls -> run independent verification before completing!
      task = this.taskStore.transitionTaskState(
        taskId,
        'validating',
        'Model indicated turn completion; running independent workspace verification.'
      );

      const validation = this.validateExecutionOutcome(task, sandbox, response.content);

      if (!validation.passed) {
        this.taskStore.logEvent({
          sessionId: task.session_id,
          taskId,
          category: 'validation',
          level: 'warn',
          message: `Independent validation failed: ${validation.failures.join('; ')}`,
          metadata: validation,
        });

        // If we still have budget left and failure isn't a non-recoverable policy/operator write rejection, enter debugging -> executing
        const current = this.taskStore.getTask(taskId)!;
        if (
          !validation.nonRecoverableRejection &&
          current.iterations_used < current.max_iterations &&
          Date.now() - runStartedMs < current.max_duration_ms
        ) {
          this.taskStore.transitionTaskState(
            taskId,
            'debugging',
            `Validation failed: ${validation.failures.join('; ')}`,
            { errorDetails: validation.failures.join('; ') }
          );

          validationDirective = `VALIDATION FAILED — DO NOT CLAIM COMPLETION YET.\nVerification errors:\n${validation.failures
            .map((f) => `- ${f}`)
            .join('\n')}\nUse the registered tools to inspect, fix, and re-read the affected files before finishing.`;

          this.sessionService.saveUserMessage(
            task.session_id,
            validationDirective,
            provider.name,
            task.model
          );

          this.taskStore.transitionTaskState(
            taskId,
            'executing',
            'Re-entering execution loop to fix validation failures.'
          );
          continue;
        }

        const latestPlanOnFail = this.taskStore.getPlanByTask(taskId);
        if (latestPlanOnFail) {
          const failedTargets = new Set(validation.rejectedWritePaths || []);
          this.taskStore.updatePlanStepStatuses(
            latestPlanOnFail.plan.id,
            'failed',
            undefined,
            failedTargets.size > 0 ? { onlyFiles: failedTargets } : undefined
          );
        }

        const modCount = this.taskStore.getFileModificationsForTask(taskId).length;
        const targetState: AgentState = modCount > 0 ? 'partially_completed' : 'failed';
        return this.taskStore.transitionTaskState(
          taskId,
          targetState,
          `Validation failed${validation.nonRecoverableRejection ? ' (requested write rejected/denied)' : ' and execution budget exhausted'}: ${validation.failures.join('; ')}`,
          {
            errorDetails: validation.failures.join('; '),
            validationEvidence: validation,
            completionSummary: response.content,
          }
        );
      }

      // Validation passed! Distinguish clean completion vs warnings.
      const latestPlan = this.taskStore.getPlanByTask(taskId);
      if (latestPlan) {
        const evidenceMap = new Map<string, string>();
        for (const fm of this.taskStore.getFileModificationsForTask(taskId)) {
          evidenceMap.set(fm.relative_path, `${fm.action} (sha256: ${fm.after_sha256.slice(0, 12)})`);
        }
        this.taskStore.updatePlanStepStatuses(latestPlan.plan.id, 'completed', evidenceMap);
      }

      const finalState: AgentState =
        validation.warnings.length > 0 ? 'completed_with_warnings' : 'completed';

      this.taskStore.logEvent({
        sessionId: task.session_id,
        taskId,
        category: 'validation',
        level: validation.warnings.length > 0 ? 'warn' : 'info',
        message: `Independent validation passed (${finalState}). Evidence items: ${validation.evidence.length}.`,
        metadata: validation,
      });

      return this.taskStore.transitionTaskState(
        taskId,
        finalState,
        finalState === 'completed'
          ? 'Task completed and verified via independent workspace evidence.'
          : `Task completed with warnings: ${validation.warnings.join('; ')}`,
        {
          completionSummary: response.content,
          validationEvidence: validation,
        }
      );
    }
  }

  /**
   * Processes persisted `task_turn_tool_calls` rows for an assistant turn strictly in `call_index` order
   * across approvals, tool-call/duration limits, cancellations, and restarts, ensuring every `function_call`
   * receives exactly one result in its original order before the next model request.
   */
  private async processPendingTurnToolCallQueue(
    taskId: string,
    providerName: string,
    modelName: string,
    sandbox: FilesystemSandbox,
    runStartedMs: number
  ): Promise<{ halted: boolean; task: AgentTaskRecord }> {
    while (true) {
      const batch = this.taskStore.getPendingTurnToolCallQueue(taskId);
      if (batch.length === 0) {
        return { halted: false, task: this.taskStore.getTask(taskId)! };
      }

      const assistantMessageId = batch[0].assistant_message_id;
      const terminalStatuses = new Set([
        'succeeded',
        'failed',
        'rejected',
        'cancelled',
        'timed_out_cancelled',
      ]);

      for (const qItem of batch) {
        if (terminalStatuses.has(qItem.status)) {
          continue;
        }

        let task = this.taskStore.getTask(taskId)!;

        if (qItem.status === 'outcome_unknown') {
          const reason = `Queued tool call '${qItem.tool_name}' (${qItem.tool_call_id}) has outcome_unknown and requires reconciliation before continuing.`;
          return {
            halted: true,
            task: this.taskStore.transitionTaskState(taskId, 'paused_recovery', reason, {
              errorDetails: reason,
            }),
          };
        }

        if (qItem.status === 'awaiting_approval') {
          const appr = qItem.approval_id
            ? this.approvalManager.getInternalApproval(qItem.approval_id)
            : undefined;
          if (!appr) {
            const missingMsg = `Fail-closed: approval record '${qItem.approval_id || '(missing)'}' for queued call '${qItem.tool_call_id}' not found.`;
            this.taskStore.updateTurnToolCallState(qItem.id, {
              status: 'failed',
              resultJson: JSON.stringify({ error: missingMsg, errorType: 'approval_missing' }),
              isError: true,
            });
            return {
              halted: true,
              task: this.taskStore.transitionTaskState(taskId, 'failed', missingMsg, {
                errorDetails: missingMsg,
              }),
            };
          }

          if (appr.status === 'pending') {
            return {
              halted: true,
              task: this.taskStore.transitionTaskState(
                taskId,
                'awaiting_approval',
                `Awaiting operator approval for '${appr.tool_name}'.`
              ),
            };
          }

          if (this.checkCancelled(taskId)) {
            this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Task cancelled by operator.');
            return {
              halted: true,
              task: this.taskStore.transitionTaskState(
                taskId,
                'cancelled',
                'Task cancelled by operator.'
              ),
            };
          }

          let parsedArgs: Record<string, any>;
          try {
            parsedArgs = this.approvalManager.parseApprovalArguments(appr);
          } catch (err: any) {
            const corruptMsg = redactSecrets(
              `Fail-closed: unable to parse stored arguments for approval '${appr.id}': ${err?.message || 'corrupt JSON'}`
            );
            this.taskStore.updateTurnToolCallState(qItem.id, {
              status: 'failed',
              resultJson: JSON.stringify({ error: corruptMsg, errorType: 'corrupt_stored_arguments' }),
              isError: true,
            });
            this.taskStore.logEvent({
              sessionId: task.session_id,
              taskId,
              category: 'error',
              level: 'error',
              message: corruptMsg,
            });
            return {
              halted: true,
              task: this.taskStore.transitionTaskState(taskId, 'failed', corruptMsg, {
                errorDetails: corruptMsg,
              }),
            };
          }

          if (appr.status === 'rejected') {
            const rejectOpId = this.taskStore.getJournal().createTraceOperation({
              sessionId: task.session_id,
              taskId,
              operationType: 'tool_call',
              name: appr.tool_name,
              inputMetadata: {
                lifecycle: 'rejected',
                approvalId: appr.id,
                approvalOperationId: appr.operation_id,
                proposalOperationId: appr.proposal_operation_id,
                arguments: parsedArgs,
              },
              provider: task.provider,
              model: task.model,
              initialStatus: 'pending',
            });

            const rejectMsg = `Operator rejected '${appr.tool_name}' on '${appr.target_file || 'workspace'}'${
              appr.decision_note ? `: ${appr.decision_note}` : '.'
            }`;
            const rejectResultJson = JSON.stringify({ error: rejectMsg, rejected: true });
            this.taskStore.recordToolExecutionStart({
              operationId: rejectOpId,
              taskId,
              sessionId: task.session_id,
              toolCallId: appr.tool_call_id,
              toolName: appr.tool_name,
              argumentsJson: JSON.stringify(parsedArgs),
              approvalId: appr.id,
              proposalOperationId: appr.proposal_operation_id,
              status: 'running',
            });
            this.taskStore.getJournal().updateStatus(rejectOpId, 'running');
            this.taskStore.getJournal().updateStatus(
              rejectOpId,
              'failed',
              { lifecycle: 'rejected', approvalId: appr.id, rejected: true },
              rejectMsg
            );
            this.taskStore.updateToolExecutionResult({
              operationId: rejectOpId,
              status: 'rejected',
              outputText: rejectResultJson,
              errorMessage: rejectMsg,
              durationMs: 0,
            });
            this.approvalManager.linkExecutionOperation(appr.id, rejectOpId);
            this.taskStore.incrementCounters(taskId, { toolCalls: 1 });
            this.taskStore.updateTurnToolCallState(qItem.id, {
              status: 'rejected',
              operationId: rejectOpId,
              resultJson: rejectResultJson,
              isError: true,
            });
            continue;
          }

          if (appr.status === 'cancelled' || appr.status === 'expired') {
            const cancelMsg = `Approval '${appr.id}' ended with status '${appr.status}'.`;
            this.taskStore.updateTurnToolCallState(qItem.id, {
              status: 'cancelled',
              resultJson: JSON.stringify({ error: cancelMsg, cancelled: true }),
              isError: true,
            });
            continue;
          }

          if (appr.status === 'approved') {
            if (this.isCommandToolName(appr.tool_name)) {
              const commandsUsed = this.countExecutedCommandsForTask(taskId);
              if (commandsUsed >= this.maxCommandsPerTask) {
                const limitMsg = `Maximum command execution limit reached (${commandsUsed}/${this.maxCommandsPerTask}) for this task.`;
                this.taskStore.updateTurnToolCallState(qItem.id, {
                  status: 'failed',
                  resultJson: JSON.stringify({ error: limitMsg, errorType: 'command_limit_reached' }),
                  isError: true,
                });
                return {
                  halted: true,
                  task: this.finishOnLimit(task, limitMsg),
                };
              }
            }

            let toolOpId = '';
            let claimed = false;

            const claimTx = this.taskStore.getDatabase().transaction(() => {
              toolOpId = this.taskStore.getJournal().createTraceOperation({
                sessionId: task.session_id,
                taskId,
                operationType: 'tool_call',
                name: appr.tool_name,
                inputMetadata: {
                  lifecycle: 'approved_for_execution',
                  approvalId: appr.id,
                  approvalOperationId: appr.operation_id,
                  proposalOperationId: appr.proposal_operation_id,
                  arguments: parsedArgs,
                },
                provider: task.provider,
                model: task.model,
                initialStatus: 'pending',
              });

              claimed = this.approvalManager.claimApprovedExecution(appr.id, toolOpId);
              if (!claimed) {
                this.taskStore.getJournal().updateStatus(toolOpId, 'running');
                this.taskStore.getJournal().updateStatus(
                  toolOpId,
                  'failed',
                  { lifecycle: 'duplicate_claim_prevented', approvalId: appr.id },
                  'Approval was already claimed for execution.'
                );
                return;
              }

              this.taskStore.recordToolExecutionStart({
                operationId: toolOpId,
                taskId,
                sessionId: task.session_id,
                toolCallId: appr.tool_call_id,
                toolName: appr.tool_name,
                argumentsJson: JSON.stringify(parsedArgs),
                approvalId: appr.id,
                proposalOperationId: appr.proposal_operation_id,
                status: 'pending',
              });

              this.taskStore.updateTurnToolCallState(qItem.id, {
                status: 'running',
                operationId: toolOpId,
              });
            });

            claimTx();
            if (!claimed) {
              // Never re-execute a claimed approval: reuse its recorded result or stop for review.
              const claimedOpId = this.approvalManager.getApproval(appr.id)?.execution_operation_id;
              const prior = this.taskStore
                .getToolExecutionsForTask(taskId)
                .find((x) => x.operation_id === claimedOpId);
              if (prior && ['succeeded', 'failed', 'rejected'].includes(prior.status)) {
                this.taskStore.updateTurnToolCallState(qItem.id, {
                  status: prior.status as 'succeeded' | 'failed' | 'rejected',
                  operationId: prior.operation_id,
                  resultJson: prior.output_text ?? JSON.stringify({ error: prior.error_message }),
                  isError: prior.status !== 'succeeded',
                });
                continue;
              }
              return {
                halted: true,
                task: this.taskStore.transitionTaskState(
                  taskId,
                  'paused_recovery',
                  `Approval '${appr.id}' was already claimed and has no recorded result. Review before continuing.`
                ),
              };
            }

            const ctx: ToolExecutionContext = {
              projectId: task.project_id,
              sessionId: task.session_id,
              taskId,
              operationId: toolOpId,
              sandbox,
              taskStore: this.taskStore,
              maxOutputChars: task.max_tool_output_chars,
              abortSignal: this.activeTaskAbortControllers.get(taskId)?.signal,
            };

            const collector: ToolResult[] = [];
            const outcome = await this.executeSingleToolAndRecord({
              task,
              toolName: appr.tool_name,
              toolCallId: appr.tool_call_id,
              rawArgs: parsedArgs,
              operationId: toolOpId,
              approvalId: appr.id,
              proposalOperationId: appr.proposal_operation_id ?? undefined,
              ctx,
              resultsCollector: collector,
            });

            const savedRes = collector[0];
            this.taskStore.updateTurnToolCallState(qItem.id, {
              status: outcome.haltForRecovery ? 'outcome_unknown' : outcome.execStatus,
              operationId: toolOpId,
              resultJson: savedRes ? savedRes.result : JSON.stringify({ error: outcome.reason || 'Tool execution failed.' }),
              isError: savedRes ? Boolean(savedRes.isError) : true,
            });

            if (outcome.haltForRecovery) {
              return {
                halted: true,
                task: this.taskStore.transitionTaskState(
                  taskId,
                  'paused_recovery',
                  outcome.reason || 'Approved tool timed out with possible side effects; reconciliation required.',
                  { errorDetails: outcome.reason }
                ),
              };
            }
            if (this.checkCancelled(taskId)) {
              this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Task cancelled during approved tool execution.');
              return {
                halted: true,
                task: this.taskStore.transitionTaskState(
                  taskId,
                  'cancelled',
                  'Task cancelled during approved tool execution.'
                ),
              };
            }
            continue;
          }
        }

        // Otherwise qItem.status === 'pending' (or interrupted 'running' wouldn't reach here cleanly)
        if (this.checkCancelled(taskId)) {
          this.taskStore.cancelRemainingTurnToolCalls(taskId, 'Task cancelled during tool dispatch.');
          return {
            halted: true,
            task: this.taskStore.transitionTaskState(
              taskId,
              'cancelled',
              'Task cancelled during tool dispatch.'
            ),
          };
        }

        if (task.tool_calls_used >= task.max_tool_calls) {
          return {
            halted: true,
            task: this.finishOnLimit(
              task,
              `Maximum tool call limit reached (${task.tool_calls_used}/${task.max_tool_calls}).`
            ),
          };
        }

        const elapsedMs = Date.now() - runStartedMs;
        if (elapsedMs >= task.max_duration_ms) {
          return {
            halted: true,
            task: this.finishOnLimit(
              task,
              `Maximum execution duration reached (${elapsedMs}ms >= ${task.max_duration_ms}ms).`
            ),
          };
        }

        let rawArgs: Record<string, any>;
        try {
          rawArgs = parseStoredJsonObject(
            qItem.raw_arguments_json,
            `task_turn_tool_calls.raw_arguments_json (${qItem.id})`
          );
        } catch (err: any) {
          const corruptMsg = redactSecrets(
            `Fail-closed: unable to parse stored tool arguments for '${qItem.tool_name}' (${qItem.tool_call_id}): ${err?.message || 'corrupt JSON'}`
          );
          this.taskStore.updateTurnToolCallState(qItem.id, {
            status: 'failed',
            resultJson: JSON.stringify({ error: corruptMsg, errorType: 'corrupt_stored_arguments' }),
            isError: true,
          });
          return {
            halted: true,
            task: this.taskStore.transitionTaskState(taskId, 'failed', corruptMsg, {
              errorDetails: corruptMsg,
            }),
          };
        }

        const inspectionCtx: ToolExecutionContext = {
          projectId: task.project_id,
          sessionId: task.session_id,
          taskId,
          operationId: `inspect-${qItem.tool_call_id}`,
          sandbox,
          taskStore: this.taskStore,
          maxOutputChars: task.max_tool_output_chars,
          abortSignal: this.activeTaskAbortControllers.get(taskId)?.signal,
        };

        let inspected;
        try {
          inspected = this.toolRegistry.validateAndInspect(qItem.tool_name, rawArgs, inspectionCtx);
        } catch (err: any) {
          const errMsg = redactSecrets(err?.message || `Invalid tool call '${qItem.tool_name}'.`);
          const invalidOpId = this.taskStore.getJournal().createTraceOperation({
            sessionId: task.session_id,
            taskId,
            operationType: 'tool_call',
            name: qItem.tool_name,
            inputMetadata: rawArgs,
            provider: providerName,
            model: modelName,
            initialStatus: 'pending',
          });
          const errResultJson = JSON.stringify({ error: errMsg, errorType: 'validation_error' });
          this.taskStore.recordToolExecutionStart({
            operationId: invalidOpId,
            taskId,
            sessionId: task.session_id,
            toolCallId: qItem.tool_call_id,
            toolName: qItem.tool_name,
            argumentsJson: JSON.stringify(rawArgs),
            status: 'running',
          });
          this.taskStore.getJournal().updateStatus(invalidOpId, 'running');
          this.taskStore.getJournal().updateStatus(invalidOpId, 'failed', undefined, errMsg);
          this.taskStore.updateToolExecutionResult({
            operationId: invalidOpId,
            status: 'failed',
            outputText: JSON.stringify({ error: errMsg }),
            errorMessage: errMsg,
            durationMs: 0,
          });
          this.taskStore.incrementCounters(taskId, { toolCalls: 1 });
          this.taskStore.updateTurnToolCallState(qItem.id, {
            status: 'failed',
            operationId: invalidOpId,
            resultJson: errResultJson,
            isError: true,
          });
          continue;
        }

        const decision = this.approvalManager.evaluatePermission(
          task.permission_mode,
          inspected.permissionOperation
        );

        if (decision === 'deny') {
          const denyMsg = `Permission denied: '${qItem.tool_name}' (${inspected.permissionOperation}) is prohibited in '${task.permission_mode}' mode.`;
          const denyOpId = this.taskStore.getJournal().createTraceOperation({
            sessionId: task.session_id,
            taskId,
            operationType: 'tool_call',
            name: qItem.tool_name,
            inputMetadata: inspected.args,
            provider: providerName,
            model: modelName,
            initialStatus: 'pending',
          });
          const denyResultJson = JSON.stringify({ error: denyMsg, errorType: 'permission_denied' });
          this.taskStore.recordToolExecutionStart({
            operationId: denyOpId,
            taskId,
            sessionId: task.session_id,
            toolCallId: qItem.tool_call_id,
            toolName: qItem.tool_name,
            argumentsJson: JSON.stringify(inspected.args),
            status: 'running',
          });
          this.taskStore.getJournal().updateStatus(denyOpId, 'running');
          this.taskStore.getJournal().updateStatus(
            denyOpId,
            'failed',
            { lifecycle: 'policy_denied', reason: denyMsg },
            denyMsg
          );
          this.taskStore.updateToolExecutionResult({
            operationId: denyOpId,
            status: 'rejected',
            outputText: JSON.stringify({ error: denyMsg }),
            errorMessage: denyMsg,
            durationMs: 0,
          });
          this.taskStore.incrementCounters(taskId, { toolCalls: 1 });
          this.taskStore.logEvent({
            sessionId: task.session_id,
            taskId,
            category: 'approval',
            level: 'warn',
            message: denyMsg,
          });
          this.taskStore.updateTurnToolCallState(qItem.id, {
            status: 'rejected',
            operationId: denyOpId,
            resultJson: denyResultJson,
            isError: true,
          });
          continue;
        }

        if (decision === 'require_approval') {
          if (this.isCommandToolName(qItem.tool_name)) {
            const commandsUsed = this.countExecutedCommandsForTask(taskId);
            if (commandsUsed >= this.maxCommandsPerTask) {
              const limitMsg = `Maximum command execution limit reached (${commandsUsed}/${this.maxCommandsPerTask}) for this task.`;
              this.taskStore.updateTurnToolCallState(qItem.id, {
                status: 'failed',
                resultJson: JSON.stringify({ error: limitMsg, errorType: 'command_limit_reached' }),
                isError: true,
              });
              return {
                halted: true,
                task: this.finishOnLimit(task, limitMsg),
              };
            }
          }

          const createApprovalPauseTx = this.taskStore.getDatabase().transaction(() => {
            const proposalOpId = this.taskStore.getJournal().createTraceOperation({
              sessionId: task.session_id,
              taskId,
              operationType: 'tool_proposal',
              name: qItem.tool_name,
              inputMetadata: {
                lifecycle: 'proposed',
                toolCallId: qItem.tool_call_id,
                arguments: inspected.args,
                targetFile: inspected.actionDescription.targetFile ?? null,
              },
              provider: providerName,
              model: modelName,
              initialStatus: 'running',
            });
            this.taskStore.getJournal().updateStatus(proposalOpId, 'succeeded', {
              lifecycle: 'proposed_awaiting_approval',
              toolCallId: qItem.tool_call_id,
              targetFile: inspected.actionDescription.targetFile ?? null,
            });

            this.taskStore.emitEvent({
              taskId,
              sessionId: task.session_id,
              type: 'tool.proposed',
              payload: {
                proposalOperationId: proposalOpId,
                toolCallId: qItem.tool_call_id,
                toolName: qItem.tool_name,
                targetFile: inspected.actionDescription.targetFile ?? null,
                intendedAction: inspected.actionDescription.intendedAction,
                argumentsPreview: JSON.stringify(inspected.args),
              },
            });

            const appr = this.approvalManager.createApprovalRequest({
              sessionId: task.session_id,
              taskId,
              toolCallId: qItem.tool_call_id,
              toolName: qItem.tool_name,
              proposalOperationId: proposalOpId,
              targetFile: inspected.actionDescription.targetFile,
              intendedAction: inspected.actionDescription.intendedAction,
              reason: `Permission mode '${task.permission_mode}' requires approval for '${inspected.permissionOperation}' operations.`,
              proposedChanges: inspected.actionDescription.proposedChanges,
              diffMetadata: inspected.actionDescription.diffMetadata,
              baselineHashes: inspected.actionDescription.baselineHashes,
              toolArguments: inspected.args,
              provider: providerName,
              model: modelName,
            });

            this.taskStore.updateTurnToolCallState(qItem.id, {
              status: 'awaiting_approval',
              approvalId: appr.id,
            });

            this.taskStore.transitionTaskState(
              taskId,
              'awaiting_approval',
              `Awaiting operator approval for '${qItem.tool_name}' on '${inspected.actionDescription.targetFile || 'workspace'}'.`
            );
          });

          createApprovalPauseTx();
          this.taskStore.flushDeferredEvents();
          return { halted: true, task: this.taskStore.getTask(taskId)! };
        }

        // Permitted immediate tool execution
        const toolOpId = this.taskStore.getJournal().createTraceOperation({
          sessionId: task.session_id,
          taskId,
          operationType: 'tool_call',
          name: qItem.tool_name,
          inputMetadata: inspected.args,
          provider: providerName,
          model: modelName,
          initialStatus: 'pending',
        });
        this.taskStore.updateTurnToolCallState(qItem.id, {
          status: 'running',
          operationId: toolOpId,
        });

        const ctx: ToolExecutionContext = {
          ...inspectionCtx,
          operationId: toolOpId,
        };
        const collector: ToolResult[] = [];
        const execResult = await this.executeSingleToolAndRecord({
          task,
          toolName: qItem.tool_name,
          toolCallId: qItem.tool_call_id,
          rawArgs: inspected.args,
          operationId: toolOpId,
          ctx,
          resultsCollector: collector,
        });

        const savedRes = collector[0];
        this.taskStore.updateTurnToolCallState(qItem.id, {
          status: execResult.haltForRecovery ? 'outcome_unknown' : execResult.execStatus,
          operationId: toolOpId,
          resultJson: savedRes ? savedRes.result : JSON.stringify({ error: execResult.reason || 'Tool execution failed.' }),
          isError: savedRes ? Boolean(savedRes.isError) : true,
        });

        if (execResult.haltForRecovery) {
          return {
            halted: true,
            task: this.taskStore.transitionTaskState(
              taskId,
              'paused_recovery',
              execResult.reason || 'Tool timed out with uncertain side effects; reconciliation required.',
              { errorDetails: execResult.reason }
            ),
          };
        }
      }

      // Verify ALL items in this batch are terminal and emit all ToolResults in exact original order
      const finalizedBatch = this.taskStore.getTurnToolCallsForAssistantMessage(
        taskId,
        assistantMessageId
      );
      const stillPending = finalizedBatch.some((row) => !terminalStatuses.has(row.status));
      if (stillPending) {
        continue;
      }

      const orderedResults: ToolResult[] = finalizedBatch.map((row) => ({
        callId: row.tool_call_id,
        name: row.tool_name,
        result: row.result_json ?? JSON.stringify({ error: 'Missing tool result.' }),
        ...(row.is_error ? { isError: true } : {}),
      }));

      const flushTx = this.taskStore.getDatabase().transaction(() => {
        if (orderedResults.length > 0) {
          this.sessionService.saveToolResults(
            batch[0].session_id,
            orderedResults,
            providerName,
            modelName
          );
        }
        this.taskStore.markTurnBatchResultsFlushed(taskId, assistantMessageId);
      });
      flushTx();
    }
  }

  private async processDecidedApprovalsBeforeNextModelTurn(
    task: AgentTaskRecord,
    sandbox: FilesystemSandbox
  ): Promise<{ haltForRecovery: boolean; reason?: string; failedClosedReason?: string }> {
    const approvals = this.approvalManager.listInternalApprovalsForTask(task.id);
    const executions = this.taskStore.getToolExecutionsForTask(task.id);
    const recordedCallIds = new Set(executions.map((e) => e.tool_call_id));

    const pendingResultBatch: ToolResult[] = [];
    let haltForRecovery = false;
    let haltReason: string | undefined;

    for (const appr of approvals) {
      if (appr.execution_operation_id || recordedCallIds.has(appr.tool_call_id)) {
        continue;
      }

      let parsedArgs: Record<string, any>;
      try {
        parsedArgs = this.approvalManager.parseApprovalArguments(appr);
      } catch (err: any) {
        return {
          haltForRecovery: false,
          failedClosedReason: redactSecrets(
            `Fail-closed: unable to parse stored arguments for approval '${appr.id}': ${err?.message || 'corrupt JSON'}`
          ),
        };
      }

      if (appr.status === 'rejected') {
        const rejectOpId = this.taskStore.getJournal().createTraceOperation({
          sessionId: task.session_id,
          taskId: task.id,
          operationType: 'tool_call',
          name: appr.tool_name,
          inputMetadata: {
            lifecycle: 'rejected',
            approvalId: appr.id,
            approvalOperationId: appr.operation_id,
            proposalOperationId: appr.proposal_operation_id,
            arguments: parsedArgs,
          },
          provider: task.provider,
          model: task.model,
          initialStatus: 'pending',
        });

        const rejectMsg = `Operator rejected '${appr.tool_name}' on '${appr.target_file || 'workspace'}'${
          appr.decision_note ? `: ${appr.decision_note}` : '.'
        }`;
        this.taskStore.recordToolExecutionStart({
          operationId: rejectOpId,
          taskId: task.id,
          sessionId: task.session_id,
          toolCallId: appr.tool_call_id,
          toolName: appr.tool_name,
          argumentsJson: JSON.stringify(parsedArgs),
          approvalId: appr.id,
          proposalOperationId: appr.proposal_operation_id,
          status: 'running',
        });
        this.taskStore.getJournal().updateStatus(rejectOpId, 'running');
        this.taskStore.getJournal().updateStatus(
          rejectOpId,
          'failed',
          { lifecycle: 'rejected', approvalId: appr.id, rejected: true },
          rejectMsg
        );
        this.taskStore.updateToolExecutionResult({
          operationId: rejectOpId,
          status: 'rejected',
          outputText: JSON.stringify({ error: rejectMsg, rejected: true }),
          errorMessage: rejectMsg,
          durationMs: 0,
        });
        this.approvalManager.linkExecutionOperation(appr.id, rejectOpId);
        this.taskStore.incrementCounters(task.id, { toolCalls: 1 });
        pendingResultBatch.push({
          callId: appr.tool_call_id,
          name: appr.tool_name,
          result: JSON.stringify({ error: rejectMsg, rejected: true }),
          isError: true,
        });
      } else if (appr.status === 'approved') {
        let toolOpId = '';
        let claimed = false;

        // Atomically create tool_call journal row, claim approval execution right, and pre-record pending tool execution
        const claimTx = this.taskStore.getDatabase().transaction(() => {
          toolOpId = this.taskStore.getJournal().createTraceOperation({
            sessionId: task.session_id,
            taskId: task.id,
            operationType: 'tool_call',
            name: appr.tool_name,
            inputMetadata: {
              lifecycle: 'approved_for_execution',
              approvalId: appr.id,
              approvalOperationId: appr.operation_id,
              proposalOperationId: appr.proposal_operation_id,
              arguments: parsedArgs,
            },
            provider: task.provider,
            model: task.model,
            initialStatus: 'pending',
          });

          claimed = this.approvalManager.claimApprovedExecution(appr.id, toolOpId);
          if (!claimed) {
            this.taskStore.getJournal().updateStatus(toolOpId, 'running');
            this.taskStore.getJournal().updateStatus(
              toolOpId,
              'failed',
              { lifecycle: 'duplicate_claim_prevented', approvalId: appr.id },
              'Approval was already claimed for execution.'
            );
            return;
          }

          this.taskStore.recordToolExecutionStart({
            operationId: toolOpId,
            taskId: task.id,
            sessionId: task.session_id,
            toolCallId: appr.tool_call_id,
            toolName: appr.tool_name,
            argumentsJson: JSON.stringify(parsedArgs),
            approvalId: appr.id,
            proposalOperationId: appr.proposal_operation_id,
            status: 'pending',
          });
        });

        claimTx();
        if (!claimed) {
          continue;
        }

        const ctx: ToolExecutionContext = {
          projectId: task.project_id,
          sessionId: task.session_id,
          taskId: task.id,
          operationId: toolOpId,
          sandbox,
          taskStore: this.taskStore,
          maxOutputChars: task.max_tool_output_chars,
          abortSignal: this.activeTaskAbortControllers.get(task.id)?.signal,
        };

        const outcome = await this.executeSingleToolAndRecord({
          task,
          toolName: appr.tool_name,
          toolCallId: appr.tool_call_id,
          rawArgs: parsedArgs,
          operationId: toolOpId,
          approvalId: appr.id,
          proposalOperationId: appr.proposal_operation_id ?? undefined,
          ctx,
          resultsCollector: pendingResultBatch,
        });

        if (outcome.haltForRecovery) {
          haltForRecovery = true;
          haltReason = outcome.reason;
          break;
        }
      }
    }

    if (pendingResultBatch.length > 0) {
      this.sessionService.saveToolResults(
        task.session_id,
        pendingResultBatch,
        task.provider,
        task.model
      );
    }

    return { haltForRecovery, reason: haltReason };
  }

  public getUnknownOperationsDiagnostics(taskId: string): ReconciliationDiagnostic[] {
    const unknown = this.taskStore.getJournal().getUnknownOperationsForTask(taskId);
    return unknown.map((op) => this.inspectUnknownOperation(op.operation_id));
  }

  public inspectUnknownOperation(operationId: string): ReconciliationDiagnostic {
    const journal = this.taskStore.getJournal();
    const op = journal.getOperation(operationId);
    if (!op) {
      throw new OrchestratorError(`Operation '${operationId}' not found.`, 404);
    }

    const db = this.taskStore.getDatabase();
    const execRow = db
      .prepare(
        `SELECT tool_call_id, arguments_json, raw_arguments_json, status FROM tool_executions WHERE operation_id = ? LIMIT 1`
      )
      .get(operationId) as
      | {
          tool_call_id: string;
          arguments_json: string;
          raw_arguments_json: string | null;
          status: string;
        }
      | undefined;
    const fileModRow = db
      .prepare(`SELECT id, relative_path, action, existed_before, before_sha256, after_sha256 FROM file_modifications WHERE operation_id = ? LIMIT 1`)
      .get(operationId) as
      | {
          id: string;
          relative_path: string;
          action: string;
          existed_before: number;
          before_sha256: string | null;
          after_sha256: string;
        }
      | undefined;

    let parsedInput: Record<string, any> = {};
    try {
      parsedInput = JSON.parse(op.input_metadata || op.arguments || '{}');
    } catch {
      parsedInput = {};
    }
    let parsedOutput: Record<string, any> = {};
    try {
      parsedOutput = JSON.parse(op.output_metadata || '{}');
    } catch {
      parsedOutput = {};
    }

    let parsedRawExecArgs: Record<string, any> | null = null;
    if (execRow?.raw_arguments_json !== null && execRow?.raw_arguments_json !== undefined) {
      parsedRawExecArgs = parseStoredJsonObject(
        execRow.raw_arguments_json,
        `tool_executions.raw_arguments_json (${operationId})`
      );
    } else if (execRow?.arguments_json) {
      try {
        parsedRawExecArgs = JSON.parse(execRow.arguments_json);
      } catch {
        parsedRawExecArgs = null;
      }
    }

    // Prioritize unredacted `raw_arguments_json` over redacted journal `input_metadata`
    const args =
      parsedRawExecArgs && Object.keys(parsedRawExecArgs).length > 0
        ? parsedRawExecArgs
        : parsedInput.arguments && typeof parsedInput.arguments === 'object'
          ? parsedInput.arguments
          : parsedInput;

    const expectation = (parsedInput.mutationExpectation || parsedOutput.mutationExpectation) as
      | MutationExpectation
      | undefined;

    const targetPath =
      expectation?.targetPath ||
      fileModRow?.relative_path ||
      (typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : null);

    let existedBefore: boolean | null =
      expectation?.existedBefore !== undefined
        ? expectation.existedBefore
        : fileModRow !== undefined
          ? Boolean(fileModRow.existed_before)
          : op.tool_name === 'edit_file'
            ? true
            : null;
    const beforeSha256: string | null = expectation?.beforeSha256 ?? fileModRow?.before_sha256 ?? null;

    let expectedAfterSha256: string | null =
      expectation?.expectedAfterSha256 ?? fileModRow?.after_sha256 ?? null;
    let expectedSizeBytes: number | null = expectation?.expectedSizeBytes ?? null;

    if (!expectedAfterSha256 && typeof args?.path === 'string' && typeof args?.content === 'string') {
      expectedAfterSha256 = crypto.createHash('sha256').update(args.content, 'utf8').digest('hex');
      expectedSizeBytes = Buffer.byteLength(args.content, 'utf8');
    }

    const mutationStarted =
      typeof parsedOutput.mutationStarted === 'boolean' ? parsedOutput.mutationStarted : null;
    const mutationCommitted =
      typeof parsedOutput.mutationCommitted === 'boolean'
        ? parsedOutput.mutationCommitted
        : fileModRow !== undefined
          ? true
          : null;

    let actualState: ReconciliationDiagnostic['actualState'] = { inspected: false };
    if (targetPath && op.task_id) {
      const task = this.taskStore.getTask(op.task_id);
      if (task) {
        const sandbox = this.getSandboxForTask(task);
        actualState = this.inspectWorkspaceTargetOnUnknownOutcome(sandbox, { path: targetPath });
      }
    }

    let classification: ReconciliationClassification = 'outcome_still_unknown';
    let explanation = 'Outcome cannot be established automatically; inspect workspace before resolving.';

    if (!targetPath) {
      classification = 'outcome_still_unknown';
      explanation = 'Operation has no target file path; side effects remain uncertain.';
    } else if (!actualState.inspected || actualState.inspectionError) {
      classification = 'outcome_still_unknown';
      explanation = actualState.inspectionError || 'Workspace target could not be inspected safely.';
    } else if (expectedAfterSha256) {
      if (actualState.exists && actualState.isFile && actualState.sha256 === expectedAfterSha256) {
        classification = 'confirmed_success';
        explanation =
          'Actual workspace file SHA-256 matches the expected post-operation SHA-256.' +
          (mutationCommitted ? ' File modification record also committed.' : '');
      } else if (!actualState.exists && (existedBefore === false || beforeSha256 === null)) {
        classification = 'confirmed_no_side_effect';
        explanation = 'Target file does not exist on disk and had no prior baseline.';
      } else if (actualState.exists && actualState.isFile && beforeSha256 && actualState.sha256 === beforeSha256) {
        classification = 'confirmed_no_side_effect';
        explanation = 'Actual workspace file SHA-256 still matches pre-operation beforeSha256.';
      } else {
        classification = 'partially_applied';
        explanation = actualState.exists
          ? `Workspace file exists but actual SHA-256 (${actualState.sha256?.slice(0, 12)}) does not match expected SHA-256 (${expectedAfterSha256.slice(0, 12)}).`
          : 'Expected existing file is missing from workspace after interrupted modification.';
      }
    } else if (fileModRow && actualState.exists && actualState.isFile && actualState.sha256 === fileModRow.after_sha256) {
      classification = 'confirmed_success';
      explanation = 'Actual workspace file SHA-256 matches recorded file_modifications commit hash.';
    } else if (!actualState.exists && op.tool_name === 'write_file' && existedBefore === false) {
      classification = 'confirmed_no_side_effect';
      explanation = 'Target file does not exist on disk and was expected to be newly created.';
    } else {
      classification = 'outcome_still_unknown';
      explanation = actualState.exists
        ? 'File exists on disk, but no expected SHA-256 baseline is available; file existence alone does not prove success.'
        : 'Target state on disk could not be matched to an expected pre/post content hash.';
    }

    // Multi-file batch diagnostics (apply_multi_edit): inspect every target and show before/expected/actual hashes.
    let targetDiagnostics: TargetReconciliationDiagnostic[] | undefined;
    if (Array.isArray(expectation?.targets) && expectation.targets.length > 0 && op.task_id) {
      const task = this.taskStore.getTask(op.task_id);
      if (task) {
        const sandbox = this.getSandboxForTask(task);
        targetDiagnostics = expectation.targets.map((t) => {
          const actual = this.inspectWorkspaceTargetOnUnknownOutcome(sandbox, { path: t.targetPath });
          let targetClass: ReconciliationClassification = 'outcome_still_unknown';
          if (!actual.inspected || actual.inspectionError) {
            targetClass = 'outcome_still_unknown';
          } else if (actual.exists && actual.isFile && actual.sha256 === t.expectedAfterSha256) {
            targetClass = 'confirmed_success';
          } else if (!actual.exists && t.existedBefore === false) {
            targetClass = 'confirmed_no_side_effect';
          } else if (actual.exists && actual.isFile && t.beforeSha256 && actual.sha256 === t.beforeSha256) {
            targetClass = 'confirmed_no_side_effect';
          } else {
            targetClass = 'partially_applied';
          }
          return {
            targetPath: t.targetPath,
            classification: targetClass,
            existedBefore: t.existedBefore,
            beforeSha256: t.beforeSha256,
            expectedAfterSha256: t.expectedAfterSha256,
            expectedSizeBytes: t.expectedSizeBytes,
            actualState: actual,
          };
        });

        if (targetDiagnostics.some((d) => d.classification === 'outcome_still_unknown')) {
          classification = 'outcome_still_unknown';
          explanation = `Multi-file batch (${targetDiagnostics.length} files): one or more targets could not be inspected safely.`;
        } else if (targetDiagnostics.every((d) => d.classification === 'confirmed_success')) {
          classification = 'confirmed_success';
          explanation = `All ${targetDiagnostics.length} files in batch match expected post-operation SHA-256 hashes.`;
        } else if (targetDiagnostics.every((d) => d.classification === 'confirmed_no_side_effect')) {
          classification = 'confirmed_no_side_effect';
          explanation = `All ${targetDiagnostics.length} files in batch remain at their pre-operation state.`;
        } else {
          classification = 'partially_applied';
          const appliedCount = targetDiagnostics.filter((d) => d.classification === 'confirmed_success').length;
          explanation = `Multi-file batch partially applied (${appliedCount}/${targetDiagnostics.length} files match expected after-hash). Review per-file hashes before resolving.`;
        }
      }
    }

    const childPid =
      typeof parsedInput.childPid === 'number'
        ? parsedInput.childPid
        : typeof parsedOutput.childPid === 'number'
          ? parsedOutput.childPid
          : null;
    const commandInfo =
      parsedInput.commandInfo && typeof parsedInput.commandInfo === 'object'
        ? (parsedInput.commandInfo as {
            command: string;
            args: string[];
            resolvedExecutablePath: string;
            cwd: string;
          })
        : null;

    if (this.isCommandToolName(op.tool_name)) {
      classification = 'outcome_still_unknown';
      const pidText =
        childPid !== null
          ? `Child process PID ${childPid} (or its descendants) may still be running.`
          : 'A child process may have been spawned before the interruption.';
      const cmdSummary = commandInfo
        ? ` Command: ${commandInfo.command} ${JSON.stringify(commandInfo.args)} (resolved: ${commandInfo.resolvedExecutablePath}, cwd: ${commandInfo.cwd}).`
        : '';
      explanation = `Command execution was interrupted and its outcome is unknown. It will NOT be re-run automatically. ${pidText} The server never kills recovered processes automatically; inspect and stop it manually if needed before resolving. ${DETACHED_PROCESS_WARNING}${cmdSummary}`;
    }

    return {
      operationId,
      toolName: op.tool_name,
      targetPath,
      classification,
      explanation,
      mutationStarted,
      mutationCommitted,
      expectedState: {
        existedBefore,
        beforeSha256,
        expectedAfterSha256,
        expectedSizeBytes,
      },
      actualState,
      ...(targetDiagnostics ? { targetDiagnostics } : {}),
      ...(this.isCommandToolName(op.tool_name) ? { childPid, commandInfo } : {}),
      recordedFileModificationId: fileModRow?.id ?? null,
    };
  }

  private inspectWorkspaceTargetOnUnknownOutcome(
    sandbox: FilesystemSandbox,
    rawArgs: Record<string, any>
  ): {
    inspected: boolean;
    path?: string;
    exists?: boolean;
    isFile?: boolean;
    size?: number;
    sha256?: string;
    inspectionError?: string;
    reason?: string;
  } {
    const targetPath = typeof rawArgs?.path === 'string' && rawArgs.path.trim() ? rawArgs.path.trim() : null;
    if (!targetPath) {
      return { inspected: false, reason: 'No target file path argument present.' };
    }
    try {
      const info = sandbox.inspectFile(targetPath);
      if (!info.exists || !info.isFile) {
        return {
          inspected: true,
          path: targetPath,
          exists: info.exists,
          isFile: info.isFile,
        };
      }
      const content = sandbox.readFile(targetPath);
      const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
      return {
        inspected: true,
        path: targetPath,
        exists: true,
        isFile: true,
        size: info.size,
        sha256: hash,
      };
    } catch (err: any) {
      return {
        inspected: true,
        path: targetPath,
        inspectionError: redactSecrets(err?.message || 'Unable to inspect workspace path.'),
      };
    }
  }

  private async executeSingleToolAndRecord(params: {
    task: AgentTaskRecord;
    toolName: string;
    toolCallId: string;
    rawArgs: Record<string, any>;
    operationId: string;
    approvalId?: string;
    proposalOperationId?: string;
    ctx: ToolExecutionContext;
    resultsCollector: ToolResult[];
  }): Promise<{
    haltForRecovery: boolean;
    reason?: string;
    execStatus: 'succeeded' | 'failed' | 'cancelled' | 'timed_out_cancelled' | 'outcome_unknown';
  }> {
    const {
      task,
      toolName,
      toolCallId,
      rawArgs,
      operationId,
      approvalId,
      proposalOperationId,
      ctx,
      resultsCollector,
    } = params;

    const approvedFileBaselines =
      approvalId ? this.approvalManager.getApprovedFileBaselines(approvalId) : undefined;
    let recordedExpectation: MutationExpectation | undefined;
    const updateJournalInputMeta = (patch: Record<string, any>) => {
      try {
        const existingOp = this.taskStore.getJournal().getOperation(operationId);
        let metaObj: Record<string, any> = {};
        try {
          metaObj = JSON.parse(existingOp?.input_metadata || '{}');
        } catch {
          metaObj = {};
        }
        Object.assign(metaObj, patch);
        this.taskStore
          .getDatabase()
          .prepare(`UPDATE execution_journal SET input_metadata = ? WHERE operation_id = ?`)
          .run(redactSecrets(JSON.stringify(metaObj)), operationId);
      } catch {
        // Best-effort metadata enrichment prior to/during execution
      }
    };

    const instrumentedCtx: ToolExecutionContext = {
      ...ctx,
      ...(approvedFileBaselines ? { expectedFileBaselines: approvedFileBaselines } : {}),
      recordMutationExpectation: (exp) => {
        recordedExpectation = exp;
        // Persist pre-mutation hash expectations into execution_journal.input_metadata right before mutation
        updateJournalInputMeta({ mutationExpectation: exp });
        ctx.recordMutationExpectation?.(exp);
      },
      recordCommandInfo: (info) => {
        updateJournalInputMeta({ commandInfo: info });
        ctx.recordCommandInfo?.(info);
      },
      onProcessSpawned: (pid) => {
        // Persist live child PID immediately so a mid-command crash exposes it in recovery
        updateJournalInputMeta({ childPid: pid });
        ctx.onProcessSpawned?.(pid);
      },
    };

    this.taskStore.recordToolExecutionStart({
      operationId,
      taskId: task.id,
      sessionId: task.session_id,
      toolCallId,
      toolName,
      argumentsJson: JSON.stringify(rawArgs),
      approvalId: approvalId ?? null,
      proposalOperationId: proposalOperationId ?? null,
      status: 'running',
    });
    this.taskStore.getJournal().updateStatus(operationId, 'running');

    this.taskStore.logEvent({
      sessionId: task.session_id,
      taskId: task.id,
      category: 'tool_invocation',
      level: 'info',
      message: `Executing tool '${toolName}' (op=${operationId}).`,
      metadata: { toolName, operationId, approvalId: approvalId ?? null },
    });

    const outcome = await this.toolRegistry.executeTool(toolName, rawArgs, instrumentedCtx);
    this.taskStore.incrementCounters(task.id, { toolCalls: 1 });

    if (outcome.ok) {
      this.taskStore.getJournal().updateStatus(operationId, 'succeeded', {
        lifecycle: 'completed',
        truncated: outcome.truncated,
        durationMs: outcome.durationMs,
        outputLength: outcome.outputText.length,
      });
      this.taskStore.updateToolExecutionResult({
        operationId,
        status: 'succeeded',
        outputText: outcome.outputText,
        outputTruncated: outcome.truncated,
        durationMs: outcome.durationMs,
      });
      resultsCollector.push({
        callId: toolCallId,
        name: toolName,
        result: outcome.outputText,
      });
      return { haltForRecovery: false, execStatus: 'succeeded' };
    }

    if (outcome.outcomeStatus === 'outcome_unknown') {
      const errMsg = outcome.errorMessage || `Tool '${toolName}' timed out with uncertain side effects.`;
      const diskInspection = this.inspectWorkspaceTargetOnUnknownOutcome(ctx.sandbox, rawArgs);

      this.taskStore.getJournal().updateStatus(
        operationId,
        'outcome_unknown',
        {
          lifecycle: 'outcome_unknown',
          sideEffectsPossible: true,
          confirmedCancelled: false,
          mutationStarted: outcome.mutationStarted ?? false,
          mutationCommitted: outcome.mutationCommitted ?? false,
          mutationExpectation: recordedExpectation ?? outcome.mutationExpectation ?? null,
          diskInspection,
          durationMs: outcome.durationMs,
        },
        errMsg
      );
      const diag = this.inspectUnknownOperation(operationId);
      this.taskStore
        .getDatabase()
        .prepare(`UPDATE execution_journal SET recovery_reason = ? WHERE operation_id = ?`)
        .run(redactSecrets(errMsg), operationId);

      const enrichedOutput = JSON.stringify({
        error: errMsg,
        errorType: 'outcome_unknown',
        sideEffectsPossible: true,
        confirmedCancelled: false,
        mutationStarted: outcome.mutationStarted ?? false,
        mutationCommitted: outcome.mutationCommitted ?? false,
        classification: diag.classification,
        diskInspection,
        diagnostic: diag,
      });
      this.taskStore.updateToolExecutionResult({
        operationId,
        status: 'outcome_unknown',
        outputText: enrichedOutput,
        errorMessage: errMsg,
        durationMs: outcome.durationMs,
      });
      this.taskStore.logEvent({
        sessionId: task.session_id,
        taskId: task.id,
        category: 'recovery',
        level: 'error',
        message: `Mutating tool '${toolName}' ended with outcome_unknown (${diag.classification}, op=${operationId}); halting for reconciliation.`,
        metadata: { toolName, operationId, diag },
      });
      resultsCollector.push({
        callId: toolCallId,
        name: toolName,
        result: enrichedOutput,
        isError: true,
      });
      return {
        haltForRecovery: true,
        execStatus: 'outcome_unknown',
        reason: `Tool '${toolName}' (op=${operationId}) timed out (${diag.classification}) and requires explicit reconciliation.`,
      };
    }

    const errMsg = outcome.errorMessage || 'Tool execution failed.';
    const execStatus: 'failed' | 'cancelled' | 'timed_out_cancelled' =
      outcome.outcomeStatus === 'cancelled_before_execution'
        ? 'cancelled'
        : outcome.outcomeStatus === 'timed_out_cancelled'
          ? 'timed_out_cancelled'
          : 'failed';

    this.taskStore.getJournal().updateStatus(
      operationId,
      'failed',
      {
        lifecycle: outcome.outcomeStatus,
        confirmedCancelled: outcome.confirmedCancelled,
        sideEffectsPossible: outcome.sideEffectsPossible,
        durationMs: outcome.durationMs,
      },
      errMsg
    );
    this.taskStore.updateToolExecutionResult({
      operationId,
      status: execStatus,
      outputText: outcome.outputText,
      outputTruncated: outcome.truncated,
      errorMessage: errMsg,
      durationMs: outcome.durationMs,
    });
    this.taskStore.logEvent({
      sessionId: task.session_id,
      taskId: task.id,
      category: 'error',
      level: 'warn',
      message: `Tool '${toolName}' ${execStatus} (${outcome.errorType}): ${errMsg}`,
    });
    resultsCollector.push({
      callId: toolCallId,
      name: toolName,
      result: outcome.outputText,
      isError: true,
    });
    return { haltForRecovery: false, execStatus };
  }

  private parseJsonArraySafe(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  private isMutatingToolName(toolName: string): boolean {
    const tool = this.toolRegistry.get(toolName);
    if (tool) {
      return Boolean(tool.isMutating || tool.permissionLevel === 'create' || tool.permissionLevel === 'modify');
    }
    return toolName === 'write_file' || toolName === 'edit_file';
  }

  /**
   * Independently verifies workspace state rather than accepting a model's completion claim at face value.
   */
  private validateExecutionOutcome(
    task: AgentTaskRecord,
    sandbox: FilesystemSandbox,
    modelSummary: string
  ): ValidationOutcome {
    const warnings: string[] = [];
    const failures: string[] = [];
    const evidence: string[] = [];
    const rejectedWritePaths: string[] = [];

    if (this.taskStore.hasUnprocessedTurnToolCalls(task.id)) {
      failures.push('Task still has unprocessed or unflushed tool calls; cannot mark completed.');
      return { passed: false, warnings, failures, evidence };
    }

    // Verify all assistant toolCalls in session history have a matching toolResult
    const sessionMessages = this.sessionService.getSessionMessages(task.session_id);
    const declaredIds = new Set<string>();
    const answeredIds = new Set<string>();
    for (const m of sessionMessages) {
      if (m.role === 'assistant' && m.tool_calls) {
        try {
          const parsed = JSON.parse(m.tool_calls);
          if (Array.isArray(parsed)) {
            for (const tc of parsed) {
              if (tc?.id) declaredIds.add(String(tc.id));
            }
          }
        } catch {
          // ignore
        }
      } else if (m.role === 'tool' && m.tool_results) {
        try {
          const parsed = JSON.parse(m.tool_results);
          if (Array.isArray(parsed)) {
            for (const tr of parsed) {
              if (tr?.callId) answeredIds.add(String(tr.callId));
            }
          }
        } catch {
          // ignore
        }
      }
    }
    for (const id of declaredIds) {
      if (!answeredIds.has(id)) {
        failures.push(`Tool call '${id}' lacks a recorded result; cannot declare task completed.`);
        return { passed: false, warnings, failures, evidence };
      }
    }

    const executions = this.taskStore.getInternalToolExecutionsForTask(task.id);
    const succeededTools = executions.filter((e) => e.status === 'succeeded');
    const rejectedTools = executions.filter((e) => e.status === 'rejected');
    const fileMods = this.taskStore.getFileModificationsForTask(task.id);
    const planBundle = this.taskStore.getPlanByTask(task.id);
    const requiredTools = this.parseJsonArraySafe(planBundle?.plan.required_tools);
    const relevantFiles = this.parseJsonArraySafe(planBundle?.plan.relevant_files);
    const stepRelatedFiles = new Set<string>(relevantFiles);
    if (planBundle) {
      for (const item of planBundle.items) {
        for (const rf of this.parseJsonArraySafe(item.related_files)) {
          stepRelatedFiles.add(rf);
        }
      }
    }

    if (succeededTools.length === 0) {
      const failedTools = executions.filter((e) => e.status === 'failed');
      const postApprovalConflict = failedTools.find((e) =>
        /changed after approval|pre-write hash check failed/i.test(e.error_message || '')
      );
      if (postApprovalConflict) {
        failures.push(
          postApprovalConflict.error_message ||
            `Tool '${postApprovalConflict.tool_name}' refused execution because a target file changed after approval.`
        );
        return { passed: false, warnings, failures, evidence, nonRecoverableRejection: true };
      }

      if (failedTools.length > 0) {
        const lastFailed = failedTools[failedTools.length - 1];
        failures.push(
          `No tool executions succeeded. Last failure ('${lastFailed.tool_name}'): ${lastFailed.error_message || 'tool execution failed.'}`
        );
        return { passed: false, warnings, failures, evidence };
      }

      const goalSuggestsToolsOrFiles =
        /\b(create|write|edit|modify|delete|patch|refactor|read_file|write_file|edit_file|list_directory|search_files)\b/i.test(
          task.goal
        ) ||
        /\S+\.(ts|tsx|js|jsx|json|md|py|sql|css|html)\b/i.test(task.goal);
      const isPlainQuestion =
        executions.length === 0 &&
        fileMods.length === 0 &&
        rejectedTools.length === 0 &&
        requiredTools.length === 0 &&
        stepRelatedFiles.size === 0 &&
        !goalSuggestsToolsOrFiles &&
        modelSummary.trim().length > 0;

      if (isPlainQuestion) {
        evidence.push('Verified direct response for conversational question requiring no workspace tools.');
        return { passed: true, warnings, failures, evidence };
      }

      failures.push(
        'No tool executions succeeded; model claimed completion without inspecting or verifying workspace state.'
      );
      return { passed: false, warnings, failures, evidence };
    }

    evidence.push(`Verified ${succeededTools.length} succeeded tool execution(s).`);

    // Check whether any requested write operation was rejected by operator or denied by policy
    const modifiedPaths = new Set(fileMods.map((fm) => fm.relative_path));
    const goalRequestsMutation =
      /\b(create|write|edit|modify|update|patch|save|generate|implement)\b/i.test(task.goal) &&
      !/^\s*inspect\b/i.test(task.goal);
    const planRequestsMutation = requiredTools.some((t) => this.isMutatingToolName(t));

    let nonRecoverableRejection = false;
    const rejectedMutating = rejectedTools.filter((e) => this.isMutatingToolName(e.tool_name));

    for (const rej of rejectedMutating) {
      let targetPath: string | null = null;
      try {
        const raw = rej.raw_arguments_json ?? rej.arguments_json;
        const parsed = JSON.parse(raw);
        if (typeof parsed?.path === 'string' && parsed.path.trim()) {
          targetPath = parsed.path.trim();
        }
      } catch {
        targetPath = null;
      }

      const targetRequestedByPlanOrGoal = Boolean(
        targetPath &&
          (stepRelatedFiles.has(targetPath) ||
            task.goal.includes(targetPath) ||
            (planBundle?.plan.intended_outcome || '').includes(targetPath) ||
            planBundle?.items.some(
              (it) => it.title.includes(targetPath!) || (it.description || '').includes(targetPath!)
            ))
      );

      const isRequestedWriteUnfulfilled =
        (targetPath && targetRequestedByPlanOrGoal && !modifiedPaths.has(targetPath)) ||
        ((goalRequestsMutation || planRequestsMutation) && fileMods.length === 0);

      if (isRequestedWriteUnfulfilled) {
        if (targetPath) rejectedWritePaths.push(targetPath);
        failures.push(
          `Requested write '${rej.tool_name}'${targetPath ? ` on '${targetPath}'` : ''} was rejected or denied and never fulfilled.`
        );
        nonRecoverableRejection = true;
      }
    }

    if (rejectedTools.length > 0 && !nonRecoverableRejection) {
      warnings.push(`${rejectedTools.length} tool operation(s) were denied or rejected by policy/operator.`);
    }

    // Verify every file modified/created by this task still exists and matches its recorded SHA-256
    const latestModByPath = new Map<string, (typeof fileMods)[number]>();
    for (const fm of fileMods) {
      latestModByPath.set(fm.relative_path, fm);
    }

    for (const [relPath, fm] of latestModByPath.entries()) {
      try {
        const info = sandbox.inspectFile(relPath);
        if (!info.exists || !info.isFile) {
          failures.push(`Expected modified/created file '${relPath}' is missing from workspace.`);
          continue;
        }
        const diskContent = sandbox.readFile(relPath);
        const diskHash = crypto.createHash('sha256').update(diskContent, 'utf8').digest('hex');
        if (diskHash !== fm.after_sha256) {
          failures.push(
            `File '${relPath}' hash mismatch (expected ${fm.after_sha256.slice(0, 12)}, got ${diskHash.slice(0, 12)}).`
          );
          continue;
        }

        // Check whether the model read the file back using exact unredacted arguments
        const readBackExists = succeededTools.some((e) => {
          if (e.tool_name !== 'read_file') return false;
          try {
            const parsed = JSON.parse(e.raw_arguments_json ?? e.arguments_json);
            return parsed?.path === relPath;
          } catch {
            return false;
          }
        });

        evidence.push(
          `Verified file '${relPath}' on disk (action=${fm.action}, bytes=${info.size}, sha256=${diskHash.slice(0, 12)}, readBackByAgent=${readBackExists}).`
        );

        if (!readBackExists) {
          warnings.push(`Agent wrote '${relPath}' without calling read_file afterward (verified by orchestrator).`);
        }
      } catch (err: any) {
        failures.push(`Verification failed for '${relPath}': ${err?.message || 'sandbox error'}`);
      }
    }

    // Test verification & freshness: only treat tests as passed if the latest run_tests call
    // used a recognised test runner, exited 0 without timeout/cancel, did not unambiguously
    // report 0 tests, and ran AFTER the last file-changing tool or successful execute_command.
    let testsPassedAfterLastChange: boolean | undefined;
    const db = this.taskStore.getDatabase();
    const orderedExecs = db
      .prepare(
        `SELECT rowid, operation_id, tool_name, status, output_text, error_message
         FROM tool_executions
         WHERE task_id = ?
         ORDER BY rowid ASC`
      )
      .all(task.id) as Array<{
      rowid: number;
      operation_id: string;
      tool_name: string;
      status: string;
      output_text: string | null;
      error_message: string | null;
    }>;
    const testExecs = orderedExecs.filter((e) => e.tool_name === 'run_tests');
    if (testExecs.length > 0) {
      const modRow = db
        .prepare(
          `SELECT MAX(te.rowid) AS last_mod_rowid
           FROM file_modifications fm
           INNER JOIN tool_executions te ON te.operation_id = fm.operation_id
           WHERE fm.task_id = ?`
        )
        .get(task.id) as { last_mod_rowid: number | null } | undefined;
      const lastModRowid = modRow?.last_mod_rowid ?? 0;
      const latestTest = testExecs[testExecs.length - 1];

      let parsedTest: Record<string, any> | null = null;
      if (latestTest.output_text) {
        try {
          parsedTest = JSON.parse(latestTest.output_text);
        } catch {
          parsedTest = null;
        }
      }

      const commandPassed =
        latestTest.status === 'succeeded' &&
        parsedTest !== null &&
        parsedTest.exitCode === 0 &&
        parsedTest.timedOut === false &&
        parsedTest.cancelled === false;
      const runnerRecognized = parsedTest?.runner?.recognized === true;
      const zeroTests =
        parsedTest?.zeroTestsDetected === true ||
        (parsedTest?.summary?.parsed === true && parsedTest?.summary?.total === 0);
      const counted =
        commandPassed &&
        runnerRecognized &&
        !zeroTests &&
        parsedTest?.countedAsTestVerification === true &&
        parsedTest?.passed === true;

      if (!commandPassed) {
        testsPassedAfterLastChange = false;
        const exitLabel = parsedTest?.exitCode !== undefined ? String(parsedTest.exitCode) : 'unknown';
        const timedOutLabel = parsedTest?.timedOut === true ? 'true' : 'false';
        warnings.push(
          `Latest run_tests call (op=${latestTest.operation_id}) did not pass (status=${latestTest.status}, exitCode=${exitLabel}, timedOut=${timedOutLabel}). Tests cannot be treated as passed.`
        );
      } else if (!runnerRecognized) {
        testsPassedAfterLastChange = false;
        const reason =
          typeof parsedTest?.runner?.reason === 'string'
            ? parsedTest.runner.reason
            : 'unrecognised test runner';
        warnings.push(
          `Latest run_tests call (op=${latestTest.operation_id}) was not counted as test verification (${reason}). Its output is not presented as passing tests.`
        );
      } else if (zeroTests) {
        testsPassedAfterLastChange = false;
        warnings.push(
          `Latest run_tests call (op=${latestTest.operation_id}) was not counted as test verification because its unambiguous summary reported 0 tests run. Its output is not presented as passing tests.`
        );
      } else if (!counted) {
        testsPassedAfterLastChange = false;
        warnings.push(
          `Latest run_tests call (op=${latestTest.operation_id}) was not counted as test verification (${parsedTest?.verificationNote || 'missing verification flag'}). Its output is not presented as passing tests.`
        );
      } else {
        const laterFileTool = orderedExecs.find(
          (e) =>
            e.rowid > latestTest.rowid &&
            e.status === 'succeeded' &&
            e.tool_name !== 'execute_command' &&
            e.tool_name !== 'run_tests' &&
            this.isMutatingToolName(e.tool_name)
        );
        const filesChangedAfter =
          (lastModRowid > 0 && latestTest.rowid <= lastModRowid) || Boolean(laterFileTool);
        const laterExecCmds = orderedExecs.filter(
          (e) =>
            e.rowid > latestTest.rowid &&
            e.status === 'succeeded' &&
            e.tool_name === 'execute_command'
        );
        const latestExecCmdAfter =
          laterExecCmds.length > 0 ? laterExecCmds[laterExecCmds.length - 1] : null;

        if (filesChangedAfter && latestExecCmdAfter) {
          testsPassedAfterLastChange = false;
          warnings.push(
            `Tests are stale: file(s) were modified and a later execute_command (op=${latestExecCmdAfter.operation_id}) succeeded after the last passing run_tests call (op=${latestTest.operation_id}). Commands can change files in ways we do not track; re-run tests after the last change or command before treating tests as passed.`
          );
        } else if (latestExecCmdAfter) {
          testsPassedAfterLastChange = false;
          warnings.push(
            `Tests are stale: a later execute_command (op=${latestExecCmdAfter.operation_id}) succeeded after the last passing run_tests call (op=${latestTest.operation_id}). Commands can change files in ways we do not track; re-run tests after the last command before treating tests as passed.`
          );
        } else if (filesChangedAfter) {
          testsPassedAfterLastChange = false;
          warnings.push(
            `Tests are stale: file(s) were modified after the last passing run_tests call (op=${latestTest.operation_id}). Re-run tests after the last change before treating tests as passed.`
          );
        } else {
          testsPassedAfterLastChange = true;
          const runnerLabel =
            typeof parsedTest?.runner?.runner === 'string'
              ? parsedTest.runner.runner
              : 'recognised runner';
          evidence.push(
            `Verified tests passed via run_tests (op=${latestTest.operation_id}, runner=${runnerLabel}, exitCode=0, no timeout) after the last file change or execute_command.`
          );
        }
      }
    }

    if (modelSummary.trim().length > 0) {
      evidence.push(`Agent summary recorded (${modelSummary.trim().length} chars).`);
    }

    return {
      passed: failures.length === 0,
      warnings,
      failures,
      evidence,
      nonRecoverableRejection,
      rejectedWritePaths,
      ...(testsPassedAfterLastChange !== undefined ? { testsPassedAfterLastChange } : {}),
    };
  }

  private finishOnLimit(task: AgentTaskRecord, reason: string): AgentTaskRecord {
    const succeededCount = this.taskStore
      .getToolExecutionsForTask(task.id)
      .filter((e) => e.status === 'succeeded').length;
    const modCount = this.taskStore.getFileModificationsForTask(task.id).length;
    const hasProgress = succeededCount > 0 || modCount > 0;
    const nextState: AgentState = hasProgress ? 'partially_completed' : 'failed';

    return this.taskStore.transitionTaskState(task.id, nextState, reason, {
      errorDetails: reason,
      validationEvidence: hasProgress
        ? `Partial progress recorded (${succeededCount} tool execution(s), ${modCount} file modification(s)) before limit.`
        : undefined,
    });
  }

  private finishOnProviderFailure(task: AgentTaskRecord, errorMsg: string): AgentTaskRecord {
    const succeededCount = this.taskStore
      .getToolExecutionsForTask(task.id)
      .filter((e) => e.status === 'succeeded').length;
    const targetState: AgentState = succeededCount > 0 ? 'partially_completed' : 'failed';

    return this.taskStore.transitionTaskState(
      task.id,
      targetState,
      `Provider failure: ${errorMsg}`,
      { errorDetails: errorMsg }
    );
  }
}
