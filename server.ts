import 'dotenv/config';
import crypto from 'crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import type Database from 'better-sqlite3';
import { createServer as createViteServer } from 'vite';
import { getDefaultDb } from './server/db.js';
import { FilesystemSandbox, SandboxError } from './server/sandbox.js';
import { DEFAULT_GEMINI_MODEL, GeminiProvider, OllamaProvider } from './server/providers.js';
import type { ProviderResolver } from './server/agent/orchestrator.js';
import { createAgentRouter, resolveConfiguredOllamaEndpoint } from './server/agent/routes.js';
import { TaskEventService } from './server/agent/taskEvents.js';
import { TaskStore } from './server/agent/taskStore.js';
import {
  ApiAuthManager,
  OllamaEndpointError,
  WorkspaceAuthorizationError,
  WorkspacePolicy,
  createApiSecurityMiddleware,
  redactSecrets,
  validateOllamaEndpoint,
} from './server/security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface AppDependencies {
  database?: Database.Database;
  authManager?: ApiAuthManager;
  workspacePolicy?: WorkspacePolicy;
  providerResolver?: ProviderResolver;
  verifyCapabilities?: boolean;
  geminiProviderFactory?: (apiKey?: string) => GeminiProvider;
  ollamaProviderFactory?: (endpoint: string) => OllamaProvider;
  ollamaEndpointValidator?: (endpoint: string) => Promise<string>;
  maxSseStreams?: number;
  sseQueueLimit?: number;
  sseHeartbeatMs?: number;
}

/**
 * Blocks direct HTTP access to server source, database files, environment files,
 * and repo metadata before Vite or static middleware can serve them.
 */
export function createDevFileGuard() {
  const blockedSegments = new Set([
    '.opencode',
    '.git',
    'server',
    'server.ts',
    'package.json',
    'package-lock.json',
    'bun.lock',
    'tsconfig.json',
    'vite.config.ts',
    'security.md',
    'metadata.json',
  ]);

  return (req: Request, res: Response, next: NextFunction) => {
    const rawPath = (req.originalUrl || req.url || req.path).split('?')[0];
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return res.status(400).json({ error: 'Malformed request path.' });
    }

    const normalized = path.posix.normalize(decodedPath).toLowerCase();
    const segments = normalized.split('/').filter(Boolean);

    const isBlocked =
      segments.some(
        (seg) =>
          blockedSegments.has(seg) ||
          seg.startsWith('.env') ||
          (seg.startsWith('tsconfig.') && seg.endsWith('.json'))
      ) ||
      normalized.endsWith('.db') ||
      normalized.endsWith('.db-wal') ||
      normalized.endsWith('.db-shm') ||
      normalized.endsWith('.sqlite');

    if (isBlocked) {
      return res.status(403).json({ error: 'Forbidden.' });
    }

    return next();
  };
}

