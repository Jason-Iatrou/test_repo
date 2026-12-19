import type Database from 'better-sqlite3';
import { redactSecrets } from '../security.js';

export type DurableTaskEventType =
  | 'task.state_changed'
  | 'plan.updated'
  | 'model.request_started'
  | 'model.stream_fallback'
  | 'model.response_completed'
  | 'tool.proposed'
  | 'approval.requested'
  | 'approval.decided'
  | 'tool.started'
  | 'tool.finished'
  | 'token.usage'
  | 'task.error'
  | 'task.cancelled'
  | 'stream.end';

export type TaskEventType = DurableTaskEventType | 'model.delta';

export type StreamEndReason = 'terminal_state' | 'cancelled' | 'deleted';

export interface TaskEventEnvelope<TPayload = Record<string, unknown>> {
  /** Monotonic durable SQLite id; omitted for live-only `model.delta` events. */
  id?: number;
  taskId: string;
  sessionId: string;
  type: TaskEventType;
  timestamp: string;
  payload: TPayload;
}

export const MAX_EVENT_PREVIEW_CHARS = 4_000;
export const MAX_EVENT_ARGS_CHARS = 4_000;
export const MAX_EVENT_PAYLOAD_BYTES = 16_000;

function readPositiveIntEnv(name: string, fallback: number, min: number): number {
  const raw = Number(process.env[name]);
  if (Number.isFinite(raw) && raw >= min) {
    return Math.floor(raw);
  }
  return fallback;
}

export function getDefaultMaxEventsPerTask(): number {
  return readPositiveIntEnv('OPENCODE_MAX_TASK_EVENTS', 500, 50);
}

export function getDefaultMaxSseStreams(): number {
  return readPositiveIntEnv('OPENCODE_MAX_SSE_CLIENTS', 50, 1);
}

export function getDefaultSubscriberQueueLimit(): number {
  return 200;
}

export const DEFAULT_EVENT_RETENTION_DAYS = 30;

/**
 * Recursively redacts secrets from strings and caps excessively large strings/arrays/objects
 * so stored and broadcast events stay bounded and never leak credentials.
 */
export function redactAndCapValue(
  value: unknown,
  extraSecrets: Array<string | undefined> = [],
  maxStringChars: number = MAX_EVENT_PREVIEW_CHARS,
  depth: number = 0
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const redacted = redactSecrets(value, extraSecrets);
    if (redacted.length > maxStringChars) {
      return `${redacted.slice(0, maxStringChars)}\n...[truncated ${redacted.length - maxStringChars} chars]`;
    }
    return redacted;
  }
  if (depth >= 5) {
    return '[nested value omitted]';
  }
  if (Array.isArray(value)) {
    const capped = value.slice(0, 40).map((item) =>
      redactAndCapValue(item, extraSecrets, maxStringChars, depth + 1)
    );
    if (value.length > 40) {
      capped.push(`[...${value.length - 40} more items omitted]`);
    }
    return capped;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>);
    for (let i = 0; i < Math.min(keys.length, 40); i++) {
      const k = keys[i];
      const fieldLimit = /arg/i.test(k) ? MAX_EVENT_ARGS_CHARS : maxStringChars;
      out[k] = redactAndCapValue((value as Record<string, unknown>)[k], extraSecrets, fieldLimit, depth + 1);
    }
    if (keys.length > 40) {
      out._omittedKeys = keys.length - 40;
    }
    return out;
  }
  return redactSecrets(String(value), extraSecrets).slice(0, maxStringChars);
}

export function serializeCappedPayload(
  payload: Record<string, unknown>,
  extraSecrets: Array<string | undefined> = [],
  maxBytes: number = MAX_EVENT_PAYLOAD_BYTES
): { safePayload: Record<string, unknown>; json: string; truncated: boolean } {
  const safePayload = redactAndCapValue(payload, extraSecrets) as Record<string, unknown>;
  let json = JSON.stringify(safePayload);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { safePayload, json, truncated: false };
  }

  // Progressively trim string fields while keeping structural keys intact
  const trimmed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(safePayload)) {
    if (typeof v === 'string' && v.length > 512) {
      trimmed[k] = `${v.slice(0, 512)}...[truncated]`;
    } else {
      trimmed[k] = v;
    }
  }
  trimmed.payloadTruncated = true;
  json = JSON.stringify(trimmed);
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
    return { safePayload: trimmed, json, truncated: true };
  }

  const minimal: Record<string, unknown> = {
    payloadTruncated: true,
    note: 'Event payload exceeded maximum allowed size and was truncated.',
  };
  for (const key of ['phase', 'requestId', 'toolCallId', 'toolName', 'operationId', 'approvalId', 'status', 'state', 'reason']) {
    if (trimmed[key] !== undefined && typeof trimmed[key] !== 'object') {
      minimal[key] = trimmed[key];
    }
  }
  return { safePayload: minimal, json: JSON.stringify(minimal), truncated: true };
}

