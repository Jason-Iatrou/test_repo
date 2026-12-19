# OpenCode Studio — Security Architecture & Deployment Requirements

## 1. Local Runtime Security Posture (Default)

When running on a developer workstation, OpenCode Studio enforces local-first isolation:

- **Loopback Binding (`127.0.0.1`)**: The server binds to `127.0.0.1` by default (`process.env.HOST || '127.0.0.1'`) so local filesystem and provider endpoints are never exposed to the local network or public internet unless explicitly overridden.
- **Authenticated API Access & Ephemeral Token Disclosure**:
  - All `/api/*` endpoints (except the minimal `GET /api/health` probe) require a server-verified `Authorization: Bearer <token>` header validated via constant-time comparison (`crypto.timingSafeEqual`).
  - Authentication runs **before** JSON body parsing so unauthenticated requests cannot trigger parser errors or large body parsing.
  - When `OPENCODE_API_TOKEN` is unset in local mode, an ephemeral 256-bit token is generated in memory on boot and printed **once** to the local operator's server terminal stdout. It is never exposed over `/api/*` endpoints, error responses, or browser JavaScript bundles.
- **DNS Rebinding & Origin Protection**: Requests with untrusted `Host` or `Origin` headers (including proper IPv6 `[::1]` normalization) are rejected with `403 Forbidden`, and wildcard CORS (`Access-Control-Allow-Origin: *`) is never used.
- **Dev Frontend Serving & Database Placement**:
  - Vite dev middleware is scoped exclusively to the `client/` frontend root (`server.fs.strict: true`), paired with an Express request guard that denies access to `.opencode/`, `server/`, `server.ts`, `.env*`, and `*.db*`.
  - The default SQLite database is stored outside the repository and served tree (`~/.opencode-studio/opencode.db` or `OPENCODE_DB_PATH`).
- **Workspace Path Authorization**: Project `root_path` values are validated by `WorkspacePolicy` against an explicit allowlist (`OPENCODE_ALLOWED_ROOTS` or `OPENCODE_WORKSPACE_ROOT`, defaulting to the application directory) and rejected if they reference sensitive system directories, non-existent paths, or symbolic links.
- **Symlink-Safe Filesystem Sandbox & Known Limitations**:
  - `FilesystemSandbox` uses `path.relative()` containment checks (never `startsWith` string prefix matching) and walks every path segment with `lstatSync`/`realpathSync` to block symlink escapes and dangling symlinks.
  - `readFile` and `writeFile` pre-check `lstatSync` to reject FIFOs, sockets, devices, symlinks, and files with multiple hard links (`nlink > 1`), open descriptors with `O_NOFOLLOW | O_NONBLOCK` to prevent FIFO blocking and leaf symlink swaps, enforce a `maxReadBytes` cap (5 MiB default), and in `writeFile` defer `ftruncateSync` until after `fstatSync()` confirms a regular file with `nlink <= 1`.
  - **TOCTOU Limitation**: `O_NOFOLLOW` protects **only the final path segment** (the leaf file open) against symlink replacement between validation and `open()`. Because Node.js does not provide kernel `openat2(..., RESOLVE_BENEATH)` or per-segment `O_PATH`/`openat` directory-descriptor traversal, parent-directory rename/swap TOCTOU races remain theoretically possible if an untrusted local process concurrently modifies intermediate directories within the workspace.
- **Secret Handling**: API keys and bearer tokens are never persisted in SQLite, never sent to browser JS bundles, and redacted (`redactSecrets`) before writing logs or returning error payloads.

---

## 2. Phase 2 Agent Core Boundaries & Frontend Deferral

- **Permission Enforcement**:
  - Tasks execute strictly under `read_only`, `approval_required` (default), or `autonomous_editing` policy modes evaluated by `ApprovalManager`. `read_only` cannot be silently escalated into allowing writes.
  - Approval requests enforce session and task ownership and reject cross-session or duplicate decisions (`403` / `409`).
- **No Unrestricted Shell Execution**: Phase 2 exposes only 7 workspace-sandboxed tools (`list_directory`, `read_file`, `search_files`, `write_file`, `edit_file`, `get_project_info`, `get_execution_history`). Arbitrary shell execution, Git mutation automation, subagents, and MCP remain out of scope until later phases.
- **Secret Redaction & Auditability**: `ExecutionJournalManager`, `TaskStore` (`agent_logs`, `tool_executions`, `task_state_transitions`), and API error handlers redact bearer tokens and provider secrets via `redactSecrets()`.
- **Real-Provider Smoke Verification**:
  - Gemini smoke tests require `GEMINI_API_KEY` (override model via `GEMINI_DEFAULT_MODEL` or `GEMINI_LIVE_TEST_MODEL`).
  - Ollama smoke tests require a running local daemon (`OLLAMA_ENDPOINT`, default `http://localhost:11434`) with at least one model passing functional tool-calling verification; tests skip cleanly when unavailable.
- **Deferred Frontend Implementation**: Advanced workspace UI features remain deferred to later phases. A future local frontend must prompt the operator for the session token (printed once on startup or configured via `OPENCODE_API_TOKEN`) and keep it strictly in JavaScript runtime memory—never hardcoded in static assets, bundled via `VITE_*` variables, or persisted in `localStorage`/`sessionStorage`.

---

## 3. Requirements for Future Hosted / Multi-User Deployments

Before deploying OpenCode Studio as a hosted multi-user service, the following controls are mandatory:

1. **Per-User Identity & Session Isolation**:
   - Replace the single-operator `OPENCODE_API_TOKEN` with strong per-user authentication (e.g., OIDC / Firebase Auth) and enforce row-level ownership checks on every `projects`, `sessions`, `messages`, `execution_journal`, and `git_checkpoints` query.
2. **Hosted Workspace Boundaries**:
   - A hosted cloud server **cannot** access a user's personal machine filesystem directly. Hosted mode must operate strictly on server-managed, per-tenant isolated workspaces (or connect over an authenticated tunnel/agent protocol to a user-started local runtime).
3. **OS-Level Execution Sandboxing**:
   - Node.js `FilesystemSandbox` provides path containment only and is **not** an OS-level security sandbox against arbitrary shell commands or child processes. Any hosted deployment executing terminal commands or untrusted code must isolate execution inside ephemeral containers, gVisor, or microVMs (e.g., Firecracker) with CPU, memory, network egress, and filesystem quotas.
4. **TLS Termination & Reverse Proxy Trust**:
   - Terminate TLS at a trusted ingress proxy, set `OPENCODE_ALLOW_HOSTED_PROXY=true`, configure `APP_URL` strictly to the canonical HTTPS origin, and enforce strict `Host`/`Origin` allowlisting.
5. **Secrets Management**:
   - Store `GEMINI_API_KEY` and signing credentials in a managed secret manager injected via server environment variables; never accept or persist multi-tenant user secrets in plaintext SQLite tables.
