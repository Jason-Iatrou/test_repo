import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FilesystemSandbox } from '../sandbox.js';
import { redactSecrets } from '../security.js';

export const DEFAULT_COMMAND_OUTPUT_CAP_BYTES = 64 * 1024; // 64 KiB per stream
const REDACTION_OVERLAP_BYTES = 512;
const DEFAULT_KILL_GRACE_MS = 2_000;

const BLOCKED_SECRET_EXACT = new Set([
  'GEMINI_API_KEY',
  'OPENCODE_API_TOKEN',
  'SSH_AUTH_SOCK',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'NPM_TOKEN',
]);

const BLOCKED_SECRET_PATTERNS = [
  /^OPENCODE_/i,
  /_API_KEY$/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /_PASSWORD$/i,
  /_PASSWD$/i,
  /_CREDENTIALS?$/i,
  /^AWS_/i,
  /^GCP_/i,
  /^GOOGLE_/i,
  /^AZURE_/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
];

export function isBlockedSecretEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return true;
  if (BLOCKED_SECRET_EXACT.has(upper)) return true;
  return BLOCKED_SECRET_PATTERNS.some((re) => re.test(upper));
}

export class ProcessSecurityError extends Error {
  public readonly code: string;

  constructor(message: string, code: string = 'PROCESS_SECURITY_ERROR') {
    super(message);
    this.name = 'ProcessSecurityError';
    this.code = code;
  }
}

export interface MinimalEnvOptions {
  platform?: NodeJS.Platform;
  sourceEnv?: NodeJS.ProcessEnv;
  safeTempDir?: string;
  safeHomeDir?: string;
  extraFixed?: Record<string, string>;
}

function findEnvValueCaseInsensitive(
  source: NodeJS.ProcessEnv,
  targetKey: string
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(source, targetKey)) {
    return source[targetKey];
  }
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(source)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/**
 * Constructs a minimal allowlisted child process environment from scratch.
 * Never spreads `process.env` and explicitly blocks known secret key patterns.
 */
export function buildMinimalCommandEnv(options: MinimalEnvOptions = {}): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const sourceEnv = options.sourceEnv ?? process.env;
  const tempDir = options.safeTempDir ?? os.tmpdir();
  const homeDir = options.safeHomeDir ?? tempDir;
  const out: Record<string, string> = {};

  const setIfSafe = (key: string, value: string | undefined) => {
    if (typeof value !== 'string' || value.length === 0) return;
    if (isBlockedSecretEnvKey(key)) return;
    out[key] = value;
  };

  if (platform === 'win32') {
    const winKeys = [
      'SystemRoot',
      'ComSpec',
      'PATHEXT',
      'WINDIR',
      'OS',
      'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE',
    ];
    for (const key of winKeys) {
      setIfSafe(key, findEnvValueCaseInsensitive(sourceEnv, key));
    }
    setIfSafe('PATH', findEnvValueCaseInsensitive(sourceEnv, 'PATH'));
    setIfSafe('TEMP', tempDir);
    setIfSafe('TMP', tempDir);
    setIfSafe('NO_COLOR', '1');
    setIfSafe('CI', 'true');
  } else {
    setIfSafe('PATH', findEnvValueCaseInsensitive(sourceEnv, 'PATH') ?? '/usr/local/bin:/usr/bin:/bin');
    setIfSafe('HOME', homeDir);
    setIfSafe('TMPDIR', tempDir);
    setIfSafe('LANG', 'C.UTF-8');
    setIfSafe('LC_ALL', 'C.UTF-8');
    setIfSafe('TERM', 'dumb');
    setIfSafe('NO_COLOR', '1');
    setIfSafe('CI', 'true');
  }

  if (options.extraFixed) {
    for (const [key, value] of Object.entries(options.extraFixed)) {
      if (isBlockedSecretEnvKey(key)) {
        throw new ProcessSecurityError(
          `Refusing to include blocked secret environment key '${key}'.`,
          'BLOCKED_ENV_KEY'
        );
      }
      setIfSafe(key, value);
    }
  }

  return out;
}

