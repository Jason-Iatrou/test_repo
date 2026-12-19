import express, { type Response } from 'express';
import type Database from 'better-sqlite3';
import { DEFAULT_GEMINI_MODEL, GeminiProvider, OllamaProvider, type ModelProvider } from '../providers.js';
import { SandboxError } from '../sandbox.js';
import {
  OllamaEndpointError,
  WorkspaceAuthorizationError,
  WorkspacePolicy,
  redactSecrets,
  validateOllamaEndpoint,
} from '../security.js';
import { SessionService, type SessionRecord } from '../sessionService.js';
import { ApprovalError, ApprovalManager } from './approvalManager.js';
import { ContextManager } from './contextManager.js';
import {
  AgentOrchestrator,
  OrchestratorError,
  type ProviderResolver,
  type ReconciliationEntry,
} from './orchestrator.js';
import { PlanningService } from './planningService.js';
import { isTerminalAgentState } from './stateMachine.js';
import {
  TaskEventBus,
  TaskEventService,
  formatSseFrame,
  type TaskEventEnvelope,
} from './taskEvents.js';
import {
  TaskConflictError,
  TaskNotFoundError,
  TaskStore,
  type AgentTaskLimits,
  type PermissionMode,
} from './taskStore.js';
import { ToolRegistry } from './toolRegistry.js';
import { createDefaultToolRegistry } from './tools.js';

const VALID_PERMISSION_MODES = new Set<PermissionMode>([
  'read_only',
  'approval_required',
  'autonomous_editing',
]);

const VALID_PROVIDERS = new Set(['gemini', 'ollama']);
export const DEFAULT_OLLAMA_ENDPOINT = 'http://localhost:11434';
export const APP_SETTING_OLLAMA_ENDPOINT = 'ollama_endpoint';

export interface AgentRouterDependencies {
  database: Database.Database;
  workspacePolicy: WorkspacePolicy;
  providerResolver?: ProviderResolver;
  verifyCapabilities?: boolean;
  geminiProviderFactory?: (apiKey?: string) => GeminiProvider;
  ollamaProviderFactory?: (endpoint: string) => OllamaProvider;
  ollamaEndpointValidator?: (endpoint: string) => Promise<string>;
  eventService?: TaskEventService;
  maxSseStreams?: number;
  sseQueueLimit?: number;
  sseHeartbeatMs?: number;
}

export interface AgentServicesBundle {
  sessionService: SessionService;
  taskStore: TaskStore;
  taskEventService: TaskEventService;
  toolRegistry: ToolRegistry;
  approvalManager: ApprovalManager;
  contextManager: ContextManager;
  planningService: PlanningService;
  orchestrator: AgentOrchestrator;
}

export function resolveConfiguredOllamaEndpoint(
  taskStore: TaskStore,
  session?: Pick<SessionRecord, 'ollama_endpoint'> | null
): { endpoint: string; source: 'session' | 'app_settings' | 'env' | 'default' } {
  if (session?.ollama_endpoint && session.ollama_endpoint.trim()) {
    return { endpoint: session.ollama_endpoint.trim(), source: 'session' };
  }
  const saved = taskStore.getAppSetting(APP_SETTING_OLLAMA_ENDPOINT);
  if (saved && saved.trim()) {
    return { endpoint: saved.trim(), source: 'app_settings' };
  }
  if (process.env.OLLAMA_ENDPOINT && process.env.OLLAMA_ENDPOINT.trim()) {
    return { endpoint: process.env.OLLAMA_ENDPOINT.trim(), source: 'env' };
  }
  return { endpoint: DEFAULT_OLLAMA_ENDPOINT, source: 'default' };
}

