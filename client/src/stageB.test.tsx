import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApiClient, ApiError } from './lib/api.js';
import { assessDiffSafety, parseDiffLines, tokenLeakDetected } from './lib/security.js';
import { DiffViewer } from './components/DiffViewer.js';
import { ApprovalPanel } from './components/ApprovalPanel.js';
import { TaskWorkspace } from './components/TaskWorkspace.js';
import { ProviderPanel } from './components/ProviderPanel.js';
import type { ApprovalRequestRecord, AgentTaskRecord, SessionRecord } from './types.js';

function collectClientSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectClientSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.test.tsx')) {
      results.push(full);
    }
  }
  return results;
}

function makeApproval(overrides: Partial<ApprovalRequestRecord> = {}): ApprovalRequestRecord {
  return {
    id: 'appr-1',
    session_id: 'sess-1',
    task_id: 'task-1',
    operation_id: 'op-1',
    proposal_operation_id: null,
    execution_operation_id: null,
    tool_name: 'edit_file',
    target_file: 'index.html',
    intended_action: 'Update greeting',
    reason: 'Approval required',
    proposed_changes: [
      '--- a/index.html',
      '+++ b/index.html',
      '@@ -1,2 +1,2 @@',
      '-<p>old</p>',
      '+<script>alert("xss")</script><img src=x onerror="alert(2)">',
    ].join('\n'),
    diff_metadata: null,
    diffMetadata: {
      format: 'unified',
      isFullDiff: true,
      redacted: false,
      truncated: false,
      originalBytes: 120,
      displayedBytes: 120,
      beforeBytes: 20,
      afterBytes: 80,
    },
    tool_arguments: '{"path":"index.html"}',
    tool_call_id: 'tc-1',
    status: 'pending',
    decided_by: null,
    decision_note: null,
    created_at: '2026-12-18T10:00:00.000Z',
    decided_at: null,
    ...overrides,
  };
}

function findApproveButtonTag(markup: string): string {
  const buttons = markup.match(/<button\b[\s\S]*?<\/button>/g) ?? [];
  const approve = buttons.find((b) => b.includes('Approve</button>'));
  assert.ok(approve, 'Expected an Approve button in rendered markup');
  return approve.slice(0, approve.indexOf('>') + 1);
}

