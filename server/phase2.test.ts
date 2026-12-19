import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import type { AddressInfo } from 'net';
import Database from 'better-sqlite3';
import { createApiApp } from '../server.js';
import { createDatabase } from './db.js';
import {
  GeminiProvider,
  OllamaProvider,
  type ModelProvider,
  type ProviderCapability,
  type ProviderMessageRequest,
  type ProviderMessageResponse,
} from './providers.js';
import { ApiAuthManager, WorkspacePolicy } from './security.js';
import { SessionService } from './sessionService.js';
import { ApprovalError, ApprovalManager } from './agent/approvalManager.js';
import { ContextManager } from './agent/contextManager.js';
import {
  AgentOrchestrator,
  OrchestratorError,
  type ProviderResolver,
} from './agent/orchestrator.js';
import { PlanningError, PlanningService } from './agent/planningService.js';
import {
  AgentStateTransitionError,
  assertValidAgentTransition,
  isValidAgentTransition,
} from './agent/stateMachine.js';
import { TaskConflictError, TaskStore, type PermissionMode } from './agent/taskStore.js';
import { ToolRegistry } from './agent/toolRegistry.js';
import { createDefaultToolRegistry } from './agent/tools.js';
import { FilesystemSandbox } from './sandbox.js';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

interface ScriptedTurn {
  check?: (req: ProviderMessageRequest, turnIndex: number) => void;
  response?: Partial<Omit<ProviderMessageResponse, 'model' | 'provider'>>;
  error?: Error;
}

class ScriptedProvider implements ModelProvider {
  public readonly name: string;
  public readonly requests: ProviderMessageRequest[] = [];
  private readonly turns: ScriptedTurn[];
  private readonly capabilityResult: ProviderCapability;
  private cursor = 0;

  constructor(
    name: string,
    turns: ScriptedTurn[],
    capabilityOverride: Partial<ProviderCapability> = {}
  ) {
    this.name = name;
    this.turns = turns;
    this.capabilityResult = {
      model: capabilityOverride.model || 'scripted-model',
      supportsTools: capabilityOverride.supportsTools ?? true,
      advertisedToolSupport: capabilityOverride.advertisedToolSupport ?? true,
      functionalProbePassed: capabilityOverride.functionalProbePassed ?? true,
      probeExecuted: capabilityOverride.probeExecuted ?? true,
      error: capabilityOverride.error,
      notes: capabilityOverride.notes || 'Scripted provider functional probe passed.',
    };
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    return { success: true, message: 'Scripted connection OK' };
  }

  async probeCapabilities(modelName: string): Promise<ProviderCapability> {
    return { ...this.capabilityResult, model: modelName };
  }

  async sendMessage(request: ProviderMessageRequest): Promise<ProviderMessageResponse> {
    const idx = this.cursor++;
    this.requests.push(request);
    const turn = this.turns[idx];
    if (!turn) {
      throw new Error(`Unexpected extra model request #${idx + 1} to scripted provider '${this.name}'.`);
    }
    turn.check?.(request, idx);
    if (turn.error) {
      throw turn.error;
    }
    return {
      content: turn.response?.content ?? '',
      toolCalls: turn.response?.toolCalls ?? [],
      tokensUsed: turn.response?.tokensUsed ?? 42,
      model: request.model,
      provider: this.name,
    };
  }
}

function createTempHarness() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-p2-'));
  const workspace = path.join(tempRoot, 'workspace');
  const outsideDir = path.join(tempRoot, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(workspace, 'README.md'), '# Sample Workspace\nUser existing notes.\n', 'utf8');
  fs.writeFileSync(
    path.join(workspace, 'src', 'index.ts'),
    `export function main(): string {\n  return 'hello';\n}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_WORKSPACE_SECRET', 'utf8');

  const dbPath = path.join(tempRoot, 'test-p2.db');
  const db = createDatabase(dbPath);
  const sessionService = new SessionService(db);
  const taskStore = new TaskStore(db);
  const toolRegistry = createDefaultToolRegistry();
  const approvalManager = new ApprovalManager(taskStore);
  const contextManager = new ContextManager(taskStore);
  const planningService = new PlanningService(taskStore, toolRegistry);

  const project = sessionService.createProject('Phase2 Test Project', workspace, 'proj-test');
  const cleanup = () => {
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  };

  return {
    tempRoot,
    workspace,
    outsideDir,
    db,
    sessionService,
    taskStore,
    toolRegistry,
    approvalManager,
    contextManager,
    planningService,
    project,
    cleanup,
  };
}

function validPlanJson(requiredTools: string[] = ['list_directory', 'read_file', 'write_file']) {
  return JSON.stringify({
    intendedOutcome: 'Inspect workspace and create/verify helper module.',
    relevantFiles: ['src/index.ts', 'src/helper.ts'],
    risks: ['Ensure existing user files remain intact'],
    requiredTools,
    steps: [
      {
        id: 'step-1',
        title: 'Inspect workspace',
        description: 'List directory contents and read src/index.ts.',
        dependencies: [],
        expectedOutput: 'Directory listing and src/index.ts source snapshot.',
        acceptanceCriteria: 'Workspace root and src/index.ts contents observed.',
        relatedFiles: ['src/index.ts'],
      },
      {
        id: 'step-2',
        title: 'Write and verify helper',
        description: 'Create src/helper.ts and read it back.',
        dependencies: ['step-1'],
        expectedOutput: 'Created src/helper.ts module exporting greet().',
        acceptanceCriteria: 'src/helper.ts exists on disk with matching SHA-256 read back.',
        relatedFiles: ['src/helper.ts'],
      },
    ],
  });
}

async function withHttpServer(
  app: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function apiJson(
  baseUrl: string,
  urlPath: string,
  token: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

test('Phase 2.1: Agent State Machine enforces valid transitions, debugging loop, and validation evidence', () => {
  assert.equal(isValidAgentTransition('pending', 'planning'), true);
  assert.equal(isValidAgentTransition('validating', 'debugging'), true);
  assert.equal(isValidAgentTransition('debugging', 'executing'), true);
  assert.equal(isValidAgentTransition('executing', 'validating'), true);
  assert.equal(isValidAgentTransition('pending', 'completed'), false);
  assert.equal(isValidAgentTransition('completed', 'executing'), false);
  assert.equal(isValidAgentTransition('executing', 'paused_recovery'), true);
  assert.equal(isValidAgentTransition('paused_recovery', 'executing'), true);

  assert.throws(
    () => assertValidAgentTransition('pending', 'completed', { validationEvidence: 'x' }),
    AgentStateTransitionError
  );
  assert.throws(
    () => assertValidAgentTransition('validating', 'completed', { validationEvidence: '' }),
    AgentStateTransitionError
  );
  assert.throws(
    () => assertValidAgentTransition('validating', 'completed_with_warnings', {}),
    AgentStateTransitionError
  );
  assert.doesNotThrow(() =>
    assertValidAgentTransition('validating', 'completed', {
      validationEvidence: 'Verified SHA-256 on disk',
    })
  );
});

test('Phase 2.2: Sandboxed tool registry executes all 7 tools and blocks traversal, symlinks, junctions, invalid args, and timeouts', async (t) => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Tool test',
      'gemini',
      'gemini-test',
      'sess-tools',
      'autonomous_editing'
    );
    const task = h.taskStore.createTask({ sessionId: session.id, goal: 'Test tools' });
    const sandbox = new FilesystemSandbox(h.workspace);
    const opId = h.taskStore.getJournal().createTraceOperation({
      sessionId: session.id,
      taskId: task.id,
      operationType: 'tool_call',
      name: 'tool_suite',
      initialStatus: 'running',
    });
    const ctx = {
      projectId: h.project.id,
      sessionId: session.id,
      taskId: task.id,
      operationId: opId,
      sandbox,
      taskStore: h.taskStore,
    };

    // 1. list_directory
    const listRes = await h.toolRegistry.executeTool('list_directory', { path: '.' }, ctx);
    assert.equal(listRes.ok, true);
    assert.equal(JSON.parse(listRes.outputText).entries.some((e: any) => e.name === 'README.md'), true);

    // 2. read_file (full + line slice)
    const readRes = await h.toolRegistry.executeTool(
      'read_file',
      { path: 'src/index.ts', startLine: 1, endLine: 2 },
      ctx
    );
    assert.equal(readRes.ok, true);
    assert.match(JSON.parse(readRes.outputText).content, /export function main/);

    // 3. search_files
    const searchRes = await h.toolRegistry.executeTool('search_files', { query: 'hello' }, ctx);
    assert.equal(searchRes.ok, true);
    assert.equal(JSON.parse(searchRes.outputText).matchCount, 1);

    // 4. write_file + SHA-256 tracking
    const writeRes = await h.toolRegistry.executeTool(
      'write_file',
      { path: 'src/new_mod.ts', content: 'export const x = 1;\nexport const y = 2;\n' },
      ctx
    );
    assert.equal(writeRes.ok, true);
    const modsAfterWrite = h.taskStore.getFileModificationsForTask(task.id);
    assert.equal(modsAfterWrite.length, 1);
    assert.equal(modsAfterWrite[0].action, 'created');
    assert.equal(modsAfterWrite[0].existed_before, 0);
    assert.equal(modsAfterWrite[0].after_sha256, sha256('export const x = 1;\nexport const y = 2;\n'));

    // 5. edit_file (unique match succeeds, ambiguous match fails)
    const editRes = await h.toolRegistry.executeTool(
      'edit_file',
      { path: 'src/new_mod.ts', oldText: 'export const x = 1;', newText: 'export const x = 42;' },
      ctx
    );
    assert.equal(editRes.ok, true);
    assert.equal(sandbox.readFile('src/new_mod.ts'), 'export const x = 42;\nexport const y = 2;\n');

    const badEdit = await h.toolRegistry.executeTool(
      'edit_file',
      { path: 'src/new_mod.ts', oldText: 'export const', newText: 'let' },
      ctx
    );
    assert.equal(badEdit.ok, false);
    assert.equal(badEdit.errorType, 'validation_error');

    // 6 & 7. get_project_info + get_execution_history
    const infoRes = await h.toolRegistry.executeTool('get_project_info', {}, ctx);
    assert.equal(infoRes.ok, true);
    assert.equal(JSON.parse(infoRes.outputText).agentOwnedModificationsCount, 2);

    const histRes = await h.toolRegistry.executeTool('get_execution_history', {}, ctx);
    assert.equal(histRes.ok, true);
    assert.equal(JSON.parse(histRes.outputText).agentOwnedFileModifications.length, 2);

    // Security & error handling checks
    const traversal = await h.toolRegistry.executeTool('read_file', { path: '../outside/secret.txt' }, ctx);
    assert.equal(traversal.ok, false);
    assert.equal(traversal.errorType, 'sandbox_error');

    // Directory junction escape attempt (works without elevated privileges on Windows)
    const junctionPath = path.join(h.workspace, 'junction-out');
    fs.symlinkSync(h.outsideDir, junctionPath, 'junction');
    const junctionRead = await h.toolRegistry.executeTool(
      'read_file',
      { path: 'junction-out/secret.txt' },
      ctx
    );
    assert.equal(junctionRead.ok, false);
    assert.equal(junctionRead.errorType, 'sandbox_error');

    const junctionWrite = await h.toolRegistry.executeTool(
      'write_file',
      { path: 'junction-out/pwned.txt', content: 'escaped' },
      ctx
    );
    assert.equal(junctionWrite.ok, false);
    assert.equal(junctionWrite.errorType, 'sandbox_error');

    const junctionList = await h.toolRegistry.executeTool(
      'list_directory',
      { path: 'junction-out' },
      ctx
    );
    assert.equal(junctionList.ok, false);
    assert.equal(junctionList.errorType, 'sandbox_error');
    assert.equal(fs.existsSync(path.join(h.outsideDir, 'pwned.txt')), false);

    // Symlink escape attempt (requires elevated privileges / Developer Mode on Windows)
    await t.test('blocks file symlink escape attempts when OS permits symlinks', async (subTest) => {
      try {
        fs.symlinkSync(path.join(h.outsideDir, 'secret.txt'), path.join(h.workspace, 'leak.txt'));
      } catch (err: any) {
        if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOTSUP') {
          subTest.skip(`Skipped: OS does not permit symlink creation (${err.code}).`);
          return;
        }
        throw err;
      }

      const symlinkRes = await h.toolRegistry.executeTool('read_file', { path: 'leak.txt' }, ctx);
      assert.equal(symlinkRes.ok, false);
      assert.equal(symlinkRes.errorType, 'sandbox_error');
    });

    // Malformed JSON string arguments
    const malformedRes = await h.toolRegistry.executeTool('read_file', '{bad json', ctx);
    assert.equal(malformedRes.ok, false);
    assert.equal(malformedRes.errorType, 'validation_error');

    // Unknown tool
    const unknownRes = await h.toolRegistry.executeTool('delete_everything', {}, ctx);
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.errorType, 'unknown_tool');

    // Output truncation
    const bigContent = 'A'.repeat(25_000);
    sandbox.writeFile('big.txt', bigContent);
    const truncRes = await h.toolRegistry.executeTool('read_file', { path: 'big.txt' }, { ...ctx, maxOutputChars: 500 });
    assert.equal(truncRes.ok, true);
    assert.equal(truncRes.truncated, true);
    assert.match(truncRes.outputText, /truncated/);

    // Timeout enforcement on custom registry
    const slowRegistry = new ToolRegistry();
    slowRegistry.register({
      name: 'slow_tool',
      description: 'Slow tool for timeout test',
      parameters: { type: 'object', properties: {} },
      permissionLevel: 'read',
      timeoutMs: 30,
      maxOutputChars: 1000,
      validateArgs: () => ({}),
      async execute() {
        await new Promise((r) => setTimeout(r, 250));
        return { ok: true };
      },
    });
    const timeoutRes = await slowRegistry.executeTool('slow_tool', {}, ctx);
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.errorType, 'timeout');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.3: PlanningService validates structured plans and rejects invalid, cycle, or policy-incompatible plans', async () => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Plan test',
      'gemini',
      'gemini-test',
      'sess-plan',
      'read_only'
    );
    const task = h.taskStore.createTask({ sessionId: session.id, goal: 'Inspect repo' });

    // Reject plan attempting write_file in read_only mode
    const invalidPolicy = h.planningService.validatePlanStructure(
      {
        intendedOutcome: 'Write a file',
        relevantFiles: ['a.ts'],
        risks: [],
        requiredTools: ['write_file'],
        steps: [
          {
            id: 's1',
            title: 'Write',
            description: 'Write file',
            dependencies: [],
            expectedOutput: 'Created a.ts file',
            acceptanceCriteria: 'a.ts exists on disk',
            relatedFiles: ['a.ts'],
          },
        ],
      },
      task
    );
    assert.equal(invalidPolicy.valid, false);
    assert.match(invalidPolicy.errors.join(' '), /read_only/);

    // Reject circular dependencies
    const cyclePlan = h.planningService.validatePlanStructure(
      {
        intendedOutcome: 'Cycle test',
        relevantFiles: [],
        risks: [],
        requiredTools: ['read_file'],
        steps: [
          {
            id: 's1',
            title: 'One',
            description: 'First',
            dependencies: ['s2'],
            expectedOutput: 'Step 1 artifact',
            acceptanceCriteria: 'Done 1 verified',
            relatedFiles: [],
          },
          {
            id: 's2',
            title: 'Two',
            description: 'Second',
            dependencies: ['s1'],
            expectedOutput: 'Step 2 artifact',
            acceptanceCriteria: 'Done 2 verified',
            relatedFiles: [],
          },
        ],
      },
      task
    );
    assert.equal(cyclePlan.valid, false);
    assert.match(cyclePlan.errors.join(' '), /Circular dependency/);

    // Reject malformed JSON from model
    const badProvider = new ScriptedProvider('gemini', [{ response: { content: 'Not JSON at all' } }]);
    await assert.rejects(
      () =>
        h.planningService.createAndValidatePlan({
          task,
          provider: badProvider,
          projectSummary: '{}',
        }),
      PlanningError
    );

    // Accept markdown-fenced valid plan and persist to SQLite
    const goodProvider = new ScriptedProvider('gemini', [
      {
        response: {
          content: '```json\n' + validPlanJson(['list_directory', 'read_file']) + '\n```',
        },
      },
    ]);
    const saved = await h.planningService.createAndValidatePlan({
      task,
      provider: goodProvider,
      projectSummary: '{}',
    });
    assert.equal(saved.plan.validated, 1);
    assert.equal(saved.items.length, 2);
  } finally {
    h.cleanup();
  }
});

test('Phase 2.4: ContextManager deduplicates file reads and compacts under tight token budget while preserving critical state', () => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Context test',
      'gemini',
      'gemini-test',
      'sess-ctx',
      'approval_required'
    );
    const task = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Preserve critical facts across compaction',
      limits: { maxContextTokens: 650 },
    });

    const planBundle = h.taskStore.savePlan(
      task.id,
      session.id,
      task.goal,
      JSON.parse(validPlanJson(['read_file'])),
      true
    );

    // Save repeated read_file calls + lengthy messages so budget triggers deduplication & compaction
    h.sessionService.saveUserMessage(session.id, task.goal);
    for (let i = 0; i < 6; i++) {
      const callId = `call-read-${i}`;
      h.sessionService.saveAssistantMessage(session.id, `Turn ${i}: reading src/index.ts`, [
        { id: callId, name: 'read_file', arguments: { path: 'src/index.ts' } },
      ]);
      h.sessionService.saveToolResults(session.id, [
        {
          callId,
          name: 'read_file',
          result: JSON.stringify({
            path: 'src/index.ts',
            content: `// Snapshot ${i}\n` + 'export const filler = "abcdefghij";\n'.repeat(18),
          }),
        },
      ]);
    }
    // Add an unresolved tool call that MUST be preserved
    h.sessionService.saveAssistantMessage(session.id, 'Requesting final write', [
      { id: 'call-unresolved', name: 'write_file', arguments: { path: 'src/out.ts', content: 'ok' } },
    ]);

    const approval = h.approvalManager.createApprovalRequest({
      sessionId: session.id,
      taskId: task.id,
      toolCallId: 'call-unresolved',
      toolName: 'write_file',
      targetFile: 'src/out.ts',
      intendedAction: 'Create src/out.ts',
      reason: 'Requires approval',
      toolArguments: { path: 'src/out.ts', content: 'ok' },
    });

    const built = h.contextManager.buildContext({
      task,
      iteration: 7,
      projectInfoSummary: 'Sample workspace',
      planBundle,
      pendingApprovals: [approval],
      rawMessages: h.sessionService.getSessionMessages(session.id),
      persistSnapshot: true,
    });

    assert.equal(built.compacted, true);
    assert.match(built.systemInstruction, /Preserve critical facts across compaction/);
    assert.match(built.systemInstruction, /Pending approval/);
    assert.match(built.systemInstruction, /Execution Plan/);
    // Unresolved tool call retained
    const hasUnresolvedCall = built.messages.some(
      (m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.id === 'call-unresolved')
    );
    assert.equal(hasUnresolvedCall, true);

    const snapshots = h.taskStore.getContextSnapshotsForTask(task.id);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].compacted, 1);
  } finally {
    h.cleanup();
  }
});

test('Phase 2.5: Permission modes enforce read_only denials, approval pause/reject/approve, and cross-session rejection', async () => {
  const h = createTempHarness();
  try {
    // A. read_only refuses writes cleanly without modifying disk
    const roSession = h.sessionService.createSession(
      h.project.id,
      'Read only',
      'gemini',
      'gemini-test',
      'sess-ro',
      'read_only'
    );
    const roTask = h.taskStore.createTask({
      sessionId: roSession.id,
      goal: 'Inspect files only',
      permissionMode: 'read_only',
    });

    const roProvider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['list_directory', 'read_file']) } },
      {
        response: {
          content: 'Attempting unauthorized write first',
          toolCalls: [
            { id: 'c1', name: 'write_file', arguments: { path: 'src/blocked.ts', content: 'bad' } },
          ],
        },
      },
      {
        check(req) {
          const toolMsg = req.messages.find((m) => m.role === 'tool');
          assert.ok(toolMsg && toolMsg.role === 'tool');
          assert.match(toolMsg.toolResults[0].result, /permission_denied/);
        },
        response: {
          content: 'Okay, reading README instead',
          toolCalls: [{ id: 'c2', name: 'read_file', arguments: { path: 'README.md' } }],
        },
      },
      { response: { content: 'Completed inspection safely.' } },
    ]);

    const roOrchestrator = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => roProvider,
    });

    const roFinal = await roOrchestrator.startTask(roTask.id);
    assert.equal(roFinal.state, 'completed_with_warnings');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'blocked.ts')), false);

    // B. approval_required rejection path + cross-session 403 & duplicate 409 check
    const arSession = h.sessionService.createSession(
      h.project.id,
      'Approval reject test',
      'gemini',
      'gemini-test',
      'sess-ar',
      'approval_required'
    );
    const arTask = h.taskStore.createTask({
      sessionId: arSession.id,
      goal: 'Try creating a file with approval rejection',
      permissionMode: 'approval_required',
    });

    const arProvider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['list_directory', 'write_file']) } },
      {
        response: {
          content: 'Proposing write',
          toolCalls: [
            { id: 'c-write', name: 'write_file', arguments: { path: 'src/rejected.ts', content: 'nope' } },
          ],
        },
      },
      {
        check(req) {
          const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
          assert.ok(lastTool && lastTool.role === 'tool');
          assert.match(lastTool.toolResults[0].result, /Operator rejected/);
        },
        response: {
          content: 'Checking README instead after rejection',
          toolCalls: [{ id: 'c-read', name: 'read_file', arguments: { path: 'README.md' } }],
        },
      },
      { response: { content: 'Stopped write after operator rejection.' } },
    ]);

    const arOrchestrator = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => arProvider,
    });

    const pausedTask = await arOrchestrator.startTask(arTask.id);
    assert.equal(pausedTask.state, 'awaiting_approval');
    const pending = h.approvalManager.getPendingApprovalsForTask(arTask.id);
    assert.equal(pending.length, 1);

    // Unauthorized cross-session attempt
    assert.throws(
      () =>
        h.approvalManager.decideApproval({
          approvalId: pending[0].id,
          decision: 'approved',
          sessionId: 'sess-other-unauthorized',
        }),
      (err: unknown) => err instanceof ApprovalError && err.statusCode === 403
    );

    // Authorized rejection
    h.approvalManager.decideApproval({
      approvalId: pending[0].id,
      decision: 'rejected',
      sessionId: arSession.id,
      note: 'Do not create this file',
    });

    // Duplicate decision rejected with 409
    assert.throws(
      () =>
        h.approvalManager.decideApproval({
          approvalId: pending[0].id,
          decision: 'approved',
          sessionId: arSession.id,
        }),
      (err: unknown) => err instanceof ApprovalError && err.statusCode === 409
    );

    const afterReject = await arOrchestrator.resumeTask(arTask.id);
    assert.equal(afterReject.state, 'failed');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'rejected.ts')), false);
  } finally {
    h.cleanup();
  }
});

