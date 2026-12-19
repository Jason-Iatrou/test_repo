import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDatabase } from './db.js';
import {
  inspectWorkspaceGitSafety,
  scanGitAttributesText,
  scanGitConfigText,
} from './agent/gitTools.js';
import {
  buildMinimalCommandEnv,
  buildTreeKillPlan,
  resolveExecutablePath,
  runBoundedProcess,
} from './agent/processSecurity.js';
import { TaskStore } from './agent/taskStore.js';
import { createDefaultToolRegistry } from './agent/tools.js';
import type { ToolExecutionContext } from './agent/toolRegistry.js';
import { FilesystemSandbox } from './sandbox.js';
import { SessionService } from './sessionService.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHarness(workspaceRoot: string) {
  const dbDir = createTempDir('opencode-p3s1-db-');
  const dbPath = path.join(dbDir, 'test.sqlite');
  const db = createDatabase(dbPath);
  const sessionService = new SessionService(db);
  const taskStore = new TaskStore(db);
  const project = sessionService.createProject('Phase3Stage1', workspaceRoot);
  const session = sessionService.createSession(
    project.id,
    'Stage 1 Test',
    'gemini',
    'gemini-test',
    undefined,
    'read_only'
  );
  const task = taskStore.createTask({
    sessionId: session.id,
    goal: 'Inspect repo',
    permissionMode: 'read_only',
  });
  const registry = createDefaultToolRegistry();
  const sandbox = new FilesystemSandbox(workspaceRoot);
  const ctx: ToolExecutionContext = {
    projectId: project.id,
    sessionId: session.id,
    taskId: task.id,
    operationId: 'op-test',
    sandbox,
    taskStore,
  };
  const cleanup = () => {
    db.close();
    fs.rmSync(dbDir, { recursive: true, force: true });
  };
  return { registry, ctx, sandbox, taskStore, sessionService, project, session, task, cleanup };
}

