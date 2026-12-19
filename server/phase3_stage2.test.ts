import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDatabase } from './db.js';
import { ApprovalManager } from './agent/approvalManager.js';
import { ContextManager } from './agent/contextManager.js';
import { AgentOrchestrator } from './agent/orchestrator.js';
import { PlanningService } from './agent/planningService.js';
import { TaskStore } from './agent/taskStore.js';
import { createDefaultToolRegistry } from './agent/tools.js';
import type { ToolExecutionContext } from './agent/toolRegistry.js';
import type { ModelProvider, ProviderCapability, ProviderMessageResponse } from './providers.js';
import { FilesystemSandbox } from './sandbox.js';
import { SessionService } from './sessionService.js';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

class ScriptedProvider implements ModelProvider {
  public readonly name = 'gemini';
  private index = 0;

  constructor(private readonly turns: ProviderMessageResponse[]) {}

  public async testConnection() {
    return { success: true, message: 'ok' };
  }

  public async probeCapabilities(model: string): Promise<ProviderCapability> {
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
    const turn = this.turns[this.index++];
    if (!turn) {
      return { provider: this.name, model: 'scripted', content: 'Done.', toolCalls: [] };
    }
    return turn;
  }
}

function makeHarness(
  workspaceRoot: string,
  turns: ProviderMessageResponse[],
  permissionMode: 'read_only' | 'approval_required' | 'autonomous_editing' = 'approval_required'
) {
  const dbDir = createTempDir('opencode-p3s2-db-');
  const dbPath = path.join(dbDir, 'test.sqlite');
  const db = createDatabase(dbPath);
  const sessionService = new SessionService(db);
  const taskStore = new TaskStore(db);
  const approvalManager = new ApprovalManager(taskStore);
  const contextManager = new ContextManager(taskStore);
  const toolRegistry = createDefaultToolRegistry();
  const provider = new ScriptedProvider(turns);
  const planningService = new PlanningService(taskStore, toolRegistry);
  const orchestrator = new AgentOrchestrator({
    taskStore,
    toolRegistry,
    approvalManager,
    contextManager,
    planningService,
    sessionService,
    providerResolver: () => provider,
    verifyCapabilities: false,
  });

  const project = sessionService.createProject('Phase3Stage2', workspaceRoot);
  const session = sessionService.createSession(
    project.id,
    'Stage 2 Test',
    'gemini',
    'gemini-test',
    undefined,
    permissionMode
  );
  const task = taskStore.createTask({
    sessionId: session.id,
    goal: 'Apply multi-file edit',
    permissionMode,
  });
  const sandbox = new FilesystemSandbox(workspaceRoot);
  const ctx: ToolExecutionContext = {
    projectId: project.id,
    sessionId: session.id,
    taskId: task.id,
    operationId: 'op-s2',
    sandbox,
    taskStore,
  };
  const cleanup = () => {
    db.close();
    fs.rmSync(dbDir, { recursive: true, force: true });
  };
  return {
    db,
    dbPath,
    dbDir,
    sessionService,
    taskStore,
    approvalManager,
    toolRegistry,
    orchestrator,
    sandbox,
    project,
    session,
    task,
    ctx,
    cleanup,
  };
}

function makePlanTurn(): ProviderMessageResponse {
  return {
    provider: 'gemini',
    model: 'gemini-test',
    content: JSON.stringify({
      intendedOutcome: 'Files updated atomically',
      relevantFiles: ['a.txt', 'b.txt'],
      risks: ['low'],
      requiredTools: ['apply_multi_edit'],
      steps: [
        {
          id: 'step-1',
          title: 'Apply batch edit',
          description: 'Modify files together',
          dependencies: [],
          expectedOutput: 'Updated files on disk',
          acceptanceCriteria: 'All targeted files match expected content',
          relatedFiles: ['a.txt', 'b.txt'],
        },
      ],
    }),
    toolCalls: [],
  };
}

