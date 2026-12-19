import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApiApp } from '../server.js';
import { createDatabase } from './db.js';
import {
  GeminiProvider,
  OllamaProvider,
  StreamTimeoutController,
  type ModelProvider,
  type ProviderMessageRequest,
  type ProviderMessageResponse,
} from './providers.js';
import { ApiAuthManager, WorkspacePolicy } from './security.js';
import {
  StreamingRedactor,
  TaskEventBus,
  TaskEventService,
  type TaskEventEnvelope,
} from './agent/taskEvents.js';

interface ParsedSse {
  id?: number;
  event?: string;
  data?: TaskEventEnvelope;
  comment?: string;
}

function parseSseFramesFromChunk(buffer: string): { frames: ParsedSse[]; rest: string } {
  const frames: ParsedSse[] = [];
  let remaining = buffer;
  const sep = /\r?\n\r?\n/;
  let match: RegExpExecArray | null;
  while ((match = sep.exec(remaining)) !== null) {
    const block = remaining.slice(0, match.index);
    remaining = remaining.slice(match.index + match[0].length);
    if (!block.trim()) continue;
    const lines = block.split(/\r?\n/);
    let id: number | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) {
        frames.push({ comment: line.slice(1).trim() });
        continue;
      }
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const field = line.slice(0, idx);
      let val = line.slice(idx + 1);
      if (val.startsWith(' ')) val = val.slice(1);
      if (field === 'id') id = Number(val);
      else if (field === 'event') event = val;
      else if (field === 'data') dataLines.push(val);
    }
    if (dataLines.length > 0) {
      frames.push({ id, event, data: JSON.parse(dataLines.join('\n')) as TaskEventEnvelope });
    }
  }
  return { frames, rest: remaining };
}

