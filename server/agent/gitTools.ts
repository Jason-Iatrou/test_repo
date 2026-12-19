import fs from 'fs';
import path from 'path';
import { FilesystemSandbox, SandboxError } from '../sandbox.js';
import {
  buildMinimalCommandEnv,
  resolveExecutablePath,
  runBoundedProcess,
} from './processSecurity.js';
import {
  ToolValidationError,
  throwIfToolAborted,
  type RegisteredTool,
  type ToolExecutionContext,
} from './toolRegistry.js';

const MAX_GIT_CONFIG_BYTES = 512 * 1024;
const MAX_GIT_FILE_BYTES = 4 * 1024;
const MAX_GIT_OUTPUT_BYTES = 64 * 1024;
const MAX_ATTRIBUTES_DIRS_SCANNED = 500;
const MAX_ATTRIBUTES_FILES_SCANNED = 100;
const GIT_TIMEOUT_MS = 15_000;

export interface UnsafeGitConfigFinding {
  file: string;
  line: number;
  directive: string;
  reason: string;
}

export interface GitSafetyInspectionResult {
  isGitRepo: boolean;
  repoRoot?: string;
  gitDir?: string;
  commonDir?: string;
  safe: boolean;
  findings: UnsafeGitConfigFinding[];
  error?: string;
}

const REFUSED_CORE_KEYS = new Map<string, string>([
  ['fsmonitor', 'core.fsmonitor can execute arbitrary programs on git status/diff.'],
  ['sshcommand', 'core.sshCommand can execute arbitrary shell commands.'],
  ['pager', 'core.pager can execute arbitrary programs.'],
  ['hookspath', 'core.hooksPath redirects git hooks execution.'],
  ['editor', 'core.editor can execute arbitrary programs.'],
  ['gitproxy', 'core.gitProxy can execute arbitrary programs.'],
  ['askpass', 'core.askPass can execute arbitrary programs.'],
  ['attributesfile', 'core.attributesFile can load external attributes with executable filters.'],
]);

const REFUSED_DIFF_KEYS = new Set(['command', 'textconv', 'external', 'driver']);
const REFUSED_REMOTE_KEYS = new Set(['uploadpack', 'receivepack', 'proxy']);

function stripConfigComment(line: string): string {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === '#' || ch === ';')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeContinuedLines(content: string): Array<{ lineNumber: number; text: string }> {
  const rawLines = content.split(/\r?\n/);
  const result: Array<{ lineNumber: number; text: string }> = [];
  let acc = '';
  let startLine = 1;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (!acc) startLine = i + 1;
    // Handle trailing unescaped backslash line continuation
    let backslashes = 0;
    for (let j = raw.length - 1; j >= 0 && raw[j] === '\\'; j--) {
      backslashes++;
    }
    if (backslashes % 2 === 1) {
      acc += raw.slice(0, -1);
    } else {
      acc += raw;
      result.push({ lineNumber: startLine, text: acc });
      acc = '';
    }
  }
  if (acc) {
    result.push({ lineNumber: startLine, text: acc });
  }
  return result;
}

/**
 * Inspects git config content for directives that can execute external programs,
 * include external files, override hooks, or define aliases.
 */