test('Phase 2.6: Orchestrator enforces capability verification, self-correction, debugging loop, limits, and provider failures', async () => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Orchestrator resilience',
      'ollama',
      'unreliable-model',
      'sess-resilience',
      'autonomous_editing'
    );

    // 1. Capability check blocks models that fail functional tool probe
    const uncapableTask = h.taskStore.createTask({ sessionId: session.id, goal: 'Should block' });
    const uncapableProvider = new ScriptedProvider('ollama', [], {
      functionalProbePassed: false,
      supportsTools: false,
      notes: 'Model ignored tool call probe.',
    });
    const orch1 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => uncapableProvider,
    });
    const failedCap = await orch1.startTask(uncapableTask.id);
    assert.equal(failedCap.state, 'failed');
    assert.match(failedCap.last_error || '', /rejected for autonomous execution/i);

    // 2. Unknown tool feedback + premature completion -> validating -> debugging -> executing -> read_file -> completed
    const debugTask = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Self-correct and enter debugging when claiming done without inspecting',
      model: 'capable-model',
    });
    const debugProvider = new ScriptedProvider('ollama', [
      { response: { content: validPlanJson(['read_file']) } },
      // Turn 1: premature completion with 0 tool calls -> should trigger validating -> debugging -> executing!
      { response: { content: 'All done immediately!' } },
      // Turn 2: after debugging directive, calls nonexistent tool -> gets structured error feedback
      {
        check(req) {
          assert.match(req.systemInstruction || '', /VALIDATION FAILED/);
        },
        response: {
          content: 'Trying bad tool',
          toolCalls: [{ id: 'bad-tc', name: 'nonexistent_tool', arguments: {} }],
        },
      },
      // Turn 3: recovers and calls read_file
      {
        check(req) {
          const lastTool = [...req.messages].reverse().find((m) => m.role === 'tool');
          assert.ok(lastTool && lastTool.role === 'tool');
          assert.match(lastTool.toolResults[0].result, /Unknown tool/);
        },
        response: {
          content: 'Inspecting real file',
          toolCalls: [{ id: 'good-tc', name: 'read_file', arguments: { path: 'src/index.ts' } }],
        },
      },
      { response: { content: 'Inspected src/index.ts and verified everything.' } },
    ]);

    const orch2 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => debugProvider,
    });

    const debugFinal = await orch2.startTask(debugTask.id);
    assert.equal(debugFinal.state, 'completed');
    const transitions = h.taskStore.getTransitionsForTask(debugTask.id).map((t) => `${t.from_state}->${t.to_state}`);
    assert.equal(transitions.includes('validating->debugging'), true);
    assert.equal(transitions.includes('debugging->executing'), true);

    // 3. Max iteration limit halts safely into partially_completed when work happened
    const limitTask = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Hit max iterations cleanly',
      model: 'capable-model',
      limits: { maxIterations: 2 },
    });
    const limitProvider = new ScriptedProvider('ollama', [
      { response: { content: validPlanJson(['list_directory']) } },
      { response: { content: 'Step 1', toolCalls: [{ id: 'l1', name: 'list_directory', arguments: { path: '.' } }] } },
      { response: { content: 'Step 2', toolCalls: [{ id: 'l2', name: 'read_file', arguments: { path: 'README.md' } }] } },
    ]);
    const orch3 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => limitProvider,
    });
    const limitFinal = await orch3.startTask(limitTask.id);
    assert.equal(limitFinal.state, 'partially_completed');
    assert.match(limitFinal.last_error || '', /Maximum model iteration limit/);

    // 4. Provider failure after partial progress preserves state without corrupting DB
    const errTask = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Handle mid-run provider error',
      model: 'capable-model',
    });
    const errProvider = new ScriptedProvider('ollama', [
      { response: { content: validPlanJson(['list_directory']) } },
      { response: { content: 'List', toolCalls: [{ id: 'e1', name: 'list_directory', arguments: { path: '.' } }] } },
      { error: new Error('Simulated provider 503 failure') },
    ]);
    const orch4 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => errProvider,
    });
    const errFinal = await orch4.startTask(errTask.id);
    assert.equal(errFinal.state, 'partially_completed');
    assert.match(errFinal.last_error || '', /Simulated provider 503 failure/);
  } finally {
    h.cleanup();
  }
});

test('Phase 2.7: Crash recovery isolates outcome_unknown, blocks blind resume until reconciled, and guards concurrent execution', async () => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Crash recovery',
      'gemini',
      'gemini-test',
      'sess-crash',
      'autonomous_editing'
    );
    const task = h.taskStore.createTask({ sessionId: session.id, goal: 'Simulate mid-tool crash' });
    h.taskStore.savePlan(task.id, session.id, task.goal, JSON.parse(validPlanJson(['write_file', 'read_file'])), true);
    h.taskStore.transitionTaskState(task.id, 'planning', 'Enter planning');
    h.taskStore.transitionTaskState(task.id, 'executing', 'Enter executing');
    h.taskStore.acquireExecutionLock(task.id);

    // Simulate an in-flight write_file journal + tool_execution row interrupted by process crash
    const crashedOpId = h.taskStore.getJournal().createTraceOperation({
      sessionId: session.id,
      taskId: task.id,
      operationType: 'tool_call',
      name: 'write_file',
      inputMetadata: { path: 'src/recovered.ts' },
      provider: 'gemini',
      model: 'gemini-test',
      initialStatus: 'running',
    });
    h.taskStore.recordToolExecutionStart({
      operationId: crashedOpId,
      taskId: task.id,
      sessionId: session.id,
      toolCallId: 'crashed-call-1',
      toolName: 'write_file',
      argumentsJson: JSON.stringify({ path: 'src/recovered.ts', content: 'export const ok = true;\n' }),
      status: 'running',
    });

    // Server restart recovery
    const recoveredCount = h.taskStore.recoverInterruptedTasks(session.id);
    assert.equal(recoveredCount, 1);

    const recoveredTask = h.taskStore.getTask(task.id)!;
    assert.equal(recoveredTask.state, 'paused_recovery');
    assert.equal(recoveredTask.active_run_token, null);

    const unknownOps = h.taskStore.getJournal().getUnknownOperationsForTask(task.id);
    assert.equal(unknownOps.length, 1);
    assert.equal(unknownOps[0].operation_id, crashedOpId);

    // Create the file manually as part of verifying external outcome before reconciling
    fs.writeFileSync(path.join(h.workspace, 'src', 'recovered.ts'), 'export const ok = true;\n', 'utf8');

    const resumeProvider = new ScriptedProvider('gemini', [
      {
        response: {
          content: 'Reading src/recovered.ts to verify',
          toolCalls: [{ id: 'rec-read', name: 'read_file', arguments: { path: 'src/recovered.ts' } }],
        },
      },
      { response: { content: 'Verified recovered state cleanly.' } },
    ]);

    const orch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => resumeProvider,
    });

    // Must REFUSE blind resume while outcome_unknown exists!
    await assert.rejects(
      () => orch.resumeTask(task.id),
      (err: unknown) => err instanceof OrchestratorError && err.statusCode === 409
    );

    // Reconcile explicitly -> resume completes safely without blindly re-executing write_file
    const resumedFinal = await orch.resumeTask(task.id, {
      reconciliations: [
        {
          operationId: crashedOpId,
          resolution: 'succeeded',
          note: 'Verified file existed on disk after crash.',
        },
      ],
    });
    assert.equal(resumedFinal.state, 'completed');
    assert.equal(h.taskStore.getJournal().getUnknownOperationsForTask(task.id).length, 0);

    // Concurrent execution lock check
    const concSession = h.sessionService.createSession(
      h.project.id,
      'Concurrent Session',
      'gemini',
      'gemini-test',
      'sess-conc',
      'autonomous_editing'
    );
    const concTask = h.taskStore.createTask({ sessionId: concSession.id, goal: 'Concurrent start guard' });
    let releaseSlowTurn!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlowTurn = resolve;
    });
    const slowOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => ({
        name: 'gemini',
        async testConnection() {
          return { success: true, message: 'ok' };
        },
        async probeCapabilities(model: string) {
          await gate;
          return {
            model,
            supportsTools: true,
            advertisedToolSupport: true,
            functionalProbePassed: true,
            probeExecuted: true,
            notes: 'ok',
          };
        },
        async sendMessage(req) {
          const isPlanning = (req.systemInstruction || '').includes('planning module');
          if (isPlanning) {
            return {
              content: validPlanJson(['read_file']),
              toolCalls: [],
              model: req.model,
              provider: 'gemini',
            };
          }
          if (req.messages.some((m) => m.role === 'tool')) {
            return { content: 'Done', toolCalls: [], model: req.model, provider: 'gemini' };
          }
          return {
            content: 'Read README',
            toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'README.md' } }],
            model: req.model,
            provider: 'gemini',
          };
        },
      }),
    });

    const firstStart = slowOrch.startTask(concTask.id);
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(() => slowOrch.startTask(concTask.id), TaskConflictError);
    releaseSlowTurn();
    const completedConc = await firstStart;
    assert.equal(completedConc.state, 'completed');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.8: Provider Agnosticism runs identical autonomous workflow on GeminiProvider and local HTTP OllamaProvider (without GEMINI_API_KEY)', async () => {
  const h = createTempHarness();
  const prevGeminiKey = process.env.GEMINI_API_KEY;

  try {
    // A. Real GeminiProvider via mocked clientFactory
    let geminiTurn = 0;
    const geminiProvider = new GeminiProvider({
      apiKey: 'fake-gemini-key-for-test',
      clientFactory: () => ({
        interactions: {
          async create(params: any) {
            geminiTurn++;
            const sys = String(params.system_instruction || '');
            // 1. Functional capability probe
            if (Array.isArray(params.tools) && params.tools.length === 1 && params.tools[0].name === 'list_directory') {
              return {
                steps: [
                  {
                    type: 'function_call',
                    id: 'probe-1',
                    name: 'list_directory',
                    arguments: { path: '.' },
                  },
                ],
                usage: { total_tokens: 15 },
              };
            }
            // 2. Planning request
            if (sys.includes('planning module')) {
              return {
                output_text: validPlanJson(['list_directory', 'write_file', 'read_file']),
                steps: [],
                usage: { total_tokens: 50 },
              };
            }
            // 3. Execution turns
            const inputSteps = Array.isArray(params.input) ? params.input : [];
            const hasWriteDone = inputSteps.some(
              (s: any) => s?.type === 'function_result' && s?.name === 'write_file'
            );
            const hasReadBack = inputSteps.some(
              (s: any) => s?.type === 'function_result' && s?.name === 'read_file'
            );
            if (!hasWriteDone) {
              return {
                steps: [
                  {
                    type: 'function_call',
                    id: `g-call-${geminiTurn}`,
                    name: 'write_file',
                    arguments: {
                      path: 'src/from_gemini.ts',
                      content: 'export const provider = "gemini";\n',
                    },
                  },
                ],
                output_text: '',
                usage: { total_tokens: 40 },
              };
            }
            if (!hasReadBack) {
              return {
                steps: [
                  {
                    type: 'function_call',
                    id: `g-call-${geminiTurn}`,
                    name: 'read_file',
                    arguments: { path: 'src/from_gemini.ts' },
                  },
                ],
                output_text: '',
                usage: { total_tokens: 30 },
              };
            }
            return {
              steps: [],
              output_text: 'Created and verified src/from_gemini.ts via GeminiProvider.',
              usage: { total_tokens: 25 },
            };
          },
        },
      }),
    });

    const gemSession = h.sessionService.createSession(
      h.project.id,
      'Gemini Agnostic Run',
      'gemini',
      'gemini-4-hydrogen',
      'sess-gem',
      'autonomous_editing'
    );
    const gemTask = h.taskStore.createTask({
      sessionId: gemSession.id,
      goal: 'Create src/from_gemini.ts',
    });

    // B. Real OllamaProvider speaking HTTP to a local mock Ollama server WITHOUT GEMINI_API_KEY
    let ollamaExecTurn = 0;
    const ollamaServerHandler: http.RequestListener = (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        const body = bodyStr ? JSON.parse(bodyStr) : {};
        res.setHeader('Content-Type', 'application/json');

        if (req.url === '/api/tags') {
          res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }] }));
          return;
        }
        if (req.url === '/api/show') {
          res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
          return;
        }
        if (req.url === '/api/chat') {
          const messages = Array.isArray(body.messages) ? body.messages : [];
          const sys = String(messages[0]?.content || '');
          const tools = Array.isArray(body.tools) ? body.tools : [];

          // Capability probe
          if (tools.length === 1 && tools[0]?.function?.name === 'list_directory') {
            res.end(
              JSON.stringify({
                model: body.model,
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      function: { name: 'list_directory', arguments: { path: '.' } },
                    },
                  ],
                },
                eval_count: 12,
              })
            );
            return;
          }

          // Planning
          if (sys.includes('planning module')) {
            res.end(
              JSON.stringify({
                model: body.model,
                message: {
                  role: 'assistant',
                  content: validPlanJson(['write_file', 'read_file']),
                },
                eval_count: 45,
              })
            );
            return;
          }

          // Execution loop
          ollamaExecTurn++;
          const toolMessages = messages.filter((m: any) => m.role === 'tool');
          const hasWritten = toolMessages.some((m: any) => String(m.content || '').includes('bytesWritten'));
          const hasReadBack = toolMessages.some((m: any) => String(m.content || '').includes('export const provider'));

          if (!hasWritten) {
            res.end(
              JSON.stringify({
                model: body.model,
                message: {
                  role: 'assistant',
                  content: 'Writing src/from_ollama.ts',
                  tool_calls: [
                    {
                      function: {
                        name: 'write_file',
                        arguments: {
                          path: 'src/from_ollama.ts',
                          content: 'export const provider = "ollama";\n',
                        },
                      },
                    },
                  ],
                },
                eval_count: 30,
              })
            );
            return;
          }
          if (!hasReadBack) {
            res.end(
              JSON.stringify({
                model: body.model,
                message: {
                  role: 'assistant',
                  content: 'Reading src/from_ollama.ts back',
                  tool_calls: [
                    {
                      function: {
                        name: 'read_file',
                        arguments: { path: 'src/from_ollama.ts' },
                      },
                    },
                  ],
                },
                eval_count: 20,
              })
            );
            return;
          }
          res.end(
            JSON.stringify({
              model: body.model,
              message: {
                role: 'assistant',
                content: 'Created and verified src/from_ollama.ts via OllamaProvider.',
              },
              eval_count: 18,
            })
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
      });
    };

    await withHttpServer(ollamaServerHandler, async (ollamaBaseUrl) => {
      const ollamaProvider = new OllamaProvider({ endpoint: ollamaBaseUrl });
      const resolver: ProviderResolver = (providerName) =>
        providerName === 'ollama' ? ollamaProvider : geminiProvider;

      const orchestrator = new AgentOrchestrator({
        taskStore: h.taskStore,
        toolRegistry: h.toolRegistry,
        approvalManager: h.approvalManager,
        contextManager: h.contextManager,
        planningService: h.planningService,
        sessionService: h.sessionService,
        providerResolver: resolver,
      });

      const gemFinal = await orchestrator.startTask(gemTask.id);
      assert.equal(gemFinal.state, 'completed');
      assert.equal(
        fs.readFileSync(path.join(h.workspace, 'src', 'from_gemini.ts'), 'utf8'),
        'export const provider = "gemini";\n'
      );

      // Remove GEMINI_API_KEY completely to prove Ollama execution is independent!
      delete process.env.GEMINI_API_KEY;
      const olSession = h.sessionService.createSession(
        h.project.id,
        'Ollama Agnostic Run',
        'ollama',
        'qwen2.5-coder:7b',
        'sess-ol',
        'autonomous_editing'
      );
      const olTask = h.taskStore.createTask({
        sessionId: olSession.id,
        goal: 'Create src/from_ollama.ts',
      });
      const olFinal = await orchestrator.startTask(olTask.id);
      assert.equal(olFinal.state, 'completed');
      assert.equal(
        fs.readFileSync(path.join(h.workspace, 'src', 'from_ollama.ts'), 'utf8'),
        'export const provider = "ollama";\n'
      );
    });
  } finally {
    if (prevGeminiKey !== undefined) {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    } else {
      delete process.env.GEMINI_API_KEY;
    }
    h.cleanup();
  }
});

test('Phase 2.9: Authenticated HTTP API, concurrent start protection (409), cancellation, and 13-Step Deterministic End-to-End Acceptance Test', async () => {
  const h = createTempHarness();
  try {
    const token = 'phase2-api-bearer-token';
    const authManager = new ApiAuthManager(token);
    const workspacePolicy = new WorkspacePolicy([h.tempRoot]);

    // Scripted provider implementing the exact 13-step workflow
    const e2eProvider = new ScriptedProvider('gemini', [
      // Step 4: Planning phase
      {
        response: {
          content: validPlanJson(['list_directory', 'read_file', 'write_file']),
        },
      },
      // Step 5: Model calls list_directory and read_file to inspect workspace
      {
        response: {
          content: 'Inspecting project directory and existing source.',
          toolCalls: [
            { id: 'e2e-list', name: 'list_directory', arguments: { path: '.' } },
            { id: 'e2e-read-index', name: 'read_file', arguments: { path: 'src/index.ts' } },
          ],
        },
      },
      // Step 6 & 7: Model determines src/helper.ts is needed and requests write_file -> triggers approval pause
      {
        response: {
          content: 'Creating src/helper.ts utility module.',
          toolCalls: [
            {
              id: 'e2e-write-helper',
              name: 'write_file',
              arguments: {
                path: 'src/helper.ts',
                content: 'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n',
              },
            },
          ],
        },
      },
      // Step 10 (after resume & approved write_file execution): Model reads src/helper.ts back to verify
      {
        check(req) {
          const toolMsgs = req.messages.filter((m) => m.role === 'tool');
          const serialized = JSON.stringify(toolMsgs);
          assert.match(serialized, /src\/helper\.ts/);
          assert.match(serialized, /created/);
        },
        response: {
          content: 'Reading src/helper.ts back to verify its persisted contents.',
          toolCalls: [
            { id: 'e2e-verify-read', name: 'read_file', arguments: { path: 'src/helper.ts' } },
          ],
        },
      },
      // Step 11-13: Model finishes -> orchestrator validates SHA-256 & read-back -> completed
      {
        response: {
          content: 'Created src/helper.ts and verified its exact contents by reading it back.',
        },
      },
    ]);

    const { app } = createApiApp({
      database: h.db,
      authManager,
      workspacePolicy,
      providerResolver: () => e2eProvider,
    });

    await withHttpServer(app, async (baseUrl) => {
      // Security: unauthenticated task creation returns 401
      const unauthRes = await apiJson(baseUrl, '/api/tasks', '', {
        method: 'POST',
        body: { sessionId: 'any', goal: 'Unauth' },
      });
      assert.equal(unauthRes.status, 401);

      // Step 1: Register project / create session / create task via authenticated HTTP API
      const badSessRes = await apiJson(baseUrl, '/api/sessions', token, {
        method: 'POST',
        body: { projectId: h.project.id, permissionMode: 'invalid_mode' },
      });
      assert.equal(badSessRes.status, 400);

      const sessRes = await apiJson(baseUrl, '/api/sessions', token, {
        method: 'POST',
        body: {
          projectId: h.project.id,
          title: '13-Step E2E Session',
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          permissionMode: 'approval_required',
        },
      });
      assert.equal(sessRes.status, 201);
      const sessionId = sessRes.data.session.id;

      // Step 2: Create task in approval_required mode
      const createTaskRes = await apiJson(baseUrl, '/api/tasks', token, {
        method: 'POST',
        body: {
          sessionId,
          goal: 'Inspect workspace, create src/helper.ts, and verify it.',
          permissionMode: 'approval_required',
        },
      });
      assert.equal(createTaskRes.status, 201);
      const taskId = createTaskRes.data.task.id;
      assert.equal(createTaskRes.data.task.state, 'pending');

      // Step 3-7: Start task -> capability probe -> planning -> list_directory & read_file -> awaiting_approval on write_file
      const startRes = await apiJson(baseUrl, `/api/tasks/${taskId}/start`, token, {
        method: 'POST',
      });
      assert.equal(startRes.status, 200);
      assert.equal(startRes.data.task.state, 'awaiting_approval');
      assert.equal(startRes.data.pendingApprovals.length, 1);

      const approvalId = startRes.data.pendingApprovals[0].id;
      assert.equal(startRes.data.pendingApprovals[0].tool_name, 'write_file');
      assert.equal(startRes.data.pendingApprovals[0].target_file, 'src/helper.ts');

      // Verify file does NOT yet exist before approval!
      assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'helper.ts')), false);

      // Trying to resume before approval must fail with 409
      const prematureResume = await apiJson(baseUrl, `/api/tasks/${taskId}/resume`, token, {
        method: 'POST',
      });
      assert.equal(prematureResume.status, 409);

      // Step 8: Approve the pending write_file operation
      const crossSessApprove = await apiJson(baseUrl, `/api/approvals/${approvalId}/approve`, token, {
        method: 'POST',
        body: { sessionId: 'wrong-session-id' },
      });
      assert.equal(crossSessApprove.status, 403);

      const approveRes = await apiJson(baseUrl, `/api/approvals/${approvalId}/approve`, token, {
        method: 'POST',
        body: { sessionId, decidedBy: 'e2e-reviewer', note: 'Approved helper creation' },
      });
      assert.equal(approveRes.status, 200);
      assert.equal(approveRes.data.approval.status, 'approved');

      // Step 9-13: Resume execution -> write_file runs -> read_file verifies -> SHA-256 validation -> completed
      const resumeRes = await apiJson(baseUrl, `/api/tasks/${taskId}/resume`, token, {
        method: 'POST',
      });
      assert.equal(resumeRes.status, 200);
      assert.equal(resumeRes.data.task.state, 'completed');

      // Check persisted file & original user file untouched
      const createdHelper = fs.readFileSync(path.join(h.workspace, 'src', 'helper.ts'), 'utf8');
      assert.match(createdHelper, /export function greet/);
      assert.equal(
        fs.readFileSync(path.join(h.workspace, 'README.md'), 'utf8'),
        '# Sample Workspace\nUser existing notes.\n'
      );

      // Inspect plan, tools, context, and full execution_journal history via API
      const planRes = await apiJson(baseUrl, `/api/tasks/${taskId}/plan`, token);
      assert.equal(planRes.status, 200);
      assert.equal(planRes.data.plan.validated, 1);
      assert.equal(planRes.data.items.every((it: any) => it.status === 'completed'), true);

      const toolsRes = await apiJson(baseUrl, `/api/tasks/${taskId}/tools`, token);
      assert.equal(toolsRes.status, 200);
      assert.equal(
        toolsRes.data.toolExecutions.map((te: any) => te.tool_name).includes('write_file'),
        true
      );
      assert.equal(
        toolsRes.data.toolExecutions.filter((te: any) => te.tool_name === 'read_file').length,
        2
      );

      const ctxRes = await apiJson(baseUrl, `/api/tasks/${taskId}/context`, token);
      assert.equal(ctxRes.status, 200);
      assert.equal(ctxRes.data.snapshots.length >= 3, true);

      const sessCtxRes = await apiJson(baseUrl, `/api/sessions/${sessionId}/context`, token);
      assert.equal(sessCtxRes.status, 200);
      assert.equal(sessCtxRes.data.snapshots.length >= 3, true);

      const histRes = await apiJson(baseUrl, `/api/tasks/${taskId}/history`, token);
      assert.equal(histRes.status, 200);
      assert.equal(histRes.data.fileModifications.length, 1);
      assert.equal(histRes.data.fileModifications[0].relative_path, 'src/helper.ts');
      assert.equal(histRes.data.fileModifications[0].after_sha256, sha256(createdHelper));
      assert.equal(
        histRes.data.journal.some((j: any) => j.operation_type === 'approval_request' && j.status === 'succeeded'),
        true
      );
      assert.equal(
        histRes.data.journal.some((j: any) => j.operation_type === 'tool_call' && j.tool_name === 'write_file' && j.status === 'succeeded'),
        true
      );
      assert.equal(
        histRes.data.transitions.some((t: any) => t.from_state === 'validating' && t.to_state === 'completed'),
        true
      );
      assert.match(histRes.data.task.validation_evidence || '', /Verified file 'src\/helper\.ts'/);

      // Cancel endpoint test on a pending task
      const cancelTaskRes = await apiJson(baseUrl, '/api/tasks', token, {
        method: 'POST',
        body: { sessionId, goal: 'Task to cancel' },
      });
      assert.equal(cancelTaskRes.status, 201);
      const cancelledRes = await apiJson(
        baseUrl,
        `/api/tasks/${cancelTaskRes.data.task.id}/cancel`,
        token,
        { method: 'POST', body: { reason: 'Operator aborted test task' } }
      );
      assert.equal(cancelledRes.status, 200);
      assert.equal(cancelledRes.data.task.state, 'cancelled');

      // Concurrent HTTP POST /api/tasks/:id/start protection (409 Conflict)
      let releaseConcurrentGate!: () => void;
      const concurrentGate = new Promise<void>((resolve) => {
        releaseConcurrentGate = resolve;
      });
      const concApiRes = await apiJson(baseUrl, '/api/tasks', token, {
        method: 'POST',
        body: { sessionId, goal: 'Concurrent API start protection' },
      });
      assert.equal(concApiRes.status, 201);
      const concTaskId = concApiRes.data.task.id;

      // Wrap a second HTTP app sharing the same DB with a gated provider to test concurrent HTTP POST /start
      const { app: gatedApp } = createApiApp({
        database: h.db,
        authManager,
        workspacePolicy,
        providerResolver: () => ({
          name: 'gemini',
          async testConnection() {
            return { success: true, message: 'ok' };
          },
          async probeCapabilities(model: string) {
            await concurrentGate;
            return {
              model,
              supportsTools: true,
              advertisedToolSupport: true,
              functionalProbePassed: true,
              probeExecuted: true,
              notes: 'ok',
            };
          },
          async sendMessage(req) {
            if ((req.systemInstruction || '').includes('planning module')) {
              return { content: validPlanJson(['read_file']), toolCalls: [], model: req.model, provider: 'gemini' };
            }
            if (req.messages.some((m) => m.role === 'tool' && m.toolResults.some((r) => r.callId === 'http-conc-read'))) {
              return { content: 'Done', toolCalls: [], model: req.model, provider: 'gemini' };
            }
            return {
              content: 'Read README',
              toolCalls: [{ id: 'http-conc-read', name: 'read_file', arguments: { path: 'README.md' } }],
              model: req.model,
              provider: 'gemini',
            };
          },
        }),
      });

      await withHttpServer(gatedApp, async (gatedBaseUrl) => {
        const firstReq = apiJson(gatedBaseUrl, `/api/tasks/${concTaskId}/start`, token, { method: 'POST' });
        await new Promise((r) => setTimeout(r, 25));
        const secondReq = await apiJson(gatedBaseUrl, `/api/tasks/${concTaskId}/start`, token, { method: 'POST' });
        assert.equal(secondReq.status, 409);
        releaseConcurrentGate();
        const firstRes = await firstReq;
        assert.equal(firstRes.status, 200);
        assert.equal(firstRes.data.task.state, 'completed');
      });
    });
  } finally {
    h.cleanup();
  }
});