export function createDefaultProviderResolver(options?: {
  taskStore?: TaskStore;
  sessionService?: SessionService;
  geminiProviderFactory?: (apiKey?: string) => GeminiProvider;
  ollamaProviderFactory?: (endpoint: string) => OllamaProvider;
  ollamaEndpointValidator?: (endpoint: string) => Promise<string>;
}): ProviderResolver {
  const geminiFactory = options?.geminiProviderFactory ?? ((apiKey?: string) => new GeminiProvider({ apiKey }));
  const ollamaFactory = options?.ollamaProviderFactory ?? ((endpoint: string) => new OllamaProvider({ endpoint }));
  const validateEndpoint = options?.ollamaEndpointValidator ?? ((ep: string) => validateOllamaEndpoint(ep));

  return async (
    providerName: string,
    _modelName: string,
    context?: { sessionId?: string; taskId?: string }
  ): Promise<ModelProvider> => {
    if (providerName === 'ollama') {
      const session =
        context?.sessionId && options?.sessionService
          ? options.sessionService.getSession(context.sessionId)
          : undefined;
      const raw = options?.taskStore
        ? resolveConfiguredOllamaEndpoint(options.taskStore, session).endpoint
        : session?.ollama_endpoint || process.env.OLLAMA_ENDPOINT || DEFAULT_OLLAMA_ENDPOINT;
      const validated = await validateEndpoint(raw);
      return ollamaFactory(validated);
    }
    if (providerName === 'gemini') {
      return geminiFactory();
    }
    throw new OrchestratorError(`Unsupported provider '${providerName}'. Expected 'gemini' or 'ollama'.`, 400);
  };
}

function sendAgentError(res: Response, err: unknown): Response {
  if (err instanceof TaskNotFoundError) {
    return res.status(404).json({ error: redactSecrets(err.message) });
  }
  if (err instanceof TaskConflictError) {
    return res.status(409).json({ error: redactSecrets(err.message) });
  }
  if (err instanceof OllamaEndpointError) {
    return res.status(err.statusCode).json({ error: redactSecrets(err.message) });
  }
  if (err instanceof ApprovalError || err instanceof OrchestratorError) {
    const payload: Record<string, unknown> = { error: redactSecrets(err.message) };
    if (err instanceof OrchestratorError && err.details !== undefined) {
      payload.details = err.details;
    }
    return res.status(err.statusCode).json(payload);
  }
  if (err instanceof WorkspaceAuthorizationError || err instanceof SandboxError) {
    return res.status(403).json({ error: redactSecrets(err.message) });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return res.status(400).json({ error: redactSecrets(msg || 'Invalid agent request.') });
}

function parsePermissionMode(value: unknown): PermissionMode | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !VALID_PERMISSION_MODES.has(value as PermissionMode)) {
    throw new OrchestratorError(
      `Invalid permissionMode. Expected one of: read_only, approval_required, autonomous_editing.`,
      400
    );
  }
  return value as PermissionMode;
}

function parseLimits(raw: unknown): AgentTaskLimits | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OrchestratorError('Task limits must be an object.', 400);
  }
  const obj = raw as Record<string, unknown>;
  const limits: AgentTaskLimits = {};
  const numericFields: Array<[keyof AgentTaskLimits, string]> = [
    ['maxIterations', 'maxIterations'],
    ['maxToolCalls', 'maxToolCalls'],
    ['maxDurationMs', 'maxDurationMs'],
    ['maxContextTokens', 'maxContextTokens'],
    ['maxToolOutputChars', 'maxToolOutputChars'],
  ];
  for (const [key, label] of numericFields) {
    if (obj[key] !== undefined) {
      const val = obj[key];
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 1) {
        throw new OrchestratorError(`Limit '${label}' must be a positive integer.`, 400);
      }
      limits[key] = Math.floor(val);
    }
  }
  return limits;
}

