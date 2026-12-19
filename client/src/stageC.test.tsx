import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { connectTaskEventStream, startTaskStreamManager } from './lib/sse.js';
import { TaskWorkspace } from './components/TaskWorkspace.js';
import type { AgentTaskRecord, SessionRecord, TaskEventEnvelope } from './types.js';

function makeSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

test('Stage C Client: connectTaskEventStream sends Bearer auth and Last-Event-ID via fetch (no URL token)', async () => {
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  const received: TaskEventEnvelope[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return makeSseResponse([
      ': connected\n\n',
      'event: model.delta\ndata: {"taskId":"t1","sessionId":"s1","type":"model.delta","timestamp":"2026-01-01T00:00:00Z","payload":{"text":"Hi"}}\n\n',
      'id: 5\nevent: stream.end\ndata: {"id":5,"taskId":"t1","sessionId":"s1","type":"stream.end","timestamp":"2026-01-01T00:00:01Z","payload":{"reason":"terminal_state"}}\n\n',
    ]);
  };

  const controller = new AbortController();
  const res = await connectTaskEventStream({
    taskId: 't1',
    token: 'secret-mem-token',
    lastEventId: 4,
    signal: controller.signal,
    fetchImpl: mockFetch,
    onEvent: (ev) => received.push(ev),
  });

  assert.equal(capturedUrl, '/api/tasks/t1/events');
  assert.equal(capturedUrl.includes('secret-mem-token'), false);
  assert.equal(capturedHeaders.Authorization, 'Bearer secret-mem-token');
  assert.equal(capturedHeaders['Last-Event-ID'], '4');
  assert.equal(res.endedCleanly, true);
  assert.equal(res.lastEventId, 5);
  assert.equal(received.length, 2);
  assert.equal(received[0].type, 'model.delta');
  assert.equal(received[0].id, undefined);
  assert.equal(received[1].type, 'stream.end');
});

