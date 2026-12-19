import path from 'path';
import { SandboxError, type FilesystemSandbox } from '../sandbox.js';
import { inspectWorkspaceGitSafety } from './gitTools.js';
import {
  ToolValidationError,
  throwIfToolAborted,
  type RegisteredTool,
} from './toolRegistry.js';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.opencode',
  '__pycache__',
  '.venv',
  'venv',
  'target',
]);

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript (React)',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript (React)',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.py': 'Python',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java',
  '.kt': 'Kotlin',
  '.cs': 'C#',
  '.c': 'C',
  '.h': 'C/C++ Header',
  '.cpp': 'C++',
  '.hpp': 'C++ Header',
  '.rb': 'Ruby',
  '.php': 'PHP',
  '.swift': 'Swift',
  '.sql': 'SQL',
  '.html': 'HTML',
  '.css': 'CSS',
  '.scss': 'SCSS',
  '.json': 'JSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.toml': 'TOML',
  '.md': 'Markdown',
  '.sh': 'Shell',
  '.ps1': 'PowerShell',
};

const MAX_SCAN_FILES = 600;
const MAX_SCAN_DIRS = 300;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;

interface ScannedFile {
  relPath: string;
  size: number;
}

function walkWorkspaceFiles(
  sandbox: FilesystemSandbox,
  startRel: string = '.',
  options: { maxFiles?: number; maxDirs?: number; abortSignal?: AbortSignal } = {}
): { files: ScannedFile[]; truncated: boolean } {
  const maxFiles = options.maxFiles ?? MAX_SCAN_FILES;
  const maxDirs = options.maxDirs ?? MAX_SCAN_DIRS;
  const files: ScannedFile[] = [];
  let dirsVisited = 0;
  let truncated = false;

  const walk = (relDir: string) => {
    throwIfToolAborted(options.abortSignal, true);
    if (files.length >= maxFiles || dirsVisited >= maxDirs) {
      truncated = true;
      return;
    }
    dirsVisited++;
    let entries;
    try {
      entries = sandbox.listDirectory(relDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      throwIfToolAborted(options.abortSignal, true);
      if (entry.isSymlink) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const childRel = relDir === '.' ? entry.name : path.posix.join(relDir, entry.name);
      if (entry.isDirectory) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(childRel);
        }
        continue;
      }
      files.push({ relPath: childRel, size: entry.size });
    }
  };

  walk(startRel);
  return { files, truncated };
}

function safeReadTextIfExists(sandbox: FilesystemSandbox, relPath: string): string | null {
  try {
    const info = sandbox.inspectFile(relPath);
    if (!info.exists || !info.isFile) return null;
    return sandbox.readFile(relPath);
  } catch {
    return null;
  }
}

