import crypto from 'crypto';
import type {
  ModelProvider,
  ProviderMessageRequest,
  ProviderMessageResponse,
} from '../providers.js';
import { redactSecrets } from '../security.js';
import { StreamingRedactor, type TaskEventService } from './taskEvents.js';

export interface InvokeWithEventsOptions {
  eventService?: TaskEventService | null;
  taskId: string;
  sessionId: string;
  phase: 'planning' | 'execution';
  iteration?: number;
  provider: ModelProvider;
  request: ProviderMessageRequest;
  extraSecrets?: Array<string | undefined>;
}

/**
 * Shared provider invocation helper used by PlanningService and AgentOrchestrator.
 * - Emits durable `model.request_started`.
 * - If the provider implements `streamMessage`, streams user-facing text through `StreamingRedactor`
 *   as live-only `model.delta` events (never persisted in SQLite, never carrying thought content).
 * - If the provider cannot stream (no `streamMessage`, or stream fails before emitting any delta
 *   for a non-abort error), falls back to `sendMessage` and records `model.stream_fallback`.
 * - Emits durable, redacted `model.response_completed` with tool-call count and token usage.
 */
export async function invokeProviderWithStreamingEvents(
  options: InvokeWithEventsOptions
): Promise<ProviderMessageResponse> {
  const { eventService, taskId, sessionId, phase, iteration, provider, request, extraSecrets } = options;
  const requestId = `req-${crypto.randomUUID()}`;
  const supportsStreaming = typeof provider.streamMessage === 'function';

  eventService?.recordAndEmit({
    taskId,
    sessionId,
    type: 'model.request_started',
    payload: {
      requestId,
      phase,
      provider: provider.name,
      model: request.model,
      streamingRequested: supportsStreaming,
      ...(iteration !== undefined ? { iteration } : {}),
    },
  });

  const emitCompleted = (response: ProviderMessageResponse, streamed: boolean) => {
    const toolCalls = Array.isArray(response.toolCalls) ? response.toolCalls : [];
    const content = typeof response.content === 'string' ? response.content : '';
    const promptTokens = response.promptTokens ?? 0;
    const completionTokens = response.completionTokens ?? 0;
    const tokensUsed = response.tokensUsed ?? promptTokens + completionTokens;

    eventService?.recordAndEmit({
      taskId,
      sessionId,
      type: 'model.response_completed',
      payload: {
        requestId,
        phase,
        provider: provider.name,
        model: request.model,
        streamed,
        content,
        toolCallCount: toolCalls.length,
        tokensUsed,
        promptTokens,
        completionTokens,
        ...(iteration !== undefined ? { iteration } : {}),
      },
      extraSecrets,
    });
  };

  if (!supportsStreaming) {
    eventService?.recordAndEmit({
      taskId,
      sessionId,
      type: 'model.stream_fallback',
      payload: {
        requestId,
        phase,
        provider: provider.name,
        model: request.model,
        reason: `Provider '${provider.name}' does not support streaming; used non-streaming sendMessage().`,
        ...(iteration !== undefined ? { iteration } : {}),
      },
    });
    const response = await provider.sendMessage(request);
    emitCompleted(response, false);
    return response;
  }

  const redactor = new StreamingRedactor(extraSecrets);
  let emittedAnyDelta = false;
  let receivedAnyRawChunk = false;

  try {
    const response = await provider.streamMessage!(request, (chunk) => {
      if (!chunk) return;
      receivedAnyRawChunk = true;
      const safeSnapshot = redactor.push(chunk);
      if (safeSnapshot !== null) {
        emittedAnyDelta = true;
        eventService?.emitLiveDelta({
          taskId,
          sessionId,
          phase,
          requestId,
          text: safeSnapshot,
          iteration,
        });
      }
    });

    // If the provider completed with content, ensure any held-back safe tail is flushed live
    if (receivedAnyRawChunk) {
      const finalRedacted = redactor.finish();
      eventService?.emitLiveDelta({
        taskId,
        sessionId,
        phase,
        requestId,
        text: finalRedacted,
        iteration,
      });
    } else if (typeof response.content === 'string' && response.content.length > 0) {
      // Provider returned non-empty content without invoking onTextDelta
      const safeFinal = redactSecrets(response.content, extraSecrets);
      eventService?.emitLiveDelta({
        taskId,
        sessionId,
        phase,
        requestId,
        text: safeFinal,
        iteration,
      });
    }

    emitCompleted(response, true);
    return response;
  } catch (err: any) {
    const isAbort =
      request.abortSignal?.aborted || (err instanceof Error && err.name === 'AbortError');
    if (isAbort || emittedAnyDelta || receivedAnyRawChunk) {
      throw err;
    }

    // Stream failed before emitting any chunk (e.g. endpoint lacks streaming support) -> fall back cleanly
    const reason = redactSecrets(err?.message || 'Streaming unavailable; falling back to non-streaming.');
    eventService?.recordAndEmit({
      taskId,
      sessionId,
      type: 'model.stream_fallback',
      payload: {
        requestId,
        phase,
        provider: provider.name,
        model: request.model,
        reason: `Streaming failed before first chunk; fell back to non-streaming sendMessage(): ${reason}`,
        ...(iteration !== undefined ? { iteration } : {}),
      },
      extraSecrets,
    });
    const response = await provider.sendMessage(request);
    emitCompleted(response, false);
    return response;
  }
}
