import { GoogleGenAI } from '@google/genai';
import { redactSecrets } from './security.js';

export interface ProbeRawDiagnostic {
  provider: string;
  model: string;
  endpoint?: string;
  httpStatus?: number | null;
  advertisedCapabilities?: string[] | null;
  templateHasTools?: boolean | null;
  doneReason?: string | null;
  assistantContent?: string | null;
  toolCalls?: unknown[] | null;
  steps?: unknown[] | null;
  rawResponseJson?: string | null;
  rawResponseTruncated?: boolean;
  error?: string | null;
}

export interface ProviderCapability {
  model: string;
  supportsTools: boolean;
  advertisedToolSupport: boolean | null;
  functionalProbePassed: boolean;
  probeExecuted: boolean;
  error?: string;
  notes: string;
  warning?: string;
  rawProbe?: ProbeRawDiagnostic;
}

export interface ToolResult {
  callId: string;
  name: string;
  result: string;
  isError?: boolean;
}

export type ChatMessage =
  | {
      role: 'system';
      content: string;
    }
  | {
      role: 'user';
      content: string;
    }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: ProviderToolCall[];
      rawSteps?: Array<Record<string, any>>;
      rawStepsProvider?: string;
    }
  | {
      role: 'tool';
      content?: string;
      toolResults: ToolResult[];
    };

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
  };
}

export interface ProviderMessageRequest {
  model: string;
  messages: ChatMessage[];
  systemInstruction?: string;
  tools?: ToolDefinition[];
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
}

export interface ProviderToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
  thoughtSignature?: string;
}

export interface ProviderMessageResponse {
  content: string;
  toolCalls: ProviderToolCall[];
  model: string;
  provider: string;
  tokensUsed?: number;
  promptTokens?: number;
  completionTokens?: number;
  rawSteps?: Array<Record<string, any>>;
}

export type TextDeltaCallback = (delta: string) => void;

export interface ModelProvider {
  readonly name: string;
  testConnection(modelName?: string): Promise<{ success: boolean; message: string }>;
  probeCapabilities(modelName: string): Promise<ProviderCapability>;
  sendMessage(request: ProviderMessageRequest): Promise<ProviderMessageResponse>;
  streamMessage?(
    request: ProviderMessageRequest,
    onTextDelta: TextDeltaCallback
  ): Promise<ProviderMessageResponse>;
  listModels?(): Promise<string[]>;
}

export interface GeminiClientLike {
  interactions: {
    create(params: any, options?: { signal?: AbortSignal }): Promise<any>;
  };
  models?: {
    get?(params: { model: string }): Promise<any>;
    list?(params?: any): Promise<any>;
  };
}

export interface GeminiProviderOptions {
  apiKey?: string;
  timeoutMs?: number;
  streamMaxDurationMs?: number;
  clientFactory?: (apiKey: string) => GeminiClientLike;
}

export interface OllamaProviderOptions {
  endpoint?: string;
  timeoutMs?: number;
  streamMaxDurationMs?: number;
  fetchImpl?: typeof fetch;
}

const envTimeout = Number(process.env.OPENCODE_PROVIDER_TIMEOUT_MS);
const DEFAULT_TIMEOUT_MS =
  Number.isFinite(envTimeout) && envTimeout >= 1000 ? envTimeout : 120_000;
const envStreamMax = Number(process.env.OPENCODE_STREAM_MAX_DURATION_MS);
export const DEFAULT_STREAM_MAX_DURATION_MS =
  Number.isFinite(envStreamMax) && envStreamMax >= 5000 ? envStreamMax : 900_000;
const MAX_RAW_PROBE_CHARS = 8_000;
export const DEFAULT_GEMINI_MODEL = process.env.GEMINI_DEFAULT_MODEL?.trim() || 'gemini-4-hydrogen';

const PROBE_TOOL_DEFINITION: ToolDefinition = {
  name: 'list_directory',
  description: 'List files and directories inside a workspace path.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative path inside workspace' },
    },
    required: ['path'],
  },
};

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function safeSerializeBounded(
  value: unknown,
  secrets: Array<string | undefined> = [],
  maxChars: number = MAX_RAW_PROBE_CHARS
): { text: string; truncated: boolean } {
  let raw: string;
  try {
    raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    raw = String(value);
  }
  const redacted = redactSecrets(raw, secrets);
  if (redacted.length > maxChars) {
    return { text: redacted.slice(0, maxChars), truncated: true };
  }
  return { text: redacted, truncated: false };
}