test('Phase 2.10 (Environment Dependent): Live Gemini Autonomous Smoke Test', async (t) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key === 'MY_GEMINI_API_KEY') {
    t.skip('GEMINI_API_KEY is not configured in environment.');
    return;
  }

  const h = createTempHarness();
  try {
    const model = process.env.GEMINI_LIVE_TEST_MODEL?.trim() || 'gemini-3.5-flash-lite';
    const session = h.sessionService.createSession(
      h.project.id,
      'Live Gemini Smoke',
      'gemini',
      model,
      'sess-live-gemini',
      'read_only'
    );
    const task = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'List the workspace root directory and read README.md, then briefly summarize what you found.',
      permissionMode: 'read_only',
      limits: { maxIterations: 5, maxToolCalls: 8, maxDurationMs: 45_000 },
    });

    const orchestrator = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => new GeminiProvider({ apiKey: key, timeoutMs: 30_000 }),
    });

    const result = await orchestrator.startTask(task.id);
    assert.equal(
      result.state === 'completed' || result.state === 'completed_with_warnings',
      true,
      `Expected completed/completed_with_warnings from live Gemini smoke run, got '${result.state}' (${result.last_error})`
    );
    assert.equal(h.taskStore.getToolExecutionsForTask(task.id).some((e) => e.status === 'succeeded'), true);
  } finally {
    h.cleanup();
  }
});

test('Phase 2.11 (Environment Dependent): Live Ollama Autonomous Smoke Test', async (t) => {
  const endpoint = process.env.OLLAMA_ENDPOINT || 'http://localhost:11434';
  const ollama = new OllamaProvider({ endpoint, timeoutMs: 2500 });
  const conn = await ollama.testConnection();
  if (!conn.success) {
    t.skip(`Local Ollama daemon unavailable (${conn.message}).`);
    return;
  }
  const models = await ollama.listModels();
  if (models.length === 0) {
    t.skip('Local Ollama daemon running but no models are installed.');
    return;
  }

  // Pick first tool-capable model if available
  let selectedModel = '';
  for (const m of models) {
    const caps = await ollama.probeCapabilities(m);
    if (caps.functionalProbePassed && caps.supportsTools) {
      selectedModel = m;
      break;
    }
  }
  if (!selectedModel) {
    t.skip(`No installed Ollama model passed functional tool-calling verification (${models.join(', ')}).`);
    return;
  }

  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Live Ollama Smoke',
      'ollama',
      selectedModel,
      'sess-live-ollama',
      'read_only'
    );
    const task = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'List the workspace directory and read README.md, then report its heading.',
      permissionMode: 'read_only',
      limits: { maxIterations: 5, maxToolCalls: 8, maxDurationMs: 45_000 },
    });

    const orchestrator = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => new OllamaProvider({ endpoint, timeoutMs: 25_000 }),
    });

    const result = await orchestrator.startTask(task.id);
    assert.equal(
      result.state === 'completed' || result.state === 'completed_with_warnings',
      true,
      `Expected completed/completed_with_warnings from live Ollama run, got '${result.state}' (${result.last_error})`
    );
  } finally {
    h.cleanup();
  }
});

test('Phase 2.12 (Test A): Crash while awaiting_approval preserves pending approvals across recovery for both approve and reject paths', async () => {
  const h = createTempHarness();
  try {
    // Part 1: Crash during awaiting_approval -> Restart recovery -> Block premature resume -> Approve -> Resume -> Complete
    const sessApprove = h.sessionService.createSession(
      h.project.id,
      'Crash Approval Approve',
      'gemini',
      'gemini-test',
      'sess-crash-appr-ok',
      'approval_required'
    );
    const taskApprove = h.taskStore.createTask({
      sessionId: sessApprove.id,
      goal: 'Create src/crash_approved.ts after surviving restart while awaiting approval',
      permissionMode: 'approval_required',
    });

    let writeExecCount = 0;
    const approveProvider1 = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file']) } },
      {
        response: {
          content: 'Requesting approval to write src/crash_approved.ts',
          toolCalls: [
            {
              id: 'ca-write-1',
              name: 'write_file',
              arguments: { path: 'src/crash_approved.ts', content: 'export const crashSafe = true;\n' },
            },
          ],
        },
      },
    ]);

    const orch1 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => approveProvider1,
    });

    const pausedApprove = await orch1.startTask(taskApprove.id);
    assert.equal(pausedApprove.state, 'awaiting_approval');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'crash_approved.ts')), false);

    // Simulate dirty stale lock leftover from sudden crash right before awaiting_approval sleep
    h.db.prepare(`UPDATE agent_tasks SET active_run_token = 'crashed-lock-token' WHERE id = ?`).run(taskApprove.id);

    const pendingBeforeCrash = h.approvalManager.getPendingApprovalsForTask(taskApprove.id);
    assert.equal(pendingBeforeCrash.length, 1);
    const approvalOpBefore = h.taskStore.getJournal().getOperation(pendingBeforeCrash[0].operation_id);
    assert.equal(approvalOpBefore?.operation_type, 'approval_request');
    assert.equal(approvalOpBefore?.status, 'pending');

    // Simulate server restart / crash recovery
    h.taskStore.recoverInterruptedTasks(sessApprove.id);
    h.taskStore.getJournal().recoverInterruptedOperations(sessApprove.id);

    // Verify task stays awaiting_approval, stale lock cleared, and approval stays pending (NOT outcome_unknown!)
    const afterRecoveryTask = h.taskStore.getTask(taskApprove.id)!;
    assert.equal(afterRecoveryTask.state, 'awaiting_approval');
    assert.equal(afterRecoveryTask.active_run_token, null);

    const approvalAfterCrash = h.approvalManager.getApproval(pendingBeforeCrash[0].id)!;
    assert.equal(approvalAfterCrash.status, 'pending');
    const approvalOpAfterCrash = h.taskStore.getJournal().getOperation(approvalAfterCrash.operation_id)!;
    assert.equal(approvalOpAfterCrash.status, 'pending');

    // Construct fresh post-restart TaskStore / ApprovalManager / Orchestrator backed by same SQLite DB
    const restartedTaskStore = new TaskStore(h.db);
    const restartedApprovalMgr = new ApprovalManager(restartedTaskStore);
    const restartedPlanning = new PlanningService(restartedTaskStore, h.toolRegistry);
    const restartedContext = new ContextManager(restartedTaskStore);
    const approveProvider2 = new ScriptedProvider('gemini', [
      {
        check(req) {
          const toolMsgs = req.messages.filter((m) => m.role === 'tool');
          assert.match(JSON.stringify(toolMsgs), /crash_approved\.ts/);
          writeExecCount++;
        },
        response: {
          content: 'Reading src/crash_approved.ts back to verify',
          toolCalls: [{ id: 'ca-read-1', name: 'read_file', arguments: { path: 'src/crash_approved.ts' } }],
        },
      },
      { response: { content: 'Verified src/crash_approved.ts after crash recovery approval.' } },
    ]);

    const restartedOrch = new AgentOrchestrator({
      taskStore: restartedTaskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: restartedApprovalMgr,
      contextManager: restartedContext,
      planningService: restartedPlanning,
      sessionService: h.sessionService,
      providerResolver: () => approveProvider2,
    });

    // Resume MUST remain blocked while approval is still pending
    await assert.rejects(
      () => restartedOrch.resumeTask(taskApprove.id),
      (err: unknown) => err instanceof OrchestratorError && err.statusCode === 409
    );

    // Decide approval AFTER crash recovery -> resume executes write_file once and completes
    const decidedApprove = restartedApprovalMgr.decideApproval({
      approvalId: approvalAfterCrash.id,
      decision: 'approved',
      sessionId: sessApprove.id,
      decidedBy: 'post-restart-operator',
    });
    assert.equal(decidedApprove.status, 'approved');

    const finalApproveTask = await restartedOrch.resumeTask(taskApprove.id);
    assert.equal(finalApproveTask.state, 'completed');
    assert.equal(writeExecCount, 1);
    assert.equal(
      fs.readFileSync(path.join(h.workspace, 'src', 'crash_approved.ts'), 'utf8'),
      'export const crashSafe = true;\n'
    );

    // Part 2: Crash during awaiting_approval -> Restart recovery -> Reject -> Resume -> Tool NEVER runs
    const sessReject = h.sessionService.createSession(
      h.project.id,
      'Crash Approval Reject',
      'gemini',
      'gemini-test',
      'sess-crash-appr-rej',
      'approval_required'
    );
    const taskReject = h.taskStore.createTask({
      sessionId: sessReject.id,
      goal: 'Propose write_file then handle post-crash rejection',
      permissionMode: 'approval_required',
    });

    const rejectProvider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file']) } },
      {
        response: {
          content: 'Proposing write',
          toolCalls: [
            {
              id: 'cr-write-1',
              name: 'write_file',
              arguments: { path: 'src/never_created.ts', content: 'should never exist' },
            },
          ],
        },
      },
      {
        check(req) {
          const toolMsgs = req.messages.filter((m) => m.role === 'tool');
          assert.match(JSON.stringify(toolMsgs), /Operator rejected/);
        },
        response: {
          content: 'Reading README instead',
          toolCalls: [{ id: 'cr-read-1', name: 'read_file', arguments: { path: 'README.md' } }],
        },
      },
      { response: { content: 'Handled post-crash rejection safely.' } },
    ]);

    const rejectOrch = new AgentOrchestrator({
      taskStore: restartedTaskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: restartedApprovalMgr,
      contextManager: restartedContext,
      planningService: restartedPlanning,
      sessionService: h.sessionService,
      providerResolver: () => rejectProvider,
    });

    const pausedReject = await rejectOrch.startTask(taskReject.id);
    assert.equal(pausedReject.state, 'awaiting_approval');
    restartedTaskStore.recoverInterruptedTasks(sessReject.id);

    const rejAppr = restartedApprovalMgr.getPendingApprovalsForTask(taskReject.id)[0];
    assert.equal(rejAppr.status, 'pending');
    restartedApprovalMgr.decideApproval({
      approvalId: rejAppr.id,
      decision: 'rejected',
      sessionId: sessReject.id,
      note: 'Rejected after crash',
    });

    const finalRejectTask = await rejectOrch.resumeTask(taskReject.id);
    assert.equal(finalRejectTask.state, 'failed');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'never_created.ts')), false);

    // Rejected operation must NEVER appear as a succeeded tool_call
    const rejJournal = restartedTaskStore.getJournal().getJournalForTask(taskReject.id);
    assert.equal(
      rejJournal.some((j) => j.operation_type === 'tool_call' && j.tool_name === 'write_file' && j.status === 'succeeded'),
      false
    );
    const rejToolExec = restartedTaskStore
      .getToolExecutionsForTask(taskReject.id)
      .find((te) => te.tool_name === 'write_file');
    assert.equal(rejToolExec?.status, 'rejected');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.13 (Test B): Task-scoped journal recovery isolates interrupted task from unrelated tasks in the same session and is idempotent', () => {
  const h = createTempHarness();
  try {
    const journal = h.taskStore.getJournal();
    const session = h.sessionService.createSession(
      h.project.id,
      'Multi-task Isolation',
      'gemini',
      'gemini-test',
      'sess-multi-task',
      'approval_required'
    );

    // Task 1: Confirmed interrupted task ('executing' -> will recover)
    const task1 = h.taskStore.createTask({ sessionId: session.id, goal: 'Interrupted task 1' });
    h.taskStore.transitionTaskState(task1.id, 'planning', 'plan');
    h.taskStore.transitionTaskState(task1.id, 'executing', 'exec');
    const op1Running = journal.createTraceOperation({
      sessionId: session.id,
      taskId: task1.id,
      operationType: 'tool_call',
      name: 'write_file',
      initialStatus: 'running',
    });
    const op1Done = journal.createTraceOperation({
      sessionId: session.id,
      taskId: task1.id,
      operationType: 'tool_call',
      name: 'read_file',
      initialStatus: 'running',
    });
    journal.updateStatus(op1Done, 'succeeded', { ok: true });

    // Task 2: Unrelated task ALSO in 'executing' (e.g. concurrent or untouched task)
    const task2 = h.taskStore.createTask({ sessionId: session.id, goal: 'Concurrent task 2' });
    h.taskStore.transitionTaskState(task2.id, 'planning', 'plan');
    h.taskStore.transitionTaskState(task2.id, 'executing', 'exec');
    const op2Running = journal.createTraceOperation({
      sessionId: session.id,
      taskId: task2.id,
      operationType: 'tool_call',
      name: 'search_files',
      initialStatus: 'running',
    });

    // Task 3: Task in awaiting_approval with pending approval_request op
    const task3 = h.taskStore.createTask({ sessionId: session.id, goal: 'Awaiting approval task 3' });
    h.taskStore.transitionTaskState(task3.id, 'planning', 'plan');
    h.taskStore.transitionTaskState(task3.id, 'executing', 'exec');
    const appr3 = h.approvalManager.createApprovalRequest({
      sessionId: session.id,
      taskId: task3.id,
      toolCallId: 't3-call',
      toolName: 'write_file',
      intendedAction: 'Write file',
      reason: 'Need approval',
      toolArguments: { path: 'src/t3.ts', content: 'x' },
    });
    h.taskStore.transitionTaskState(task3.id, 'awaiting_approval', 'waiting');

    // Task 4: Completed task
    const task4 = h.taskStore.createTask({ sessionId: session.id, goal: 'Completed task 4' });
    h.taskStore.transitionTaskState(task4.id, 'planning', 'plan');
    h.taskStore.transitionTaskState(task4.id, 'executing', 'exec');
    const op4Running = journal.createTraceOperation({
      sessionId: session.id,
      taskId: task4.id,
      operationType: 'tool_call',
      name: 'read_file',
      initialStatus: 'running',
    });
    journal.updateStatus(op4Running, 'succeeded', { ok: true });
    h.taskStore.transitionTaskState(task4.id, 'validating', 'val');
    h.taskStore.transitionTaskState(task4.id, 'completed', 'done', { validationEvidence: 'verified' });

    // Task 5: Cancelled task
    const task5 = h.taskStore.createTask({ sessionId: session.id, goal: 'Cancelled task 5' });
    h.taskStore.transitionTaskState(task5.id, 'cancelled', 'user cancelled');

    // Execute strictly task-scoped recovery for Task 1
    const didRecover = h.taskStore.recoverInterruptedTask(task1.id, 'Worker killed unexpectedly');
    assert.equal(didRecover, true);

    assert.equal(h.taskStore.getTask(task1.id)!.state, 'paused_recovery');
    const recoveredOp1 = journal.getOperation(op1Running)!;
    assert.equal(recoveredOp1.status, 'outcome_unknown');
    assert.equal(recoveredOp1.recovery_reason, 'Worker killed unexpectedly');
    assert.equal(journal.getOperation(op1Done)!.status, 'succeeded');

    // Verify Tasks 2, 3, 4, 5 and all their operations remained completely untouched
    assert.equal(h.taskStore.getTask(task2.id)!.state, 'executing');
    assert.equal(journal.getOperation(op2Running)!.status, 'running');
    assert.equal(h.taskStore.getTask(task3.id)!.state, 'awaiting_approval');
    assert.equal(journal.getOperation(appr3.operation_id)!.status, 'pending');
    assert.equal(h.taskStore.getTask(task4.id)!.state, 'completed');
    assert.equal(h.taskStore.getTask(task5.id)!.state, 'cancelled');

    // Idempotency: re-running recoverInterruptedTask and recoverInterruptedOperations on Task 1 makes 0 changes
    assert.equal(h.taskStore.recoverInterruptedTask(task1.id, 'Second pass'), false);
    assert.equal(journal.recoverInterruptedOperations(session.id, { taskId: task1.id }), 0);

    // Session-wide recoverInterruptedOperations recovers active Task 2 while still NEVER touching Task 3 (awaiting_approval), Task 4 (completed), or Task 5 (cancelled)
    const sessionRecoveredOps = journal.recoverInterruptedOperations(session.id, {
      reason: 'Session-wide crash recovery',
    });
    assert.equal(sessionRecoveredOps, 1);
    assert.equal(journal.getOperation(op2Running)!.status, 'outcome_unknown');
    assert.equal(journal.getOperation(op2Running)!.recovery_reason, 'Session-wide crash recovery');
    assert.equal(journal.getOperation(appr3.operation_id)!.status, 'pending');
    assert.equal(h.approvalManager.getApproval(appr3.id)!.status, 'pending');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.14 (Test C): Mutating tool timeout, cooperative abort, disk inspection, outcome_unknown halt, and parent cancellation', async () => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Tool Timeout & Cancel',
      'gemini',
      'gemini-test',
      'sess-timeout-c',
      'autonomous_editing'
    );
    const sandbox = new FilesystemSandbox(h.workspace);

    // Case (i): Cooperative abort BEFORE markMutationStarted -> timed_out_cancelled, no side effects
    const registryCoop = new ToolRegistry();
    let mutationReached = false;
    registryCoop.register<{ path: string; content: string }>({
      name: 'coop_write',
      description: 'Cooperative slow mutating tool',
      parameters: { type: 'object', properties: {} },
      permissionLevel: 'create',
      isMutating: true,
      timeoutMs: 30,
      maxOutputChars: 1000,
      validateArgs: (raw) => ({ path: String(raw.path), content: String(raw.content) }),
      async execute(args, ctx) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 250);
          ctx.abortSignal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(ctx.abortSignal?.reason);
            },
            { once: true }
          );
        });
        ctx.markMutationStarted?.();
        mutationReached = true;
        ctx.sandbox.writeFile(args.path, args.content);
        ctx.markMutationCommitted?.();
        return { ok: true };
      },
    });

    const coopOutcome = await registryCoop.executeTool(
      'coop_write',
      { path: 'src/coop_aborted.ts', content: 'nope' },
      {
        projectId: h.project.id,
        sessionId: session.id,
        taskId: 't-coop',
        operationId: 'op-coop',
        sandbox,
        taskStore: h.taskStore,
      }
    );
    assert.equal(coopOutcome.ok, false);
    assert.equal(coopOutcome.outcomeStatus, 'timed_out_cancelled');
    assert.equal(coopOutcome.confirmedCancelled, true);
    assert.equal(coopOutcome.sideEffectsPossible, false);
    assert.equal(mutationReached, false);
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'coop_aborted.ts')), false);

    // Case (ii): Mutating tool times out AFTER markMutationStarted (and writes partial/unconfirmed data)
    // Orchestrator must mark outcome_unknown, inspect disk, halt into paused_recovery, refuse blind resume (409),
    // and never blindly re-run the timed-out write upon explicit reconciliation.
    const orchRegistry = createDefaultToolRegistry();
    // Register custom mutating tool simulating slow post-mutation flush/commit
    let customWriteCalls = 0;
    orchRegistry.register<{ path: string; content: string }>({
      name: 'slow_mutating_write',
      description: 'Mutates disk then hangs before commit verification',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      permissionLevel: 'create',
      isMutating: true,
      timeoutMs: 30,
      maxOutputChars: 2000,
      validateArgs: (raw) => ({ path: String(raw.path), content: String(raw.content) }),
      async execute(args, ctx) {
        customWriteCalls++;
        ctx.markMutationStarted?.();
        ctx.sandbox.writeFile(args.path, args.content);
        // Simulate hang before markMutationCommitted()
        await new Promise((r) => setTimeout(r, 300));
        return { ok: true };
      },
    });

    const taskTimeout = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Handle post-mutation timeout without blind retry',
    });

    const timeoutProvider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['slow_mutating_write', 'read_file']) } },
      {
        response: {
          content: 'Running slow mutating write',
          toolCalls: [
            {
              id: 'smw-1',
              name: 'slow_mutating_write',
              arguments: { path: 'src/uncertain_write.ts', content: 'export const partialOrComplete = 1;\n' },
            },
          ],
        },
      },
      // After operator inspects disk and reconciles outcome_unknown as 'succeeded', model reads file instead of retrying write
      {
        check(req) {
          const allText = JSON.stringify(req.messages);
          assert.match(allText, /RECOVERY RECONCILIATION/);
          assert.match(allText, /reconciled as 'succeeded'/);
        },
        response: {
          content: 'Inspecting src/uncertain_write.ts on disk after reconciliation',
          toolCalls: [{ id: 'smw-read', name: 'read_file', arguments: { path: 'src/uncertain_write.ts' } }],
        },
      },
      { response: { content: 'Verified src/uncertain_write.ts without retrying mutation.' } },
    ]);

    const orchTimeout = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: orchRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: new PlanningService(h.taskStore, orchRegistry),
      sessionService: h.sessionService,
      providerResolver: () => timeoutProvider,
    });

    const haltedTask = await orchTimeout.startTask(taskTimeout.id);
    assert.equal(haltedTask.state, 'paused_recovery');
    assert.equal(customWriteCalls, 1);

    const unknownOps = h.taskStore.getJournal().getUnknownOperationsForTask(taskTimeout.id);
    assert.equal(unknownOps.length, 1);
    assert.equal(unknownOps[0].tool_name, 'slow_mutating_write');
    assert.ok(unknownOps[0].recovery_reason);
    const meta = JSON.parse(unknownOps[0].output_metadata || '{}');
    assert.equal(meta.sideEffectsPossible, true);
    assert.equal(meta.confirmedCancelled, false);
    assert.equal(meta.diskInspection.inspected, true);
    assert.equal(meta.diskInspection.exists, true);
    assert.equal(meta.diskInspection.sha256, sha256('export const partialOrComplete = 1;\n'));

    // Blind resume MUST fail with 409
    await assert.rejects(
      () => orchTimeout.resumeTask(taskTimeout.id),
      (err: unknown) => err instanceof OrchestratorError && err.statusCode === 409
    );

    // Explicit reconciliation unblocks resume and completes WITHOUT retrying slow_mutating_write
    const finalTimeoutTask = await orchTimeout.resumeTask(taskTimeout.id, {
      reconciliations: [
        {
          operationId: unknownOps[0].operation_id,
          resolution: 'succeeded',
          note: 'Disk inspection SHA-256 matched intended file contents.',
        },
      ],
    });
    assert.equal(finalTimeoutTask.state, 'completed');
    assert.equal(customWriteCalls, 1, 'Timed-out mutating tool must NEVER be blindly retried');

    // Case (iii): External parent AbortController / cancelTask aborts in-flight cooperative tool cleanly
    let startedSlowRead!: () => void;
    const readStartedPromise = new Promise<void>((resolve) => {
      startedSlowRead = resolve;
    });
    const cancelRegistry = createDefaultToolRegistry();
    cancelRegistry.register<{ path: string }>({
      name: 'cancellable_slow_read',
      description: 'Slow cooperative read tool',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      permissionLevel: 'read',
      timeoutMs: 5_000,
      maxOutputChars: 1000,
      validateArgs: (raw) => ({ path: String(raw.path || '.') }),
      async execute(_args, ctx) {
        startedSlowRead();
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 5_000);
          ctx.abortSignal?.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(ctx.abortSignal?.reason);
            },
            { once: true }
          );
        });
        return { ok: true };
      },
    });

    const cancelTask = h.taskStore.createTask({ sessionId: session.id, goal: 'Cancel mid-tool cleanly' });
    const cancelOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: cancelRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: new PlanningService(h.taskStore, cancelRegistry),
      sessionService: h.sessionService,
      providerResolver: () =>
        new ScriptedProvider('gemini', [
          { response: { content: validPlanJson(['cancellable_slow_read']) } },
          {
            response: {
              content: 'Calling slow read',
              toolCalls: [{ id: 'cancel-read-1', name: 'cancellable_slow_read', arguments: { path: '.' } }],
            },
          },
        ]),
    });

    const cancelRun = cancelOrch.startTask(cancelTask.id);
    await readStartedPromise;
    cancelOrch.cancelTask(cancelTask.id, 'Operator aborted slow read');
    const cancelledTask = await cancelRun;
    assert.equal(cancelledTask.state, 'cancelled');
    const cancelToolExec = h.taskStore.getToolExecutionsForTask(cancelTask.id)[0];
    assert.equal(cancelToolExec.status, 'cancelled');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.15 (Test D): Duplicate and competing approval decisions return 409 Conflict and execute at most once', async () => {
  const h = createTempHarness();
  try {
    const token = 'concurrent-appr-token';
    const authManager = new ApiAuthManager(token);
    const workspacePolicy = new WorkspacePolicy([h.tempRoot]);

    const provider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file']) } },
      {
        response: {
          content: 'Creating src/once.ts',
          toolCalls: [
            {
              id: 'once-write',
              name: 'write_file',
              arguments: { path: 'src/once.ts', content: 'export const execOnce = 1;\n' },
            },
          ],
        },
      },
      {
        response: {
          content: 'Reading src/once.ts',
          toolCalls: [{ id: 'once-read', name: 'read_file', arguments: { path: 'src/once.ts' } }],
        },
      },
      { response: { content: 'Completed single execution cleanly.' } },
    ]);

    const { app, agentServices } = createApiApp({
      database: h.db,
      authManager,
      workspacePolicy,
      providerResolver: () => provider,
    });

    await withHttpServer(app, async (baseUrl) => {
      const sessRes = await apiJson(baseUrl, '/api/sessions', token, {
        method: 'POST',
        body: {
          projectId: h.project.id,
          title: 'Concurrent Approval Test',
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          permissionMode: 'approval_required',
        },
      });
      const sessionId = sessRes.data.session.id;

      const taskRes = await apiJson(baseUrl, '/api/tasks', token, {
        method: 'POST',
        body: { sessionId, goal: 'Write src/once.ts once' },
      });
      const taskId = taskRes.data.task.id;

      const startRes = await apiJson(baseUrl, `/api/tasks/${taskId}/start`, token, { method: 'POST' });
      assert.equal(startRes.data.task.state, 'awaiting_approval');
      const approvalId = startRes.data.pendingApprovals[0].id;

      // Competing concurrent decisions (approve + reject + approve simultaneously)
      const [r1, r2, r3] = await Promise.all([
        apiJson(baseUrl, `/api/approvals/${approvalId}/approve`, token, {
          method: 'POST',
          body: { sessionId, taskId, decidedBy: 'op-1' },
        }),
        apiJson(baseUrl, `/api/approvals/${approvalId}/reject`, token, {
          method: 'POST',
          body: { sessionId, taskId, decidedBy: 'op-2' },
        }),
        apiJson(baseUrl, `/api/approvals/${approvalId}/approve`, token, {
          method: 'POST',
          body: { sessionId, taskId, decidedBy: 'op-3' },
        }),
      ]);

      const statuses = [r1.status, r2.status, r3.status].sort();
      assert.deepEqual(statuses, [200, 409, 409]);

      // Normalize to 'approved' if the concurrent reject won first so we also verify resume/execution idempotency
      const decidedRecord = agentServices.approvalManager.getApproval(approvalId)!;
      if (decidedRecord.status === 'approved') {
        const resumeRes = await apiJson(baseUrl, `/api/tasks/${taskId}/resume`, token, { method: 'POST' });
        assert.equal(resumeRes.status, 200);
        assert.equal(resumeRes.data.task.state, 'completed');

        // Verify atomic claimApprovedExecution refuses a duplicate execution claim
        assert.equal(
          agentServices.approvalManager.claimApprovedExecution(approvalId, 'extra-op-id'),
          false
        );

        const toolsRes = await apiJson(baseUrl, `/api/tasks/${taskId}/tools`, token);
        const writeExecs = toolsRes.data.toolExecutions.filter((e: any) => e.tool_name === 'write_file');
        assert.equal(writeExecs.length, 1);
      } else {
        assert.equal(decidedRecord.status, 'rejected');
        assert.equal(
          agentServices.approvalManager.claimApprovedExecution(approvalId, 'extra-op-id'),
          false
        );
      }
    });
  } finally {
    h.cleanup();
  }
});

