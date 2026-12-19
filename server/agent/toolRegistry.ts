import type { ToolDefinition } from '../providers.js';
import { SandboxError, type FilesystemSandbox } from '../sandbox.js';
import { redactSecrets } from '../security.js';
import type { TaskStore } from './taskStore.js';

export type ToolPermissionOperation = 'read' | 'search' | 'create' | 'modify' | 'inspect' | 'execute';

export interface MutationTargetExpectation {
  targetPath: string;
  existedBefore: boolean;
  beforeSha256: string | null;
  expectedAfterSha256: string;
  expectedSizeBytes: number;
}

export interface MutationExpectation {
  targetPath: string;
  existedBefore: boolean;
  beforeSha256: string | null;
  expectedAfterSha256: string;
  expectedSizeBytes: number;
  targets?: MutationTargetExpectation[];
}

export interface FileBaselineSnapshot {
  existedBefore: boolean;
  beforeSha256: string | null;
}

export interface ToolExecutionContext {
  projectId: string;
  sessionId: string;
  taskId: string;
  operationId: string;
  sandbox: FilesystemSandbox;
  taskStore: TaskStore;
  maxOutputChars?: number;
  timeoutOverrideMs?: number;
  abortSignal?: AbortSignal;
  expectedFileBaselines?: Record<string, FileBaselineSnapshot>;
  recordMutationExpectation?: (expectation: MutationExpectation) => void;
  recordCommandInfo?: (info: {
    command: string;
    args: string[];
    resolvedExecutablePath: string;
    cwd: string;
  }) => void;
  onProcessSpawned?: (pid: number) => void;
  markMutationStarted?: () => void;
  markMutationCommitted?: () => void;
  markRollbackSucceeded?: () => void;
  onFileModified?: (info: {
    relativePath: string;
    action: 'created' | 'modified';
    existedBefore: boolean;
    beforeSha256: string | null;
    afterSha256: string;
  }) => void;
}

export interface PackageScriptPreview {
  name: string;
  phase: 'pre' | 'main' | 'post';
  command: string;
}

export interface CommandPreviewMetadata {
  command: string;
  args: string[];
  resolvedExecutablePath: string;
  resolvedEntryScriptPath?: string;
  resolvedShimPath?: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  packageScripts?: PackageScriptPreview[];
  packageScriptNote?: string;
  isWindowsScriptShim?: boolean;
}

export interface FileDiffPresentation {
  path: string;
  format: 'unified' | 'new_file' | 'summary' | 'unavailable';
  isFullDiff: boolean;
  redacted: boolean;
  truncated: boolean;
  originalBytes: number;
  displayedBytes: number;
  beforeBytes: number;
  afterBytes: number;
  reason?: string;
  diffText: string;
}

export interface DiffPresentationMetadata {
  format: 'unified' | 'new_file' | 'summary' | 'command' | 'unavailable';
  isFullDiff: boolean;
  redacted: boolean;
  truncated: boolean;
  originalBytes: number;
  displayedBytes: number;
  beforeBytes: number;
  afterBytes: number;
  reason?: string;
  fileDiffs?: FileDiffPresentation[];
  commandPreview?: CommandPreviewMetadata;
}

export interface ToolActionDescription {
  targetFile?: string;
  intendedAction: string;
  proposedChanges?: string;
  diffMetadata?: DiffPresentationMetadata;
  baselineHashes?: Record<string, FileBaselineSnapshot>;
}

export interface RegisteredTool<TArgs = Record<string, any>> {
  name: string;
  description: string;
  parameters: ToolDefinition['parameters'];
  permissionLevel: ToolPermissionOperation;
  isMutating?: boolean;
  resolvePermissionLevel?: (args: TArgs, ctx: ToolExecutionContext) => ToolPermissionOperation;
  timeoutMs: number;
  abortDrainGraceMs?: number;
  maxOutputChars: number;
  validateArgs: (rawArgs: Record<string, any>) => TArgs;
  describeAction?: (args: TArgs, ctx: ToolExecutionContext) => ToolActionDescription;
  execute: (args: TArgs, ctx: ToolExecutionContext) => Promise<unknown>;
}

export type ToolFailureKind =
  | 'unknown_tool'
  | 'validation_error'
  | 'sandbox_error'
  | 'timeout'
  | 'cancelled'
  | 'outcome_unknown'
  | 'execution_error';

export type ToolOutcomeStatus =
  | 'succeeded'
  | 'failed'
  | 'cancelled_before_execution'
  | 'timed_out_cancelled'
  | 'outcome_unknown';

