import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import os from 'os';

export function initializeDatabase(database: Database.Database): Database.Database {
  // Enforce SQLite foreign-key constraints on every connection
  database.pragma('foreign_keys = ON');
  database.pragma('journal_mode = WAL');

  database.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('system', 'user', 'assistant', 'tool')),
      content TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      tool_calls TEXT,
      tool_results TEXT,
      tokens INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS execution_plans (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      task_description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_items (
      id TEXT PRIMARY KEY,
      plan_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      dependencies TEXT,
      expected_output TEXT,
      FOREIGN KEY (plan_id) REFERENCES execution_plans(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS execution_journal (
      operation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      arguments TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'succeeded', 'failed', 'outcome_unknown')),
      result TEXT,
      error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS git_checkpoints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      session_id TEXT,
      checkpoint_name TEXT NOT NULL,
      files_changed TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS project_memories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  runMigrations(database);

  return database;
}

function getExistingColumns(database: Database.Database, tableName: string): Set<string> {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function addColumnIfMissing(
  database: Database.Database,
  tableName: string,
  columnName: string,
  columnDefinition: string
): void {
  const cols = getExistingColumns(database, tableName);
  if (!cols.has(columnName)) {
    database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition}`);
  }
}

export function runMigrations(database: Database.Database): void {
  const applied = new Set(
    (database.prepare(`SELECT version FROM schema_migrations`).all() as Array<{ version: number }>).map(
      (r) => r.version
    )
  );

  if (!applied.has(1)) {
    database
      .prepare(`INSERT OR IGNORE INTO schema_migrations (version, name) VALUES (1, 'phase1_baseline')`)
      .run();
  }

  if (!applied.has(2)) {
    const migrateV2 = database.transaction(() => {
      addColumnIfMissing(
        database,
        'sessions',
        'permission_mode',
        `TEXT NOT NULL DEFAULT 'approval_required'`
      );

      database.exec(`
        CREATE TABLE IF NOT EXISTS agent_tasks (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          goal TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN (
            'pending', 'planning', 'executing', 'awaiting_approval',
            'validating', 'debugging', 'completed', 'completed_with_warnings',
            'partially_completed', 'failed', 'cancelled', 'paused_recovery'
          )),
          permission_mode TEXT NOT NULL DEFAULT 'approval_required' CHECK(
            permission_mode IN ('read_only', 'approval_required', 'autonomous_editing')
          ),
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          max_iterations INTEGER NOT NULL DEFAULT 15,
          max_tool_calls INTEGER NOT NULL DEFAULT 40,
          max_duration_ms INTEGER NOT NULL DEFAULT 120000,
          max_context_tokens INTEGER NOT NULL DEFAULT 16000,
          max_tool_output_chars INTEGER NOT NULL DEFAULT 12000,
          iterations_used INTEGER NOT NULL DEFAULT 0,
          tool_calls_used INTEGER NOT NULL DEFAULT 0,
          active_run_token TEXT,
          last_error TEXT,
          completion_summary TEXT,
          validation_evidence TEXT,
          started_at DATETIME,
          completed_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
        );
      `);

      addColumnIfMissing(database, 'execution_plans', 'task_id', 'TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE');
      addColumnIfMissing(database, 'execution_plans', 'intended_outcome', 'TEXT');
      addColumnIfMissing(database, 'execution_plans', 'relevant_files', 'TEXT');
      addColumnIfMissing(database, 'execution_plans', 'risks', 'TEXT');
      addColumnIfMissing(database, 'execution_plans', 'required_tools', 'TEXT');
      addColumnIfMissing(database, 'execution_plans', 'plan_json', 'TEXT');
      addColumnIfMissing(database, 'execution_plans', 'validated', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(database, 'execution_plans', 'updated_at', 'DATETIME');

      addColumnIfMissing(database, 'task_items', 'acceptance_criteria', 'TEXT');
      addColumnIfMissing(database, 'task_items', 'related_files', 'TEXT');
      addColumnIfMissing(database, 'task_items', 'completion_evidence', 'TEXT');
      addColumnIfMissing(database, 'task_items', 'step_order', 'INTEGER NOT NULL DEFAULT 0');

      addColumnIfMissing(database, 'execution_journal', 'task_id', 'TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE');
      addColumnIfMissing(
        database,
        'execution_journal',
        'operation_type',
        `TEXT NOT NULL DEFAULT 'tool_call'`
      );
      addColumnIfMissing(database, 'execution_journal', 'input_metadata', 'TEXT');
      addColumnIfMissing(database, 'execution_journal', 'output_metadata', 'TEXT');
      addColumnIfMissing(database, 'execution_journal', 'provider', 'TEXT');
      addColumnIfMissing(database, 'execution_journal', 'model', 'TEXT');
      addColumnIfMissing(database, 'execution_journal', 'started_at', 'DATETIME');
      addColumnIfMissing(database, 'execution_journal', 'ended_at', 'DATETIME');

      database.exec(`
        CREATE TABLE IF NOT EXISTS task_state_transitions (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          from_state TEXT NOT NULL,
          to_state TEXT NOT NULL,
          reason TEXT,
          error_details TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS approval_requests (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          target_file TEXT,
          intended_action TEXT NOT NULL,
          reason TEXT NOT NULL,
          proposed_changes TEXT,
          tool_arguments TEXT NOT NULL,
          tool_call_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired')),
          decided_by TEXT,
          decision_note TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          decided_at DATETIME,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS tool_executions (
          id TEXT PRIMARY KEY,
          operation_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          tool_call_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          arguments_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'awaiting_approval', 'running', 'succeeded', 'failed', 'rejected', 'outcome_unknown')),
          output_text TEXT,
          output_truncated INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          duration_ms INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          completed_at DATETIME,
          FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS file_modifications (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          relative_path TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('created', 'modified')),
          existed_before INTEGER NOT NULL,
          before_sha256 TEXT,
          after_sha256 TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS context_snapshots (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          iteration INTEGER NOT NULL,
          estimated_tokens INTEGER NOT NULL,
          max_tokens INTEGER NOT NULL,
          compacted INTEGER NOT NULL DEFAULT 0,
          included_files TEXT,
          omitted_items TEXT,
          summary_text TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS agent_logs (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          task_id TEXT,
          category TEXT NOT NULL CHECK(category IN ('lifecycle', 'state_transition', 'provider_request', 'tool_invocation', 'approval', 'validation', 'error', 'recovery')),
          level TEXT NOT NULL CHECK(level IN ('info', 'warn', 'error')),
          message TEXT NOT NULL,
          metadata TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_agent_tasks_session ON agent_tasks(session_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_execution_plans_task ON execution_plans(task_id);
        CREATE INDEX IF NOT EXISTS idx_task_items_plan ON task_items(plan_id, step_order);
        CREATE INDEX IF NOT EXISTS idx_execution_journal_task ON execution_journal(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_task_transitions_task ON task_state_transitions(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_approval_requests_task_status ON approval_requests(task_id, status);
        CREATE INDEX IF NOT EXISTS idx_tool_executions_task ON tool_executions(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_file_modifications_task ON file_modifications(task_id, relative_path);
        CREATE INDEX IF NOT EXISTS idx_context_snapshots_task ON context_snapshots(task_id, iteration);
        CREATE INDEX IF NOT EXISTS idx_agent_logs_task ON agent_logs(task_id, created_at);
      `);

      database
        .prepare(`INSERT INTO schema_migrations (version, name) VALUES (2, 'phase2_agent_core')`)
        .run();
    });

    migrateV2();
  }

  if (!applied.has(3)) {
    const migrateV3 = database.transaction(() => {
      addColumnIfMissing(database, 'execution_journal', 'recovery_reason', 'TEXT');

      // Upgrade approval_requests to support 'cancelled' lifecycle state and explicit proposal/execution linkage
      database.exec(`
        DROP TABLE IF EXISTS approval_requests_v3;
        DROP TABLE IF EXISTS tool_executions_v3;
        CREATE TABLE approval_requests_v3 (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          operation_id TEXT NOT NULL,
          proposal_operation_id TEXT REFERENCES execution_journal(operation_id) ON DELETE SET NULL,
          execution_operation_id TEXT REFERENCES execution_journal(operation_id) ON DELETE SET NULL,
          tool_name TEXT NOT NULL,
          target_file TEXT,
          intended_action TEXT NOT NULL,
          reason TEXT NOT NULL,
          proposed_changes TEXT,
          tool_arguments TEXT NOT NULL,
          tool_call_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
          decided_by TEXT,
          decision_note TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          decided_at DATETIME,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE
        );

        INSERT INTO approval_requests_v3 (
          id, session_id, task_id, operation_id, tool_name, target_file,
          intended_action, reason, proposed_changes, tool_arguments, tool_call_id,
          status, decided_by, decision_note, created_at, decided_at
        )
        SELECT
          id, session_id, task_id, operation_id, tool_name, target_file,
          intended_action, reason, proposed_changes, tool_arguments, tool_call_id,
          status, decided_by, decision_note, created_at, decided_at
        FROM approval_requests;

        DROP TABLE approval_requests;
        ALTER TABLE approval_requests_v3 RENAME TO approval_requests;
        CREATE INDEX IF NOT EXISTS idx_approval_requests_task_status ON approval_requests(task_id, status);
      `);

      // Upgrade tool_executions to support explicit cancellation/timeout/proposal statuses and approval linkage
      database.exec(`
        CREATE TABLE tool_executions_v3 (
          id TEXT PRIMARY KEY,
          operation_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          tool_call_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          arguments_json TEXT NOT NULL,
          approval_id TEXT REFERENCES approval_requests(id) ON DELETE SET NULL,
          proposal_operation_id TEXT REFERENCES execution_journal(operation_id) ON DELETE SET NULL,
          status TEXT NOT NULL CHECK(status IN (
            'pending', 'awaiting_approval', 'proposed', 'running',
            'succeeded', 'failed', 'rejected', 'cancelled',
            'timed_out_cancelled', 'outcome_unknown'
          )),
          output_text TEXT,
          output_truncated INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          duration_ms INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          completed_at DATETIME,
          FOREIGN KEY (operation_id) REFERENCES execution_journal(operation_id) ON DELETE CASCADE,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );

        INSERT INTO tool_executions_v3 (
          id, operation_id, task_id, session_id, tool_call_id, tool_name,
          arguments_json, status, output_text, output_truncated, error_message,
          duration_ms, created_at, completed_at
        )
        SELECT
          id, operation_id, task_id, session_id, tool_call_id, tool_name,
          arguments_json, status, output_text, output_truncated, error_message,
          duration_ms, created_at, completed_at
        FROM tool_executions;

        DROP TABLE tool_executions;
        ALTER TABLE tool_executions_v3 RENAME TO tool_executions;
        CREATE INDEX IF NOT EXISTS idx_tool_executions_task ON tool_executions(task_id, created_at);
      `);

      database
        .prepare(`INSERT INTO schema_migrations (version, name) VALUES (3, 'phase2_reliability_recovery')`)
        .run();
    });

    migrateV3();
  }

  if (!applied.has(4)) {
    const migrateV4 = database.transaction(() => {
      // Exact provider step replay (e.g. Gemini Interactions API with store=false)
      addColumnIfMissing(database, 'messages', 'raw_steps', 'TEXT');

      // Internal durable storage for exact unredacted tool arguments across process restarts.
      // HTTP API responses and logs must strip these columns and return only redacted copies.
      addColumnIfMissing(database, 'approval_requests', 'raw_tool_arguments', 'TEXT');
      addColumnIfMissing(database, 'tool_executions', 'raw_arguments_json', 'TEXT');

      // Ordered per-turn tool-call queue so multi-call turns survive approvals, limits,
      // cancellations, and restarts without dropping calls or breaking 1:1 result pairing.
      database.exec(`
        CREATE TABLE IF NOT EXISTS task_turn_tool_calls (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          assistant_message_id TEXT NOT NULL,
          call_index INTEGER NOT NULL,
          tool_call_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          raw_arguments_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN (
            'pending', 'awaiting_approval', 'running',
            'succeeded', 'failed', 'rejected',
            'cancelled', 'timed_out_cancelled', 'outcome_unknown'
          )),
          approval_id TEXT REFERENCES approval_requests(id) ON DELETE SET NULL,
          operation_id TEXT REFERENCES execution_journal(operation_id) ON DELETE SET NULL,
          result_json TEXT,
          is_error INTEGER NOT NULL DEFAULT 0,
          results_flushed INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
          FOREIGN KEY (assistant_message_id) REFERENCES messages(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_turn_tool_calls_order
          ON task_turn_tool_calls(task_id, assistant_message_id, call_index);
        CREATE INDEX IF NOT EXISTS idx_turn_tool_calls_pending
          ON task_turn_tool_calls(task_id, results_flushed, call_index);
      `);

      database
        .prepare(`INSERT INTO schema_migrations (version, name) VALUES (4, 'phase2_core_correctness')`)
        .run();
    });

    migrateV4();
  }

  if (!applied.has(5)) {
    const migrateV5 = database.transaction(() => {
      addColumnIfMissing(database, 'agent_tasks', 'tokens_used', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(database, 'agent_tasks', 'prompt_tokens_used', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(database, 'agent_tasks', 'completion_tokens_used', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(database, 'approval_requests', 'diff_metadata', 'TEXT');
      addColumnIfMissing(database, 'sessions', 'ollama_endpoint', 'TEXT');

      database.exec(`
        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);

      database
        .prepare(`INSERT INTO schema_migrations (version, name) VALUES (5, 'phase2_stage_a_diagnostics_usage')`)
        .run();
    });

    migrateV5();
  }

  if (!applied.has(6)) {
    const migrateV6 = database.transaction(() => {
      database.exec(`
        CREATE TABLE IF NOT EXISTS task_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_task_events_task_id_id ON task_events(task_id, id);
      `);

      database
        .prepare(`INSERT INTO schema_migrations (version, name) VALUES (6, 'phase2_stage_c_task_events')`)
        .run();
    });

    migrateV6();
  }
}

export function createDatabase(dbFilePath: string): Database.Database {
  if (dbFilePath !== ':memory:') {
    const dir = path.dirname(path.resolve(dbFilePath));
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  const database = new Database(dbFilePath);
  return initializeDatabase(database);
}

export function resolveDefaultDbPath(): string {
  if (process.env.OPENCODE_DB_PATH && process.env.OPENCODE_DB_PATH.trim()) {
    return path.resolve(process.env.OPENCODE_DB_PATH.trim());
  }
  const dataDir = process.env.OPENCODE_DATA_DIR
    ? path.resolve(process.env.OPENCODE_DATA_DIR)
    : path.join(os.homedir(), '.opencode-studio');
  return path.join(dataDir, 'opencode.db');
}

let defaultDbInstance: Database.Database | null = null;

export function getDefaultDb(): Database.Database {
  if (!defaultDbInstance) {
    defaultDbInstance = createDatabase(resolveDefaultDbPath());
  }
  return defaultDbInstance;
}

export function closeDefaultDb(): void {
  if (defaultDbInstance) {
    defaultDbInstance.close();
    defaultDbInstance = null;
  }
}
