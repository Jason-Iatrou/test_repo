import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import path from 'path';
import type { Request, Response, NextFunction } from 'express';
import { FilesystemSandbox, SandboxError } from './sandbox.js';

/**
 * Redacts API keys, bearer tokens, and explicit secret strings from logs and error messages.
 */
export function redactSecrets(input: string, extraSecrets: Array<string | undefined> = []): string {
  if (!input) return input;
  let output = input;

  const envSecrets = [
    process.env.GEMINI_API_KEY,
    process.env.OPENCODE_API_TOKEN,
    ...extraSecrets,
  ];

  for (const secret of envSecrets) {
    if (secret && secret.length >= 6) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  output = output
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z._-]{12,}/gi, 'Bearer [REDACTED_TOKEN]');

  return output;
}

export class ApiAuthManager {
  private readonly token: string;
  private readonly isEphemeral: boolean;

  constructor(configuredToken?: string) {
    const raw = configuredToken ?? process.env.OPENCODE_API_TOKEN;
    if (raw && raw.trim().length > 0) {
      this.token = raw.trim();
      this.isEphemeral = false;
    } else {
      this.token = crypto.randomBytes(32).toString('hex');
      this.isEphemeral = true;
    }
  }

  public isEphemeralToken(): boolean {
    return this.isEphemeral;
  }

  /**
   * Returns the token only for local operator startup output or test wiring.
   * Never expose this over HTTP endpoints or browser bundles.
   */
  public getOperatorToken(): string {
    return this.token;
  }

  public getStartupTokenBanner(options?: { isHosted?: boolean }): string | null {
    const isHosted = options?.isHosted ?? (process.env.OPENCODE_ALLOW_HOSTED_PROXY === 'true' || Boolean(process.env.K_SERVICE));
    if (isHosted || !this.isEphemeral) {
      return null;
    }
    return `[OpenCode Studio] Ephemeral local API token (for local operator use only): ${this.token}`;
  }

  public verifyBearerHeader(authHeader?: string): boolean {
    if (!authHeader || typeof authHeader !== 'string') return false;
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return false;
    const candidate = match[1].trim();
    if (!candidate) return false;

    const a = crypto.createHash('sha256').update(candidate).digest();
    const b = crypto.createHash('sha256').update(this.token).digest();
    return crypto.timingSafeEqual(a, b);
  }
}

export function normalizeHostname(hostname: string): string {
  return hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
}

export function extractHostnameFromHostHeader(hostHeader: string): string | null {
  if (!hostHeader || typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s@/?#\\]/.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('[')) {
    const match = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!match) return null;
    return normalizeHostname(match[1]);
  }

  const colonIndex = trimmed.indexOf(':');
  if (colonIndex !== -1) {
    // Reject multiple colons without brackets
    if (trimmed.indexOf(':', colonIndex + 1) !== -1) {
      return null;
    }
    const portPart = trimmed.slice(colonIndex + 1);
    if (!/^\d+$/.test(portPart)) {
      return null;
    }
    return normalizeHostname(trimmed.slice(0, colonIndex));
  }

  return normalizeHostname(trimmed);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

export function isLoopbackAddress(remoteAddress?: string): boolean {
  if (!remoteAddress) return false;
  return isLoopbackHostname(remoteAddress);
}

export function createApiSecurityMiddleware(authManager: ApiAuthManager) {
  const allowedAppHost = (() => {
    try {
      return process.env.APP_URL ? new URL(process.env.APP_URL).host : null;
    } catch {
      return null;
    }
  })();

  const allowHostedProxy = process.env.OPENCODE_ALLOW_HOSTED_PROXY === 'true' || Boolean(process.env.K_SERVICE);

  return (req: Request, res: Response, next: NextFunction) => {
    // Health endpoint returns minimal status without sensitive info
    if (req.path === '/health' && req.method === 'GET') {
      return next();
    }

    // DNS rebinding & Host header validation (supports IPv4 and IPv6 [::1]:port)
    const hostHeader = req.headers.host;
    if (hostHeader) {
      const hostName = extractHostnameFromHostHeader(hostHeader);
      const isLocalHost = hostName !== null && isLoopbackHostname(hostName);
      const matchesAppHost = allowedAppHost ? hostHeader.toLowerCase() === allowedAppHost.toLowerCase() : false;
      if (!isLocalHost && !(allowHostedProxy && matchesAppHost)) {
        return res.status(403).json({ error: 'Forbidden: untrusted Host header.' });
      }
    }

    // Origin check when browser sends Origin header (handles IPv6 URL.hostname === '[::1]')
    const origin = req.headers.origin;
    if (origin) {
      try {
        const originUrl = new URL(origin);
        const isLocalOrigin = isLoopbackHostname(originUrl.hostname);
        const matchesAppOrigin = allowedAppHost ? originUrl.host.toLowerCase() === allowedAppHost.toLowerCase() : false;
        if (!isLocalOrigin && !(allowHostedProxy && matchesAppOrigin)) {
          return res.status(403).json({ error: 'Forbidden: untrusted Origin.' });
        }
      } catch {
        return res.status(403).json({ error: 'Forbidden: malformed Origin.' });
      }
    }

    // Enforce loopback restriction unless explicitly configured for hosted proxy
    if (!allowHostedProxy && !isLoopbackAddress(req.socket.remoteAddress)) {
      return res.status(403).json({ error: 'Forbidden: local runtime accepts loopback connections only.' });
    }

    // Require Bearer authentication for all protected API endpoints
    if (!authManager.verifyBearerHeader(req.headers.authorization)) {
      return res.status(401).json({ error: 'Unauthorized: valid Bearer token required.' });
    }

    return next();
  };
}