async function openSseReader(
  url: string,
  headers: Record<string, string>
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  frames: ParsedSse[];
  closedPromise: Promise<void>;
  close: () => void;
  waitFor: (predicate: (frames: ParsedSse[]) => boolean, timeoutMs?: number) => Promise<void>;
}> {
  const parsed = new URL(url);
  const frames: ParsedSse[] = [];
  let buffer = '';
  let req: http.ClientRequest;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((r) => {
    resolveClosed = r;
  });

  const waiters: Array<{ check: () => boolean; resolve: () => void; reject: (e: Error) => void }> = [];
  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].check()) {
        const w = waiters.splice(i, 1)[0];
        w.resolve();
      }
    }
  };

  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers,
      },
      (res) => resolve(res)
    );
    req.on('error', reject);
    req.end();
  });

  response.setEncoding('utf8');
  response.on('data', (chunk: string) => {
    buffer += chunk;
    const result = parseSseFramesFromChunk(buffer);
    buffer = result.rest;
    if (result.frames.length > 0) {
      frames.push(...result.frames);
      notifyWaiters();
    }
  });
  response.on('end', () => {
    notifyWaiters();
    resolveClosed();
  });
  response.on('close', () => {
    notifyWaiters();
    resolveClosed();
  });
  response.on('error', () => {
    resolveClosed();
  });

  return {
    status: response.statusCode ?? 0,
    headers: response.headers,
    frames,
    closedPromise,
    close: () => {
      response.destroy();
      req.destroy();
    },
    waitFor: (predicate, timeoutMs = 4000) => {
      if (predicate(frames)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for SSE condition after ${timeoutMs}ms. Seen: ${frames
                .map((f) => f.event || (f.comment ? `:${f.comment}` : 'unknown'))
                .join(', ')}`
            )
          );
        }, timeoutMs);
        waiters.push({
          check: () => predicate(frames),
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
  };
}

function makePlanJson(tools: string[] = ['list_directory', 'write_file']) {
  return JSON.stringify({
    intendedOutcome: 'Complete Stage C test task.',
    relevantFiles: ['hello.txt'],
    risks: ['none'],
    requiredTools: tools,
    steps: [
      {
        id: 'step-1',
        title: 'Run task',
        description: 'Inspect workspace and execute task.',
        dependencies: [],
        expectedOutput: 'Result recorded.',
        acceptanceCriteria: 'Verified by orchestrator.',
        relatedFiles: ['hello.txt'],
      },
    ],
  });
}

async function createTestServer(options: {
  providerFactory: () => ModelProvider;
  maxSseStreams?: number;
  sseQueueLimit?: number;
  sseHeartbeatMs?: number;
}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-stagec-'));
  const workspaceDir = path.join(tempRoot, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'README.md'), '# Test Workspace\n', 'utf8');

  const dbPath = path.join(tempRoot, 'test.db');
  const database = createDatabase(dbPath);
  const authManager = new ApiAuthManager('stagec-test-token-123456');
  const workspacePolicy = new WorkspacePolicy([tempRoot]);

  const { app, agentServices } = createApiApp({
    database,
    authManager,
    workspacePolicy,
    verifyCapabilities: false,
    providerResolver: () => options.providerFactory(),
    maxSseStreams: options.maxSseStreams,
    sseQueueLimit: options.sseQueueLimit,
    sseHeartbeatMs: options.sseHeartbeatMs ?? 120,
  });

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = {
    Authorization: 'Bearer stagec-test-token-123456',
    'Content-Type': 'application/json',
  };

  const projRes = await fetch(`${baseUrl}/api/projects`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: 'StageC Proj', rootPath: workspaceDir }),
  });
  const projData = (await projRes.json()) as { projectId: string };

  const sessRes = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      projectId: projData.projectId,
      title: 'StageC Session',
      provider: 'gemini',
      model: 'mock-stream',
      permissionMode: 'approval_required',
    }),
  });
  const sessData = (await sessRes.json()) as { session: { id: string } };

  return {
    tempRoot,
    workspaceDir,
    database,
    baseUrl,
    authHeaders,
    projectId: projData.projectId,
    sessionId: sessData.session.id,
    agentServices,
    async cleanup() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      database.close();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

test('Stage C: unauthenticated SSE stream request is rejected with 401', async () => {
  const ctx = await createTestServer({
    providerFactory: () => ({
      name: 'gemini',
      testConnection: async () => ({ success: true, message: 'ok' }),
      probeCapabilities: async (model) => ({
        model,
        supportsTools: true,
        advertisedToolSupport: true,
        functionalProbePassed: true,
        probeExecuted: true,
        notes: 'ok',
      }),
      sendMessage: async () => ({
        content: 'ok',
        toolCalls: [],
        model: 'mock-stream',
        provider: 'gemini',
      }),
    }),
  });
  try {
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ sessionId: ctx.sessionId, goal: 'Check auth' }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };

    const unauth = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/events`);
    assert.equal(unauth.status, 401);

    const wrongToken = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongToken.status, 401);
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: normal task streams events in exact order and does not persist model.delta', async () => {
  let turn = 0;
  const provider: ModelProvider = {
    name: 'gemini',
    testConnection: async () => ({ success: true, message: 'ok' }),
    probeCapabilities: async (model) => ({
      model,
      supportsTools: true,
      advertisedToolSupport: true,
      functionalProbePassed: true,
      probeExecuted: true,
      notes: 'ok',
    }),
    sendMessage: async () => {
      throw new Error('sendMessage should not be called when streamMessage is available');
    },
    streamMessage: async (req: ProviderMessageRequest, onDelta) => {
      turn += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (turn === 1) {
        const plan = makePlanJson(['list_directory']);
        onDelta(plan.slice(0, 20));
        onDelta(plan.slice(20));
        return {
          content: plan,
          toolCalls: [],
          model: req.model,
          provider: 'gemini',
          promptTokens: 10,
          completionTokens: 20,
          tokensUsed: 30,
        };
      }
      if (turn === 2) {
        onDelta('Listing workspace.');
        return {
          content: 'Listing workspace.',
          toolCalls: [{ id: 'c1', name: 'list_directory', arguments: { path: '.' } }],
          model: req.model,
          provider: 'gemini',
          promptTokens: 15,
          completionTokens: 10,
          tokensUsed: 25,
        };
      }
      onDelta('All ');
      onDelta('done.');
      return {
        content: 'All done.',
        toolCalls: [],
        model: req.model,
        provider: 'gemini',
        promptTokens: 20,
        completionTokens: 5,
        tokensUsed: 25,
      };
    },
  };

  const ctx = await createTestServer({ providerFactory: () => provider });
  try {
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({
        sessionId: ctx.sessionId,
        goal: 'Inspect the repository files',
        permissionMode: 'read_only',
      }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };

    const sse = await openSseReader(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });
    assert.equal(sse.status, 200);

    const startRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/start`, {
      method: 'POST',
      headers: ctx.authHeaders,
    });
    assert.equal(startRes.status, 200);
    await sse.waitFor((frames) => frames.some((f) => f.event === 'stream.end'));
    await sse.closedPromise;

    const eventTypes = sse.frames.filter((f) => f.event).map((f) => f.event!);
    assert.ok(eventTypes.includes('model.delta'), 'Expected live model.delta frames');
    assert.ok(eventTypes.includes('task.state_changed'));
    assert.ok(eventTypes.includes('model.request_started'));
    assert.ok(eventTypes.includes('model.response_completed'));
    assert.ok(eventTypes.includes('plan.updated'));
    assert.ok(eventTypes.includes('token.usage'));
    assert.ok(eventTypes.includes('tool.started'));
    assert.ok(eventTypes.includes('tool.finished'));
    assert.equal(eventTypes[eventTypes.length - 1], 'stream.end');

    // Live model.delta frames must have NO durable id
    const deltaFrames = sse.frames.filter((f) => f.event === 'model.delta');
    for (const d of deltaFrames) {
      assert.equal(d.id, undefined, 'model.delta must not carry an SSE id');
      assert.equal(d.data?.id, undefined, 'model.delta envelope must not carry an id');
    }

    // Durable event IDs must strictly increase
    const durableIds = sse.frames
      .filter((f) => f.event !== 'model.delta' && f.event)
      .map((f) => f.id as number);
    for (let i = 1; i < durableIds.length; i++) {
      assert.ok(durableIds[i] > durableIds[i - 1], 'Durable SSE ids must strictly increase');
    }

    // Verify order: planning -> plan.updated -> executing -> tool.started -> tool.finished -> validating -> completed -> stream.end
    const firstPlanIdx = eventTypes.indexOf('plan.updated');
    const firstToolStartIdx = eventTypes.indexOf('tool.started');
    const firstToolFinishIdx = eventTypes.indexOf('tool.finished');
    const endIdx = eventTypes.indexOf('stream.end');
    assert.ok(firstPlanIdx < firstToolStartIdx);
    assert.ok(firstToolStartIdx < firstToolFinishIdx);
    assert.ok(firstToolFinishIdx < endIdx);

    // Ensure SQLite NEVER stores model.delta rows
    const storedDeltaCount = (
      ctx.database
        .prepare(`SELECT COUNT(*) AS cnt FROM task_events WHERE task_id = ? AND event_type = 'model.delta'`)
        .get(task.id) as { cnt: number }
    ).cnt;
    assert.equal(storedDeltaCount, 0);

    // Reconnect with Last-Event-ID set to middle durable id replays only later events without duplicates
    const midId = durableIds[Math.floor(durableIds.length / 2)];
    const replay = await openSseReader(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
      'Last-Event-ID': String(midId),
    });
    await replay.closedPromise;
    const replayedIds = replay.frames.filter((f) => f.id !== undefined).map((f) => f.id!);
    assert.ok(replayedIds.length > 0);
    assert.ok(replayedIds.every((id) => id > midId));
    assert.equal(new Set(replayedIds).size, replayedIds.length, 'No duplicate IDs on replay');
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: approval pause keeps SSE open with heartbeats, never emits paused stream.end, and resumes cleanly', async () => {
  let turn = 0;
  const provider: ModelProvider = {
    name: 'gemini',
    testConnection: async () => ({ success: true, message: 'ok' }),
    probeCapabilities: async (model) => ({
      model,
      supportsTools: true,
      advertisedToolSupport: true,
      functionalProbePassed: true,
      probeExecuted: true,
      notes: 'ok',
    }),
    sendMessage: async (req) => {
      turn += 1;
      if (turn === 1) {
        return { content: makePlanJson(['write_file', 'read_file']), toolCalls: [], model: req.model, provider: 'gemini' };
      }
      if (turn === 2) {
        return {
          content: 'Creating hello.txt',
          toolCalls: [{ id: 'w1', name: 'write_file', arguments: { path: 'hello.txt', content: 'hello world' } }],
          model: req.model,
          provider: 'gemini',
        };
      }
      return { content: 'Created hello.txt cleanly.', toolCalls: [], model: req.model, provider: 'gemini' };
    },
  };

  const ctx = await createTestServer({ providerFactory: () => provider, sseHeartbeatMs: 60 });
  try {
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({
        sessionId: ctx.sessionId,
        goal: 'Create hello.txt with hello world',
        permissionMode: 'approval_required',
      }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };

    const sse = await openSseReader(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });

    const startRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/start`, {
      method: 'POST',
      headers: ctx.authHeaders,
    });
    const startData = (await startRes.json()) as {
      task: { state: string };
      pendingApprovals: Array<{ id: string }>;
    };
    assert.equal(startData.task.state, 'awaiting_approval');
    assert.equal(startData.pendingApprovals.length, 1);

    // Wait for heartbeats while paused awaiting approval -> stream MUST stay open!
    await sse.waitFor(
      (frames) => frames.filter((f) => f.comment === 'keep-alive').length >= 2,
      2000
    );
    assert.equal(
      sse.frames.some((f) => f.event === 'stream.end'),
      false,
      'Stream must NOT emit stream.end while awaiting_approval'
    );

    const approvalId = startData.pendingApprovals[0].id;
    const approveRes = await fetch(`${ctx.baseUrl}/api/approvals/${approvalId}/approve`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ sessionId: ctx.sessionId, taskId: task.id, note: 'Approved in test' }),
    });
    assert.equal(approveRes.status, 200);

    const resumeRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/resume`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(resumeRes.status, 200);

    await sse.waitFor((frames) => frames.some((f) => f.event === 'stream.end'));
    await sse.closedPromise;

    const events = sse.frames.filter((f) => f.event).map((f) => f.event!);
    const fallbackIdx = events.indexOf('model.stream_fallback');
    const proposedIdx = events.indexOf('tool.proposed');
    const reqIdx = events.indexOf('approval.requested');
    const decIdx = events.indexOf('approval.decided');
    const startToolIdx = events.indexOf('tool.started');
    const finToolIdx = events.indexOf('tool.finished');
    const endFrame = sse.frames.find((f) => f.event === 'stream.end');

    assert.ok(fallbackIdx !== -1, 'Provider without streamMessage must emit model.stream_fallback');
    assert.ok(proposedIdx !== -1 && proposedIdx < reqIdx);
    assert.ok(reqIdx < decIdx);
    assert.ok(decIdx < startToolIdx);
    assert.ok(startToolIdx < finToolIdx);
    assert.equal((endFrame?.data?.payload as any)?.reason, 'terminal_state');
    assert.equal(
      fs.readFileSync(path.join(ctx.workspaceDir, 'hello.txt'), 'utf8'),
      'hello world'
    );
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: cancelling mid-stream aborts the real in-flight provider signal and closes SSE cleanly', async () => {
  let providerAborted = false;
  let signalStreamStarted!: () => void;
  const streamStarted = new Promise<void>((r) => {
    signalStreamStarted = r;
  });

  const provider: ModelProvider = {
    name: 'gemini',
    testConnection: async () => ({ success: true, message: 'ok' }),
    probeCapabilities: async (model) => ({
      model,
      supportsTools: true,
      advertisedToolSupport: true,
      functionalProbePassed: true,
      probeExecuted: true,
      notes: 'ok',
    }),
    sendMessage: async () => {
      throw new Error('Should stream');
    },
    streamMessage: async (req, onDelta) => {
      onDelta('Working on plan...');
      signalStreamStarted();
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => {
          providerAborted = true;
          const err = new Error('aborted by caller');
          err.name = 'AbortError';
          reject(err);
        };
        if (req.abortSignal?.aborted) {
          onAbort();
          return;
        }
        req.abortSignal?.addEventListener('abort', onAbort, { once: true });
      });
      throw new Error('Unreachable');
    },
  };

  const ctx = await createTestServer({ providerFactory: () => provider });
  try {
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ sessionId: ctx.sessionId, goal: 'Long streaming task' }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };

    const sse = await openSseReader(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });

    const startPromise = fetch(`${ctx.baseUrl}/api/tasks/${task.id}/start`, {
      method: 'POST',
      headers: ctx.authHeaders,
    });

    await streamStarted;
    await sse.waitFor((frames) => frames.some((f) => f.event === 'model.delta'));

    const cancelRes = await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/cancel`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ reason: 'User hit cancel mid-stream' }),
    });
    assert.equal(cancelRes.status, 200);

    const startRes = await startPromise;
    const startBody = (await startRes.json()) as { task: { state: string } };
    assert.equal(startBody.task.state, 'cancelled');
    assert.equal(providerAborted, true, 'In-flight provider AbortSignal must be aborted');

    await sse.waitFor((frames) => frames.some((f) => f.event === 'stream.end'));
    await sse.closedPromise;
    const cancelledEvent = sse.frames.find((f) => f.event === 'task.cancelled');
    const endEvent = sse.frames.find((f) => f.event === 'stream.end');
    assert.ok(cancelledEvent);
    assert.equal((endEvent?.data?.payload as any)?.reason, 'cancelled');
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: secret split across two streaming chunks is redacted in live deltas and durable events', async () => {
  const splitSecret = 'AIzaSyTestSecretKey1234567890ABCD';
  const redactor = new StreamingRedactor();
  const s1 = redactor.push('Key is AIzaSyTest');
  assert.equal(s1, 'Key is ');
  assert.equal(s1?.includes('AIza'), false);

  const s2 = redactor.push('SecretKey1234567890ABCD ok');
  assert.equal(s2, 'Key is [REDACTED_API_KEY] ok');
  assert.equal(s2?.includes(splitSecret), false);

  const customSecret = 'SUPER_PRIVATE_CREDENTIAL_987654';
  const customRedactor = new StreamingRedactor([customSecret]);
  const c1 = customRedactor.push('prefix SUPER_PRI');
  assert.equal(c1, 'prefix ');
  assert.equal(c1?.includes('SUPER_PRI'), false);
  const c2 = customRedactor.push('VATE_CREDENTIAL_987654 suffix');
  assert.equal(c2, 'prefix [REDACTED] suffix');

  // End-to-end check through SSE stream and SQLite task_events
  let turn = 0;
  const provider: ModelProvider = {
    name: 'gemini',
    testConnection: async () => ({ success: true, message: 'ok' }),
    probeCapabilities: async (model) => ({
      model,
      supportsTools: true,
      advertisedToolSupport: true,
      functionalProbePassed: true,
      probeExecuted: true,
      notes: 'ok',
    }),
    sendMessage: async () => {
      throw new Error('Should stream');
    },
    streamMessage: async (req, onDelta) => {
      turn += 1;
      if (turn === 1) {
        const plan = makePlanJson(['list_directory']);
        onDelta(plan);
        return { content: plan, toolCalls: [], model: req.model, provider: 'gemini' };
      }
      if (turn === 2) {
        return {
          content: '',
          toolCalls: [{ id: 't1', name: 'list_directory', arguments: { path: '.' } }],
          model: req.model,
          provider: 'gemini',
        };
      }
      onDelta('Token: AIzaSySplit');
      onDelta('ChunkSecret9988776655 done');
      return {
        content: 'Token: AIzaSySplitChunkSecret9988776655 done',
        toolCalls: [],
        model: req.model,
        provider: 'gemini',
      };
    },
  };

  const ctx = await createTestServer({ providerFactory: () => provider });
  try {
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({
        sessionId: ctx.sessionId,
        goal: 'Inspect files',
        permissionMode: 'read_only',
      }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };
    const sse = await openSseReader(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });
    await fetch(`${ctx.baseUrl}/api/tasks/${task.id}/start`, {
      method: 'POST',
      headers: ctx.authHeaders,
    });
    await sse.waitFor((frames) => frames.some((f) => f.event === 'stream.end'));
    await sse.closedPromise;

    const allSerialized = JSON.stringify(sse.frames);
    assert.equal(allSerialized.includes('AIzaSySplit'), false);
    assert.equal(allSerialized.includes('AIzaSySplitChunkSecret9988776655'), false);
    assert.ok(allSerialized.includes('[REDACTED_API_KEY]'));

    const storedRows = ctx.database
      .prepare(`SELECT payload_json FROM task_events WHERE task_id = ?`)
      .all(task.id) as Array<{ payload_json: string }>;
    for (const r of storedRows) {
      assert.equal(r.payload_json.includes('AIzaSySplit'), false);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: GeminiProvider and OllamaProvider streaming match non-streaming parity and exclude thought content', async () => {
  // 1. GeminiProvider parity + thought exclusion
  const stepsFixture = [
    { type: 'thought', signature: 'sig-xyz-123', summary: [{ type: 'text', text: 'SECRET INTERNAL THOUGHT' }] },
    { type: 'model_output', content: [{ type: 'text', text: 'Visible answer.' }] },
    { type: 'function_call', id: 'fc-1', name: 'read_file', arguments: { path: 'a.ts' } },
  ];
  const usageFixture = { total_input_tokens: 11, total_output_tokens: 7, total_tokens: 18 };

  const gemini = new GeminiProvider({
    apiKey: 'fake-gemini-key-for-unit-test',
    clientFactory: () => ({
      interactions: {
        create: async (params: any) => {
          if (!params.stream) {
            return {
              steps: stepsFixture,
              output_text: 'Visible answer.',
              usage: usageFixture,
            };
          }
          async function* gen() {
            yield { event_type: 'step.start', index: 0, step: { type: 'thought' } };
            yield {
              event_type: 'step.delta',
              index: 0,
              delta: { type: 'thought_summary', content: { type: 'text', text: 'SECRET INTERNAL THOUGHT' } },
            };
            yield {
              event_type: 'step.delta',
              index: 0,
              delta: { type: 'thought_signature', signature: 'sig-xyz-123' },
            };
            yield { event_type: 'step.stop', index: 0 };
            yield { event_type: 'step.start', index: 1, step: { type: 'model_output', content: [] } };
            yield { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Visible ' } };
            yield { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'answer.' } };
            yield { event_type: 'step.stop', index: 1 };
            yield { event_type: 'step.start', index: 2, step: { type: 'function_call', id: 'fc-1', name: 'read_file' } };
            yield { event_type: 'step.delta', index: 2, delta: { type: 'arguments_delta', arguments: '{"path":"a.ts"}' } };
            yield { event_type: 'step.stop', index: 2 };
            yield {
              event_type: 'interaction.completed',
              interaction: { output_text: 'Visible answer.', usage: usageFixture },
            };
          }
          return gen();
        },
      },
    }),
  });

  const req: ProviderMessageRequest = {
    model: 'gemini-4-hydrogen',
    messages: [{ role: 'user', content: 'hi' }],
  };
  const nonStreamRes = await gemini.sendMessage(req);
  const geminiDeltas: string[] = [];
  const streamRes = await gemini.streamMessage(req, (d) => geminiDeltas.push(d));

  assert.equal(geminiDeltas.join(''), 'Visible answer.');
  assert.equal(geminiDeltas.join('').includes('SECRET INTERNAL THOUGHT'), false);
  assert.equal(geminiDeltas.join('').includes('sig-xyz-123'), false);
  assert.deepEqual(streamRes.toolCalls, nonStreamRes.toolCalls);
  assert.deepEqual(streamRes.rawSteps, nonStreamRes.rawSteps);
  assert.equal(streamRes.tokensUsed, nonStreamRes.tokensUsed);
  assert.equal(streamRes.promptTokens, nonStreamRes.promptTokens);
  assert.equal(streamRes.completionTokens, nonStreamRes.completionTokens);

  // 2. OllamaProvider NDJSON streaming parity + thinking exclusion
  const ollamaFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    if (!body.stream) {
      return new Response(
        JSON.stringify({
          message: {
            content: 'Hello Ollama',
            thinking: 'INTERNAL REASONING',
            tool_calls: [{ id: 'oc1', function: { name: 'list_directory', arguments: { path: '.' } } }],
          },
          prompt_eval_count: 14,
          eval_count: 9,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const encoder = new TextEncoder();
    const lines = [
      JSON.stringify({ message: { thinking: 'INTERNAL REASONING', content: 'Hello ' } }),
      JSON.stringify({ message: { content: 'Ollama' } }),
      JSON.stringify({
        message: {
          content: '',
          tool_calls: [{ id: 'oc1', function: { name: 'list_directory', arguments: { path: '.' } } }],
        },
        done: true,
        prompt_eval_count: 14,
        eval_count: 9,
      }),
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const l of lines) {
          controller.enqueue(encoder.encode(`${l}\n`));
        }
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };

  const ollama = new OllamaProvider({ endpoint: 'http://localhost:11434', fetchImpl: ollamaFetch });
  const oNonStream = await ollama.sendMessage({ model: 'qwen', messages: [{ role: 'user', content: 'hi' }] });
  const oDeltas: string[] = [];
  const oStream = await ollama.streamMessage(
    { model: 'qwen', messages: [{ role: 'user', content: 'hi' }] },
    (d) => oDeltas.push(d)
  );
  assert.equal(oDeltas.join(''), 'Hello Ollama');
  assert.equal(oDeltas.join('').includes('INTERNAL REASONING'), false);
  assert.deepEqual(oStream, oNonStream);
});

test('Stage C: task isolation, slow-client overflow disconnect, maxStreams cap 503, payload capping, and retention pruning', async () => {
  // 1. Slow-client queue overflow isolation on TaskEventBus
  const bus = new TaskEventBus({ maxStreams: 10, queueLimit: 2 });
  let slowOverflowed = false;
  const fastReceived: number[] = [];

  bus.subscribe('task-a', {
    queueLimit: 2,
    deliver: (ev) => {
      // Simulate re-entrant flood that fills the slow client's queue while flushing event 1
      if (ev.id === 1) {
        bus.publish({ id: 2, taskId: 'task-a', sessionId: 's', type: 'plan.updated', timestamp: '', payload: {} });
        bus.publish({ id: 3, taskId: 'task-a', sessionId: 's', type: 'plan.updated', timestamp: '', payload: {} });
        bus.publish({ id: 4, taskId: 'task-a', sessionId: 's', type: 'plan.updated', timestamp: '', payload: {} });
      }
    },
    onOverflow: () => {
      slowOverflowed = true;
    },
  });
  bus.subscribe('task-a', {
    queueLimit: 20,
    deliver: (ev) => {
      if (ev.id !== undefined) fastReceived.push(ev.id);
    },
    onOverflow: () => {
      throw new Error('Fast client must not overflow');
    },
  });
  bus.publish({ id: 1, taskId: 'task-a', sessionId: 's', type: 'plan.updated', timestamp: '', payload: {} });
  assert.equal(slowOverflowed, true, 'Overflowing slow client must be disconnected');
  assert.ok(fastReceived.includes(4), 'Sibling fast client must keep receiving events');

  // 2. Task isolation + maxStreams cap (503) + payload capping + retention pruning
  const ctx = await createTestServer({
    providerFactory: () => ({
      name: 'gemini',
      testConnection: async () => ({ success: true, message: 'ok' }),
      probeCapabilities: async (model) => ({
        model,
        supportsTools: true,
        advertisedToolSupport: true,
        functionalProbePassed: true,
        probeExecuted: true,
        notes: 'ok',
      }),
      sendMessage: async () => ({ content: 'ok', toolCalls: [], model: 'mock', provider: 'gemini' }),
    }),
    maxSseStreams: 2,
    sseHeartbeatMs: 200,
  });

  try {
    const t1Res = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ sessionId: ctx.sessionId, goal: 'Task A' }),
    });
    const t2Res = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ sessionId: ctx.sessionId, goal: 'Task B' }),
    });
    const t1 = ((await t1Res.json()) as { task: { id: string } }).task;
    const t2 = ((await t2Res.json()) as { task: { id: string } }).task;

    const sseA = await openSseReader(`${ctx.baseUrl}/api/tasks/${t1.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });
    const sseB = await openSseReader(`${ctx.baseUrl}/api/tasks/${t2.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });
    assert.equal(sseA.status, 200);
    assert.equal(sseB.status, 200);

    // 3rd simultaneous stream must be rejected with 503
    const thirdRes = await fetch(`${ctx.baseUrl}/api/tasks/${t1.id}/events`, {
      headers: { Authorization: ctx.authHeaders.Authorization },
    });
    assert.equal(thirdRes.status, 503);

    // Emit event on Task A -> must NOT appear on Task B stream
    const evService = ctx.agentServices.taskEventService;
    evService.recordAndEmit({
      taskId: t1.id,
      sessionId: ctx.sessionId,
      type: 'task.error',
      payload: {
        message: 'A'.repeat(20_000),
        argumentsPreview: 'B'.repeat(10_000),
      },
    });
    await sseA.waitFor((frames) => frames.some((f) => f.event === 'task.error'));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      sseB.frames.some((f) => f.event === 'task.error'),
      false,
      'Task A events must never leak to Task B stream'
    );
    const errFrame = sseA.frames.find((f) => f.event === 'task.error');
    const serializedLen = Buffer.byteLength(JSON.stringify(errFrame?.data?.payload ?? {}), 'utf8');
    assert.ok(serializedLen <= 16_000, `Event payload must be capped <= 16KB (got ${serializedLen})`);

    sseA.close();
    sseB.close();

    // Retention pruning per task
    for (let i = 0; i < 60; i++) {
      evService.recordAndEmit({
        taskId: t1.id,
        sessionId: ctx.sessionId,
        type: 'plan.updated',
        payload: { seq: i },
      });
    }
    const deletedPerTask = evService.pruneTaskEvents(t1.id, 20);
    assert.ok(deletedPerTask >= 40);
    const remainingCount = (
      ctx.database.prepare(`SELECT COUNT(*) AS cnt FROM task_events WHERE task_id = ?`).get(t1.id) as {
        cnt: number;
      }
    ).cnt;
    assert.equal(remainingCount, 20);

    // Age-based pruning
    ctx.database
      .prepare(`UPDATE task_events SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = (SELECT MIN(id) FROM task_events WHERE task_id = ?)`)
      .run(t1.id);
    const expiredDeleted = evService.pruneExpiredEvents(30);
    assert.equal(expiredDeleted, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: StreamTimeoutController enforces both idle timeout and max wall-clock cap', async () => {
  const idleCtrl = new StreamTimeoutController({
    idleTimeoutMs: 40,
    maxDurationMs: 500,
    label: 'idle-test',
  });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(idleCtrl.signal.aborted, true);
  assert.equal(idleCtrl.timedOutKind, 'idle');
  idleCtrl.dispose();

  const maxCtrl = new StreamTimeoutController({
    idleTimeoutMs: 120,
    maxDurationMs: 70,
    label: 'max-test',
  });
  const keepAlive = setInterval(() => maxCtrl.resetIdle(), 20);
  await new Promise((r) => setTimeout(r, 110));
  clearInterval(keepAlive);
  assert.equal(maxCtrl.signal.aborted, true);
  assert.equal(maxCtrl.timedOutKind, 'max_duration');
  maxCtrl.dispose();
});