test('Stage 2: validation failure in apply_multi_edit writes nothing', async () => {
  const ws = createTempDir('opencode-p3s2-val-');
  const h = makeHarness(ws, [], 'autonomous_editing');
  try {
    fs.writeFileSync(path.join(ws, 'a.txt'), 'alpha\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'b.txt'), 'dup\ndup\n', 'utf8');

    // Ambiguous oldText on b.txt must prevent modifying a.txt or creating c.txt
    const ambig = await h.toolRegistry.executeTool(
      'apply_multi_edit',
      {
        edits: [
          { op: 'edit', path: 'a.txt', oldText: 'alpha', newText: 'ALPHA' },
          { op: 'create', path: 'c.txt', content: 'created' },
          { op: 'edit', path: 'b.txt', oldText: 'dup', newText: 'DUP' },
        ],
      },
      h.ctx
    );
    assert.equal(ambig.ok, false);
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'alpha\n');
    assert.equal(fs.existsSync(path.join(ws, 'c.txt')), false);

    // Duplicate path rejected
    const dup = await h.toolRegistry.executeTool(
      'apply_multi_edit',
      {
        edits: [
          { op: 'overwrite', path: 'a.txt', content: 'one' },
          { op: 'overwrite', path: './a.txt', content: 'two' },
        ],
      },
      h.ctx
    );
    assert.equal(dup.ok, false);
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'alpha\n');

    // Non-existent file for op='edit' writes nothing
    const missing = await h.toolRegistry.executeTool(
      'apply_multi_edit',
      {
        edits: [
          { op: 'create', path: 'c.txt', content: 'created' },
          { op: 'edit', path: 'missing.txt', oldText: 'x', newText: 'y' },
        ],
      },
      h.ctx
    );
    assert.equal(missing.ok, false);
    assert.equal(fs.existsSync(path.join(ws, 'c.txt')), false);
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 2: single batch approval shows per-file diffs, redacts secrets in views while writing exact values, and reject rejects whole batch', async () => {
  const ws = createTempDir('opencode-p3s2-appr-');
  const fakeSecret = 'AIzaSyBATCHSECRETVALUE123456789012';
  fs.writeFileSync(path.join(ws, 'a.txt'), 'line A\n', 'utf8');

  const batchArgs = {
    edits: [
      { op: 'edit', path: 'a.txt', oldText: 'line A', newText: 'line A updated' },
      { op: 'create', path: 'config.env', content: `API_KEY=${fakeSecret}\n` },
    ],
  };

  const h = makeHarness(
    ws,
    [
      makePlanTurn(),
      {
        provider: 'gemini',
        model: 'gemini-test',
        content: 'Proposing batch edit.',
        toolCalls: [{ id: 'me-1', name: 'apply_multi_edit', arguments: batchArgs }],
      },
      {
        provider: 'gemini',
        model: 'gemini-test',
        content: 'Batch complete.',
        toolCalls: [],
      },
    ],
    'approval_required'
  );

  try {
    const paused = await h.orchestrator.startTask(h.task.id);
    assert.equal(paused.state, 'awaiting_approval', `Unexpected state: ${paused.last_error}`);

    const pending = h.approvalManager.getPendingApprovalsForTask(h.task.id);
    assert.equal(pending.length, 1);
    const appr = pending[0];
    assert.equal(appr.tool_name, 'apply_multi_edit');
    assert.ok(appr.diffMetadata?.fileDiffs && appr.diffMetadata.fileDiffs.length === 2);
    assert.equal(appr.diffMetadata!.redacted, true);
    assert.equal(appr.diffMetadata!.isFullDiff, false);
    assert.equal(appr.proposed_changes!.includes(fakeSecret), false);
    assert.ok(appr.proposed_changes!.includes('[REDACTED_API_KEY]'));
    assert.equal(appr.tool_arguments.includes(fakeSecret), false);
    assert.equal(appr.diffMetadata!.fileDiffs[1].redacted, true);
    assert.equal(appr.diffMetadata!.fileDiffs[1].diffText.includes(fakeSecret), false);
    assert.ok(appr.diffMetadata!.fileDiffs[1].diffText.includes('[REDACTED_API_KEY]'));

    // Approve and resume: exact unredacted secret must be written to disk
    h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
    const done = await h.orchestrator.resumeTask(h.task.id);
    assert.equal(done.state, 'completed_with_warnings');
    assert.ok(done.validation_evidence?.includes("without calling read_file afterward"));
    assert.ok(done.validation_evidence?.includes("Verified file 'a.txt' on disk"));
    assert.ok(done.validation_evidence?.includes("Verified file 'config.env' on disk"));
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'line A updated\n');
    assert.equal(fs.readFileSync(path.join(ws, 'config.env'), 'utf8'), `API_KEY=${fakeSecret}\n`);

    // Reject path: rejecting rejects the whole batch (zero files changed/created)
    fs.writeFileSync(path.join(ws, 'r1.txt'), 'orig\n', 'utf8');
    const rejSession = h.sessionService.createSession(
      h.project.id,
      'Reject Test',
      'gemini',
      'gemini-test',
      undefined,
      'approval_required'
    );
    const rejTask = h.taskStore.createTask({
      sessionId: rejSession.id,
      goal: 'Batch reject',
      permissionMode: 'approval_required',
    });
    const rejProvider = new ScriptedProvider([
      makePlanTurn(),
      {
        provider: 'gemini',
        model: 'gemini-test',
        content: 'Propose batch to reject.',
        toolCalls: [
          {
            id: 'me-rej',
            name: 'apply_multi_edit',
            arguments: {
              edits: [
                { op: 'edit', path: 'r1.txt', oldText: 'orig', newText: 'new' },
                { op: 'create', path: 'r2.txt', content: 'should not exist' },
              ],
            },
          },
        ],
      },
      { provider: 'gemini', model: 'gemini-test', content: 'Stopped.', toolCalls: [] },
    ]);
    const rejContext = new ContextManager(h.taskStore);
    const rejOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: rejContext,
      planningService: new PlanningService(h.taskStore, h.toolRegistry),
      sessionService: h.sessionService,
      providerResolver: () => rejProvider,
      verifyCapabilities: false,
    });
    const rejPaused = await rejOrch.startTask(rejTask.id);
    assert.equal(rejPaused.state, 'awaiting_approval');
    const rejAppr = h.approvalManager.getPendingApprovalsForTask(rejTask.id)[0];
    h.approvalManager.decideApproval({ approvalId: rejAppr.id, decision: 'rejected', note: 'no thanks' });
    await rejOrch.resumeTask(rejTask.id);
    assert.equal(fs.readFileSync(path.join(ws, 'r1.txt'), 'utf8'), 'orig\n');
    assert.equal(fs.existsSync(path.join(ws, 'r2.txt')), false);
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 2: file changed after approval is not overwritten', async () => {
  const ws = createTempDir('opencode-p3s2-stale-');
  fs.writeFileSync(path.join(ws, 'a.txt'), 'before A\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'b.txt'), 'before B\n', 'utf8');

  const h = makeHarness(
    ws,
    [
      makePlanTurn(),
      {
        provider: 'gemini',
        model: 'gemini-test',
        content: 'Propose batch edit.',
        toolCalls: [
          {
            id: 'me-stale',
            name: 'apply_multi_edit',
            arguments: {
              edits: [
                { op: 'edit', path: 'a.txt', oldText: 'before A', newText: 'after A' },
                { op: 'edit', path: 'b.txt', oldText: 'before B', newText: 'after B' },
              ],
            },
          },
        ],
      },
      {
        provider: 'gemini',
        model: 'gemini-test',
        content: 'Conflict reported; stopped without overwriting.',
        toolCalls: [],
      },
    ],
    'approval_required'
  );

  try {
    const paused = await h.orchestrator.startTask(h.task.id);
    assert.equal(paused.state, 'awaiting_approval', `Unexpected state: ${paused.last_error}`);
    const appr = h.approvalManager.getPendingApprovalsForTask(h.task.id)[0];
    h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });

    // Simulate user editing b.txt AFTER approving
    fs.writeFileSync(path.join(ws, 'b.txt'), 'USER MANUAL EDIT\n', 'utf8');

    const resumed = await h.orchestrator.resumeTask(h.task.id);
    assert.equal(resumed.state, 'failed');
    assert.ok(
      (resumed.last_error || '').includes('changed after approval'),
      `Expected last_error to mention changed after approval, got: ${resumed.last_error}`
    );
    assert.equal(
      (resumed.last_error || '').includes('model claimed completion without inspecting'),
      false,
      `Unexpected generic last_error: ${resumed.last_error}`
    );
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'before A\n');
    assert.equal(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8'), 'USER MANUAL EDIT\n');

    const execs = h.taskStore.getToolExecutionsForTask(h.task.id);
    const meExec = execs.find((e) => e.tool_name === 'apply_multi_edit');
    assert.ok(meExec);
    assert.equal(meExec!.status, 'failed');
    assert.ok((meExec!.output_text || '').includes('changed after approval'));
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 2: mid-batch failure rolls back earlier files cleanly; failed rollback marks outcome_unknown with per-file hashes', async () => {
  const ws = createTempDir('opencode-p3s2-rb-');
  const h = makeHarness(ws, [], 'autonomous_editing');

  try {
    fs.writeFileSync(path.join(ws, 'a.txt'), 'original A\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'b.txt'), 'original B\n', 'utf8');

    // Subclass FilesystemSandbox to fail specifically when writing b.txt
    class FailingMidBatchSandbox extends FilesystemSandbox {
      public failOn: string | null = 'b.txt';
      public afterWriteHook: (() => void) | null = null;
      public override writeFile(filePath: string, content: string): void {
        if (this.failOn && filePath === this.failOn) {
          this.afterWriteHook?.();
          throw new Error('simulated disk error on b.txt');
        }
        super.writeFile(filePath, content);
      }
    }

    const rbSandbox = new FailingMidBatchSandbox(ws);
    const res = await h.toolRegistry.executeTool(
      'apply_multi_edit',
      {
        edits: [
          { op: 'edit', path: 'a.txt', oldText: 'original A', newText: 'updated A' },
          { op: 'create', path: 'newfile.txt', content: 'temp created\n' },
          { op: 'edit', path: 'b.txt', oldText: 'original B', newText: 'updated B' },
        ],
      },
      { ...h.ctx, sandbox: rbSandbox }
    );
    assert.equal(res.ok, false);
    assert.equal(res.outcomeStatus, 'failed');
    assert.equal(res.sideEffectsPossible, false);
    assert.ok(res.errorMessage?.includes('Rollback complete'));
    assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'original A\n');
    assert.equal(fs.existsSync(path.join(ws, 'newfile.txt')), false);
    assert.equal(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8'), 'original B\n');

    // Now simulate rollback failure: externally mutate a.txt right before b.txt fails
    const rbFailSandbox = new FailingMidBatchSandbox(ws);
    rbFailSandbox.afterWriteHook = () => {
      fs.writeFileSync(path.join(ws, 'a.txt'), 'EXTERNAL CONCURRENT CHANGE\n', 'utf8');
    };
    const opId = h.taskStore.getJournal().createTraceOperation({
      sessionId: h.session.id,
      taskId: h.task.id,
      operationType: 'tool_call',
      name: 'apply_multi_edit',
      initialStatus: 'running',
    });
    const rbFailRes = await h.toolRegistry.executeTool(
      'apply_multi_edit',
      {
        edits: [
          { op: 'edit', path: 'a.txt', oldText: 'original A', newText: 'updated A' },
          { op: 'edit', path: 'b.txt', oldText: 'original B', newText: 'updated B' },
        ],
      },
      {
        ...h.ctx,
        operationId: opId,
        sandbox: rbFailSandbox,
        recordMutationExpectation: (exp) => {
          h.db
            .prepare(`UPDATE execution_journal SET input_metadata = ? WHERE operation_id = ?`)
            .run(JSON.stringify({ mutationExpectation: exp }), opId);
        },
      }
    );
    assert.equal(rbFailRes.ok, false);
    assert.equal(rbFailRes.outcomeStatus, 'outcome_unknown');
    assert.equal(rbFailRes.sideEffectsPossible, true);
    h.taskStore.getJournal().updateStatus(opId, 'outcome_unknown', { mutationStarted: true });

    const diag = h.orchestrator.inspectUnknownOperation(opId);
    assert.equal(diag.classification, 'partially_applied');
    assert.equal(diag.targetDiagnostics?.length, 2);
    const diagA = diag.targetDiagnostics!.find((d) => d.targetPath === 'a.txt')!;
    const diagB = diag.targetDiagnostics!.find((d) => d.targetPath === 'b.txt')!;
    assert.equal(diagA.beforeSha256, sha256('original A\n'));
    assert.equal(diagA.expectedAfterSha256, sha256('updated A\n'));
    assert.equal(diagA.actualState.sha256, sha256('EXTERNAL CONCURRENT CHANGE\n'));
    assert.equal(diagB.actualState.sha256, sha256('original B\n'));
  } finally {
    h.cleanup();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Stage 2: real process killed mid-batch recovers as outcome_unknown with per-file hashes', async () => {
  const ws = createTempDir('opencode-p3s2-crash-');
  const dbDir = createTempDir('opencode-p3s2-crashdb-');
  const dbPath = path.join(dbDir, 'crash.sqlite');
  const scriptPath = path.join(dbDir, 'crash-worker.ts');

  fs.writeFileSync(path.join(ws, 'f1.txt'), 'before-1\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'f2.txt'), 'before-2\n', 'utf8');

  const workerCode = `
import { createDatabase } from ${JSON.stringify(path.resolve('server/db.ts'))};
import { SessionService } from ${JSON.stringify(path.resolve('server/sessionService.ts'))};
import { TaskStore } from ${JSON.stringify(path.resolve('server/agent/taskStore.ts'))};
import { createDefaultToolRegistry } from ${JSON.stringify(path.resolve('server/agent/tools.ts'))};
import { FilesystemSandbox } from ${JSON.stringify(path.resolve('server/sandbox.ts'))};

const db = createDatabase(${JSON.stringify(dbPath)});
const sessionService = new SessionService(db);
const taskStore = new TaskStore(db);
const project = sessionService.createProject('CrashProj', ${JSON.stringify(ws)}, 'proj-crash');
const session = sessionService.createSession(project.id, 'CrashSess', 'gemini', 'gemini-test', 'sess-crash', 'autonomous_editing');
const task = taskStore.createTask({ sessionId: session.id, goal: 'Crash mid-batch', permissionMode: 'autonomous_editing' });
taskStore.transitionTaskState(task.id, 'planning', 'planning batch');
taskStore.transitionTaskState(task.id, 'executing', 'running batch');
const opId = taskStore.getJournal().createTraceOperation({
  sessionId: session.id,
  taskId: task.id,
  operationType: 'tool_call',
  name: 'apply_multi_edit',
  initialStatus: 'running',
});

class PausingSandbox extends FilesystemSandbox {
  public override writeFile(filePath: string, content: string): void {
    if (filePath === 'f2.txt') {
      process.stdout.write(JSON.stringify({ event: 'MID_BATCH', taskId: task.id, opId }) + '\\n');
      // Wait to be SIGKILLed mid-batch
      const waitEnd = Date.now() + 15000;
      while (Date.now() < waitEnd) {}
    }
    super.writeFile(filePath, content);
  }
}

const registry = createDefaultToolRegistry();
(async () => {
  await registry.executeTool('apply_multi_edit', {
    edits: [
      { op: 'edit', path: 'f1.txt', oldText: 'before-1', newText: 'after-1' },
      { op: 'edit', path: 'f2.txt', oldText: 'before-2', newText: 'after-2' },
    ]
  }, {
    projectId: project.id,
    sessionId: session.id,
    taskId: task.id,
    operationId: opId,
    sandbox: new PausingSandbox(${JSON.stringify(ws)}),
    taskStore,
    recordMutationExpectation(exp) {
      db.prepare('UPDATE execution_journal SET input_metadata = ? WHERE operation_id = ?')
        .run(JSON.stringify({ mutationExpectation: exp }), opId);
    }
  });
})();
`;
  fs.writeFileSync(scriptPath, workerCode, 'utf8');

  try {
    const info = await new Promise<{ taskId: string; opId: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Crash worker timed out. stderr=${err}`));
      }, 20_000);
      child.stderr.on('data', (d) => {
        err += d.toString();
      });
      child.stdout.on('data', (d) => {
        out += d.toString();
        for (const line of out.split('\n')) {
          if (line.includes('MID_BATCH')) {
            clearTimeout(timer);
            const parsed = JSON.parse(line.trim());
            child.kill('SIGKILL');
            child.once('close', () => resolve({ taskId: parsed.taskId, opId: parsed.opId }));
            return;
          }
        }
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.once('exit', (code) => {
        if (!out.includes('MID_BATCH')) {
          clearTimeout(timer);
          reject(new Error(`Worker exited early (${code}). stderr=${err}`));
        }
      });
    });

    const db2 = createDatabase(dbPath);
    try {
      const store2 = new TaskStore(db2);
      const sess2 = new SessionService(db2);
      const recovered = store2.recoverInterruptedTasks();
      assert.equal(recovered, 1);

      const taskAfter = store2.getTask(info.taskId)!;
      assert.equal(taskAfter.state, 'paused_recovery');

      const opAfter = store2.getJournal().getOperation(info.opId)!;
      assert.equal(opAfter.status, 'outcome_unknown');

      const ctx2 = new ContextManager(store2);
      const reg2 = createDefaultToolRegistry();
      const orch2 = new AgentOrchestrator({
        taskStore: store2,
        toolRegistry: reg2,
        approvalManager: new ApprovalManager(store2),
        contextManager: ctx2,
        planningService: new PlanningService(store2, reg2),
        sessionService: sess2,
        providerResolver: () => new ScriptedProvider([]),
        verifyCapabilities: false,
      });

      const diags = orch2.getUnknownOperationsDiagnostics(info.taskId);
      assert.equal(diags.length, 1);
      assert.equal(diags[0].classification, 'partially_applied');
      assert.equal(diags[0].targetDiagnostics?.length, 2);

      const d1 = diags[0].targetDiagnostics!.find((t) => t.targetPath === 'f1.txt')!;
      const d2 = diags[0].targetDiagnostics!.find((t) => t.targetPath === 'f2.txt')!;
      assert.equal(d1.beforeSha256, sha256('before-1\n'));
      assert.equal(d1.expectedAfterSha256, sha256('after-1\n'));
      assert.equal(d1.actualState.sha256, sha256('after-1\n'));
      assert.equal(d1.classification, 'confirmed_success');

      assert.equal(d2.beforeSha256, sha256('before-2\n'));
      assert.equal(d2.expectedAfterSha256, sha256('after-2\n'));
      assert.equal(d2.actualState.sha256, sha256('before-2\n'));
      assert.equal(d2.classification, 'confirmed_no_side_effect');
    } finally {
      db2.close();
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

test('Stage 2: path escape through symlink or directory junction is blocked', async (t) => {
  const outer = createTempDir('opencode-p3s2-outer-');
  const ws = path.join(outer, 'workspace');
  const outsideTarget = path.join(outer, 'outside');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideTarget, { recursive: true });
  const secretFile = path.join(outsideTarget, 'secret.txt');
  fs.writeFileSync(secretFile, 'DO NOT TOUCH\n', 'utf8');

  const h = makeHarness(ws, [], 'autonomous_editing');
  try {
    const linkPath = path.join(ws, 'escape_link');
    try {
      fs.symlinkSync(outsideTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err: any) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip(`OS denied creating symlink/junction (${err.code})`);
        return;
      }
      throw err;
    }

    const res = await h.toolRegistry.executeTool(
      'apply_multi_edit',
      {
        edits: [
          { op: 'create', path: 'ok.txt', content: 'should not be created\n' },
          { op: 'overwrite', path: 'escape_link/secret.txt', content: 'PWNED\n' },
        ],
      },
      h.ctx
    );
    assert.equal(res.ok, false);
    assert.equal(res.errorType, 'sandbox_error');
    assert.equal(fs.existsSync(path.join(ws, 'ok.txt')), false);
    assert.equal(fs.readFileSync(secretFile, 'utf8'), 'DO NOT TOUCH\n');
  } finally {
    h.cleanup();
    fs.rmSync(outer, { recursive: true, force: true });
  }
});