export function scanGitConfigText(
  content: string,
  fileLabel: string
): UnsafeGitConfigFinding[] {
  const findings: UnsafeGitConfigFinding[] = [];
  const logicalLines = unescapeContinuedLines(content);
  let section = '';
  let subsection = '';

  for (const { lineNumber, text } of logicalLines) {
    let remaining = stripConfigComment(text).trim();
    if (!remaining) continue;

    // Git allows `[section] key = val` on the same line, so loop over headers
    while (remaining.startsWith('[')) {
      const closeIdx = remaining.indexOf(']');
      if (closeIdx === -1) {
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: remaining.slice(0, 80),
          reason: 'Malformed git config section header (fail-closed).',
        });
        remaining = '';
        break;
      }

      const header = remaining.slice(1, closeIdx).trim();
      remaining = remaining.slice(closeIdx + 1).trim();

      const match = header.match(/^([A-Za-z0-9.-]+)(?:\s+"((?:\\.|[^"\\])*)")?(?:\s+([A-Za-z0-9.-]+))?$/);
      if (!match) {
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: `[${header}]`,
          reason: 'Unrecognized git config section header (fail-closed).',
        });
        section = '';
        subsection = '';
        continue;
      }

      section = match[1].toLowerCase();
      subsection = match[2] ?? match[3] ?? '';

      if (section === 'include' || section === 'includeif') {
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: `[${header}]`,
          reason: 'Git config includes can load arbitrary external configs with executable settings.',
        });
      } else if (section === 'filter') {
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: `[${header}]`,
          reason: `Git filter '${subsection || '*'}' can execute arbitrary clean/smudge/process programs.`,
        });
      } else if (section === 'alias') {
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: `[${header}]`,
          reason: 'Git aliases can invoke arbitrary shell commands.',
        });
      } else if (section === 'pager') {
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: `[${header}]`,
          reason: 'Git pager settings can execute arbitrary programs.',
        });
      }
    }

    if (!remaining) continue;

    // Support dot-separated legacy/inline syntax and standard `key = value`
    const eqIdx = remaining.indexOf('=');
    const rawKey = (eqIdx >= 0 ? remaining.slice(0, eqIdx) : remaining).trim().toLowerCase();
    const rawVal = eqIdx >= 0 ? remaining.slice(eqIdx + 1).trim() : '';

    if (section === 'core') {
      const reason = REFUSED_CORE_KEYS.get(rawKey);
      if (reason) {
        // Allow explicitly disabled `fsmonitor = false` only? No — even setting it in repo config is refused per policy,
        // except benign booleans/strings aren't necessary for inspection. Refuse any occurrence cleanly.
        findings.push({
          file: fileLabel,
          line: lineNumber,
          directive: `core.${rawKey}${eqIdx >= 0 ? ` = ${rawVal.slice(0, 60)}` : ''}`,
          reason,
        });
      }
    } else if (section === 'diff' && REFUSED_DIFF_KEYS.has(rawKey)) {
      findings.push({
        file: fileLabel,
        line: lineNumber,
        directive: subsection ? `diff.${subsection}.${rawKey}` : `diff.${rawKey}`,
        reason: 'Git diff driver/command/textconv settings can execute arbitrary programs.',
      });
    } else if (section === 'merge' && rawKey === 'driver') {
      findings.push({
        file: fileLabel,
        line: lineNumber,
        directive: subsection ? `merge.${subsection}.driver` : 'merge.driver',
        reason: 'Git merge drivers can execute arbitrary programs.',
      });
    } else if (section === 'credential' && rawKey === 'helper') {
      findings.push({
        file: fileLabel,
        line: lineNumber,
        directive: 'credential.helper',
        reason: 'Git credential helpers can execute arbitrary programs.',
      });
    } else if (section === 'gpg' && rawKey === 'program') {
      findings.push({
        file: fileLabel,
        line: lineNumber,
        directive: subsection ? `gpg.${subsection}.program` : 'gpg.program',
        reason: 'Git gpg.program can execute arbitrary programs.',
      });
    } else if (section === 'remote' && REFUSED_REMOTE_KEYS.has(rawKey)) {
      findings.push({
        file: fileLabel,
        line: lineNumber,
        directive: subsection ? `remote.${subsection}.${rawKey}` : `remote.${rawKey}`,
        reason: 'Git remote helper settings can execute arbitrary programs.',
      });
    } else if (section === 'filter' || section === 'include' || section === 'includeif' || section === 'alias' || section === 'pager') {
      // Section header already recorded, nothing extra needed.
      continue;
    }
  }

  return findings;
}

/**
 * Inspects `.gitattributes` / `.git/info/attributes` content for executable filter attributes.
 */