export interface ResolveExecutableOptions {
  minimalEnv: Record<string, string>;
  workspaceRoot: string;
  cwd: string;
  platform?: NodeJS.Platform;
  /**
   * When false (default), rejects any executable whose path or realpath sits inside
   * the workspace root or cwd, preventing planted workspace binaries from hijacking lookups.
   */
  allowWorkspaceExecutable?: boolean;
  /**
   * Injectable filesystem probe helpers for deterministic cross-platform unit tests.
   */
  isExecutableFile?: (candidatePath: string) => boolean;
  realpathFn?: (targetPath: string) => string;
}

export interface ResolvedExecutableResult {
  resolvedPath: string;
  searchedDirs: string[];
  skippedDirs: Array<{ dir: string; reason: string }>;
  isWindowsScriptShim: boolean;
}

function normalizeForComparison(p: string, platform: NodeJS.Platform): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathMod.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathContainedForPlatform(
  baseDir: string,
  targetPath: string,
  platform: NodeJS.Platform
): boolean {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const normBase = normalizeForComparison(baseDir, platform);
  const normTarget = normalizeForComparison(targetPath, platform);
  if (platform === process.platform) {
    // Use existing hardened helper when targeting the live OS
    return FilesystemSandbox.isContainedPath(normBase, normTarget);
  }
  const rel = pathMod.relative(normBase, normTarget);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('..' + pathMod.sep) && !pathMod.isAbsolute(rel))
  );
}

function isDirInsideWorkspaceOrCwd(
  candidateDir: string,
  workspaceRoot: string,
  cwd: string,
  platform: NodeJS.Platform,
  realpathFn: (target: string) => string
): boolean {
  const candidates = [candidateDir];
  try {
    const real = realpathFn(candidateDir);
    if (real && real !== candidateDir) {
      candidates.push(real);
    }
  } catch {
    // Unresolvable dir will simply fail lookup; keep logical check
  }

  for (const c of candidates) {
    if (
      isPathContainedForPlatform(workspaceRoot, c, platform) ||
      isPathContainedForPlatform(cwd, c, platform)
    ) {
      return true;
    }
  }
  return false;
}

