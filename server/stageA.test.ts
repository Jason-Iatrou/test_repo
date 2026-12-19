import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createApiApp } from '../server.js';
import { createDatabase } from './db.js';
import {
  GeminiProvider,
  OllamaProvider,
  type ModelProvider,
  type ProviderMessageRequest,
} from './providers.js';
import { FilesystemSandbox } from './sandbox.js';
import {
  ApiAuthManager,
  OllamaEndpointError,
  WorkspacePolicy,
  validateOllamaEndpoint,
} from './security.js';
import { SessionService } from './sessionService.js';
import { ApprovalManager, MAX_PROPOSED_CHANGES_CHARS } from './agent/approvalManager.js';
import { ContextManager } from './agent/contextManager.js';
import { AgentOrchestrator } from './agent/orchestrator.js';
import { PlanningService } from './agent/planningService.js';
import { TaskStore } from './agent/taskStore.js';
import { createDefaultToolRegistry, createUnifiedDiff } from './agent/tools.js';

function createTempHarness() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-stagea-'));
  const workspace = path.join(tempRoot, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Stage A\nLine 2\nLine 3\n', 'utf8');
  const dbPath = path.join(tempRoot, 'stagea.db');
  const db = createDatabase(dbPath);
  const sessionService = new SessionService(db);
  const taskStore = new TaskStore(db);
  const toolRegistry = createDefaultToolRegistry();
  const approvalManager = new ApprovalManager(taskStore);
  const contextManager = new ContextManager(taskStore);
  const planningService = new PlanningService(taskStore, toolRegistry);
  const project = sessionService.createProject('Stage A Project', workspace, 'proj-stagea');
  const sandbox = new FilesystemSandbox(workspace);

  return {
    tempRoot,
    workspace,
    db,
    sessionService,
    taskStore,
    toolRegistry,
    approvalManager,
    contextManager,
    planningService,
    project,
    sandbox,
    cleanup() {
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

async function withHttpServer(
  app: any,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function apiJson(
  baseUrl: string,
  route: string,
  token: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function validPlanJson(requiredTools: string[] = ['read_file']): string {
  return JSON.stringify({
    intendedOutcome: 'Complete Stage A task cleanly',
    relevantFiles: ['README.md'],
    risks: [],
    requiredTools,
    steps: [
      {
        id: 'step-1',
        title: 'Inspect README',
        description: 'Read README.md to verify contents.',
        dependencies: [],
        expectedOutput: 'Contents of README.md',
        acceptanceCriteria: 'README.md successfully read',
        relatedFiles: ['README.md'],
      },
    ],
  });
}

test('Stage A.1: validateOllamaEndpoint blocks SSRF, metadata IPs, DNS rebinding, and redirects', async () => {
  // Default loopback endpoints succeed
  assert.equal(await validateOllamaEndpoint('http://localhost:11434/'), 'http://localhost:11434');
  assert.equal(await validateOllamaEndpoint('http://127.0.0.1:11434'), 'http://127.0.0.1:11434');
  assert.equal(await validateOllamaEndpoint('http://[::1]:11434'), 'http://[::1]:11434');

  // Non-loopback, metadata, private, credentials, query, hash, and non-http schemes must be rejected
  const badUrls: Array<{ url: string; status: number }> = [
    { url: 'http://169.254.169.254/latest/meta-data', status: 403 },
    { url: 'http://10.0.0.5:11434', status: 403 },
    { url: 'http://0.0.0.0:11434', status: 403 },
    { url: 'http://example.com:11434', status: 403 },
    { url: 'file:///etc/passwd', status: 400 },
    { url: 'http://user:pass@localhost:11434', status: 400 },
    { url: 'http://localhost:11434?redirect=http://169.254.169.254', status: 400 },
    { url: 'http://localhost:11434#frag', status: 400 },
    { url: 'not-a-url', status: 400 },
  ];

  for (const item of badUrls) {
    await assert.rejects(
      () => validateOllamaEndpoint(item.url, { allowedHosts: [] }),
      (err: unknown) => err instanceof OllamaEndpointError && err.statusCode === item.status,
      `Expected ${item.url} to fail with ${item.status}`
    );
  }

  // DNS rebinding: localhost resolving to non-loopback or metadata IP must be blocked
  await assert.rejects(
    () =>
      validateOllamaEndpoint('http://localhost:11434', {
        allowedHosts: [],
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    (err: unknown) => err instanceof OllamaEndpointError && err.statusCode === 403
  );
  await assert.rejects(
    () =>
      validateOllamaEndpoint('http://localhost:11434', {
        allowedHosts: [],
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    (err: unknown) => err instanceof OllamaEndpointError && err.statusCode === 403
  );

  // Explicit allowlist works for normal private/LAN IP, while STILL blocking link-local metadata / unspecified
  const allowed = await validateOllamaEndpoint('http://ollama.internal:11434', {
    allowedHosts: ['ollama.internal:11434'],
    lookupFn: async () => [{ address: '10.20.30.40', family: 4 }],
  });
  assert.equal(allowed, 'http://ollama.internal:11434');

  for (const specialIp of ['169.254.169.254', 'fe80::1', '0.0.0.0']) {
    await assert.rejects(
      () =>
        validateOllamaEndpoint('http://ollama.internal:11434', {
          allowedHosts: ['ollama.internal:11434'],
          lookupFn: async () => [{ address: specialIp, family: specialIp.includes(':') ? 6 : 4 }],
        }),
      (err: unknown) => err instanceof OllamaEndpointError && err.statusCode === 403,
      `Allowlisted host resolving to ${specialIp} must still be blocked`
    );
  }

  // OllamaProvider blocks HTTP 302 redirects even when a custom fetch returns one directly
  const redirectProvider = new OllamaProvider({
    endpoint: 'http://127.0.0.1:11434',
    fetchImpl: (async (_url, init) => {
      assert.equal(init?.redirect, 'error');
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data' },
      });
    }) as typeof fetch,
  });
  const redirectConn = await redirectProvider.testConnection();
  assert.equal(redirectConn.success, false);
  assert.match(redirectConn.message, /redirect/i);
  await assert.rejects(() => redirectProvider.listModels(), /redirect/i);
  await assert.rejects(
    () =>
      redirectProvider.sendMessage({
        model: 'qwen2.5-coder:7b',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    /redirect/i
  );
});

test('Stage A.2: Ollama probe keeps payload/validation unchanged and returns rawProbe diagnostics & warnings', async () => {
  let capturedChatBody: any = null;
  const mockOllama = new OllamaProvider({
    endpoint: 'http://127.0.0.1:11434',
    fetchImpl: (async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/show')) {
        return new Response(
          JSON.stringify({
            capabilities: ['completion', 'tools'],
            template: '{{ if .Tools }}tools{{ end }}',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.endsWith('/api/chat')) {
        capturedChatBody = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            done_reason: 'length',
            message: {
              role: 'assistant',
              content: '{"name": "list_directory", "arguments": {"path": "."}}',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  });

  const caps = await mockOllama.probeCapabilities('qwen2.5-coder:7b');
  // Probe request contract remains 100% unchanged
  assert.equal(capturedChatBody.stream, false);
  assert.deepEqual(capturedChatBody.options, { num_predict: 64 });
  assert.equal(
    capturedChatBody.messages[0].content,
    "Call the 'list_directory' tool with path '.' right now."
  );
  assert.equal(capturedChatBody.tools[0].function.name, 'list_directory');

  // Strict pass/fail preserved: JSON-in-content is NOT accepted as structured tool_calls
  assert.equal(caps.advertisedToolSupport, true);
  assert.equal(caps.functionalProbePassed, false);
  assert.equal(caps.supportsTools, false);
  assert.match(caps.warning || '', /advertises tool support.*failed the live tool-calling probe/i);

  // Raw diagnostic output exposed cleanly
  assert.ok(caps.rawProbe);
  assert.equal(caps.rawProbe.provider, 'ollama');
  assert.equal(caps.rawProbe.model, 'qwen2.5-coder:7b');
  assert.equal(caps.rawProbe.httpStatus, 200);
  assert.deepEqual(caps.rawProbe.advertisedCapabilities, ['completion', 'tools']);
  assert.equal(caps.rawProbe.templateHasTools, true);
  assert.equal(caps.rawProbe.doneReason, 'length');
  assert.match(caps.rawProbe.assistantContent || '', /list_directory/);
  assert.equal(caps.rawProbe.toolCalls, null);
  assert.equal(caps.rawProbe.rawResponseTruncated, false);
  assert.match(caps.rawProbe.rawResponseJson || '', /"done_reason": "length"/);
});

test('Stage A.3: GeminiProvider.listModels & probeCapabilities diagnostics redact API key', async () => {
  const secretKey = 'AIzaSyFakeSecretKey1234567890abcdefghij';
  const gemini = new GeminiProvider({
    apiKey: secretKey,
    clientFactory: () => ({
      models: {
        async list() {
          // Simulate @google/genai async-iterable Pager
          return {
            async *[Symbol.asyncIterator]() {
              yield { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent', 'interactions'] };
              yield { name: 'models/gemini-3.5-flash-lite', supportedActions: ['generateContent'] };
              yield { name: 'models/text-embedding-004', supportedActions: ['embedContent'] };
              yield { name: 'models/gemini-embedding-exp', supportedActions: ['embedContent'] };
              yield { name: 'models/imagen-3.0', supportedActions: ['predict'] };
            },
          };
        },
      },
      interactions: {
        async create() {
          return {
            output_text: `Refused with key ${secretKey}`,
            steps: [],
          };
        },
      },
    }),
  });

  const models = await gemini.listModels();
  assert.deepEqual(models, ['gemini-3.5-flash-lite', 'gemini-4-hydrogen']);

  const caps = await gemini.probeCapabilities('gemini-4-hydrogen');
  assert.equal(caps.functionalProbePassed, false);
  assert.ok(caps.warning);
  assert.ok(caps.rawProbe);
  assert.equal(caps.rawProbe.rawResponseJson?.includes(secretKey), false);
  assert.equal(caps.rawProbe.assistantContent?.includes(secretKey), false);
});

test('Stage A.4: Full unified diff and explicit redaction/truncation metadata on approvals', () => {
  const h = createTempHarness();
  try {
    const ctx = {
      projectId: h.project.id,
      sessionId: 'sess-diff',
      taskId: 'task-diff',
      operationId: 'op-diff',
      sandbox: h.sandbox,
      taskStore: h.taskStore,
    };

    // 1. write_file new file produces full unified new-file diff
    const createInspected = h.toolRegistry.validateAndInspect(
      'write_file',
      { path: 'src/hello.ts', content: 'export const x = 1;\nexport const y = 2;\n' },
      ctx
    );
    assert.match(createInspected.actionDescription.proposedChanges || '', /^--- \/dev\/null\n\+\+\+ b\/src\/hello\.ts/m);
    assert.match(createInspected.actionDescription.proposedChanges || '', /\+export const x = 1;/);
    assert.equal(createInspected.actionDescription.diffMetadata?.format, 'new_file');
    assert.equal(createInspected.actionDescription.diffMetadata?.isFullDiff, true);

    // 2. write_file overwrite on >32KB file still computes real unified diff (no silent 32KB limit)
    const bigLines = Array.from({ length: 1200 }, (_, i) => `export const line_${i} = ${i};`).join('\n') + '\n';
    assert.equal(Buffer.byteLength(bigLines, 'utf8') > 32_768, true);
    fs.writeFileSync(path.join(h.workspace, 'src', 'big.ts'), bigLines, 'utf8');
    const updatedBig = bigLines.replace('export const line_500 = 500;', 'export const line_500 = 9999;');
    const bigInspected = h.toolRegistry.validateAndInspect(
      'write_file',
      { path: 'src/big.ts', content: updatedBig },
      ctx
    );
    assert.match(bigInspected.actionDescription.proposedChanges || '', /-export const line_500 = 500;/);
    assert.match(bigInspected.actionDescription.proposedChanges || '', /\+export const line_500 = 9999;/);
    assert.equal(bigInspected.actionDescription.diffMetadata?.isFullDiff, true);
    assert.equal(bigInspected.actionDescription.diffMetadata?.truncated, false);

    // 3. edit_file produces exact unified hunk
    const editInspected = h.toolRegistry.validateAndInspect(
      'edit_file',
      { path: 'README.md', oldText: 'Line 2', newText: 'Line TWO' },
      ctx
    );
    assert.match(editInspected.actionDescription.proposedChanges || '', /@@ -1,3 \+1,3 @@/);
    assert.match(editInspected.actionDescription.proposedChanges || '', /-Line 2\n\+Line TWO/);
    assert.equal(editInspected.actionDescription.diffMetadata?.format, 'unified');
    assert.equal(editInspected.actionDescription.diffMetadata?.isFullDiff, true);

    // 4. edit_file when oldText is missing explicitly marks isFullDiff=false
    const missingEdit = h.toolRegistry.validateAndInspect(
      'edit_file',
      { path: 'README.md', oldText: 'DOES_NOT_EXIST', newText: 'NEW' },
      ctx
    );
    assert.equal(missingEdit.actionDescription.diffMetadata?.isFullDiff, false);
    assert.match(missingEdit.actionDescription.diffMetadata?.reason || '', /not found/i);

    // 5. ApprovalManager flags redaction honestly
    const sess = h.sessionService.createSession(h.project.id, 'Diff Sess', 'gemini', 'gemini-test', 'sess-diff');
    const task = h.taskStore.createTask({ sessionId: sess.id, goal: 'Test diff flags' });
    const secretDiff = createUnifiedDiff('src/secret.ts', '', 'const key = "sk-1234567890abcdefghijklmnop";\n', {
      isNewFile: true,
    });
    const redactedAppr = h.approvalManager.createApprovalRequest({
      sessionId: sess.id,
      taskId: task.id,
      toolCallId: 'tc-redacted',
      toolName: 'write_file',
      targetFile: 'src/secret.ts',
      intendedAction: 'Create secret file',
      reason: 'approval required',
      proposedChanges: secretDiff.diffText,
      diffMetadata: secretDiff.diffMetadata,
      toolArguments: { path: 'src/secret.ts', content: 'const key = "sk-1234567890abcdefghijklmnop";\n' },
    });
    assert.equal(redactedAppr.diffMetadata?.redacted, true);
    assert.equal(redactedAppr.diffMetadata?.isFullDiff, false);
    assert.match(redactedAppr.diffMetadata?.reason || '', /redacted/i);

    // 6. ApprovalManager flags truncation honestly when diff exceeds MAX_PROPOSED_CHANGES_CHARS
    const hugeContent = 'A'.repeat(MAX_PROPOSED_CHANGES_CHARS + 5000);
    const hugeDiff = createUnifiedDiff('src/huge.txt', '', hugeContent, { isNewFile: true });
    const truncatedAppr = h.approvalManager.createApprovalRequest({
      sessionId: sess.id,
      taskId: task.id,
      toolCallId: 'tc-huge',
      toolName: 'write_file',
      targetFile: 'src/huge.txt',
      intendedAction: 'Create huge file',
      reason: 'approval required',
      proposedChanges: hugeDiff.diffText,
      diffMetadata: hugeDiff.diffMetadata,
      toolArguments: { path: 'src/huge.txt', content: hugeContent },
    });
    assert.equal(truncatedAppr.diffMetadata?.truncated, true);
    assert.equal(truncatedAppr.diffMetadata?.isFullDiff, false);
    assert.equal(truncatedAppr.proposed_changes?.length, MAX_PROPOSED_CHANGES_CHARS);
    assert.match(truncatedAppr.diffMetadata?.reason || '', /truncated/i);
  } finally {
    h.cleanup();
  }
});

test('Stage A.5: HTTP endpoints for sessions, provider switching, Gemini/Ollama models, SSRF-safe config, and token usage', async () => {
  const h = createTempHarness();
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'fake-server-gemini-key';
  try {
    const token = 'stage-a-token';
    const authManager = new ApiAuthManager(token);
    const workspacePolicy = new WorkspacePolicy([h.tempRoot]);
    let ollamaFactoryCalls = 0;

    const mockGeminiFactory = () =>
      new GeminiProvider({
        apiKey: 'fake-server-gemini-key',
        clientFactory: () => ({
          models: {
            async list() {
              return { models: [{ name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] }] };
            },
          },
          interactions: {
            async create() {
              return { output_text: 'ok', steps: [] };
            },
          },
        }),
      });

    const mockOllamaFactory = (endpoint: string) => {
      ollamaFactoryCalls++;
      return new OllamaProvider({
        endpoint,
        fetchImpl: (async (url) => {
          const s = String(url);
          if (s.endsWith('/api/tags')) {
            return new Response(
              JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: 'llama3.1:8b' }] }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (s.endsWith('/api/show')) {
            return new Response(JSON.stringify({ capabilities: ['tools'] }), { status: 200 });
          }
          if (s.endsWith('/api/chat')) {
            return new Response(
              JSON.stringify({ message: { content: 'no tool call' }, done_reason: 'stop' }),
              { status: 200 }
            );
          }
          return new Response('nope', { status: 404 });
        }) as typeof fetch,
      });
    };

    let step = 0;
    const tokenProvider: ModelProvider = {
      name: 'gemini',
      async testConnection() {
        return { success: true, message: 'ok' };
      },
      async probeCapabilities(model: string) {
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
        step++;
        if (step === 1) {
          return {
            content: validPlanJson(['read_file']),
            toolCalls: [],
            model: req.model,
            provider: 'gemini',
            promptTokens: 100,
            completionTokens: 50,
            tokensUsed: 150,
          };
        }
        if (step === 2) {
          return {
            content: 'Reading README',
            toolCalls: [{ id: 'tok-read', name: 'read_file', arguments: { path: 'README.md' } }],
            model: req.model,
            provider: 'gemini',
            promptTokens: 200,
            completionTokens: 25,
            tokensUsed: 225,
          };
        }
        return {
          content: 'Finished reading README.',
          toolCalls: [],
          model: req.model,
          provider: 'gemini',
          promptTokens: 250,
          completionTokens: 40,
          tokensUsed: 290,
        };
      },
    };

    const { app } = createApiApp({
      database: h.db,
      authManager,
      workspacePolicy,
      providerResolver: () => tokenProvider,
      geminiProviderFactory: mockGeminiFactory,
      ollamaProviderFactory: mockOllamaFactory,
    });

    await withHttpServer(app, async (baseUrl) => {
      // Ollama config SSRF rejection does NOT call factory
      const ssrfPut = await apiJson(baseUrl, '/api/providers/ollama/config', token, {
        method: 'PUT',
        body: { endpoint: 'http://169.254.169.254/latest/meta-data' },
      });
      assert.equal(ssrfPut.status, 403);

      const ssrfTest = await apiJson(baseUrl, '/api/providers/test', token, {
        method: 'POST',
        body: { provider: 'ollama', endpoint: 'http://169.254.169.254/latest/meta-data', model: 'qwen2.5-coder:7b' },
      });
      assert.equal(ssrfTest.status, 403);
      assert.equal(ollamaFactoryCalls, 0);

      // Valid loopback config persists and returns in GET
      const okPut = await apiJson(baseUrl, '/api/providers/ollama/config', token, {
        method: 'PUT',
        body: { endpoint: 'http://127.0.0.1:11435/' },
      });
      assert.equal(okPut.status, 200);
      assert.equal(okPut.data.endpoint, 'http://127.0.0.1:11435');

      const getCfg = await apiJson(baseUrl, '/api/providers/ollama/config', token);
      assert.equal(getCfg.status, 200);
      assert.equal(getCfg.data.endpoint, 'http://127.0.0.1:11435');
      assert.equal(getCfg.data.source, 'app_settings');

      // Provider test returns rawProbe, warning, and models list
      const testRes = await apiJson(baseUrl, '/api/providers/test', token, {
        method: 'POST',
        body: { provider: 'ollama', model: 'qwen2.5-coder:7b' },
      });
      assert.equal(testRes.status, 200);
      assert.equal(testRes.data.endpoint, 'http://127.0.0.1:11435');
      assert.deepEqual(testRes.data.models, ['qwen2.5-coder:7b', 'llama3.1:8b']);
      assert.ok(testRes.data.capabilities.rawProbe);
      assert.ok(testRes.data.capabilities.warning);

      // Ollama & Gemini dynamic model listing
      const ollamaModelsRes = await apiJson(baseUrl, '/api/providers/ollama/models', token);
      assert.equal(ollamaModelsRes.status, 200);
      assert.deepEqual(ollamaModelsRes.data.models, ['qwen2.5-coder:7b', 'llama3.1:8b']);

      const geminiModelsRes = await apiJson(baseUrl, '/api/providers/gemini/models', token);
      assert.equal(geminiModelsRes.status, 200);
      assert.deepEqual(geminiModelsRes.data.models, ['gemini-4-hydrogen']);

      // Session create, list, project sessions list, and provider switching
      const createSessRes = await apiJson(baseUrl, '/api/sessions', token, {
        method: 'POST',
        body: {
          projectId: h.project.id,
          title: 'Stage A Session',
          provider: 'gemini',
          model: 'gemini-4-hydrogen',
          permissionMode: 'read_only',
        },
      });
      assert.equal(createSessRes.status, 201);
      const sessionId = createSessRes.data.session.id;

      const listAllSess = await apiJson(baseUrl, '/api/sessions', token);
      assert.equal(listAllSess.status, 200);
      assert.equal(listAllSess.data.sessions.some((s: any) => s.id === sessionId), true);

      const listProjSess = await apiJson(baseUrl, `/api/projects/${h.project.id}/sessions`, token);
      assert.equal(listProjSess.status, 200);
      assert.equal(listProjSess.data.sessions.some((s: any) => s.id === sessionId), true);

      const badSwitch = await apiJson(baseUrl, `/api/sessions/${sessionId}/provider`, token, {
        method: 'PATCH',
        body: { provider: 'ollama', model: 'qwen2.5-coder:7b', ollamaEndpoint: 'http://10.0.0.1:11434' },
      });
      assert.equal(badSwitch.status, 403);

      const okSwitch = await apiJson(baseUrl, `/api/sessions/${sessionId}/provider`, token, {
        method: 'PATCH',
        body: { provider: 'ollama', model: 'llama3.1:8b', ollamaEndpoint: 'http://localhost:11434' },
      });
      assert.equal(okSwitch.status, 200);
      assert.equal(okSwitch.data.session.provider, 'ollama');
      assert.equal(okSwitch.data.session.model, 'llama3.1:8b');
      assert.equal(okSwitch.data.session.ollama_endpoint, 'http://localhost:11434');

      // Token usage aggregation across planning + 2 iterations
      const createTaskRes = await apiJson(baseUrl, '/api/tasks', token, {
        method: 'POST',
        body: { sessionId, goal: 'Read README.md and summarize' },
      });
      assert.equal(createTaskRes.status, 201);
      const taskId = createTaskRes.data.task.id;

      const startRes = await apiJson(baseUrl, `/api/tasks/${taskId}/start`, token, { method: 'POST' });
      assert.equal(startRes.status, 200);
      assert.equal(startRes.data.task.state, 'completed');
      assert.deepEqual(startRes.data.tokenUsage, {
        totalTokens: 665,
        promptTokens: 550,
        completionTokens: 115,
      });

      const taskRes = await apiJson(baseUrl, `/api/tasks/${taskId}`, token);
      assert.equal(taskRes.data.task.tokens_used, 665);
      assert.deepEqual(taskRes.data.tokenUsage, {
        totalTokens: 665,
        promptTokens: 550,
        completionTokens: 115,
      });

      const sessRes = await apiJson(baseUrl, `/api/sessions/${sessionId}`, token);
      assert.equal(sessRes.data.tokenUsage.totalTokens, 665);
      assert.equal(sessRes.data.tokenUsage.promptTokens, 550);
      assert.equal(sessRes.data.tokenUsage.completionTokens, 115);

      // Clear ollama config back to default
      const clearCfg = await apiJson(baseUrl, '/api/providers/ollama/config', token, {
        method: 'PUT',
        body: { endpoint: null },
      });
      assert.equal(clearCfg.status, 200);
      assert.equal(clearCfg.data.source, 'default');
    });
  } finally {
    if (prevKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevKey;
    }
    h.cleanup();
  }
});

test('Stage A.6: Provider AbortSignal cancellation cleanly cancels in-flight planning and iteration requests', async () => {
  const h = createTempHarness();
  try {
    // 1. Direct GeminiProvider cancellation during hanging request
    const controllerGemini = new AbortController();
    const slowGemini = new GeminiProvider({
      apiKey: 'fake-key',
      timeoutMs: 10_000,
      clientFactory: () => ({
        interactions: {
          create(_params, _opts) {
            return new Promise(() => {
              // Hang forever unless AbortSignal cancels
            });
          },
        },
      }),
    });
    const geminiPromise = slowGemini.sendMessage({
      model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: 'hang' }],
      abortSignal: controllerGemini.signal,
    });
    setTimeout(() => controllerGemini.abort(new Error('operator cancelled')), 20);
    await assert.rejects(
      () => geminiPromise,
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    // 2. Direct OllamaProvider cancellation during hanging request
    const controllerOllama = new AbortController();
    const slowOllama = new OllamaProvider({
      endpoint: 'http://127.0.0.1:11434',
      timeoutMs: 10_000,
      fetchImpl: (async (_url, init) => {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            },
            { once: true }
          );
        });
      }) as typeof fetch,
    });
    const ollamaPromise = slowOllama.sendMessage({
      model: 'qwen2.5-coder:7b',
      messages: [{ role: 'user', content: 'hang' }],
      abortSignal: controllerOllama.signal,
    });
    setTimeout(() => controllerOllama.abort(new Error('operator cancelled')), 20);
    await assert.rejects(
      () => ollamaPromise,
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );

    // 3. Orchestrator cancelTask during planning transitions to 'cancelled' (NOT 'failed')
    const sess = h.sessionService.createSession(
      h.project.id,
      'Cancel Provider Session',
      'gemini',
      'gemini-4-hydrogen',
      'sess-cancel-provider',
      'read_only'
    );
    const planningTask = h.taskStore.createTask({
      sessionId: sess.id,
      goal: 'Cancel while planning',
    });

    let planStarted!: () => void;
    const planStartedPromise = new Promise<void>((r) => {
      planStarted = r;
    });

    const cancelPlanProvider: ModelProvider = {
      name: 'gemini',
      async testConnection() {
        return { success: true, message: 'ok' };
      },
      async probeCapabilities(model: string) {
        return {
          model,
          supportsTools: true,
          advertisedToolSupport: true,
          functionalProbePassed: true,
          probeExecuted: true,
          notes: 'ok',
        };
      },
      async sendMessage(req: ProviderMessageRequest) {
        planStarted();
        return await new Promise((_resolve, reject) => {
          req.abortSignal?.addEventListener(
            'abort',
            () => {
              const e = new Error('planning aborted');
              e.name = 'AbortError';
              reject(e);
            },
            { once: true }
          );
        });
      },
    };

    const planOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => cancelPlanProvider,
    });

    const planRun = planOrch.startTask(planningTask.id);
    await planStartedPromise;
    planOrch.cancelTask(planningTask.id, 'Stop planning now');
    const finalPlanTask = await planRun;
    assert.equal(finalPlanTask.state, 'cancelled');

    // 4. Orchestrator cancelTask during execution iteration transitions to 'cancelled' (NOT 'failed')
    const iterTask = h.taskStore.createTask({
      sessionId: sess.id,
      goal: 'Cancel during model iteration',
    });

    let iterStarted!: () => void;
    const iterStartedPromise = new Promise<void>((r) => {
      iterStarted = r;
    });
    let callCount = 0;

    const cancelIterProvider: ModelProvider = {
      name: 'gemini',
      async testConnection() {
        return { success: true, message: 'ok' };
      },
      async probeCapabilities(model: string) {
        return {
          model,
          supportsTools: true,
          advertisedToolSupport: true,
          functionalProbePassed: true,
          probeExecuted: true,
          notes: 'ok',
        };
      },
      async sendMessage(req: ProviderMessageRequest) {
        callCount++;
        if (callCount === 1) {
          return {
            content: validPlanJson(['read_file']),
            toolCalls: [],
            model: req.model,
            provider: 'gemini',
          };
        }
        iterStarted();
        return await new Promise((_resolve, reject) => {
          req.abortSignal?.addEventListener(
            'abort',
            () => {
              const e = new Error('iteration aborted');
              e.name = 'AbortError';
              reject(e);
            },
            { once: true }
          );
        });
      },
    };

    const iterOrch = new AgentOrchestrator({
      taskStore: h.taskStore,
      toolRegistry: h.toolRegistry,
      approvalManager: h.approvalManager,
      contextManager: h.contextManager,
      planningService: h.planningService,
      sessionService: h.sessionService,
      providerResolver: () => cancelIterProvider,
    });

    const iterRun = iterOrch.startTask(iterTask.id);
    await iterStartedPromise;
    iterOrch.cancelTask(iterTask.id, 'Stop iteration now');
    const finalIterTask = await iterRun;
    assert.equal(finalIterTask.state, 'cancelled');
  } finally {
    h.cleanup();
  }
});