test('Stage C: recovery state keeps SSE open without emitting stream.end', async () => {
  const ctx = await createTestServer({
    providerFactory: () => ({
      name: 'gemini',
      testConnection: async () => ({ success: true, message: 'ok' }),
      probeCapabilities: async (model) => ({
        model,
        supportsTools: true,
        advertisedToolSupport: true,
        functionalProbePassed: true,
        probeExecuted: true,
        notes: 'ok',
      }),
      sendMessage: async () => ({ content: 'ok', toolCalls: [], model: 'mock', provider: 'gemini' }),
    }),
    sseHeartbeatMs: 60,
  });
  try {
    const taskRes = await fetch(`${ctx.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: ctx.authHeaders,
      body: JSON.stringify({ sessionId: ctx.sessionId, goal: 'Recoverable task' }),
    });
    const { task } = (await taskRes.json()) as { task: { id: string } };
    ctx.agentServices.taskStore.transitionTaskState(task.id, 'planning', 'start');
    ctx.agentServices.taskStore.transitionTaskState(task.id, 'paused_recovery', 'simulated crash');

    const sse = await openSseReader(`${ctx.baseUrl}/api/tasks/${task.id}/events`, {
      Authorization: ctx.authHeaders.Authorization,
    });
    await sse.waitFor((frames) => frames.filter((f) => f.comment === 'keep-alive').length >= 2, 2000);
    assert.equal(sse.frames.some((f) => f.event === 'stream.end'), false);
    sse.close();
  } finally {
    await ctx.cleanup();
  }
});

test('Stage C: TaskEventService does not emit uncommitted events when SQLite tx rolls back', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-stagec-tx-'));
  const db = createDatabase(path.join(tempRoot, 'tx.db'));
  const received: TaskEventEnvelope[] = [];
  try {
    db.prepare(`INSERT INTO projects (id, name, root_path) VALUES ('p1', 'P1', ?)`).run(tempRoot);
    db.prepare(`INSERT INTO sessions (id, project_id, title, provider, model) VALUES ('s1', 'p1', 'S1', 'gemini', 'm')`).run();
    db.prepare(`INSERT INTO agent_tasks (id, session_id, project_id, goal, state, permission_mode, provider, model) VALUES ('t1', 's1', 'p1', 'g', 'pending', 'read_only', 'gemini', 'm')`).run();

    const evService = new TaskEventService(db);
    evService.bus.subscribe('t1', {
      deliver: (e) => received.push(e),
      onOverflow: () => undefined,
    });

    const failingTx = db.transaction(() => {
      evService.recordAndEmit({
        taskId: 't1',
        sessionId: 's1',
        type: 'task.error',
        payload: { message: 'should roll back' },
      });
      throw new Error('rollback');
    });
    assert.throws(() => failingTx(), /rollback/);
    evService.flushDeferredPublishes();
    assert.equal(received.length, 0);
  } finally {
    db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