export function scanGitAttributesText(
  content: string,
  fileLabel: string
): UnsafeGitConfigFinding[] {
  const findings: UnsafeGitConfigFinding[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Strip leading pattern (supports quoted patterns with spaces)
    let rest = '';
    if (trimmed.startsWith('"')) {
      let endQuote = -1;
      for (let j = 1; j < trimmed.length; j++) {
        if (trimmed[j] === '\\') {
          j++;
          continue;
        }
        if (trimmed[j] === '"') {
          endQuote = j;
          break;
        }
      }
      rest = endQuote >= 0 ? trimmed.slice(endQuote + 1).trim() : '';
    } else {
      const wsIdx = trimmed.search(/\s/);
      rest = wsIdx >= 0 ? trimmed.slice(wsIdx + 1).trim() : '';
    }

    if (!rest) continue;
    const tokens = rest.split(/\s+/);
    for (const token of tokens) {
      if (/^filter=.+/i.test(token)) {
        findings.push({
          file: fileLabel,
          line: i + 1,
          directive: token,
          reason: `Git attributes activates '${token}', which can trigger external clean/smudge/process filters.`,
        });
      }
    }
  }

  return findings;
}

function readRegularFileBounded(filePath: string, maxBytes: number): string {
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Refusing to read symbolic link '${filePath}'.`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Expected regular file at '${filePath}'.`);
  }
  if (lstat.size > maxBytes) {
    throw new Error(`File '${filePath}' exceeds safety limit (${maxBytes} bytes).`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function resolveContainedGitPointer(
  baseDir: string,
  rawTarget: string,
  workspaceRoot: string,
  label: string
): string {
  const candidate = path.resolve(baseDir, rawTarget.trim());
  if (!FilesystemSandbox.isContainedPath(workspaceRoot, candidate)) {
    throw new Error(`Git ${label} pointer escapes the authorized workspace: '${rawTarget.trim()}'.`);
  }
  const lstat = fs.lstatSync(candidate);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Git ${label} pointer targets a symbolic link, which is refused.`);
  }
  const real = fs.realpathSync(candidate);
  if (!FilesystemSandbox.isContainedPath(workspaceRoot, real)) {
    throw new Error(`Git ${label} resolved path escapes the authorized workspace.`);
  }
  return real;
}

/**
 * Safely locates the git repository strictly within the authorized workspace and
 * inspects its config and attributes files BEFORE executing any `git` binary.
 */
export function inspectWorkspaceGitSafety(
  sandbox: FilesystemSandbox,
  startRelDir: string = '.'
): GitSafetyInspectionResult {
  const realRoot = sandbox.getRootPath();
  let startDir: string;
  try {
    startDir = sandbox.sanitizePath(startRelDir);
    const st = fs.lstatSync(startDir);
    if (st.isFile()) {
      startDir = path.dirname(startDir);
    }
  } catch (err: any) {
    return {
      isGitRepo: false,
      safe: false,
      findings: [],
      error: err?.message || 'Invalid git path.',
    };
  }

  let repoRoot: string | null = null;
  let gitDir: string | null = null;
  let commonDir: string | null = null;

  let current = startDir;
  while (FilesystemSandbox.isContainedPath(realRoot, current)) {
    const candidateGit = path.join(current, '.git');
    if (fs.existsSync(candidateGit)) {
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(candidateGit);
      } catch (err: any) {
        return {
          isGitRepo: true,
          repoRoot: current,
          safe: false,
          findings: [
            {
              file: path.relative(realRoot, candidateGit) || '.git',
              line: 0,
              directive: '.git',
              reason: `Cannot inspect .git entry: ${err?.message || 'unknown error'}`,
            },
          ],
          error: 'Unable to safely inspect .git metadata.',
        };
      }

      if (lstat.isSymbolicLink()) {
        return {
          isGitRepo: true,
          repoRoot: current,
          safe: false,
          findings: [
            {
              file: path.relative(realRoot, candidateGit) || '.git',
              line: 0,
              directive: '.git',
              reason: 'Refusing git inspection because .git is a symbolic link.',
            },
          ],
          error: 'Unsafe .git symlink blocked.',
        };
      }

      repoRoot = current;
      if (lstat.isDirectory()) {
        gitDir = fs.realpathSync(candidateGit);
        commonDir = gitDir;
      } else if (lstat.isFile()) {
        try {
          const text = readRegularFileBounded(candidateGit, MAX_GIT_FILE_BYTES);
          const match = text.match(/^\s*gitdir:\s*(.+?)\s*$/m);
          if (!match) {
            throw new Error('Malformed .git file (missing gitdir: entry).');
          }
          gitDir = resolveContainedGitPointer(current, match[1], realRoot, 'gitdir');
          commonDir = gitDir;
        } catch (err: any) {
          return {
            isGitRepo: true,
            repoRoot: current,
            safe: false,
            findings: [
              {
                file: path.relative(realRoot, candidateGit) || '.git',
                line: 1,
                directive: 'gitdir',
                reason: err?.message || 'Unsafe .git pointer file.',
              },
            ],
            error: err?.message || 'Unsafe .git pointer file.',
          };
        }
      } else {
        return {
          isGitRepo: true,
          repoRoot: current,
          safe: false,
          findings: [
            {
              file: path.relative(realRoot, candidateGit) || '.git',
              line: 0,
              directive: '.git',
              reason: '.git is neither a regular directory nor a gitdir file.',
            },
          ],
          error: 'Unsupported .git entry type.',
        };
      }
      break;
    }

    if (current === realRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!repoRoot || !gitDir) {
    return {
      isGitRepo: false,
      safe: false,
      findings: [],
      error: 'No git repository found within the authorized workspace.',
    };
  }

  const findings: UnsafeGitConfigFinding[] = [];

  // Check optional `commondir` pointer inside gitDir
  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    try {
      const rawCommon = readRegularFileBounded(commonDirFile, MAX_GIT_FILE_BYTES).trim();
      if (rawCommon) {
        commonDir = resolveContainedGitPointer(gitDir, rawCommon, realRoot, 'commondir');
      }
    } catch (err: any) {
      findings.push({
        file: path.relative(realRoot, commonDirFile) || 'commondir',
        line: 1,
        directive: 'commondir',
        reason: err?.message || 'Unsafe git commondir pointer.',
      });
    }
  }

  const configCandidates = new Set<string>([
    path.join(gitDir, 'config'),
    path.join(gitDir, 'config.worktree'),
    ...(commonDir ? [path.join(commonDir, 'config')] : []),
  ]);

  for (const cfgPath of configCandidates) {
    if (!fs.existsSync(cfgPath)) continue;
    const label = path.relative(realRoot, cfgPath).replace(/\\/g, '/') || path.basename(cfgPath);
    try {
      const cfgText = readRegularFileBounded(cfgPath, MAX_GIT_CONFIG_BYTES);
      findings.push(...scanGitConfigText(cfgText, label));
    } catch (err: any) {
      findings.push({
        file: label,
        line: 0,
        directive: 'config',
        reason: err?.message || 'Unable to safely inspect git config.',
      });
    }
  }

  // Check gitdir/info/attributes and commonDir/info/attributes
  const infoAttrCandidates = new Set<string>([
    path.join(gitDir, 'info', 'attributes'),
    ...(commonDir ? [path.join(commonDir, 'info', 'attributes')] : []),
  ]);
  for (const attrPath of infoAttrCandidates) {
    if (!fs.existsSync(attrPath)) continue;
    const label = path.relative(realRoot, attrPath).replace(/\\/g, '/') || 'info/attributes';
    try {
      const attrText = readRegularFileBounded(attrPath, MAX_GIT_CONFIG_BYTES);
      findings.push(...scanGitAttributesText(attrText, label));
    } catch (err: any) {
      findings.push({
        file: label,
        line: 0,
        directive: 'attributes',
        reason: err?.message || 'Unable to safely inspect git info/attributes.',
      });
    }
  }

  // Bounded walk inside repoRoot for `.gitattributes` files (skips .git, node_modules, dist, symlinks)
  const ignoredDirs = new Set(['.git', 'node_modules', 'dist', '.opencode']);
  let scannedDirs = 0;
  let scannedAttrFiles = 0;
  const walkAttributes = (dir: string) => {
    if (scannedDirs >= MAX_ATTRIBUTES_DIRS_SCANNED || scannedAttrFiles >= MAX_ATTRIBUTES_FILES_SCANNED) {
      return;
    }
    scannedDirs++;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) {
          walkAttributes(full);
        }
      } else if (entry.isFile() && entry.name === '.gitattributes') {
        scannedAttrFiles++;
        const label = path.relative(realRoot, full).replace(/\\/g, '/') || '.gitattributes';
        try {
          const text = readRegularFileBounded(full, MAX_GIT_CONFIG_BYTES);
          findings.push(...scanGitAttributesText(text, label));
        } catch (err: any) {
          findings.push({
            file: label,
            line: 0,
            directive: '.gitattributes',
            reason: err?.message || 'Unable to safely inspect .gitattributes.',
          });
        }
      }
    }
  };
  walkAttributes(repoRoot);

  return {
    isGitRepo: true,
    repoRoot,
    gitDir,
    commonDir: commonDir ?? gitDir,
    safe: findings.length === 0,
    findings,
    ...(findings.length > 0
      ? {
          error: `Refused read-only git inspection due to ${findings.length} potentially executable/unsafe setting(s): ${findings
            .slice(0, 3)
            .map((f) => `${f.file}${f.line ? `:${f.line}` : ''} (${f.directive})`)
            .join('; ')}`,
        }
      : {}),
  };
}

function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new ToolValidationError("Field 'ref' must be a non-empty string.");
  }
  if (trimmed.startsWith('-')) {
    throw new ToolValidationError("Field 'ref' must not start with '-'.");
  }
  if (!/^[A-Za-z0-9._/~^@{}][A-Za-z0-9._/~^@{}-]*$/.test(trimmed)) {
    throw new ToolValidationError(
      `Field 'ref' contains invalid characters: '${trimmed}'.`
    );
  }
  return trimmed;
}

function optionalPathString(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new ToolValidationError("Field 'path' must be a string.");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('-')) {
    throw new ToolValidationError("Field 'path' must not start with '-'.");
  }
  return trimmed;
}

function toRepoRelativePosixPath(
  sandbox: FilesystemSandbox,
  repoRoot: string,
  userPath: string
): string {
  const safePath = sandbox.sanitizePath(userPath);
  if (!FilesystemSandbox.isContainedPath(repoRoot, safePath)) {
    throw new SandboxError(`Path '${userPath}' is outside the git repository root.`);
  }
  const rel = path.relative(repoRoot, safePath).replace(/\\/g, '/');
  return rel || '.';
}

async function executeReadOnlyGit(
  subcommandArgs: string[],
  ctx: ToolExecutionContext,
  options: { targetPath?: string } = {}
): Promise<Record<string, unknown>> {
  throwIfToolAborted(ctx.abortSignal, true);
  if (options.targetPath) {
    // Throws SandboxError on traversal, symlink escapes, NUL bytes, or Windows reserved names.
    ctx.sandbox.sanitizePath(options.targetPath);
  }
  const realRoot = ctx.sandbox.getRootPath();
  const safety = inspectWorkspaceGitSafety(ctx.sandbox, options.targetPath ?? '.');

  if (!safety.isGitRepo) {
    return {
      ok: false,
      isGitRepo: false,
      error: safety.error || 'Not a git repository within the authorized workspace.',
      untrustedData: true,
    };
  }

  if (!safety.safe || !safety.repoRoot) {
    return {
      ok: false,
      isGitRepo: true,
      blockedByConfigSafety: true,
      error: safety.error || 'Git repository config contains unsafe executable directives.',
      findings: safety.findings,
      untrustedData: true,
    };
  }

  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const minimalEnv = buildMinimalCommandEnv({
    extraFixed: {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: nullDevice,
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_CEILING_DIRECTORIES: path.dirname(realRoot),
    },
  });

  const resolvedGit = resolveExecutablePath('git', {
    minimalEnv,
    workspaceRoot: realRoot,
    cwd: safety.repoRoot,
  });

  const hardenedArgs = [
    '--no-pager',
    '-c',
    'core.quotepath=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.pager=cat',
    '-c',
    `core.hooksPath=${nullDevice}`,
    '-c',
    'diff.external=',
    ...subcommandArgs,
  ];

  const runResult = await runBoundedProcess({
    resolvedPath: resolvedGit.resolvedPath,
    args: hardenedArgs,
    cwd: safety.repoRoot,
    env: minimalEnv,
    timeoutMs: Math.min(GIT_TIMEOUT_MS, ctx.timeoutOverrideMs ?? GIT_TIMEOUT_MS),
    maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
    abortSignal: ctx.abortSignal,
  });

  if (runResult.spawnError) {
    throw new Error(`Failed to execute git: ${runResult.spawnError}`);
  }

  return {
    ok: runResult.exitCode === 0 && !runResult.timedOut && !runResult.cancelled,
    isGitRepo: true,
    untrustedData: true,
    resolvedExecutable: resolvedGit.resolvedPath,
    cwd: path.relative(realRoot, safety.repoRoot).replace(/\\/g, '/') || '.',
    exitCode: runResult.exitCode,
    signal: runResult.signal,
    timedOut: runResult.timedOut,
    cancelled: runResult.cancelled,
    stdout: runResult.stdout,
    stderr: runResult.stderr,
    stdoutTruncated: runResult.stdoutTruncated,
    stderrTruncated: runResult.stderrTruncated,
    durationMs: runResult.durationMs,
  };
}

export function createGitInspectionTools(): RegisteredTool<any>[] {
  const gitStatusTool: RegisteredTool<{ path?: string }> = {
    name: 'git_status',
    description:
      'Returns read-only git repository status (porcelain v1 with branch info). Refuses repos with executable git config or filter attributes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative path inside the workspace.' },
      },
    },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputChars: 16_000,
    validateArgs(raw) {
      return { path: optionalPathString(raw.path) };
    },
    describeAction(args) {
      return {
        targetFile: args.path ?? '.',
        intendedAction: `Read-only git status${args.path ? ` for '${args.path}'` : ''}`,
      };
    },
    async execute(args, ctx) {
      const subArgs = ['status', '--porcelain=v1', '-b', '--untracked-files=normal'];
      if (args.path) {
        const safety = inspectWorkspaceGitSafety(ctx.sandbox, args.path);
        if (safety.isGitRepo && safety.safe && safety.repoRoot) {
          subArgs.push('--', toRepoRelativePosixPath(ctx.sandbox, safety.repoRoot, args.path));
        }
      }
      return await executeReadOnlyGit(subArgs, ctx, { targetPath: args.path });
    },
  };

  const gitDiffTool: RegisteredTool<{
    path?: string;
    staged: boolean;
    ref?: string;
    contextLines: number;
  }> = {
    name: 'git_diff',
    description:
      'Returns read-only git diff output (--no-ext-diff --no-textconv). Refuses repos with executable git config or filter attributes.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative file or directory path.' },
        staged: { type: 'boolean', description: 'Show staged changes (--cached) instead of working tree.' },
        ref: { type: 'string', description: 'Optional commit/branch ref or range (e.g. HEAD~1 or main..HEAD).' },
        contextLines: { type: 'integer', description: 'Number of unified context lines (0..20, default 3).' },
      },
    },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputChars: 24_000,
    validateArgs(raw) {
      const targetPath = optionalPathString(raw.path);
      if (raw.staged !== undefined && typeof raw.staged !== 'boolean') {
        throw new ToolValidationError("Field 'staged' must be a boolean.");
      }
      const ref = raw.ref !== undefined ? validateGitRef(String(raw.ref)) : undefined;
      let contextLines = 3;
      if (raw.contextLines !== undefined) {
        if (
          typeof raw.contextLines !== 'number' ||
          !Number.isInteger(raw.contextLines) ||
          raw.contextLines < 0 ||
          raw.contextLines > 20
        ) {
          throw new ToolValidationError("Field 'contextLines' must be an integer between 0 and 20.");
        }
        contextLines = raw.contextLines;
      }
      return {
        path: targetPath,
        staged: Boolean(raw.staged),
        ref,
        contextLines,
      };
    },
    describeAction(args) {
      return {
        targetFile: args.path ?? '.',
        intendedAction: `Read-only git diff${args.staged ? ' (staged)' : ''}${args.ref ? ` ${args.ref}` : ''}`,
      };
    },
    async execute(args, ctx) {
      const subArgs = [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        `-U${args.contextLines}`,
      ];
      if (args.staged) subArgs.push('--cached');
      if (args.ref) subArgs.push(args.ref);
      if (args.path) {
        const safety = inspectWorkspaceGitSafety(ctx.sandbox, args.path);
        if (safety.isGitRepo && safety.safe && safety.repoRoot) {
          subArgs.push('--', toRepoRelativePosixPath(ctx.sandbox, safety.repoRoot, args.path));
        }
      }
      return await executeReadOnlyGit(subArgs, ctx, { targetPath: args.path });
    },
  };

  const gitLogTool: RegisteredTool<{
    maxCount: number;
    path?: string;
    oneline: boolean;
  }> = {
    name: 'git_log',
    description:
      'Returns read-only git commit history (bounded maxCount, default 20, max 100). Refuses repos with executable git config or filter attributes.',
    parameters: {
      type: 'object',
      properties: {
        maxCount: { type: 'integer', description: 'Maximum commits to return (1..100, default 20).' },
        path: { type: 'string', description: 'Optional relative file or directory path filter.' },
        oneline: { type: 'boolean', description: 'Use compact one-line commit format (default true).' },
      },
    },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutputChars: 16_000,
    validateArgs(raw) {
      let maxCount = 20;
      if (raw.maxCount !== undefined) {
        if (
          typeof raw.maxCount !== 'number' ||
          !Number.isInteger(raw.maxCount) ||
          raw.maxCount < 1 ||
          raw.maxCount > 100
        ) {
          throw new ToolValidationError("Field 'maxCount' must be an integer between 1 and 100.");
        }
        maxCount = raw.maxCount;
      }
      if (raw.oneline !== undefined && typeof raw.oneline !== 'boolean') {
        throw new ToolValidationError("Field 'oneline' must be a boolean.");
      }
      return {
        maxCount,
        path: optionalPathString(raw.path),
        oneline: raw.oneline !== undefined ? raw.oneline : true,
      };
    },
    describeAction(args) {
      return {
        targetFile: args.path ?? '.',
        intendedAction: `Read-only git log (last ${args.maxCount} commits)`,
      };
    },
    async execute(args, ctx) {
      const subArgs = [
        'log',
        `--max-count=${args.maxCount}`,
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--no-decorate',
        args.oneline
          ? '--format=%h %ad %an: %s'
          : '--format=%H%nAuthor: %an <%ae>%nDate: %aI%nSubject: %s%n---',
        ...(args.oneline ? ['--date=short'] : []),
      ];
      if (args.path) {
        const safety = inspectWorkspaceGitSafety(ctx.sandbox, args.path);
        if (safety.isGitRepo && safety.safe && safety.repoRoot) {
          subArgs.push('--', toRepoRelativePosixPath(ctx.sandbox, safety.repoRoot, args.path));
        }
      }
      return await executeReadOnlyGit(subArgs, ctx, { targetPath: args.path });
    },
  };

  return [gitStatusTool, gitDiffTool, gitLogTool];
}