export interface ToolExecutionOutcome {
  ok: boolean;
  toolName: string;
  outcomeStatus: ToolOutcomeStatus;
  sideEffectsPossible: boolean;
  confirmedCancelled: boolean;
  mutationStarted?: boolean;
  mutationCommitted?: boolean;
  mutationExpectation?: MutationExpectation;
  outputText: string;
  truncated: boolean;
  durationMs: number;
  errorType?: ToolFailureKind;
  errorMessage?: string;
}

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolValidationError';
  }
}

export class ToolAbortedError extends Error {
  public readonly beforeSideEffects: boolean;

  constructor(message: string = 'Tool execution aborted.', beforeSideEffects: boolean = true) {
    super(message);
    this.name = 'ToolAbortedError';
    this.beforeSideEffects = beforeSideEffects;
  }
}

export function throwIfToolAborted(
  signal?: AbortSignal,
  beforeSideEffects: boolean = true
): void {
  if (signal?.aborted) {
    const reason =
      signal.reason instanceof Error
        ? signal.reason.message
        : typeof signal.reason === 'string' && signal.reason.trim()
          ? signal.reason
          : 'Tool execution aborted by cancellation signal.';
    throw new ToolAbortedError(reason, beforeSideEffects);
  }
}

export function normalizeToolArgumentsObject(rawArgs: unknown): Record<string, any> {
  let parsed = rawArgs;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ToolValidationError('Malformed JSON in tool arguments.');
    }
  }
  if (parsed === undefined || parsed === null) {
    return {};
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ToolValidationError('Tool arguments must be a JSON object.');
  }
  return parsed as Record<string, any>;
}

/**
 * Strictly parses persisted JSON object strings for internal execution/reconciliation.
 * Fails closed on null, empty, malformed JSON, arrays, or primitives instead of falling back to {}.
 */
