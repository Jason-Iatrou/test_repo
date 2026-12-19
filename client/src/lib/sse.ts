import type { TaskEventEnvelope } from '../types';
import { buildAuthHeaders } from './security';

export interface ParsedSseFrame {
  id?: number;
  event?: string;
  data: string;
}

/**
 * Incrementally parses Server-Sent Event frames from decoded UTF-8 chunks.
 * Ignores comment heartbeat lines (lines starting with `:`).
 */
export function createSseParser(onFrame: (frame: ParsedSseFrame) => void) {
  let buffer = '';

  const dispatchBlock = (block: string) => {
    if (!block.trim()) return;
    let id: number | undefined;
    let event: string | undefined;
    const dataLines: string[] = [];

    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const colonIdx = rawLine.indexOf(':');
      const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'id') {
        const parsed = Number(value.trim());
        if (Number.isInteger(parsed) && parsed >= 0) {
          id = parsed;
        }
      } else if (field === 'event') {
        event = value.trim();
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }

    if (dataLines.length > 0) {
      onFrame({ id, event, data: dataLines.join('\n') });
    }
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let match: RegExpExecArray | null;
      const separator = /\r?\n\r?\n/;
      while ((match = separator.exec(buffer)) !== null) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        dispatchBlock(block);
      }
    },
    flush() {
      if (buffer.trim()) {
        dispatchBlock(buffer);
      }
      buffer = '';
    },
  };
}

export interface ConnectTaskStreamOptions {
  taskId: string;
  token: string;
  lastEventId?: number;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  onOpen?: () => void;
  onEvent: (event: TaskEventEnvelope) => void;
  onUnauthorized?: (message: string) => void;
}

export interface TaskStreamResult {
  endedCleanly: boolean;
  lastEventId: number;
  unauthorized: boolean;
  status?: number;
  error?: string;
}

/**
 * Connects to `/api/tasks/:id/events` using `fetch` with `Authorization: Bearer <token>`.
 * Never uses `EventSource` and never places the auth token in URLs or browser storage.
 */
export async function connectTaskEventStream(
  options: ConnectTaskStreamOptions
): Promise<TaskStreamResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  let lastEventId =
    typeof options.lastEventId === 'number' && Number.isInteger(options.lastEventId) && options.lastEventId >= 0
      ? options.lastEventId
      : 0;

  const extraHeaders: Record<string, string> = {
    Accept: 'text/event-stream',
  };
  if (lastEventId > 0) {
    extraHeaders['Last-Event-ID'] = String(lastEventId);
  }

  let response: Response;
  try {
    response = await fetchFn(`/api/tasks/${encodeURIComponent(options.taskId)}/events`, {
      method: 'GET',
      headers: buildAuthHeaders(options.token, extraHeaders),
      credentials: 'same-origin',
      signal: options.signal,
    });
  } catch (err) {
    if (options.signal.aborted) {
      return { endedCleanly: false, lastEventId, unauthorized: false };
    }
    return {
      endedCleanly: false,
      lastEventId,
      unauthorized: false,
      error: err instanceof Error ? err.message : 'Unable to open event stream.',
    };
  }

  if (response.status === 401) {
    let message = 'Unauthorized: invalid or expired access token.';
    try {
      const payload = await response.json();
      if (typeof payload?.error === 'string' && payload.error.trim()) {
        message = payload.error;
      }
    } catch {
      // keep default message
    }
    options.onUnauthorized?.(message);
    return { endedCleanly: false, lastEventId, unauthorized: true, status: 401, error: message };
  }

  if (!response.ok || !response.body) {
    let message = `Event stream returned HTTP ${response.status}.`;
    try {
      const payload = await response.json();
      if (typeof payload?.error === 'string' && payload.error.trim()) {
        message = payload.error;
      }
    } catch {
      // keep default message
    }
    return {
      endedCleanly: false,
      lastEventId,
      unauthorized: false,
      status: response.status,
      error: message,
    };
  }

  options.onOpen?.();

  let sawStreamEnd = false;
  const parser = createSseParser((frame) => {
    try {
      const parsed = JSON.parse(frame.data) as TaskEventEnvelope;
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        return;
      }
      if (parsed.id === undefined && frame.id !== undefined) {
        parsed.id = frame.id;
      }
      if (parsed.id !== undefined && Number.isInteger(parsed.id) && parsed.id > lastEventId) {
        lastEventId = parsed.id;
      }
      if (parsed.type === 'stream.end') {
        sawStreamEnd = true;
      }
      options.onEvent(parsed);
    } catch {
      // Ignore malformed JSON frame rather than crashing the UI
    }
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      if (options.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.flush();
  } catch (err) {
    if (options.signal.aborted) {
      return { endedCleanly: false, lastEventId, unauthorized: false };
    }
    return {
      endedCleanly: false,
      lastEventId,
      unauthorized: false,
      error: err instanceof Error ? err.message : 'Event stream interrupted.',
    };
  } finally {
    if (options.signal.aborted) {
      reader.cancel().catch(() => undefined);
    }
  }

  return { endedCleanly: sawStreamEnd, lastEventId, unauthorized: false };
}