/**
 * Computes the length of the longest suffix of `text` that equals a non-empty strict prefix
 * of any provided secret value (so a secret split across streaming chunks is held back until
 * either it finishes matching and gets redacted, or diverges and proves safe).
 */
function findMatchingSecretPrefixTailLength(text: string, secrets: string[]): number {
  let maxLen = 0;
  for (const secret of secrets) {
    if (!secret || secret.length < 6) continue;
    const upperBound = Math.min(secret.length - 1, text.length);
    for (let len = upperBound; len > maxLen; len--) {
      if (text.endsWith(secret.slice(0, len))) {
        maxLen = len;
        break;
      }
    }
  }
  return maxLen;
}

// Trailing fragments that could still complete into a secret pattern matched by redactSecrets().
const PARTIAL_SECRET_TAIL_REGEX =
  /(?:Bearer(?:\s+[0-9A-Za-z._-]*)?|AI(?:z(?:a[0-9A-Za-z_-]*)?)?|sk(?:-[0-9A-Za-z_-]*)?|B(?:e(?:a(?:r(?:e(?:r)?)?)?)?)?)$/i;

/**
 * Accumulates raw streamed assistant text and applies full-buffer redaction before emitting
 * user-facing snapshots, ensuring secrets split across chunk boundaries are never exposed.
 */
export class StreamingRedactor {
  private accumulated = '';
  private lastEmittedText = '';
  private readonly extraSecrets: Array<string | undefined>;
  private readonly candidateSecrets: string[];

  constructor(extraSecrets: Array<string | undefined> = []) {
    this.extraSecrets = extraSecrets;
    const all = [
      process.env.GEMINI_API_KEY,
      process.env.OPENCODE_API_TOKEN,
      ...extraSecrets,
    ];
    this.candidateSecrets = all.filter((s): s is string => typeof s === 'string' && s.length >= 6);
  }

  public push(chunk: string): string | null {
    if (!chunk) return null;
    this.accumulated += chunk;

    const redactedFull = redactSecrets(this.accumulated, this.extraSecrets);
    let safeEnd = redactedFull.length;

    const partialRegexMatch = PARTIAL_SECRET_TAIL_REGEX.exec(redactedFull);
    if (partialRegexMatch && partialRegexMatch.index < safeEnd) {
      safeEnd = partialRegexMatch.index;
    }

    const secretTailLen = findMatchingSecretPrefixTailLength(redactedFull, this.candidateSecrets);
    if (secretTailLen > 0 && redactedFull.length - secretTailLen < safeEnd) {
      safeEnd = redactedFull.length - secretTailLen;
    }

    const safeSnapshot = redactedFull.slice(0, safeEnd);
    if (safeSnapshot === this.lastEmittedText) {
      return null;
    }
    this.lastEmittedText = safeSnapshot;
    return safeSnapshot;
  }

  /**
   * Flushes the final completely redacted text once streaming ends (no hold-back).
   */
  public finish(): string {
    const finalRedacted = redactSecrets(this.accumulated, this.extraSecrets);
    this.lastEmittedText = finalRedacted;
    return finalRedacted;
  }

  public getAccumulatedLength(): number {
    return this.accumulated.length;
  }
}

export interface TaskEventSubscriber {
  id: string;
  taskId: string;
  enqueue: (event: TaskEventEnvelope) => void;
  onOverflow: () => void;
}

interface InternalSubscriber {
  id: string;
  taskId: string;
  queue: TaskEventEnvelope[];
  queueLimit: number;
  flushing: boolean;
  closed: boolean;
  deliver: (event: TaskEventEnvelope) => void;
  onOverflow: () => void;
}

/**
 * In-memory per-task event bus with:
 * - Strict task isolation (Map<taskId, Set<subscriber>>)
 * - Bounded per-subscriber queue (drops overflowing slow clients without blocking orchestrator or siblings)
 * - Global concurrent stream cap
 */
export class TaskEventBus {
  private readonly subscribersByTask = new Map<string, Set<InternalSubscriber>>();
  private totalSubscribers = 0;
  private readonly maxStreams: number;
  private readonly queueLimit: number;

  constructor(options: { maxStreams?: number; queueLimit?: number } = {}) {
    this.maxStreams = options.maxStreams ?? getDefaultMaxSseStreams();
    this.queueLimit = options.queueLimit ?? getDefaultSubscriberQueueLimit();
  }