function isValidProbeListDirectoryArgs(rawArgs: unknown): boolean {
  let parsed: any = rawArgs;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return false;
    }
  }
  return (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    typeof parsed.path === 'string' &&
    parsed.path.trim().length > 0
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  externalSignal?: AbortSignal
): Promise<T> {
  if (externalSignal?.aborted) {
    throw createAbortError(`${label} cancelled.`);
  }

  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const racePromises: Array<Promise<T>> = [promise];

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  });
  racePromises.push(timeoutPromise);

  if (externalSignal) {
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        const reason =
          externalSignal.reason instanceof Error
            ? externalSignal.reason.message
            : typeof externalSignal.reason === 'string' && externalSignal.reason.trim()
              ? externalSignal.reason
              : `${label} cancelled.`;
        reject(createAbortError(reason));
      };
      externalSignal.addEventListener('abort', onAbort, { once: true });
    });
    racePromises.push(abortPromise);
  }

  // Prevent unhandled rejection if race finishes before the underlying promise settles
  promise.catch(() => undefined);

  try {
    return await Promise.race(racePromises);
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onAbort) {
      externalSignal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Manages streaming timeouts independently of non-streaming calls:
 * - Resettable idle timeout (aborts when no chunk arrives for `idleTimeoutMs`)
 * - Non-resettable overall wall-clock cap (`maxDurationMs`)
 * - External cancellation forwarding (`externalSignal`)
 */
export class StreamTimeoutController {
  public readonly controller = new AbortController();
  public timedOutKind: 'idle' | 'max_duration' | null = null;
  public abortedExternally = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private maxTimer: NodeJS.Timeout | undefined;
  private onExternalAbort: (() => void) | undefined;
  private readonly idleTimeoutMs: number;
  private readonly maxDurationMs: number;
  private readonly label: string;
  private readonly externalSignal?: AbortSignal;

  constructor(options: {
    idleTimeoutMs: number;
    maxDurationMs: number;
    label: string;
    externalSignal?: AbortSignal;
  }) {
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.maxDurationMs = options.maxDurationMs;
    this.label = options.label;
    this.externalSignal = options.externalSignal;

    if (this.externalSignal?.aborted) {
      this.abortedExternally = true;
      this.controller.abort(
        this.externalSignal.reason instanceof Error
          ? this.externalSignal.reason
          : createAbortError(`${this.label} cancelled.`)
      );
      return;
    }

    if (this.externalSignal) {
      this.onExternalAbort = () => {
        this.abortedExternally = true;
        this.clearTimers();
        const reason =
          this.externalSignal?.reason instanceof Error
            ? this.externalSignal.reason
            : typeof this.externalSignal?.reason === 'string' && this.externalSignal.reason.trim()
              ? createAbortError(this.externalSignal.reason)
              : createAbortError(`${this.label} cancelled.`);
        if (!this.controller.signal.aborted) {
          this.controller.abort(reason);
        }
      };
      this.externalSignal.addEventListener('abort', this.onExternalAbort, { once: true });
    }

    this.maxTimer = setTimeout(() => {
      if (this.controller.signal.aborted) return;
      this.timedOutKind = 'max_duration';
      this.clearTimers();
      this.controller.abort(
        new Error(`${this.label} exceeded maximum stream duration of ${this.maxDurationMs}ms.`)
      );
    }, this.maxDurationMs);

    this.resetIdle();
  }

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public resetIdle(): void {
    if (this.controller.signal.aborted) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      if (this.controller.signal.aborted) return;
      this.timedOutKind = 'idle';
      this.clearTimers();
      this.controller.abort(
        new Error(`${this.label} stalled: no stream chunk received for ${this.idleTimeoutMs}ms.`)
      );
    }, this.idleTimeoutMs);
  }

  private clearTimers(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = undefined;
    }
  }

  public dispose(): void {
    this.clearTimers();
    if (this.externalSignal && this.onExternalAbort) {
      this.externalSignal.removeEventListener('abort', this.onExternalAbort);
      this.onExternalAbort = undefined;
    }
  }
}

export class GeminiProvider implements ModelProvider {
  public readonly name = 'gemini';
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly streamMaxDurationMs: number;
  private readonly clientFactory?: (apiKey: string) => GeminiClientLike;

  constructor(apiKeyOrOptions?: string | GeminiProviderOptions) {
    if (typeof apiKeyOrOptions === 'string' || apiKeyOrOptions === undefined) {
      this.apiKey = apiKeyOrOptions || process.env.GEMINI_API_KEY || '';
      this.timeoutMs = DEFAULT_TIMEOUT_MS;
      this.streamMaxDurationMs = DEFAULT_STREAM_MAX_DURATION_MS;
    } else {
      this.apiKey = apiKeyOrOptions.apiKey || process.env.GEMINI_API_KEY || '';
      this.timeoutMs = apiKeyOrOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      this.streamMaxDurationMs =
        apiKeyOrOptions.streamMaxDurationMs ?? DEFAULT_STREAM_MAX_DURATION_MS;
      this.clientFactory = apiKeyOrOptions.clientFactory;
    }
  }