export interface TaskStreamControllerOptions {
  taskId: string;
  token: string;
  fetchImpl?: typeof fetch;
  onFetchSnapshot: () => Promise<boolean>; // returns true if task is terminal
  onEvent: (event: TaskEventEnvelope) => void;
  onConnectionChange: (mode: 'connecting' | 'live' | 'polling_fallback' | 'closed') => void;
  onUnauthorized?: (message: string) => void;
  pollIntervalMs?: number;
  retryDelaysMs?: number[];
}

/**
 * Coordinates snapshot-first SSE connect/reconnect with id deduplication and
 * automatic fallback to 2-second polling when the stream drops.
 */
export function startTaskStreamManager(options: TaskStreamControllerOptions): {
  abort: () => void;
  getSeenIds: () => Set<number>;
} {
  const retryDelays = options.retryDelaysMs ?? [2000, 5000, 10000];
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const seenIds = new Set<number>();
  let lastEventId = 0;
  let stopped = false;
  let currentAbort: AbortController | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const startPollingFallback = () => {
    if (stopped || pollTimer !== null) return;
    options.onConnectionChange('polling_fallback');
    pollTimer = setInterval(() => {
      if (stopped) return;
      void options.onFetchSnapshot().then((isTerminal) => {
        if (isTerminal && !stopped) {
          stopped = true;
          stopPolling();
          if (retryTimer !== null) {
            clearTimeout(retryTimer);
            retryTimer = null;
          }
          currentAbort?.abort();
          options.onConnectionChange('closed');
        }
      });
    }, pollIntervalMs);
  };

  const connectCycle = async () => {
    if (stopped) return;
    options.onConnectionChange(attempt === 0 ? 'connecting' : 'polling_fallback');

    // Mandatory Stage C protocol: fetch task snapshot BEFORE opening/reopening the SSE stream.
    let isTerminal = false;
    try {
      isTerminal = await options.onFetchSnapshot();
    } catch {
      // Fall through to polling fallback & retry
    }
    if (stopped) return;
    if (isTerminal) {
      stopPolling();
      options.onConnectionChange('closed');
      stopped = true;
      return;
    }

    const controller = new AbortController();
    currentAbort = controller;

    const result = await connectTaskEventStream({
      taskId: options.taskId,
      token: options.token,
      lastEventId,
      signal: controller.signal,
      fetchImpl: options.fetchImpl,
      onOpen: () => {
        if (stopped) return;
        attempt = 0;
        stopPolling();
        options.onConnectionChange('live');
      },
      onEvent: (event) => {
        if (stopped) return;
        if (event.id !== undefined) {
          if (seenIds.has(event.id)) {
            return;
          }
          seenIds.add(event.id);
          if (event.id > lastEventId) {
            lastEventId = event.id;
          }
        }
        options.onEvent(event);
      },
      onUnauthorized: (msg) => {
        stopped = true;
        stopPolling();
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        options.onUnauthorized?.(msg);
      },
    });

    if (stopped || result.unauthorized) return;
    lastEventId = Math.max(lastEventId, result.lastEventId);

    if (result.endedCleanly) {
      stopPolling();
      void options.onFetchSnapshot();
      options.onConnectionChange('closed');
      stopped = true;
      return;
    }

    // Stream dropped unexpectedly: fall back to 2-second polling and retry SSE with backoff.
    startPollingFallback();
    const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connectCycle();
    }, delay);
  };

  void connectCycle();

  return {
    abort() {
      stopped = true;
      stopPolling();
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      currentAbort?.abort();
      options.onConnectionChange('closed');
    },
    getSeenIds() {
      return seenIds;
    },
  };
}