function parsePackageJsonSafe(sandbox: FilesystemSandbox): Record<string, any> | null {
  const raw = safeReadTextIfExists(sandbox, 'package.json');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function detectLanguagesInWorkspace(
  sandbox: FilesystemSandbox,
  abortSignal?: AbortSignal
): {
  primaryLanguage: string | null;
  languages: Array<{ language: string; fileCount: number; bytes: number; percentage: number }>;
  totalFilesScanned: number;
  truncated: boolean;
} {
  const { files, truncated } = walkWorkspaceFiles(sandbox, '.', { abortSignal });
  const counts = new Map<string, { fileCount: number; bytes: number }>();

  for (const file of files) {
    const ext = path.posix.extname(file.relPath).toLowerCase();
    const lang = EXTENSION_LANGUAGE_MAP[ext];
    if (!lang) continue;
    const prev = counts.get(lang) ?? { fileCount: 0, bytes: 0 };
    prev.fileCount += 1;
    prev.bytes += file.size;
    counts.set(lang, prev);
  }

  const totalMatched = Array.from(counts.values()).reduce((sum, item) => sum + item.fileCount, 0);
  const languages = Array.from(counts.entries())
    .map(([language, stats]) => ({
      language,
      fileCount: stats.fileCount,
      bytes: stats.bytes,
      percentage: totalMatched > 0 ? Math.round((stats.fileCount / totalMatched) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.fileCount - a.fileCount || b.bytes - a.bytes);

  const nonCodeLanguages = new Set(['JSON', 'YAML', 'TOML', 'Markdown', 'HTML', 'CSS', 'SCSS']);
  const primaryCandidate = languages.find((l) => !nonCodeLanguages.has(l.language)) ?? languages[0];

  return {
    primaryLanguage: primaryCandidate?.language ?? null,
    languages,
    totalFilesScanned: files.length,
    truncated,
  };
}

function detectFrameworksInWorkspace(
  sandbox: FilesystemSandbox
): {
  frameworks: Array<{ name: string; category: string; evidence: string }>;
  testRunners: Array<{ name: string; evidence: string }>;
  packageManager: string | null;
} {
  const frameworks: Array<{ name: string; category: string; evidence: string }> = [];
  const testRunners: Array<{ name: string; evidence: string }> = [];
  const seenFramework = new Set<string>();
  const seenRunner = new Set<string>();

  const addFramework = (name: string, category: string, evidence: string) => {
    if (seenFramework.has(name)) return;
    seenFramework.add(name);
    frameworks.push({ name, category, evidence });
  };
  const addRunner = (name: string, evidence: string) => {
    if (seenRunner.has(name)) return;
    seenRunner.add(name);
    testRunners.push({ name, evidence });
  };

  let topEntries: string[] = [];
  try {
    topEntries = sandbox.listDirectory('.').filter((e) => !e.isSymlink).map((e) => e.name);
  } catch {
    topEntries = [];
  }
  const entrySet = new Set(topEntries);

  let packageManager: string | null = null;
  if (entrySet.has('pnpm-lock.yaml')) packageManager = 'pnpm';
  else if (entrySet.has('yarn.lock')) packageManager = 'yarn';
  else if (entrySet.has('bun.lockb') || entrySet.has('bun.lock')) packageManager = 'bun';
  else if (entrySet.has('package-lock.json')) packageManager = 'npm';

  const pkg = parsePackageJsonSafe(sandbox);
  if (pkg) {
    const allDeps: Record<string, string> = {
      ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
      ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
    };
    const depChecks: Array<[string, string, string]> = [
      ['next', 'Next.js', 'fullstack'],
      ['nuxt', 'Nuxt', 'fullstack'],
      ['react', 'React', 'frontend'],
      ['vue', 'Vue', 'frontend'],
      ['svelte', 'Svelte', 'frontend'],
      ['astro', 'Astro', 'frontend'],
      ['@angular/core', 'Angular', 'frontend'],
      ['express', 'Express', 'backend'],
      ['fastify', 'Fastify', 'backend'],
      ['hono', 'Hono', 'backend'],
      ['@nestjs/core', 'NestJS', 'backend'],
      ['vite', 'Vite', 'build'],
      ['tailwindcss', 'Tailwind CSS', 'styling'],
      ['typescript', 'TypeScript', 'tooling'],
    ];
    for (const [dep, name, category] of depChecks) {
      if (dep in allDeps) {
        addFramework(name, category, `package.json dependency '${dep}' (${String(allDeps[dep])})`);
      }
    }
    const runnerChecks: Array<[string, string]> = [
      ['vitest', 'Vitest'],
      ['jest', 'Jest'],
      ['mocha', 'Mocha'],
      ['playwright', 'Playwright'],
      ['@playwright/test', 'Playwright'],
      ['cypress', 'Cypress'],
    ];
    for (const [dep, name] of runnerChecks) {
      if (dep in allDeps) {
        addRunner(name, `package.json dependency '${dep}'`);
      }
    }
    const testScript = typeof pkg.scripts?.test === 'string' ? pkg.scripts.test : '';
    if (testScript.includes('--test') && testScript.includes('node')) {
      addRunner('Node test runner', `package.json scripts.test`);
    } else if (testScript.includes('tsx') && testScript.includes('--test')) {
      addRunner('Node test runner (tsx)', `package.json scripts.test`);
    }
  }

  for (const entry of topEntries) {
    if (/^vite\.config\./i.test(entry)) addFramework('Vite', 'build', entry);
    if (/^next\.config\./i.test(entry)) addFramework('Next.js', 'fullstack', entry);
    if (/^tailwind\.config\./i.test(entry)) addFramework('Tailwind CSS', 'styling', entry);
    if (entry === 'tsconfig.json') addFramework('TypeScript', 'tooling', entry);
  }

  const pyproject = safeReadTextIfExists(sandbox, 'pyproject.toml');
  const requirements = safeReadTextIfExists(sandbox, 'requirements.txt');
  const pyText = `${pyproject ?? ''}\n${requirements ?? ''}`.toLowerCase();
  if (pyproject || requirements) {
    if (/\bdjango\b/.test(pyText)) addFramework('Django', 'backend', 'Python manifest');
    if (/\bfastapi\b/.test(pyText)) addFramework('FastAPI', 'backend', 'Python manifest');
    if (/\bflask\b/.test(pyText)) addFramework('Flask', 'backend', 'Python manifest');
    if (/\bpytest\b/.test(pyText)) addRunner('pytest', 'Python manifest');
    if (!packageManager) packageManager = entrySet.has('poetry.lock') ? 'poetry' : 'pip';
  }

  const cargoToml = safeReadTextIfExists(sandbox, 'Cargo.toml');
  if (cargoToml) {
    addFramework('Cargo / Rust', 'tooling', 'Cargo.toml');
    addRunner('cargo test', 'Cargo.toml');
    if (!packageManager) packageManager = 'cargo';
  }

  const goMod = safeReadTextIfExists(sandbox, 'go.mod');
  if (goMod) {
    addFramework('Go Modules', 'tooling', 'go.mod');
    addRunner('go test', 'go.mod');
    if (!packageManager) packageManager = 'go';
  }

  return { frameworks, testRunners, packageManager };
}

function parseRequirementsTxt(text: string): Record<string, string> {
  const deps: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line || line.startsWith('-')) continue;
    const match = line.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(.*)$/);
    if (match) {
      deps[match[1]] = match[2].trim() || '*';
    }
  }
  return deps;
}

function parseGoModRequires(text: string): Record<string, string> {
  const deps: Record<string, string> = {};
  let inBlock = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('//')[0].trim();
    if (!line) continue;
    if (line === 'require (') {
      inBlock = true;
      continue;
    }
    if (inBlock && line === ')') {
      inBlock = false;
      continue;
    }
    const candidate = inBlock ? line : line.startsWith('require ') ? line.slice('require '.length).trim() : '';
    if (!candidate) continue;
    const parts = candidate.split(/\s+/);
    if (parts.length >= 2) {
      deps[parts[0]] = parts[1];
    }
  }
  return deps;
}