  private getClient(): GeminiClientLike {
    if (this.clientFactory) {
      return this.clientFactory(this.apiKey);
    }
    return new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
      },
    }) as unknown as GeminiClientLike;
  }

  private formatSafeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return redactSecrets(raw, [this.apiKey]);
  }

  async testConnection(modelName: string = DEFAULT_GEMINI_MODEL): Promise<{ success: boolean; message: string }> {
    if (!this.apiKey || this.apiKey === 'MY_GEMINI_API_KEY') {
      return { success: false, message: 'Gemini API key is not configured.' };
    }

    try {
      const ai = this.getClient();
      const supportsLowThinking =
        modelName.startsWith('gemini-4-') && !modelName.includes('live');
      const response = await withTimeout(
        ai.interactions.create({
          model: modelName,
          input: 'Reply with OK.',
          ...(supportsLowThinking ? { generation_config: { thinking_level: 'low' } } : {}),
          store: false,
        }),
        this.timeoutMs,
        'Gemini connection test'
      );

      if (response) {
        return { success: true, message: `Successfully connected to Gemini API using model '${modelName}'.` };
      }
      return { success: false, message: 'No response received from Gemini API.' };
    } catch (err) {
      return { success: false, message: `Gemini connection error: ${this.formatSafeError(err)}` };
    }
  }

  async listModels(): Promise<string[]> {
    if (!this.apiKey || this.apiKey === 'MY_GEMINI_API_KEY') {
      throw new Error('Gemini API key is not configured.');
    }

    const ai = this.getClient();
    if (!ai.models?.list) {
      throw new Error('Gemini SDK client does not support listing models dynamically.');
    }

    const rawList = await withTimeout(
      ai.models.list(),
      this.timeoutMs,
      'Gemini listModels'
    );

    const collected: any[] = [];
    if (Array.isArray(rawList)) {
      collected.push(...rawList);
    } else if (rawList && Array.isArray(rawList.models)) {
      collected.push(...rawList.models);
    } else if (rawList && typeof rawList[Symbol.asyncIterator] === 'function') {
      for await (const item of rawList) {
        collected.push(item);
        if (collected.length >= 200) break;
      }
    } else if (rawList && Array.isArray(rawList.page)) {
      collected.push(...rawList.page);
    }

    const names = new Set<string>();
    for (const model of collected) {
      const rawName = typeof model === 'string' ? model : typeof model?.name === 'string' ? model.name : '';
      if (!rawName) continue;
      const normalized = rawName.replace(/^models\//, '').trim();
      if (!normalized || !normalized.toLowerCase().includes('gemini')) continue;

      const actions: string[] = Array.isArray(model?.supportedActions)
        ? model.supportedActions
        : Array.isArray(model?.supportedGenerationMethods)
          ? model.supportedGenerationMethods
          : [];
      if (actions.length > 0) {
        const supportsTextOrTools = actions.some((a) => {
          const lower = String(a).toLowerCase();
          return lower.includes('generatecontent') || lower.includes('interaction');
        });
        if (!supportsTextOrTools) continue;
      } else {
        const lower = normalized.toLowerCase();
        if (
          lower.includes('embedding') ||
          lower.includes('imagen') ||
          lower.includes('veo') ||
          lower.includes('tts') ||
          lower.includes('aqa')
        ) {
          continue;
        }
      }

      names.add(normalized);
    }

    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }

  async probeCapabilities(modelName: string): Promise<ProviderCapability> {
    if (!modelName || typeof modelName !== 'string') {
      return {
        model: String(modelName || ''),
        supportsTools: false,
        advertisedToolSupport: null,
        functionalProbePassed: false,
        probeExecuted: false,
        error: 'Model name is required for capability probing.',
        notes: 'Cannot probe capabilities without a model name.',
      };
    }

    if (!this.apiKey || this.apiKey === 'MY_GEMINI_API_KEY') {
      return {
        model: modelName,
        supportsTools: false,
        advertisedToolSupport: null,
        functionalProbePassed: false,
        probeExecuted: false,
        error: 'Gemini API key is not configured.',
        notes: 'Functional tool-calling probe skipped because no API key is configured.',
      };
    }

    const ai = this.getClient();
    let advertisedToolSupport: boolean | null = null;
    const notesParts: string[] = [];

    // Independent Tier 1 check: inspect model metadata if supported by client
    if (ai.models?.get) {
      try {
        const modelInfo = await withTimeout(
          ai.models.get({ model: modelName }),
          this.timeoutMs,
          `Gemini model metadata lookup for '${modelName}'`
        );
        const actions: string[] = modelInfo?.supportedActions || modelInfo?.supportedGenerationMethods || [];
        if (Array.isArray(actions) && actions.length > 0) {
          advertisedToolSupport = actions.some((a) =>
            a.toLowerCase().includes('generatecontent') || a.toLowerCase().includes('interaction')
          );
        }
      } catch (err) {
        notesParts.push(`Model metadata lookup unavailable: ${this.formatSafeError(err)}`);
      }
    }

    // Tier 2: Genuine functional tool-calling probe for the selected model
    try {
      const supportsLowThinking =
        modelName.startsWith('gemini-4-') && !modelName.includes('live');
      const interaction = await withTimeout(
        ai.interactions.create({
          model: modelName,
          input:
            "Invoke the 'list_directory' function with path '.' right now. Do not answer with plain text.",
          tools: [
            {
              type: 'function',
              name: PROBE_TOOL_DEFINITION.name,
              description: PROBE_TOOL_DEFINITION.description,
              parameters: PROBE_TOOL_DEFINITION.parameters,
            },
          ],
          ...(supportsLowThinking ? { generation_config: { thinking_level: 'low' } } : {}),
          store: false,
        }),
        this.timeoutMs,
        `Gemini functional tool probe for '${modelName}'`
      );

      const steps: any[] = Array.isArray(interaction?.steps) ? interaction.steps : [];
      const hasValidToolCall = steps.some(
        (step) =>
          step?.type === 'function_call' &&
          step?.name === PROBE_TOOL_DEFINITION.name &&
          isValidProbeListDirectoryArgs(step?.arguments)
      );

      const serialized = safeSerializeBounded(interaction, [this.apiKey]);
      const rawProbe: ProbeRawDiagnostic = {
        provider: this.name,
        model: modelName,
        steps: steps.map((s) => JSON.parse(safeSerializeBounded(s, [this.apiKey], 2000).text || '{}')).slice(0, 10),
        assistantContent:
          typeof interaction?.output_text === 'string'
            ? redactSecrets(interaction.output_text, [this.apiKey]).slice(0, 2000)
            : null,
        rawResponseJson: serialized.text,
        rawResponseTruncated: serialized.truncated,
        error: null,
      };

      let warning: string | undefined;
      if (hasValidToolCall) {
        notesParts.push(`Functional tool-calling probe succeeded for '${modelName}'.`);
      } else {
        notesParts.push(
          `Model '${modelName}' responded without emitting a valid '${PROBE_TOOL_DEFINITION.name}' function_call with path argument.`
        );
        warning = `Warning: '${modelName}' failed the tool-calling probe and cannot safely run autonomous agent tasks. Select a different model that emits valid structured tool calls.`;
      }

      return {
        model: modelName,
        supportsTools: hasValidToolCall,
        advertisedToolSupport,
        functionalProbePassed: hasValidToolCall,
        probeExecuted: true,
        notes: notesParts.join(' '),
        ...(warning ? { warning } : {}),
        rawProbe,
      };
    } catch (err) {
      const safeErr = this.formatSafeError(err);
      notesParts.push(`Functional tool-calling probe failed: ${safeErr}`);
      return {
        model: modelName,
        supportsTools: false,
        advertisedToolSupport,
        functionalProbePassed: false,
        probeExecuted: true,
        error: safeErr,
        notes: notesParts.join(' '),
        warning: `Warning: '${modelName}' failed the tool-calling probe (${safeErr}) and cannot run autonomous agent tasks.`,
        rawProbe: {
          provider: this.name,
          model: modelName,
          error: safeErr,
          rawResponseJson: null,
          rawResponseTruncated: false,
        },
      };
    }
  }

  private buildInteractionRequest(request: ProviderMessageRequest, stream: boolean): Record<string, any> {
    const systemMsgs = request.messages
      .filter((m): m is Extract<ChatMessage, { role: 'system' }> => m.role === 'system')
      .map((m) => m.content);
    const combinedSystem = [request.systemInstruction, ...systemMsgs].filter(Boolean).join('\n\n') || undefined;

    const conversational = request.messages.filter((m) => m.role !== 'system');
    let inputPayload: string | Array<Record<string, any>>;

    if (conversational.length === 1 && conversational[0].role === 'user') {
      inputPayload = conversational[0].content;
    } else {
      const steps: Array<Record<string, any>> = [];
      for (const m of conversational) {
        if (m.role === 'user') {
          steps.push({
            type: 'user_input',
            content: [{ type: 'text', text: m.content }],
          });
        } else if (m.role === 'assistant') {
          if (
            Array.isArray(m.rawSteps) &&
            m.rawSteps.length > 0 &&
            (!m.rawStepsProvider || m.rawStepsProvider === this.name)
          ) {
            // Replay exact provider steps unchanged (thoughts, signatures, custom fields, model_output, function_call)
            for (const step of m.rawSteps) {
              steps.push(structuredClone(step));
            }
          } else {
            // Cross-provider or legacy fallback: synthesize Gemini steps from normalized ChatMessage
            const emittedSignatures = new Set<string>();
            if (m.toolCalls && m.toolCalls.length > 0) {
              for (const tc of m.toolCalls) {
                if (tc.thoughtSignature && !emittedSignatures.has(tc.thoughtSignature)) {
                  emittedSignatures.add(tc.thoughtSignature);
                  steps.push({
                    type: 'thought',
                    signature: tc.thoughtSignature,
                  });
                }
              }
            }
            if (m.content || !m.toolCalls || m.toolCalls.length === 0) {
              steps.push({
                type: 'model_output',
                content: [{ type: 'text', text: m.content }],
              });
            }
            if (m.toolCalls && m.toolCalls.length > 0) {
              for (const tc of m.toolCalls) {
                steps.push({
                  type: 'function_call',
                  id: tc.id,
                  name: tc.name,
                  arguments: tc.arguments ?? {},
                });
              }
            }
          }
        } else if (m.role === 'tool') {
          for (const tr of m.toolResults) {
            steps.push({
              type: 'function_result',
              call_id: tr.callId,
              name: tr.name,
              result: tr.result,
              ...(tr.isError ? { is_error: true } : {}),
            });
          }
        }
      }
      inputPayload = steps;
    }

    const tools = request.tools?.map((t) => ({
      type: 'function' as const,
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    return {
      model: request.model,
      input: inputPayload,
      ...(combinedSystem ? { system_instruction: combinedSystem } : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
      ...(request.maxOutputTokens
        ? { generation_config: { max_output_tokens: request.maxOutputTokens } }
        : {}),
      store: false,
      ...(stream ? { stream: true } : {}),
    };
  }

  private parseInteractionResponse(
    model: string,
    steps: any[],
    outputText: string,
    usage: any
  ): ProviderMessageResponse {
    const toolCalls: ProviderToolCall[] = [];
    let latestThoughtSignature: string | undefined;

    for (const s of steps) {
      if (s?.type === 'thought' && typeof s.signature === 'string' && s.signature.length > 0) {
        latestThoughtSignature = s.signature;
      } else if (s?.type === 'function_call') {
        const sig =
          typeof s.signature === 'string' && s.signature.length > 0
            ? s.signature
            : latestThoughtSignature;
        toolCalls.push({
          id: String(s.id || `call_${Date.now()}`),
          name: String(s.name),
          arguments: s.arguments && typeof s.arguments === 'object' ? s.arguments : {},
          ...(sig ? { thoughtSignature: sig } : {}),
        });
      }
    }

    const promptTokens =
      typeof usage?.total_input_tokens === 'number'
        ? usage.total_input_tokens
        : undefined;
    const completionTokens =
      typeof usage?.total_output_tokens === 'number'
        ? usage.total_output_tokens
        : undefined;
    const tokensUsed =
      typeof usage?.total_tokens === 'number'
        ? usage.total_tokens
        : promptTokens !== undefined || completionTokens !== undefined
          ? (promptTokens || 0) + (completionTokens || 0)
          : undefined;

    return {
      content: outputText,
      toolCalls,
      model,
      provider: this.name,
      tokensUsed,
      promptTokens,
      completionTokens,
      ...(steps.length > 0 ? { rawSteps: structuredClone(steps) } : {}),
    };
  }

  async sendMessage(request: ProviderMessageRequest): Promise<ProviderMessageResponse> {
    if (!this.apiKey || this.apiKey === 'MY_GEMINI_API_KEY') {
      throw new Error('Gemini API key is not configured.');
    }

    const ai = this.getClient();
    const params = this.buildInteractionRequest(request, false);

    try {
      const interaction = await withTimeout(
        ai.interactions.create(
          params,
          request.abortSignal ? { signal: request.abortSignal } : undefined
        ),
        this.timeoutMs,
        `Gemini sendMessage (${request.model})`,
        request.abortSignal
      );

      const steps: any[] = Array.isArray(interaction?.steps) ? interaction.steps : [];
      const content = typeof interaction?.output_text === 'string' ? interaction.output_text : '';
      return this.parseInteractionResponse(request.model, steps, content, interaction?.usage);
    } catch (err) {
      if (request.abortSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw createAbortError(`Gemini request cancelled: ${this.formatSafeError(err)}`);
      }
      throw new Error(`Gemini request failed: ${this.formatSafeError(err)}`);
    }
  }

  async streamMessage(
    request: ProviderMessageRequest,
    onTextDelta: TextDeltaCallback
  ): Promise<ProviderMessageResponse> {
    if (!this.apiKey || this.apiKey === 'MY_GEMINI_API_KEY') {
      throw new Error('Gemini API key is not configured.');
    }

    const ai = this.getClient();
    const params = this.buildInteractionRequest(request, true);
    const streamCtrl = new StreamTimeoutController({
      idleTimeoutMs: this.timeoutMs,
      maxDurationMs: this.streamMaxDurationMs,
      label: `Gemini streamMessage (${request.model})`,
      externalSignal: request.abortSignal,
    });

    try {
      const streamOrResponse = await ai.interactions.create(params, {
        signal: streamCtrl.signal,
      });

      // Fallback if SDK client returned a non-streaming interaction object
      if (!streamOrResponse || typeof streamOrResponse[Symbol.asyncIterator] !== 'function') {
        const steps: any[] = Array.isArray(streamOrResponse?.steps) ? streamOrResponse.steps : [];
        const content =
          typeof streamOrResponse?.output_text === 'string' ? streamOrResponse.output_text : '';
        if (content) {
          onTextDelta(content);
        }
        return this.parseInteractionResponse(
          request.model,
          steps,
          content,
          streamOrResponse?.usage
        );
      }

      const stepMap = new Map<number, Record<string, any>>();
      const argBuffers = new Map<number, string>();
      const textBuffers = new Map<number, string>();
      let accumulatedOutputText = '';
      let completedSteps: any[] | undefined;
      let completedOutputText: string | undefined;
      let latestUsage: any = undefined;

      const iterator = streamOrResponse[Symbol.asyncIterator]();
      try {
        while (true) {
          if (streamCtrl.signal.aborted) {
            throw streamCtrl.signal.reason ?? createAbortError('Gemini stream cancelled.');
          }
          const next = await new Promise<IteratorResult<any>>((resolve, reject) => {
            const onAbort = () => {
              reject(streamCtrl.signal.reason ?? createAbortError('Gemini stream cancelled.'));
            };
            streamCtrl.signal.addEventListener('abort', onAbort, { once: true });
            iterator.next().then(
              (result: IteratorResult<any>) => {
                streamCtrl.signal.removeEventListener('abort', onAbort);
                resolve(result);
              },
              (err: unknown) => {
                streamCtrl.signal.removeEventListener('abort', onAbort);
                reject(err);
              }
            );
          });
          if (next.done) break;
          streamCtrl.resetIdle();

          const event = next.value;
          if (!event || typeof event !== 'object') continue;
          const eventType = event.event_type;

          if (eventType === 'step.start') {
            const idx = typeof event.index === 'number' ? event.index : stepMap.size;
            const step = event.step && typeof event.step === 'object' ? structuredClone(event.step) : {};
            stepMap.set(idx, step);
            // Only forward user-facing model_output text (never thought content)
            if (step.type === 'model_output' && Array.isArray(step.content)) {
              for (const part of step.content) {
                if (part?.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
                  const prev = textBuffers.get(idx) ?? '';
                  textBuffers.set(idx, prev + part.text);
                  accumulatedOutputText += part.text;
                  onTextDelta(part.text);
                }
              }
            }
          } else if (eventType === 'step.delta') {
            const idx = typeof event.index === 'number' ? event.index : 0;
            const step = stepMap.get(idx) ?? {};
            stepMap.set(idx, step);
            const delta = event.delta;
            if (!delta || typeof delta !== 'object') continue;

            if (delta.type === 'text' && typeof delta.text === 'string') {
              // Never emit Gemini thought content to user-facing stream
              if (step.type === 'model_output' || (!step.type && !('summary' in step) && !('signature' in step))) {
                if (!step.type) step.type = 'model_output';
                const prev = textBuffers.get(idx) ?? '';
                textBuffers.set(idx, prev + delta.text);
                accumulatedOutputText += delta.text;
                if (delta.text.length > 0) {
                  onTextDelta(delta.text);
                }
              }
            } else if (delta.type === 'arguments_delta' && typeof delta.arguments === 'string') {
              const prev = argBuffers.get(idx) ?? '';
              argBuffers.set(idx, prev + delta.arguments);
            } else if (delta.type === 'thought_signature' && typeof delta.signature === 'string') {
              step.signature = `${typeof step.signature === 'string' ? step.signature : ''}${delta.signature}`;
            } else if (delta.type === 'thought_summary' && delta.content !== undefined) {
              // Keep in reconstructed raw step for replay, NEVER emit to onTextDelta
              const existingSummary = Array.isArray(step.summary) ? step.summary : [];
              existingSummary.push(structuredClone(delta.content));
              step.summary = existingSummary;
            }
          } else if (eventType === 'step.stop') {
            const idx = typeof event.index === 'number' ? event.index : 0;
            const step = stepMap.get(idx);
            if (step) {
              if (step.type === 'model_output' && textBuffers.has(idx)) {
                const fullText = textBuffers.get(idx)!;
                step.content = [{ type: 'text', text: fullText }];
              } else if (step.type === 'function_call' && argBuffers.has(idx)) {
                const rawArgs = argBuffers.get(idx)!;
                try {
                  const parsed = JSON.parse(rawArgs);
                  step.arguments = parsed && typeof parsed === 'object' ? parsed : {};
                } catch {
                  // Keep whatever arguments were provided on step.start
                  if (!step.arguments || typeof step.arguments !== 'object') {
                    step.arguments = {};
                  }
                }
              }
            }
            if (event.usage) {
              latestUsage = event.usage;
            }
          } else if (eventType === 'interaction.completed') {
            const completed = event.interaction;
            if (completed && typeof completed === 'object') {
              if (Array.isArray(completed.steps) && completed.steps.length > 0) {
                completedSteps = completed.steps;
              }
              if (typeof completed.output_text === 'string') {
                completedOutputText = completed.output_text;
              }
              if (completed.usage) {
                latestUsage = completed.usage;
              }
            }
          } else if (eventType === 'error') {
            const errMsg =
              typeof event.error?.message === 'string'
                ? event.error.message
                : typeof event.message === 'string'
                  ? event.message
                  : 'Gemini stream emitted an error event.';
            throw new Error(errMsg);
          }
        }
      } finally {
        if (typeof iterator.return === 'function' && streamCtrl.signal.aborted) {
          iterator.return().catch(() => undefined);
        }
      }

      // Finalize any buffered steps if stream ended without step.stop
      const orderedSteps = Array.from(stepMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([idx, step]) => {
          if (step.type === 'model_output' && textBuffers.has(idx) && !Array.isArray(step.content)) {
            step.content = [{ type: 'text', text: textBuffers.get(idx)! }];
          } else if (step.type === 'function_call' && argBuffers.has(idx) && (!step.arguments || Object.keys(step.arguments).length === 0)) {
            try {
              const parsed = JSON.parse(argBuffers.get(idx)!);
              if (parsed && typeof parsed === 'object') step.arguments = parsed;
            } catch {
              // ignore
            }
          }
          return step;
        });

      const finalSteps = completedSteps ?? orderedSteps;
      const finalContent =
        completedOutputText !== undefined ? completedOutputText : accumulatedOutputText;
      return this.parseInteractionResponse(request.model, finalSteps, finalContent, latestUsage);
    } catch (err) {
      if (streamCtrl.abortedExternally || request.abortSignal?.aborted) {
        throw createAbortError(`Gemini request cancelled: ${this.formatSafeError(err)}`);
      }
      if (streamCtrl.timedOutKind) {
        throw new Error(`Gemini request failed: ${this.formatSafeError(err)}`);
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw createAbortError(`Gemini request cancelled: ${this.formatSafeError(err)}`);
      }
      throw new Error(`Gemini request failed: ${this.formatSafeError(err)}`);
    } finally {
      streamCtrl.dispose();
    }
  }
}

export class OllamaProvider implements ModelProvider {
  public readonly name = 'ollama';
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly streamMaxDurationMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(endpointOrOptions?: string | OllamaProviderOptions) {
    if (typeof endpointOrOptions === 'string' || endpointOrOptions === undefined) {
      this.endpoint = (endpointOrOptions || process.env.OLLAMA_ENDPOINT || 'http://localhost:11434').replace(/\/+$/, '');
      this.timeoutMs = DEFAULT_TIMEOUT_MS;
      this.streamMaxDurationMs = DEFAULT_STREAM_MAX_DURATION_MS;
      this.fetchFn = fetch;
    } else {
      this.endpoint = (endpointOrOptions.endpoint || process.env.OLLAMA_ENDPOINT || 'http://localhost:11434').replace(/\/+$/, '');
      this.timeoutMs = endpointOrOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      this.streamMaxDurationMs =
        endpointOrOptions.streamMaxDurationMs ?? DEFAULT_STREAM_MAX_DURATION_MS;
      this.fetchFn = endpointOrOptions.fetchImpl ?? fetch;
    }
  }

  public getEndpoint(): string {
    return this.endpoint;
  }

  private createRequestSignal(externalSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    if (!externalSignal) return timeoutSignal;
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([timeoutSignal, externalSignal]);
    }
    const controller = new AbortController();
    const forward = (src: AbortSignal) => {
      if (!controller.signal.aborted) {
        controller.abort(src.reason);
      }
    };
    if (externalSignal.aborted) {
      forward(externalSignal);
    } else {
      externalSignal.addEventListener('abort', () => forward(externalSignal), { once: true });
      timeoutSignal.addEventListener('abort', () => forward(timeoutSignal), { once: true });
    }
    return controller.signal;
  }

  /**
   * Executes fetch with HTTP redirects blocked so an allowed Ollama host cannot redirect
   * requests to cloud metadata services or arbitrary external addresses.
   */
  private async fetchNoRedirect(
    url: string,
    init: RequestInit = {},
    externalSignal?: AbortSignal
  ): Promise<Response> {
    if (externalSignal?.aborted) {
      throw createAbortError(`Request to ${url} cancelled.`);
    }
    const signal = this.createRequestSignal(externalSignal);
    const res = await this.fetchFn(url, {
      ...init,
      redirect: 'error',
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      throw new Error(
        `HTTP redirect (${res.status}) blocked for Ollama endpoint (SSRF protection).`
      );
    }
    return res;
  }

  private formatFetchError(err: unknown, context: string, externalSignal?: AbortSignal): string {
    if (externalSignal?.aborted) {
      return `${context} cancelled.`;
    }
    if (err instanceof Error) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.message.includes('timed out')) {
        return `${context} timed out after ${this.timeoutMs}ms.`;
      }
      return `${context} failed: ${redactSecrets(err.message)}`;
    }
    return `${context} failed: ${String(err)}`;
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    try {
      const res = await this.fetchNoRedirect(`${this.endpoint}/api/tags`);
      if (res.ok) {
        return { success: true, message: `Connected to Ollama at ${this.endpoint}.` };
      }
      return { success: false, message: `Ollama endpoint returned HTTP ${res.status}.` };
    } catch (err) {
      return {
        success: false,
        message: `${this.formatFetchError(err, `Connecting to Ollama at ${this.endpoint}`)} Ensure Ollama is running.`,
      };
    }
  }

  async listModels(): Promise<string[]> {
    const res = await this.fetchNoRedirect(`${this.endpoint}/api/tags`);
    if (!res.ok) {
      throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
    }
    const data: any = await res.json();
    return Array.isArray(data?.models)
      ? data.models.map((m: any) => String(m.name || m.model)).filter(Boolean)
      : [];
  }

  /**
   * Keeps advertised capability detection completely independent from functional probing.
   * Requires the returned tool call to specifically invoke `list_directory` with a valid `path` argument.
   * Captures raw probe diagnostics without changing the probe request or pass/fail criteria.
   */
  async probeCapabilities(modelName: string): Promise<ProviderCapability> {
    if (!modelName || typeof modelName !== 'string') {
      return {
        model: String(modelName || ''),
        supportsTools: false,
        advertisedToolSupport: null,
        functionalProbePassed: false,
        probeExecuted: false,
        error: 'Model name is required for capability probing.',
        notes: 'Cannot probe capabilities without a model name.',
      };
    }

    let advertisedToolSupport: boolean | null = null;
    let advertisedCapabilities: string[] | null = null;
    let templateHasTools: boolean | null = null;
    let httpStatus: number | null = null;
    let doneReason: string | null = null;
    let assistantContent: string | null = null;
    let rawToolCalls: unknown[] | null = null;
    let rawResponseJson: string | null = null;
    let rawResponseTruncated = false;

    let functionalProbePassed = false;
    let probeExecuted = false;
    let probeError: string | undefined;
    const notes: string[] = [];

    // Tier 1: Advertised capability inspection (/api/show)
    try {
      const showRes = await this.fetchNoRedirect(`${this.endpoint}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: modelName }),
      });

      if (showRes.ok) {
        const showData: any = await showRes.json();
        if (Array.isArray(showData?.capabilities)) {
          advertisedCapabilities = showData.capabilities.map((c: unknown) => String(c));
          advertisedToolSupport = showData.capabilities.includes('tools');
        }
        if (typeof showData?.template === 'string') {
          templateHasTools = showData.template.includes('.Tools');
          if (advertisedToolSupport === null) {
            advertisedToolSupport = templateHasTools;
          }
        }
        if (advertisedToolSupport === null) {
          advertisedToolSupport = false;
        }
      } else {
        notes.push(`Advertised capability check (/api/show) returned HTTP ${showRes.status}.`);
      }
    } catch (err) {
      notes.push(this.formatFetchError(err, 'Advertised capability check (/api/show)'));
    }

    // Tier 2: Independent functional tool-calling probe (/api/chat)
    // NOTE: Request payload, options.num_predict: 64, prompt, and validation are kept unchanged.
    try {
      const probeRes = await this.fetchNoRedirect(`${this.endpoint}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelName,
          messages: [
            {
              role: 'user',
              content: "Call the 'list_directory' tool with path '.' right now.",
            },
          ],
          tools: [
            {
              type: 'function',
              function: {
                name: PROBE_TOOL_DEFINITION.name,
                description: PROBE_TOOL_DEFINITION.description,
                parameters: PROBE_TOOL_DEFINITION.parameters,
              },
            },
          ],
          stream: false,
          options: { num_predict: 64 },
        }),
      });

      probeExecuted = true;
      httpStatus = probeRes.status;

      if (probeRes.ok) {
        const probeData: any = await probeRes.json();
        const serialized = safeSerializeBounded(probeData);
        rawResponseJson = serialized.text;
        rawResponseTruncated = serialized.truncated;
        doneReason = typeof probeData?.done_reason === 'string' ? probeData.done_reason : null;
        assistantContent =
          typeof probeData?.message?.content === 'string'
            ? redactSecrets(probeData.message.content).slice(0, 2000)
            : null;
        const toolCalls = probeData?.message?.tool_calls;
        rawToolCalls = Array.isArray(toolCalls) ? toolCalls : null;

        const matchingCall = Array.isArray(toolCalls)
          ? toolCalls.find((tc: any) => tc?.function?.name === PROBE_TOOL_DEFINITION.name)
          : undefined;

        if (matchingCall && isValidProbeListDirectoryArgs(matchingCall?.function?.arguments)) {
          functionalProbePassed = true;
          notes.push(`Functional tool-calling probe succeeded for '${modelName}'.`);
        } else if (Array.isArray(toolCalls) && toolCalls.length > 0) {
          functionalProbePassed = false;
          const returnedName = String(toolCalls[0]?.function?.name || '(unnamed)');
          notes.push(
            `Functional probe failed: '${modelName}' returned invalid tool call '${returnedName}' or malformed arguments (expected '${PROBE_TOOL_DEFINITION.name}' with non-empty string 'path').`
          );
        } else {
          functionalProbePassed = false;
          notes.push(
            `Functional probe failed: '${modelName}' responded without returning a structured tool call.`
          );
        }
      } else {
        functionalProbePassed = false;
        const errBody = await probeRes.text().catch(() => '');
        const serializedErr = safeSerializeBounded(errBody);
        rawResponseJson = serializedErr.text || null;
        rawResponseTruncated = serializedErr.truncated;
        probeError = `Functional probe failed with HTTP ${probeRes.status}${errBody ? `: ${redactSecrets(errBody).slice(0, 200)}` : ''}`;
        notes.push(probeError);
      }
    } catch (err) {
      probeExecuted = true;
      functionalProbePassed = false;
      probeError = this.formatFetchError(err, `Functional tool probe for '${modelName}'`);
      notes.push(probeError);
    }

    let warning: string | undefined;
    if (!functionalProbePassed) {
      if (advertisedToolSupport === true) {
        warning = `Warning: '${modelName}' advertises tool support in Ollama metadata, but it failed the live tool-calling probe. Do not use it for autonomous agent tasks; inspect the raw probe output below or choose a model that passes the probe.`;
      } else {
        warning = `Warning: '${modelName}' failed the tool-calling probe and cannot run autonomous agent tasks. Inspect the raw probe output below or choose a model with verified tool calling.`;
      }
    }

    return {
      model: modelName,
      supportsTools: functionalProbePassed,
      advertisedToolSupport,
      functionalProbePassed,
      probeExecuted,
      ...(probeError ? { error: probeError } : {}),
      notes: notes.join(' '),
      ...(warning ? { warning } : {}),
      rawProbe: {
        provider: this.name,
        model: modelName,
        endpoint: this.endpoint,
        httpStatus,
        advertisedCapabilities,
        templateHasTools,
        doneReason,
        assistantContent,
        toolCalls: rawToolCalls,
        rawResponseJson,
        rawResponseTruncated,
        error: probeError ?? null,
      },
    };
  }

  private buildChatRequestBody(request: ProviderMessageRequest, stream: boolean): Record<string, any> {
    const serializedMessages: Array<Record<string, any>> = [];
    if (request.systemInstruction) {
      serializedMessages.push({ role: 'system', content: request.systemInstruction });
    }

    for (const m of request.messages) {
      if (m.role === 'system' || m.role === 'user') {
        serializedMessages.push({ role: m.role, content: m.content });
      } else if (m.role === 'assistant') {
        serializedMessages.push({
          role: 'assistant',
          content: m.content,
          ...(m.toolCalls && m.toolCalls.length > 0
            ? {
                tool_calls: m.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: {
                    name: tc.name,
                    arguments: tc.arguments ?? {},
                  },
                })),
              }
            : {}),
        });
      } else if (m.role === 'tool') {
        if (m.toolResults.length > 0) {
          for (const tr of m.toolResults) {
            serializedMessages.push({
              role: 'tool',
              tool_name: tr.name,
              content: tr.result,
            });
          }
        } else if (m.content !== undefined) {
          serializedMessages.push({
            role: 'tool',
            content: m.content,
          });
        }
      }
    }

    const tools = request.tools?.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    return {
      model: request.model,
      messages: serializedMessages,
      ...(tools && tools.length > 0 ? { tools } : {}),
      stream,
      ...(request.maxOutputTokens ? { options: { num_predict: request.maxOutputTokens } } : {}),
    };
  }

  private normalizeOllamaToolCalls(rawCalls: any[], startIdx: number = 0): ProviderToolCall[] {
    return rawCalls.map((tc, idx) => ({
      id: String(tc.id || `ollama_call_${startIdx + idx}`),
      name: String(tc.function?.name || ''),
      arguments:
        tc.function?.arguments && typeof tc.function.arguments === 'object'
          ? tc.function.arguments
          : {},
    }));
  }

  async sendMessage(request: ProviderMessageRequest): Promise<ProviderMessageResponse> {
    const body = this.buildChatRequestBody(request, false);

    try {
      const res = await this.fetchNoRedirect(
        `${this.endpoint}/api/chat`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        request.abortSignal
      );

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Ollama /api/chat returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
      }

      const data: any = await res.json();
      const rawCalls: any[] = Array.isArray(data?.message?.tool_calls) ? data.message.tool_calls : [];
      const toolCalls = this.normalizeOllamaToolCalls(rawCalls);

      const promptTokens =
        typeof data?.prompt_eval_count === 'number' ? data.prompt_eval_count : undefined;
      const completionTokens =
        typeof data?.eval_count === 'number' ? data.eval_count : undefined;
      const tokensUsed =
        promptTokens !== undefined || completionTokens !== undefined
          ? (promptTokens || 0) + (completionTokens || 0)
          : undefined;

      return {
        content: typeof data?.message?.content === 'string' ? data.message.content : '',
        toolCalls,
        model: request.model,
        provider: this.name,
        tokensUsed,
        promptTokens,
        completionTokens,
      };
    } catch (err) {
      if (request.abortSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw createAbortError(
          this.formatFetchError(err, `Ollama sendMessage (${request.model})`, request.abortSignal)
        );
      }
      throw new Error(this.formatFetchError(err, `Ollama sendMessage (${request.model})`, request.abortSignal));
    }
  }

  async streamMessage(
    request: ProviderMessageRequest,
    onTextDelta: TextDeltaCallback
  ): Promise<ProviderMessageResponse> {
    const body = this.buildChatRequestBody(request, true);
    const streamCtrl = new StreamTimeoutController({
      idleTimeoutMs: this.timeoutMs,
      maxDurationMs: this.streamMaxDurationMs,
      label: `Ollama streamMessage (${request.model})`,
      externalSignal: request.abortSignal,
    });

    try {
      const res = await this.fetchFn(`${this.endpoint}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: streamCtrl.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        throw new Error(
          `HTTP redirect (${res.status}) blocked for Ollama endpoint (SSRF protection).`
        );
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Ollama /api/chat returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`);
      }

      if (!res.body) {
        // Fallback when mock/transport returns JSON without a ReadableStream body
        const data: any = await res.json();
        const rawCalls: any[] = Array.isArray(data?.message?.tool_calls) ? data.message.tool_calls : [];
        const content = typeof data?.message?.content === 'string' ? data.message.content : '';
        if (content) onTextDelta(content);
        const promptTokens =
          typeof data?.prompt_eval_count === 'number' ? data.prompt_eval_count : undefined;
        const completionTokens =
          typeof data?.eval_count === 'number' ? data.eval_count : undefined;
        const tokensUsed =
          promptTokens !== undefined || completionTokens !== undefined
            ? (promptTokens || 0) + (completionTokens || 0)
            : undefined;
        return {
          content,
          toolCalls: this.normalizeOllamaToolCalls(rawCalls),
          model: request.model,
          provider: this.name,
          tokensUsed,
          promptTokens,
          completionTokens,
        };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      const collectedToolCalls: ProviderToolCall[] = [];
      let promptTokens: number | undefined;
      let completionTokens: number | undefined;

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const chunk: any = JSON.parse(trimmed);
        if (chunk?.error) {
          throw new Error(String(chunk.error));
        }
        // Only emit user-facing message.content (never message.thinking or reasoning fields)
        if (typeof chunk?.message?.content === 'string' && chunk.message.content.length > 0) {
          content += chunk.message.content;
          onTextDelta(chunk.message.content);
        }
        if (Array.isArray(chunk?.message?.tool_calls) && chunk.message.tool_calls.length > 0) {
          collectedToolCalls.push(
            ...this.normalizeOllamaToolCalls(chunk.message.tool_calls, collectedToolCalls.length)
          );
        }
        if (typeof chunk?.prompt_eval_count === 'number') {
          promptTokens = chunk.prompt_eval_count;
        }
        if (typeof chunk?.eval_count === 'number') {
          completionTokens = chunk.eval_count;
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          streamCtrl.resetIdle();
          buffer += decoder.decode(value, { stream: true });
          let newlineIdx = buffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = buffer.slice(0, newlineIdx);
            buffer = buffer.slice(newlineIdx + 1);
            processLine(line);
            newlineIdx = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          processLine(buffer);
        }
      } finally {
        if (streamCtrl.signal.aborted) {
          reader.cancel().catch(() => undefined);
        }
      }

      const tokensUsed =
        promptTokens !== undefined || completionTokens !== undefined
          ? (promptTokens || 0) + (completionTokens || 0)
          : undefined;

      return {
        content,
        toolCalls: collectedToolCalls,
        model: request.model,
        provider: this.name,
        tokensUsed,
        promptTokens,
        completionTokens,
      };
    } catch (err) {
      if (streamCtrl.abortedExternally || request.abortSignal?.aborted) {
        throw createAbortError(`Ollama streamMessage (${request.model}) cancelled.`);
      }
      if (streamCtrl.timedOutKind && err instanceof Error) {
        throw new Error(redactSecrets(err.message));
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw createAbortError(
          this.formatFetchError(err, `Ollama streamMessage (${request.model})`, request.abortSignal)
        );
      }
      throw new Error(
        this.formatFetchError(err, `Ollama streamMessage (${request.model})`, request.abortSignal)
      );
    } finally {
      streamCtrl.dispose();
    }
  }
}