  public getActiveStreamCount(): number {
    return this.totalSubscribers;
  }

  public getMaxStreams(): number {
    return this.maxStreams;
  }

  public getTaskSubscriberCount(taskId: string): number {
    return this.subscribersByTask.get(taskId)?.size ?? 0;
  }

  public subscribe(
    taskId: string,
    handlers: {
      deliver: (event: TaskEventEnvelope) => void;
      onOverflow: () => void;
      queueLimit?: number;
    }
  ): { unsubscribe: () => void } | null {
    if (this.totalSubscribers >= this.maxStreams) {
      return null;
    }

    const sub: InternalSubscriber = {
      id: `${taskId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      taskId,
      queue: [],
      queueLimit: handlers.queueLimit ?? this.queueLimit,
      flushing: false,
      closed: false,
      deliver: handlers.deliver,
      onOverflow: handlers.onOverflow,
    };

    let set = this.subscribersByTask.get(taskId);
    if (!set) {
      set = new Set();
      this.subscribersByTask.set(taskId, set);
    }
    set.add(sub);
    this.totalSubscribers += 1;

    return {
      unsubscribe: () => {
        if (sub.closed) return;
        sub.closed = true;
        sub.queue.length = 0;
        const taskSet = this.subscribersByTask.get(taskId);
        if (taskSet) {
          taskSet.delete(sub);
          if (taskSet.size === 0) {
            this.subscribersByTask.delete(taskId);
          }
        }
        this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
      },
    };
  }

  public publish(event: TaskEventEnvelope): void {
    const taskSet = this.subscribersByTask.get(event.taskId);
    if (!taskSet || taskSet.size === 0) return;

    // Copy list so overflow disconnects cannot mutate the set mid-iteration.
    for (const sub of Array.from(taskSet)) {
      if (sub.closed) continue;
      if (sub.queue.length >= sub.queueLimit) {
        sub.closed = true;
        sub.queue.length = 0;
        taskSet.delete(sub);
        if (taskSet.size === 0) {
          this.subscribersByTask.delete(event.taskId);
        }
        this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
        try {
          sub.onOverflow();
        } catch {
          // Ignore subscriber teardown error
        }
        continue;
      }
      sub.queue.push(event);
      if (!sub.flushing) {
        this.drainSubscriber(sub);
      }
    }
  }

  private drainSubscriber(sub: InternalSubscriber): void {
    sub.flushing = true;
    while (!sub.closed && sub.queue.length > 0) {
      const next = sub.queue.shift()!;
      try {
        sub.deliver(next);
      } catch {
        // Disconnect failing subscriber immediately without affecting others
        sub.closed = true;
        sub.queue.length = 0;
        const taskSet = this.subscribersByTask.get(sub.taskId);
        if (taskSet && taskSet.delete(sub)) {
          if (taskSet.size === 0) this.subscribersByTask.delete(sub.taskId);
          this.totalSubscribers = Math.max(0, this.totalSubscribers - 1);
        }
        try {
          sub.onOverflow();
        } catch {
          // ignore
        }
        break;
      }
    }
    sub.flushing = false;
  }
}

export class TaskEventService {
  private readonly database: Database.Database;
  public readonly bus: TaskEventBus;
  private readonly maxEventsPerTask: number;
  private readonly insertCountsByTask = new Map<string, number>();
  private deferredPublishes: TaskEventEnvelope[] = [];
  private flushScheduled = false;

  constructor(
    database: Database.Database,
    options: { bus?: TaskEventBus; maxEventsPerTask?: number } = {}
  ) {
    this.database = database;
    this.bus = options.bus ?? new TaskEventBus();
    this.maxEventsPerTask = options.maxEventsPerTask ?? getDefaultMaxEventsPerTask();
  }

  public flushDeferredPublishes(): void {
    this.flushScheduled = false;
    if (this.database.inTransaction || this.deferredPublishes.length === 0) {
      return;
    }
    const batch = this.deferredPublishes;
    this.deferredPublishes = [];
    const existsStmt = this.database.prepare(`SELECT 1 AS ok FROM task_events WHERE id = ?`);
    for (const env of batch) {
      if (env.id !== undefined) {
        const stillExists = existsStmt.get(env.id);
        if (!stillExists) continue;
      }
      this.bus.publish(env);
    }
  }

  /**
   * Persists a durable, redacted, size-capped event in SQLite with a strictly increasing ID
   * and broadcasts it to subscribers of that task only (deferred until outer tx commits).
   */
  public recordAndEmit(params: {
    taskId: string;
    sessionId: string;
    type: DurableTaskEventType;
    payload: Record<string, unknown>;
    extraSecrets?: Array<string | undefined>;
  }): TaskEventEnvelope {
    const timestamp = new Date().toISOString();
    const { safePayload, json } = serializeCappedPayload(params.payload, params.extraSecrets);

    const info = this.database
      .prepare(
        `INSERT INTO task_events (task_id, session_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(params.taskId, params.sessionId, params.type, json, timestamp);

    const id = Number(info.lastInsertRowid);
    const envelope: TaskEventEnvelope = {
      id,
      taskId: params.taskId,
      sessionId: params.sessionId,
      type: params.type,
      timestamp,
      payload: safePayload,
    };

    const countSincePrune = (this.insertCountsByTask.get(params.taskId) ?? 0) + 1;
    if (countSincePrune >= 25 || countSincePrune === 1) {
      this.insertCountsByTask.set(params.taskId, 0);
      this.pruneTaskEvents(params.taskId, this.maxEventsPerTask);
    } else {
      this.insertCountsByTask.set(params.taskId, countSincePrune);
    }

    if (this.database.inTransaction) {
      this.deferredPublishes.push(envelope);
      if (!this.flushScheduled) {
        this.flushScheduled = true;
        queueMicrotask(() => this.flushDeferredPublishes());
      }
    } else {
      this.flushDeferredPublishes();
      this.bus.publish(envelope);
    }
    return envelope;
  }

  /**
   * Broadcasts a live-only `model.delta` event WITHOUT persisting to SQLite or assigning an id.
   */
  public emitLiveDelta(params: {
    taskId: string;
    sessionId: string;
    phase: 'planning' | 'execution';
    requestId: string;
    text: string;
    iteration?: number;
  }): void {
    const safeText =
      params.text.length > MAX_EVENT_PREVIEW_CHARS * 4
        ? `${params.text.slice(0, MAX_EVENT_PREVIEW_CHARS * 4)}...[truncated]`
        : params.text;

    const envelope: TaskEventEnvelope = {
      taskId: params.taskId,
      sessionId: params.sessionId,
      type: 'model.delta',
      timestamp: new Date().toISOString(),
      payload: {
        phase: params.phase,
        requestId: params.requestId,
        text: safeText,
        ...(params.iteration !== undefined ? { iteration: params.iteration } : {}),
      },
    };
    this.bus.publish(envelope);
  }

  public getEventsAfter(taskId: string, lastEventId: number = 0, limit: number = 500): TaskEventEnvelope[] {
    const safeAfter = Number.isFinite(lastEventId) && lastEventId > 0 ? Math.floor(lastEventId) : 0;
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = this.database
      .prepare(
        `SELECT id, task_id, session_id, event_type, payload_json, created_at
         FROM task_events
         WHERE task_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(taskId, safeAfter, safeLimit) as Array<{
      id: number;
      task_id: string;
      session_id: string;
      event_type: DurableTaskEventType;
      payload_json: string;
      created_at: string;
    }>;

    return rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.payload_json);
        payload = parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        payload = {};
      }
      return {
        id: row.id,
        taskId: row.task_id,
        sessionId: row.session_id,
        type: row.event_type,
        timestamp: row.created_at,
        payload,
      };
    });
  }

  public getLatestEventId(taskId: string): number {
    const row = this.database
      .prepare(`SELECT MAX(id) AS max_id FROM task_events WHERE task_id = ?`)
      .get(taskId) as { max_id: number | null } | undefined;
    return row?.max_id ? Number(row.max_id) : 0;
  }

  public pruneTaskEvents(taskId: string, maxEvents: number = this.maxEventsPerTask): number {
    const cap = Math.max(1, Math.floor(maxEvents));
    const info = this.database
      .prepare(
        `DELETE FROM task_events
         WHERE task_id = ?
           AND id NOT IN (
             SELECT id FROM task_events
             WHERE task_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`
      )
      .run(taskId, taskId, cap);
    return info.changes;
  }

  public pruneExpiredEvents(retentionDays: number = DEFAULT_EVENT_RETENTION_DAYS): number {
    const days = Math.max(1, Math.floor(retentionDays));
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const info = this.database
      .prepare(`DELETE FROM task_events WHERE created_at < ?`)
      .run(cutoff);
    return info.changes;
  }
}

export function formatSseFrame(event: TaskEventEnvelope): string {
  const lines: string[] = [];
  if (event.id !== undefined) {
    lines.push(`id: ${event.id}`);
  }
  lines.push(`event: ${event.type}`);
  lines.push(`data: ${JSON.stringify(event)}`);
  return `${lines.join('\n')}\n\n`;
}