export class WorkspaceAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceAuthorizationError';
  }
}

export class WorkspacePolicy {
  private allowedRoots: string[];

  private static readonly BLOCKED_SYSTEM_PATHS = new Set(
    [
      '/',
      '/etc',
      '/usr',
      '/bin',
      '/sbin',
      '/var',
      '/proc',
      '/sys',
      '/dev',
      '/root',
      '/boot',
      '/lib',
      '/lib64',
    ].map((p) => path.resolve(p))
  );

  constructor(allowedRoots?: string[]) {
    const envRoots = process.env.OPENCODE_ALLOWED_ROOTS
      ? process.env.OPENCODE_ALLOWED_ROOTS.split(',').map((s) => s.trim()).filter(Boolean)
      : process.env.OPENCODE_WORKSPACE_ROOT
        ? [process.env.OPENCODE_WORKSPACE_ROOT]
        : [process.cwd()];

    const roots = allowedRoots && allowedRoots.length > 0 ? allowedRoots : envRoots;
    this.allowedRoots = roots.map((r) => {
      const resolved = path.resolve(r);
      return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
    });
  }

  public getAllowedRoots(): string[] {
    return [...this.allowedRoots];
  }

  public authorizeWorkspacePath(requestedPath: string): string {
    if (!requestedPath || typeof requestedPath !== 'string' || requestedPath.includes('\0')) {
      throw new WorkspaceAuthorizationError('Invalid workspace path.');
    }

    const resolved = path.resolve(requestedPath);
    if (!fs.existsSync(resolved)) {
      throw new WorkspaceAuthorizationError(`Workspace path does not exist: ${resolved}`);
    }

    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      throw new WorkspaceAuthorizationError('Workspace root cannot be a symbolic link.');
    }
    if (!lstat.isDirectory()) {
      throw new WorkspaceAuthorizationError('Workspace root must be a directory.');
    }

    const realPath = fs.realpathSync(resolved);
    if (WorkspacePolicy.BLOCKED_SYSTEM_PATHS.has(realPath) || path.parse(realPath).root === realPath) {
      throw new WorkspaceAuthorizationError(`Forbidden system directory cannot be used as workspace: ${realPath}`);
    }

    const isAllowed = this.allowedRoots.some((allowedRoot) =>
      FilesystemSandbox.isContainedPath(allowedRoot, realPath)
    );

    if (!isAllowed) {
      throw new WorkspaceAuthorizationError(
        `Workspace path '${realPath}' is not within authorized workspace roots.`
      );
    }

    try {
      new FilesystemSandbox(realPath);
    } catch (err: any) {
      if (err instanceof SandboxError) {
        throw new WorkspaceAuthorizationError(err.message);
      }
      throw err;
    }

    return realPath;
  }
}

export class OllamaEndpointError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number = 400) {
    super(message);
    this.name = 'OllamaEndpointError';
    this.statusCode = statusCode;
  }
}

export type DnsLookupAllFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