test('Phase 2.16 (Test E): Approval & tool journal lifecycle separates tool_proposal, approval_request, and tool_call accurately', async () => {
  const h = createTempHarness();
  try {
    const session = h.sessionService.createSession(
      h.project.id,
      'Journal Lifecycle Verification',
      'gemini',
      'gemini-test',
      'sess-journal-lifecycle',
      'approval_required'
    );
    const task = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Propose, reject first write, approve second write, and verify full journal chain',
      permissionMode: 'approval_required',
    });

    const provider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file']) } },
      {
        response: {
          content: 'First write attempt (will be rejected)',
          toolCalls: [
            { id: 'tc-rej', name: 'write_file', arguments: { path: 'src/nope.ts', content: 'bad' } },
          ],
        },
      },
      {
        response: {
          content: 'Second write attempt (will be approved)',
          toolCalls: [
            { id: 'tc-ok', name: 'write_file', arguments: { path: 'src/ok.ts', content: 'export const ok = 1;\n' } },
          ],
        },
      },
      {
        response: {
          content: 'Read src/ok.ts',
          toolCalls: [{ id: 'tc-read', name: 'read_file', arguments: { path: 'src/ok.ts' } }],
        },
      },
      { response: { content: 'Verified src/ok.ts after rejecting src/nope.ts.' } },
    ]);

    const orch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => provider,
    });

    // 1. Pause on first proposal -> verify tool_proposal succeeded while approval_request is pending and NO tool_call exists yet
    const pause1 = await orch.startTask(task.id);
    assert.equal(pause1.state, 'awaiting_approval');

    const journal1 = h.taskStore.getJournal().getJournalForTask(task.id);
    const proposals1 = journal1.filter((j) => j.operation_type === 'tool_proposal');
    const approvals1 = journal1.filter((j) => j.operation_type === 'approval_request');
    const writeCalls1 = journal1.filter((j) => j.operation_type === 'tool_call' && j.tool_name === 'write_file');

    assert.equal(proposals1.length, 1);
    assert.equal(proposals1[0].status, 'succeeded');
    assert.equal(approvals1.length, 1);
    assert.equal(approvals1[0].status, 'pending');
    assert.equal(writeCalls1.length, 0, 'No tool_call record should exist before decision/execution');

    // Reject first write and resume -> triggers second write approval pause
    const pending1 = h.approvalManager.getPendingApprovalsForTask(task.id)[0];
    assert.equal(pending1.proposal_operation_id, proposals1[0].operation_id);
    h.approvalManager.decideApproval({
      approvalId: pending1.id,
      decision: 'rejected',
      sessionId: session.id,
      note: 'Skip src/nope.ts',
    });

    const pause2 = await orch.resumeTask(task.id);
    assert.equal(pause2.state, 'awaiting_approval');

    // Approve second write and resume to completion
    const pending2 = h.approvalManager.getPendingApprovalsForTask(task.id)[0];
    h.approvalManager.decideApproval({
      approvalId: pending2.id,
      decision: 'approved',
      sessionId: session.id,
      note: 'Allow src/ok.ts',
    });
    const finalTask = await orch.resumeTask(task.id);
    assert.equal(finalTask.state, 'completed_with_warnings');

    // Inspect complete journal & approval/tool linkage
    const fullJournal = h.taskStore.getJournal().getJournalForTask(task.id);
    const proposals = fullJournal.filter((j) => j.operation_type === 'tool_proposal');
    const apprOps = fullJournal.filter((j) => j.operation_type === 'approval_request');
    const writeCalls = fullJournal.filter((j) => j.operation_type === 'tool_call' && j.tool_name === 'write_file');

    assert.equal(proposals.length, 2);
    assert.equal(apprOps.length, 2);
    assert.equal(writeCalls.length, 2);

    const rejectedApproval = h.approvalManager.getApproval(pending1.id)!;
    const approvedApproval = h.approvalManager.getApproval(pending2.id)!;

    assert.ok(rejectedApproval.execution_operation_id);
    assert.ok(approvedApproval.execution_operation_id);
    assert.notEqual(rejectedApproval.operation_id, rejectedApproval.execution_operation_id);
    assert.notEqual(approvedApproval.operation_id, approvedApproval.execution_operation_id);

    const rejectedCallOp = fullJournal.find((j) => j.operation_id === rejectedApproval.execution_operation_id)!;
    assert.equal(rejectedCallOp.status, 'failed');
    assert.equal(
      fullJournal.find((j) => j.operation_id === rejectedApproval.operation_id)!.status,
      'failed'
    );

    const approvedCallOp = fullJournal.find((j) => j.operation_id === approvedApproval.execution_operation_id)!;
    assert.equal(approvedCallOp.status, 'succeeded');
    assert.equal(
      fullJournal.find((j) => j.operation_id === approvedApproval.operation_id)!.status,
      'succeeded'
    );

    const executions = h.taskStore.getToolExecutionsForTask(task.id);
    const rejExec = executions.find((e) => e.operation_id === rejectedCallOp.operation_id)!;
    const okExec = executions.find((e) => e.operation_id === approvedCallOp.operation_id)!;
    assert.equal(rejExec.status, 'rejected');
    assert.equal(rejExec.approval_id, rejectedApproval.id);
    assert.equal(rejExec.proposal_operation_id, rejectedApproval.proposal_operation_id);
    assert.equal(okExec.status, 'succeeded');
    assert.equal(okExec.approval_id, approvedApproval.id);
    assert.equal(okExec.proposal_operation_id, approvedApproval.proposal_operation_id);
  } finally {
    h.cleanup();
  }
});