function defaultIsExecutableFile(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (platform === 'win32') {
      return true;
    }
    fs.accessSync(candidatePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getWindowsPathExts(minimalEnv: Record<string, string>): string[] {
  const raw = findEnvValueCaseInsensitive(minimalEnv, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD';
  const list = raw
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0);
  return list.length > 0 ? list : ['.COM', '.EXE', '.BAT', '.CMD'];
}

export function isWindowsScriptShimPath(filePath: string): boolean {
  return /\.(cmd|bat)$/i.test(filePath);
}

/**
 * Resolves a command name strictly to an absolute executable path using ONLY
 * the provided minimal-environment PATH, explicitly skipping relative entries,
 * empty entries, the workspace root, and the cwd (critical on Windows where cwd
 * is otherwise searched before PATH).
 */
export function resolveExecutablePath(
  command: string,
  options: ResolveExecutableOptions
): ResolvedExecutableResult {
  const platform = options.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const delimiter = platform === 'win32' ? ';' : ':';
  const allowWorkspaceExecutable = options.allowWorkspaceExecutable ?? false;
  const isExecutableFile =
    options.isExecutableFile ?? ((candidate) => defaultIsExecutableFile(candidate, platform));
  const realpathFn =
    options.realpathFn ??
    ((target) => (platform === process.platform ? fs.realpathSync(target) : pathMod.resolve(target)));

  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new ProcessSecurityError('Executable name must be a non-empty string.', 'INVALID_EXECUTABLE');
  }
  if (command.includes('\0')) {
    throw new ProcessSecurityError('Null byte detected in executable name.', 'INVALID_EXECUTABLE');
  }

  const trimmed = command.trim();
  const hasPathSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const isAbsolute = pathMod.isAbsolute(trimmed);

  const safeReal = (p: string): string => {
    try {
      return realpathFn(p);
    } catch {
      return pathMod.resolve(p);
    }
  };

  const realWorkspace = safeReal(options.workspaceRoot);
  const realCwd = safeReal(options.cwd);

  const checkNotInsideWorkspace = (targetPath: string) => {
    if (allowWorkspaceExecutable) return;
    const realTarget = safeReal(targetPath);
    if (
      isPathContainedForPlatform(options.workspaceRoot, targetPath, platform) ||
      isPathContainedForPlatform(options.cwd, targetPath, platform) ||
      isPathContainedForPlatform(realWorkspace, realTarget, platform) ||
      isPathContainedForPlatform(realCwd, realTarget, platform)
    ) {
      throw new ProcessSecurityError(
        `Refusing to execute binary inside workspace or cwd: '${command}' resolved to '${realTarget}'.`,
        'WORKSPACE_EXECUTABLE_BLOCKED'
      );
    }
  };

  if (hasPathSeparator || isAbsolute) {
    if (!isAbsolute) {
      throw new ProcessSecurityError(
        `Relative executable path '${command}' is not allowed; specify a command name from PATH or an absolute path outside the workspace.`,
        'RELATIVE_EXECUTABLE_BLOCKED'
      );
    }
    const candidate = pathMod.resolve(trimmed);
    checkNotInsideWorkspace(candidate);
    if (!isExecutableFile(candidate)) {
      throw new ProcessSecurityError(
        `Executable not found or not executable: '${candidate}'.`,
        'EXECUTABLE_NOT_FOUND'
      );
    }
    const realCandidate = safeReal(candidate);
    checkNotInsideWorkspace(realCandidate);
    return {
      resolvedPath: realCandidate,
      searchedDirs: [],
      skippedDirs: [],
      isWindowsScriptShim: platform === 'win32' && isWindowsScriptShimPath(realCandidate),
    };
  }

  const rawPath = findEnvValueCaseInsensitive(options.minimalEnv, 'PATH') ?? '';
  const entries = rawPath.split(delimiter);
  const searchedDirs: string[] = [];
  const skippedDirs: Array<{ dir: string; reason: string }> = [];
  const pathExts = platform === 'win32' ? getWindowsPathExts(options.minimalEnv) : [];
  const commandHasKnownExt =
    platform === 'win32' && pathExts.some((ext) => trimmed.toLowerCase().endsWith(ext.toLowerCase()));

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) {
      skippedDirs.push({ dir: rawEntry, reason: 'empty PATH entry (means cwd)' });
      continue;
    }
    if (entry === '.' || entry === '..' || !pathMod.isAbsolute(entry)) {
      skippedDirs.push({ dir: entry, reason: 'relative PATH entry excluded' });
      continue;
    }
    if (
      !allowWorkspaceExecutable &&
      (isDirInsideWorkspaceOrCwd(entry, options.workspaceRoot, options.cwd, platform, safeReal) ||
        isDirInsideWorkspaceOrCwd(entry, realWorkspace, realCwd, platform, safeReal))
    ) {
      skippedDirs.push({ dir: entry, reason: 'PATH entry overlaps workspace or cwd' });
      continue;
    }

    searchedDirs.push(entry);
    const candidateNames =
      platform === 'win32'
        ? commandHasKnownExt
          ? [trimmed]
          : pathExts.map((ext) => `${trimmed}${ext}`)
        : [trimmed];

    for (const candidateName of candidateNames) {
      const candidatePath = pathMod.join(entry, candidateName);
      if (isExecutableFile(candidatePath)) {
        const realCandidate = safeReal(candidatePath);
        if (
          !allowWorkspaceExecutable &&
          (isPathContainedForPlatform(realWorkspace, realCandidate, platform) ||
            isPathContainedForPlatform(realCwd, realCandidate, platform))
        ) {
          skippedDirs.push({ dir: entry, reason: 'resolved executable points inside workspace or cwd' });
          continue;
        }
        return {
          resolvedPath: realCandidate,
          searchedDirs,
          skippedDirs,
          isWindowsScriptShim: platform === 'win32' && isWindowsScriptShimPath(realCandidate),
        };
      }
    }
  }

  throw new ProcessSecurityError(
    `Executable '${command}' was not found on the minimal safe PATH (workspace and cwd entries are excluded).`,
    'EXECUTABLE_NOT_FOUND'
  );
}