export function createApiApp(deps: AppDependencies = {}) {
  const database = deps.database ?? getDefaultDb();
  const authManager = deps.authManager ?? new ApiAuthManager();
  const workspacePolicy = deps.workspacePolicy ?? new WorkspacePolicy();

  const app = express();

  // 1. Authenticate and validate Host/Origin BEFORE parsing request bodies
  app.use('/api', createApiSecurityMiddleware(authManager));

  // 2. Parse JSON bodies only after authentication succeeds
  app.use('/api', express.json({ limit: '1mb' }));

  // Public health probe (no sensitive paths or credentials)
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  const geminiFactory = deps.geminiProviderFactory ?? ((apiKey?: string) => new GeminiProvider({ apiKey }));
  const ollamaFactory = deps.ollamaProviderFactory ?? ((endpoint: string) => new OllamaProvider({ endpoint }));
  const validateEndpoint = deps.ollamaEndpointValidator ?? ((ep: string) => validateOllamaEndpoint(ep));
  const rootTaskStore = new TaskStore(database);

  // Test provider connection & capability probing (API key kept in memory only, never persisted)
  app.post('/api/providers/test', async (req, res) => {
    const { provider, endpoint, apiKey, model } = req.body ?? {};
    const providedSecret = typeof apiKey === 'string' ? apiKey : undefined;

    try {
      if (provider === 'gemini') {
        const prov = geminiFactory(providedSecret);
        const selectedModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_GEMINI_MODEL;
        const conn = await prov.testConnection(selectedModel);
        const caps = await prov.probeCapabilities(selectedModel);
        return res.json({ connection: conn, capabilities: caps });
      }

      if (provider === 'ollama') {
        const rawEndpoint =
          typeof endpoint === 'string' && endpoint.trim()
            ? endpoint.trim()
            : resolveConfiguredOllamaEndpoint(rootTaskStore).endpoint;
        const validatedEndpoint = await validateEndpoint(rawEndpoint);
        const prov = ollamaFactory(validatedEndpoint);
        const conn = await prov.testConnection();
        let models: string[] | undefined;
        if (conn.success) {
          try {
            models = await prov.listModels();
          } catch {
            models = undefined;
          }
        }
        const selectedModel = typeof model === 'string' && model.trim() ? model.trim() : '';
        const caps = selectedModel
          ? await prov.probeCapabilities(selectedModel)
          : {
              model: '',
              supportsTools: false,
              advertisedToolSupport: null,
              functionalProbePassed: false,
              probeExecuted: false,
              notes: 'Select an Ollama model to run capability probing.',
            };
        return res.json({
          endpoint: validatedEndpoint,
          connection: conn,
          capabilities: caps,
          ...(models ? { models } : {}),
        });
      }

      return res.status(400).json({ error: 'Invalid provider specified. Expected "gemini" or "ollama".' });
    } catch (err: any) {
      if (err instanceof OllamaEndpointError) {
        return res.status(err.statusCode).json({ error: redactSecrets(err.message, [providedSecret]) });
      }
      const safeMessage = redactSecrets(err?.message || 'Provider check failed.', [providedSecret]);
      return res.status(500).json({ error: safeMessage });
    }
  });

  // List authorized projects
  app.get('/api/projects', (_req, res) => {
    const projects = database
      .prepare('SELECT id, name, root_path, created_at, updated_at FROM projects ORDER BY updated_at DESC')
      .all();
    res.json(projects);
  });

  // Register an authorized project workspace (409 on duplicate id, UUID default id)
  app.post('/api/projects', (req, res) => {
    const { id, name, rootPath } = req.body ?? {};
    const projId = typeof id === 'string' && id.trim() ? id.trim() : `proj-${crypto.randomUUID()}`;
    const projName = typeof name === 'string' && name.trim() ? name.trim() : 'Workspace Project';

    try {
      const requestedRoot = typeof rootPath === 'string' && rootPath.trim() ? rootPath.trim() : process.cwd();
      const authorizedRoot = workspacePolicy.authorizeWorkspacePath(requestedRoot);

      const existing = database.prepare('SELECT id FROM projects WHERE id = ?').get(projId);
      if (existing) {
        return res.status(409).json({
          success: false,
          error: `Project with id '${projId}' already exists.`,
        });
      }

      database
        .prepare('INSERT INTO projects (id, name, root_path) VALUES (?, ?, ?)')
        .run(projId, projName, authorizedRoot);

      return res.json({ success: true, projectId: projId, rootPath: authorizedRoot });
    } catch (err: any) {
      if (err instanceof WorkspaceAuthorizationError || err instanceof SandboxError) {
        return res.status(403).json({ success: false, error: err.message });
      }
      if (String(err?.code).includes('SQLITE_CONSTRAINT')) {
        return res.status(409).json({
          success: false,
          error: `Project with id '${projId}' already exists.`,
        });
      }
      return res.status(400).json({ success: false, error: redactSecrets(err?.message || 'Invalid project request.') });
    }
  });

  // Sandboxed workspace inspection (Phase 1 read-only directory inspection)
  app.get('/api/projects/:id/files', (req, res) => {
    const project = database
      .prepare('SELECT id, root_path FROM projects WHERE id = ?')
      .get(req.params.id) as { id: string; root_path: string } | undefined;

    if (!project) {
      return res.status(404).json({ error: 'Project not found.' });
    }

    try {
      const authorizedRoot = workspacePolicy.authorizeWorkspacePath(project.root_path);
      const sandbox = new FilesystemSandbox(authorizedRoot);
      const relPath = typeof req.query.path === 'string' && req.query.path ? req.query.path : '.';
      const entries = sandbox.listDirectory(relPath);
      return res.json({ projectId: project.id, path: relPath, entries });
    } catch (err: any) {
      if (err instanceof WorkspaceAuthorizationError || err instanceof SandboxError) {
        return res.status(403).json({ error: err.message });
      }
      return res.status(400).json({ error: redactSecrets(err?.message || 'Unable to inspect directory.') });
    }
  });

  // Mount Phase 2 autonomous agent routes
  const { router: agentRouter, services: agentServices } = createAgentRouter({
    database,
    workspacePolicy,
    providerResolver: deps.providerResolver,
    verifyCapabilities: deps.verifyCapabilities,
    geminiProviderFactory: geminiFactory,
    ollamaProviderFactory: ollamaFactory,
    ollamaEndpointValidator: validateEndpoint,
    maxSseStreams: deps.maxSseStreams,
    sseQueueLimit: deps.sseQueueLimit,
    sseHeartbeatMs: deps.sseHeartbeatMs,
  });
  app.use('/api', agentRouter);

  // Unknown /api routes return 404 JSON instead of falling through to SPA index.html
  app.use('/api', (_req, res) => {
    return res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Sanitized JSON error handler for /api routes (no HTML, stack traces, or filesystem paths)
  app.use('/api', (err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request payload too large.' });
    }
    const statusCode =
      typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : typeof err?.status === 'number' && err.status >= 400 && err.status < 600
          ? err.status
          : 500;
    return res.status(statusCode).json({ error: statusCode >= 500 ? 'Internal server error.' : 'Bad request.' });
  });

  return { app, database, authManager, workspacePolicy, agentServices };
}

export async function attachFrontendMiddleware(
  app: express.Express,
  options: { isProduction?: boolean } = {}
): Promise<{ close?: () => Promise<void> }> {
  const isProd = options.isProduction ?? process.env.NODE_ENV === 'production';

  app.use(createDevFileGuard());

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
    return {
      close: () => vite.close(),
    };
  }

  const distDir = path.resolve(__dirname, 'dist');
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
  return {};
}

export async function startServer() {
  const db = getDefaultDb();
  const taskEventService = new TaskEventService(db);
  taskEventService.pruneExpiredEvents();
  const taskStore = new TaskStore(db, undefined, taskEventService);
  const recoveredTasks = taskStore.recoverInterruptedTasks();
  if (recoveredTasks > 0) {
    console.log(
      `[Crash Recovery] Transitioned ${recoveredTasks} interrupted task(s) to 'paused_recovery' and reconciled in-flight journal rows to 'outcome_unknown'.`
    );
  }

  const { app, authManager } = createApiApp({ database: db });
  await attachFrontendMiddleware(app);

  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || '127.0.0.1';
  app.listen(PORT, HOST, () => {
    console.log(`OpenCode Studio server listening on http://${HOST}:${PORT}`);
    const banner = authManager.getStartupTokenBanner();
    if (banner) {
      console.log(banner);
    }
  });
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  startServer().catch((err) => {
    console.error('Failed to start server:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