test('Phase 2.17 (Test F): Plan persistence preserves distinct expected_output and acceptance_criteria fields end-to-end', async () => {
  const h = createTempHarness();
  try {
    const token = 'plan-persist-token';
    const authManager = new ApiAuthManager(token);
    const workspacePolicy = new WorkspacePolicy([h.tempRoot]);

    const distinctExpectedOutput = 'Created src/math.ts exporting add(a, b) with JSDoc comments.';
    const distinctAcceptanceCriteria = 'read_file returns add(a, b) matching recorded SHA-256 and no syntax errors.';

    const session = h.sessionService.createSession(
      h.project.id,
      'Plan Fields Persistence',
      'gemini',
      'gemini-test',
      'sess-plan-fields',
      'read_only'
    );
    const task = h.taskStore.createTask({
      sessionId: session.id,
      goal: 'Validate plan field separation',
      permissionMode: 'read_only',
    });

    // Reject missing expectedOutput in PlanningService validation
    const missingExpected = h.planningService.validatePlanStructure(
      {
        intendedOutcome: 'Test validation',
        relevantFiles: ['README.md'],
        risks: [],
        requiredTools: ['read_file'],
        steps: [
          {
            id: 's1',
            title: 'Read README',
            description: 'Read README.md',
            dependencies: [],
            acceptanceCriteria: distinctAcceptanceCriteria,
            relatedFiles: ['README.md'],
          },
        ],
      },
      task
    );
    assert.equal(missingExpected.valid, false);
    assert.match(missingExpected.errors.join(' '), /expectedOutput/);

    // Persist plan via PlanningService and verify SQLite columns + API + ContextManager
    const planProvider = new ScriptedProvider('gemini', [
      {
        response: {
          content: JSON.stringify({
            intendedOutcome: 'Verify independent persistence of expected_output and acceptance_criteria.',
            relevantFiles: ['README.md'],
            risks: ['None'],
            requiredTools: ['read_file'],
            steps: [
              {
                id: 'step-inspect',
                title: 'Inspect README',
                description: 'Read README.md carefully.',
                dependencies: [],
                expectedOutput: distinctExpectedOutput,
                acceptanceCriteria: distinctAcceptanceCriteria,
                relatedFiles: ['README.md'],
              },
            ],
          }),
        },
      },
    ]);

    const saved = await h.planningService.createAndValidatePlan({
      task,
      provider: planProvider,
      projectSummary: '{}',
    });
    assert.equal(saved.items.length, 1);
    assert.equal(saved.items[0].expected_output, distinctExpectedOutput);
    assert.equal(saved.items[0].acceptance_criteria, distinctAcceptanceCriteria);
    assert.notEqual(saved.items[0].expected_output, saved.items[0].acceptance_criteria);

    // Reload from fresh TaskStore and inspect raw DB columns
    const freshStore = new TaskStore(h.db);
    const reloaded = freshStore.getPlanByTask(task.id)!;
    assert.equal(reloaded.items[0].expected_output, distinctExpectedOutput);
    assert.equal(reloaded.items[0].acceptance_criteria, distinctAcceptanceCriteria);

    h.sessionService.saveUserMessage(session.id, task.goal);
    const ctx = h.contextManager.buildContext({
      task,
      iteration: 1,
      projectInfoSummary: 'Sample',
      planBundle: reloaded,
      pendingApprovals: [],
      rawMessages: h.sessionService.getSessionMessages(session.id),
      persistSnapshot: false,
    });
    assert.match(ctx.systemInstruction, new RegExp(distinctExpectedOutput.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(ctx.systemInstruction, new RegExp(distinctAcceptanceCriteria.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // Verify GET /api/tasks/:id/plan HTTP response
    const { app } = createApiApp({
      database: h.db,
      authManager,
      workspacePolicy,
      providerResolver: () => planProvider,
    });
    await withHttpServer(app, async (baseUrl) => {
      const planRes = await apiJson(baseUrl, `/api/tasks/${task.id}/plan`, token);
      assert.equal(planRes.status, 200);
      assert.equal(planRes.data.items[0].expected_output, distinctExpectedOutput);
      assert.equal(planRes.data.items[0].acceptance_criteria, distinctAcceptanceCriteria);
    });
  } finally {
    h.cleanup();
  }
});

test('Phase 2.18 (Audit): Approval execution & crash windows 1, 3, 4, and 8 preserve invariants and prevent duplicate execution', async () => {
  const h = createTempHarness();
  try {
    // Window 1: Crash after tool_proposal succeeds, before approval_request/awaiting_approval transition
    {
      const sess1 = h.sessionService.createSession(
        h.project.id,
        'Window 1',
        'gemini',
        'gemini-test',
        'sess-win1',
        'approval_required'
      );
      const task1 = h.taskStore.createTask({
        sessionId: sess1.id,
        goal: 'Create win1.txt with approval',
        permissionMode: 'approval_required',
      });
      h.taskStore.transitionTaskState(task1.id, 'planning', 'Start planning');
      h.taskStore.savePlan(
        task1.id,
        sess1.id,
        task1.goal,
        {
          intendedOutcome: 'Write win1.txt',
          relevantFiles: ['win1.txt'],
          risks: [],
          requiredTools: ['write_file'],
          steps: [
            {
              id: 's1',
              title: 'Write file',
              description: 'Write win1.txt',
              dependencies: [],
              expectedOutput: 'win1.txt created',
              acceptanceCriteria: 'read_file returns win1.txt',
              relatedFiles: ['win1.txt'],
            },
          ],
        },
        true
      );
      h.taskStore.transitionTaskState(task1.id, 'executing', 'Begin execution');
      h.sessionService.saveUserMessage(sess1.id, task1.goal);

      const propOpId = h.taskStore.getJournal().createTraceOperation({
        sessionId: sess1.id,
        taskId: task1.id,
        operationType: 'tool_proposal',
        name: 'write_file',
        inputMetadata: { toolCallId: 'tc-win1', arguments: { path: 'win1.txt', content: 'window1\n' } },
        initialStatus: 'running',
      });
      h.taskStore.getJournal().updateStatus(propOpId, 'succeeded', { lifecycle: 'proposed' });

      // Simulate sudden crash before approval_request was persisted
      assert.equal(h.taskStore.recoverInterruptedTasks(sess1.id), 1);
      assert.equal(h.taskStore.getTask(task1.id)!.state, 'paused_recovery');
      assert.equal(h.taskStore.getToolExecutionsForTask(task1.id).length, 0);
      assert.equal(h.taskStore.getJournal().getUnknownOperationsForTask(task1.id).length, 0);

      let writeCount = 0;
      const registry = createDefaultToolRegistry();
      const origWrite = registry.get('write_file')!;
      const countingRegistry = new ToolRegistry();
      for (const tool of registry.listTools()) {
        if (tool.name === 'write_file') {
          countingRegistry.register({
            ...origWrite,
            execute: async (args, ctx) => {
              writeCount++;
              return origWrite.execute(args, ctx);
            },
          });
        } else {
          countingRegistry.register(tool);
        }
      }

      const provider1 = new ScriptedProvider('gemini', [
        {
          response: {
            content: 'Propose win1.txt',
            toolCalls: [{ id: 'tc-win1-resumed', name: 'write_file', arguments: { path: 'win1.txt', content: 'window1\n' } }],
          },
        },
        {
          response: {
            content: 'Read win1.txt',
            toolCalls: [{ id: 'tc-win1-read', name: 'read_file', arguments: { path: 'win1.txt' } }],
          },
        },
        { response: { content: 'Done Window 1.' } },
      ]);
      const orch1 = new AgentOrchestrator({
        taskStore: h.taskStore,
        toolRegistry: countingRegistry,
        approvalManager: h.approvalManager,
        contextManager: h.contextManager,
        planningService: h.planningService,
        sessionService: h.sessionService,
        providerResolver: () => provider1,
      });

      const pausedApproval = await orch1.resumeTask(task1.id);
      assert.equal(pausedApproval.state, 'awaiting_approval');
      assert.equal(writeCount, 0);
      const pendingAppr = h.approvalManager.getPendingApprovalsForTask(task1.id);
      assert.equal(pendingAppr.length, 1);
      h.approvalManager.decideApproval({ approvalId: pendingAppr[0].id, decision: 'approved' });
      const done1 = await orch1.resumeTask(task1.id);
      assert.equal(done1.state, 'completed');
      assert.equal(writeCount, 1);
      assert.equal(fs.readFileSync(path.join(h.workspace, 'win1.txt'), 'utf8'), 'window1\n');
    }

    // Window 3: Approval decided ('approved'), task transitioned to 'executing', crash BEFORE claimApprovedExecution
    {
      const sess3 = h.sessionService.createSession(
        h.project.id,
        'Window 3',
        'gemini',
        'gemini-test',
        'sess-win3',
        'approval_required'
      );
      const task3 = h.taskStore.createTask({
        sessionId: sess3.id,
        goal: 'Create win3.txt after approval crash',
        permissionMode: 'approval_required',
      });

      let writeCount = 0;
      const baseRegistry = createDefaultToolRegistry();
      const origWrite = baseRegistry.get('write_file')!;
      const registry3 = new ToolRegistry();
      for (const tool of baseRegistry.listTools()) {
        if (tool.name === 'write_file') {
          registry3.register({
            ...origWrite,
            execute: async (args, ctx) => {
              writeCount++;
              return origWrite.execute(args, ctx);
            },
          });
        } else {
          registry3.register(tool);
        }
      }

      const provider3 = new ScriptedProvider('gemini', [
        {
          response: {
            content: JSON.stringify({
              intendedOutcome: 'Write win3.txt',
              relevantFiles: ['win3.txt'],
              risks: [],
              requiredTools: ['write_file', 'read_file'],
              steps: [
                {
                  id: 's1',
                  title: 'Write win3.txt',
                  description: 'Write win3.txt',
                  dependencies: [],
                  expectedOutput: 'win3.txt created',
                  acceptanceCriteria: 'read_file confirms content',
                  relatedFiles: ['win3.txt'],
                },
              ],
            }),
          },
        },
        {
          response: {
            content: 'Propose win3.txt',
            toolCalls: [{ id: 'tc-win3', name: 'write_file', arguments: { path: 'win3.txt', content: 'window3\n' } }],
          },
        },
        {
          response: {
            content: 'Verify win3.txt',
            toolCalls: [{ id: 'tc-win3-read', name: 'read_file', arguments: { path: 'win3.txt' } }],
          },
        },
        { response: { content: 'Done Window 3.' } },
      ]);
      const orch3 = new AgentOrchestrator({
        taskStore: h.taskStore,
        toolRegistry: registry3,
        approvalManager: h.approvalManager,
        contextManager: h.contextManager,
        planningService: h.planningService,
        sessionService: h.sessionService,
        providerResolver: () => provider3,
      });

      const waiting = await orch3.startTask(task3.id);
      assert.equal(waiting.state, 'awaiting_approval');
      const appr = h.approvalManager.getPendingApprovalsForTask(task3.id)[0];
      h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
      // Crash right after transitioning awaiting_approval -> executing BEFORE claimApprovedExecution runs
      h.taskStore.transitionTaskState(task3.id, 'executing', 'Started resume just before crash');
      assert.equal(h.taskStore.recoverInterruptedTasks(sess3.id), 1);
      assert.equal(h.taskStore.getTask(task3.id)!.state, 'paused_recovery');
      assert.equal(h.approvalManager.getApproval(appr.id)!.execution_operation_id, null);

      const done3 = await orch3.resumeTask(task3.id);
      assert.equal(done3.state, 'completed');
      assert.equal(writeCount, 1);
      assert.equal(fs.readFileSync(path.join(h.workspace, 'win3.txt'), 'utf8'), 'window3\n');
    }

    // Window 4: claimApprovedExecution + pending tool_execution committed, crash BEFORE executeTool runs
    {
      const sess4 = h.sessionService.createSession(
        h.project.id,
        'Window 4',
        'gemini',
        'gemini-test',
        'sess-win4',
        'approval_required'
      );
      const task4 = h.taskStore.createTask({
        sessionId: sess4.id,
        goal: 'Create win4.txt after claim crash',
        permissionMode: 'approval_required',
      });
      const provider4 = new ScriptedProvider('gemini', [
        {
          response: {
            content: JSON.stringify({
              intendedOutcome: 'Write win4.txt',
              relevantFiles: ['win4.txt'],
              risks: [],
              requiredTools: ['write_file', 'read_file'],
              steps: [
                {
                  id: 's1',
                  title: 'Write win4.txt',
                  description: 'Write win4.txt',
                  dependencies: [],
                  expectedOutput: 'win4.txt created',
                  acceptanceCriteria: 'read_file confirms content',
                  relatedFiles: ['win4.txt'],
                },
              ],
            }),
          },
        },
        {
          response: {
            content: 'Propose win4.txt',
            toolCalls: [{ id: 'tc-win4', name: 'write_file', arguments: { path: 'win4.txt', content: 'window4\n' } }],
          },
        },
        {
          response: {
            content: 'Write and read win4.txt cleanly after failed reconciliation',
            toolCalls: [{ id: 'tc-win4-retry', name: 'write_file', arguments: { path: 'win4.txt', content: 'window4\n' } }],
          },
        },
        {
          response: {
            content: 'Read win4.txt',
            toolCalls: [{ id: 'tc-win4-read', name: 'read_file', arguments: { path: 'win4.txt' } }],
          },
        },
        { response: { content: 'Done Window 4.' } },
      ]);
      const orch4 = new AgentOrchestrator({
        taskStore: h.taskStore,
        toolRegistry: createDefaultToolRegistry(),
        approvalManager: h.approvalManager,
        contextManager: h.contextManager,
        planningService: h.planningService,
        sessionService: h.sessionService,
        providerResolver: () => provider4,
      });

      await orch4.startTask(task4.id);
      const appr = h.approvalManager.getPendingApprovalsForTask(task4.id)[0];
      h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved' });
      h.taskStore.transitionTaskState(task4.id, 'executing', 'Simulating claimTx before executeTool');

      // Simulate atomic claimTx committed right before crash (before tool ran)
      const claimedOpId = h.taskStore.getJournal().createTraceOperation({
        sessionId: sess4.id,
        taskId: task4.id,
        operationType: 'tool_call',
        name: 'write_file',
        inputMetadata: { lifecycle: 'approved_for_execution', approvalId: appr.id, arguments: { path: 'win4.txt', content: 'window4\n' } },
        initialStatus: 'pending',
      });
      assert.equal(h.approvalManager.claimApprovedExecution(appr.id, claimedOpId), true);
      // Verify second claim is blocked
      assert.equal(h.approvalManager.claimApprovedExecution(appr.id, 'op-duplicate-should-fail'), false);
      h.taskStore.recordToolExecutionStart({
        operationId: claimedOpId,
        taskId: task4.id,
        sessionId: sess4.id,
        toolCallId: appr.tool_call_id,
        toolName: 'write_file',
        argumentsJson: appr.tool_arguments,
        approvalId: appr.id,
        proposalOperationId: appr.proposal_operation_id,
        status: 'pending',
      });

      assert.equal(h.taskStore.recoverInterruptedTasks(sess4.id), 1);
      assert.equal(h.taskStore.getTask(task4.id)!.state, 'paused_recovery');
      assert.equal(h.taskStore.getJournal().getOperation(claimedOpId)!.status, 'outcome_unknown');
      assert.equal(
        h.taskStore.getToolExecutionsForTask(task4.id).find((e) => e.operation_id === claimedOpId)!.status,
        'outcome_unknown'
      );

      // Blind resume must fail with 409
      await assert.rejects(
        () => orch4.resumeTask(task4.id),
        (err: any) => err instanceof OrchestratorError && err.statusCode === 409
      );
      // Since win4.txt does NOT exist on disk, diagnostic is confirmed_no_side_effect -> reconciling as 'succeeded' is rejected (409)!
      await assert.rejects(
        () => orch4.resumeTask(task4.id, { reconciliations: [{ operationId: claimedOpId, resolution: 'succeeded' }] }),
        (err: any) => err instanceof OrchestratorError && err.statusCode === 409
      );

      // Reconcile accurately as 'failed' -> resume repairs unresolved toolCall pairing & finishes cleanly after 2nd approval
      const pausedAgain = await orch4.resumeTask(task4.id, {
        reconciliations: [{ operationId: claimedOpId, resolution: 'failed', note: 'Never wrote to disk.' }],
      });
      assert.equal(pausedAgain.state, 'awaiting_approval');
      // Verify unresolved assistant toolCall ('tc-win4') now has a saved toolResult!
      const msgs4 = h.sessionService.getSessionMessages(sess4.id);
      const hasRepairedResult = msgs4.some(
        (m) => m.role === 'tool' && m.tool_results && JSON.parse(m.tool_results).some((tr: any) => tr.callId === 'tc-win4')
      );
      assert.equal(hasRepairedResult, true);

      const apprRetry = h.approvalManager.getPendingApprovalsForTask(task4.id)[0];
      h.approvalManager.decideApproval({ approvalId: apprRetry.id, decision: 'approved' });
      const done4 = await orch4.resumeTask(task4.id);
      assert.equal(done4.state, 'completed');
      assert.equal(fs.readFileSync(path.join(h.workspace, 'win4.txt'), 'utf8'), 'window4\n');
    }

    // Window 8: cancelTask while approval is pending cancels approval, fails journal row, rejects late decision
    {
      const sess8 = h.sessionService.createSession(
        h.project.id,
        'Window 8',
        'gemini',
        'gemini-test',
        'sess-win8',
        'approval_required'
      );
      const task8 = h.taskStore.createTask({
        sessionId: sess8.id,
        goal: 'Cancel during pending approval',
        permissionMode: 'approval_required',
      });
      const provider8 = new ScriptedProvider('gemini', [
        {
          response: {
            content: JSON.stringify({
              intendedOutcome: 'Write win8.txt',
              relevantFiles: ['win8.txt'],
              risks: [],
              requiredTools: ['write_file'],
              steps: [
                {
                  id: 's1',
                  title: 'Write win8.txt',
                  description: 'Write win8.txt',
                  dependencies: [],
                  expectedOutput: 'win8.txt created',
                  acceptanceCriteria: 'exists',
                  relatedFiles: ['win8.txt'],
                },
              ],
            }),
          },
        },
        {
          response: {
            content: 'Propose win8.txt',
            toolCalls: [{ id: 'tc-win8', name: 'write_file', arguments: { path: 'win8.txt', content: 'window8' } }],
          },
        },
      ]);
      const orch8 = new AgentOrchestrator({
        taskStore: h.taskStore,
        toolRegistry: createDefaultToolRegistry(),
        approvalManager: h.approvalManager,
        contextManager: h.contextManager,
        planningService: h.planningService,
        sessionService: h.sessionService,
        providerResolver: () => provider8,
      });

      const waiting8 = await orch8.startTask(task8.id);
      assert.equal(waiting8.state, 'awaiting_approval');
      const pendingAppr = h.approvalManager.getPendingApprovalsForTask(task8.id)[0];

      const cancelled8 = orch8.cancelTask(task8.id, 'Operator aborted');
      assert.equal(cancelled8.state, 'cancelled');
      const apprAfter = h.approvalManager.getApproval(pendingAppr.id)!;
      assert.equal(apprAfter.status, 'cancelled');
      assert.equal(h.taskStore.getJournal().getOperation(apprAfter.operation_id)!.status, 'failed');
      assert.throws(
        () => h.approvalManager.decideApproval({ approvalId: pendingAppr.id, decision: 'approved' }),
        (err: any) => err instanceof ApprovalError && err.statusCode === 409
      );
    }
  } finally {
    h.cleanup();
  }
});

test('Phase 2.19 (Audit): 4-way reconciliation verification and GET /api/tasks/:id/reconciliation never equate existence alone with success', async () => {
  const h = createTempHarness();
  try {
    const token = 'recon-audit-token';
    const authManager = new ApiAuthManager(token);
    const workspacePolicy = new WorkspacePolicy([h.workspace]);
    const provider = new ScriptedProvider('gemini', [{ response: { content: 'noop' } }]);
    const orch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: createDefaultToolRegistry(),
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => provider,
      verifyCapabilities: false,
    });

    const createPausedUnknownTask = (
      suffix: string,
      toolName: string,
      inputMetadata: Record<string, any>,
      argsJson: string
    ) => {
      const sess = h.sessionService.createSession(
        h.project.id,
        `Recon ${suffix}`,
        'gemini',
        'gemini-test',
        `sess-recon-${suffix}`,
        'autonomous_editing'
      );
      const task = h.taskStore.createTask({
        sessionId: sess.id,
        goal: `Verify reconciliation ${suffix}`,
        permissionMode: 'autonomous_editing',
      });
      h.taskStore.transitionTaskState(task.id, 'planning', 'plan');
      h.taskStore.savePlan(
        task.id,
        sess.id,
        task.goal,
        {
          intendedOutcome: 'Reconcile test',
          relevantFiles: ['README.md'],
          risks: [],
          requiredTools: ['read_file'],
          steps: [
            {
              id: 's1',
              title: 'Inspect',
              description: 'Read',
              dependencies: [],
              expectedOutput: 'ok',
              acceptanceCriteria: 'ok',
              relatedFiles: ['README.md'],
            },
          ],
        },
        true
      );
      h.taskStore.transitionTaskState(task.id, 'executing', 'exec');
      const opId = h.taskStore.getJournal().createTraceOperation({
        sessionId: sess.id,
        taskId: task.id,
        operationType: 'tool_call',
        name: toolName,
        inputMetadata,
        initialStatus: 'running',
      });
      h.taskStore.recordToolExecutionStart({
        operationId: opId,
        taskId: task.id,
        sessionId: sess.id,
        toolCallId: `tc-${suffix}`,
        toolName,
        argumentsJson: argsJson,
        status: 'running',
      });
      h.taskStore.recoverInterruptedTasks(sess.id);
      return { sess, task, opId };
    };

    // Case 1: confirmed_success (SHA-256 matches expectedAfterSha256)
    const content1 = 'exact-expected-content\n';
    fs.writeFileSync(path.join(h.workspace, 'recon-success.txt'), content1, 'utf8');
    const c1 = createPausedUnknownTask(
      'case1',
      'write_file',
      {
        mutationExpectation: {
          targetPath: 'recon-success.txt',
          existedBefore: false,
          beforeSha256: null,
          expectedAfterSha256: sha256(content1),
          expectedSizeBytes: Buffer.byteLength(content1, 'utf8'),
        },
      },
      JSON.stringify({ path: 'recon-success.txt', content: content1 })
    );
    const d1 = orch.inspectUnknownOperation(c1.opId);
    assert.equal(d1.classification, 'confirmed_success');
    assert.equal(d1.actualState.sha256, sha256(content1));

    // Case 2: confirmed_no_side_effect (existing file still matches pre-operation beforeSha256)
    const before2 = 'original-before-content\n';
    const expectedAfter2 = 'modified-after-content\n';
    fs.writeFileSync(path.join(h.workspace, 'recon-noeffect.txt'), before2, 'utf8');
    const c2 = createPausedUnknownTask(
      'case2',
      'edit_file',
      {
        mutationExpectation: {
          targetPath: 'recon-noeffect.txt',
          existedBefore: true,
          beforeSha256: sha256(before2),
          expectedAfterSha256: sha256(expectedAfter2),
          expectedSizeBytes: Buffer.byteLength(expectedAfter2, 'utf8'),
        },
      },
      JSON.stringify({ path: 'recon-noeffect.txt', search: 'original', replace: 'modified' })
    );
    const d2 = orch.inspectUnknownOperation(c2.opId);
    assert.equal(d2.classification, 'confirmed_no_side_effect');
    await assert.rejects(
      () => orch.resumeTask(c2.task.id, { reconciliations: [{ operationId: c2.opId, resolution: 'succeeded' }] }),
      (err: any) =>
        err instanceof OrchestratorError &&
        err.statusCode === 409 &&
        (err.details as any)?.diagnostic?.classification === 'confirmed_no_side_effect'
    );
    assert.equal(h.taskStore.getTask(c2.task.id)!.state, 'paused_recovery');

    // Case 3: partially_applied (target file EXISTS on disk with truncated/corrupted bytes -> NOT treated as success!)
    const expected3 = 'complete-expected-file-payload\n';
    fs.writeFileSync(path.join(h.workspace, 'recon-partial.txt'), 'complete-expected-TRUNCATED', 'utf8');
    const c3 = createPausedUnknownTask(
      'case3',
      'write_file',
      {
        mutationExpectation: {
          targetPath: 'recon-partial.txt',
          existedBefore: false,
          beforeSha256: null,
          expectedAfterSha256: sha256(expected3),
          expectedSizeBytes: Buffer.byteLength(expected3, 'utf8'),
        },
      },
      JSON.stringify({ path: 'recon-partial.txt', content: expected3 })
    );
    const d3 = orch.inspectUnknownOperation(c3.opId);
    assert.equal(d3.classification, 'partially_applied');
    assert.equal(d3.actualState.exists, true);
    await assert.rejects(
      () => orch.resumeTask(c3.task.id, { reconciliations: [{ operationId: c3.opId, resolution: 'succeeded' }] }),
      (err: any) =>
        err instanceof OrchestratorError &&
        err.statusCode === 409 &&
        (err.details as any)?.diagnostic?.classification === 'partially_applied'
    );
    assert.equal(h.taskStore.getTask(c3.task.id)!.state, 'paused_recovery');

    // Case 4: outcome_still_unknown (file EXISTS on disk, edit_file without expectedAfterSha256 baseline)
    fs.writeFileSync(path.join(h.workspace, 'recon-unknown.txt'), 'some-arbitrary-bytes', 'utf8');
    const c4 = createPausedUnknownTask(
      'case4',
      'edit_file',
      { path: 'recon-unknown.txt' },
      JSON.stringify({ path: 'recon-unknown.txt', search: 'a', replace: 'b' })
    );
    const d4 = orch.inspectUnknownOperation(c4.opId);
    assert.equal(d4.classification, 'outcome_still_unknown');
    assert.equal(d4.actualState.exists, true);
    await assert.rejects(
      () => orch.resumeTask(c4.task.id, { reconciliations: [{ operationId: c4.opId, resolution: 'succeeded' }] }),
      (err: any) =>
        err instanceof OrchestratorError &&
        err.statusCode === 409 &&
        (err.details as any)?.diagnostic?.classification === 'outcome_still_unknown'
    );
    assert.equal(h.taskStore.getTask(c4.task.id)!.state, 'paused_recovery');

    // Verify GET /api/tasks/:id/reconciliation HTTP endpoint + resume reconciliation flow
    const { app } = createApiApp({
      database: h.db,
      authManager,
      workspacePolicy,
      providerResolver: () =>
        new ScriptedProvider('gemini', [
          { response: { toolCalls: [{ id: 'tc-v', name: 'read_file', arguments: { path: 'recon-partial.txt' } }] } },
          { response: { content: 'Reconciled failure cleanly.' } },
        ]),
    });
    await withHttpServer(app, async (baseUrl) => {
      const reconRes = await apiJson(baseUrl, `/api/tasks/${c3.task.id}/reconciliation`, token);
      assert.equal(reconRes.status, 200);
      assert.equal(reconRes.data.state, 'paused_recovery');
      assert.equal(reconRes.data.diagnostics.length, 1);
      assert.equal(reconRes.data.diagnostics[0].classification, 'partially_applied');

      // Reconcile Case 3 accurately as 'failed' -> task resumes and completes cleanly
      const resumeFailed = await apiJson(baseUrl, `/api/tasks/${c3.task.id}/resume`, token, {
        method: 'POST',
        body: { reconciliations: [{ operationId: c3.opId, resolution: 'failed', note: 'Detected partial write.' }] },
      });
      assert.equal(resumeFailed.status, 200);
      assert.equal(resumeFailed.data.task.state, 'completed');
    });
  } finally {
    h.cleanup();
  }
});

test('Phase 2.20 (Audit): Real OS SIGKILL child-process crash & restart recovery preserves DB, approvals, and 4-way reconciliation', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-sigkill-audit-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# SIGKILL Audit Workspace\n', 'utf8');
  const dbPath = path.join(tempRoot, 'opencode-sigkill.db');
  const runnerPath = path.join(tempRoot, 'child-crash-runner.ts');

  const dbModuleUrl = pathToFileURL(path.resolve('server/db.ts')).href;
  const securityModuleUrl = pathToFileURL(path.resolve('server/security.ts')).href;
  const sessionModuleUrl = pathToFileURL(path.resolve('server/sessionService.ts')).href;
  const serverModuleUrl = pathToFileURL(path.resolve('server.ts')).href;
  const taskStoreModuleUrl = pathToFileURL(path.resolve('server/agent/taskStore.ts')).href;
  const approvalModuleUrl = pathToFileURL(path.resolve('server/agent/approvalManager.ts')).href;
  const contextModuleUrl = pathToFileURL(path.resolve('server/agent/contextManager.ts')).href;
  const planningModuleUrl = pathToFileURL(path.resolve('server/agent/planningService.ts')).href;
  const toolRegistryModuleUrl = pathToFileURL(path.resolve('server/agent/toolRegistry.ts')).href;
  const toolsModuleUrl = pathToFileURL(path.resolve('server/agent/tools.ts')).href;
  const orchestratorModuleUrl = pathToFileURL(path.resolve('server/agent/orchestrator.ts')).href;

  const runnerSource = `
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { createDatabase } from ${JSON.stringify(dbModuleUrl)};
import { ApiAuthManager, WorkspacePolicy } from ${JSON.stringify(securityModuleUrl)};
import { SessionService } from ${JSON.stringify(sessionModuleUrl)};
import { createApiApp } from ${JSON.stringify(serverModuleUrl)};
import { TaskStore } from ${JSON.stringify(taskStoreModuleUrl)};
import { ApprovalManager } from ${JSON.stringify(approvalModuleUrl)};
import { ContextManager } from ${JSON.stringify(contextModuleUrl)};
import { PlanningService } from ${JSON.stringify(planningModuleUrl)};
import { ToolRegistry } from ${JSON.stringify(toolRegistryModuleUrl)};
import { createDefaultToolRegistry } from ${JSON.stringify(toolsModuleUrl)};
import { AgentOrchestrator } from ${JSON.stringify(orchestratorModuleUrl)};

const mode = process.argv[2];
const dbPath = process.env.SIGKILL_DB_PATH!;
const workspaceDir = process.env.SIGKILL_WORKSPACE!;
const apiToken = 'sigkill-audit-token';

const db = createDatabase(dbPath);
const sessionService = new SessionService(db);
const taskStore = new TaskStore(db);
const approvalManager = new ApprovalManager(taskStore);
const contextManager = new ContextManager(taskStore);

let slowToolCallsInThisProcess = 0;

function makeToolRegistry(hangSlowTool: boolean): ToolRegistry {
  const reg = createDefaultToolRegistry();
  reg.register({
    name: 'slow_mutating_write',
    description: 'Writes crash-target.txt, records expectation/modification, and hangs if configured.',
    permissionLevel: 'create',
    isMutating: true,
    timeoutMs: 30000,
    maxOutputChars: 4000,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    validateArgs: (raw) => ({ path: String(raw.path), content: String(raw.content) }),
    describeAction: (args) => ({ targetFile: args.path, intendedAction: 'Write ' + args.path }),
    execute: async (args, ctx) => {
      slowToolCallsInThisProcess++;
      const expectedSha = crypto.createHash('sha256').update(args.content, 'utf8').digest('hex');
      ctx.recordMutationExpectation?.({
        targetPath: args.path,
        existedBefore: false,
        beforeSha256: null,
        expectedAfterSha256: expectedSha,
        expectedSizeBytes: Buffer.byteLength(args.content, 'utf8'),
      });
      ctx.markMutationStarted?.();
      ctx.sandbox.writeFile(args.path, args.content);
      ctx.onFileModified?.({
        relativePath: args.path,
        action: 'created',
        existedBefore: false,
        beforeSha256: null,
        afterSha256: expectedSha,
      });
      ctx.markMutationCommitted?.();
      if (hangSlowTool) {
        process.stdout.write(JSON.stringify({ event: 'CRASH_TARGET_WRITTEN', path: args.path }) + '\\n');
        await new Promise<void>(() => {
          setInterval(() => {}, 1000);
        });
      }
      return { ok: true, path: args.path };
    },
  });
  return reg;
}

function makePlanJson(file: string, toolName: string): string {
  return JSON.stringify({
    intendedOutcome: 'Manage ' + file,
    relevantFiles: [file],
    risks: [],
    requiredTools: [toolName, 'read_file'],
    steps: [{
      id: 's1',
      title: 'Step 1',
      description: 'Execute tool on ' + file,
      dependencies: [],
      expectedOutput: file + ' written',
      acceptanceCriteria: 'read_file confirms content',
      relatedFiles: [file],
    }],
  });
}

function makeScriptedProvider(turns: Array<any>) {
  let idx = 0;
  return {
    name: 'gemini',
    probeCapabilities: async (model: string) => ({
      provider: 'gemini',
      model,
      available: true,
      supportsTools: true,
      functionalProbePassed: true,
      supportsStreaming: true,
      supportsReasoning: true,
      notes: 'scripted',
    }),
    sendMessage: async (req: any) => {
      const t = turns[Math.min(idx++, turns.length - 1)];
      return { provider: 'gemini', model: req.model, content: '', toolCalls: [], ...t };
    },
  };
}

async function main() {
  if (mode === 'crash_phase') {
    const project = sessionService.createProject('SIGKILL Project', workspaceDir);
    const reg = makeToolRegistry(true);
    const planningService = new PlanningService(taskStore, reg);

    // Task A: enters awaiting_approval
    const sessA = sessionService.createSession(project.id, 'Sess A', 'gemini', 'gemini-test', 'sess-a', 'approval_required');
    const taskA = taskStore.createTask({ sessionId: sessA.id, goal: 'Write task-a.txt with approval', permissionMode: 'approval_required' });
    const orchA = new AgentOrchestrator({
      taskStore, toolRegistry: reg, approvalManager, contextManager, planningService, sessionService,
      providerResolver: () => makeScriptedProvider([
        { content: makePlanJson('task-a.txt', 'write_file') },
        { content: 'Propose task-a.txt', toolCalls: [{ id: 'tc-a1', name: 'write_file', arguments: { path: 'task-a.txt', content: 'task-a-content\\n' } }] },
      ]) as any,
    });
    await orchA.startTask(taskA.id);

    // Task B: completes cleanly
    const sessB = sessionService.createSession(project.id, 'Sess B', 'gemini', 'gemini-test', 'sess-b', 'autonomous_editing');
    const taskB = taskStore.createTask({ sessionId: sessB.id, goal: 'Write and verify task-b.txt', permissionMode: 'autonomous_editing' });
    const orchB = new AgentOrchestrator({
      taskStore, toolRegistry: reg, approvalManager, contextManager, planningService, sessionService,
      providerResolver: () => makeScriptedProvider([
        { content: makePlanJson('task-b.txt', 'write_file') },
        { content: 'Write task-b.txt', toolCalls: [{ id: 'tc-b1', name: 'write_file', arguments: { path: 'task-b.txt', content: 'task-b-content\\n' } }] },
        { content: 'Read task-b.txt', toolCalls: [{ id: 'tc-b2', name: 'read_file', arguments: { path: 'task-b.txt' } }] },
        { content: 'Task B complete.' },
      ]) as any,
    });
    await orchB.startTask(taskB.id);

    // Task C: writes crash-target.txt inside slow_mutating_write and hangs awaiting SIGKILL
    const sessC = sessionService.createSession(project.id, 'Sess C', 'gemini', 'gemini-test', 'sess-c', 'autonomous_editing');
    const taskC = taskStore.createTask({ sessionId: sessC.id, goal: 'Write crash-target.txt via slow_mutating_write', permissionMode: 'autonomous_editing' });
    const orchC = new AgentOrchestrator({
      taskStore, toolRegistry: reg, approvalManager, contextManager, planningService, sessionService,
      providerResolver: () => makeScriptedProvider([
        { content: makePlanJson('crash-target.txt', 'slow_mutating_write') },
        { content: 'Call slow tool', toolCalls: [{ id: 'tc-c1', name: 'slow_mutating_write', arguments: { path: 'crash-target.txt', content: 'sigkill-surviving-payload\\n' } }] },
      ]) as any,
    });
    process.stdout.write(JSON.stringify({ event: 'TASKS_CREATED', taskA: taskA.id, taskB: taskB.id, taskC: taskC.id }) + '\\n');
    await orchC.startTask(taskC.id);
  } else if (mode === 'restart_phase') {
    const recoveredCount = taskStore.recoverInterruptedTasks();
    const reg = makeToolRegistry(false);
    const authManager = new ApiAuthManager(apiToken);
    const workspacePolicy = new WorkspacePolicy([workspaceDir]);
    const { app } = createApiApp({
      database: db,
      authManager,
      workspacePolicy,
      toolRegistry: reg,
      providerResolver: (p, m) => {
        let step = 0;
        return {
          name: p,
          probeCapabilities: async () => ({
            provider: p, model: m, available: true, supportsTools: true, functionalProbePassed: true,
            supportsStreaming: true, supportsReasoning: true, notes: 'restart-scripted',
          }),
          sendMessage: async (req: any) => {
            step++;
            const msgsJson = JSON.stringify(req.messages || []);
            if (msgsJson.includes('crash-target.txt')) {
              if (step === 1) {
                return { provider: p, model: m, content: 'Read crash-target.txt', toolCalls: [{ id: 'tc-c-verify', name: 'read_file', arguments: { path: 'crash-target.txt' } }] };
              }
              return { provider: p, model: m, content: 'Task C recovered and verified.', toolCalls: [] };
            }
            if (step === 1) {
              return { provider: p, model: m, content: 'Read task-a.txt', toolCalls: [{ id: 'tc-a-verify', name: 'read_file', arguments: { path: 'task-a.txt' } }] };
            }
            return { provider: p, model: m, content: 'Task A approved and verified.', toolCalls: [] };
          },
        } as any;
      },
    });
    app.get('/__audit/slow-calls', (req, res) => {
      if (!authManager.verifyBearerHeader(req.headers.authorization)) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      res.json({ slowToolCallsInThisProcess });
    });

    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      process.stdout.write(JSON.stringify({ event: 'RESTART_READY', port: addr.port, recoveredCount }) + '\\n');
    });
    process.on('SIGTERM', () => {
      server.closeAllConnections?.();
      server.close(() => {
        db.close();
        process.exit(0);
      });
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
  fs.writeFileSync(runnerPath, runnerSource, 'utf8');

  const runnerArgs = ['--import', 'tsx', runnerPath];
  const childEnv = {
    ...process.env,
    SIGKILL_DB_PATH: dbPath,
    SIGKILL_WORKSPACE: workspaceDir,
  };

  let child1: ReturnType<typeof spawn> | undefined;
  let child2: ReturnType<typeof spawn> | undefined;
  try {
    // 1. Spawn Process #1 directly under Node (--import tsx) and SIGKILL it while Task C is blocked
    child1 = spawn(process.execPath, [...runnerArgs, 'crash_phase'], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let taskIds: { taskA: string; taskB: string; taskC: string } | undefined;
    let stderr1 = '';
    child1.stderr!.on('data', (chunk) => {
      stderr1 += chunk.toString();
    });

    await new Promise<void>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Child1 timed out. stderr=${stderr1}`)), 15000);
      child1!.stdout!.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.event === 'TASKS_CREATED') {
            taskIds = ev;
          } else if (ev.event === 'CRASH_TARGET_WRITTEN') {
            clearTimeout(timer);
            resolve();
          }
        }
      });
      child1!.on('exit', (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`Child1 exited unexpectedly (code=${code}, sig=${sig}). stderr=${stderr1}`));
      });
    });

    assert.ok(taskIds, 'Task IDs should be emitted before SIGKILL');
    // Verify file exists on disk right before SIGKILL
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'crash-target.txt'), 'utf8'), 'sigkill-surviving-payload\n');

    const exitPromise1 = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child1!.on('exit', (code, signal) => resolve({ code, signal }));
    });
    child1!.kill('SIGKILL');
    const term1 = await exitPromise1;
    assert.equal(term1.signal, 'SIGKILL');

    // 2. Spawn Process #2 against the EXACT SAME SQLite database
    child2 = spawn(process.execPath, [...runnerArgs, 'restart_phase'], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr2 = '';
    child2.stderr!.on('data', (chunk) => {
      stderr2 += chunk.toString();
    });

    const restartInfo = await new Promise<{ port: number; recoveredCount: number }>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Child2 timed out. stderr=${stderr2}`)), 15000);
      child2!.stdout!.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line);
          if (ev.event === 'RESTART_READY') {
            clearTimeout(timer);
            resolve({ port: ev.port, recoveredCount: ev.recoveredCount });
          }
        }
      });
      child2!.on('exit', (code, sig) => {
        clearTimeout(timer);
        reject(new Error(`Child2 exited prematurely (code=${code}, sig=${sig}). stderr=${stderr2}`));
      });
    });

    assert.equal(restartInfo.recoveredCount, 1);
    const baseUrl = `http://127.0.0.1:${restartInfo.port}`;
    const tok = 'sigkill-audit-token';

    // Task B remained completed
    const bRes = await apiJson(baseUrl, `/api/tasks/${taskIds.taskB}`, tok);
    assert.equal(bRes.status, 200);
    assert.equal(
      bRes.data.task.state,
      'completed',
      `Expected Task B completed, got: ${JSON.stringify(bRes.data.task)}`
    );

    // Task A remained awaiting_approval with stale lock cleared and pending approval intact -> approve & complete
    const aRes = await apiJson(baseUrl, `/api/tasks/${taskIds.taskA}`, tok);
    assert.equal(aRes.status, 200);
    assert.equal(aRes.data.task.state, 'awaiting_approval');
    assert.equal(aRes.data.task.active_run_token, null);
    assert.equal(aRes.data.pendingApprovals.length, 1);

    const decA = await apiJson(baseUrl, `/api/approvals/${aRes.data.pendingApprovals[0].id}/approve`, tok, {
      method: 'POST',
      body: { note: 'Approved after SIGKILL restart' },
    });
    assert.equal(decA.status, 200);
    const resA = await apiJson(baseUrl, `/api/tasks/${taskIds.taskA}/resume`, tok, { method: 'POST', body: {} });
    assert.equal(resA.status, 200);
    assert.equal(resA.data.task.state, 'completed');
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'task-a.txt'), 'utf8'), 'task-a-content\n');

    // Task C recovered into paused_recovery with outcome_unknown -> blind resume returns 409
    const cRes = await apiJson(baseUrl, `/api/tasks/${taskIds.taskC}`, tok);
    assert.equal(cRes.status, 200);
    assert.equal(cRes.data.task.state, 'paused_recovery');
    assert.equal(cRes.data.task.active_run_token, null);

    const histC = await apiJson(baseUrl, `/api/tasks/${taskIds.taskC}/history`, tok);
    assert.equal(histC.status, 200);
    const unknownOps = (histC.data.journal as any[]).filter((j) => j.status === 'outcome_unknown');
    assert.equal(unknownOps.length, 1);
    const opC = unknownOps[0];
    assert.ok(opC.recovery_reason);

    const reconRes = await apiJson(baseUrl, `/api/tasks/${taskIds.taskC}/reconciliation`, tok);
    assert.equal(reconRes.status, 200);
    assert.equal(reconRes.data.unknownCount, 1);
    assert.equal(reconRes.data.diagnostics.length, 1);
    assert.equal(reconRes.data.diagnostics[0].operationId, opC.operation_id);
    assert.equal(reconRes.data.diagnostics[0].classification, 'confirmed_success');
    assert.equal(
      reconRes.data.diagnostics[0].expectedState.expectedAfterSha256,
      reconRes.data.diagnostics[0].actualState.sha256
    );

    const blindResumeC = await apiJson(baseUrl, `/api/tasks/${taskIds.taskC}/resume`, tok, { method: 'POST', body: {} });
    assert.equal(blindResumeC.status, 409);
    assert.ok(Array.isArray(blindResumeC.data.details?.reconciliationDiagnostics));

    const resC = await apiJson(baseUrl, `/api/tasks/${taskIds.taskC}/resume`, tok, {
      method: 'POST',
      body: {
        reconciliations: [{ operationId: opC.operation_id, resolution: 'succeeded', note: 'Confirmed SHA-256 on disk' }],
      },
    });
    assert.equal(resC.status, 200);
    assert.equal(resC.data.task.state, 'completed');

    // Verify slow_mutating_write was NEVER re-invoked in Process #2
    const callsRes = await apiJson(baseUrl, `/__audit/slow-calls`, tok);
    assert.equal(callsRes.status, 200);
    assert.equal(callsRes.data.slowToolCallsInThisProcess, 0);

    // Shutdown Process #2 cleanly and verify idempotent recovery + integrity checks on reopened DB
    const exit2 = new Promise<void>((resolve) => child2!.on('exit', () => resolve()));
    child2.kill('SIGTERM');
    await exit2;
    child2 = undefined;

    const reopened = createDatabase(dbPath);
    try {
      const store2 = new TaskStore(reopened);
      assert.equal(store2.recoverInterruptedTasks(), 0);
      assert.equal((reopened.pragma('foreign_key_check', { simple: false }) as unknown[]).length, 0);
      const integrity = reopened.pragma('integrity_check', { simple: true });
      assert.equal(integrity, 'ok');
    } finally {
      reopened.close();
    }
  } finally {
    if (child1 && child1.exitCode === null && child1.signalCode === null) {
      child1.kill('SIGKILL');
    }
    if (child2 && child2.exitCode === null && child2.signalCode === null) {
      child2.kill('SIGKILL');
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Phase 2.21 (Audit): SQLite v2 -> v3 migration preserves existing records, upgrades constraints safely, rolls back on failure, and is idempotent', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-migration-audit-'));
  const dbPath = path.join(tempRoot, 'legacy-v2.db');
  try {
    // 1. Construct a genuine pre-v3 (v2) SQLite database with seeded rows in all tables
    const legacy = new Database(dbPath);
    legacy.pragma('foreign_keys = ON');
    legacy.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, root_path TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', permission_mode TEXT NOT NULL DEFAULT 'approval_required', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('system', 'user', 'assistant', 'tool')), content TEXT NOT NULL, provider TEXT, model TEXT, tool_calls TEXT, tool_results TEXT, tokens INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE);
      CREATE TABLE execution_plans (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT, task_description TEXT NOT NULL, intended_outcome TEXT, relevant_files TEXT, risks TEXT, required_tools TEXT, plan_json TEXT, validated INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE);
      CREATE TABLE task_items (id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT, status TEXT NOT NULL DEFAULT 'pending', dependencies TEXT, expected_output TEXT, acceptance_criteria TEXT, related_files TEXT, completion_evidence TEXT, step_order INTEGER NOT NULL DEFAULT 0, FOREIGN KEY (plan_id) REFERENCES execution_plans(id) ON DELETE CASCADE);
      CREATE TABLE agent_tasks (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, project_id TEXT NOT NULL, goal TEXT NOT NULL, state TEXT NOT NULL, permission_mode TEXT NOT NULL DEFAULT 'approval_required', provider TEXT NOT NULL, model TEXT NOT NULL, max_iterations INTEGER NOT NULL DEFAULT 15, max_tool_calls INTEGER NOT NULL DEFAULT 40, max_duration_ms INTEGER NOT NULL DEFAULT 120000, max_context_tokens INTEGER NOT NULL DEFAULT 16000, max_tool_output_chars INTEGER NOT NULL DEFAULT 12000, iterations_used INTEGER NOT NULL DEFAULT 0, tool_calls_used INTEGER NOT NULL DEFAULT 0, active_run_token TEXT, last_error TEXT, completion_summary TEXT, validation_evidence TEXT, started_at DATETIME, completed_at DATETIME, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE, FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE);
      CREATE TABLE execution_journal (operation_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT, operation_type TEXT NOT NULL DEFAULT 'tool_call', tool_name TEXT NOT NULL, arguments TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'succeeded', 'failed', 'outcome_unknown')), result TEXT, error TEXT, input_metadata TEXT, output_metadata TEXT, provider TEXT, model TEXT, started_at DATETIME, ended_at DATETIME, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE);
      CREATE TABLE git_checkpoints (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT, checkpoint_name TEXT NOT NULL, files_changed TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE project_memories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, key TEXT NOT NULL, content TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE task_state_transitions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL, from_state TEXT NOT NULL, to_state TEXT NOT NULL, reason TEXT, error_details TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE approval_requests (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL, operation_id TEXT NOT NULL, tool_name TEXT NOT NULL, target_file TEXT, intended_action TEXT NOT NULL, reason TEXT NOT NULL, proposed_changes TEXT, tool_arguments TEXT NOT NULL, tool_call_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')), decided_by TEXT, decision_note TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, decided_at DATETIME, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE, FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE);
      CREATE TABLE tool_executions (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, task_id TEXT NOT NULL, session_id TEXT NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, arguments_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending', 'awaiting_approval', 'running', 'succeeded', 'failed', 'rejected', 'outcome_unknown')), output_text TEXT, output_truncated INTEGER NOT NULL DEFAULT 0, error_message TEXT, duration_ms INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME, FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE, FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE, FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE);
      CREATE TABLE file_modifications (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL, task_id TEXT NOT NULL, operation_id TEXT NOT NULL, relative_path TEXT NOT NULL, action TEXT NOT NULL, existed_before INTEGER NOT NULL, before_sha256 TEXT, after_sha256 TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE context_snapshots (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT NOT NULL, iteration INTEGER NOT NULL, estimated_tokens INTEGER NOT NULL, max_tokens INTEGER NOT NULL, compacted INTEGER NOT NULL DEFAULT 0, included_files TEXT, omitted_items TEXT, summary_text TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE agent_logs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, task_id TEXT, category TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, metadata TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at DATETIME DEFAULT CURRENT_TIMESTAMP);
      INSERT INTO schema_migrations (version, name) VALUES (1, 'phase1_baseline'), (2, 'phase2_agent_core');

      INSERT INTO projects (id, name, root_path) VALUES ('proj-v2', 'Legacy App', '/tmp/legacy');
      INSERT INTO sessions (id, project_id, title, provider, model) VALUES ('sess-v2', 'proj-v2', 'Legacy Session', 'gemini', 'gemini-test');
      INSERT INTO agent_tasks (id, session_id, project_id, goal, state, permission_mode, provider, model)
        VALUES ('task-v2', 'sess-v2', 'proj-v2', 'Legacy Task', 'awaiting_approval', 'approval_required', 'gemini', 'gemini-test');
      INSERT INTO execution_plans (id, session_id, task_id, task_description, intended_outcome, validated, status)
        VALUES ('plan-v2', 'sess-v2', 'task-v2', 'Legacy Task', 'Legacy Outcome', 1, 'validated');
      INSERT INTO task_items (id, plan_id, title, expected_output, acceptance_criteria, step_order)
        VALUES ('item-v2', 'plan-v2', 'Legacy Step', 'Legacy Expected', 'Legacy Criteria', 0);
      INSERT INTO execution_journal (operation_id, session_id, task_id, operation_type, tool_name, arguments, status)
        VALUES ('op-v2-appr', 'sess-v2', 'task-v2', 'approval_request', 'approve:write_file', '{}', 'pending'),
               ('op-v2-exec', 'sess-v2', 'task-v2', 'tool_call', 'read_file', '{"path":"README.md"}', 'succeeded');
      INSERT INTO approval_requests (id, session_id, task_id, operation_id, tool_name, target_file, intended_action, reason, tool_arguments, tool_call_id, status)
        VALUES ('appr-v2', 'sess-v2', 'task-v2', 'op-v2-appr', 'write_file', 'a.txt', 'Write a.txt', 'Requires approval', '{"path":"a.txt"}', 'tc-v2-1', 'pending');
      INSERT INTO tool_executions (id, operation_id, task_id, session_id, tool_call_id, tool_name, arguments_json, status, output_text)
        VALUES ('tex-v2', 'op-v2-exec', 'task-v2', 'sess-v2', 'tc-v2-0', 'read_file', '{"path":"README.md"}', 'succeeded', 'hello');
      INSERT INTO file_modifications (id, project_id, session_id, task_id, operation_id, relative_path, action, existed_before, before_sha256, after_sha256)
        VALUES ('fmod-v2', 'proj-v2', 'sess-v2', 'task-v2', 'op-v2-exec', 'README.md', 'modified', 1, 'aaa', 'bbb');
    `);

    // 2. Simulate an interrupted partial transaction (rollback leaves v2 intact & stray staging cleaned up)
    const brokenTx = legacy.transaction(() => {
      legacy.exec(`CREATE TABLE approval_requests_v3 (id TEXT PRIMARY KEY);`);
      throw new Error('Simulated crash mid-migration');
    });
    assert.throws(() => brokenTx(), /Simulated crash mid-migration/);
    legacy.close();

    // 3. Open via createDatabase -> v3 migration must run cleanly on the existing DB
    const migrated = createDatabase(dbPath);
    try {
      const versions = (
        migrated.prepare(`SELECT version FROM schema_migrations ORDER BY version ASC`).all() as Array<{ version: number }>
      ).map((r) => r.version);
      assert.deepEqual(versions, [1, 2, 3, 4, 5, 6]);

      // Verify pre-existing rows preserved untouched
      assert.equal((migrated.prepare(`SELECT goal FROM agent_tasks WHERE id = 'task-v2'`).get() as any).goal, 'Legacy Task');
      assert.equal((migrated.prepare(`SELECT status FROM approval_requests WHERE id = 'appr-v2'`).get() as any).status, 'pending');
      assert.equal((migrated.prepare(`SELECT output_text FROM tool_executions WHERE id = 'tex-v2'`).get() as any).output_text, 'hello');
      assert.equal((migrated.prepare(`SELECT after_sha256 FROM file_modifications WHERE id = 'fmod-v2'`).get() as any).after_sha256, 'bbb');

      // Verify upgraded schema supports v3/v4/v5 columns and tables
      const apprCols = (migrated.pragma('table_info(approval_requests)') as Array<{ name: string }>).map((c) => c.name);
      const execCols = (migrated.pragma('table_info(tool_executions)') as Array<{ name: string }>).map((c) => c.name);
      const msgCols = (migrated.pragma('table_info(messages)') as Array<{ name: string }>).map((c) => c.name);
      const sessCols = (migrated.pragma('table_info(sessions)') as Array<{ name: string }>).map((c) => c.name);
      const taskCols = (migrated.pragma('table_info(agent_tasks)') as Array<{ name: string }>).map((c) => c.name);
      assert.equal(apprCols.includes('raw_tool_arguments'), true);
      assert.equal(apprCols.includes('diff_metadata'), true);
      assert.equal(execCols.includes('raw_arguments_json'), true);
      assert.equal(msgCols.includes('raw_steps'), true);
      assert.equal(sessCols.includes('ollama_endpoint'), true);
      assert.equal(taskCols.includes('tokens_used'), true);
      assert.equal(taskCols.includes('prompt_tokens_used'), true);
      assert.equal(taskCols.includes('completion_tokens_used'), true);
      const turnQueueTbl = migrated
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_turn_tool_calls'`)
        .get() as { name: string } | undefined;
      assert.equal(turnQueueTbl?.name, 'task_turn_tool_calls');
      const appSettingsTbl = migrated
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'`)
        .get() as { name: string } | undefined;
      assert.equal(appSettingsTbl?.name, 'app_settings');
      const taskEventsTbl = migrated
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_events'`)
        .get() as { name: string } | undefined;
      assert.equal(taskEventsTbl?.name, 'task_events');

      migrated
        .prepare(`UPDATE execution_journal SET recovery_reason = 'test-reason' WHERE operation_id = 'op-v2-appr'`)
        .run();
      migrated
        .prepare(
          `INSERT INTO approval_requests (id, session_id, task_id, operation_id, proposal_operation_id, execution_operation_id, tool_name, intended_action, reason, tool_arguments, tool_call_id, status)
           VALUES ('appr-v3-check', 'sess-v2', 'task-v2', 'op-v2-appr', NULL, NULL, 'write_file', 'test', 'test', '{}', 'tc-new', 'cancelled')`
        )
        .run();
      migrated
        .prepare(
          `INSERT INTO tool_executions (id, operation_id, task_id, session_id, tool_call_id, tool_name, arguments_json, approval_id, status)
           VALUES ('tex-v3-check', 'op-v2-exec', 'task-v2', 'sess-v2', 'tc-new', 'read_file', '{}', 'appr-v3-check', 'timed_out_cancelled')`
        )
        .run();

      assert.equal((migrated.pragma('foreign_key_check', { simple: false }) as unknown[]).length, 0);
      assert.equal(migrated.pragma('integrity_check', { simple: true }), 'ok');
    } finally {
      migrated.close();
    }

    // 4. Verify idempotent re-initialization
    const migratedAgain = createDatabase(dbPath);
    try {
      const versions2 = (
        migratedAgain.prepare(`SELECT version FROM schema_migrations ORDER BY version ASC`).all() as Array<{ version: number }>
      ).map((r) => r.version);
      assert.deepEqual(versions2, [1, 2, 3, 4, 5, 6]);
      assert.equal((migratedAgain.pragma('foreign_key_check', { simple: false }) as unknown[]).length, 0);
    } finally {
      migratedAgain.close();
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Phase 2.22 (Audit): All 7 cancellation and timeout cases enforce precise classification and zero unhandled rejections', async () => {
  const h = createTempHarness();
  try {
    let unhandledRejection: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.on('unhandledRejection', onUnhandled);

      const sandbox = new FilesystemSandbox(h.workspace);
      fs.writeFileSync(path.join(h.workspace, 'scan-me.txt'), 'line1\nline2\nline3\n', 'utf8');
      fs.writeFileSync(path.join(h.workspace, 'scan-me-2.txt'), 'line1\nline2\nline3\n', 'utf8');

    const registry = createDefaultToolRegistry();
    registry.register({
      name: 'pre_mutation_coop_abort',
      description: 'Checks abortSignal before starting mutation.',
      permissionLevel: 'create',
      isMutating: true,
      timeoutMs: 2000,
      maxOutputChars: 1000,
      parameters: { type: 'object', properties: {}, required: [] },
      validateArgs: (r) => r,
      execute: async (_args, ctx) => {
        await new Promise((r) => setTimeout(r, 20));
        if (ctx.abortSignal?.aborted) {
          throw ctx.abortSignal.reason || new Error('Cancelled pre-mutation');
        }
        ctx.markMutationStarted?.();
        return { wrote: true };
      },
    });
    registry.register({
      name: 'during_mutation_cancel',
      description: 'Starts mutation then hits abort.',
      permissionLevel: 'modify',
      isMutating: true,
      timeoutMs: 2000,
      maxOutputChars: 1000,
      parameters: { type: 'object', properties: {}, required: [] },
      validateArgs: (r) => r,
      execute: async (_args, ctx) => {
        ctx.markMutationStarted?.();
        await new Promise((r) => setTimeout(r, 40));
        if (ctx.abortSignal?.aborted) {
          throw ctx.abortSignal.reason || new Error('Cancelled mid-mutation');
        }
        return { wrote: true };
      },
    });
    registry.register({
      name: 'timeout_after_commit',
      description: 'Commits mutation then waits past timeout.',
      permissionLevel: 'create',
      isMutating: true,
      timeoutMs: 50,
      maxOutputChars: 1000,
      parameters: { type: 'object', properties: {}, required: [] },
      validateArgs: (r) => r,
      execute: async (_args, ctx) => {
        ctx.markMutationStarted?.();
        sandbox.writeFile('committed-before-timeout.txt', 'committed\n');
        ctx.markMutationCommitted?.();
        await new Promise((r) => setTimeout(r, 250));
        return { ok: true };
      },
    });
    registry.register({
      name: 'uncoop_readonly_reject_late',
      description: 'Ignores abortSignal on readonly tool and rejects later.',
      permissionLevel: 'read',
      isMutating: false,
      timeoutMs: 40,
      maxOutputChars: 1000,
      parameters: { type: 'object', properties: {}, required: [] },
      validateArgs: (r) => r,
      execute: async () => {
        await new Promise((_res, rej) => setTimeout(() => rej(new Error('Late rejection after timeout')), 120));
        return {};
      },
    });
    registry.register({
      name: 'uncoop_mutating_reject_late',
      description: 'Ignores abortSignal on mutating tool after starting mutation and rejects later.',
      permissionLevel: 'modify',
      isMutating: true,
      timeoutMs: 40,
      maxOutputChars: 1000,
      parameters: { type: 'object', properties: {}, required: [] },
      validateArgs: (r) => r,
      execute: async (_args, ctx) => {
        ctx.markMutationStarted?.();
        await new Promise((_res, rej) => setTimeout(() => rej(new Error('Late mutating rejection')), 120));
        return {};
      },
    });

    const baseCtx = {
      projectId: h.project.id,
      sessionId: 'sess-7cases',
      taskId: 'task-7cases',
      operationId: 'op-7cases',
      sandbox,
      taskStore: h.taskStore,
    };

    try {
      // Case 1: Cancelled before start
      const ac1 = new AbortController();
      ac1.abort(new Error('Pre-start operator cancel'));
      const r1 = await registry.executeTool('write_file', { path: 'never.txt', content: 'no' }, {
        ...baseCtx,
        abortSignal: ac1.signal,
      });
      assert.equal(r1.outcomeStatus, 'cancelled_before_execution');
      assert.equal(r1.confirmedCancelled, true);
      assert.equal(r1.sideEffectsPossible, false);
      assert.equal(fs.existsSync(path.join(h.tempRoot, 'never.txt')), false);

      // Case 2: Cancelled mid-execution during cooperative non-mutating search_files
      const ac2 = new AbortController();
      let scannedFiles = 0;
      const origReadFile = sandbox.readFile.bind(sandbox);
      const spySandbox = Object.create(sandbox) as FilesystemSandbox;
      spySandbox.readFile = (relPath: string) => {
        scannedFiles++;
        const data = origReadFile(relPath);
        if (scannedFiles === 1 && !ac2.signal.aborted) {
          ac2.abort(new Error('Aborted mid search_files scan'));
        }
        return data;
      };
      const r2 = await registry.executeTool('search_files', { query: 'line2', path: '.' }, {
        ...baseCtx,
        sandbox: spySandbox,
        abortSignal: ac2.signal,
      });
      assert.equal(scannedFiles, 1);
      assert.equal(r2.outcomeStatus, 'cancelled_before_execution');
      assert.equal(r2.confirmedCancelled, true);
      assert.equal(r2.sideEffectsPossible, false);

      // Case 3: Cancelled before mutation inside mutating tool -> clean cancellation
      const ac3 = new AbortController();
      setTimeout(() => ac3.abort(new Error('Stop before disk write')), 5);
      const r3 = await registry.executeTool('pre_mutation_coop_abort', {}, {
        ...baseCtx,
        abortSignal: ac3.signal,
      });
      assert.equal(r3.outcomeStatus, 'cancelled_before_execution');
      assert.equal(r3.confirmedCancelled, true);
      assert.equal(r3.sideEffectsPossible, false);

      // Case 4: Cancelled during active mutation -> outcome_unknown / sideEffectsPossible=true
      const ac4 = new AbortController();
      setTimeout(() => ac4.abort(new Error('Stop mid write')), 10);
      const r4 = await registry.executeTool('during_mutation_cancel', {}, {
        ...baseCtx,
        abortSignal: ac4.signal,
      });
      assert.equal(r4.outcomeStatus, 'outcome_unknown');
      assert.equal(r4.confirmedCancelled, false);
      assert.equal(r4.sideEffectsPossible, true);
      assert.equal(r4.mutationStarted, true);

      // Case 5: Mutating timeout after mutationStarted (before commit) -> outcome_unknown
      const r5 = await registry.executeTool(
        'during_mutation_cancel',
        {},
        { ...baseCtx, timeoutOverrideMs: 15 }
      );
      assert.equal(r5.outcomeStatus, 'outcome_unknown');
      assert.equal(r5.sideEffectsPossible, true);
      assert.equal(r5.mutationStarted, true);
      assert.equal(r5.mutationCommitted, false);

      // Case 6: Mutating timeout after mutationCommitted -> outcome_unknown with mutationCommitted=true
      const r6 = await registry.executeTool('timeout_after_commit', {}, baseCtx);
      assert.equal(r6.outcomeStatus, 'outcome_unknown');
      assert.equal(r6.sideEffectsPossible, true);
      assert.equal(r6.mutationStarted, true);
      assert.equal(r6.mutationCommitted, true);

      // Case 7a & 7b: Uncooperative tools ignoring abortSignal hit hard timeout & late rejection causes zero unhandledRejections
      const r7a = await registry.executeTool('uncoop_readonly_reject_late', {}, baseCtx);
      assert.equal(r7a.outcomeStatus, 'failed');
      assert.equal(r7a.errorType, 'timeout');
      assert.equal(r7a.confirmedCancelled, false);
      assert.equal(r7a.sideEffectsPossible, false);

      const r7b = await registry.executeTool('uncoop_mutating_reject_late', {}, baseCtx);
      assert.equal(r7b.outcomeStatus, 'outcome_unknown');
      assert.equal(r7b.confirmedCancelled, false);
      assert.equal(r7b.sideEffectsPossible, true);

      // Wait long enough for late rejections in Case 7a/7b to settle
      await new Promise((r) => setTimeout(r, 180));
      assert.equal(unhandledRejection, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    h.cleanup();
  }
});

test('Phase 2.23 (Regression - Bug 1): Exact unredacted arguments survive approval & restart, avoid hash/history corruption, redact APIs/logs, and fail closed on corrupt JSON', async () => {
  const h = createTempHarness();
  try {
    const secretSk = 'sk-regressionTestSecret1234567890abcdef';
    const secretAiza = 'AIzaSyRegressionDummyKey1234567890abcd';
    const exactContent = `export const cfg = {\n  a: "${secretSk}",\n  b: "${secretAiza}",\n};\n`;
    const editedContent = `export const cfg = {\n  a: "${secretSk}",\n  b: "${secretAiza}",\n  c: true,\n};\n`;

    // Part A: Approval pause + restart + API/log redaction + model history + edit_file
    const token = 'bug1-regression-token';
    const authManager = new ApiAuthManager(token);
    const workspacePolicy = new WorkspacePolicy([h.tempRoot]);

    const sessA = h.sessionService.createSession(
      h.project.id,
      'Bug 1 Regression',
      'gemini',
      'gemini-test',
      'sess-bug1',
      'approval_required'
    );
    const taskA = h.taskStore.createTask({
      sessionId: sessA.id,
      goal: 'Create and edit src/config_tokens.ts preserving exact tokens',
      permissionMode: 'approval_required',
    });

    const provider1 = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file', 'edit_file']) } },
      {
        response: {
          content: 'Writing src/config_tokens.ts',
          toolCalls: [
            {
              id: 'b1-write',
              name: 'write_file',
              arguments: { path: 'src/config_tokens.ts', content: exactContent },
            },
          ],
        },
      },
    ]);

    const orch1 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => provider1,
    });

    const paused = await orch1.startTask(taskA.id);
    assert.equal(paused.state, 'awaiting_approval');
    const pendingAppr = h.approvalManager.getPendingApprovalsForTask(taskA.id)[0];

    // Check API redaction before approval
    // One instance for all resumes, so the scripted turns advance instead of restarting.
    const apiProvider = new ScriptedProvider('gemini', [
          {
            response: {
              content: 'Reading src/config_tokens.ts back',
              toolCalls: [{ id: 'b1-read', name: 'read_file', arguments: { path: 'src/config_tokens.ts' } }],
            },
          },
          {
            check(req) {
              // Model history from read_file must NOT be corrupted with [REDACTED_API_KEY]
              const toolMsg = [...req.messages].reverse().find((m) => m.role === 'tool');
              assert.ok(toolMsg && toolMsg.role === 'tool');
              assert.equal(
                toolMsg.toolResults[0].result.includes(secretSk),
                true,
                'Model history must receive exact unredacted read_file result'
              );
              assert.equal(
                toolMsg.toolResults[0].result.includes('[REDACTED'),
                false,
                'Model history must not replace file tokens with [REDACTED...]'
              );
            },
            response: {
              content: 'Editing src/config_tokens.ts using exact unredacted text',
              toolCalls: [
                {
                  id: 'b1-edit',
                  name: 'edit_file',
                  arguments: {
                    path: 'src/config_tokens.ts',
                    oldText: `  b: "${secretAiza}",\n};`,
                    newText: `  b: "${secretAiza}",\n  c: true,\n};`,
                  },
                },
              ],
            },
          },
          {
            response: {
              content: 'Reading edited file',
              toolCalls: [{ id: 'b1-read-2', name: 'read_file', arguments: { path: 'src/config_tokens.ts' } }],
            },
          },
          { response: { content: 'Done preserving tokens.' } },
    ]);
    const { app } = createApiApp({
      database: h.db,
      authManager,
      workspacePolicy,
      providerResolver: () => apiProvider,
    });

    await withHttpServer(app, async (baseUrl) => {
      const taskApiBefore = await apiJson(baseUrl, `/api/tasks/${taskA.id}`, token);
      assert.equal(taskApiBefore.status, 200);
      const taskApiBeforeText = JSON.stringify(taskApiBefore.data);
      assert.equal(taskApiBeforeText.includes(secretSk), false, 'HTTP API must redact sk token');
      assert.equal(taskApiBeforeText.includes(secretAiza), false, 'HTTP API must redact AIza token');
      assert.equal('raw_tool_arguments' in taskApiBefore.data.pendingApprovals[0], false);

      const approveRes = await apiJson(baseUrl, `/api/approvals/${pendingAppr.id}/approve`, token, {
        method: 'POST',
        body: { sessionId: sessA.id },
      });
      assert.equal(approveRes.status, 200);
      assert.equal(JSON.stringify(approveRes.data).includes(secretSk), false);
      assert.equal(JSON.stringify(approveRes.data).includes(secretAiza), false);

      // Resume after fresh HTTP router / store instantiation
      const resume1 = await apiJson(baseUrl, `/api/tasks/${taskA.id}/resume`, token, { method: 'POST', body: {} });
      assert.equal(resume1.status, 200);
      assert.equal(resume1.data.task.state, 'awaiting_approval');

      // Disk file from approved write_file MUST have exact unredacted content!
      const diskAfterWrite = fs.readFileSync(path.join(h.workspace, 'src', 'config_tokens.ts'), 'utf8');
      assert.equal(diskAfterWrite, exactContent, 'Approved write_file must write exact unredacted content');

      // Approve edit_file and resume to completion
      const editAppr = resume1.data.pendingApprovals[0];
      await apiJson(baseUrl, `/api/approvals/${editAppr.id}/approve`, token, {
        method: 'POST',
        body: { sessionId: sessA.id },
      });
      const resume2 = await apiJson(baseUrl, `/api/tasks/${taskA.id}/resume`, token, { method: 'POST', body: {} });
      assert.equal(resume2.status, 200);
      assert.equal(resume2.data.task.state, 'completed');
      assert.equal(fs.readFileSync(path.join(h.workspace, 'src', 'config_tokens.ts'), 'utf8'), editedContent);

      // Audit logs, tools, history, and sessions APIs must stay redacted
      const toolsApi = await apiJson(baseUrl, `/api/tasks/${taskA.id}/tools`, token);
      assert.equal(JSON.stringify(toolsApi.data).includes(secretSk), false);
      assert.equal(JSON.stringify(toolsApi.data).includes(secretAiza), false);
      const histApi = await apiJson(baseUrl, `/api/tasks/${taskA.id}/history`, token);
      assert.equal(JSON.stringify(histApi.data).includes(secretSk), false);
      const sessApi = await apiJson(baseUrl, `/api/sessions/${sessA.id}`, token);
      assert.equal(JSON.stringify(sessApi.data).includes(secretSk), false);
    });

    // Part B: Crash reconciliation hashing uses unredacted content (not [REDACTED_...])
    const sessHash = h.sessionService.createSession(
      h.project.id,
      'Bug 1 Hash Recon',
      'gemini',
      'gemini-test',
      'sess-bug1-hash',
      'autonomous_editing'
    );
    const taskHash = h.taskStore.createTask({ sessionId: sessHash.id, goal: 'Reconcile secret file hash' });
    h.taskStore.transitionTaskState(taskHash.id, 'planning', 'plan');
    h.taskStore.transitionTaskState(taskHash.id, 'executing', 'exec');
    fs.writeFileSync(path.join(h.workspace, 'src', 'hash_target.ts'), exactContent, 'utf8');
    const opHashId = h.taskStore.getJournal().createTraceOperation({
      sessionId: sessHash.id,
      taskId: taskHash.id,
      operationType: 'tool_call',
      name: 'write_file',
      inputMetadata: { path: 'src/hash_target.ts', content: exactContent },
      initialStatus: 'running',
    });
    h.taskStore.recordToolExecutionStart({
      operationId: opHashId,
      taskId: taskHash.id,
      sessionId: sessHash.id,
      toolCallId: 'tc-hash-1',
      toolName: 'write_file',
      argumentsJson: JSON.stringify({ path: 'src/hash_target.ts', content: exactContent }),
      status: 'running',
    });
    h.taskStore.recoverInterruptedTasks(sessHash.id);
    const diagHash = orch1.inspectUnknownOperation(opHashId);
    assert.equal(
      diagHash.classification,
      'confirmed_success',
      'Reconciliation hash must match unredacted disk content instead of hashing [REDACTED_...]'
    );

    // Part C: Fail closed when stored approval arguments are corrupted JSON (must NOT fall back to {})
    const sessCorrupt = h.sessionService.createSession(
      h.project.id,
      'Bug 1 Corrupt JSON',
      'gemini',
      'gemini-test',
      'sess-bug1-corrupt',
      'approval_required'
    );
    const taskCorrupt = h.taskStore.createTask({
      sessionId: sessCorrupt.id,
      goal: 'Fail closed on corrupt stored args',
      permissionMode: 'approval_required',
    });
    let toolCalledWithCorruptArgs = false;
    const corruptRegistry = createDefaultToolRegistry();
    const origWrite = corruptRegistry.get('write_file')!;
    const spyRegistry = new ToolRegistry();
    for (const tool of corruptRegistry.listTools()) {
      if (tool.name === 'write_file') {
        spyRegistry.register({
          ...origWrite,
          execute: async (args, ctx) => {
            toolCalledWithCorruptArgs = true;
            return origWrite.execute(args, ctx);
          },
        });
      } else {
        spyRegistry.register(tool);
      }
    }
    const corruptProvider = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file']) } },
      {
        response: {
          content: 'Propose write',
          toolCalls: [{ id: 'tc-corrupt', name: 'write_file', arguments: { path: 'src/corrupt.ts', content: 'ok' } }],
        },
      },
      { response: { content: 'Should never continue as if {} ran' } },
    ]);
    const corruptOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: spyRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => corruptProvider,
    });
    await corruptOrch.startTask(taskCorrupt.id);
    const corruptAppr = h.approvalManager.getPendingApprovalsForTask(taskCorrupt.id)[0];
    h.approvalManager.decideApproval({ approvalId: corruptAppr.id, decision: 'approved', sessionId: sessCorrupt.id });

    // Corrupt stored arguments directly in SQLite
    const cols = (h.db.pragma('table_info(approval_requests)') as Array<{ name: string }>).map((c) => c.name);
    if (cols.includes('raw_tool_arguments')) {
      h.db.prepare(`UPDATE approval_requests SET raw_tool_arguments = '{not-json', tool_arguments = '{not-json' WHERE id = ?`).run(corruptAppr.id);
    } else {
      h.db.prepare(`UPDATE approval_requests SET tool_arguments = '{not-json' WHERE id = ?`).run(corruptAppr.id);
    }

    const corruptResult = await corruptOrch.resumeTask(taskCorrupt.id);
    assert.equal(toolCalledWithCorruptArgs, false, 'Tool must never execute with {} fallback on corrupt JSON');
    assert.equal(corruptResult.state, 'failed', 'Corrupt stored arguments must fail closed');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.24 (Regression - Bug 2): Multi-call turn persists and processes every call in order across multiple approvals, limits, and restarts', async () => {
  const h = createTempHarness();
  try {
    // Part A: 1 turn emits [read_file, write_file(A), write_file(B), read_file(B)] across 2 approvals + restarts
    const sessA = h.sessionService.createSession(
      h.project.id,
      'Bug 2 Multi-Call Approvals',
      'gemini',
      'gemini-test',
      'sess-bug2-a',
      'approval_required'
    );
    const taskA = h.taskStore.createTask({
      sessionId: sessA.id,
      goal: 'Execute all 4 calls from a single turn across two approval pauses',
      permissionMode: 'approval_required',
    });

    const pStart = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['read_file', 'write_file']) } },
      {
        response: {
          content: 'Running 4-call batch in one turn',
          toolCalls: [
            { id: 'mc-0', name: 'read_file', arguments: { path: 'README.md' } },
            { id: 'mc-1', name: 'write_file', arguments: { path: 'src/mc_a.ts', content: 'export const a = 1;\n' } },
            { id: 'mc-2', name: 'write_file', arguments: { path: 'src/mc_b.ts', content: 'export const b = 2;\n' } },
            { id: 'mc-3', name: 'read_file', arguments: { path: 'src/mc_b.ts' } },
          ],
        },
      },
    ]);

    const orch1 = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => pStart,
    });

    const pause1 = await orch1.startTask(taskA.id);
    assert.equal(pause1.state, 'awaiting_approval');
    const appr1 = h.approvalManager.getPendingApprovalsForTask(taskA.id);
    assert.equal(appr1.length, 1);
    assert.equal(appr1[0].tool_call_id, 'mc-1');

    // Approve first write and simulate process restart with fresh stores
    h.approvalManager.decideApproval({ approvalId: appr1[0].id, decision: 'approved', sessionId: sessA.id });

    const restartedTaskStore = new TaskStore(h.db);
    const restartedApprovalMgr = new ApprovalManager(restartedTaskStore);
    const restartedContext = new ContextManager(restartedTaskStore);
    const restartedPlanning = new PlanningService(restartedTaskStore, h.toolRegistry);

    const pResume1 = new ScriptedProvider('gemini', []); // MUST NOT issue any model request before mc-2 & mc-3 run!
    const orch2 = new AgentOrchestrator({
      taskStore: restartedTaskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: restartedApprovalMgr,
      contextManager: restartedContext,
      planningService: restartedPlanning,
      sessionService: h.sessionService,
      providerResolver: () => pResume1,
    });

    const pause2 = await orch2.resumeTask(taskA.id);
    assert.equal(
      pause2.state,
      'awaiting_approval',
      'Second write_file (mc-2) from same turn must be queued and pause for approval'
    );
    assert.equal(fs.readFileSync(path.join(h.workspace, 'src', 'mc_a.ts'), 'utf8'), 'export const a = 1;\n');
    const appr2 = restartedApprovalMgr.getPendingApprovalsForTask(taskA.id);
    assert.equal(appr2.length, 1);
    assert.equal(appr2[0].tool_call_id, 'mc-2');

    // Approve second write, restart again -> mc-2 runs, mc-3 runs, ALL 4 results sent in exact order!
    restartedApprovalMgr.decideApproval({ approvalId: appr2[0].id, decision: 'approved', sessionId: sessA.id });

    const pResume2 = new ScriptedProvider('gemini', [
      {
        check(req) {
          const toolMsgs = req.messages.filter((m) => m.role === 'tool');
          const orderedIds = toolMsgs.flatMap((m) => m.toolResults.map((tr) => tr.callId));
          assert.deepEqual(
            orderedIds,
            ['mc-0', 'mc-1', 'mc-2', 'mc-3'],
            'Every function_call must receive 1 result in exact original order before next model request'
          );
        },
        response: { content: 'All 4 calls completed and verified in order.' },
      },
    ]);

    const orch3 = new AgentOrchestrator({
      taskStore: new TaskStore(h.db),
      toolRegistry: h.toolRegistry,
      approvalManager: new ApprovalManager(new TaskStore(h.db)),
      contextManager: new ContextManager(new TaskStore(h.db)),
      planningService: new PlanningService(new TaskStore(h.db), h.toolRegistry),
      sessionService: h.sessionService,
      providerResolver: () => pResume2,
    });

    const finalA = await orch3.resumeTask(taskA.id);
    assert.equal(finalA.state, 'completed_with_warnings');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'src', 'mc_b.ts'), 'utf8'), 'export const b = 2;\n');

    // Part B: Tool limit interruption mid-batch preserves remaining call and resumes cleanly
    const sessB = h.sessionService.createSession(
      h.project.id,
      'Bug 2 Limit Mid-Batch',
      'gemini',
      'gemini-test',
      'sess-bug2-b',
      'autonomous_editing'
    );
    const taskB = h.taskStore.createTask({
      sessionId: sessB.id,
      goal: 'Handle tool call limit mid-batch without dropping tc1',
      permissionMode: 'autonomous_editing',
      limits: { maxToolCalls: 1 },
    });

    const pLimit = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['read_file', 'write_file']) } },
      {
        response: {
          content: 'Two tool calls with limit 1',
          toolCalls: [
            { id: 'lim-0', name: 'read_file', arguments: { path: 'README.md' } },
            { id: 'lim-1', name: 'write_file', arguments: { path: 'src/lim_b.ts', content: 'export const ok = 1;\n' } },
          ],
        },
      },
      {
        check(req) {
          const toolMsgs = req.messages.filter((m) => m.role === 'tool');
          const orderedIds = toolMsgs.flatMap((m) => m.toolResults.map((tr) => tr.callId));
          assert.deepEqual(orderedIds, ['lim-0', 'lim-1']);
        },
        response: { content: 'Completed after resuming remaining queued call.' },
      },
    ]);

    const orchB = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => pLimit,
    });

    const pausedLimit = await orchB.startTask(taskB.id);
    assert.equal(pausedLimit.state, 'partially_completed');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'lim_b.ts')), false);

    // Raise tool limit and resume -> queued lim-1 must run without issuing an extra model turn first!
    h.db.prepare(`UPDATE agent_tasks SET max_tool_calls = 5 WHERE id = ?`).run(taskB.id);
    const resumedLimit = await orchB.resumeTask(taskB.id);
    assert.equal(resumedLimit.state, 'completed_with_warnings');
    assert.equal(fs.readFileSync(path.join(h.workspace, 'src', 'lim_b.ts'), 'utf8'), 'export const ok = 1;\n');
  } finally {
    h.cleanup();
  }
});

