import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDatabase } from './db.js';
import type { ModelProvider, ProviderMessageResponse } from './providers.js';
import { FilesystemSandbox } from './sandbox.js';
import { ApprovalManager } from './agent/approvalManager.js';
import { ContextManager } from './agent/contextManager.js';
import { AgentOrchestrator } from './agent/orchestrator.js';
import { PlanningService } from './agent/planningService.js';
import {
  DETACHED_PROCESS_WARNING,
  resolveRunnableCommand,
  terminateProcessTree,
} from './agent/processSecurity.js';
import { TaskStore, type PermissionMode } from './agent/taskStore.js';
import { classifyTestRunnerInvocation, parseTestSummary } from './agent/testTool.js';
import { createDefaultToolRegistry } from './agent/tools.js';
import { SessionService } from './sessionService.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePlanTurn(): ProviderMessageResponse {
  return {
    provider: 'gemini',
    model: 'gemini-test',
    content: JSON.stringify({
      taskDescription: 'Run tests and verify workspace',
      intendedOutcome: 'Verify run_tests behavior and validation freshness',
      relevantFiles: [],
      risks: [],
      requiredTools: ['run_tests'],
      steps: [
        {
          id: 'step-1',
          title: 'Run test suite',
          description: 'Execute test command safely',
          dependencies: [],
          expectedOutput: 'Exit code and summary',
          acceptanceCriteria: 'Test status reflects exit code and timeout state',
          relatedFiles: [],
        },
      ],
    }),
    toolCalls: [],
  };
}

class ScriptedProvider implements ModelProvider {
  public readonly name = 'gemini';
  private readonly turns: ProviderMessageResponse[];
  private cursor = 0;

  constructor(turns: ProviderMessageResponse[]) {
    this.turns = turns;
  }

  public async testConnection() {
    return { success: true, message: 'ok' };
  }

  public async probeCapabilities(model: string) {
    return {
      model,
      supportsTools: true,
      advertisedToolSupport: true,
      functionalProbePassed: true,
      probeExecuted: true,
      notes: 'scripted',
    };
  }

  public async sendMessage(): Promise<ProviderMessageResponse> {
    const turn = this.turns[this.cursor] ?? {
      provider: 'gemini',
      model: 'gemini-test',
      content: 'Done.',
      toolCalls: [],
    };
    this.cursor += 1;
    return turn;
  }
}