test('Stage B.1: Model output, tool outputs, file contents, and diffs with HTML/script tags render strictly as plain text', () => {
  const xssPayload = '<script>alert("model-xss")</script><img src=x onerror="alert(1)"><b>not-bold</b>';

  const diffMarkup = renderToStaticMarkup(
    React.createElement(DiffViewer, {
      diffText: `--- a/app.html\n+++ b/app.html\n@@ -1,1 +1,1 @@\n-safe\n+${xssPayload}`,
    })
  );
  assert.equal(diffMarkup.includes('<script>'), false);
  assert.equal(diffMarkup.includes('<img '), false);
  assert.equal(diffMarkup.includes('<b>not-bold</b>'), false);
  assert.equal(diffMarkup.includes('&lt;script&gt;alert(&quot;model-xss&quot;)&lt;/script&gt;'), true);
  assert.equal(diffMarkup.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'), true);

  const session: SessionRecord = {
    id: 'sess-1',
    project_id: 'proj-1',
    title: 'XSS Check',
    provider: 'ollama',
    model: 'qwen2.5-coder:7b',
    status: 'active',
    permission_mode: 'approval_required',
    created_at: '2026-12-18T10:00:00.000Z',
    updated_at: '2026-12-18T10:00:00.000Z',
  };
  const task: AgentTaskRecord = {
    id: 'task-1',
    session_id: 'sess-1',
    project_id: 'proj-1',
    goal: `Inspect ${xssPayload}`,
    state: 'completed',
    permission_mode: 'approval_required',
    provider: 'ollama',
    model: 'qwen2.5-coder:7b',
    max_iterations: 15,
    max_tool_calls: 40,
    max_duration_ms: 120000,
    max_context_tokens: 16000,
    max_tool_output_chars: 12000,
    iterations_used: 1,
    tool_calls_used: 1,
    tokens_used: 42,
    prompt_tokens_used: 30,
    completion_tokens_used: 12,
    active_run_token: null,
    last_error: `Error: ${xssPayload}`,
    completion_summary: `Done: ${xssPayload}`,
    validation_evidence: null,
    started_at: null,
    completed_at: null,
    created_at: '2026-12-18T10:00:00.000Z',
    updated_at: '2026-12-18T10:00:00.000Z',
  };

  const messagesMarkup = renderToStaticMarkup(
    React.createElement(TaskWorkspace, {
      session,
      task,
      plan: null,
      toolExecutions: [],
      approvals: [],
      messages: [
        {
          id: 'm-1',
          session_id: 'sess-1',
          role: 'assistant',
          content: xssPayload,
          provider: 'ollama',
          model: 'qwen2.5-coder:7b',
          tool_calls: null,
          tool_results: null,
          tokens: 42,
          created_at: '2026-12-18T10:00:00.000Z',
        },
      ],
      transitions: [],
      fileModifications: [],
      logs: [],
      reconciliation: null,
      taskTokenUsage: { totalTokens: 42, promptTokens: 30, completionTokens: 12 },
      sessionTokenUsage: { totalTokens: 42, promptTokens: 30, completionTokens: 12 },
      activeTab: 'messages',
      onChangeTab: () => {},
      onCreateAndStartTask: async () => {},
      onStartTask: async () => {},
      onCancelTask: async () => {},
      onResumeTask: async () => {},
      onRefreshReconciliation: async () => {},
      onApprove: async () => {},
      onReject: async () => {},
      busyAction: null,
      busyApprovalId: null,
    })
  );
  assert.equal(messagesMarkup.includes('<script>'), false);
  assert.equal(messagesMarkup.includes('<img '), false);
  assert.equal(messagesMarkup.includes('&lt;script&gt;alert(&quot;model-xss&quot;)&lt;/script&gt;'), true);

  const toolsMarkup = renderToStaticMarkup(
    React.createElement(TaskWorkspace, {
      session,
      task,
      plan: null,
      toolExecutions: [
        {
          id: 'te-1',
          operation_id: 'op-1',
          task_id: 'task-1',
          session_id: 'sess-1',
          tool_call_id: 'tc-1',
          tool_name: 'read_file',
          arguments_json: '{"path":"index.html"}',
          approval_id: null,
          proposal_operation_id: null,
          status: 'succeeded',
          output_text: xssPayload,
          output_truncated: 0,
          error_message: xssPayload,
          duration_ms: 5,
          created_at: '2026-12-18T10:00:00.000Z',
          completed_at: '2026-12-18T10:00:00.000Z',
        },
      ],
      approvals: [],
      messages: [],
      transitions: [],
      fileModifications: [],
      logs: [],
      reconciliation: null,
      taskTokenUsage: { totalTokens: 42, promptTokens: 30, completionTokens: 12 },
      sessionTokenUsage: { totalTokens: 42, promptTokens: 30, completionTokens: 12 },
      activeTab: 'tools',
      onChangeTab: () => {},
      onCreateAndStartTask: async () => {},
      onStartTask: async () => {},
      onCancelTask: async () => {},
      onResumeTask: async () => {},
      onRefreshReconciliation: async () => {},
      onApprove: async () => {},
      onReject: async () => {},
      busyAction: null,
      busyApprovalId: null,
    })
  );
  assert.equal(toolsMarkup.includes('<script>'), false);
  assert.equal(toolsMarkup.includes('<img '), false);
  assert.equal(toolsMarkup.includes('&lt;script&gt;alert(&quot;model-xss&quot;)&lt;/script&gt;'), true);

  const parsed = parseDiffLines('@@ -1,1 +1,1 @@\n-old\n+<script>alert(1)</script>');
  assert.equal(parsed[2].kind, 'add');
  assert.equal(parsed[2].text, '+<script>alert(1)</script>');
});

test('Stage B.2: Client code never uses HTML injection, browser storage APIs for tokens, Gemini key inputs, or SSE', () => {
  const clientDir = path.resolve(process.cwd(), 'client/src');
  const files = collectClientSourceFiles(clientDir);
  assert.ok(files.length >= 6, 'Expected modular client source files');

  const forbiddenPatterns: Array<[RegExp, string]> = [
    [/dangerouslySetInnerHTML/, 'dangerouslySetInnerHTML'],
    [/\.innerHTML\s*=/, 'innerHTML assignment'],
    [/\.outerHTML\s*=/, 'outerHTML assignment'],
    [/document\.write\s*\(/, 'document.write'],
    [/\blocalStorage\s*(\.|\[)/, 'localStorage access'],
    [/\bsessionStorage\s*(\.|\[)/, 'sessionStorage access'],
    [/window\.(local|session)Storage/, 'window storage access'],
    [/document\.cookie\b/, 'document.cookie access'],
    [/history\.(pushState|replaceState)/, 'history URL mutation'],
    [/\bEventSource\b/, 'SSE EventSource (reserved for Stage C)'],
    [/apiKey\s*:/, 'passing apiKey from client'],
  ];

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    for (const [pattern, label] of forbiddenPatterns) {
      if (file.endsWith(path.join('lib', 'security.ts')) && label === 'document.cookie access') {
        assert.equal(/document\.cookie\s*=/.test(codeOnly), false, `document.cookie write found in ${file}`);
        continue;
      }
      assert.equal(pattern.test(codeOnly), false, `Forbidden pattern (${label}) found in ${file}`);
    }
  }

  const providerMarkup = renderToStaticMarkup(
    React.createElement(ProviderPanel, {
      providerStatus: {
        gemini: { configured: false, defaultModel: 'gemini-2.5-flash' },
        ollama: {
          endpoint: 'http://localhost:11434',
          configuredEndpoint: null,
          source: 'default',
          allowedHostsConfigured: false,
        },
      },
      ollamaConfig: {
        endpoint: 'http://localhost:11434',
        configuredEndpoint: null,
        source: 'default',
      },
      geminiModels: [],
      ollamaModels: [],
      geminiModelsError: null,
      ollamaModelsError: null,
      activeSession: null,
      geminiTestResult: null,
      ollamaTestResult: null,
      busyAction: null,
      onRefreshGeminiModels: async () => {},
      onRefreshOllamaModels: async () => {},
      onSaveOllamaEndpoint: async () => {},
      onTestGemini: async () => {},
      onTestOllama: async () => {},
      onApplyToSession: async () => {},
    })
  );
  assert.equal(providerMarkup.includes('type="password"'), false);
  assert.equal(providerMarkup.includes('Not configured on server'), true);
});

test('Stage B.3: Memory-only API client sends token exclusively in Authorization header and handles 401', async () => {
  const secretToken = 'tok_super_secret_stage_b_12345';
  const calls: Array<{ url: string; headers: Headers; body: string }> = [];
  let unauthorizedMsg = '';

  const client = createApiClient({
    token: secretToken,
    onUnauthorized: (msg) => {
      unauthorizedMsg = msg;
    },
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url, headers, body });

      if (url.includes('/api/tasks/unauthorized')) {
        return new Response(JSON.stringify({ error: 'Token revoked' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });

  await client.listProjects();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${secretToken}`);
  assert.equal(calls[0].url.includes(secretToken), false);
  assert.equal(calls[0].body.includes(secretToken), false);

  await assert.rejects(
    () => client.getTask('unauthorized'),
    (err: unknown) => err instanceof ApiError && err.status === 401
  );
  assert.equal(unauthorizedMsg, 'Token revoked');

  assert.equal(
    tokenLeakDetected(secretToken, {
      href: 'http://localhost:3000/',
      search: '',
      hash: '',
      cookie: '',
      localStorageEntries: [],
      sessionStorageEntries: [],
    }),
    null
  );
  assert.equal(
    tokenLeakDetected(secretToken, {
      href: `http://localhost:3000/?token=${secretToken}`,
    }),
    'window.location.href'
  );
  assert.equal(
    tokenLeakDetected(secretToken, {
      localStorageEntries: [['auth', secretToken]],
    }),
    'localStorage'
  );
});

test('Stage B.4: ApprovalPanel enables Approve only for full unredacted diffs and gates redacted/truncated/unavailable diffs behind confirmation checkbox', () => {
  const fullApproval = makeApproval();
  assert.equal(assessDiffSafety(fullApproval).requiresExtraConfirmation, false);
  const fullMarkup = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      approvals: [fullApproval],
      onApprove: async () => {},
      onReject: async () => {},
      busyApprovalId: null,
    })
  );
  assert.equal(fullMarkup.includes('type="checkbox"'), false);
  assert.equal(findApproveButtonTag(fullMarkup).includes('disabled=""'), false);
  assert.equal(/\sdisabled(?:\s|>|=)/.test(findApproveButtonTag(fullMarkup)), false);

  const redacted = makeApproval({
    id: 'appr-redacted',
    diffMetadata: {
      format: 'unified',
      isFullDiff: false,
      redacted: true,
      truncated: false,
      originalBytes: 100,
      displayedBytes: 100,
      beforeBytes: 20,
      afterBytes: 80,
      reason: 'Contains redacted secret.',
    },
  });
  assert.equal(assessDiffSafety(redacted).requiresExtraConfirmation, true);
  const redactedMarkup = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      approvals: [redacted],
      onApprove: async () => {},
      onReject: async () => {},
      busyApprovalId: null,
    })
  );
  assert.equal(redactedMarkup.includes('type="checkbox"'), true);
  assert.equal(redactedMarkup.includes('Incomplete or masked diff'), true);
  assert.equal(findApproveButtonTag(redactedMarkup).includes('disabled=""'), true);

  const truncated = makeApproval({
    id: 'appr-trunc',
    diffMetadata: {
      format: 'unified',
      isFullDiff: false,
      redacted: false,
      truncated: true,
      originalBytes: 90_000,
      displayedBytes: 64_000,
      beforeBytes: 10_000,
      afterBytes: 80_000,
    },
  });
  assert.equal(assessDiffSafety(truncated).requiresExtraConfirmation, true);
  assert.equal(assessDiffSafety(truncated).badgeLabel, 'Truncated');

  const unavailable = makeApproval({
    id: 'appr-unavail',
    proposed_changes: null,
    diffMetadata: {
      format: 'unavailable',
      isFullDiff: false,
      redacted: false,
      truncated: false,
      originalBytes: 0,
      displayedBytes: 0,
      beforeBytes: 0,
      afterBytes: 0,
      reason: 'Could not read target file.',
    },
  });
  assert.equal(assessDiffSafety(unavailable).requiresExtraConfirmation, true);
  assert.equal(assessDiffSafety(unavailable).badgeLabel, 'Diff unavailable');
});