test('Phase 2.25 (Regression - Bug 3): Gemini store=false replays raw steps verbatim across approvals, compaction, and provider switching', async () => {
  const h = createTempHarness();
  try {
    const rawTurn1Steps = [
      { type: 'thought', content: 'Hidden chain step 1', signature: 'sig-thought-1', opaqueMeta: { k: 1 } },
      { type: 'model_output', content: [{ type: 'text', text: 'Proposing gem_file.ts' }], customOutputTag: 'keep-out' },
      {
        type: 'function_call',
        id: 'gem-raw-1',
        name: 'write_file',
        arguments: { path: 'src/gem_file.ts', content: 'export const gem = true;\n' },
        signature: 'sig-call-1',
      },
    ];

    const capturedInputs: any[] = [];
    let gemCallIndex = 0;

    const strictGemini = new GeminiProvider({
      apiKey: 'fake-gemini-key-bug3',
      clientFactory: () => ({
        interactions: {
          async create(params: any) {
            assert.equal(params.store, false, 'Interactions API must use store=false');
            const sys = String(params.system_instruction || '');
            if (Array.isArray(params.tools) && params.tools.length === 1 && params.tools[0].name === 'list_directory') {
              return { steps: [{ type: 'function_call', id: 'probe', name: 'list_directory', arguments: { path: '.' } }] };
            }
            if (sys.includes('planning module')) {
              return { output_text: validPlanJson(['write_file']), steps: [] };
            }
            capturedInputs.push(structuredClone(params.input));
            gemCallIndex++;
            if (gemCallIndex === 1) {
              return {
                output_text: 'Proposing gem_file.ts',
                steps: structuredClone(rawTurn1Steps),
                usage: { total_tokens: 40 },
              };
            }
            if (gemCallIndex === 2) {
              // Strictly assert EVERY returned step from Turn 1 was replayed verbatim!
              assert.equal(Array.isArray(params.input), true);
              const inputSteps: any[] = params.input;
              const startIdx = inputSteps.findIndex((s) => s?.signature === 'sig-thought-1');
              assert.notEqual(startIdx, -1, 'Original thought step with content and opaqueMeta must be replayed');
              assert.deepEqual(inputSteps.slice(startIdx, startIdx + 3), rawTurn1Steps);
              return {
                output_text: 'Completed after verbatim step replay.',
                steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Completed after verbatim step replay.' }] }],
                usage: { total_tokens: 20 },
              };
            }
            // Turn after Ollama switch
            const inputSteps3: any[] = params.input;
            const preservedThought = inputSteps3.find((s) => s?.signature === 'sig-thought-1');
            assert.deepEqual(preservedThought, rawTurn1Steps[0], 'Gemini raw thought step must still survive provider switch');
            return {
              output_text: 'Gemini continued seamlessly after Ollama turn.',
              steps: [],
              usage: { total_tokens: 15 },
            };
          },
        },
      }),
    });

    const sess = h.sessionService.createSession(
      h.project.id,
      'Bug 3 Raw Steps',
      'gemini',
      'gemini-test',
      'sess-bug3',
      'approval_required'
    );
    // Add prior user + assistant turn to ensure ContextManager handles compaction/non-compaction with rawSteps intact
    const task = h.taskStore.createTask({
      sessionId: sess.id,
      goal: 'Create src/gem_file.ts preserving Gemini steps',
      permissionMode: 'approval_required',
      limits: { maxContextTokens: 4000 },
    });

    const orch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => strictGemini,
    });

    const paused = await orch.startTask(task.id);
    assert.equal(paused.state, 'awaiting_approval');
    const appr = h.approvalManager.getPendingApprovalsForTask(task.id)[0];
    h.approvalManager.decideApproval({ approvalId: appr.id, decision: 'approved', sessionId: sess.id });

    // Resume via fresh DB-backed services to prove rawSteps survived SQLite persistence
    const restartedOrch = new AgentOrchestrator({
      taskStore: new TaskStore(h.db),
      toolRegistry: h.toolRegistry,
      approvalManager: new ApprovalManager(new TaskStore(h.db)),
      contextManager: new ContextManager(new TaskStore(h.db)),
      planningService: new PlanningService(new TaskStore(h.db), h.toolRegistry),
      sessionService: new SessionService(h.db),
      providerResolver: () => strictGemini,
    });
    const done = await restartedOrch.resumeTask(task.id);
    assert.equal(done.state, 'completed_with_warnings');

    // Also test provider switch: gemini -> ollama -> gemini in same session
    await withHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: { role: 'assistant', content: 'Ollama response mid-session' } }));
      });
    }, async (ollamaUrl) => {
      const ollama = new OllamaProvider({ endpoint: ollamaUrl });
      h.sessionService.switchSessionProvider(sess.id, 'ollama', 'qwen2.5-coder');
      const olRes = await h.sessionService.sendSessionMessage(sess.id, 'Switch to Ollama', ollama);
      assert.equal(olRes.content, 'Ollama response mid-session');

      h.sessionService.switchSessionProvider(sess.id, 'gemini', 'gemini-test');
      const gemRes2 = await h.sessionService.sendSessionMessage(sess.id, 'Switch back to Gemini', strictGemini);
      assert.equal(gemRes2.content, 'Gemini continued seamlessly after Ollama turn.');
    });
  } finally {
    h.cleanup();
  }
});