test('Stage C Client: snapshot-first connect, id deduplication, and 401 unauthorized handling', async () => {
  const order: string[] = [];
  const receivedIds: number[] = [];

  const mockFetch: typeof fetch = async () => {
    order.push('stream');
    return makeSseResponse([
      'id: 1\nevent: plan.updated\ndata: {"id":1,"taskId":"t1","sessionId":"s1","type":"plan.updated","timestamp":"t","payload":{}}\n\n',
      'id: 1\nevent: plan.updated\ndata: {"id":1,"taskId":"t1","sessionId":"s1","type":"plan.updated","timestamp":"t","payload":{}}\n\n',
      'id: 2\nevent: stream.end\ndata: {"id":2,"taskId":"t1","sessionId":"s1","type":"stream.end","timestamp":"t","payload":{"reason":"terminal_state"}}\n\n',
    ]);
  };

  const mgr = startTaskStreamManager({
    taskId: 't1',
    token: 'mem-token',
    fetchImpl: mockFetch,
    onFetchSnapshot: async () => {
      order.push('snapshot');
      return false;
    },
    onEvent: (ev) => {
      if (ev.id !== undefined) receivedIds.push(ev.id);
    },
    onConnectionChange: () => undefined,
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(order[0], 'snapshot', 'Snapshot must be fetched before opening SSE stream');
  assert.equal(order[1], 'stream');
  assert.deepEqual(receivedIds, [1, 2], 'Duplicate event id=1 must be deduplicated');
  mgr.abort();

  // 401 must notify onUnauthorized immediately
  let unauthMsg = '';
  const res401 = await connectTaskEventStream({
    taskId: 't1',
    token: 'bad-token',
    signal: new AbortController().signal,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: 'Token expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    onEvent: () => undefined,
    onUnauthorized: (msg) => {
      unauthMsg = msg;
    },
  });
  assert.equal(res401.unauthorized, true);
  assert.equal(unauthMsg, 'Token expired');
});

test('Stage C Client: dropped stream falls back to polling and Lock abort cancels in-flight fetch signal', async () => {
  const modes: string[] = [];
  let snapshots = 0;
  let capturedSignal: AbortSignal | undefined;

  const droppingFetch: typeof fetch = async () => {
    throw new TypeError('network dropped');
  };

  const fallbackMgr = startTaskStreamManager({
    taskId: 't1',
    token: 'mem-token',
    fetchImpl: droppingFetch,
    pollIntervalMs: 30,
    retryDelaysMs: [5000],
    onFetchSnapshot: async () => {
      snapshots += 1;
      return false;
    },
    onEvent: () => undefined,
    onConnectionChange: (m) => modes.push(m),
  });

  await new Promise((r) => setTimeout(r, 110));
  fallbackMgr.abort();
  assert.ok(modes.includes('polling_fallback'), 'Dropped stream must enter polling_fallback mode');
  assert.ok(snapshots >= 2, `Polling fallback must continue fetching snapshots (got ${snapshots})`);

  // Abort test (simulating Lock button click)
  const hangingFetch: typeof fetch = async (_url, init) => {
    capturedSignal = init?.signal as AbortSignal | undefined;
    return new Promise<Response>((_resolve, reject) => {
      capturedSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  };
  const liveMgr = startTaskStreamManager({
    taskId: 't1',
    token: 'mem-token',
    fetchImpl: hangingFetch,
    onFetchSnapshot: async () => false,
    onEvent: () => undefined,
    onConnectionChange: () => undefined,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(capturedSignal?.aborted, false);
  liveMgr.abort();
  assert.equal(capturedSignal?.aborted, true, 'abort() must immediately abort the stream fetch');
});

test('Stage C Client: live streaming text renders HTML/script tags strictly as plain text', () => {
  const session: SessionRecord = {
    id: 's1',
    project_id: 'p1',
    title: 'Demo',
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    status: 'active',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };
  const task: AgentTaskRecord = {
    id: 't1',
    session_id: 's1',
    project_id: 'p1',
    goal: 'Stream test',
    state: 'executing',
    permission_mode: 'approval_required',
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    max_iterations: 10,
    max_tool_calls: 20,
    max_duration_ms: 60000,
    max_context_tokens: 16000,
    max_tool_output_chars: 12000,
    iterations_used: 1,
    tool_calls_used: 0,
    tokens_used: 10,
    prompt_tokens_used: 6,
    completion_tokens_used: 4,
    active_run_token: null,
    last_error: null,
    completion_summary: null,
    validation_evidence: null,
    started_at: '2026-01-01T00:00:00Z',
    completed_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };

  const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
  const html = renderToStaticMarkup(
    React.createElement(TaskWorkspace, {
      session,
      task,
      plan: null,
      toolExecutions: [],
      approvals: [],
      messages: [],
      transitions: [],
      fileModifications: [],
      logs: [],
      reconciliation: null,
      taskTokenUsage: { totalTokens: 10, promptTokens: 6, completionTokens: 4 },
      sessionTokenUsage: { totalTokens: 10, promptTokens: 6, completionTokens: 4 },
      activeTab: 'plan',
      onChangeTab: () => undefined,
      onCreateAndStartTask: async () => undefined,
      onStartTask: async () => undefined,
      onCancelTask: async () => undefined,
      onResumeTask: async () => undefined,
      onRefreshReconciliation: async () => undefined,
      onApprove: async () => undefined,
      onReject: async () => undefined,
      busyAction: null,
      busyApprovalId: null,
      streamMode: 'live',
      streamingPhase: 'execution',
      streamingText: xssPayload,
      streamFallbackNote: 'Fallback note test',
    })
  );

  assert.equal(html.includes('<script>alert'), false);
  assert.equal(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), true);
  assert.equal(html.includes('&lt;img src=x onerror=alert(1)&gt;'), true);
  assert.equal(html.includes('Live stream'), true);
  assert.equal(html.includes('Fallback note test'), true);
});
