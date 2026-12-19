import crypto from 'crypto';
import path from 'path';
import { SandboxError } from '../sandbox.js';
import {
  ToolValidationError,
  throwIfToolAborted,
  type FileBaselineSnapshot,
  type FileDiffPresentation,
  type RegisteredTool,
  type ToolExecutionContext,
} from './toolRegistry.js';

export const MAX_MULTI_EDIT_FILES = 20;
export const MAX_MULTI_EDIT_TOTAL_BYTES = 4 * 1024 * 1024; // 4 MiB total

export interface MultiEditEntry {
  op: 'create' | 'overwrite' | 'edit';
  path: string;
  content?: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
}

interface MultiEditArgs {
  edits: MultiEditEntry[];
}

interface PreparedMultiEdit {
  entry: MultiEditEntry;
  normalizedKey: string;
  existedBefore: boolean;
  beforeContent: string | null;
  beforeSha256: string | null;
  afterContent: string;
  afterSha256: string;
  afterBytes: number;
  replacementsApplied: number;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizePathKey(p: string): string {
  const cleaned = p.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function requireNonEmptyString(val: unknown, label: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new ToolValidationError(`Field '${label}' must be a non-empty string.`);
  }
  return val;
}

function validateMultiEditArgs(raw: Record<string, any>): MultiEditArgs {
  if (!Array.isArray(raw.edits) || raw.edits.length === 0) {
    throw new ToolValidationError("Field 'edits' must be a non-empty array.");
  }
  if (raw.edits.length > MAX_MULTI_EDIT_FILES) {
    throw new ToolValidationError(
      `apply_multi_edit supports at most ${MAX_MULTI_EDIT_FILES} files per batch (received ${raw.edits.length}).`
    );
  }

  const seenPaths = new Set<string>();
  const edits: MultiEditEntry[] = [];
  let totalBytes = 0;

  for (let i = 0; i < raw.edits.length; i++) {
    const item = raw.edits[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ToolValidationError(`edits[${i}] must be an object.`);
    }
    const op = item.op;
    if (op !== 'create' && op !== 'overwrite' && op !== 'edit') {
      throw new ToolValidationError(`edits[${i}].op must be 'create', 'overwrite', or 'edit'.`);
    }
    const filePath = requireNonEmptyString(item.path, `edits[${i}].path`);
    const key = normalizePathKey(filePath);
    if (seenPaths.has(key)) {
      throw new ToolValidationError(
        `Duplicate target path '${filePath}' detected in apply_multi_edit batch; each file may appear only once.`
      );
    }
    seenPaths.add(key);

    if (op === 'create' || op === 'overwrite') {
      if (typeof item.content !== 'string') {
        throw new ToolValidationError(`edits[${i}].content must be a string for op='${op}'.`);
      }
      totalBytes += Buffer.byteLength(item.content, 'utf8');
      edits.push({ op, path: filePath, content: item.content });
    } else {
      const oldText = requireNonEmptyString(item.oldText, `edits[${i}].oldText`);
      if (typeof item.newText !== 'string') {
        throw new ToolValidationError(`edits[${i}].newText must be a string for op='edit'.`);
      }
      if (item.replaceAll !== undefined && typeof item.replaceAll !== 'boolean') {
        throw new ToolValidationError(`edits[${i}].replaceAll must be a boolean.`);
      }
      totalBytes += Buffer.byteLength(item.newText, 'utf8');
      edits.push({
        op,
        path: filePath,
        oldText,
        newText: item.newText,
        replaceAll: Boolean(item.replaceAll),
      });
    }
  }

  if (totalBytes > MAX_MULTI_EDIT_TOTAL_BYTES) {
    throw new ToolValidationError(
      `apply_multi_edit payload (${totalBytes} bytes) exceeds maximum batch limit (${MAX_MULTI_EDIT_TOTAL_BYTES} bytes).`
    );
  }

  return { edits };
}

function resolveBaselineEntry(
  baselines: Record<string, FileBaselineSnapshot> | undefined,
  filePath: string
): FileBaselineSnapshot | undefined {
  if (!baselines) return undefined;
  const key = normalizePathKey(filePath);
  if (Object.prototype.hasOwnProperty.call(baselines, filePath)) return baselines[filePath];
  if (Object.prototype.hasOwnProperty.call(baselines, key)) return baselines[key];
  for (const [k, v] of Object.entries(baselines)) {
    if (normalizePathKey(k) === key) return v;
  }
  return undefined;
}

function inspectAndPrepareBatch(
  args: MultiEditArgs,
  ctx: ToolExecutionContext
): PreparedMultiEdit[] {
  const prepared: PreparedMultiEdit[] = [];
  const seenResolved = new Set<string>();

  for (let i = 0; i < args.edits.length; i++) {
    const entry = args.edits[i];
    // Validate sandbox containment (blocks traversal, symlinks/junctions escaping root, NUL, reserved DOS names)
    const safePath = ctx.sandbox.sanitizePath(entry.path);
    const resolvedKey =
      process.platform === 'win32'
        ? path.resolve(safePath).toLowerCase()
        : path.resolve(safePath);
    if (seenResolved.has(resolvedKey)) {
      throw new ToolValidationError(
        `Duplicate resolved target path '${entry.path}' detected in apply_multi_edit batch.`
      );
    }
    seenResolved.add(resolvedKey);

    const info = ctx.sandbox.inspectFile(entry.path);
    if (info.exists && !info.isFile) {
      throw new SandboxError(`Target path exists and is not a regular file: ${entry.path}`);
    }

    const beforeContent = info.exists ? ctx.sandbox.readFile(entry.path) : null;
    const beforeSha256 = beforeContent !== null ? sha256(beforeContent) : null;

    // Enforce approval-time baseline hash check if this execution came from an approval request
    const baseline = resolveBaselineEntry(ctx.expectedFileBaselines, entry.path);
    if (baseline) {
      if (baseline.existedBefore !== info.exists || baseline.beforeSha256 !== beforeSha256) {
        throw new Error(
          `Conflict detected for '${entry.path}': file changed after approval (baseline existed=${baseline.existedBefore}, hash=${baseline.beforeSha256 ?? 'none'}; current existed=${info.exists}, hash=${beforeSha256 ?? 'none'}). Refusing to overwrite.`
        );
      }
    }

    let afterContent: string;
    let replacementsApplied = 0;

    if (entry.op === 'create') {
      if (info.exists) {
        throw new ToolValidationError(
          `Cannot create '${entry.path}': file already exists. Use op='overwrite' or op='edit'.`
        );
      }
      afterContent = entry.content ?? '';
    } else if (entry.op === 'overwrite') {
      afterContent = entry.content ?? '';
    } else {
      if (!info.exists || beforeContent === null) {
        throw new ToolValidationError(`Cannot edit non-existent file '${entry.path}'.`);
      }
      const oldText = entry.oldText!;
      const newText = entry.newText!;
      const parts = beforeContent.split(oldText);
      const matchCount = parts.length - 1;
      if (matchCount === 0) {
        throw new ToolValidationError(
          `Target text oldText was not found in '${entry.path}'. Read the file first to verify exact text.`
        );
      }
      if (!entry.replaceAll && matchCount > 1) {
        throw new ToolValidationError(
          `Found ${matchCount} occurrences of oldText in '${entry.path}' without replaceAll=true.`
        );
      }
      afterContent = entry.replaceAll
        ? parts.join(newText)
        : beforeContent.replace(oldText, () => newText);
      replacementsApplied = entry.replaceAll ? matchCount : 1;
    }

    prepared.push({
      entry,
      normalizedKey: normalizePathKey(entry.path),
      existedBefore: info.exists,
      beforeContent,
      beforeSha256,
      afterContent,
      afterSha256: sha256(afterContent),
      afterBytes: Buffer.byteLength(afterContent, 'utf8'),
      replacementsApplied,
    });
  }

  return prepared;
}

export function createMultiEditTool(
  createUnifiedDiff: (
    filePath: string,
    beforeText: string,
    afterText: string,
    options?: { isNewFile?: boolean; contextLines?: number }
  ) => {
    diffText: string;
    diffMetadata: {
      format: 'unified' | 'new_file' | 'summary' | 'command' | 'unavailable';
      isFullDiff: boolean;
      redacted: boolean;
      truncated: boolean;
      originalBytes: number;
      displayedBytes: number;
      beforeBytes: number;
      afterBytes: number;
      reason?: string;
    };
  }
): RegisteredTool<MultiEditArgs> {
  return {
    name: 'apply_multi_edit',
    description:
      'Atomically validates and applies a batch of file creates, overwrites, and targeted edits under a single approval with pre-write hash checks and reverse-order rollback on failure.',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          description: `Ordered array of up to ${MAX_MULTI_EDIT_FILES} file changes.`,
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['create', 'overwrite', 'edit'] },
              path: { type: 'string', description: 'Relative path inside the workspace.' },
              content: { type: 'string', description: 'Full file content for create/overwrite.' },
              oldText: { type: 'string', description: 'Exact text to replace for edit.' },
              newText: { type: 'string', description: 'Replacement text for edit.' },
              replaceAll: { type: 'boolean', description: 'Replace all matches for edit (default false).' },
            },
            required: ['op', 'path'],
          },
        },
      },
      required: ['edits'],
    },
    permissionLevel: 'modify',
    isMutating: true,
    timeoutMs: 20_000,
    maxOutputChars: 12_000,
    validateArgs: validateMultiEditArgs,
    describeAction(args, ctx) {
      const fileDiffs: FileDiffPresentation[] = [];
      const combinedParts: string[] = [];
      const baselineHashes: Record<string, FileBaselineSnapshot> = {};
      let totalBeforeBytes = 0;
      let totalAfterBytes = 0;
      let allFull = true;
      const incompleteReasons: string[] = [];

      for (const entry of args.edits) {
        const key = normalizePathKey(entry.path);
        let info;
        try {
          info = ctx.sandbox.inspectFile(entry.path);
        } catch (err: any) {
          const reason = `Cannot inspect '${entry.path}': ${err?.message || 'sandbox error'}`;
          allFull = false;
          incompleteReasons.push(`${entry.path}: ${reason}`);
          const text = `[Full diff unavailable: ${reason}]`;
          fileDiffs.push({
            path: entry.path,
            format: 'unavailable',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: 0,
            displayedBytes: Buffer.byteLength(text, 'utf8'),
            beforeBytes: 0,
            afterBytes: 0,
            reason,
            diffText: text,
          });
          combinedParts.push(`=== ${entry.path} ===\n${text}`);
          continue;
        }

        if (info.exists && !info.isFile) {
          const reason = `Target '${entry.path}' exists and is not a regular file.`;
          allFull = false;
          incompleteReasons.push(`${entry.path}: ${reason}`);
          const text = `[Full diff unavailable: ${reason}]`;
          fileDiffs.push({
            path: entry.path,
            format: 'unavailable',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: 0,
            displayedBytes: Buffer.byteLength(text, 'utf8'),
            beforeBytes: 0,
            afterBytes: 0,
            reason,
            diffText: text,
          });
          combinedParts.push(`=== ${entry.path} ===\n${text}`);
          continue;
        }

        let beforeContent = '';
        let beforeHash: string | null = null;
        if (info.exists) {
          try {
            beforeContent = ctx.sandbox.readFile(entry.path);
            beforeHash = sha256(beforeContent);
          } catch (err: any) {
            const reason = `Cannot read existing file '${entry.path}': ${err?.message || 'read error'}`;
            allFull = false;
            incompleteReasons.push(`${entry.path}: ${reason}`);
            const text = `[Full diff unavailable: ${reason}]`;
            fileDiffs.push({
              path: entry.path,
              format: 'unavailable',
              isFullDiff: false,
              redacted: false,
              truncated: false,
              originalBytes: 0,
              displayedBytes: Buffer.byteLength(text, 'utf8'),
              beforeBytes: info.size,
              afterBytes: 0,
              reason,
              diffText: text,
            });
            combinedParts.push(`=== ${entry.path} ===\n${text}`);
            continue;
          }
        }

        baselineHashes[key] = {
          existedBefore: info.exists,
          beforeSha256: beforeHash,
        };

        let afterContent: string;
        if (entry.op === 'create' && info.exists) {
          const reason = `Cannot create '${entry.path}': file already exists.`;
          allFull = false;
          incompleteReasons.push(`${entry.path}: ${reason}`);
          const text = `[Full diff unavailable: ${reason}]`;
          fileDiffs.push({
            path: entry.path,
            format: 'unavailable',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: 0,
            displayedBytes: Buffer.byteLength(text, 'utf8'),
            beforeBytes: Buffer.byteLength(beforeContent, 'utf8'),
            afterBytes: Buffer.byteLength(entry.content ?? '', 'utf8'),
            reason,
            diffText: text,
          });
          combinedParts.push(`=== ${entry.path} ===\n${text}`);
          continue;
        } else if (entry.op === 'create' || entry.op === 'overwrite') {
          afterContent = entry.content ?? '';
        } else {
          if (!info.exists) {
            const reason = `Cannot edit non-existent file '${entry.path}'.`;
            allFull = false;
            incompleteReasons.push(`${entry.path}: ${reason}`);
            const text = `[Full diff unavailable: ${reason}]`;
            fileDiffs.push({
              path: entry.path,
              format: 'unavailable',
              isFullDiff: false,
              redacted: false,
              truncated: false,
              originalBytes: 0,
              displayedBytes: Buffer.byteLength(text, 'utf8'),
              beforeBytes: 0,
              afterBytes: 0,
              reason,
              diffText: text,
            });
            combinedParts.push(`=== ${entry.path} ===\n${text}`);
            continue;
          }
          const parts = beforeContent.split(entry.oldText!);
          const matchCount = parts.length - 1;
          if (matchCount === 0 || (!entry.replaceAll && matchCount > 1)) {
            const reason =
              matchCount === 0
                ? `oldText not found in '${entry.path}'.`
                : `oldText matched ${matchCount} locations in '${entry.path}' without replaceAll=true.`;
            allFull = false;
            incompleteReasons.push(`${entry.path}: ${reason}`);
            const fallback = `--- oldText\n${entry.oldText}\n+++ newText\n${entry.newText}`;
            fileDiffs.push({
              path: entry.path,
              format: 'summary',
              isFullDiff: false,
              redacted: false,
              truncated: false,
              originalBytes: Buffer.byteLength(fallback, 'utf8'),
              displayedBytes: Buffer.byteLength(fallback, 'utf8'),
              beforeBytes: Buffer.byteLength(beforeContent, 'utf8'),
              afterBytes: Buffer.byteLength(beforeContent, 'utf8'),
              reason,
              diffText: fallback,
            });
            combinedParts.push(`=== ${entry.path} ===\n${fallback}`);
            continue;
          }
          afterContent = entry.replaceAll
            ? parts.join(entry.newText!)
            : beforeContent.replace(entry.oldText!, () => entry.newText!);
        }

        const { diffText, diffMetadata } = createUnifiedDiff(
          entry.path,
          info.exists ? beforeContent : '',
          afterContent,
          { isNewFile: !info.exists }
        );
        totalBeforeBytes += diffMetadata.beforeBytes;
        totalAfterBytes += diffMetadata.afterBytes;
        if (!diffMetadata.isFullDiff) allFull = false;
        fileDiffs.push({
          path: entry.path,
          ...diffMetadata,
          format: diffMetadata.format === 'command' ? 'summary' : diffMetadata.format,
          diffText,
        });
        combinedParts.push(diffText);
      }

      const combinedText = combinedParts.join('\n\n');
      const combinedBytes = Buffer.byteLength(combinedText, 'utf8');
      return {
        targetFile: `${args.edits.length} file${args.edits.length === 1 ? '' : 's'}`,
        intendedAction: `Apply multi-file edit batch (${args.edits.length} file${args.edits.length === 1 ? '' : 's'}): ${args.edits.map((e) => e.path).join(', ')}`,
        proposedChanges: combinedText,
        diffMetadata: {
          format: allFull ? 'unified' : 'summary',
          isFullDiff: allFull,
          redacted: false,
          truncated: false,
          originalBytes: combinedBytes,
          displayedBytes: combinedBytes,
          beforeBytes: totalBeforeBytes,
          afterBytes: totalAfterBytes,
          ...(incompleteReasons.length > 0 ? { reason: incompleteReasons.join('; ') } : {}),
          fileDiffs,
        },
        baselineHashes,
      };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      // Phase 1: Full pre-validation of every file before touching disk.
      const prepared = inspectAndPrepareBatch(args, ctx);

      // Persist full per-file expectations before starting any mutation.
      const targets = prepared.map((p) => ({
        targetPath: p.entry.path,
        existedBefore: p.existedBefore,
        beforeSha256: p.beforeSha256,
        expectedAfterSha256: p.afterSha256,
        expectedSizeBytes: p.afterBytes,
      }));
      ctx.recordMutationExpectation?.({
        targetPath: prepared.map((p) => p.entry.path).join(', '),
        existedBefore: prepared[0].existedBefore,
        beforeSha256: prepared[0].beforeSha256,
        expectedAfterSha256: prepared[0].afterSha256,
        expectedSizeBytes: prepared[0].afterBytes,
        targets,
      });
      ctx.markMutationStarted?.();

      const applied: Array<{ item: PreparedMultiEdit; writtenSha256: string }> = [];
      let writeError: Error | null = null;
      let failedPath: string | null = null;

      // Phase 2: Re-check each file's live hash immediately before writing it.
      for (const item of prepared) {
        try {
          throwIfToolAborted(ctx.abortSignal, false);
          const liveInfo = ctx.sandbox.inspectFile(item.entry.path);
          if (liveInfo.exists && !liveInfo.isFile) {
            throw new SandboxError(`Target '${item.entry.path}' is no longer a regular file.`);
          }
          const liveHash = liveInfo.exists
            ? sha256(ctx.sandbox.readFile(item.entry.path))
            : null;
          if (liveInfo.exists !== item.existedBefore || liveHash !== item.beforeSha256) {
            throw new Error(
              `Pre-write hash check failed for '${item.entry.path}': file changed before write (expected existed=${item.existedBefore}, hash=${item.beforeSha256 ?? 'none'}; actual existed=${liveInfo.exists}, hash=${liveHash ?? 'none'}).`
            );
          }

          ctx.sandbox.writeFile(item.entry.path, item.afterContent);
          const verifiedContent = ctx.sandbox.readFile(item.entry.path);
          const writtenSha256 = sha256(verifiedContent);
          if (writtenSha256 !== item.afterSha256) {
            throw new Error(
              `Post-write verification hash mismatch for '${item.entry.path}'.`
            );
          }
          applied.push({ item, writtenSha256 });
        } catch (err: any) {
          writeError = err instanceof Error ? err : new Error(String(err));
          failedPath = item.entry.path;
          break;
        }
      }

      if (writeError) {
        // Phase 3: Reverse-order rollback of already-applied files.
        const rolledBack: string[] = [];
        const rollbackFailures: Array<{ path: string; reason: string }> = [];

        for (let i = applied.length - 1; i >= 0; i--) {
          const { item, writtenSha256 } = applied[i];
          try {
            if (item.existedBefore && item.beforeContent !== null && item.beforeSha256 !== null) {
              const curInfo = ctx.sandbox.inspectFile(item.entry.path);
              if (!curInfo.exists || !curInfo.isFile) {
                throw new Error('Modified file disappeared or is no longer regular before rollback.');
              }
              const curHash = sha256(ctx.sandbox.readFile(item.entry.path));
              if (curHash !== writtenSha256) {
                throw new Error('File changed externally after write; refusing to clobber during rollback.');
              }
              ctx.sandbox.writeFile(item.entry.path, item.beforeContent);
              const restoredHash = sha256(ctx.sandbox.readFile(item.entry.path));
              if (restoredHash !== item.beforeSha256) {
                throw new Error('Restored file hash did not match original beforeSha256.');
              }
              rolledBack.push(item.entry.path);
            } else {
              ctx.sandbox.unlinkCreatedFile(item.entry.path, writtenSha256);
              if (ctx.sandbox.inspectFile(item.entry.path).exists) {
                throw new Error('Created file still exists after rollback unlink.');
              }
              rolledBack.push(item.entry.path);
            }
          } catch (rbErr: any) {
            rollbackFailures.push({
              path: item.entry.path,
              reason: rbErr?.message || 'rollback error',
            });
          }
        }

        if (rollbackFailures.length === 0) {
          // Verified complete rollback — safe to classify as deterministic failure, not outcome_unknown.
          ctx.markRollbackSucceeded?.();
          throw new Error(
            `apply_multi_edit failed on '${failedPath}': ${writeError.message}. Rollback complete (reverted ${rolledBack.length} file(s): ${rolledBack.join(', ') || 'none'}).`
          );
        }

        // Partial/failed rollback -> leave markRollbackSucceeded unset so ToolRegistry marks outcome_unknown.
        throw new Error(
          `apply_multi_edit failed on '${failedPath}': ${writeError.message}. Rollback INCOMPLETE (${rollbackFailures.map((f) => `${f.path}: ${f.reason}`).join('; ')}). Manual reconciliation required.`
        );
      }

      // Record committed file modifications and notify listeners only after the entire batch succeeds.
      for (const { item, writtenSha256 } of applied) {
        const action = item.existedBefore ? 'modified' : 'created';
        ctx.taskStore.recordFileModification({
          projectId: ctx.projectId,
          sessionId: ctx.sessionId,
          taskId: ctx.taskId,
          operationId: ctx.operationId,
          relativePath: item.entry.path,
          action,
          existedBefore: item.existedBefore,
          beforeSha256: item.beforeSha256,
          afterSha256: writtenSha256,
        });
        ctx.onFileModified?.({
          relativePath: item.entry.path,
          action,
          existedBefore: item.existedBefore,
          beforeSha256: item.beforeSha256,
          afterSha256: writtenSha256,
        });
      }
      ctx.markMutationCommitted?.();

      return {
        appliedCount: applied.length,
        files: applied.map(({ item, writtenSha256 }) => ({
          path: item.entry.path,
          op: item.entry.op,
          action: item.existedBefore ? 'modified' : 'created',
          beforeSha256: item.beforeSha256,
          afterSha256: writtenSha256,
          bytesWritten: item.afterBytes,
          ...(item.entry.op === 'edit' ? { replacementsApplied: item.replacementsApplied } : {}),
        })),
      };
    },
  };
}