test('Phase 2.26 (Regression - Bug 4): ContextManager compaction never splits assistant toolCalls from matching tool results', () => {
  const h = createTempHarness();
  try {
    const sess = h.sessionService.createSession(
      h.project.id,
      'Bug 4 Pairing',
      'gemini',
      'gemini-test',
      'sess-bug4',
      'autonomous_editing'
    );
    const task = h.taskStore.createTask({
      sessionId: sess.id,
      goal: 'Keep call and result pairs atomic during compaction',
      limits: { maxContextTokens: 480 },
    });

    h.sessionService.saveUserMessage(sess.id, task.goal);
    // Turn 1
    h.sessionService.saveAssistantMessage(sess.id, 'Turn 1 call', [
      { id: 'pair-1', name: 'list_directory', arguments: { path: '.' } },
    ]);
    h.sessionService.saveToolResults(sess.id, [
      { callId: 'pair-1', name: 'list_directory', result: 'x'.repeat(1200) },
    ]);
    // Turn 2: sits right across messages.length - 4 boundary (indices 3 and 4 of 8 total messages!)
    h.sessionService.saveAssistantMessage(sess.id, 'Turn 2 call at boundary ' + 'a'.repeat(1200), [
      { id: 'pair-2', name: 'read_file', arguments: { path: 'src/a.ts' } },
    ]);
    h.sessionService.saveToolResults(sess.id, [
      { callId: 'pair-2', name: 'read_file', result: 'b'.repeat(280) },
    ]);
    // Turn 3
    h.sessionService.saveAssistantMessage(sess.id, 'Turn 3 call', [
      { id: 'pair-3', name: 'read_file', arguments: { path: 'src/b.ts' } },
    ]);
    h.sessionService.saveToolResults(sess.id, [
      { callId: 'pair-3', name: 'read_file', result: 'c'.repeat(280) },
    ]);
    h.sessionService.saveUserMessage(sess.id, 'Continue');

    const built = h.contextManager.buildContext({
      task,
      iteration: 4,
      projectInfoSummary: 'Sample workspace',
      rawMessages: h.sessionService.getSessionMessages(sess.id),
      persistSnapshot: false,
    });

    assert.equal(built.compacted, true);

    const declaredCallIds = new Set<string>();
    const answeredCallIds = new Set<string>();
    for (const m of built.messages) {
      if (m.role === 'assistant' && m.toolCalls) {
        for (const tc of m.toolCalls) declaredCallIds.add(tc.id);
      } else if (m.role === 'tool') {
        for (const tr of m.toolResults) answeredCallIds.add(tr.callId);
      }
    }

    for (const callId of answeredCallIds) {
      assert.equal(
        declaredCallIds.has(callId),
        true,
        `Orphan tool result '${callId}' retained without its matching assistant toolCall`
      );
    }
    for (const callId of declaredCallIds) {
      assert.equal(
        answeredCallIds.has(callId),
        true,
        `Resolved assistant toolCall '${callId}' retained without its matching tool result`
      );
    }
  } finally {
    h.cleanup();
  }
});