export function createAgentRouter(deps: AgentRouterDependencies): {
  router: express.Router;
  services: AgentServicesBundle;
} {
  const sessionService = new SessionService(deps.database);
  const taskEventService =
    deps.eventService ??
    new TaskEventService(deps.database, {
      bus: new TaskEventBus({
        maxStreams: deps.maxSseStreams,
        queueLimit: deps.sseQueueLimit,
      }),
    });
  const sseHeartbeatMs = Math.max(50, deps.sseHeartbeatMs ?? 15_000);
  const taskStore = new TaskStore(deps.database, undefined, taskEventService);
  const toolRegistry = createDefaultToolRegistry();
  const approvalManager = new ApprovalManager(taskStore);
  const contextManager = new ContextManager(taskStore);
  const planningService = new PlanningService(taskStore, toolRegistry);
  const geminiFactory = deps.geminiProviderFactory ?? ((apiKey?: string) => new GeminiProvider({ apiKey }));
  const ollamaFactory = deps.ollamaProviderFactory ?? ((endpoint: string) => new OllamaProvider({ endpoint }));
  const validateEndpoint = deps.ollamaEndpointValidator ?? ((ep: string) => validateOllamaEndpoint(ep));

  const providerResolver =
    deps.providerResolver ??
    createDefaultProviderResolver({
      taskStore,
      sessionService,
      geminiProviderFactory: geminiFactory,
      ollamaProviderFactory: ollamaFactory,
      ollamaEndpointValidator: validateEndpoint,
    });

  const orchestrator = new AgentOrchestrator({
    taskStore,
    toolRegistry,
    approvalManager,
    contextManager,
    planningService,
    sessionService,
    providerResolver,
    verifyCapabilities: deps.verifyCapabilities ?? true,
  });

  const router = express.Router();

  // Provider configuration & dynamic model discovery
  router.get('/providers/status', (_req, res) => {
    const geminiKey = process.env.GEMINI_API_KEY;
    const geminiConfigured = Boolean(geminiKey && geminiKey.trim() && geminiKey !== 'MY_GEMINI_API_KEY');
    const resolvedOllama = resolveConfiguredOllamaEndpoint(taskStore);
    const configuredOllamaEndpoint = taskStore.getAppSetting(APP_SETTING_OLLAMA_ENDPOINT);
    const allowedHosts = process.env.OPENCODE_ALLOWED_OLLAMA_HOSTS
      ? process.env.OPENCODE_ALLOWED_OLLAMA_HOSTS.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    return res.json({
      gemini: {
        configured: geminiConfigured,
        defaultModel: DEFAULT_GEMINI_MODEL,
      },
      ollama: {
        endpoint: resolvedOllama.endpoint,
        configuredEndpoint: configuredOllamaEndpoint,
        source: resolvedOllama.source,
        allowedHostsConfigured: allowedHosts.length > 0,
      },
    });
  });

  router.get('/providers/ollama/config', (_req, res) => {
    const resolved = resolveConfiguredOllamaEndpoint(taskStore);
    const configuredEndpoint = taskStore.getAppSetting(APP_SETTING_OLLAMA_ENDPOINT);
    const allowedHosts = process.env.OPENCODE_ALLOWED_OLLAMA_HOSTS
      ? process.env.OPENCODE_ALLOWED_OLLAMA_HOSTS.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    return res.json({
      endpoint: resolved.endpoint,
      configuredEndpoint,
      source: resolved.source,
      allowedHostsConfigured: allowedHosts.length > 0,
    });
  });

  router.put('/providers/ollama/config', async (req, res) => {
    try {
      const body = req.body ?? {};
      const rawEndpoint = body.endpoint;
      if (rawEndpoint === null || (typeof rawEndpoint === 'string' && rawEndpoint.trim() === '')) {
        taskStore.setAppSetting(APP_SETTING_OLLAMA_ENDPOINT, null);
        orchestrator.clearCapabilityCache();
        const resolved = resolveConfiguredOllamaEndpoint(taskStore);
        return res.json({
          endpoint: resolved.endpoint,
          configuredEndpoint: null,
          source: resolved.source,
        });
      }
      if (typeof rawEndpoint !== 'string') {
        return res.status(400).json({ error: "Field 'endpoint' must be a URL string or null." });
      }
      const validated = await validateEndpoint(rawEndpoint);
      taskStore.setAppSetting(APP_SETTING_OLLAMA_ENDPOINT, validated);
      orchestrator.clearCapabilityCache();
      return res.json({
        endpoint: validated,
        configuredEndpoint: validated,
        source: 'app_settings',
      });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  router.get('/providers/ollama/models', async (req, res) => {
    try {
      const queryEndpoint =
        typeof req.query.endpoint === 'string' && req.query.endpoint.trim()
          ? req.query.endpoint.trim()
          : undefined;
      const rawEndpoint = queryEndpoint ?? resolveConfiguredOllamaEndpoint(taskStore).endpoint;
      const validated = await validateEndpoint(rawEndpoint);
      const prov = ollamaFactory(validated);
      const models = await prov.listModels();
      return res.json({ provider: 'ollama', endpoint: validated, models });
    } catch (err: any) {
      if (err instanceof OllamaEndpointError) {
        return sendAgentError(res, err);
      }
      return res.status(502).json({
        error: redactSecrets(err?.message || 'Failed to list Ollama models.'),
      });
    }
  });

  router.get('/providers/gemini/models', async (_req, res) => {
    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
        return res.status(400).json({
          error: 'Gemini API key is not configured on the server.',
        });
      }
      const prov = geminiFactory(apiKey);
      const models = await prov.listModels();
      return res.json({
        provider: 'gemini',
        defaultModel: DEFAULT_GEMINI_MODEL,
        models,
      });
    } catch (err: any) {
      return res.status(502).json({
        error: redactSecrets(err?.message || 'Failed to list Gemini models.'),
      });
    }
  });

  // List sessions (optionally filtered by projectId)
  router.get('/sessions', (req, res) => {
    try {
      const projectId =
        typeof req.query.projectId === 'string' && req.query.projectId.trim()
          ? req.query.projectId.trim()
          : undefined;
      if (projectId && !sessionService.getProject(projectId)) {
        return res.status(404).json({ error: `Project '${projectId}' not found.` });
      }
      const sessions = sessionService.listSessions(projectId).map((s) => ({
        ...s,
        tokenUsage: taskStore.getSessionTokenSummary(s.id),
      }));
      return res.json({ sessions });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // List sessions for a specific project
  router.get('/projects/:id/sessions', (req, res) => {
    try {
      const project = sessionService.getProject(req.params.id);
      if (!project) {
        return res.status(404).json({ error: `Project '${req.params.id}' not found.` });
      }
      const sessions = sessionService.listSessions(project.id).map((s) => ({
        ...s,
        tokenUsage: taskStore.getSessionTokenSummary(s.id),
      }));
      return res.json({ projectId: project.id, sessions });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Create a session bound to an authorized project
  router.post('/sessions', async (req, res) => {
    try {
      const body = req.body ?? {};
      const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
      if (!projectId) {
        return res.status(400).json({ error: "Field 'projectId' is required." });
      }

      const project = sessionService.getProject(projectId);
      if (!project) {
        return res.status(404).json({ error: `Project '${projectId}' not found.` });
      }

      deps.workspacePolicy.authorizeWorkspacePath(project.root_path);

      const provider =
        typeof body.provider === 'string' && body.provider.trim()
          ? body.provider.trim()
          : 'gemini';
      if (!VALID_PROVIDERS.has(provider)) {
        return res.status(400).json({ error: "Invalid provider. Expected 'gemini' or 'ollama'." });
      }

      const model =
        typeof body.model === 'string' && body.model.trim()
          ? body.model.trim()
          : provider === 'gemini'
            ? DEFAULT_GEMINI_MODEL
            : '';
      if (!model) {
        return res.status(400).json({ error: "Field 'model' is required when provider is 'ollama'." });
      }

      let ollamaEndpoint: string | null = null;
      if (body.ollamaEndpoint !== undefined && body.ollamaEndpoint !== null && body.ollamaEndpoint !== '') {
        if (typeof body.ollamaEndpoint !== 'string') {
          return res.status(400).json({ error: "Field 'ollamaEndpoint' must be a URL string or null." });
        }
        ollamaEndpoint = await validateEndpoint(body.ollamaEndpoint);
      }

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : 'Agent Session';
      const permissionMode = parsePermissionMode(body.permissionMode) ?? 'approval_required';

      const session = sessionService.createSession(
        projectId,
        title,
        provider,
        model,
        undefined,
        permissionMode,
        ollamaEndpoint
      );

      return res.status(201).json({ session });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Switch provider/model (and optional validated Ollama endpoint) for an existing session
  router.patch('/sessions/:id/provider', async (req, res) => {
    try {
      const existing = sessionService.getSession(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: `Session '${req.params.id}' not found.` });
      }

      const body = req.body ?? {};
      const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
      if (!VALID_PROVIDERS.has(provider)) {
        return res.status(400).json({ error: "Invalid provider. Expected 'gemini' or 'ollama'." });
      }

      const model =
        typeof body.model === 'string' && body.model.trim()
          ? body.model.trim()
          : provider === 'gemini'
            ? DEFAULT_GEMINI_MODEL
            : '';
      if (!model) {
        return res.status(400).json({ error: "Field 'model' is required when provider is 'ollama'." });
      }

      let ollamaEndpoint: string | null | undefined = undefined;
      if (body.ollamaEndpoint !== undefined) {
        if (body.ollamaEndpoint === null || (typeof body.ollamaEndpoint === 'string' && !body.ollamaEndpoint.trim())) {
          ollamaEndpoint = null;
        } else if (typeof body.ollamaEndpoint === 'string') {
          ollamaEndpoint = await validateEndpoint(body.ollamaEndpoint);
        } else {
          return res.status(400).json({ error: "Field 'ollamaEndpoint' must be a URL string or null." });
        }
      }

      const session = sessionService.switchSessionProvider(existing.id, provider, model, ollamaEndpoint);
      return res.json({
        session,
        tokenUsage: taskStore.getSessionTokenSummary(session.id),
      });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Get session metadata, tasks, and messages
  router.get('/sessions/:id', (req, res) => {
    const session = sessionService.getSession(req.params.id);
    if (!session) {
      return res.status(404).json({ error: `Session '${req.params.id}' not found.` });
    }
    const tasks = taskStore.listTasksForSession(session.id);
    const messages = sessionService.getSessionMessages(session.id).map((m) => ({
      ...m,
      content: redactSecrets(m.content),
      tool_calls: m.tool_calls ? redactSecrets(m.tool_calls) : m.tool_calls,
      tool_results: m.tool_results ? redactSecrets(m.tool_results) : m.tool_results,
      raw_steps: m.raw_steps ? redactSecrets(m.raw_steps) : m.raw_steps,
    }));
    const tokenUsage = taskStore.getSessionTokenSummary(session.id);
    return res.json({ session, tasks, messages, tokenUsage });
  });

  // Inspect session context snapshots
  router.get('/sessions/:id/context', (req, res) => {
    const session = sessionService.getSession(req.params.id);
    if (!session) {
      return res.status(404).json({ error: `Session '${req.params.id}' not found.` });
    }
    const snapshots = taskStore.getContextSnapshotsForSession(session.id);
    const messages = sessionService.getSessionMessages(session.id);
    return res.json({
      sessionId: session.id,
      messagesCount: messages.length,
      snapshots,
      latestSnapshot: snapshots.length > 0 ? snapshots[snapshots.length - 1] : null,
    });
  });

  // Create a new agent task in 'pending' state
  router.post('/tasks', (req, res) => {
    try {
      const body = req.body ?? {};
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
      if (!sessionId) {
        return res.status(400).json({ error: "Field 'sessionId' is required." });
      }
      if (!goal) {
        return res.status(400).json({ error: "Field 'goal' must be a non-empty string." });
      }

      const session = sessionService.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: `Session '${sessionId}' not found.` });
      }
      const project = sessionService.getProject(session.project_id);
      if (!project) {
        return res.status(404).json({ error: `Project '${session.project_id}' not found.` });
      }
      deps.workspacePolicy.authorizeWorkspacePath(project.root_path);

      const provider =
        body.provider !== undefined
          ? typeof body.provider === 'string' && VALID_PROVIDERS.has(body.provider.trim())
            ? body.provider.trim()
            : (() => {
                throw new OrchestratorError("Invalid provider. Expected 'gemini' or 'ollama'.", 400);
              })()
          : undefined;
      const model =
        body.model !== undefined
          ? typeof body.model === 'string' && body.model.trim()
            ? body.model.trim()
            : (() => {
                throw new OrchestratorError("Field 'model' must be a non-empty string.", 400);
              })()
          : undefined;
      const permissionMode = parsePermissionMode(body.permissionMode);
      const limits = parseLimits(body.limits);

      const task = taskStore.createTask({
        sessionId,
        goal,
        permissionMode,
        provider,
        model,
        limits,
      });

      return res.status(201).json({ task });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Start task execution
  router.post('/tasks/:id/start', async (req, res) => {
    try {
      const task = await orchestrator.startTask(req.params.id);
      const plan = taskStore.getPlanByTask(task.id) ?? null;
      const transitions = taskStore.getTransitionsForTask(task.id);
      const fileModifications = taskStore.getFileModificationsForTask(task.id);
      const pendingApprovals = approvalManager.getPendingApprovalsForTask(task.id);
      const tokenUsage = taskStore.getTaskTokenUsage(task.id);
      return res.json({
        task,
        plan,
        transitions,
        fileModifications,
        pendingApprovals,
        tokenUsage,
      });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Fetch task status & metadata
  router.get('/tasks/:id', (req, res) => {
    const task = taskStore.getTask(req.params.id);
    if (!task) {
      return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
    }
    const transitions = taskStore.getTransitionsForTask(task.id);
    const fileModifications = taskStore.getFileModificationsForTask(task.id);
    const pendingApprovals = approvalManager.getPendingApprovalsForTask(task.id);
    const tokenUsage = taskStore.getTaskTokenUsage(task.id);
    return res.json({
      task,
      transitions,
      fileModifications,
      pendingApprovals,
      tokenUsage,
    });
  });

  // Stream real execution events and live model deltas for a task over SSE.
  // Auth is enforced by createApiSecurityMiddleware on /api before this handler runs.
  router.get('/tasks/:id/events', (req, res) => {
    const task = taskStore.getTask(req.params.id);
    if (!task) {
      return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
    }

    const rawLastEventId = req.headers['last-event-id'];
    let lastEventId = 0;
    if (typeof rawLastEventId === 'string' && rawLastEventId.trim() !== '') {
      const parsed = Number(rawLastEventId.trim());
      if (!Number.isInteger(parsed) || parsed < 0) {
        return res.status(400).json({ error: "Invalid 'Last-Event-ID' header." });
      }
      lastEventId = parsed;
    }

    let closed = false;
    let replaying = true;
    const deliveredIds = new Set<number>();
    const liveBuffer: TaskEventEnvelope[] = [];
    let heartbeatTimer: NodeJS.Timeout | undefined;
    let unsubscribe: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (unsubscribe) {
        const unsub = unsubscribe;
        unsubscribe = null;
        unsub();
      }
      liveBuffer.length = 0;
    };

    const closeStream = () => {
      if (closed) return;
      cleanup();
      if (!res.writableEnded) {
        res.end();
      }
    };

    const writeEvent = (event: TaskEventEnvelope) => {
      if (closed || res.writableEnded || res.destroyed) return;
      if (event.id !== undefined) {
        if (deliveredIds.has(event.id)) return;
        deliveredIds.add(event.id);
      }
      const ok = res.write(formatSseFrame(event));
      if (!ok && event.type !== 'stream.end') {
        // Backpressure is allowed briefly; slow clients are disconnected by TaskEventBus queueLimit.
      }
      if (event.type === 'stream.end') {
        closeStream();
      }
    };

    // Subscribe BEFORE reading backlog so no durable event can fall into a race gap.
    const subscription = taskEventService.bus.subscribe(task.id, {
      queueLimit: deps.sseQueueLimit,
      deliver: (event) => {
        if (closed) return;
        if (replaying) {
          liveBuffer.push(event);
          return;
        }
        writeEvent(event);
      },
      onOverflow: () => {
        // Drop overflowing slow client so it reconnects and replays from Last-Event-ID.
        closeStream();
      },
    });

    if (!subscription) {
      return res.status(503).json({
        error: 'Too many concurrent event streams open. Retry shortly.',
      });
    }
    unsubscribe = subscription.unsubscribe;

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    // Replay durable events after Last-Event-ID
    const replayBatch = taskEventService.getEventsAfter(task.id, lastEventId, 500);
    for (const ev of replayBatch) {
      if (closed) return;
      writeEvent(ev);
    }
    if (closed) return;

    replaying = false;
    while (!closed && liveBuffer.length > 0) {
      const next = liveBuffer.shift()!;
      if (next.id !== undefined && next.id <= lastEventId) continue;
      writeEvent(next);
    }
    if (closed) return;

    // If task is already in a terminal state (e.g., client reconnected after stream.end), close cleanly.
    const currentTask = taskStore.getTask(task.id);
    if (!currentTask || isTerminalAgentState(currentTask.state)) {
      closeStream();
      return;
    }

    // Keep open during executing, awaiting_approval, and paused_recovery with periodic heartbeats.
    heartbeatTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      res.write(': keep-alive\n\n');
    }, sseHeartbeatMs);
    heartbeatTimer.unref?.();
  });

  // Fetch task execution plan & step items
  router.get('/tasks/:id/plan', (req, res) => {
    const task = taskStore.getTask(req.params.id);
    if (!task) {
      return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
    }
    const planBundle = taskStore.getPlanByTask(task.id);
    if (!planBundle) {
      return res.status(404).json({ error: `No execution plan recorded yet for task '${task.id}'.` });
    }
    return res.json(planBundle);
  });

  // Fetch execution journal, structured logs, state transitions, and file modifications
  router.get('/tasks/:id/history', (req, res) => {
    const task = taskStore.getTask(req.params.id);
    if (!task) {
      return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
    }
    const journal = taskStore.getJournal().getJournalForTask(task.id);
    const logs = taskStore.getLogsForTask(task.id);
    const transitions = taskStore.getTransitionsForTask(task.id);
    const fileModifications = taskStore.getFileModificationsForTask(task.id);
    return res.json({
      task,
      journal,
      logs,
      transitions,
      fileModifications,
    });
  });

  // Fetch tool executions and approval requests for a task
  router.get('/tasks/:id/tools', (req, res) => {
    const task = taskStore.getTask(req.params.id);
    if (!task) {
      return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
    }
    const toolExecutions = taskStore.getToolExecutionsForTask(task.id);
    const approvals = approvalManager.listApprovalsForTask(task.id);
    return res.json({
      taskId: task.id,
      toolExecutions,
      approvals,
    });
  });

  // Fetch context snapshots for a task
  router.get('/tasks/:id/context', (req, res) => {
    const task = taskStore.getTask(req.params.id);
    if (!task) {
      return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
    }
    const snapshots = taskStore.getContextSnapshotsForTask(task.id);
    return res.json({
      taskId: task.id,
      snapshots,
      latest: snapshots.length > 0 ? snapshots[snapshots.length - 1] : null,
    });
  });

  // Inspect outcome_unknown operations & expected-vs-actual disk reconciliation diagnostics
  router.get('/tasks/:id/reconciliation', (req, res) => {
    try {
      const task = taskStore.getTask(req.params.id);
      if (!task) {
        return res.status(404).json({ error: `Task '${req.params.id}' not found.` });
      }
      const diagnostics = orchestrator.getUnknownOperationsDiagnostics(task.id);
      return res.json({
        taskId: task.id,
        state: task.state,
        unknownCount: diagnostics.length,
        diagnostics,
      });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Approve a pending action
  router.post('/approvals/:id/approve', (req, res) => {
    try {
      const body = req.body ?? {};
      if (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || !body.sessionId.trim())) {
        return res.status(400).json({ error: "Field 'sessionId' must be a non-empty string when provided." });
      }
      const existing = approvalManager.getApproval(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: `Approval request '${req.params.id}' not found.` });
      }
      if (typeof body.taskId === 'string' && body.taskId.trim() && body.taskId.trim() !== existing.task_id) {
        return res.status(403).json({ error: 'Unauthorized: approval request does not belong to specified task.' });
      }

      const headerSessionId =
        typeof req.headers['x-session-id'] === 'string' && req.headers['x-session-id'].trim()
          ? req.headers['x-session-id'].trim()
          : undefined;
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : headerSessionId;

      const taskId =
        typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined;

      const approval = approvalManager.decideApproval({
        approvalId: req.params.id,
        decision: 'approved',
        sessionId,
        taskId,
        decidedBy: typeof body.decidedBy === 'string' && body.decidedBy.trim() ? body.decidedBy.trim() : 'operator',
        note: typeof body.note === 'string' ? body.note : undefined,
      });

      const task = taskStore.getTask(approval.task_id) ?? null;
      return res.json({ approval, task });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Reject a pending action
  router.post('/approvals/:id/reject', (req, res) => {
    try {
      const body = req.body ?? {};
      if (body.sessionId !== undefined && (typeof body.sessionId !== 'string' || !body.sessionId.trim())) {
        return res.status(400).json({ error: "Field 'sessionId' must be a non-empty string when provided." });
      }
      const existing = approvalManager.getApproval(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: `Approval request '${req.params.id}' not found.` });
      }
      if (typeof body.taskId === 'string' && body.taskId.trim() && body.taskId.trim() !== existing.task_id) {
        return res.status(403).json({ error: 'Unauthorized: approval request does not belong to specified task.' });
      }

      const headerSessionId =
        typeof req.headers['x-session-id'] === 'string' && req.headers['x-session-id'].trim()
          ? req.headers['x-session-id'].trim()
          : undefined;
      const sessionId =
        typeof body.sessionId === 'string' && body.sessionId.trim()
          ? body.sessionId.trim()
          : headerSessionId;
      const taskId =
        typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined;

      const approval = approvalManager.decideApproval({
        approvalId: req.params.id,
        decision: 'rejected',
        sessionId,
        taskId,
        decidedBy: typeof body.decidedBy === 'string' && body.decidedBy.trim() ? body.decidedBy.trim() : 'operator',
        note: typeof body.note === 'string' ? body.note : undefined,
      });

      const task = taskStore.getTask(approval.task_id) ?? null;
      return res.json({ approval, task });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Cancel a running or paused task
  router.post('/tasks/:id/cancel', (req, res) => {
    try {
      const body = req.body ?? {};
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : 'Cancelled by operator.';
      const task = orchestrator.cancelTask(req.params.id, reason);
      return res.json({ task });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  // Resume a task after approval or crash recovery
  router.post('/tasks/:id/resume', async (req, res) => {
    try {
      const body = req.body ?? {};
      let reconciliations: ReconciliationEntry[] | undefined;

      if (body.reconciliations !== undefined) {
        if (!Array.isArray(body.reconciliations)) {
          return res.status(400).json({ error: "Field 'reconciliations' must be an array." });
        }
        reconciliations = body.reconciliations.map((item: any, idx: number) => {
          if (
            !item ||
            typeof item !== 'object' ||
            typeof item.operationId !== 'string' ||
            !item.operationId.trim() ||
            (item.resolution !== 'succeeded' && item.resolution !== 'failed')
          ) {
            throw new OrchestratorError(
              `Invalid reconciliation entry at index ${idx}: requires non-empty operationId and resolution ('succeeded' | 'failed').`,
              400
            );
          }
          return {
            operationId: item.operationId.trim(),
            resolution: item.resolution,
            note: typeof item.note === 'string' ? item.note : undefined,
          };
        });
      }

      const task = await orchestrator.resumeTask(req.params.id, { reconciliations });
      const plan = taskStore.getPlanByTask(task.id) ?? null;
      const transitions = taskStore.getTransitionsForTask(task.id);
      const fileModifications = taskStore.getFileModificationsForTask(task.id);
      const pendingApprovals = approvalManager.getPendingApprovalsForTask(task.id);
      const tokenUsage = taskStore.getTaskTokenUsage(task.id);

      return res.json({
        task,
        plan,
        transitions,
        fileModifications,
        pendingApprovals,
        tokenUsage,
      });
    } catch (err) {
      return sendAgentError(res, err);
    }
  });

  return {
    router,
    services: {
      sessionService,
      taskStore,
      taskEventService,
      toolRegistry,
      approvalManager,
      contextManager,
      planningService,
      orchestrator,
    },
  };
}