const WINDOWS_PM_ENTRY_CANDIDATES: Record<'npm' | 'npx' | 'pnpm' | 'yarn', string[]> = {
  npm: ['node_modules\\npm\\bin\\npm-cli.js'],
  npx: ['node_modules\\npm\\bin\\npx-cli.js'],
  pnpm: [
    'node_modules\\pnpm\\bin\\pnpm.cjs',
    'node_modules\\pnpm\\bin\\pnpm.js',
    'node_modules\\corepack\\dist\\pnpm.js',
  ],
  yarn: [
    'node_modules\\yarn\\bin\\yarn.js',
    'node_modules\\corepack\\dist\\yarn.js',
  ],
};

function getWindowsPackageManagerShimName(
  filePath: string
): 'npm' | 'npx' | 'pnpm' | 'yarn' | null {
  const leaf = filePath.split(/[\\/]/).pop() ?? filePath;
  const match = /^(npm|npx|pnpm|yarn)\.(cmd|bat)$/i.exec(leaf);
  return match ? (match[1].toLowerCase() as 'npm' | 'npx' | 'pnpm' | 'yarn') : null;
}

function defaultIsRegularFile(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function extractDp0JsEntryFromShim(shimContent: string): string | null {
  // Strictly parse a literal "%~dp0\<relative>.js|.cjs|.mjs" target; never interpret batch syntax.
  const match = /"%~dp0\\([^"%\r\n]+\.(?:js|cjs|mjs))"/i.exec(shimContent);
  if (!match) return null;
  const rel = match[1].trim();
  if (!rel || rel.includes('..') || /[<>|&^;]/.test(rel)) return null;
  return rel;
}

export interface ResolveRunnableCommandOptions extends ResolveExecutableOptions {
  nodeExecPath?: string;
  isRegularFile?: (candidatePath: string) => boolean;
  readFileFn?: (filePath: string) => string;
}

export interface ResolvedRunnableCommand {
  spawnExecutablePath: string;
  spawnArgs: string[];
  resolvedExecutablePath: string;
  resolvedEntryScriptPath?: string;
  resolvedShimPath?: string;
  isWindowsScriptShim: boolean;
}

/**
 * Resolves a command into the exact executable and argument array to spawn with `shell: false`.
 * - On POSIX: identical to resolveExecutablePath (behaviour unchanged).
 * - On Windows: if npm/npx/pnpm/yarn resolves to a .cmd/.bat shim, resolves its real JS entry
 *   script next to process.execPath or the shim's own install directory (never from the workspace
 *   or cwd) and runs it with process.execPath and `shell: false`.
 */