test('Phase 2.27 (Regression - Bug 5): validateExecutionOutcome allows plain no-tool questions and blocks completion when requested write is rejected or denied', async () => {
  const h = createTempHarness();
  try {
    // Part A: Plain question requiring NO tools succeeds
    const qaSess = h.sessionService.createSession(
      h.project.id,
      'Bug 5 Plain Question',
      'gemini',
      'gemini-test',
      'sess-bug5-qa',
      'read_only'
    );
    const qaTask = h.taskStore.createTask({
      sessionId: qaSess.id,
      goal: 'What is dependency injection and why is it useful?',
      permissionMode: 'read_only',
    });
    const qaPlan = JSON.stringify({
      intendedOutcome: 'Answer the conceptual question clearly without modifying or reading workspace files.',
      relevantFiles: [],
      risks: [],
      requiredTools: [],
      steps: [
        {
          id: 'step-answer',
          title: 'Answer question',
          description: 'Provide a clear conceptual explanation.',
          dependencies: [],
          expectedOutput: 'Concise conceptual explanation of dependency injection.',
          acceptanceCriteria: 'Non-empty explanation directly addressing the user question.',
          relatedFiles: [],
        },
      ],
    });
    const qaProvider = new ScriptedProvider('gemini', [
      { response: { content: qaPlan } },
      { response: { content: 'Dependency injection supplies collaborators externally rather than hard-coding them, improving testability and modularity.' } },
    ]);
    const qaOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => qaProvider,
    });
    const qaFinal = await qaOrch.startTask(qaTask.id);
    assert.equal(qaFinal.state, 'completed', `Plain no-tool question should complete, got ${qaFinal.state}: ${qaFinal.last_error}`);

    // Part B: Requested write rejected by operator -> even if model calls read_file and claims success, must NOT complete or mark plan steps completed
    const rejSess = h.sessionService.createSession(
      h.project.id,
      'Bug 5 Rejected Write',
      'gemini',
      'gemini-test',
      'sess-bug5-rej',
      'approval_required'
    );
    const rejTask = h.taskStore.createTask({
      sessionId: rejSess.id,
      goal: 'Create src/requested_output.ts with export const ready = true;',
      permissionMode: 'approval_required',
      limits: { maxIterations: 3 },
    });
    const rejPlan = JSON.stringify({
      intendedOutcome: 'Create src/requested_output.ts.',
      relevantFiles: ['src/requested_output.ts'],
      risks: [],
      requiredTools: ['list_directory', 'write_file'],
      steps: [
        {
          id: 'step-1',
          title: 'Inspect directory',
          description: 'List workspace files.',
          dependencies: [],
          expectedOutput: 'Directory listing.',
          acceptanceCriteria: 'Workspace listed.',
          relatedFiles: [],
        },
        {
          id: 'step-2',
          title: 'Create src/requested_output.ts',
          description: 'Write src/requested_output.ts.',
          dependencies: ['step-1'],
          expectedOutput: 'src/requested_output.ts created on disk.',
          acceptanceCriteria: 'src/requested_output.ts exists with ready = true.',
          relatedFiles: ['src/requested_output.ts'],
        },
      ],
    });
    const rejProvider = new ScriptedProvider('gemini', [
      { response: { content: rejPlan } },
      { response: { content: 'Listing dir', toolCalls: [{ id: 'r1', name: 'list_directory', arguments: { path: '.' } }] } },
      {
        response: {
          content: 'Creating src/requested_output.ts',
          toolCalls: [{ id: 'r2', name: 'write_file', arguments: { path: 'src/requested_output.ts', content: 'export const ready = true;\n' } }],
        },
      },
      { response: { content: 'Task completed successfully! Created src/requested_output.ts.' } },
    ]);
    const rejOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => rejProvider,
    });
    const rejPaused = await rejOrch.startTask(rejTask.id);
    assert.equal(rejPaused.state, 'awaiting_approval');
    const rejAppr = h.approvalManager.getPendingApprovalsForTask(rejTask.id)[0];
    h.approvalManager.decideApproval({ approvalId: rejAppr.id, decision: 'rejected', sessionId: rejSess.id });
    const rejFinal = await rejOrch.resumeTask(rejTask.id);
    assert.equal(
      rejFinal.state === 'completed' || rejFinal.state === 'completed_with_warnings',
      false,
      `Task whose requested write was rejected must NOT be reported as ${rejFinal.state}`
    );
    const rejPlanAfter = h.taskStore.getPlanByTask(rejTask.id)!;
    const writeStep = rejPlanAfter.items.find((it) => it.title.includes('Create src/requested_output.ts'))!;
    assert.notEqual(writeStep.status, 'completed', 'Rejected write plan step must NOT be marked completed');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'requested_output.ts')), false);

    // Part C: Requested write denied by read_only policy -> even if read_file succeeded and model claims done, must NOT complete or mark write step completed
    const denySess = h.sessionService.createSession(
      h.project.id,
      'Bug 5 Denied Write',
      'gemini',
      'gemini-test',
      'sess-bug5-deny',
      'read_only'
    );
    const denyTask = h.taskStore.createTask({
      sessionId: denySess.id,
      goal: 'Write src/denied_output.ts to the workspace',
      permissionMode: 'read_only',
      limits: { maxIterations: 3 },
    });
    const denyPlan = JSON.stringify({
      intendedOutcome: 'Attempt to create src/denied_output.ts.',
      relevantFiles: ['src/denied_output.ts'],
      risks: ['Permission mode is read_only'],
      requiredTools: ['read_file'],
      steps: [
        {
          id: 'step-1',
          title: 'Write src/denied_output.ts',
          description: 'Create src/denied_output.ts on disk.',
          dependencies: [],
          expectedOutput: 'src/denied_output.ts written.',
          acceptanceCriteria: 'File exists on disk.',
          relatedFiles: ['src/denied_output.ts'],
        },
      ],
    });
    const denyProvider = new ScriptedProvider('gemini', [
      { response: { content: denyPlan } },
      {
        response: {
          content: 'Trying write and read',
          toolCalls: [
            { id: 'd1', name: 'read_file', arguments: { path: 'README.md' } },
            { id: 'd2', name: 'write_file', arguments: { path: 'src/denied_output.ts', content: 'export const x = 1;\n' } },
          ],
        },
      },
      { response: { content: 'Everything completed cleanly and src/denied_output.ts is ready.' } },
    ]);
    const denyOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => denyProvider,
    });
    const denyFinal = await denyOrch.startTask(denyTask.id);
    assert.equal(
      denyFinal.state === 'completed' || denyFinal.state === 'completed_with_warnings',
      false,
      `Task whose requested write was denied must NOT be reported as ${denyFinal.state}`
    );
    const denyPlanAfter = h.taskStore.getPlanByTask(denyTask.id)!;
    assert.equal(
      denyPlanAfter.items.every((it) => it.status !== 'completed'),
      true,
      'Denied write plan step must NOT be marked completed'
    );
  } finally {
    h.cleanup();
  }
});

test('Phase 2.28 (Regression): Already-claimed approval with no recorded result pauses for review and never writes again', async () => {
  const h = createTempHarness();
  try {
    // Part A: Approval has execution_operation_id claimed, with no tool_executions row / no recorded result
    let writeCountA = 0;
    const baseRegistryA = createDefaultToolRegistry();
    const origWriteA = baseRegistryA.get('write_file')!;
    const spyRegistryA = new ToolRegistry();
    for (const tool of baseRegistryA.listTools()) {
      if (tool.name === 'write_file') {
        spyRegistryA.register({
          ...origWriteA,
          execute: async (args, ctx) => {
            writeCountA++;
            return origWriteA.execute(args, ctx);
          },
        });
      } else {
        spyRegistryA.register(tool);
      }
    }

    const sessA = h.sessionService.createSession(
      h.project.id,
      'Already Claimed No Result A',
      'gemini',
      'gemini-test',
      'sess-claimed-no-result-a',
      'approval_required'
    );
    const taskA = h.taskStore.createTask({
      sessionId: sessA.id,
      goal: 'Create src/already_claimed_a.ts with approval',
      permissionMode: 'approval_required',
    });

    const providerA = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file']) } },
      {
        response: {
          content: 'Proposing src/already_claimed_a.ts',
          toolCalls: [
            {
              id: 'tc-claimed-a',
              name: 'write_file',
              arguments: { path: 'src/already_claimed_a.ts', content: 'export const written = true;\n' },
            },
          ],
        },
      },
      { response: { content: 'Should never be reached without recorded result.' } },
    ]);

    const orchA = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: spyRegistryA,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => providerA,
    });

    const pausedA = await orchA.startTask(taskA.id);
    assert.equal(pausedA.state, 'awaiting_approval');
    assert.equal(writeCountA, 0);

    const apprA = h.approvalManager.getPendingApprovalsForTask(taskA.id)[0];
    h.approvalManager.decideApproval({
      approvalId: apprA.id,
      decision: 'approved',
      sessionId: sessA.id,
    });

    // Claim the approval against a journal op without recording any tool_executions result
    const opAId = h.taskStore.getJournal().createTraceOperation({
      sessionId: sessA.id,
      taskId: taskA.id,
      operationType: 'tool_call',
      name: 'write_file',
      inputMetadata: { lifecycle: 'approved_for_execution', approvalId: apprA.id },
      initialStatus: 'running',
    });
    h.taskStore.getJournal().updateStatus(opAId, 'succeeded', { ok: true });
    const claimedA = h.approvalManager.claimApprovedExecution(apprA.id, opAId);
    assert.equal(claimedA, true);
    assert.equal(h.taskStore.getToolExecutionsForTask(taskA.id).length, 0);

    const resumedA1 = await orchA.resumeTask(taskA.id);
    assert.equal(resumedA1.state, 'paused_recovery');
    assert.equal(writeCountA, 0, 'Already-claimed approval must never execute write_file');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'already_claimed_a.ts')), false);

    const transitionsA = h.taskStore.getTransitionsForTask(taskA.id);
    assert.equal(
      transitionsA.some(
        (t) =>
          t.to_state === 'paused_recovery' &&
          /already claimed/i.test(t.reason || '') &&
          /no recorded result/i.test(t.reason || '')
      ),
      true
    );

    // Repeating resume while still missing a recorded result must pause again and never write
    const resumedA2 = await orchA.resumeTask(taskA.id);
    assert.equal(resumedA2.state, 'paused_recovery');
    assert.equal(writeCountA, 0, 'Repeated resume must still never re-execute claimed write_file');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'already_claimed_a.ts')), false);

    // Part B: Approval has execution_operation_id claimed with a non-terminal tool_executions row (no terminal result recorded)
    let writeCountB = 0;
    const baseRegistryB = createDefaultToolRegistry();
    const origWriteB = baseRegistryB.get('write_file')!;
    const spyRegistryB = new ToolRegistry();
    for (const tool of baseRegistryB.listTools()) {
      if (tool.name === 'write_file') {
        spyRegistryB.register({
          ...origWriteB,
          execute: async (args, ctx) => {
            writeCountB++;
            return origWriteB.execute(args, ctx);
          },
        });
      } else {
        spyRegistryB.register(tool);
      }
    }

    const sessB = h.sessionService.createSession(
      h.project.id,
      'Already Claimed No Result B',
      'gemini',
      'gemini-test',
      'sess-claimed-no-result-b',
      'approval_required'
    );
    const taskB = h.taskStore.createTask({
      sessionId: sessB.id,
      goal: 'Create src/already_claimed_b.ts with approval',
      permissionMode: 'approval_required',
    });

    const providerB = new ScriptedProvider('gemini', [
      { response: { content: validPlanJson(['write_file', 'read_file']) } },
      {
        response: {
          content: 'Proposing src/already_claimed_b.ts',
          toolCalls: [
            {
              id: 'tc-claimed-b',
              name: 'write_file',
              arguments: { path: 'src/already_claimed_b.ts', content: 'export const writtenB = true;\n' },
            },
          ],
        },
      },
      { response: { content: 'Should never run without recorded terminal result.' } },
    ]);

    const orchB = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: spyRegistryB,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => providerB,
    });

    const pausedB = await orchB.startTask(taskB.id);
    assert.equal(pausedB.state, 'awaiting_approval');
    assert.equal(writeCountB, 0);

    const apprB = h.approvalManager.getPendingApprovalsForTask(taskB.id)[0];
    h.approvalManager.decideApproval({
      approvalId: apprB.id,
      decision: 'approved',
      sessionId: sessB.id,
    });

    const opBId = h.taskStore.getJournal().createTraceOperation({
      sessionId: sessB.id,
      taskId: taskB.id,
      operationType: 'tool_call',
      name: 'write_file',
      inputMetadata: { lifecycle: 'approved_for_execution', approvalId: apprB.id },
      initialStatus: 'running',
    });
    h.taskStore.getJournal().updateStatus(opBId, 'succeeded', { ok: true });
    assert.equal(h.approvalManager.claimApprovedExecution(apprB.id, opBId), true);
    h.taskStore.recordToolExecutionStart({
      operationId: opBId,
      taskId: taskB.id,
      sessionId: sessB.id,
      toolCallId: apprB.tool_call_id,
      toolName: 'write_file',
      argumentsJson: apprB.tool_arguments,
      approvalId: apprB.id,
      proposalOperationId: apprB.proposal_operation_id,
      status: 'pending',
    });

    const resumedB = await orchB.resumeTask(taskB.id);
    assert.equal(resumedB.state, 'paused_recovery');
    assert.equal(writeCountB, 0, 'Claimed approval with pending/unrecorded result must pause for review and never write');
    assert.equal(fs.existsSync(path.join(h.workspace, 'src', 'already_claimed_b.ts')), false);
  } finally {
    h.cleanup();
  }
});