export function parseStoredJsonObject(raw: unknown, contextLabel: string): Record<string, any> {
  if (raw !== null && raw !== undefined && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, any>;
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ToolValidationError(`Missing or empty stored JSON object for ${contextLabel}.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new ToolValidationError(
      `Corrupt stored JSON for ${contextLabel}: ${err?.message || 'invalid JSON'}.`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ToolValidationError(`Stored JSON for ${contextLabel} must be a JSON object.`);
  }
  return parsed as Record<string, any>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool<any>>();

  public register<TArgs>(tool: RegisteredTool<TArgs>): void {
    if (!tool.name || !tool.name.trim()) {
      throw new Error('Tool name is required.');
    }
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool '${tool.name}' is already registered.`);
    }
    this.tools.set(tool.name, tool);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public get(name: string): RegisteredTool<any> | undefined {
    return this.tools.get(name);
  }

  public listTools(): RegisteredTool<any>[] {
    return Array.from(this.tools.values());
  }

  public getToolDefinitions(): ToolDefinition[] {
    return this.listTools().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  public validateAndInspect(
    name: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext
  ): {
    tool: RegisteredTool<any>;
    args: Record<string, any>;
    permissionOperation: ToolPermissionOperation;
    actionDescription: ToolActionDescription;
  } {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolValidationError(`Unknown tool '${name}'.`);
    }

    const parsedObj = normalizeToolArgumentsObject(rawArgs);
    const validatedArgs = tool.validateArgs(parsedObj);
    const permissionOperation = tool.resolvePermissionLevel
      ? tool.resolvePermissionLevel(validatedArgs, ctx)
      : tool.permissionLevel;
    const actionDescription = tool.describeAction
      ? tool.describeAction(validatedArgs, ctx)
      : {
          intendedAction: `${tool.name} (${permissionOperation})`,
        };

    return {
      tool,
      args: validatedArgs,
      permissionOperation,
      actionDescription,
    };
  }

  public async executeTool(
    name: string,
    rawArgs: unknown,
    ctx: ToolExecutionContext
  ): Promise<ToolExecutionOutcome> {
    const startedAt = Date.now();
    const tool = this.tools.get(name);
    if (!tool) {
      const msg = `Unknown tool '${name}'. Registered tools: ${this.listTools()
        .map((t) => t.name)
        .join(', ')}`;
      return {
        ok: false,
        toolName: name,
        outcomeStatus: 'failed',
        sideEffectsPossible: false,
        confirmedCancelled: false,
        outputText: JSON.stringify({ error: msg, errorType: 'unknown_tool' }),
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorType: 'unknown_tool',
        errorMessage: msg,
      };
    }

    let validatedArgs: Record<string, any>;
    try {
      const parsedObj = normalizeToolArgumentsObject(rawArgs);
      validatedArgs = tool.validateArgs(parsedObj);
    } catch (err: any) {
      const msg = redactSecrets(err?.message || 'Invalid tool arguments.');
      return {
        ok: false,
        toolName: name,
        outcomeStatus: 'failed',
        sideEffectsPossible: false,
        confirmedCancelled: false,
        outputText: JSON.stringify({ error: msg, errorType: 'validation_error' }),
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorType: 'validation_error',
        errorMessage: msg,
      };
    }

    // Check cancellation BEFORE starting tool execution
    if (ctx.abortSignal?.aborted) {
      const msg = redactSecrets(
        ctx.abortSignal.reason instanceof Error
          ? ctx.abortSignal.reason.message
          : typeof ctx.abortSignal.reason === 'string' && ctx.abortSignal.reason.trim()
            ? ctx.abortSignal.reason
            : `Tool '${name}' cancelled before execution.`
      );
      return {
        ok: false,
        toolName: name,
        outcomeStatus: 'cancelled_before_execution',
        sideEffectsPossible: false,
        confirmedCancelled: true,
        outputText: JSON.stringify({
          error: msg,
          errorType: 'cancelled',
          outcomeStatus: 'cancelled_before_execution',
          sideEffectsPossible: false,
          confirmedCancelled: true,
        }),
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorType: 'cancelled',
        errorMessage: msg,
      };
    }

    const effectiveTimeoutMs = Math.max(10, ctx.timeoutOverrideMs ?? tool.timeoutMs);
    const effectiveMaxOutput = Math.max(
      100,
      Math.min(tool.maxOutputChars, ctx.maxOutputChars ?? tool.maxOutputChars)
    );
    const isMutating =
      tool.isMutating ?? (tool.permissionLevel === 'create' || tool.permissionLevel === 'modify');

    const controller = new AbortController();
    let timedOut = false;
    let hardTimedOut = false;
    let mutationStarted = false;
    let mutationCommitted = false;
    let rollbackSucceeded = false;
    let mutationExpectation: MutationExpectation | undefined;

    const parentSignal = ctx.abortSignal;
    const onParentAbort = () => {
      if (!controller.signal.aborted) {
        const rawReason = parentSignal?.reason;
        const wrapped =
          rawReason instanceof ToolAbortedError
            ? rawReason
            : new ToolAbortedError(
                rawReason instanceof Error
                  ? rawReason.message
                  : typeof rawReason === 'string' && rawReason.trim()
                    ? rawReason
                    : 'Tool execution cancelled.',
                !mutationStarted
              );
        controller.abort(wrapped);
      }
    };
    if (parentSignal) {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    const execCtx: ToolExecutionContext = {
      ...ctx,
      abortSignal: controller.signal,
      recordMutationExpectation: (exp) => {
        mutationExpectation = exp;
        ctx.recordMutationExpectation?.(exp);
      },
      markMutationStarted: () => {
        mutationStarted = true;
        ctx.markMutationStarted?.();
      },
      markMutationCommitted: () => {
        mutationCommitted = true;
        ctx.markMutationCommitted?.();
      },
      markRollbackSucceeded: () => {
        rollbackSucceeded = true;
        ctx.markRollbackSucceeded?.();
      },
    };

    let timeoutTimer: NodeJS.Timeout | undefined;
    let hardEscapeTimer: NodeJS.Timeout | undefined;

    try {
      const abortDrainGraceMs = Math.max(25, tool.abortDrainGraceMs ?? 25);
      const executionPromise = Promise.resolve().then(() => tool.execute(validatedArgs, execCtx));
      // Prevent UnhandledPromiseRejection if deadlinePromise settles first and an uncooperative tool throws later
      executionPromise.catch(() => undefined);

      const deadlinePromise = new Promise<never>((_, reject) => {
        timeoutTimer = setTimeout(() => {
          timedOut = true;
          const timeoutErr = new ToolAbortedError(
            `Tool '${name}' timed out after ${effectiveTimeoutMs}ms.`,
            !mutationStarted
          );
          controller.abort(timeoutErr);

          // Allow a brief grace window for cooperative AbortSignal handling before forcing outcome resolution
          hardEscapeTimer = setTimeout(() => {
            hardTimedOut = true;
            reject(new Error(`Tool '${name}' timed out after ${effectiveTimeoutMs}ms without cooperative abort.`));
          }, abortDrainGraceMs);
        }, effectiveTimeoutMs);
      });

      const rawResult = await Promise.race([executionPromise, deadlinePromise]);
      const serialized = typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult);
      const truncated = serialized.length > effectiveMaxOutput;
      const outputText = truncated
        ? serialized.slice(0, effectiveMaxOutput) +
          `\n...[truncated ${serialized.length - effectiveMaxOutput} chars]`
        : serialized;

      return {
        ok: true,
        toolName: name,
        outcomeStatus: 'succeeded',
        sideEffectsPossible: isMutating,
        confirmedCancelled: false,
        mutationStarted,
        mutationCommitted,
        mutationExpectation,
        outputText,
        truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (err: any) {
      const msg = redactSecrets(err?.message || 'Tool execution failed.');
      const isCleanPreMutationAbort =
        !mutationStarted &&
        !hardTimedOut &&
        ((err instanceof ToolAbortedError && err.beforeSideEffects) ||
          (Boolean(parentSignal?.aborted) && !timedOut));

      // Case 1: Clean cooperative abort BEFORE any mutation started
      if (isCleanPreMutationAbort && !timedOut) {
        return {
          ok: false,
          toolName: name,
          outcomeStatus: 'cancelled_before_execution',
          sideEffectsPossible: false,
          confirmedCancelled: true,
          mutationStarted: false,
          mutationCommitted: false,
          mutationExpectation,
          outputText: JSON.stringify({
            error: msg,
            errorType: 'cancelled',
            outcomeStatus: 'cancelled_before_execution',
            sideEffectsPossible: false,
            confirmedCancelled: true,
          }),
          truncated: false,
          durationMs: Date.now() - startedAt,
          errorType: 'cancelled',
          errorMessage: msg,
        };
      }

      // Case 2: Timeout occurred AND tool cooperatively confirmed abort before any mutation
      if (timedOut && isCleanPreMutationAbort) {
        return {
          ok: false,
          toolName: name,
          outcomeStatus: 'timed_out_cancelled',
          sideEffectsPossible: false,
          confirmedCancelled: true,
          mutationStarted: false,
          mutationCommitted: false,
          mutationExpectation,
          outputText: JSON.stringify({
            error: msg,
            errorType: 'timeout',
            outcomeStatus: 'timed_out_cancelled',
            sideEffectsPossible: false,
            confirmedCancelled: true,
          }),
          truncated: false,
          durationMs: Date.now() - startedAt,
          errorType: 'timeout',
          errorMessage: msg,
        };
      }

      // Case 3: Timeout or error AFTER mutation started (unless rollback verified complete) OR unconfirmed mutating hang
      if (
        (mutationStarted && !mutationCommitted && !rollbackSucceeded) ||
        (timedOut && isMutating && !isCleanPreMutationAbort && !rollbackSucceeded)
      ) {
        const unknownMsg = mutationCommitted
          ? `${msg} Mutation committed before timeout; verification/reconciliation required before resuming.`
          : `${msg} Side effects on workspace cannot be ruled out; outcome marked unknown.`;
        return {
          ok: false,
          toolName: name,
          outcomeStatus: 'outcome_unknown',
          sideEffectsPossible: true,
          confirmedCancelled: false,
          mutationStarted,
          mutationCommitted,
          mutationExpectation,
          outputText: JSON.stringify({
            error: unknownMsg,
            errorType: 'outcome_unknown',
            outcomeStatus: 'outcome_unknown',
            sideEffectsPossible: true,
            confirmedCancelled: false,
            mutationStarted,
            mutationCommitted,
          }),
          truncated: false,
          durationMs: Date.now() - startedAt,
          errorType: 'outcome_unknown',
          errorMessage: unknownMsg,
        };
      }

      // Case 4: Non-mutating timeout where underlying promise hung without cooperative abort
      if (timedOut) {
        return {
          ok: false,
          toolName: name,
          outcomeStatus: 'failed',
          sideEffectsPossible: false,
          confirmedCancelled: false,
          mutationStarted: false,
          mutationCommitted: false,
          outputText: JSON.stringify({
            error: msg,
            errorType: 'timeout',
            outcomeStatus: 'failed',
            sideEffectsPossible: false,
            confirmedCancelled: false,
          }),
          truncated: false,
          durationMs: Date.now() - startedAt,
          errorType: 'timeout',
          errorMessage: msg,
        };
      }

      // Case 5: Ordinary deterministic failure without side effects
      let errorType: ToolFailureKind = 'execution_error';
      if (err instanceof SandboxError) {
        errorType = 'sandbox_error';
      } else if (err instanceof ToolValidationError) {
        errorType = 'validation_error';
      }

      return {
        ok: false,
        toolName: name,
        outcomeStatus: 'failed',
        sideEffectsPossible: mutationStarted && !mutationCommitted && !rollbackSucceeded,
        confirmedCancelled: false,
        mutationStarted,
        mutationCommitted,
        mutationExpectation,
        outputText: JSON.stringify({ error: msg, errorType, outcomeStatus: 'failed' }),
        truncated: false,
        durationMs: Date.now() - startedAt,
        errorType,
        errorMessage: msg,
      };
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (hardEscapeTimer) clearTimeout(hardEscapeTimer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }
}