export function resolveRunnableCommand(
  command: string,
  args: string[],
  options: ResolveRunnableCommandOptions
): ResolvedRunnableCommand {
  const platform = options.platform ?? process.platform;
  const resolved = resolveExecutablePath(command, options);

  if (platform !== 'win32' || !resolved.isWindowsScriptShim) {
    return {
      spawnExecutablePath: resolved.resolvedPath,
      spawnArgs: [...args],
      resolvedExecutablePath: resolved.resolvedPath,
      isWindowsScriptShim: resolved.isWindowsScriptShim,
    };
  }

  const pmName = getWindowsPackageManagerShimName(resolved.resolvedPath);
  if (!pmName) {
    throw new ProcessSecurityError(
      `Refusing to execute Windows batch shim '${resolved.resolvedPath}' with shell: false. Invoke the underlying executable directly instead.`,
      'WINDOWS_SHIM_BLOCKED'
    );
  }

  const pathMod = path.win32;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const isRegularFile = options.isRegularFile ?? defaultIsRegularFile;
  const realpathFn =
    options.realpathFn ??
    ((target: string) =>
      platform === process.platform ? fs.realpathSync(target) : pathMod.resolve(target));
  const readFileFn =
    options.readFileFn ??
    ((filePath: string) => fs.readFileSync(filePath, 'utf8'));

  const safeReal = (p: string): string => {
    try {
      return realpathFn(p);
    } catch {
      return pathMod.resolve(p);
    }
  };

  const realWorkspace = safeReal(options.workspaceRoot);
  const realCwd = safeReal(options.cwd);

  const isInsideWorkspaceOrCwd = (targetPath: string): boolean => {
    const realTarget = safeReal(targetPath);
    return (
      isPathContainedForPlatform(options.workspaceRoot, targetPath, platform) ||
      isPathContainedForPlatform(options.cwd, targetPath, platform) ||
      isPathContainedForPlatform(realWorkspace, realTarget, platform) ||
      isPathContainedForPlatform(realCwd, realTarget, platform)
    );
  };

  const nodeDir = pathMod.dirname(nodeExecPath);
  const shimDir = pathMod.dirname(resolved.resolvedPath);
  const baseDirs: string[] = [];
  for (const dir of [nodeDir, shimDir]) {
    if (!dir || isInsideWorkspaceOrCwd(dir)) continue;
    const norm = dir.toLowerCase();
    if (!baseDirs.some((d) => d.toLowerCase() === norm)) {
      baseDirs.push(dir);
    }
  }

  const searchedScripts: string[] = [];
  const relativeCandidates = WINDOWS_PM_ENTRY_CANDIDATES[pmName];
  for (const dir of baseDirs) {
    for (const rel of relativeCandidates) {
      const candidate = pathMod.join(dir, rel);
      searchedScripts.push(candidate);
      if (isInsideWorkspaceOrCwd(candidate)) continue;
      if (!isRegularFile(candidate)) continue;
      const realCandidate = safeReal(candidate);
      if (isInsideWorkspaceOrCwd(realCandidate)) continue;
      return {
        spawnExecutablePath: nodeExecPath,
        spawnArgs: [realCandidate, ...args],
        resolvedExecutablePath: nodeExecPath,
        resolvedEntryScriptPath: realCandidate,
        resolvedShimPath: resolved.resolvedPath,
        isWindowsScriptShim: false,
      };
    }
  }

  // Strictly read-only fallback: inspect shim for a literal "%~dp0\<rel>.js|.cjs|.mjs" path
  if (!isInsideWorkspaceOrCwd(shimDir)) {
    try {
      const shimText = readFileFn(resolved.resolvedPath);
      const rel = extractDp0JsEntryFromShim(shimText);
      if (rel) {
        const candidate = pathMod.join(shimDir, rel);
        searchedScripts.push(candidate);
        if (!isInsideWorkspaceOrCwd(candidate) && isRegularFile(candidate)) {
          const realCandidate = safeReal(candidate);
          if (!isInsideWorkspaceOrCwd(realCandidate)) {
            return {
              spawnExecutablePath: nodeExecPath,
              spawnArgs: [realCandidate, ...args],
              resolvedExecutablePath: nodeExecPath,
              resolvedEntryScriptPath: realCandidate,
              resolvedShimPath: resolved.resolvedPath,
              isWindowsScriptShim: false,
            };
          }
        }
      }
    } catch {
      // Unreadable shim falls through to clear refusal error
    }
  }

  throw new ProcessSecurityError(
    `Cannot run Windows shim '${resolved.resolvedPath}' with shell: false because no JavaScript entry file for '${pmName}' was found outside the workspace/cwd. Checked: ${searchedScripts.length > 0 ? searchedScripts.join(', ') : '(no safe install directories outside workspace/cwd)'}.`,
    'WINDOWS_SHIM_BLOCKED'
  );
}

export const DETACHED_PROCESS_WARNING =
  'Processes that detach themselves into a separate session or process group (e.g., setsid/detached) cannot be tracked or stopped automatically and may still be running.';