function parseAllowedOllamaHosts(explicitHosts?: string[]): Set<string> {
  const rawList =
    explicitHosts ??
    (process.env.OPENCODE_ALLOWED_OLLAMA_HOSTS
      ? process.env.OPENCODE_ALLOWED_OLLAMA_HOSTS.split(',')
      : []);
  const set = new Set<string>();
  for (const item of rawList) {
    const trimmed = item.trim().toLowerCase();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

function unwrapIpv4Mapped(ip: string): string {
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice('::ffff:'.length);
    if (net.isIPv4(tail)) return tail;
    const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return lower;
}

export function isLoopbackIpAddress(rawIp: string): boolean {
  const ip = unwrapIpv4Mapped(rawIp.trim().replace(/^\[|\]$/g, ''));
  if (net.isIPv4(ip)) {
    return ip.startsWith('127.');
  }
  if (net.isIPv6(ip)) {
    return ip === '::1' || ip === '0:0:0:0:0:0:0:1';
  }
  return false;
}

export function isBlockedSpecialIpAddress(rawIp: string): boolean {
  const ip = unwrapIpv4Mapped(rawIp.trim().replace(/^\[|\]$/g, ''));
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    // Unspecified 0.0.0.0/8, link-local / cloud metadata 169.254.0.0/16, multicast/reserved >= 224
    if (a === 0 || (a === 169 && b === 254) || a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const compact = ip.toLowerCase();
    // Unspecified ::, link-local fe80::/10, multicast ff00::/8
    if (
      compact === '::' ||
      compact === '0:0:0:0:0:0:0:0' ||
      /^fe[89ab][0-9a-f]?:/i.test(compact) ||
      compact.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Validates a custom Ollama endpoint URL against SSRF / arbitrary address probing:
 * - Allows only http: or https: without embedded credentials, query, or fragment.
 * - By default restricts endpoints strictly to loopback hosts (localhost, 127.0.0.1, ::1).
 * - When OPENCODE_ALLOWED_OLLAMA_HOSTS is configured, allows matching listed hosts
 *   while still blocking link-local metadata (169.254.0.0/16, fe80::/10), unspecified, and multicast IPs.
 * - Resolves DNS hostnames and verifies every resolved address obeys policy (blocks DNS rebinding).
 */
export async function validateOllamaEndpoint(
  rawEndpoint: string,
  options: { allowedHosts?: string[]; lookupFn?: DnsLookupAllFn } = {}
): Promise<string> {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) {
    throw new OllamaEndpointError('Ollama endpoint must be a non-empty URL.', 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint.trim());
  } catch {
    throw new OllamaEndpointError('Invalid Ollama endpoint URL.', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OllamaEndpointError('Ollama endpoint must use http: or https: protocol.', 400);
  }
  if (parsed.username || parsed.password) {
    throw new OllamaEndpointError('Ollama endpoint must not contain embedded credentials.', 400);
  }
  if (parsed.search || parsed.hash) {
    throw new OllamaEndpointError('Ollama endpoint must not include query parameters or fragments.', 400);
  }

  const hostname = normalizeHostname(parsed.hostname);
  const hostWithPort = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  if (!hostname) {
    throw new OllamaEndpointError('Ollama endpoint is missing a valid hostname.', 400);
  }

  const allowedSet = parseAllowedOllamaHosts(options.allowedHosts);
  const isDefaultLoopbackHost = isLoopbackHostname(hostname);
  const isExplicitlyAllowlisted = allowedSet.has(hostname) || allowedSet.has(hostWithPort);

  if (!isDefaultLoopbackHost && !isExplicitlyAllowlisted) {
    throw new OllamaEndpointError(
      `Custom Ollama endpoint '${hostWithPort}' is blocked by SSRF policy. Only loopback addresses are allowed unless explicitly listed in OPENCODE_ALLOWED_OLLAMA_HOSTS.`,
      403
    );
  }

  let resolvedAddrs: Array<{ address: string; family: number }>;
  if (net.isIP(hostname) !== 0) {
    resolvedAddrs = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    const lookupFn: DnsLookupAllFn =
      options.lookupFn ?? ((host, opts) => dns.promises.lookup(host, opts));
    try {
      resolvedAddrs = await lookupFn(hostname, { all: true });
    } catch (err: any) {
      throw new OllamaEndpointError(
        `Could not resolve Ollama endpoint host '${hostname}': ${err?.message || 'DNS lookup failed'}.`,
        400
      );
    }
    if (!Array.isArray(resolvedAddrs) || resolvedAddrs.length === 0) {
      throw new OllamaEndpointError(`Ollama endpoint host '${hostname}' resolved to no addresses.`, 400);
    }
  }

  for (const entry of resolvedAddrs) {
    if (isBlockedSpecialIpAddress(entry.address)) {
      throw new OllamaEndpointError(
        `Ollama endpoint '${hostWithPort}' resolves to a blocked link-local, metadata, or special IP address.`,
        403
      );
    }
    if (!isExplicitlyAllowlisted && !isLoopbackIpAddress(entry.address)) {
      throw new OllamaEndpointError(
        `Ollama endpoint '${hostWithPort}' resolves to non-loopback address '${entry.address}', which is blocked by SSRF policy.`,
        403
      );
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}