function findSystemGit(): string | null {
  try {
    const env = buildMinimalCommandEnv();
    const dummy = createTempDir('opencode-git-probe-');
    try {
      const res = resolveExecutablePath('git', {
        minimalEnv: env,
        workspaceRoot: dummy,
        cwd: dummy,
      });
      return res.resolvedPath;
    } finally {
      fs.rmSync(dummy, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

function runGitInit(gitExe: string, repoDir: string, args: string[]): void {
  execFileSync(gitExe, args, {
    cwd: repoDir,
    env: {
      ...buildMinimalCommandEnv(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
    stdio: 'pipe',
  });
}

test('Stage 1: minimal environment allowlist excludes secrets on Linux and Windows', () => {
  const fakeEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    WINDIR: 'C:\\Windows',
    HOME: '/home/secret-user',
    USERPROFILE: 'C:\\Users\\secret-user',
    GEMINI_API_KEY: 'AIzaSyTESTSECRETKEYVALUE1234567890',
    OPENCODE_API_TOKEN: 'opencode-secret-token-value',
    OPENCODE_CUSTOM: 'should-not-leak',
    CUSTOM_API_KEY: 'custom-key-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    GITHUB_TOKEN: 'ghp_secret',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    DATABASE_PASSWORD: 'db-password',
  };

  const posixEnv = buildMinimalCommandEnv({
    platform: 'linux',
    sourceEnv: fakeEnv,
    safeTempDir: '/tmp/safe-tmp',
    safeHomeDir: '/tmp/safe-home',
  });
  assert.equal(posixEnv.PATH, '/usr/bin:/bin');
  assert.equal(posixEnv.HOME, '/tmp/safe-home');
  assert.equal(posixEnv.TMPDIR, '/tmp/safe-tmp');
  assert.equal(posixEnv.NO_COLOR, '1');
  for (const blocked of [
    'GEMINI_API_KEY',
    'OPENCODE_API_TOKEN',
    'OPENCODE_CUSTOM',
    'CUSTOM_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'GITHUB_TOKEN',
    'SSH_AUTH_SOCK',
    'DATABASE_PASSWORD',
  ]) {
    assert.equal(blocked in posixEnv, false, `Expected ${blocked} to be excluded on POSIX`);
  }

  const { PATH: _omitPosixPath, ...winSourceEnv } = fakeEnv;
  const winEnv = buildMinimalCommandEnv({
    platform: 'win32',
    sourceEnv: { ...winSourceEnv, Path: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd' },
    safeTempDir: 'C:\\Temp\\safe',
  });
  assert.equal(winEnv.SystemRoot, 'C:\\Windows');
  assert.equal(winEnv.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winEnv.PATH, 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd');
  assert.equal(winEnv.TEMP, 'C:\\Temp\\safe');
  assert.equal('USERPROFILE' in winEnv, false);
  assert.equal('GEMINI_API_KEY' in winEnv, false);
  assert.equal('OPENCODE_API_TOKEN' in winEnv, false);

  assert.throws(
    () => buildMinimalCommandEnv({ extraFixed: { GEMINI_API_KEY: 'nope' } }),
    /blocked secret/i
  );
});

test('Stage 1: executable resolver excludes workspace, cwd, and relative PATH entries (POSIX and Windows logic)', () => {
  const winWs = 'C:\\Users\\Dev\\Workspace';
  const winCwd = 'C:\\Users\\Dev\\Workspace\\sub';
  const winSysGit = 'C:\\Program Files\\Git\\cmd\\git.exe';
  const winPlantedGit = 'C:\\Users\\Dev\\Workspace\\sub\\git.exe';

  const winResult = resolveExecutablePath('git', {
    platform: 'win32',
    workspaceRoot: winWs,
    cwd: winCwd,
    minimalEnv: {
      PATH: `.;;${winWs};${winCwd};c:\\users\\dev\\workspace\\tools;C:\\Program Files\\Git\\cmd`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    },
    isExecutableFile: (candidate) => {
      const lower = candidate.toLowerCase();
      return lower === winPlantedGit.toLowerCase() || lower === winSysGit.toLowerCase();
    },
    realpathFn: (p) => p,
  });

  assert.equal(winResult.resolvedPath.toLowerCase(), winSysGit.toLowerCase());
  assert.ok(winResult.skippedDirs.some((d) => d.reason.includes('empty PATH')));
  assert.ok(winResult.skippedDirs.some((d) => d.reason.includes('relative PATH')));
  assert.ok(winResult.skippedDirs.some((d) => d.dir.toLowerCase() === winCwd.toLowerCase()));

  assert.throws(
    () =>
      resolveExecutablePath('.\\git.exe', {
        platform: 'win32',
        workspaceRoot: winWs,
        cwd: winCwd,
        minimalEnv: { PATH: 'C:\\Program Files\\Git\\cmd', PATHEXT: '.EXE' },
        isExecutableFile: () => true,
        realpathFn: (p) => p,
      }),
    /Relative executable path/i
  );

  assert.throws(
    () =>
      resolveExecutablePath(winPlantedGit, {
        platform: 'win32',
        workspaceRoot: winWs,
        cwd: winCwd,
        minimalEnv: { PATH: 'C:\\Program Files\\Git\\cmd', PATHEXT: '.EXE' },
        isExecutableFile: () => true,
        realpathFn: (p) => p,
      }),
    /inside workspace or cwd/i
  );

  const winPlan = buildTreeKillPlan(4321, 'win32');
  assert.equal(winPlan.strategy, 'windows_taskkill');
  assert.equal(winPlan.helperCommand, 'taskkill');
  assert.deepEqual(winPlan.helperArgs, ['/T', '/F', '/PID', '4321']);

  const posixPlan = buildTreeKillPlan(4321, 'linux');
  assert.equal(posixPlan.strategy, 'posix_process_group');
  assert.equal(posixPlan.targetPid, -4321);
});

test('Stage 1: git config and .gitattributes scanners catch all executable directives', () => {
  const cleanConfig = `
[core]
  repositoryformatversion = 0
  filemode = true
  bare = false
  logallrefupdates = true
`;
  assert.deepEqual(scanGitConfigText(cleanConfig, '.git/config'), []);

  const badSnippets: Array<[string, string]> = [
    ['[filter "evil"]\n  clean = touch x', 'filter'],
    ['[core]\n  fsmonitor = /tmp/evil.sh', 'fsmonitor'],
    ['[core]\n  sshCommand = sh -c evil', 'sshcommand'],
    ['[core]\n  pager = sh -c evil', 'pager'],
    ['[core]\n  hooksPath = .githooks', 'hookspath'],
    ['[core]\n  attributesFile = /tmp/evil.attr', 'attributesfile'],
    ['[diff "evil"]\n  command = /tmp/evil.sh', 'diff'],
    ['[diff "evil"]\n  textconv = /tmp/evil.sh', 'diff'],
    ['[diff]\n  external = /tmp/evil.sh', 'diff'],
    ['[include]\n  path = ../outside.cfg', 'include'],
    ['[includeIf "gitdir:/"]\n  path = ../outside.cfg', 'includeif'],
    ['[alias]\n  st = !echo pwned', 'alias'],
    ['[pager]\n  diff = /tmp/evil.sh', 'pager'],
    ['[merge "evil"]\n  driver = /tmp/evil.sh', 'merge'],
    ['[credential]\n  helper = /tmp/evil.sh', 'credential'],
    ['[gpg]\n  program = /tmp/evil.sh', 'gpg'],
    ['[remote "origin"]\n  uploadpack = /tmp/evil.sh', 'remote'],
  ];

  for (const [snippet, expected] of badSnippets) {
    const findings = scanGitConfigText(snippet, '.git/config');
    assert.ok(findings.length > 0, `Expected finding for snippet containing ${expected}`);
    assert.ok(
      findings.some((f) => `${f.directive} ${f.reason}`.toLowerCase().includes(expected)),
      `Expected finding matching '${expected}', got: ${JSON.stringify(findings)}`
    );
  }

  assert.deepEqual(scanGitAttributesText('# comment\n*.ts text eol=lf\n*.bin -filter\n*.png !filter\n', '.gitattributes'), []);
  const attrFindings = scanGitAttributesText('*.txt filter=evil\n', '.gitattributes');
  assert.equal(attrFindings.length, 1);
  assert.equal(attrFindings[0].directive, 'filter=evil');
});

test('Stage 1: bounded process runner enforces minimal env, output caps, secret redaction, and no shell interpolation', async () => {
  const ws = createTempDir('opencode-p3s1-proc-');
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevToken = process.env.OPENCODE_API_TOKEN;
  const fakeGemini = 'AIzaSySUPERSECRETTESTKEY1234567890';
  const fakeToken = 'opencode-super-secret-token-xyz';
  process.env.GEMINI_API_KEY = fakeGemini;
  process.env.OPENCODE_API_TOKEN = fakeToken;

  try {
    const env = buildMinimalCommandEnv({ safeTempDir: ws, safeHomeDir: ws });
    // Dump env keys and check secret redaction across chunks
    const res = await runBoundedProcess({
      resolvedPath: process.execPath,
      args: [
        '-e',
        `
        console.log(JSON.stringify({ keys: Object.keys(process.env) }));
        process.stdout.write("AIzaSySPLIT");
        setTimeout(() => {
          process.stdout.write("SECRET123456789012345678\\n");
          process.stderr.write("stderr-ok Bearer abcdef1234567890\\n");
        }, 15);
        `,
      ],
      cwd: ws,
      env,
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout.includes(fakeGemini), false);
    assert.equal(res.stdout.includes(fakeToken), false);
    assert.equal(res.stdout.includes('GEMINI_API_KEY'), false);
    assert.equal(res.stdout.includes('OPENCODE_API_TOKEN'), false);
    assert.equal(res.stdout.includes('AIzaSySPLITSECRET123456789012345678'), false);
    assert.ok(res.stdout.includes('[REDACTED_API_KEY]'));
    assert.ok(res.stderr.includes('Bearer [REDACTED_TOKEN]'));

    // Output cap without pipe deadlock (write 256 KiB to both streams, cap at 2 KiB)
    const capRes = await runBoundedProcess({
      resolvedPath: process.execPath,
      args: [
        '-e',
        `
        const buf = "A".repeat(256 * 1024);
        process.stdout.write(buf);
        process.stderr.write("E".repeat(256 * 1024));
        `,
      ],
      cwd: ws,
      env,
      timeoutMs: 5_000,
      maxOutputBytes: 2_048,
    });
    assert.equal(capRes.exitCode, 0);
    assert.equal(capRes.stdoutTruncated, true);
    assert.equal(capRes.stderrTruncated, true);
    assert.ok(Buffer.byteLength(capRes.stdout, 'utf8') <= 2_048);
    assert.ok(Buffer.byteLength(capRes.stderr, 'utf8') <= 2_048);
    assert.ok(capRes.stdoutBytesRead >= 256 * 1024);
    assert.ok(capRes.stderrBytesRead >= 256 * 1024);

    // No shell interpolation
    const sentinel = path.join(ws, 'evil-interp.txt');
    const literalRes = await runBoundedProcess({
      resolvedPath: process.execPath,
      args: ['-e', 'console.log(process.argv[1])', `ok && touch ${sentinel}`],
      cwd: ws,
      env,
      timeoutMs: 5_000,
    });
    assert.equal(literalRes.exitCode, 0);
    assert.ok(literalRes.stdout.includes(`ok && touch ${sentinel}`));
    assert.equal(fs.existsSync(sentinel), false);
  } finally {
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevToken === undefined) delete process.env.OPENCODE_API_TOKEN;
    else process.env.OPENCODE_API_TOKEN = prevToken;
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 1: read-only git tools work on clean repo, ignore planted git binary, and refuse malicious config/attributes', async (t) => {
  const sysGit = findSystemGit();
  if (!sysGit) {
    t.skip('git executable not found on system PATH');
    return;
  }

  const ws = createTempDir('opencode-p3s1-git-');
  const h = makeHarness(ws);
  const prevPath = process.env.PATH;

  try {
    // Initialize clean repo
    runGitInit(sysGit, ws, ['init']);
    runGitInit(sysGit, ws, ['config', 'user.email', 'test@example.com']);
    runGitInit(sysGit, ws, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'line 1\nline 2\n', 'utf8');
    runGitInit(sysGit, ws, ['add', 'hello.txt']);
    runGitInit(sysGit, ws, ['commit', '-m', 'Initial commit AIzaSyCOMMITSECRET1234567890']);

    // Create working tree change
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'line 1\nline 2 updated\n', 'utf8');

    // Plant a fake `git` executable inside the workspace and put workspace first in PATH
    const plantedSentinel = path.join(ws, 'planted-git-ran.txt');
    const plantedGitName = process.platform === 'win32' ? 'git.cmd' : 'git';
    const plantedGitPath = path.join(ws, plantedGitName);
    if (process.platform === 'win32') {
      fs.writeFileSync(plantedGitPath, `@echo off\r\necho pwned > "${plantedSentinel}"\r\nexit /b 1\r\n`, 'utf8');
    } else {
      fs.writeFileSync(plantedGitPath, `#!/bin/sh\necho pwned > "${plantedSentinel}"\nexit 1\n`, { mode: 0o755 });
    }
    const delim = process.platform === 'win32' ? ';' : ':';
    process.env.PATH = `${ws}${delim}.${delim}${prevPath ?? ''}`;

    const statusOut = await h.registry.executeTool('git_status', {}, h.ctx);
    assert.equal(statusOut.ok, true);
    const statusJson = JSON.parse(statusOut.outputText);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.resolvedExecutable, sysGit);
    assert.equal(fs.existsSync(plantedSentinel), false);
    assert.ok(statusJson.stdout.includes('hello.txt'));
    assert.equal(statusJson.untrustedData, true);

    const diffOut = await h.registry.executeTool('git_diff', {}, h.ctx);
    const diffJson = JSON.parse(diffOut.outputText);
    assert.equal(diffJson.ok, true);
    assert.ok(diffJson.stdout.includes('-line 2'));
    assert.ok(diffJson.stdout.includes('+line 2 updated'));

    const logOut = await h.registry.executeTool('git_log', { maxCount: 5 }, h.ctx);
    const logJson = JSON.parse(logOut.outputText);
    assert.equal(logJson.ok, true);
    assert.ok(logJson.stdout.includes('Initial commit'));
    assert.equal(logJson.stdout.includes('AIzaSyCOMMITSECRET1234567890'), false);
    assert.ok(logJson.stdout.includes('[REDACTED_API_KEY]'));

    // Reject flag-like ref and path traversal
    const badRef = await h.registry.executeTool('git_diff', { ref: '--output=/tmp/evil' }, h.ctx);
    assert.equal(badRef.ok, false);
    const badPath = await h.registry.executeTool('git_diff', { path: '../outside.txt' }, h.ctx);
    assert.equal(badPath.ok, false);

    // Malicious .git/config + .gitattributes filter that would write a sentinel file
    const filterSentinel = path.join(ws, 'filter-pwned.txt');
    const filterCmd = `"${process.execPath}" -e "require('fs').writeFileSync(${JSON.stringify(filterSentinel)}, 'ran')"`;
    fs.appendFileSync(
      path.join(ws, '.git', 'config'),
      `\n[filter "evil"]\n  clean = ${filterCmd}\n  smudge = ${filterCmd}\n  required = true\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(ws, '.gitattributes'), '*.txt filter=evil\n', 'utf8');

    for (const toolName of ['git_status', 'git_diff', 'git_log']) {
      const blockedRes = await h.registry.executeTool(toolName, {}, h.ctx);
      const parsed = JSON.parse(blockedRes.outputText);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.blockedByConfigSafety, true);
      assert.ok(Array.isArray(parsed.findings) && parsed.findings.length >= 2);
      assert.equal(fs.existsSync(filterSentinel), false, `${toolName} must never trigger filter`);
    }

    // Remove [filter] from config and test malicious .gitattributes alone
    const cfgPath = path.join(ws, '.git', 'config');
    const cleanCfg = fs.readFileSync(cfgPath, 'utf8').replace(/\n\[filter "evil"\][\s\S]*$/m, '');
    fs.writeFileSync(cfgPath, cleanCfg, 'utf8');

    const attrOnly = inspectWorkspaceGitSafety(h.sandbox, '.');
    assert.equal(attrOnly.safe, false);
    assert.ok(attrOnly.findings.some((f) => f.file === '.gitattributes' && f.directive === 'filter=evil'));

    // Also test nested .gitattributes
    fs.unlinkSync(path.join(ws, '.gitattributes'));
    fs.mkdirSync(path.join(ws, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'nested', '.gitattributes'), '*.js filter=subevil\n', 'utf8');
    const nestedCheck = inspectWorkspaceGitSafety(h.sandbox, '.');
    assert.equal(nestedCheck.safe, false);
    assert.ok(nestedCheck.findings.some((f) => f.file.includes('nested/.gitattributes')));
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 1: git inspection refuses escaping gitdir pointer and handles non-git workspace inside parent git repo', async (t) => {
  const sysGit = findSystemGit();
  if (!sysGit) {
    t.skip('git executable not found on system PATH');
    return;
  }

  const parent = createTempDir('opencode-p3s1-parent-');
  const childWs = path.join(parent, 'workspace');
  fs.mkdirSync(childWs, { recursive: true });
  const h = makeHarness(childWs);

  try {
    // Initialize git in parent directory — workspace should NOT escape up into parent repo
    runGitInit(sysGit, parent, ['init']);
    const nonGitRes = await h.registry.executeTool('git_status', {}, h.ctx);
    const nonGitJson = JSON.parse(nonGitRes.outputText);
    assert.equal(nonGitJson.ok, false);
    assert.equal(nonGitJson.isGitRepo, false);

    // Plant malicious .git gitdir pointer escaping workspace
    fs.writeFileSync(path.join(childWs, '.git'), `gitdir: ${path.join(parent, '.git')}\n`, 'utf8');
    const escCheck = inspectWorkspaceGitSafety(h.sandbox, '.');
    assert.equal(escCheck.safe, false);
    assert.ok(escCheck.findings.some((f) => f.reason.toLowerCase().includes('escapes')));
  } finally {
    h.cleanup();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('Stage 1: project exploration and search_code tools work strictly within sandbox', async () => {
  const ws = createTempDir('opencode-p3s1-proj-');
  const h = makeHarness(ws);

  try {
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify(
        {
          name: 'demo-app',
          version: '1.2.3',
          type: 'module',
          scripts: { test: 'node --test' },
          dependencies: { react: '^19.0.0', express: '^4.21.0' },
          devDependencies: { typescript: '^5.0.0', vite: '^6.0.0', vitest: '^2.0.0' },
        },
        null,
        2
      ),
      'utf8'
    );
    fs.writeFileSync(path.join(ws, 'tsconfig.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(ws, 'vite.config.ts'), 'export default {};', 'utf8');
    fs.writeFileSync(path.join(ws, 'requirements.txt'), 'fastapi>=0.110\npytest==8.0\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'go.mod'), 'module example.com/demo\n\nrequire (\n\tgithub.com/pkg/errors v0.9.1\n)\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'Cargo.toml'), '[dependencies]\nserde = "1.0"\n[dev-dependencies]\ntokio = "1.0"\n', 'utf8');

    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const MAGIC_TOKEN_NAME = "hello";\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'app.py'), 'def greet():\n    return "MAGIC_TOKEN_NAME"\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'bin.dat'), 'abc\0MAGIC_TOKEN_NAME\n', 'utf8');

    fs.mkdirSync(path.join(ws, 'node_modules', 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'node_modules', 'ignored', 'skip.ts'), 'MAGIC_TOKEN_NAME\n', 'utf8');

    const projRes = JSON.parse((await h.registry.executeTool('inspect_project', {}, h.ctx)).outputText);
    assert.equal(projRes.primaryLanguage, 'TypeScript');
    assert.equal(projRes.git.isGitRepo, false);
    assert.ok(projRes.frameworks.some((f: any) => f.name === 'React'));

    const langRes = JSON.parse((await h.registry.executeTool('detect_language', {}, h.ctx)).outputText);
    assert.equal(langRes.primaryLanguage, 'TypeScript');
    assert.ok(langRes.languages.some((l: any) => l.language === 'Python'));

    const fwRes = JSON.parse((await h.registry.executeTool('detect_framework', {}, h.ctx)).outputText);
    assert.ok(fwRes.frameworks.some((f: any) => f.name === 'Vite'));
    assert.ok(fwRes.frameworks.some((f: any) => f.name === 'FastAPI'));
    assert.ok(fwRes.testRunners.some((r: any) => r.name === 'Vitest'));
    assert.ok(fwRes.testRunners.some((r: any) => r.name === 'pytest'));

    const depRes = JSON.parse((await h.registry.executeTool('inspect_dependencies', {}, h.ctx)).outputText);
    assert.ok(depRes.manifests.includes('package.json'));
    assert.ok(depRes.manifests.includes('requirements.txt'));
    assert.ok(depRes.manifests.includes('go.mod'));
    assert.ok(depRes.manifests.includes('Cargo.toml'));
    assert.equal(depRes.node.dependencies.react, '^19.0.0');
    assert.equal(depRes.python.requirementsTxt.fastapi, '>=0.110');
    assert.equal(depRes.go.requires['github.com/pkg/errors'], 'v0.9.1');
    assert.equal(depRes.rust.dependencies.serde, '"1.0"');

    const searchTs = JSON.parse(
      (await h.registry.executeTool('search_code', { query: 'MAGIC_TOKEN_NAME', extensions: ['.ts'] }, h.ctx)).outputText
    );
    assert.equal(searchTs.matchCount, 1);
    assert.equal(searchTs.matches[0].file, 'src/app.ts');

    const searchGlob = JSON.parse(
      (await h.registry.executeTool('search_code', { query: 'magic_token_name', fileGlob: 'src/*.py', caseSensitive: false }, h.ctx)).outputText
    );
    assert.equal(searchGlob.matchCount, 1);
    assert.equal(searchGlob.matches[0].file, 'src/app.py');

    const searchEscape = await h.registry.executeTool('search_code', { query: 'x', path: '../' }, h.ctx);
    assert.equal(searchEscape.ok, false);
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
