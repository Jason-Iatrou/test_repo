import crypto from 'crypto';
import path from 'path';
import { SandboxError, type FilesystemSandbox } from '../sandbox.js';
import { createExecuteCommandTool } from './commandTool.js';
import { createGitInspectionTools } from './gitTools.js';
import { createMultiEditTool } from './multiEditTool.js';
import { createProjectExplorationTools } from './projectTools.js';
import { createRunTestsTool } from './testTool.js';
import {
  ToolRegistry,
  ToolValidationError,
  throwIfToolAborted,
  type DiffPresentationMetadata,
  type ToolExecutionContext,
} from './toolRegistry.js';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ToolValidationError(`Field '${fieldName}' must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ToolValidationError(`Field '${fieldName}' must be a string.`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ToolValidationError(`Field '${fieldName}' must be a positive integer.`);
  }
  return value;
}

function optionalBoolean(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new ToolValidationError(`Field '${fieldName}' must be a boolean.`);
  }
  return value;
}

function summarizeWorkspaceTree(
  sandbox: FilesystemSandbox,
  relDir: string = '.',
  depth: number = 0,
  maxDepth: number = 2,
  maxEntries: number = 60
): Array<{ path: string; isDirectory: boolean; size: number }> {
  if (depth > maxDepth) return [];
  const results: Array<{ path: string; isDirectory: boolean; size: number }> = [];
  const entries = sandbox.listDirectory(relDir);
  const ignored = new Set(['node_modules', '.git', 'dist', '.opencode']);

  for (const entry of entries) {
    if (results.length >= maxEntries) break;
    if (entry.isSymlink) continue;
    const childRel = relDir === '.' ? entry.name : path.posix.join(relDir, entry.name);
    if (entry.isDirectory && ignored.has(entry.name)) {
      results.push({ path: childRel + '/', isDirectory: true, size: 0 });
      continue;
    }
    results.push({
      path: entry.isDirectory ? childRel + '/' : childRel,
      isDirectory: entry.isDirectory,
      size: entry.size,
    });
    if (entry.isDirectory && depth < maxDepth && results.length < maxEntries) {
      try {
        const nested = summarizeWorkspaceTree(
          sandbox,
          childRel,
          depth + 1,
          maxDepth,
          maxEntries - results.length
        );
        results.push(...nested);
      } catch {
        // Ignore unreadable subdirectory during summary walk
      }
    }
  }
  return results;
}

function splitDiffLines(text: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (text.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const trimmed = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: trimmed.length === 0 && !hasTrailingNewline ? [] : trimmed.split('\n'),
    hasTrailingNewline,
  };
}

interface DiffEditOp {
  type: 'equal' | 'delete' | 'insert';
  line: string;
  oldLineNo: number; // 1-based line number for equal/delete
  newLineNo: number; // 1-based line number for equal/insert
  missingNewlineMarker?: boolean;
}

const MAX_LCS_CELLS = 1_000_000;

export function createUnifiedDiff(
  filePath: string,
  beforeText: string,
  afterText: string,
  options: { isNewFile?: boolean; contextLines?: number } = {}
): { diffText: string; diffMetadata: DiffPresentationMetadata } {
  const isNewFile = Boolean(options.isNewFile);
  const contextLines = options.contextLines ?? 3;
  const beforeBytes = isNewFile ? 0 : Buffer.byteLength(beforeText, 'utf8');
  const afterBytes = Buffer.byteLength(afterText, 'utf8');

  const safePath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const oldInfo = isNewFile ? { lines: [], hasTrailingNewline: false } : splitDiffLines(beforeText);
  const newInfo = splitDiffLines(afterText);

  if (isNewFile) {
    const header = [`--- /dev/null`, `+++ b/${safePath}`];
    if (newInfo.lines.length === 0) {
      const diffText = `${header.join('\n')}\n@@ -0,0 +0,0 @@\n(empty file)`;
      const bytes = Buffer.byteLength(diffText, 'utf8');
      return {
        diffText,
        diffMetadata: {
          format: 'new_file',
          isFullDiff: true,
          redacted: false,
          truncated: false,
          originalBytes: bytes,
          displayedBytes: bytes,
          beforeBytes: 0,
          afterBytes: 0,
        },
      };
    }
    const body = newInfo.lines.map((l) => `+${l}`);
    if (!newInfo.hasTrailingNewline) {
      body.push('\\ No newline at end of file');
    }
    const diffText = `${header.join('\n')}\n@@ -0,0 +1,${newInfo.lines.length} @@\n${body.join('\n')}`;
    const bytes = Buffer.byteLength(diffText, 'utf8');
    return {
      diffText,
      diffMetadata: {
        format: 'new_file',
        isFullDiff: true,
        redacted: false,
        truncated: false,
        originalBytes: bytes,
        displayedBytes: bytes,
        beforeBytes: 0,
        afterBytes,
      },
    };
  }

  if (beforeText === afterText) {
    const diffText = `--- a/${safePath}\n+++ b/${safePath}\n(no changes)`;
    const bytes = Buffer.byteLength(diffText, 'utf8');
    return {
      diffText,
      diffMetadata: {
        format: 'unified',
        isFullDiff: true,
        redacted: false,
        truncated: false,
        originalBytes: bytes,
        displayedBytes: bytes,
        beforeBytes,
        afterBytes,
      },
    };
  }

  const oldLines = oldInfo.lines;
  const newLines = newInfo.lines;

  // Trim identical prefix and suffix to keep LCS fast and exact on large files with focused edits
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffEditOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: oldLines[i], oldLineNo: i + 1, newLineNo: i + 1 });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  if (midOld.length * midNew.length <= MAX_LCS_CELLS) {
    const n = midOld.length;
    const m = midNew.length;
    // Uint32Array keeps memory compact for up to 1,000,000 cells (~4 MB)
    const dp = new Uint32Array((n + 1) * (m + 1));
    const width = m + 1;

    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * width + j];
          const right = dp[i * width + (j + 1)];
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: 'equal',
          line: midOld[i],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({
          type: 'delete',
          line: midOld[i],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        i++;
      } else {
        ops.push({
          type: 'insert',
          line: midNew[j],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        j++;
      }
    }
    while (i < n) {
      ops.push({
        type: 'delete',
        line: midOld[i],
        oldLineNo: prefix + i + 1,
        newLineNo: prefix + j + 1,
      });
      i++;
    }
    while (j < m) {
      ops.push({
        type: 'insert',
        line: midNew[j],
        oldLineNo: prefix + i + 1,
        newLineNo: prefix + j + 1,
      });
      j++;
    }
  } else {
    // Conservative exact replacement block: preserves every changed line without quadratic DP allocation
    for (let i = 0; i < midOld.length; i++) {
      ops.push({
        type: 'delete',
        line: midOld[i],
        oldLineNo: prefix + i + 1,
        newLineNo: prefix + 1,
      });
    }
    for (let j = 0; j < midNew.length; j++) {
      ops.push({
        type: 'insert',
        line: midNew[j],
        oldLineNo: prefix + midOld.length + 1,
        newLineNo: prefix + j + 1,
      });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = oldLines.length - suffix + s;
    const newIdx = newLines.length - suffix + s;
    ops.push({
      type: 'equal',
      line: oldLines[oldIdx],
      oldLineNo: oldIdx + 1,
      newLineNo: newIdx + 1,
    });
  }

  // Handle trailing-newline-only difference
  const changedIndices: number[] = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== 'equal') changedIndices.push(k);
  }

  const newlineChanged = oldInfo.hasTrailingNewline !== newInfo.hasTrailingNewline;
  if (changedIndices.length === 0 && newlineChanged && ops.length > 0) {
    const lastIdx = ops.length - 1;
    const lastOp = ops[lastIdx];
    const diffText = [
      `--- a/${safePath}`,
      `+++ b/${safePath}`,
      `@@ -${lastOp.oldLineNo},1 +${lastOp.newLineNo},1 @@`,
      `-${lastOp.line}`,
      ...(!oldInfo.hasTrailingNewline ? ['\\ No newline at end of file'] : []),
      `+${lastOp.line}`,
      ...(!newInfo.hasTrailingNewline ? ['\\ No newline at end of file'] : []),
    ].join('\n');
    const bytes = Buffer.byteLength(diffText, 'utf8');
    return {
      diffText,
      diffMetadata: {
        format: 'unified',
        isFullDiff: true,
        redacted: false,
        truncated: false,
        originalBytes: bytes,
        displayedBytes: bytes,
        beforeBytes,
        afterBytes,
      },
    };
  }

  // Group changed operations into unified hunks with surrounding context lines
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (hunks.length === 0 || start > hunks[hunks.length - 1].end + 1) {
      hunks.push({ start, end });
    } else {
      hunks[hunks.length - 1].end = Math.max(hunks[hunks.length - 1].end, end);
    }
  }

  const outputLines: string[] = [`--- a/${safePath}`, `+++ b/${safePath}`];

  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldCount = slice.filter((o) => o.type !== 'insert').length;
    const newCount = slice.filter((o) => o.type !== 'delete').length;
    const firstOld = slice.find((o) => o.type !== 'insert')?.oldLineNo ?? slice[0]?.oldLineNo ?? 0;
    const firstNew = slice.find((o) => o.type !== 'delete')?.newLineNo ?? slice[0]?.newLineNo ?? 0;
    const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld;
    const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew;

    outputLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.type === 'equal') {
        outputLines.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        outputLines.push(`-${op.line}`);
        if (!oldInfo.hasTrailingNewline && op.oldLineNo === oldLines.length) {
          outputLines.push('\\ No newline at end of file');
        }
      } else {
        outputLines.push(`+${op.line}`);
        if (!newInfo.hasTrailingNewline && op.newLineNo === newLines.length) {
          outputLines.push('\\ No newline at end of file');
        }
      }
    }
  }

  const diffText = outputLines.join('\n');
  const bytes = Buffer.byteLength(diffText, 'utf8');
  return {
    diffText,
    diffMetadata: {
      format: 'unified',
      isFullDiff: true,
      redacted: false,
      truncated: false,
      originalBytes: bytes,
      displayedBytes: bytes,
      beforeBytes,
      afterBytes,
    },
  };
}

export function createDefaultToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  // 1. list_directory
  registry.register<{ path: string }>({
    name: 'list_directory',
    description: 'Lists files and directories within the authorized project workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside the workspace (defaults to ".").',
        },
      },
    },
    permissionLevel: 'read',
    timeoutMs: 5_000,
    maxOutputChars: 10_000,
    validateArgs(raw) {
      const target = optionalString(raw.path, 'path');
      return { path: target && target.trim() ? target : '.' };
    },
    describeAction(args) {
      return {
        targetFile: args.path,
        intendedAction: `List directory '${args.path}'`,
      };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const entries = ctx.sandbox.listDirectory(args.path);
      return { path: args.path, entries };
    },
  });

  // 2. read_file
  registry.register<{ path: string; startLine?: number; endLine?: number }>({
    name: 'read_file',
    description: 'Reads the contents of an authorized file in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file.' },
        startLine: { type: 'integer', description: 'Optional 1-indexed start line.' },
        endLine: { type: 'integer', description: 'Optional 1-indexed end line.' },
      },
      required: ['path'],
    },
    permissionLevel: 'read',
    timeoutMs: 5_000,
    maxOutputChars: 16_000,
    validateArgs(raw) {
      const filePath = requireNonEmptyString(raw.path, 'path');
      const startLine = optionalPositiveInt(raw.startLine, 'startLine');
      const endLine = optionalPositiveInt(raw.endLine, 'endLine');
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        throw new ToolValidationError('endLine must be greater than or equal to startLine.');
      }
      return { path: filePath, startLine, endLine };
    },
    describeAction(args) {
      return {
        targetFile: args.path,
        intendedAction: `Read file '${args.path}'`,
      };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const content = ctx.sandbox.readFile(args.path);
      const lines = content.split(/\r?\n/);
      if (args.startLine !== undefined || args.endLine !== undefined) {
        const start = (args.startLine ?? 1) - 1;
        const end = args.endLine ?? lines.length;
        const sliced = lines.slice(start, end).join('\n');
        return {
          path: args.path,
          totalLines: lines.length,
          startLine: start + 1,
          endLine: Math.min(end, lines.length),
          content: sliced,
          sha256: sha256(content),
        };
      }
      return {
        path: args.path,
        totalLines: lines.length,
        sizeBytes: Buffer.byteLength(content, 'utf8'),
        sha256: sha256(content),
        content,
      };
    },
  });

  // 3. search_files
  registry.register<{
    query: string;
    path: string;
    isRegex: boolean;
    maxResults: number;
  }>({
    name: 'search_files',
    description: 'Searches authorized workspace text files for a matching string or regex pattern.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text or regex pattern.' },
        path: { type: 'string', description: 'Relative starting directory (defaults to ".").' },
        isRegex: { type: 'boolean', description: 'Interpret query as RegExp (default false).' },
        maxResults: { type: 'integer', description: 'Max matching lines to return (default 50).' },
      },
      required: ['query'],
    },
    permissionLevel: 'search',
    timeoutMs: 10_000,
    maxOutputChars: 12_000,
    validateArgs(raw) {
      const query = requireNonEmptyString(raw.query, 'query');
      const relPath = optionalString(raw.path, 'path');
      const isRegex = optionalBoolean(raw.isRegex, 'isRegex') ?? false;
      const maxResults = Math.min(200, optionalPositiveInt(raw.maxResults, 'maxResults') ?? 50);
      if (isRegex) {
        if (query.length > 200) {
          throw new ToolValidationError('Regex pattern exceeds maximum allowed length of 200 characters.');
        }
        try {
          new RegExp(query);
        } catch {
          throw new ToolValidationError('Invalid regular expression in query.');
        }
      }
      return {
        query,
        path: relPath && relPath.trim() ? relPath : '.',
        isRegex,
        maxResults,
      };
    },
    describeAction(args) {
      return {
        targetFile: args.path,
        intendedAction: `Search files under '${args.path}' for '${args.query}'`,
      };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const matcher = args.isRegex ? new RegExp(args.query, 'i') : null;
      const queryLower = args.query.toLowerCase();
      const matches: Array<{ file: string; line: number; text: string }> = [];
      const ignoredDirs = new Set(['node_modules', '.git', 'dist', '.opencode']);
      const maxScannedFiles = 300;
      const maxSearchFileBytes = 512 * 1024;
      let scannedFiles = 0;

      const walk = (dirRel: string) => {
        throwIfToolAborted(ctx.abortSignal, true);
        if (matches.length >= args.maxResults || scannedFiles >= maxScannedFiles) return;
        const entries = ctx.sandbox.listDirectory(dirRel);
        for (const entry of entries) {
          throwIfToolAborted(ctx.abortSignal, true);
          if (matches.length >= args.maxResults || scannedFiles >= maxScannedFiles) break;
          if (entry.isSymlink) continue;
          const childRel = dirRel === '.' ? entry.name : path.posix.join(dirRel, entry.name);
          if (entry.isDirectory) {
            if (!ignoredDirs.has(entry.name)) {
              walk(childRel);
            }
            continue;
          }
          if (entry.size > maxSearchFileBytes) continue;
          scannedFiles++;
          let content: string;
          try {
            content = ctx.sandbox.readFile(childRel);
          } catch {
            continue;
          }
          if (content.includes('\0')) continue;
          const lines = content.split(/\r?\n/);
          for (let idx = 0; idx < lines.length; idx++) {
            const lineText = lines[idx];
            const hit = matcher
              ? matcher.test(lineText)
              : lineText.toLowerCase().includes(queryLower);
            if (hit) {
              matches.push({
                file: childRel,
                line: idx + 1,
                text: lineText.slice(0, 300),
              });
              if (matches.length >= args.maxResults) break;
            }
          }
        }
      };

      const info = ctx.sandbox.inspectFile(args.path);
      if (!info.exists) {
        throw new SandboxError(`Search path does not exist: ${args.path}`);
      }
      if (info.isFile) {
        scannedFiles = 1;
        const content = ctx.sandbox.readFile(args.path);
        const lines = content.split(/\r?\n/);
        for (let idx = 0; idx < lines.length && matches.length < args.maxResults; idx++) {
          if (idx % 100 === 0) {
            throwIfToolAborted(ctx.abortSignal, true);
          }
          const lineText = lines[idx];
          const hit = matcher
            ? matcher.test(lineText)
            : lineText.toLowerCase().includes(queryLower);
          if (hit) {
            matches.push({ file: args.path, line: idx + 1, text: lineText.slice(0, 300) });
          }
        }
      } else {
        walk(args.path);
      }

      return {
        query: args.query,
        path: args.path,
        scannedFiles,
        matchCount: matches.length,
        matches,
      };
    },
  });

  // 4. write_file
  registry.register<{ path: string; content: string }>({
    name: 'write_file',
    description: 'Creates a new file or overwrites an existing file within the authorized workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside the workspace.' },
        content: { type: 'string', description: 'Complete file content to write.' },
      },
      required: ['path', 'content'],
    },
    permissionLevel: 'create',
    isMutating: true,
    resolvePermissionLevel(args, ctx) {
      try {
        const info = ctx.sandbox.inspectFile(args.path);
        return info.exists ? 'modify' : 'create';
      } catch {
        return 'create';
      }
    },
    timeoutMs: 5_000,
    maxOutputChars: 4_000,
    validateArgs(raw) {
      const filePath = requireNonEmptyString(raw.path, 'path');
      if (typeof raw.content !== 'string') {
        throw new ToolValidationError("Field 'content' must be a string.");
      }
      if (Buffer.byteLength(raw.content, 'utf8') > 2 * 1024 * 1024) {
        throw new ToolValidationError('File write content exceeds maximum limit of 2 MiB.');
      }
      return { path: filePath, content: raw.content };
    },
    describeAction(args, ctx) {
      let info;
      try {
        info = ctx.sandbox.inspectFile(args.path);
      } catch (err: any) {
        const reason = `Target path could not be inspected for diff generation: ${err?.message || 'sandbox error'}`;
        return {
          targetFile: args.path,
          intendedAction: `Write file '${args.path}'`,
          proposedChanges: `[Full diff unavailable: ${reason}]`,
          diffMetadata: {
            format: 'unavailable',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: Buffer.byteLength(args.content, 'utf8'),
            displayedBytes: 0,
            beforeBytes: 0,
            afterBytes: Buffer.byteLength(args.content, 'utf8'),
            reason,
          },
        };
      }

      if (!info.exists) {
        const { diffText, diffMetadata } = createUnifiedDiff(args.path, '', args.content, {
          isNewFile: true,
        });
        return {
          targetFile: args.path,
          intendedAction: `Create new file '${args.path}'`,
          proposedChanges: diffText,
          diffMetadata,
        };
      }

      if (!info.isFile) {
        const reason = `Target path exists and is not a regular file: ${args.path}`;
        return {
          targetFile: args.path,
          intendedAction: `Overwrite existing path '${args.path}'`,
          proposedChanges: `[Full diff unavailable: ${reason}]`,
          diffMetadata: {
            format: 'unavailable',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: 0,
            displayedBytes: 0,
            beforeBytes: 0,
            afterBytes: Buffer.byteLength(args.content, 'utf8'),
            reason,
          },
        };
      }

      try {
        const previous = ctx.sandbox.readFile(args.path);
        const { diffText, diffMetadata } = createUnifiedDiff(args.path, previous, args.content, {
          isNewFile: false,
        });
        return {
          targetFile: args.path,
          intendedAction: `Overwrite existing file '${args.path}'`,
          proposedChanges: diffText,
          diffMetadata,
        };
      } catch (err: any) {
        const reason = `Existing file (${info.size} bytes) could not be read in full for diff generation: ${err?.message || 'read error'}`;
        return {
          targetFile: args.path,
          intendedAction: `Overwrite existing file '${args.path}'`,
          proposedChanges: `[Full diff unavailable: ${reason}]`,
          diffMetadata: {
            format: 'unavailable',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: 0,
            displayedBytes: 0,
            beforeBytes: info.size,
            afterBytes: Buffer.byteLength(args.content, 'utf8'),
            reason,
          },
        };
      }
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const beforeInfo = ctx.sandbox.inspectFile(args.path);
      if (beforeInfo.exists && !beforeInfo.isFile) {
        throw new SandboxError(`Target path exists and is not a regular file: ${args.path}`);
      }
      const beforeContent = beforeInfo.exists ? ctx.sandbox.readFile(args.path) : null;
      const beforeHash = beforeContent !== null ? sha256(beforeContent) : null;

      // Cooperative cancellation gate right before mutation begins
      throwIfToolAborted(ctx.abortSignal, true);
      ctx.recordMutationExpectation?.({
        targetPath: args.path,
        existedBefore: beforeInfo.exists,
        beforeSha256: beforeHash,
        expectedAfterSha256: sha256(args.content),
        expectedSizeBytes: Buffer.byteLength(args.content, 'utf8'),
      });
      ctx.markMutationStarted?.();

      ctx.sandbox.writeFile(args.path, args.content);

      const verified = ctx.sandbox.readFile(args.path);
      const afterHash = sha256(verified);
      const action = beforeInfo.exists ? 'modified' : 'created';

      ctx.taskStore.recordFileModification({
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        taskId: ctx.taskId,
        operationId: ctx.operationId,
        relativePath: args.path,
        action,
        existedBefore: beforeInfo.exists,
        beforeSha256: beforeHash,
        afterSha256: afterHash,
      });
      ctx.markMutationCommitted?.();

      ctx.onFileModified?.({
        relativePath: args.path,
        action,
        existedBefore: beforeInfo.exists,
        beforeSha256: beforeHash,
        afterSha256: afterHash,
      });

      return {
        path: args.path,
        action,
        bytesWritten: Buffer.byteLength(verified, 'utf8'),
        sha256: afterHash,
      };
    },
  });

  // 5. edit_file
  registry.register<{
    path: string;
    oldText: string;
    newText: string;
    replaceAll: boolean;
  }>({
    name: 'edit_file',
    description:
      'Applies a targeted text replacement inside an existing workspace file without discarding unrelated content.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to an existing file.' },
        oldText: { type: 'string', description: 'Exact text segment to replace.' },
        newText: { type: 'string', description: 'Replacement text.' },
        replaceAll: {
          type: 'boolean',
          description: 'Replace all occurrences instead of requiring a single unique match (default false).',
        },
      },
      required: ['path', 'oldText', 'newText'],
    },
    permissionLevel: 'modify',
    isMutating: true,
    timeoutMs: 5_000,
    maxOutputChars: 4_000,
    validateArgs(raw) {
      const filePath = requireNonEmptyString(raw.path, 'path');
      const oldText = requireNonEmptyString(raw.oldText, 'oldText');
      if (typeof raw.newText !== 'string') {
        throw new ToolValidationError("Field 'newText' must be a string.");
      }
      const replaceAll = optionalBoolean(raw.replaceAll, 'replaceAll') ?? false;
      return { path: filePath, oldText, newText: raw.newText, replaceAll };
    },
    describeAction(args, ctx) {
      const fallbackText = `--- oldText\n${args.oldText}\n+++ newText\n${args.newText}`;
      const fallbackBytes = Buffer.byteLength(fallbackText, 'utf8');
      try {
        const info = ctx.sandbox.inspectFile(args.path);
        if (!info.exists || !info.isFile) {
          const reason = `Cannot compute full diff: target file does not exist or is not a regular file.`;
          return {
            targetFile: args.path,
            intendedAction: `Edit existing file '${args.path}'`,
            proposedChanges: fallbackText,
            diffMetadata: {
              format: 'summary',
              isFullDiff: false,
              redacted: false,
              truncated: false,
              originalBytes: fallbackBytes,
              displayedBytes: fallbackBytes,
              beforeBytes: 0,
              afterBytes: 0,
              reason,
            },
          };
        }

        const beforeContent = ctx.sandbox.readFile(args.path);
        const parts = beforeContent.split(args.oldText);
        const matchCount = parts.length - 1;
        if (matchCount === 0) {
          const reason = `Cannot compute full diff: oldText was not found in '${args.path}'.`;
          return {
            targetFile: args.path,
            intendedAction: `Edit existing file '${args.path}'`,
            proposedChanges: fallbackText,
            diffMetadata: {
              format: 'summary',
              isFullDiff: false,
              redacted: false,
              truncated: false,
              originalBytes: fallbackBytes,
              displayedBytes: fallbackBytes,
              beforeBytes: Buffer.byteLength(beforeContent, 'utf8'),
              afterBytes: Buffer.byteLength(beforeContent, 'utf8'),
              reason,
            },
          };
        }
        if (!args.replaceAll && matchCount > 1) {
          const reason = `Cannot compute full diff: oldText matched ${matchCount} locations in '${args.path}' without replaceAll=true.`;
          return {
            targetFile: args.path,
            intendedAction: `Edit existing file '${args.path}'`,
            proposedChanges: fallbackText,
            diffMetadata: {
              format: 'summary',
              isFullDiff: false,
              redacted: false,
              truncated: false,
              originalBytes: fallbackBytes,
              displayedBytes: fallbackBytes,
              beforeBytes: Buffer.byteLength(beforeContent, 'utf8'),
              afterBytes: Buffer.byteLength(beforeContent, 'utf8'),
              reason,
            },
          };
        }

        const updatedContent = args.replaceAll
          ? parts.join(args.newText)
          : beforeContent.replace(args.oldText, () => args.newText);

        const { diffText, diffMetadata } = createUnifiedDiff(
          args.path,
          beforeContent,
          updatedContent,
          { isNewFile: false }
        );
        return {
          targetFile: args.path,
          intendedAction: `Edit existing file '${args.path}'${args.replaceAll && matchCount > 1 ? ` (${matchCount} replacements)` : ''}`,
          proposedChanges: diffText,
          diffMetadata,
        };
      } catch (err: any) {
        const reason = `Existing file could not be read in full for diff generation: ${err?.message || 'read error'}`;
        return {
          targetFile: args.path,
          intendedAction: `Edit existing file '${args.path}'`,
          proposedChanges: fallbackText,
          diffMetadata: {
            format: 'summary',
            isFullDiff: false,
            redacted: false,
            truncated: false,
            originalBytes: fallbackBytes,
            displayedBytes: fallbackBytes,
            beforeBytes: 0,
            afterBytes: 0,
            reason,
          },
        };
      }
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const info = ctx.sandbox.inspectFile(args.path);
      if (!info.exists || !info.isFile) {
        throw new SandboxError(`Cannot edit non-existent or non-regular file: ${args.path}`);
      }

      const beforeContent = ctx.sandbox.readFile(args.path);
      const parts = beforeContent.split(args.oldText);
      const matchCount = parts.length - 1;
      if (matchCount === 0) {
        throw new ToolValidationError(
          `Target text was not found in '${args.path}'. Read the file first to verify exact text.`
        );
      }
      if (!args.replaceAll && matchCount > 1) {
        throw new ToolValidationError(
          `Found ${matchCount} occurrences of oldText in '${args.path}'. Provide more surrounding context or set replaceAll=true.`
        );
      }

      const updatedContent = args.replaceAll
        ? parts.join(args.newText)
        : beforeContent.replace(args.oldText, () => args.newText);

      const beforeHash = sha256(beforeContent);

      // Cooperative cancellation gate right before mutation begins
      throwIfToolAborted(ctx.abortSignal, true);
      ctx.recordMutationExpectation?.({
        targetPath: args.path,
        existedBefore: true,
        beforeSha256: beforeHash,
        expectedAfterSha256: sha256(updatedContent),
        expectedSizeBytes: Buffer.byteLength(updatedContent, 'utf8'),
      });
      ctx.markMutationStarted?.();

      ctx.sandbox.writeFile(args.path, updatedContent);

      const verified = ctx.sandbox.readFile(args.path);
      const afterHash = sha256(verified);

      ctx.taskStore.recordFileModification({
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        taskId: ctx.taskId,
        operationId: ctx.operationId,
        relativePath: args.path,
        action: 'modified',
        existedBefore: true,
        beforeSha256: beforeHash,
        afterSha256: afterHash,
      });
      ctx.markMutationCommitted?.();

      ctx.onFileModified?.({
        relativePath: args.path,
        action: 'modified',
        existedBefore: true,
        beforeSha256: beforeHash,
        afterSha256: afterHash,
      });

      return {
        path: args.path,
        action: 'modified',
        replacementsApplied: args.replaceAll ? matchCount : 1,
        beforeSha256: beforeHash,
        afterSha256: afterHash,
      };
    },
  });

  // 6. get_project_info
  registry.register<{ maxDepth: number }>({
    name: 'get_project_info',
    description: 'Returns project metadata, workspace directory overview, and agent-owned file modification counts.',
    parameters: {
      type: 'object',
      properties: {
        maxDepth: { type: 'integer', description: 'Directory summary depth (1..3, default 2).' },
      },
    },
    permissionLevel: 'inspect',
    timeoutMs: 5_000,
    maxOutputChars: 10_000,
    validateArgs(raw) {
      const depth = optionalPositiveInt(raw.maxDepth, 'maxDepth') ?? 2;
      return { maxDepth: Math.min(3, depth) };
    },
    describeAction() {
      return { intendedAction: 'Inspect project metadata and directory structure' };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const project = ctx.taskStore
        .getDatabase()
        .prepare(`SELECT id, name, root_path, created_at, updated_at FROM projects WHERE id = ?`)
        .get(ctx.projectId) as Record<string, any> | undefined;

      const tree = summarizeWorkspaceTree(ctx.sandbox, '.', 0, args.maxDepth, 60);
      const modifications = ctx.taskStore.getFileModificationsForProject(ctx.projectId);

      return {
        project: project || { id: ctx.projectId },
        directorySummary: tree,
        agentOwnedModificationsCount: modifications.length,
        recentModifiedPaths: Array.from(new Set(modifications.slice(0, 20).map((m) => m.relative_path))),
      };
    },
  });

  // 7. get_execution_history
  registry.register<{ limit: number }>({
    name: 'get_execution_history',
    description: 'Returns recent tasks, tool executions, and file modifications for this session.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Max records per section (default 15).' },
      },
    },
    permissionLevel: 'inspect',
    timeoutMs: 5_000,
    maxOutputChars: 10_000,
    validateArgs(raw) {
      const limit = optionalPositiveInt(raw.limit, 'limit') ?? 15;
      return { limit: Math.min(50, limit) };
    },
    describeAction() {
      return { intendedAction: 'Inspect session task and tool execution history' };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const tasks = ctx.taskStore.listTasksForSession(ctx.sessionId).slice(0, args.limit);
      const tools = ctx.taskStore.getToolExecutionsForTask(ctx.taskId).slice(-args.limit);
      const fileMods = ctx.taskStore.getFileModificationsForTask(ctx.taskId).slice(-args.limit);
      return {
        sessionId: ctx.sessionId,
        currentTaskId: ctx.taskId,
        recentTasks: tasks.map((t) => ({
          id: t.id,
          goal: t.goal,
          state: t.state,
          provider: t.provider,
          model: t.model,
          iterationsUsed: t.iterations_used,
          toolCallsUsed: t.tool_calls_used,
          createdAt: t.created_at,
        })),
        currentTaskToolExecutions: tools.map((te) => ({
          operationId: te.operation_id,
          toolName: te.tool_name,
          status: te.status,
          durationMs: te.duration_ms,
          errorMessage: te.error_message,
        })),
        agentOwnedFileModifications: fileMods.map((fm) => ({
          relativePath: fm.relative_path,
          action: fm.action,
          afterSha256: fm.after_sha256,
        })),
      };
    },
  });

  // Stage 1 (Phase 3): read-only git inspection and project exploration tools
  for (const tool of createGitInspectionTools()) {
    registry.register(tool);
  }
  for (const tool of createProjectExplorationTools()) {
    registry.register(tool);
  }

  // Stage 2 (Phase 3): multi-file atomic edit batch tool
  registry.register(createMultiEditTool(createUnifiedDiff));

  // Stage 3a (Phase 3): single command execution tool (always requires approval)
  registry.register(createExecuteCommandTool());

  // Stage 3b (Phase 3): test execution tool (same approval/env/recovery rules, counts toward cap)
  registry.register(createRunTestsTool());

  return registry;
}