export interface TreeKillPlan {
  platform: NodeJS.Platform;
  strategy: 'posix_process_group' | 'windows_taskkill';
  gracefulSignal?: NodeJS.Signals;
  forceSignal?: NodeJS.Signals;
  targetPid: number;
  helperCommand?: string;
  helperArgs?: string[];
}

export function buildTreeKillPlan(
  pid: number,
  platform: NodeJS.Platform = process.platform
): TreeKillPlan {
  if (platform === 'win32') {
    return {
      platform,
      strategy: 'windows_taskkill',
      targetPid: pid,
      helperCommand: 'taskkill',
      helperArgs: ['/T', '/F', '/PID', String(pid)],
    };
  }
  return {
    platform,
    strategy: 'posix_process_group',
    gracefulSignal: 'SIGTERM',
    forceSignal: 'SIGKILL',
    targetPid: -pid,
  };
}

export function describeProcessTreeTermination(
  pid: number | null,
  terminated: boolean,
  platform: NodeJS.Platform = process.platform
): string {
  const pidLabel = pid !== null ? `PID ${pid}` : 'unknown PID';
  if (platform === 'win32') {
    return terminated
      ? `Ran taskkill /T /F /PID ${pid ?? 'unknown'} for ${pidLabel} and its non-detached descendants. ${DETACHED_PROCESS_WARNING}`
      : `Could not confirm taskkill /T /F /PID ${pid ?? 'unknown'} terminated ${pidLabel} and its non-detached descendants; inspect manually. ${DETACHED_PROCESS_WARNING}`;
  }
  return terminated
    ? `Signaled ${pidLabel} and remaining processes in its process group (process group terminated). ${DETACHED_PROCESS_WARNING}`
    : `Could not confirm termination of ${pidLabel} or its process group; inspect manually. ${DETACHED_PROCESS_WARNING}`;
}

const activeChildPids = new Set<number>();
let exitHookRegistered = false;

function registerExitCleanupHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once('exit', () => {
    for (const pid of activeChildPids) {
      try {
        if (process.platform === 'win32') {
          process.kill(pid, 'SIGKILL');
        } else {
          process.kill(-pid, 'SIGKILL');
        }
      } catch {
        // Process already exited
      }
    }
    activeChildPids.clear();
  });
}

export function getActiveChildPidCount(): number {
  return activeChildPids.size;
}