function makeHarness(
  ws: string,
  turns: ProviderMessageResponse[],
  permissionMode: PermissionMode = 'approval_required',
  options?: { maxCommandsPerTask?: number }
) {
  const dbDir = createTempDir('opencode-p3s3b-db-');
  const dbPath = path.join(dbDir, 'test.sqlite');
  const db = createDatabase(dbPath);
  const taskStore = new TaskStore(db);
  const sessionService = new SessionService(db);
  const approvalManager = new ApprovalManager(taskStore);
  const toolRegistry = createDefaultToolRegistry();
  const contextManager = new ContextManager(taskStore);
  const planningService = new PlanningService(taskStore, toolRegistry);
  const project = sessionService.createProject('P3S3b', ws);
  const session = sessionService.createSession(
    project.id,
    'Stage 3b Session',
    'gemini',
    'gemini-test',
    undefined,
    permissionMode
  );
  const task = taskStore.createTask({
    sessionId: session.id,
    goal: 'Run tests and validate',
    permissionMode,
    provider: 'gemini',
    model: 'gemini-test',
    limits: { maxIterations: 8, maxToolCalls: 25 },
  });
  const provider = new ScriptedProvider(turns);
  const orchestrator = new AgentOrchestrator({
    taskStore,
    toolRegistry,
    approvalManager,
    contextManager,
    planningService,
    sessionService,
    providerResolver: () => provider,
    verifyCapabilities: false,
    ...(options?.maxCommandsPerTask !== undefined ? { maxCommandsPerTask: options.maxCommandsPerTask } : {}),
  });

  return {
    db,
    taskStore,
    sessionService,
    approvalManager,
    toolRegistry,
    project,
    session,
    task,
    orchestrator,
    sandbox: new FilesystemSandbox(ws),
    cleanup: () => {
      db.close();
      fs.rmSync(dbDir, { recursive: true, force: true });
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test('Stage 3b: detached grandchild survives timeout and tool emits honest detached-process warning', async () => {
  const ws = createTempDir('opencode-p3s3b-detach-');
  const h = makeHarness(ws, []);
  const pidFile = path.join(ws, 'detached.pid');
  let detachedPid: number | null = null;

  try {
    const script = `
      const { spawn } = require('child_process');
      const fs = require('fs');
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setTimeout(() => {}, 10000);
    `;
    const outcome = await h.toolRegistry.executeTool(
      'execute_command',
      { command: process.execPath, args: ['-e', script] },
      {
        projectId: h.project.id,
        sessionId: h.session.id,
        taskId: h.task.id,
        operationId: 'op-detached-warn',
        sandbox: h.sandbox,
        taskStore: h.taskStore,
        timeoutOverrideMs: 350,
      }
    );

    assert.equal(outcome.ok, false);
    const msg = outcome.errorMessage || '';
    assert.ok(msg.toLowerCase().includes('timed out'));
    assert.ok(msg.includes(DETACHED_PROCESS_WARNING), `Expected honest detached warning, got: ${msg}`);
    assert.ok(
      msg.includes('remaining processes in its process group') || msg.includes('non-detached descendants'),
      `Expected honest scope wording, got: ${msg}`
    );

    // Wait briefly and check detached grandchild PID:
    // On POSIX, setsid/detached escapes kill(-pgid) and MUST survive.
    // On Windows, taskkill /T /F walks parent-child PID links so either outcome is acceptable
    // provided the honest detached-process warning is still emitted above.
    const wrotePid = await waitForFile(pidFile, 1000);
    assert.equal(wrotePid, true);
    detachedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(detachedPid) && detachedPid > 0);
    if (process.platform !== 'win32') {
      assert.equal(isPidAlive(detachedPid), true, 'Expected detached grandchild to survive POSIX process-group kill');
    }
  } finally {
    if (detachedPid && isPidAlive(detachedPid)) {
      await terminateProcessTree(detachedPid, { graceMs: 500 });
    }
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 3b: parseTestSummary parses only unambiguous structured summaries', () => {
  const tapOk = parseTestSummary('# tests 5\n# suites 0\n# pass 4\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n');
  assert.equal(tapOk.parsed, true);
  assert.equal(tapOk.format, 'node_test_tap');
  assert.equal(tapOk.total, 5);
  assert.equal(tapOk.passed, 4);
  assert.equal(tapOk.failed, 0);
  assert.equal(tapOk.skipped, 1);

  const tapInconsistent = parseTestSummary('# tests 5\n# pass 2\n# fail 1\n');
  assert.equal(tapInconsistent.parsed, false);

  const tapDup = parseTestSummary('# tests 2\n# pass 2\n# fail 0\n# tests 3\n# pass 3\n# fail 0\n');
  assert.equal(tapDup.parsed, false);

  const jv = parseTestSummary('Tests: 1 failed, 3 passed, 4 total\n');
  assert.equal(jv.parsed, true);
  assert.equal(jv.format, 'jest_vitest');
  assert.equal(jv.passed, 3);
  assert.equal(jv.failed, 1);
  assert.equal(jv.total, 4);

  const py = parseTestSummary('=== 6 passed, 2 skipped in 0.42s ===\n');
  assert.equal(py.parsed, true);
  assert.equal(py.format, 'pytest');
  assert.equal(py.passed, 6);
  assert.equal(py.skipped, 2);

  const conflict = parseTestSummary(
    '# tests 2\n# pass 2\n# fail 0\nTests: 1 failed, 1 passed, 2 total\n'
  );
  assert.equal(conflict.parsed, false);

  const jvZero = parseTestSummary('Tests: 0 total\n');
  assert.equal(jvZero.parsed, true);
  assert.equal(jvZero.format, 'jest_vitest');
  assert.equal(jvZero.total, 0);

  const jvNoTestsFound = parseTestSummary('No tests found, exiting with code 0\n');
  assert.equal(jvNoTestsFound.parsed, true);
  assert.equal(jvNoTestsFound.format, 'jest_vitest');
  assert.equal(jvNoTestsFound.total, 0);

  // Node.js spec reporter summary (e.g. on Windows or with --test-reporter=spec)
  const specOk = parseTestSummary('ℹ tests 3\r\nℹ suites 0\r\nℹ pass 3\r\nℹ fail 0\r\nℹ cancelled 0\r\nℹ skipped 0\r\nℹ todo 0\r\n');
  assert.equal(specOk.parsed, true);
  assert.equal(specOk.format, 'node_test_tap');
  assert.equal(specOk.total, 3);
  assert.equal(specOk.passed, 3);
  assert.equal(specOk.failed, 0);

  const specZero = parseTestSummary('ℹ tests 0\r\nℹ suites 0\r\nℹ pass 0\r\nℹ fail 0\r\nℹ cancelled 0\r\nℹ skipped 0\r\nℹ todo 0\r\n');
  assert.equal(specZero.parsed, true);
  assert.equal(specZero.format, 'node_test_tap');
  assert.equal(specZero.total, 0);

  // Pytest -k filter matching zero tests
  const pyDeselected = parseTestSummary('=== 5 deselected in 0.03s ===\n');
  assert.equal(pyDeselected.parsed, true);
  assert.equal(pyDeselected.format, 'pytest');
  assert.equal(pyDeselected.total, 0);
  assert.equal(pyDeselected.passed, 0);

  const pyMixedDeselected = parseTestSummary('=== 2 passed, 5 deselected in 0.12s ===\n');
  assert.equal(pyMixedDeselected.parsed, true);
  assert.equal(pyMixedDeselected.format, 'pytest');
  assert.equal(pyMixedDeselected.total, 2);
  assert.equal(pyMixedDeselected.passed, 2);

  const pyNoTests = parseTestSummary('=== no tests ran in 0.01s ===\n');
  assert.equal(pyNoTests.parsed, true);
  assert.equal(pyNoTests.format, 'pytest');
  assert.equal(pyNoTests.total, 0);

  // Go test -run filter matching zero tests
  const goNoTests = parseTestSummary('testing: warning: no tests to run\nPASS\nok\texample.com/pkg\t0.002s\n');
  assert.equal(goNoTests.parsed, true);
  assert.equal(goNoTests.format, 'go_test');
  assert.equal(goNoTests.total, 0);

  // Cargo test filter matching zero tests
  const cargoFiltered = parseTestSummary(
    'test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.00s\n'
  );
  assert.equal(cargoFiltered.parsed, true);
  assert.equal(cargoFiltered.format, 'cargo_test');
  assert.equal(cargoFiltered.total, 0);

  const freeform = parseTestSummary('FAIL 99 tests failed! AssertionError everywhere!\n');
  assert.equal(freeform.parsed, false);
});

test('Stage 3b: classifyTestRunnerInvocation accepts only recognised runners and safe package scripts', () => {
  // Accepted direct runners
  assert.equal(classifyTestRunnerInvocation('node', ['--test']).recognized, true);
  assert.equal(classifyTestRunnerInvocation(process.execPath, ['--test', 'a.test.mjs']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('node', ['--import', 'tsx', '--test', 'a.test.ts']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('vitest', ['run']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('jest', []).recognized, true);
  assert.equal(classifyTestRunnerInvocation('pytest', ['-q']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('go', ['test', './...']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('cargo', ['test']).recognized, true);

  // Accepted package manager scripts invoking known runners
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'tsx --test server/*.test.ts' },
    ]).recognized,
    true
  );
  assert.equal(
    classifyTestRunnerInvocation('pnpm', ['test'], [
      { name: 'test', phase: 'main', command: 'NODE_ENV=test vitest run' },
    ]).recognized,
    true
  );
  assert.equal(
    classifyTestRunnerInvocation('yarn', ['run', 'unit'], [
      { name: 'unit', phase: 'main', command: 'npx jest --runInBand' },
    ]).recognized,
    true
  );
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], undefined).recognized,
    true
  );

  // Rejected non-runners and bypass tricks
  assert.equal(classifyTestRunnerInvocation('true', []).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['-e', '1']).recognized, false);
  assert.equal(classifyTestRunnerInvocation(process.execPath, ['-e', '1']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['-e', '1', '--test']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['--test', '-e', '1']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['--eval=1', '--test']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['script.js', '--test']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('vitest', ['--version']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('pytest', ['--help']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('go', ['build', './...']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('cargo', ['build']).recognized, false);
  assert.equal(
    classifyTestRunnerInvocation('npm', ['run', 'fake'], [
      { name: 'fake', phase: 'main', command: 'echo "node --test"' },
    ]).recognized,
    false
  );
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'true' },
    ]).recognized,
    false
  );
  assert.equal(
    classifyTestRunnerInvocation('npm', ['run', 'build'], [
      { name: 'build', phase: 'main', command: 'vite build' },
    ]).recognized,
    false
  );

  // Package scripts with shell operators that can hide a failing exit code
  const orScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs || true' },
  ]);
  assert.equal(orScript.recognized, false);
  assert.ok(orScript.reason.includes('||'));

  const semiScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs; echo done' },
  ]);
  assert.equal(semiScript.recognized, false);
  assert.ok(semiScript.reason.includes(';'));

  const pipeScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs | cat' },
  ]);
  assert.equal(pipeScript.recognized, false);
  assert.ok(pipeScript.reason.includes('|'));

  const bgScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs &' },
  ]);
  assert.equal(bgScript.recognized, false);
  assert.ok(bgScript.reason.includes('&'));

  const andTrueScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs && true' },
  ]);
  assert.equal(andTrueScript.recognized, false);
  assert.ok(andTrueScript.reason.includes('true'));

  const andExit0Script = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs && exit 0' },
  ]);
  assert.equal(andExit0Script.recognized, false);
  assert.ok(andExit0Script.reason.includes('exit 0'));

  const andMixedScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs && echo finished' },
  ]);
  assert.equal(andMixedScript.recognized, false);

  const andEmptyTail = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs &&' },
  ]);
  assert.equal(andEmptyTail.recognized, false);

  const newlineScript = classifyTestRunnerInvocation('npm', ['test'], [
    { name: 'test', phase: 'main', command: 'node --test ok.test.mjs\necho done' },
  ]);
  assert.equal(newlineScript.recognized, false);

  // && chains where EVERY part is a recognised runner MUST count
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'node --test ok.test.mjs && pytest -q' },
    ]).recognized,
    true
  );
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'vitest run && jest' },
    ]).recognized,
    true
  );
  // Quoted || inside a filter pattern should not falsely trigger operator rejection
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'vitest run --testNamePattern="a||b"' },
    ]).recognized,
    true
  );
  // && chain fails if any part uses a disqualifying no-run flag
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'node --test && pytest --collect-only' },
    ]).recognized,
    false
  );

  // Flags that run no tests or bypass zero-test failure across supported runners
  assert.equal(classifyTestRunnerInvocation('jest', ['--listTests']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('jest', ['--passWithNoTests']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('jest', ['--passWithNoTests=true']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('jest', ['--showConfig']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('vitest', ['run', '--passWithNoTests']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('vitest', ['run', '--pass-with-no-tests']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('vitest', ['list']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('vitest', ['--dry-run']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('pytest', ['--collect-only']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('pytest', ['--co']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('pytest', ['--setup-plan']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('pytest', ['--fixtures']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('go', ['test', '-list', '.']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('go', ['test', '-c', './...']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('cargo', ['test', '--no-run']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('cargo', ['test', '--', '--list']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['--test', '--dry-run']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('node', ['--test', '--listTests']).recognized, false);

  // Forwarded disqualifying flags through npm/pnpm/yarn
  assert.equal(classifyTestRunnerInvocation('npm', ['test', '--', '--passWithNoTests']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('pnpm', ['test', '--listTests']).recognized, false);
  assert.equal(classifyTestRunnerInvocation('yarn', ['test', '--', '--collect-only']).recognized, false);
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'jest --listTests' },
    ]).recognized,
    false
  );
  // Filter flags themselves are still allowed to invoke the runner; zero-test summary blocks counting
  assert.equal(classifyTestRunnerInvocation('pytest', ['-k', 'does_not_exist']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('go', ['test', '-run', 'NoMatch', './...']).recognized, true);
  assert.equal(classifyTestRunnerInvocation('vitest', ['run', '--grep', 'NoMatch']).recognized, true);
});

test('Stage 3b: approval preview and warning report unsafe package script operators and zero-test filter output', async () => {
  const ws = createTempDir('opencode-p3s3b-pkgop-');
  const h = makeHarness(
    ws,
    [
      makePlanTurn(),
      {
        provider: 'gemini',
        model: 'gemini-test',
        content: 'Running npm test with || true.',
        toolCalls: [{ id: 't-or', name: 'run_tests', arguments: { command: 'npm', args: ['test'] } }],
      },
      { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
    ],
    'approval_required'
  );
  try {
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'demo',
        scripts: {
          test: 'node --test missing.test.mjs || node -e "process.exit(0)"',
        },
      })
    );
    const p1 = await h.orchestrator.startTask(h.task.id);
    assert.equal(p1.state, 'awaiting_approval');
    const appr = h.approvalManager.getPendingApprovalsForTask(h.task.id)[0];
    assert.ok((appr.proposed_changes || '').includes('NOT counted as test verification'));
    assert.ok((appr.proposed_changes || '').includes('||'));
    assert.ok((appr.proposed_changes || '').includes('hide a failing exit code'));
    h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
    const done = await h.orchestrator.resumeTask(h.task.id);
    assert.equal(done.state, 'completed_with_warnings');
    const ev = JSON.parse(done.validation_evidence || '{}');
    assert.equal(ev.testsPassedAfterLastChange, false);
    assert.ok(
      ev.warnings.some(
        (w: string) =>
          w.includes('not counted as test verification') &&
          w.includes('||') &&
          w.includes('hide a failing exit code')
      ),
      `Expected warning explaining || operator, got: ${JSON.stringify(ev.warnings)}`
    );
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 3b: run_tests counts only recognised runners with non-zero tests and exit code 0', async () => {
  const ws = createTempDir('opencode-p3s3b-run-');
  const h = makeHarness(ws, []);
  const ctx = {
    projectId: h.project.id,
    sessionId: h.session.id,
    taskId: h.task.id,
    operationId: 'op-run-tests',
    sandbox: h.sandbox,
    taskStore: h.taskStore,
  };

  try {
    fs.writeFileSync(
      path.join(ws, 'pass.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; test('adds', () => { assert.equal(1 + 1, 2); });\n"
    );
    fs.writeFileSync(
      path.join(ws, 'fail_fake_ok.test.mjs'),
      "import test from 'node:test'; test('fails despite fake success text', () => { console.log('# tests 5\\n# pass 5\\n# fail 0\\nAll tests passed!'); process.exit(1); });\n"
    );
    fs.writeFileSync(
      path.join(ws, 'exit0_failtext.test.mjs'),
      "import test from 'node:test'; test('exits 0 with failure text', () => { console.log('FAIL 5 tests failed! AssertionError'); });\n"
    );
    fs.writeFileSync(
      path.join(ws, 'hang.test.mjs'),
      "import test from 'node:test'; test('hangs', async () => { await new Promise((r) => setTimeout(r, 10000)); });\n"
    );
    fs.mkdirSync(path.join(ws, 'empty-dir'));

    // 1. Real node --test passing run -> counts as verification
    const passOut = await h.toolRegistry.executeTool(
      'run_tests',
      { command: process.execPath, args: ['--test', 'pass.test.mjs'] },
      { ...ctx, operationId: 'op-pass' }
    );
    assert.equal(passOut.ok, true, passOut.errorMessage);
    const passJson = JSON.parse(passOut.outputText);
    assert.equal(passJson.passed, true);
    assert.equal(passJson.countedAsTestVerification, true);
    assert.equal(passJson.status, 'passed');
    assert.equal(passJson.exitCode, 0);
    assert.equal(passJson.runner.recognized, true);
    assert.equal(passJson.basis, 'exit_code_and_timeout_state');
    assert.equal(passJson.summary.parsed, true);
    assert.equal(passJson.summary.total, 1);
    assert.equal(passJson.summary.passed, 1);
    assert.equal(passJson.detachedProcessWarning, DETACHED_PROCESS_WARNING);

    // 2. Real node --test failing run (even though stdout prints fake success) -> never counts
    const failOut = await h.toolRegistry.executeTool(
      'run_tests',
      { command: process.execPath, args: ['--test', 'fail_fake_ok.test.mjs'] },
      { ...ctx, operationId: 'op-fail' }
    );
    assert.equal(failOut.ok, true, failOut.errorMessage);
    const failJson = JSON.parse(failOut.outputText);
    assert.equal(failJson.passed, false);
    assert.equal(failJson.countedAsTestVerification, false);
    assert.equal(failJson.status, 'failed');
    assert.notEqual(failJson.exitCode, 0);

    // 3. Real node --test exit 0 while printing failure text -> STILL passed from exitCode=0
    const fakeFailOut = await h.toolRegistry.executeTool(
      'run_tests',
      { command: process.execPath, args: ['--test', 'exit0_failtext.test.mjs'] },
      { ...ctx, operationId: 'op-exit0-failtext' }
    );
    assert.equal(fakeFailOut.ok, true, fakeFailOut.errorMessage);
    const fakeFailJson = JSON.parse(fakeFailOut.outputText);
    assert.equal(fakeFailJson.passed, true);
    assert.equal(fakeFailJson.countedAsTestVerification, true);
    assert.equal(fakeFailJson.status, 'passed');
    assert.equal(fakeFailJson.exitCode, 0);

    // 4. Real node --test in an empty directory reporting # tests 0 -> NOT counted as verification
    const zeroOut = await h.toolRegistry.executeTool(
      'run_tests',
      { command: process.execPath, args: ['--test'], cwd: 'empty-dir' },
      { ...ctx, operationId: 'op-zero-tests' }
    );
    assert.equal(zeroOut.ok, true, zeroOut.errorMessage);
    const zeroJson = JSON.parse(zeroOut.outputText);
    assert.equal(zeroJson.exitCode, 0);
    assert.equal(zeroJson.summary.parsed, true);
    assert.equal(zeroJson.summary.total, 0);
    assert.equal(zeroJson.zeroTestsDetected, true);
    assert.equal(zeroJson.countedAsTestVerification, false);
    assert.equal(zeroJson.passed, false);
    assert.equal(zeroJson.status, 'not_counted');
    assert.ok(String(zeroJson.verificationNote).includes('0 tests'));

    // 5. `node -e 1` -> runs, but NOT counted as test verification and never presented as passing
    const nodeEvalOut = await h.toolRegistry.executeTool(
      'run_tests',
      { command: process.execPath, args: ['-e', '1'] },
      { ...ctx, operationId: 'op-node-eval' }
    );
    assert.equal(nodeEvalOut.ok, true, nodeEvalOut.errorMessage);
    const nodeEvalJson = JSON.parse(nodeEvalOut.outputText);
    assert.equal(nodeEvalJson.exitCode, 0);
    assert.equal(nodeEvalJson.runner.recognized, false);
    assert.equal(nodeEvalJson.countedAsTestVerification, false);
    assert.equal(nodeEvalJson.passed, false);
    assert.equal(nodeEvalJson.status, 'not_counted');
    assert.ok(String(nodeEvalJson.verificationNote).includes('Not counted as test verification'));

    // 6. Cross-platform non-runner exiting 0 (`node -e "process.exit(0)"`) -> runs, NOT counted
    const exitZeroNonRunnerOut = await h.toolRegistry.executeTool(
      'run_tests',
      { command: process.execPath, args: ['-e', 'process.exit(0)'] },
      { ...ctx, operationId: 'op-nonrunner-exit0' }
    );
    assert.equal(exitZeroNonRunnerOut.ok, true, exitZeroNonRunnerOut.errorMessage);
    const exitZeroNonRunnerJson = JSON.parse(exitZeroNonRunnerOut.outputText);
    assert.equal(exitZeroNonRunnerJson.exitCode, 0);
    assert.equal(exitZeroNonRunnerJson.runner.recognized, false);
    assert.equal(exitZeroNonRunnerJson.countedAsTestVerification, false);
    assert.equal(exitZeroNonRunnerJson.passed, false);
    assert.equal(exitZeroNonRunnerJson.status, 'not_counted');
    assert.ok(String(exitZeroNonRunnerJson.verificationNote).includes('Not counted as test verification'));

    // 7. Timeout run -> not passed, honest detached-process warning
    const timeoutOut = await h.toolRegistry.executeTool(
      'run_tests',
      {
        command: process.execPath,
        args: ['--test', 'hang.test.mjs'],
      },
      { ...ctx, operationId: 'op-timeout', timeoutOverrideMs: 250 }
    );
    assert.equal(timeoutOut.ok, false);
    assert.ok((timeoutOut.errorMessage || '').includes('status=timed_out'));
    assert.ok((timeoutOut.errorMessage || '').includes('passed=false'));
    assert.ok((timeoutOut.errorMessage || '').includes(DETACHED_PROCESS_WARNING));
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 3b: orchestrator validation rejects unrecognised/zero/failing runs and marks tests stale after file changes or execute_command', async () => {
  const ws = createTempDir('opencode-p3s3b-val-');
  fs.writeFileSync(
    path.join(ws, 'ok.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => { assert.equal(2, 2); });\n"
  );
  fs.writeFileSync(
    path.join(ws, 'bad.test.mjs'),
    "import test from 'node:test'; test('bad', () => { console.log('# tests 3\\n# pass 3\\n# fail 0\\nSUCCESS'); process.exit(1); });\n"
  );
  fs.mkdirSync(path.join(ws, 'empty-dir'));

  async function approvePendingAndResume(h: ReturnType<typeof makeHarness>) {
    let state = await h.orchestrator.startTask(h.task.id);
    while (state.state === 'awaiting_approval') {
      const pending = h.approvalManager.getPendingApprovalsForTask(h.task.id);
      assert.ok(pending.length > 0);
      for (const appr of pending) {
        h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
      }
      state = await h.orchestrator.resumeTask(h.task.id);
    }
    return state;
  }

  try {
    // 1. Fresh passing real node --test after write -> testsPassedAfterLastChange === true
    const fresh = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Writing file.',
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'hello.txt', content: 'hi\n' } }],
        },
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Reading back.',
          toolCalls: [{ id: 'r1', name: 'read_file', arguments: { path: 'hello.txt' } }],
        },
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running node --test.',
          toolCalls: [
            {
              id: 't1',
              name: 'run_tests',
              arguments: { command: process.execPath, args: ['--test', 'ok.test.mjs'] },
            },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'All verified.', toolCalls: [] },
      ],
      'autonomous_editing'
    );
    try {
      // autonomous_editing still MUST pause for approval on run_tests!
      const p1 = await fresh.orchestrator.startTask(fresh.task.id);
      assert.equal(p1.state, 'awaiting_approval', `run_tests must require approval in autonomous_editing: ${p1.last_error}`);
      const appr = fresh.approvalManager.getPendingApprovalsForTask(fresh.task.id)[0];
      assert.equal(appr.tool_name, 'run_tests');
      assert.ok((appr.proposed_changes || '').includes(DETACHED_PROCESS_WARNING));
      fresh.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
      const done = await fresh.orchestrator.resumeTask(fresh.task.id);
      assert.equal(done.state, 'completed');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, true);
    } finally {
      fresh.cleanup();
    }

    // 2. run_tests with `node -e 1` -> NOT counted as test verification
    const nodeEval = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Trying node -e 1.',
          toolCalls: [
            { id: 't-eval', name: 'run_tests', arguments: { command: process.execPath, args: ['-e', '1'] } },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
      ],
      'approval_required'
    );
    try {
      const p1 = await nodeEval.orchestrator.startTask(nodeEval.task.id);
      assert.equal(p1.state, 'awaiting_approval');
      const appr = nodeEval.approvalManager.getPendingApprovalsForTask(nodeEval.task.id)[0];
      assert.ok((appr.proposed_changes || '').includes('NOT counted as test verification'));
      nodeEval.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
      const done = await nodeEval.orchestrator.resumeTask(nodeEval.task.id);
      assert.equal(done.state, 'completed_with_warnings');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, false);
      assert.ok(ev.warnings.some((w: string) => w.includes('not counted as test verification')));
    } finally {
      nodeEval.cleanup();
    }

    // 3. Cross-platform non-runner exiting 0 (`node -e "process.exit(0)"`) -> NOT counted
    const exitZeroCmd = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Trying node -e process.exit(0).',
          toolCalls: [
            {
              id: 't-exit0-nonrunner',
              name: 'run_tests',
              arguments: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
            },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
      ],
      'approval_required'
    );
    try {
      const done = await approvePendingAndResume(exitZeroCmd);
      assert.equal(done.state, 'completed_with_warnings');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, false);
      assert.ok(ev.warnings.some((w: string) => w.includes('not counted as test verification')));
    } finally {
      exitZeroCmd.cleanup();
    }

    // 4. Failing exit code never counts even if output looks like success
    const failLookSuccess = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running failing test.',
          toolCalls: [
            { id: 't-bad', name: 'run_tests', arguments: { command: process.execPath, args: ['--test', 'bad.test.mjs'] } },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
      ],
      'approval_required'
    );
    try {
      const done = await approvePendingAndResume(failLookSuccess);
      assert.equal(done.state, 'completed_with_warnings');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, false);
      assert.ok(ev.warnings.some((w: string) => w.includes('did not pass')));
    } finally {
      failLookSuccess.cleanup();
    }

    // 5. Real node --test with 0 tests -> NOT counted as test verification
    const zeroTests = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running node --test in empty dir.',
          toolCalls: [
            { id: 't-zero', name: 'run_tests', arguments: { command: process.execPath, args: ['--test'], cwd: 'empty-dir' } },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
      ],
      'approval_required'
    );
    try {
      const done = await approvePendingAndResume(zeroTests);
      assert.equal(done.state, 'completed_with_warnings');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, false);
      assert.ok(ev.warnings.some((w: string) => w.includes('0 tests')));
    } finally {
      zeroTests.cleanup();
    }

    // 6. File changed AFTER passing real node --test -> tests are stale
    const staleFile = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running tests first.',
          toolCalls: [
            { id: 't-stale-f', name: 'run_tests', arguments: { command: process.execPath, args: ['--test', 'ok.test.mjs'] } },
          ],
        },
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Editing file after tests.',
          toolCalls: [{ id: 'w-after', name: 'write_file', arguments: { path: 'after.txt', content: 'changed\n' } }],
        },
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Reading after.txt.',
          toolCalls: [{ id: 'r-after', name: 'read_file', arguments: { path: 'after.txt' } }],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
      ],
      'autonomous_editing'
    );
    try {
      const done = await approvePendingAndResume(staleFile);
      assert.equal(done.state, 'completed_with_warnings');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, false);
      assert.ok(ev.warnings.some((w: string) => w.includes('Tests are stale')));
    } finally {
      staleFile.cleanup();
    }

    // 7. execute_command AFTER passing real node --test -> tests are stale!
    const staleCmd = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running tests first.',
          toolCalls: [
            { id: 't-stale-c', name: 'run_tests', arguments: { command: process.execPath, args: ['--test', 'ok.test.mjs'] } },
          ],
        },
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running execute_command afterward.',
          toolCalls: [
            { id: 'c-after', name: 'execute_command', arguments: { command: process.execPath, args: ['-e', 'console.log("hi")'] } },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Done.', toolCalls: [] },
      ],
      'approval_required'
    );
    try {
      const done = await approvePendingAndResume(staleCmd);
      assert.equal(done.state, 'completed_with_warnings');
      const ev = JSON.parse(done.validation_evidence || '{}');
      assert.equal(ev.testsPassedAfterLastChange, false);
      assert.ok(
        ev.warnings.some(
          (w: string) => w.includes('Tests are stale') && w.includes('execute_command') && w.includes('do not track')
        ),
        `Expected execute_command staleness warning, got: ${JSON.stringify(ev.warnings)}`
      );
    } finally {
      staleCmd.cleanup();
    }

    // 8. Shared command cap across execute_command and run_tests + read_only denial
    const cap = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Running one command.',
          toolCalls: [
            { id: 'c1', name: 'execute_command', arguments: { command: process.execPath, args: ['-e', 'console.log(1)'] } },
          ],
        },
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Trying run_tests after cap.',
          toolCalls: [
            { id: 't-cap', name: 'run_tests', arguments: { command: process.execPath, args: ['--test', 'ok.test.mjs'] } },
          ],
        },
      ],
      'approval_required',
      { maxCommandsPerTask: 1 }
    );
    try {
      const capped = await approvePendingAndResume(cap);
      assert.equal(capped.state, 'partially_completed');
      assert.ok((capped.last_error || '').includes('Maximum command execution limit reached (1/1)'));
    } finally {
      cap.cleanup();
    }

    const ro = makeHarness(
      ws,
      [
        makePlanTurn(),
        {
          provider: 'gemini',
          model: 'gemini-test',
          content: 'Trying run_tests in read_only.',
          toolCalls: [
            { id: 't-ro', name: 'run_tests', arguments: { command: process.execPath, args: ['--test', 'ok.test.mjs'] } },
          ],
        },
        { provider: 'gemini', model: 'gemini-test', content: 'Denied.', toolCalls: [] },
      ],
      'read_only'
    );
    try {
      await ro.orchestrator.startTask(ro.task.id);
      assert.equal(ro.approvalManager.getPendingApprovalsForTask(ro.task.id).length, 0);
      assert.equal(ro.taskStore.getToolExecutionsForTask(ro.task.id)[0]?.status, 'rejected');
    } finally {
      ro.cleanup();
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 3b: resolveRunnableCommand resolves Windows npm/npx/pnpm/yarn shims to safe JS entry scripts without workspace lookup', () => {
  const baseEnv = {
    PATH: 'C:\\Program Files\\nodejs;C:\\Users\\dev\\AppData\\Roaming\\npm',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  };
  const winNode = 'C:\\Program Files\\nodejs\\node.exe';
  const workspace = 'C:\\work\\project';
  const cwd = 'C:\\work\\project';

  const makeFiles = (set: string[]) => new Set(set.map((p) => p.toLowerCase()));

  // 1. npm.cmd -> node.exe + node_modules\npm\bin\npm-cli.js next to process.execPath
  const npmFiles = makeFiles([
    'C:\\Program Files\\nodejs\\npm.cmd',
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
  ]);
  const npmRes = resolveRunnableCommand('npm', ['test'], {
    platform: 'win32',
    minimalEnv: baseEnv,
    workspaceRoot: workspace,
    cwd,
    nodeExecPath: winNode,
    isExecutableFile: (p) => npmFiles.has(p.toLowerCase()),
    isRegularFile: (p) => npmFiles.has(p.toLowerCase()),
    realpathFn: (p) => p,
  });
  assert.equal(npmRes.spawnExecutablePath, winNode);
  assert.equal(npmRes.resolvedExecutablePath, winNode);
  assert.equal(
    npmRes.resolvedEntryScriptPath,
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
  );
  assert.deepEqual(npmRes.spawnArgs, [
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
    'test',
  ]);
  assert.equal(npmRes.resolvedShimPath?.toLowerCase(), 'c:\\program files\\nodejs\\npm.cmd');
  assert.equal(npmRes.isWindowsScriptShim, false);

  // 2. npx.cmd -> npx-cli.js
  const npxFiles = makeFiles([
    'C:\\Program Files\\nodejs\\npx.cmd',
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js',
  ]);
  const npxRes = resolveRunnableCommand('npx', ['vitest', 'run'], {
    platform: 'win32',
    minimalEnv: baseEnv,
    workspaceRoot: workspace,
    cwd,
    nodeExecPath: winNode,
    isExecutableFile: (p) => npxFiles.has(p.toLowerCase()),
    isRegularFile: (p) => npxFiles.has(p.toLowerCase()),
    realpathFn: (p) => p,
  });
  assert.equal(npxRes.spawnExecutablePath, winNode);
  assert.equal(
    npxRes.resolvedEntryScriptPath,
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js'
  );

  // 3. pnpm.cmd in %APPDATA%\npm -> resolves pnpm.cjs beside the shim's install dir
  const pnpmFiles = makeFiles([
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\pnpm.cmd',
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs',
  ]);
  const pnpmRes = resolveRunnableCommand('pnpm', ['test'], {
    platform: 'win32',
    minimalEnv: baseEnv,
    workspaceRoot: workspace,
    cwd,
    nodeExecPath: winNode,
    isExecutableFile: (p) => pnpmFiles.has(p.toLowerCase()),
    isRegularFile: (p) => pnpmFiles.has(p.toLowerCase()),
    realpathFn: (p) => p,
  });
  assert.equal(pnpmRes.spawnExecutablePath, winNode);
  assert.equal(
    pnpmRes.resolvedEntryScriptPath,
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs'
  );

  // 4. yarn.cmd fallback reading literal "%~dp0\..." JS entry inside shim dir
  const yarnFiles = makeFiles([
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\yarn.cmd',
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\custom\\yarn\\bin\\yarn.js',
  ]);
  const yarnRes = resolveRunnableCommand('yarn', ['test'], {
    platform: 'win32',
    minimalEnv: baseEnv,
    workspaceRoot: workspace,
    cwd,
    nodeExecPath: winNode,
    isExecutableFile: (p) => yarnFiles.has(p.toLowerCase()),
    isRegularFile: (p) => yarnFiles.has(p.toLowerCase()),
    readFileFn: () => '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\custom\\yarn\\bin\\yarn.js" %*\r\n',
    realpathFn: (p) => p,
  });
  assert.equal(yarnRes.spawnExecutablePath, winNode);
  assert.equal(
    yarnRes.resolvedEntryScriptPath,
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\custom\\yarn\\bin\\yarn.js'
  );

  // 5. Never resolves a JS entry script inside workspace/cwd
  const wsTrapFiles = makeFiles([
    'C:\\work\\project\\npm.cmd',
    'C:\\work\\project\\node_modules\\npm\\bin\\npm-cli.js',
  ]);
  assert.throws(
    () =>
      resolveRunnableCommand('npm', ['test'], {
        platform: 'win32',
        minimalEnv: { PATH: `${workspace};C:\\Program Files\\nodejs`, PATHEXT: '.CMD' },
        workspaceRoot: workspace,
        cwd,
        nodeExecPath: 'C:\\work\\project\\node.exe',
        isExecutableFile: (p) => wsTrapFiles.has(p.toLowerCase()),
        isRegularFile: (p) => wsTrapFiles.has(p.toLowerCase()),
        realpathFn: (p) => p,
      }),
    /not found/i
  );

  // 6. Fails with clear message if JS entry file cannot be found
  const missingEntryFiles = makeFiles(['C:\\Program Files\\nodejs\\npm.cmd']);
  assert.throws(
    () =>
      resolveRunnableCommand('npm', ['test'], {
        platform: 'win32',
        minimalEnv: baseEnv,
        workspaceRoot: workspace,
        cwd,
        nodeExecPath: winNode,
        isExecutableFile: (p) => missingEntryFiles.has(p.toLowerCase()),
        isRegularFile: (p) => missingEntryFiles.has(p.toLowerCase()),
        readFileFn: () => '@ECHO off\r\n',
        realpathFn: (p) => p,
      }),
    /no JavaScript entry file for 'npm' was found/i
  );

  // 7. Arbitrary non-package-manager .cmd shim remains blocked
  const evilShimFiles = makeFiles(['C:\\Program Files\\nodejs\\evil.cmd']);
  assert.throws(
    () =>
      resolveRunnableCommand('evil', [], {
        platform: 'win32',
        minimalEnv: baseEnv,
        workspaceRoot: workspace,
        cwd,
        nodeExecPath: winNode,
        isExecutableFile: (p) => evilShimFiles.has(p.toLowerCase()),
        isRegularFile: (p) => evilShimFiles.has(p.toLowerCase()),
        realpathFn: (p) => p,
      }),
    /Refusing to execute Windows batch shim/i
  );

  // 8. Classifier still recognises `npm test` after Windows resolution
  assert.equal(
    classifyTestRunnerInvocation('npm', ['test'], [
      { name: 'test', phase: 'main', command: 'node --test ok.test.mjs' },
    ]).recognized,
    true
  );

  // 9. POSIX behaviour unchanged
  const posixRes = resolveRunnableCommand('/usr/bin/node', ['--test'], {
    platform: 'linux',
    minimalEnv: { PATH: '/usr/bin:/bin' },
    workspaceRoot: '/tmp/ws',
    cwd: '/tmp/ws',
    isExecutableFile: (p) => p === '/usr/bin/node',
    realpathFn: (p) => p,
  });
  assert.equal(posixRes.spawnExecutablePath, '/usr/bin/node');
  assert.deepEqual(posixRes.spawnArgs, ['--test']);
  assert.equal(posixRes.resolvedEntryScriptPath, undefined);
});
