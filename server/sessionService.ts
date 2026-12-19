import type Database from 'better-sqlite3';
import crypto from 'crypto';
import { getDefaultDb } from './db.js';
import type {
  ChatMessage,
  ModelProvider,
  ProviderMessageResponse,
  ProviderToolCall,
  ToolResult,
} from './providers.js';

export interface ProjectRecord {
  id: string;
  name: string;
  root_path: string;
  created_at: string;
  updated_at: string;
}

export interface SessionRecord {
  id: string;
  project_id: string;
  title: string;
  provider: string;
  model: string;
  ollama_endpoint?: string | null;
  status: string;
  permission_mode?: 'read_only' | 'approval_required' | 'autonomous_editing';
  created_at: string;
  updated_at: string;
}

export interface MessageRecord {
  id: string;
  session_id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  provider: string | null;
  model: string | null;
  tool_calls: string | null;
  tool_results: string | null;
  raw_steps?: string | null;
  tokens: number;
  created_at: string;
}

function parseJsonArray<T>(raw: string | null): T[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Session messaging service providing provider-agnostic conversation state persistence
 * and provider switching across Phase 1 and Phase 2 agent workflows.
 */
export class SessionService {
  private readonly database: Database.Database;

  constructor(database?: Database.Database) {
    this.database = database ?? getDefaultDb();
  }

  public createProject(name: string, rootPath: string, id?: string): ProjectRecord {
    const projectId = id || `proj-${crypto.randomUUID()}`;
    this.database
      .prepare(`INSERT INTO projects (id, name, root_path) VALUES (?, ?, ?)`)
      .run(projectId, name, rootPath);
    return this.getProject(projectId)!;
  }

  public getProject(projectId: string): ProjectRecord | undefined {
    return this.database.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId) as
      | ProjectRecord
      | undefined;
  }

  public createSession(
    projectId: string,
    title: string,
    provider: string,
    model: string,
    id?: string,
    permissionMode: 'read_only' | 'approval_required' | 'autonomous_editing' = 'approval_required',
    ollamaEndpoint?: string | null
  ): SessionRecord {
    const sessionId = id || `sess-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO sessions (id, project_id, title, provider, model, ollama_endpoint, status, permission_mode) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(sessionId, projectId, title, provider, model, ollamaEndpoint ?? null, permissionMode);
    return this.getSession(sessionId)!;
  }

  public getSession(sessionId: string): SessionRecord | undefined {
    return this.database.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId) as
      | SessionRecord
      | undefined;
  }

  public listSessions(projectId?: string): SessionRecord[] {
    if (projectId) {
      return this.database
        .prepare(
          `SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC, rowid DESC`
        )
        .all(projectId) as SessionRecord[];
    }
    return this.database
      .prepare(`SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC, rowid DESC`)
      .all() as SessionRecord[];
  }

  public switchSessionProvider(
    sessionId: string,
    provider: string,
    model: string,
    ollamaEndpoint?: string | null
  ): SessionRecord {
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session '${sessionId}' not found.`);
    }
    if (ollamaEndpoint !== undefined) {
      this.database
        .prepare(
          `UPDATE sessions SET provider = ?, model = ?, ollama_endpoint = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
        )
        .run(provider, model, ollamaEndpoint, sessionId);
    } else {
      this.database
        .prepare(`UPDATE sessions SET provider = ?, model = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
        .run(provider, model, sessionId);
    }
    return this.getSession(sessionId)!;
  }

  public getSessionMessages(sessionId: string): MessageRecord[] {
    return this.database
      .prepare(`SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(sessionId) as MessageRecord[];
  }

  public static toChatMessages(records: MessageRecord[]): ChatMessage[] {
    const messages: ChatMessage[] = [];
    for (const m of records) {
      if (m.role === 'system' || m.role === 'user') {
        messages.push({ role: m.role, content: m.content });
      } else if (m.role === 'assistant') {
        const toolCalls = parseJsonArray<ProviderToolCall>(m.tool_calls);
        const rawSteps = parseJsonArray<Record<string, any>>(m.raw_steps ?? null);
        messages.push({
          role: 'assistant',
          content: m.content,
          ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
          ...(rawSteps && rawSteps.length > 0 ? { rawSteps } : {}),
          ...(m.provider ? { rawStepsProvider: m.provider } : {}),
        });
      } else if (m.role === 'tool') {
        const toolResults = parseJsonArray<ToolResult>(m.tool_results) ?? [];
        messages.push({
          role: 'tool',
          ...(m.content ? { content: m.content } : {}),
          toolResults,
        });
      }
    }
    return messages;
  }

  public saveToolResults(
    sessionId: string,
    toolResults: ToolResult[],
    providerName?: string,
    modelName?: string
  ): MessageRecord {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session '${sessionId}' not found.`);
    }
    const msgId = `msg-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, provider, model, tool_results, tokens) VALUES (?, ?, 'tool', ?, ?, ?, ?, 0)`
      )
      .run(
        msgId,
        sessionId,
        '',
        providerName ?? session.provider,
        modelName ?? session.model,
        JSON.stringify(toolResults)
      );
    return this.database.prepare(`SELECT * FROM messages WHERE id = ?`).get(msgId) as MessageRecord;
  }

  public saveUserMessage(
    sessionId: string,
    content: string,
    providerName?: string,
    modelName?: string
  ): MessageRecord {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session '${sessionId}' not found.`);
    }
    const msgId = `msg-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, provider, model, tokens) VALUES (?, ?, 'user', ?, ?, ?, 0)`
      )
      .run(msgId, sessionId, content, providerName ?? session.provider, modelName ?? session.model);
    return this.database.prepare(`SELECT * FROM messages WHERE id = ?`).get(msgId) as MessageRecord;
  }

  public saveAssistantMessage(
    sessionId: string,
    content: string,
    toolCalls: ProviderToolCall[] = [],
    providerName?: string,
    modelName?: string,
    tokens: number = 0,
    rawSteps?: Array<Record<string, any>>
  ): MessageRecord {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session '${sessionId}' not found.`);
    }
    const msgId = `msg-${crypto.randomUUID()}`;
    this.database
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, provider, model, tool_calls, raw_steps, tokens) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msgId,
        sessionId,
        content,
        providerName ?? session.provider,
        modelName ?? session.model,
        toolCalls.length > 0 ? JSON.stringify(toolCalls) : null,
        rawSteps && rawSteps.length > 0 ? JSON.stringify(rawSteps) : null,
        tokens
      );
    return this.database.prepare(`SELECT * FROM messages WHERE id = ?`).get(msgId) as MessageRecord;
  }

  public async sendSessionMessage(
    sessionId: string,
    userContent: string,
    provider: ModelProvider,
    modelOverride?: string
  ): Promise<ProviderMessageResponse> {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error(`Session '${sessionId}' not found.`);
    }

    const activeModel = modelOverride || session.model;
    const priorMessages = this.getSessionMessages(sessionId);
    const chatHistory: ChatMessage[] = [
      ...SessionService.toChatMessages(priorMessages),
      { role: 'user', content: userContent },
    ];

    // Invoke provider BEFORE persisting the user turn so failed calls never leave orphan user messages
    const response = await provider.sendMessage({
      model: activeModel,
      messages: chatHistory,
    });

    const userMsgId = `msg-${crypto.randomUUID()}`;
    const assistantMsgId = `msg-${crypto.randomUUID()}`;
    const serializedToolCalls = response.toolCalls.length > 0 ? JSON.stringify(response.toolCalls) : null;
    const serializedRawSteps =
      response.rawSteps && response.rawSteps.length > 0 ? JSON.stringify(response.rawSteps) : null;

    const persistTurn = this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO messages (id, session_id, role, content, provider, model) VALUES (?, ?, 'user', ?, ?, ?)`
        )
        .run(userMsgId, sessionId, userContent, provider.name, activeModel);

      this.database
        .prepare(
          `INSERT INTO messages (id, session_id, role, content, provider, model, tool_calls, raw_steps, tokens) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          assistantMsgId,
          sessionId,
          response.content,
          provider.name,
          activeModel,
          serializedToolCalls,
          serializedRawSteps,
          response.tokensUsed ?? 0
        );
    });

    persistTurn();

    return response;
  }
}