export async function terminateProcessTree(
  pid: number,
  options: { graceMs?: number; platform?: NodeJS.Platform } = {}
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? DEFAULT_KILL_GRACE_MS;
  const plan = buildTreeKillPlan(pid, platform);

  if (plan.strategy === 'windows_taskkill') {
    return await new Promise<boolean>((resolve) => {
      try {
        const killer = spawn(plan.helperCommand!, plan.helperArgs!, {
          shell: false,
          stdio: 'ignore',
          windowsHide: true,
        });
        const timer = setTimeout(() => {
          try {
            killer.kill('SIGKILL');
          } catch {
            // Ignore
          }
          resolve(false);
        }, Math.max(500, graceMs));
        killer.once('close', (code) => {
          clearTimeout(timer);
          // 0 = terminated, 128 = process not found (already exited)
          resolve(code === 0 || code === 128);
        });
        killer.once('error', () => {
          clearTimeout(timer);
          try {
            process.kill(pid, 'SIGKILL');
            resolve(true);
          } catch (err: any) {
            resolve(err?.code === 'ESRCH');
          }
        });
      } catch {
        resolve(false);
      }
    });
  }

  // POSIX: send SIGTERM to the dedicated process group, wait briefly, escalate to SIGKILL.
  let alreadyDead = false;
  try {
    process.kill(plan.targetPid, plan.gracefulSignal!);
  } catch (err: any) {
    if (err?.code === 'ESRCH') {
      alreadyDead = true;
    } else {
      try {
        process.kill(pid, plan.gracefulSignal!);
      } catch (inner: any) {
        if (inner?.code === 'ESRCH') alreadyDead = true;
      }
    }
  }
  if (alreadyDead) return true;

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    try {
      process.kill(plan.targetPid, 0);
    } catch (err: any) {
      if (err?.code === 'ESRCH') return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  try {
    process.kill(plan.targetPid, plan.forceSignal!);
  } catch (err: any) {
    if (err?.code === 'ESRCH') return true;
    try {
      process.kill(pid, plan.forceSignal!);
    } catch (inner: any) {
      if (inner?.code === 'ESRCH') return true;
    }
  }

  const killDeadline = Date.now() + 1_000;
  while (Date.now() < killDeadline) {
    try {
      process.kill(plan.targetPid, 0);
    } catch (err: any) {
      if (err?.code === 'ESRCH') return true;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

export interface RunBoundedProcessOptions {
  resolvedPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes?: number;
  abortSignal?: AbortSignal;
  killGraceMs?: number;
  extraSecrets?: Array<string | undefined>;
  onSpawn?: (pid: number) => void;
}

export interface RunBoundedProcessResult {
  pid: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutBytesRead: number;
  stderrBytesRead: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  processTreeKilled: boolean;
  durationMs: number;
  spawnError?: string;
}

interface CappedBuffer {
  chunks: Buffer[];
  keptBytes: number;
  totalBytes: number;
  truncated: boolean;
}

function appendCapped(buf: CappedBuffer, chunk: Buffer, hardCaptureBytes: number): void {
  buf.totalBytes += chunk.length;
  if (buf.keptBytes >= hardCaptureBytes) {
    buf.truncated = true;
    return;
  }
  const remaining = hardCaptureBytes - buf.keptBytes;
  if (chunk.length > remaining) {
    buf.chunks.push(Buffer.from(chunk.subarray(0, remaining)));
    buf.keptBytes += remaining;
    buf.truncated = true;
  } else {
    buf.chunks.push(Buffer.from(chunk));
    buf.keptBytes += chunk.length;
  }
}

function finalizeCappedText(
  buf: CappedBuffer,
  maxOutputBytes: number,
  extraSecrets: Array<string | undefined>
): { text: string; truncated: boolean } {
  const combined = Buffer.concat(buf.chunks, buf.keptBytes).toString('utf8');
  const redacted = redactSecrets(combined, extraSecrets);
  const redactedBytes = Buffer.byteLength(redacted, 'utf8');
  if (!buf.truncated && redactedBytes <= maxOutputBytes) {
    return { text: redacted, truncated: false };
  }
  // Trim cleanly without exceeding maxOutputBytes
  const trimmedBuf = Buffer.from(redacted, 'utf8').subarray(0, maxOutputBytes);
  return { text: trimmedBuf.toString('utf8'), truncated: true };
}

/**
 * Runs a single pre-resolved executable with `shell: false`, minimal env,
 * closed stdin, separate capped/redacted stdout and stderr streams, timeout,
 * AbortSignal cancellation, and full process-tree cleanup.
 */
export async function runBoundedProcess(
  options: RunBoundedProcessOptions
): Promise<RunBoundedProcessResult> {
  registerExitCleanupHook();

  const startedAt = Date.now();
  const maxOutputBytes = Math.max(256, options.maxOutputBytes ?? DEFAULT_COMMAND_OUTPUT_CAP_BYTES);
  const captureBytes = maxOutputBytes + REDACTION_OVERLAP_BYTES;
  const extraSecrets = options.extraSecrets ?? [];

  for (const arg of options.args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new ProcessSecurityError(
        'Process arguments must be strings without null bytes.',
        'INVALID_ARGUMENTS'
      );
    }
  }

  if (options.abortSignal?.aborted) {
    return {
      pid: null,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutBytesRead: 0,
      stderrBytesRead: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: true,
      processTreeKilled: true,
      durationMs: Date.now() - startedAt,
    };
  }

  const stdoutBuf: CappedBuffer = { chunks: [], keptBytes: 0, totalBytes: 0, truncated: false };
  const stderrBuf: CappedBuffer = { chunks: [], keptBytes: 0, totalBytes: 0, truncated: false };

  let child: ChildProcess;
  try {
    child = spawn(options.resolvedPath, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      // On POSIX, a dedicated process group allows killing all descendants with kill(-pid).
      // We never unref() and always wait/terminate before returning.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  } catch (err: any) {
    return {
      pid: null,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutBytesRead: 0,
      stderrBytesRead: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: false,
      cancelled: false,
      processTreeKilled: true,
      durationMs: Date.now() - startedAt,
      spawnError: redactSecrets(err?.message || 'Failed to spawn process.', extraSecrets),
    };
  }

  const pid = typeof child.pid === 'number' ? child.pid : null;
  if (pid !== null) {
    activeChildPids.add(pid);
    options.onSpawn?.(pid);
  }

  let timedOut = false;
  let cancelled = false;
  let processTreeKilled = true;
  let killPromise: Promise<boolean> | null = null;
  let spawnError: string | undefined;

  const triggerKill = (reason: 'timeout' | 'cancel'): Promise<boolean> => {
    if (reason === 'timeout') timedOut = true;
    else cancelled = true;
    if (!killPromise) {
      killPromise =
        pid !== null
          ? terminateProcessTree(pid, { graceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS })
          : Promise.resolve(true);
      killPromise.then((ok) => {
        processTreeKilled = ok;
      });
    }
    return killPromise;
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    appendCapped(stdoutBuf, chunk, captureBytes);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    appendCapped(stderrBuf, chunk, captureBytes);
  });

  let timeoutTimer: NodeJS.Timeout | undefined;
  let timeoutEscapeTimer: NodeJS.Timeout | undefined;
  let abortEscapeTimer: NodeJS.Timeout | undefined;
  let settleFn: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  const onAbort = () => {
    void triggerKill('cancel').finally(() => {
      if (!abortEscapeTimer) {
        abortEscapeTimer = setTimeout(() => settleFn?.(null, null), 250);
      }
    });
  };

  try {
    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        let settled = false;
        const finish = (code: number | null, signal: NodeJS.Signals | null) => {
          if (settled) return;
          settled = true;
          resolve({ code, signal });
        };
        settleFn = finish;

        child.once('error', (err) => {
          spawnError = redactSecrets(err?.message || 'Failed to execute process.', extraSecrets);
          finish(null, null);
        });
        child.once('close', (code, signal) => {
          finish(code, signal);
        });

        timeoutTimer = setTimeout(() => {
          void triggerKill('timeout').finally(() => {
            // Do not hang forever if a grandchild keeps an inherited stdio descriptor open
            if (!timeoutEscapeTimer) {
              timeoutEscapeTimer = setTimeout(() => finish(null, null), 250);
            }
          });
        }, Math.max(10, options.timeoutMs));

        if (options.abortSignal) {
          if (options.abortSignal.aborted) {
            onAbort();
          } else {
            options.abortSignal.addEventListener('abort', onAbort, { once: true });
          }
        }
      }
    );

    if (killPromise) {
      processTreeKilled = await killPromise;
    }

    const out = finalizeCappedText(stdoutBuf, maxOutputBytes, extraSecrets);
    const err = finalizeCappedText(stderrBuf, maxOutputBytes, extraSecrets);

    return {
      pid,
      exitCode: exitResult.code,
      signal: exitResult.signal,
      stdout: out.text,
      stderr: err.text,
      stdoutBytesRead: stdoutBuf.totalBytes,
      stderrBytesRead: stderrBuf.totalBytes,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
      timedOut,
      cancelled,
      processTreeKilled,
      durationMs: Date.now() - startedAt,
      ...(spawnError ? { spawnError } : {}),
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (timeoutEscapeTimer) clearTimeout(timeoutEscapeTimer);
    if (abortEscapeTimer) clearTimeout(abortEscapeTimer);
    if (options.abortSignal) {
      options.abortSignal.removeEventListener('abort', onAbort);
    }
    if (pid !== null) {
      activeChildPids.delete(pid);
    }
  }
}