function parseCargoTomlDeps(text: string): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
} {
  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {};
  let section = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'dependencies' && section !== 'dev-dependencies') continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const name = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (section === 'dependencies') dependencies[name] = val;
    else devDependencies[name] = val;
  }
  return { dependencies, devDependencies };
}

function parsePyprojectDeps(text: string): string[] {
  const deps: string[] = [];
  const blockMatch = text.match(/dependencies\s*=\s*\[([\s\S]*?)\]/i);
  if (blockMatch) {
    for (const m of blockMatch[1].matchAll(/["']([^"']+)["']/g)) {
      deps.push(m[1]);
    }
  }
  return deps;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .trim()
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__DOUBLE_STAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__DOUBLE_STAR__/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function summarizeDirectoryTree(
  sandbox: FilesystemSandbox,
  relDir: string = '.',
  depth: number = 0,
  maxDepth: number = 2,
  maxEntries: number = 80
): Array<{ path: string; isDirectory: boolean; size: number }> {
  if (depth > maxDepth) return [];
  const results: Array<{ path: string; isDirectory: boolean; size: number }> = [];
  let entries;
  try {
    entries = sandbox.listDirectory(relDir);
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (results.length >= maxEntries) break;
    if (entry.isSymlink) continue;
    const childRel = relDir === '.' ? entry.name : path.posix.join(relDir, entry.name);
    if (entry.isDirectory && IGNORED_DIRS.has(entry.name)) {
      results.push({ path: `${childRel}/`, isDirectory: true, size: 0 });
      continue;
    }
    results.push({
      path: entry.isDirectory ? `${childRel}/` : childRel,
      isDirectory: entry.isDirectory,
      size: entry.size,
    });
    if (entry.isDirectory && depth < maxDepth && results.length < maxEntries) {
      results.push(
        ...summarizeDirectoryTree(sandbox, childRel, depth + 1, maxDepth, maxEntries - results.length)
      );
    }
  }
  return results;
}

export function createProjectExplorationTools(): RegisteredTool<any>[] {
  const inspectProjectTool: RegisteredTool<{ maxDepth: number }> = {
    name: 'inspect_project',
    description:
      'Returns a structured workspace overview including directory tree, primary languages, detected frameworks, git status/safety summary, and agent-owned file modification counts.',
    parameters: {
      type: 'object',
      properties: {
        maxDepth: { type: 'integer', description: 'Directory summary depth (1..3, default 2).' },
      },
    },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: 10_000,
    maxOutputChars: 14_000,
    validateArgs(raw) {
      let maxDepth = 2;
      if (raw.maxDepth !== undefined) {
        if (
          typeof raw.maxDepth !== 'number' ||
          !Number.isInteger(raw.maxDepth) ||
          raw.maxDepth < 1 ||
          raw.maxDepth > 3
        ) {
          throw new ToolValidationError("Field 'maxDepth' must be an integer between 1 and 3.");
        }
        maxDepth = raw.maxDepth;
      }
      return { maxDepth };
    },
    describeAction() {
      return { intendedAction: 'Inspect project structure, languages, frameworks, and git safety' };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const project = ctx.taskStore
        .getDatabase()
        .prepare(`SELECT id, name, root_path, created_at, updated_at FROM projects WHERE id = ?`)
        .get(ctx.projectId) as Record<string, any> | undefined;
      const tree = summarizeDirectoryTree(ctx.sandbox, '.', 0, args.maxDepth, 80);
      const langSummary = detectLanguagesInWorkspace(ctx.sandbox, ctx.abortSignal);
      const frameworkSummary = detectFrameworksInWorkspace(ctx.sandbox);
      const gitSafety = inspectWorkspaceGitSafety(ctx.sandbox, '.');
      const modifications = ctx.taskStore.getFileModificationsForProject(ctx.projectId);

      return {
        project: project || { id: ctx.projectId },
        primaryLanguage: langSummary.primaryLanguage,
        languages: langSummary.languages.slice(0, 8),
        frameworks: frameworkSummary.frameworks,
        testRunners: frameworkSummary.testRunners,
        packageManager: frameworkSummary.packageManager,
        git: {
          isGitRepo: gitSafety.isGitRepo,
          configSafe: gitSafety.safe,
          ...(gitSafety.findings.length > 0 ? { unsafeSettingsCount: gitSafety.findings.length } : {}),
        },
        directorySummary: tree,
        agentOwnedModificationsCount: modifications.length,
      };
    },
  };

  const detectLanguageTool: RegisteredTool<Record<string, never>> = {
    name: 'detect_language',
    description: 'Detects programming languages present in the workspace by file extension and size.',
    parameters: { type: 'object', properties: {} },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: 10_000,
    maxOutputChars: 8_000,
    validateArgs() {
      return {};
    },
    describeAction() {
      return { intendedAction: 'Detect languages in workspace' };
    },
    async execute(_args, ctx) {
      return detectLanguagesInWorkspace(ctx.sandbox, ctx.abortSignal);
    },
  };

  const detectFrameworkTool: RegisteredTool<Record<string, never>> = {
    name: 'detect_framework',
    description: 'Detects web/backend frameworks, build tools, test runners, and package manager from workspace manifests.',
    parameters: { type: 'object', properties: {} },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: 10_000,
    maxOutputChars: 8_000,
    validateArgs() {
      return {};
    },
    describeAction() {
      return { intendedAction: 'Detect frameworks and test runners in workspace' };
    },
    async execute(_args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      return detectFrameworksInWorkspace(ctx.sandbox);
    },
  };

  const inspectDependenciesTool: RegisteredTool<Record<string, never>> = {
    name: 'inspect_dependencies',
    description:
      'Reads local dependency manifests (package.json, pyproject.toml, requirements.txt, go.mod, Cargo.toml) without network access.',
    parameters: { type: 'object', properties: {} },
    permissionLevel: 'inspect',
    isMutating: false,
    timeoutMs: 10_000,
    maxOutputChars: 16_000,
    validateArgs() {
      return {};
    },
    describeAction() {
      return { intendedAction: 'Inspect local dependency manifests' };
    },
    async execute(_args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const manifests: string[] = [];
      const result: Record<string, unknown> = { manifests };

      const pkg = parsePackageJsonSafe(ctx.sandbox);
      if (pkg) {
        manifests.push('package.json');
        result.node = {
          name: typeof pkg.name === 'string' ? pkg.name : null,
          version: typeof pkg.version === 'string' ? pkg.version : null,
          type: typeof pkg.type === 'string' ? pkg.type : null,
          scripts: pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {},
          dependencies: pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {},
          devDependencies:
            pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {},
        };
      }

      const requirements = safeReadTextIfExists(ctx.sandbox, 'requirements.txt');
      const pyproject = safeReadTextIfExists(ctx.sandbox, 'pyproject.toml');
      if (requirements || pyproject) {
        if (requirements) manifests.push('requirements.txt');
        if (pyproject) manifests.push('pyproject.toml');
        result.python = {
          requirementsTxt: requirements ? parseRequirementsTxt(requirements) : {},
          pyprojectDependencies: pyproject ? parsePyprojectDeps(pyproject) : [],
        };
      }

      const goMod = safeReadTextIfExists(ctx.sandbox, 'go.mod');
      if (goMod) {
        manifests.push('go.mod');
        result.go = {
          requires: parseGoModRequires(goMod),
        };
      }

      const cargoToml = safeReadTextIfExists(ctx.sandbox, 'Cargo.toml');
      if (cargoToml) {
        manifests.push('Cargo.toml');
        result.rust = parseCargoTomlDeps(cargoToml);
      }

      return result;
    },
  };

  const searchCodeTool: RegisteredTool<{
    query: string;
    path: string;
    extensions?: string[];
    fileGlob?: string;
    isRegex: boolean;
    caseSensitive: boolean;
    maxResults: number;
  }> = {
    name: 'search_code',
    description:
      'Searches authorized workspace source files with optional extension/glob filters, regex support, and bounded results.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text or regex pattern.' },
        path: { type: 'string', description: 'Relative starting path (defaults to ".").' },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file extensions filter (e.g. [".ts", ".tsx"]).',
        },
        fileGlob: { type: 'string', description: 'Optional glob filter matched against relative path.' },
        isRegex: { type: 'boolean', description: 'Interpret query as RegExp (default false).' },
        caseSensitive: { type: 'boolean', description: 'Match case sensitively (default false).' },
        maxResults: { type: 'integer', description: 'Maximum matching lines (1..200, default 50).' },
      },
      required: ['query'],
    },
    permissionLevel: 'search',
    isMutating: false,
    timeoutMs: 10_000,
    maxOutputChars: 16_000,
    validateArgs(raw) {
      if (typeof raw.query !== 'string' || raw.query.trim().length === 0) {
        throw new ToolValidationError("Field 'query' must be a non-empty string.");
      }
      if (raw.path !== undefined && typeof raw.path !== 'string') {
        throw new ToolValidationError("Field 'path' must be a string.");
      }
      const isRegex = Boolean(raw.isRegex);
      const caseSensitive = Boolean(raw.caseSensitive);
      if (raw.isRegex !== undefined && typeof raw.isRegex !== 'boolean') {
        throw new ToolValidationError("Field 'isRegex' must be a boolean.");
      }
      if (raw.caseSensitive !== undefined && typeof raw.caseSensitive !== 'boolean') {
        throw new ToolValidationError("Field 'caseSensitive' must be a boolean.");
      }
      if (isRegex) {
        if (raw.query.length > 200) {
          throw new ToolValidationError('Regex pattern exceeds maximum allowed length of 200 characters.');
        }
        try {
          new RegExp(raw.query, caseSensitive ? '' : 'i');
        } catch {
          throw new ToolValidationError('Invalid regular expression in query.');
        }
      }
      let extensions: string[] | undefined;
      if (raw.extensions !== undefined) {
        if (!Array.isArray(raw.extensions) || !raw.extensions.every((x) => typeof x === 'string')) {
          throw new ToolValidationError("Field 'extensions' must be an array of strings.");
        }
        extensions = raw.extensions
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
          .map((e) => (e.startsWith('.') ? e : `.${e}`));
      }
      let fileGlob: string | undefined;
      if (raw.fileGlob !== undefined) {
        if (typeof raw.fileGlob !== 'string') {
          throw new ToolValidationError("Field 'fileGlob' must be a string.");
        }
        if (raw.fileGlob.trim().length > 160) {
          throw new ToolValidationError("Field 'fileGlob' exceeds maximum length of 160 characters.");
        }
        fileGlob = raw.fileGlob.trim() || undefined;
      }
      let maxResults = 50;
      if (raw.maxResults !== undefined) {
        if (
          typeof raw.maxResults !== 'number' ||
          !Number.isInteger(raw.maxResults) ||
          raw.maxResults < 1
        ) {
          throw new ToolValidationError("Field 'maxResults' must be a positive integer.");
        }
        maxResults = Math.min(200, raw.maxResults);
      }
      return {
        query: raw.query,
        path: raw.path && raw.path.trim() ? raw.path.trim() : '.',
        extensions,
        fileGlob,
        isRegex,
        caseSensitive,
        maxResults,
      };
    },
    describeAction(args) {
      return {
        targetFile: args.path,
        intendedAction: `Search code under '${args.path}' for '${args.query}'`,
      };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const info = ctx.sandbox.inspectFile(args.path);
      if (!info.exists) {
        throw new SandboxError(`Search path does not exist: ${args.path}`);
      }

      const extSet = args.extensions && args.extensions.length > 0 ? new Set(args.extensions) : null;
      const globRe = args.fileGlob ? globToRegExp(args.fileGlob) : null;
      const regex = args.isRegex ? new RegExp(args.query, args.caseSensitive ? '' : 'i') : null;
      const needle = args.caseSensitive ? args.query : args.query.toLowerCase();

      const candidateFiles: ScannedFile[] = info.isFile
        ? [{ relPath: args.path.replace(/\\/g, '/'), size: info.size }]
        : walkWorkspaceFiles(ctx.sandbox, args.path, {
            maxFiles: MAX_SCAN_FILES,
            maxDirs: MAX_SCAN_DIRS,
            abortSignal: ctx.abortSignal,
          }).files;

      const matches: Array<{ file: string; line: number; text: string }> = [];
      let scannedFiles = 0;

      for (const file of candidateFiles) {
        throwIfToolAborted(ctx.abortSignal, true);
        if (matches.length >= args.maxResults) break;
        if (file.size > MAX_SEARCH_FILE_BYTES) continue;
        if (extSet && !extSet.has(path.posix.extname(file.relPath).toLowerCase())) continue;
        if (globRe && !globRe.test(file.relPath)) continue;

        scannedFiles++;
        let content: string;
        try {
          content = ctx.sandbox.readFile(file.relPath);
        } catch {
          continue;
        }
        if (content.includes('\0')) continue;
        const lines = content.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (idx % 100 === 0) throwIfToolAborted(ctx.abortSignal, true);
          const lineText = lines[idx];
          const hit = regex
            ? regex.test(lineText)
            : (args.caseSensitive ? lineText : lineText.toLowerCase()).includes(needle);
          if (hit) {
            matches.push({
              file: file.relPath,
              line: idx + 1,
              text: lineText.slice(0, 300),
            });
            if (matches.length >= args.maxResults) break;
          }
        }
      }

      return {
        query: args.query,
        path: args.path,
        scannedFiles,
        matchCount: matches.length,
        truncated: matches.length >= args.maxResults,
        matches,
      };
    },
  };

  return [
    inspectProjectTool,
    detectLanguageTool,
    detectFrameworkTool,
    inspectDependenciesTool,
    searchCodeTool,
  ];
}
