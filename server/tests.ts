import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { createDatabase, resolveDefaultDbPath } from './db.js';
import { ExecutionJournalManager, JournalError } from './journal.js';
import { FilesystemSandbox, SandboxError, isWindowsReservedDeviceName } from './sandbox.js';
import { GeminiProvider, OllamaProvider } from './providers.js';
import { SessionService } from './sessionService.js';
import { ApiAuthManager, WorkspacePolicy, redactSecrets } from './security.js';
import { attachFrontendMiddleware, createApiApp } from '../server.js';

export type TestStatus = 'passed' | 'failed' | 'skipped';

export interface TestResult {
  name: string;
  status: TestStatus;
  passed: boolean;
  message: string;
}

async function withLocalHttpServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function rawHttpRequest(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const parsed = new URL(options.url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: parsed.pathname + parsed.search,
        method: options.method || 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export async function runPhase1Tests(): Promise<TestResult[]> {
  const results: TestResult[] = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-phase1-'));
  const testDbPath = path.join(tempRoot, 'test-opencode.db');
  const testDb = createDatabase(testDbPath);

  const record = async (
    name: string,
    fn: () => Promise<string | { skipped: string }> | string | { skipped: string }
  ) => {
    try {
      const outcome = await fn();
      if (typeof outcome === 'object' && outcome !== null && 'skipped' in outcome) {
        results.push({ name, status: 'skipped', passed: false, message: outcome.skipped });
      } else {
        results.push({ name, status: 'passed', passed: true, message: outcome });
      }
    } catch (err: any) {
      results.push({
        name,
        status: 'failed',
        passed: false,
        message: redactSecrets(err?.message || String(err)),
      });
    }
  };

  try {
    // 1. SQLite Foreign Key Enforcement & Scoped Crash Recovery Isolation
    await record('SQLite Foreign Keys & Scoped Crash Recovery Isolation', async () => {
      const journal = new ExecutionJournalManager(testDb);
      const sessions = new SessionService(testDb);

      let fkRejected = false;
      try {
        journal.createOperation('nonexistent-session', 'read_file', { path: 'a.txt' });
      } catch (err: any) {
        if (String(err?.code).includes('SQLITE_CONSTRAINT') || String(err?.message).includes('FOREIGN KEY')) {
          fkRejected = true;
        }
      }
      assert.equal(fkRejected, true, 'Expected SQLite foreign key error for nonexistent session_id');

      const proj = sessions.createProject('Recovery Project', tempRoot);
      const sessA = sessions.createSession(proj.id, 'Session A', 'gemini', 'gemini-4-hydrogen');
      const sessB = sessions.createSession(proj.id, 'Session B', 'ollama', 'llama3.1');

      const opA1 = journal.createOperation(sessA.id, 'read_file', { path: 'a.txt' });
      const opA2 = journal.createOperation(sessA.id, 'write_file', { path: 'b.txt' });
      journal.updateStatus(opA2, 'running');

      const opA3 = journal.createOperation(sessA.id, 'list_directory', { path: '.' });
      journal.updateStatus(opA3, 'running');
      journal.updateStatus(opA3, 'succeeded', { count: 3 });

      const opB1 = journal.createOperation(sessB.id, 'read_file', { path: 'c.txt' });
      journal.updateStatus(opB1, 'running');

      const changed = journal.recoverInterruptedOperations(sessA.id);
      assert.equal(changed, 2, 'Expected 2 interrupted operations recovered in sessA');

      assert.equal(journal.getOperation(opA1)?.status, 'outcome_unknown');
      assert.equal(journal.getOperation(opA2)?.status, 'outcome_unknown');
      assert.equal(journal.getOperation(opA3)?.status, 'succeeded');
      assert.equal(journal.getOperation(opA3)?.result, JSON.stringify({ count: 3 }));
      assert.equal(journal.getOperation(opB1)?.status, 'running', 'Unrelated session B must remain untouched');
      assert.equal(journal.canRetryOperation(opA2), false, 'outcome_unknown must never be auto-retried');

      return 'Verified FK enforcement, scoped recovery, preserved succeeded results, and untouched unrelated sessions.';
    });

    // 2. Journal State Transitions, Atomic Conditional Updates & Result Preservation
    await record('Journal Atomic State Transitions, Missing IDs & Result Preservation', async () => {
      const journal = new ExecutionJournalManager(testDb);
      const sessions = new SessionService(testDb);
      const proj = sessions.createProject('Journal Rules Project', tempRoot);
      const sess = sessions.createSession(proj.id, 'Rules Session', 'gemini', 'gemini-4-hydrogen');

      assert.throws(
        () => journal.updateStatus('missing-op-id', 'running'),
        (err: any) => err instanceof JournalError && err.message.includes('does not exist')
      );

      const op = journal.createOperation(sess.id, 'read_file', { path: 'x.ts' });

      assert.throws(
        () => journal.updateStatus(op, 'succeeded'),
        (err: any) => err instanceof JournalError && err.message.includes('Invalid journal state transition')
      );

      journal.updateStatus(op, 'running', { partial: 'step1' });
      const completed = journal.updateStatus(op, 'succeeded');
      assert.equal(completed.status, 'succeeded');
      assert.equal(completed.result, JSON.stringify({ partial: 'step1' }));

      // Duplicate / invalid transition after reaching terminal state must fail atomically and preserve row
      assert.throws(
        () => journal.updateStatus(op, 'failed', undefined, 'late error'),
        (err: any) => err instanceof JournalError && err.message.includes('Invalid journal state transition')
      );
      assert.equal(journal.getOperation(op)?.status, 'succeeded');
      assert.equal(journal.getOperation(op)?.error, null);

      const opUnknown = journal.createOperation(sess.id, 'write_file', { path: 'y.ts' });
      journal.updateStatus(opUnknown, 'outcome_unknown');
      assert.throws(
        () => journal.updateStatus(opUnknown, 'running'),
        (err: any) => err instanceof JournalError && err.message.includes('Invalid journal state transition')
      );

      return 'Verified atomic WHERE-guarded transitions, missing ID rejection, and result preservation.';
    });

    // 3. Sandbox Inspection, Path Traversal, Sibling-Prefix Defense & Immutability
    await record('Sandbox Containment, Sibling-Prefix Defense & File Immutability', async () => {
      const ws = path.join(tempRoot, 'ws');
      const wsSibling = path.join(tempRoot, 'ws-secret');
      const outside = path.join(tempRoot, 'outside');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(wsSibling, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      const insideFile = path.join(ws, 'readme.txt');
      const siblingFile = path.join(wsSibling, 'sibling.txt');
      const outsideFile = path.join(outside, 'secret.txt');

      fs.writeFileSync(insideFile, 'hello workspace', 'utf8');
      fs.writeFileSync(siblingFile, 'sibling secret', 'utf8');
      fs.writeFileSync(outsideFile, 'outside secret', 'utf8');

      const sandbox = new FilesystemSandbox(ws);

      const entries = sandbox.listDirectory('.');
      assert.equal(entries.some((e) => e.name === 'readme.txt' && !e.isDirectory), true);
      assert.equal(sandbox.readFile('readme.txt'), 'hello workspace');

      assert.throws(() => sandbox.sanitizePath('../../etc/passwd'), SandboxError);
      assert.throws(() => sandbox.readFile('../outside/secret.txt'), SandboxError);

      assert.throws(() => sandbox.sanitizePath('../ws-secret/sibling.txt'), SandboxError);
      assert.throws(() => sandbox.readFile(siblingFile), SandboxError);
      assert.throws(() => sandbox.writeFile('../ws-secret/pwn.txt', 'x'), SandboxError);

      assert.equal(fs.readFileSync(insideFile, 'utf8'), 'hello workspace');
      assert.equal(fs.readFileSync(siblingFile, 'utf8'), 'sibling secret');
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'outside secret');
      assert.equal(fs.existsSync(path.join(wsSibling, 'pwn.txt')), false);

      return 'Verified workspace inspection, traversal blocking, sibling-prefix defense, and file immutability.';
    });

    // 4. Sandbox Symlink & Dangling-Symlink Escape Defense
    await record('Sandbox Symlink & Nonexistent-Under-Symlink Escape Defense', async () => {
      const ws = path.join(tempRoot, 'sym-ws');
      const outside = path.join(tempRoot, 'sym-outside');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret', 'utf8');

      const dirLink = path.join(ws, 'escapelink');
      const fileLink = path.join(ws, 'filelink.txt');
      const danglingLink = path.join(ws, 'danglinglink');

      try {
        fs.symlinkSync(outside, dirLink, 'dir');
        fs.symlinkSync(path.join(outside, 'secret.txt'), fileLink, 'file');
        fs.symlinkSync(path.join(outside, 'nonexistent.txt'), danglingLink, 'file');
      } catch (err: any) {
        if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOTSUP') {
          return { skipped: `Skipped: OS does not permit symlink creation (${err.code}).` };
        }
        throw err;
      }

      const sandbox = new FilesystemSandbox(ws);

      assert.throws(() => sandbox.sanitizePath('escapelink/secret.txt'), SandboxError);
      assert.throws(() => sandbox.readFile('escapelink/secret.txt'), SandboxError);

      assert.throws(() => sandbox.sanitizePath('escapelink/subdir/created.txt'), SandboxError);
      assert.throws(() => sandbox.writeFile('escapelink/subdir/created.txt', 'escape'), SandboxError);

      assert.throws(() => sandbox.sanitizePath('filelink.txt'), SandboxError);
      assert.throws(() => sandbox.readFile('filelink.txt'), SandboxError);

      assert.throws(() => sandbox.sanitizePath('danglinglink'), SandboxError);
      assert.throws(() => sandbox.writeFile('danglinglink', 'escape'), SandboxError);

      assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'top-secret');
      assert.equal(fs.existsSync(path.join(outside, 'subdir')), false);
      assert.equal(fs.existsSync(path.join(outside, 'nonexistent.txt')), false);

      return 'Blocked existing symlinks, nonexistent paths under symlinked dirs, file symlinks, and dangling symlinks.';
    });

    // 5a. Sandbox Read Size Cap & Non-Truncating Hard-Link Defense
    await record('Sandbox Read Size Cap & Non-Truncating Hard-Link Defense', async () => {
      const ws = path.join(tempRoot, 'cap-hardlink-ws');
      const outside = path.join(tempRoot, 'cap-hardlink-outside');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      const smallSandbox = new FilesystemSandbox(ws, { maxReadBytes: 32 });
      fs.writeFileSync(path.join(ws, 'small.txt'), 'ok', 'utf8');
      fs.writeFileSync(path.join(ws, 'large.txt'), 'x'.repeat(128), 'utf8');

      assert.equal(smallSandbox.readFile('small.txt'), 'ok');
      assert.throws(
        () => smallSandbox.readFile('large.txt'),
        (err: any) => err instanceof SandboxError && err.message.includes('maximum allowed read size')
      );

      // Hard-link write rejection MUST NOT truncate target contents
      const externalTarget = path.join(outside, 'keep-me.txt');
      const hardLinkPath = path.join(ws, 'linked.txt');
      fs.writeFileSync(externalTarget, 'keep-me', 'utf8');
      fs.linkSync(externalTarget, hardLinkPath);

      assert.throws(
        () => smallSandbox.writeFile('linked.txt', 'overwritten'),
        (err: any) => err instanceof SandboxError && err.message.includes('hard links')
      );
      assert.equal(
        fs.readFileSync(externalTarget, 'utf8'),
        'keep-me',
        'Hard-linked file content must never be truncated on rejected writeFile'
      );

      return 'Verified read size cap enforcement and non-truncating hard-link rejection.';
    });

    // 5b. Sandbox FIFO Non-Blocking Defense (POSIX only)
    await record('Sandbox FIFO Non-Blocking Defense', async () => {
      if (process.platform === 'win32') {
        return { skipped: 'Skipped: POSIX FIFOs (mkfifo) are not supported on Windows.' };
      }

      const ws = path.join(tempRoot, 'fifo-ws');
      fs.mkdirSync(ws, { recursive: true });

      const smallSandbox = new FilesystemSandbox(ws, { maxReadBytes: 32 });
      const fifoPath = path.join(ws, 'pipe.fifo');
      try {
        execFileSync('mkfifo', [fifoPath]);
      } catch (err: any) {
        if (
          err?.code === 'ENOENT' ||
          err?.code === 'ENOSYS' ||
          err?.code === 'EPERM' ||
          err?.code === 'EACCES'
        ) {
          return { skipped: `Skipped: mkfifo is unavailable on this OS (${err.code}).` };
        }
        throw err;
      }

      const t0 = Date.now();
      assert.throws(
        () => smallSandbox.readFile('pipe.fifo'),
        (err: any) => err instanceof SandboxError && err.message.includes('not a regular file')
      );
      assert.throws(
        () => smallSandbox.writeFile('pipe.fifo', 'hello'),
        (err: any) => err instanceof SandboxError && err.message.includes('non-regular file')
      );
      assert.equal(Date.now() - t0 < 1000, true, 'FIFO rejection must not block');

      return 'Verified FIFO rejection without hang.';
    });

    // 5c. Sandbox Directory Junction Escape & Windows Fallback Guard Defense
    await record('Sandbox Directory Junction Escape & Windows Fallback Guard Defense', async () => {
      const ws = path.join(tempRoot, 'junc-ws');
      const outside = path.join(tempRoot, 'junc-outside');
      const danglingTarget = path.join(tempRoot, 'junc-dangling-target');
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.mkdirSync(danglingTarget, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'junction-secret', 'utf8');

      // Directory junctions work on Windows without elevated symlink privileges and map to directory symlinks on POSIX.
      const junctionPath = path.join(ws, 'junction-out');
      const danglingJunctionPath = path.join(ws, 'junction-dangling');
      fs.symlinkSync(outside, junctionPath, 'junction');
      fs.symlinkSync(danglingTarget, danglingJunctionPath, 'junction');
      fs.rmSync(danglingTarget, { recursive: true, force: true });

      const sandbox = new FilesystemSandbox(ws);

      assert.throws(() => sandbox.sanitizePath('junction-out'), SandboxError);
      assert.throws(() => sandbox.sanitizePath('junction-out/secret.txt'), SandboxError);
      assert.throws(() => sandbox.readFile('junction-out/secret.txt'), SandboxError);
      assert.throws(() => sandbox.sanitizePath('junction-out/subdir/created.txt'), SandboxError);
      assert.throws(() => sandbox.writeFile('junction-out/subdir/created.txt', 'escape'), SandboxError);
      assert.throws(() => sandbox.listDirectory('junction-out'), SandboxError);
      assert.throws(() => sandbox.inspectFile('junction-out/secret.txt'), SandboxError);

      assert.throws(() => sandbox.sanitizePath('junction-dangling'), SandboxError);
      assert.throws(() => sandbox.readFile('junction-dangling/secret.txt'), SandboxError);
      assert.throws(() => sandbox.writeFile('junction-dangling/new.txt', 'escape'), SandboxError);

      const rootEntries = sandbox.listDirectory('.');
      const juncEntry = rootEntries.find((e) => e.name === 'junction-out');
      assert.ok(juncEntry, 'Directory junction should be visible in directory listing');
      assert.equal(juncEntry.isSymlink, true, 'Directory junction must be flagged as symlink/reparse point');
      assert.equal(juncEntry.isDirectory, false, 'External junction target must not be exposed as traversable directory');
      assert.equal(juncEntry.size, 0);

      assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'junction-secret');
      assert.equal(fs.existsSync(path.join(outside, 'subdir')), false);

      // Verify Windows reserved DOS device name detector & no-O_NOFOLLOW post-open fallback path
      for (const dev of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'NUL.txt', 'com1', 'COM9.log', 'LPT1', 'lpt9.dat', 'nul .']) {
        assert.equal(isWindowsReservedDeviceName(dev), true, `Expected DOS device name to be flagged: ${dev}`);
      }
      for (const safe of ['console.ts', 'prn_utils.ts', 'aux_helper.js', 'nul2.txt', 'com10.txt', 'lpt0.txt']) {
        assert.equal(isWindowsReservedDeviceName(safe), false, `Expected regular filename to be allowed: ${safe}`);
      }

      const fallbackSandbox = new FilesystemSandbox(ws, { forcePostOpenLinkValidation: true });
      fallbackSandbox.writeFile('fallback/created.txt', 'v1');
      assert.equal(fallbackSandbox.readFile('fallback/created.txt'), 'v1');
      fallbackSandbox.writeFile('fallback/created.txt', 'v2');
      assert.equal(fallbackSandbox.readFile('fallback/created.txt'), 'v2');

      const externalHardLinkTarget = path.join(outside, 'hl-keep.txt');
      fs.writeFileSync(externalHardLinkTarget, 'untouched', 'utf8');
      fs.linkSync(externalHardLinkTarget, path.join(ws, 'fallback-link.txt'));
      assert.throws(() => fallbackSandbox.writeFile('fallback-link.txt', 'overwrite'), SandboxError);
      assert.equal(fs.readFileSync(externalHardLinkTarget, 'utf8'), 'untouched');

      return 'Blocked directory junction & dangling junction escapes and verified Windows DOS-device & post-open fallback guards.';
    });

    // 6. Gemini Genuine Functional Probe & Secret Redaction Tests
    await record('Gemini Genuine Functional Tool Probe & Secret Redaction', async () => {
      const fakeSecret = 'AIzaSyFakeSecretValue1234567890';

      const passingGemini = new GeminiProvider({
        apiKey: fakeSecret,
        clientFactory: () => ({
          interactions: {
            create: async () => ({
              steps: [
                {
                  type: 'function_call',
                  id: 'fc_1',
                  name: 'list_directory',
                  arguments: { path: '.' },
                },
              ],
            }),
          },
        }),
      });
      const passCaps = await passingGemini.probeCapabilities('gemini-4-hydrogen');
      assert.equal(passCaps.probeExecuted, true);
      assert.equal(passCaps.functionalProbePassed, true);
      assert.equal(passCaps.supportsTools, true);

      const failingGemini = new GeminiProvider({
        apiKey: fakeSecret,
        clientFactory: () => ({
          interactions: {
            create: async () => ({
              output_text: 'I cannot run tools.',
              steps: [{ type: 'model_output', content: [{ type: 'text', text: 'I cannot run tools.' }] }],
            }),
          },
        }),
      });
      const failCaps = await failingGemini.probeCapabilities('gemini-non-tool');
      assert.equal(failCaps.probeExecuted, true);
      assert.equal(failCaps.functionalProbePassed, false);
      assert.equal(failCaps.supportsTools, false);

      const errorGemini = new GeminiProvider({
        apiKey: fakeSecret,
        clientFactory: () => ({
          interactions: {
            create: async () => {
              throw new Error(`Request rejected for key=${fakeSecret}`);
            },
          },
        }),
      });
      const errCaps = await errorGemini.probeCapabilities('gemini-4-hydrogen');
      assert.equal(errCaps.functionalProbePassed, false);
      assert.equal(errCaps.error?.includes(fakeSecret), false, 'API key must be redacted from probe error');
      assert.equal(errCaps.error?.includes('[REDACTED]'), true);

      const slowGemini = new GeminiProvider({
        apiKey: fakeSecret,
        timeoutMs: 40,
        clientFactory: () => ({
          interactions: {
            create: () => new Promise(() => {}),
          },
        }),
      });
      const timeoutCaps = await slowGemini.probeCapabilities('gemini-4-hydrogen');
      assert.equal(timeoutCaps.functionalProbePassed, false);
      assert.equal(timeoutCaps.error?.includes('timed out'), true);

      return 'Verified Gemini probes validate tool calls, redact secrets, and enforce timeouts.';
    });

    // 7. Ollama Independent Advertised vs Functional Capability Probe & Strict Tool Validation
    await record('Ollama Independent Probing & Strict list_directory Validation', async () => {
      type ProbeMode =
        | 'advertised_true_probe_false'
        | 'advertised_false_probe_true'
        | 'wrong_tool_name'
        | 'malformed_args_missing_path'
        | 'malformed_args_bad_type'
        | 'timeout';

      let mode: ProbeMode = 'advertised_true_probe_false';

      await withLocalHttpServer(async (req, res) => {
        if (mode === 'timeout') {
          await new Promise((r) => setTimeout(r, 150));
        }

        if (req.url === '/api/tags') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: [{ name: 'llama3.1' }, { name: 'custom-local' }] }));
          return;
        }

        if (req.url === '/api/show') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          const caps = mode === 'advertised_false_probe_true' ? ['completion'] : ['completion', 'tools'];
          res.end(JSON.stringify({ capabilities: caps }));
          return;
        }

        if (req.url === '/api/chat') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (mode === 'advertised_true_probe_false') {
            res.end(JSON.stringify({ message: { role: 'assistant', content: 'Sure, here is text.' } }));
          } else if (mode === 'wrong_tool_name') {
            res.end(
              JSON.stringify({
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ function: { name: 'read_file', arguments: { path: '.' } } }],
                },
              })
            );
          } else if (mode === 'malformed_args_missing_path') {
            res.end(
              JSON.stringify({
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ function: { name: 'list_directory', arguments: {} } }],
                },
              })
            );
          } else if (mode === 'malformed_args_bad_type') {
            res.end(
              JSON.stringify({
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ function: { name: 'list_directory', arguments: { path: 123 } } }],
                },
              })
            );
          } else {
            res.end(
              JSON.stringify({
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{ function: { name: 'list_directory', arguments: { path: '.' } } }],
                },
              })
            );
          }
          return;
        }

        res.writeHead(404);
        res.end();
      }, async (baseUrl) => {
        const ollama = new OllamaProvider({ endpoint: baseUrl, timeoutMs: 80 });

        mode = 'advertised_true_probe_false';
        const caps1 = await ollama.probeCapabilities('llama3.1');
        assert.equal(caps1.advertisedToolSupport, true);
        assert.equal(caps1.functionalProbePassed, false);
        assert.equal(caps1.supportsTools, false);

        mode = 'wrong_tool_name';
        const capsWrongName = await ollama.probeCapabilities('llama3.1');
        assert.equal(capsWrongName.functionalProbePassed, false);
        assert.equal(capsWrongName.supportsTools, false);

        mode = 'malformed_args_missing_path';
        const capsNoPath = await ollama.probeCapabilities('llama3.1');
        assert.equal(capsNoPath.functionalProbePassed, false);
        assert.equal(capsNoPath.supportsTools, false);

        mode = 'malformed_args_bad_type';
        const capsBadType = await ollama.probeCapabilities('llama3.1');
        assert.equal(capsBadType.functionalProbePassed, false);
        assert.equal(capsBadType.supportsTools, false);

        mode = 'advertised_false_probe_true';
        const caps2 = await ollama.probeCapabilities('custom-local');
        assert.equal(caps2.advertisedToolSupport, false);
        assert.equal(caps2.functionalProbePassed, true);
        assert.equal(caps2.supportsTools, true);

        mode = 'timeout';
        const caps3 = await ollama.probeCapabilities('llama3.1');
        assert.equal(caps3.functionalProbePassed, false);
        assert.equal(caps3.error?.includes('timed out'), true);
      });

      return 'Verified Ollama probe enforces exact list_directory tool name, valid path argument, and timeout handling.';
    });

    // 8. End-to-End Provider-Switching State Continuity Test
    await record('Provider-Switching State Continuity (Gemini <-> Ollama)', async () => {
      const sessions = new SessionService(testDb);
      const proj = sessions.createProject('Multi-Provider Project', tempRoot);
      const sess = sessions.createSession(proj.id, 'Continuity Test', 'gemini', 'gemini-4-hydrogen');

      let capturedOllamaMessages: any[] = [];

      await withLocalHttpServer(async (req, res) => {
        if (req.url === '/api/chat') {
          let body = '';
          for await (const chunk of req) body += chunk;
          const parsed = JSON.parse(body);
          capturedOllamaMessages = parsed.messages;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: `Ollama continued after ${parsed.messages.length} prior turns.`,
              },
              eval_count: 18,
              prompt_eval_count: 22,
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      }, async (ollamaUrl) => {
        const gemini = new GeminiProvider({
          apiKey: 'fake-key-for-continuity-test',
          clientFactory: () => ({
            interactions: {
              create: async () => ({
                output_text: 'Gemini analyzed the repository structure.',
                steps: [],
                usage: { total_tokens: 45 },
              }),
            },
          }),
        });
        const ollama = new OllamaProvider({ endpoint: ollamaUrl });

        const res1 = await sessions.sendSessionMessage(sess.id, 'Inspect the repo.', gemini);
        assert.equal(res1.provider, 'gemini');
        assert.equal(res1.content, 'Gemini analyzed the repository structure.');

        const updatedSession = sessions.switchSessionProvider(sess.id, 'ollama', 'qwen2.5-coder');
        assert.equal(updatedSession.id, sess.id);
        assert.equal(updatedSession.project_id, proj.id);
        assert.equal(updatedSession.provider, 'ollama');
        assert.equal(updatedSession.model, 'qwen2.5-coder');

        const res2 = await sessions.sendSessionMessage(sess.id, 'Summarize next steps.', ollama);
        assert.equal(res2.provider, 'ollama');
        assert.equal(capturedOllamaMessages.length, 3, 'Ollama must receive user1, assistant1, user2');
        assert.equal(capturedOllamaMessages[0].content, 'Inspect the repo.');
        assert.equal(capturedOllamaMessages[1].content, 'Gemini analyzed the repository structure.');
        assert.equal(capturedOllamaMessages[2].content, 'Summarize next steps.');

        const storedMessages = sessions.getSessionMessages(sess.id);
        assert.equal(storedMessages.length, 4);
        assert.deepEqual(
          storedMessages.map((m) => [m.role, m.provider]),
          [
            ['user', 'gemini'],
            ['assistant', 'gemini'],
            ['user', 'ollama'],
            ['assistant', 'ollama'],
          ]
        );
      });

      return 'Verified seamless Gemini -> Ollama session continuity with persisted conversation context.';
    });

    // 9. SessionService Provider Failure Orphan Prevention
    await record('SessionService Prevents Orphan User Messages on Provider Failure', async () => {
      const sessions = new SessionService(testDb);
      const proj = sessions.createProject('Orphan Prevention Project', tempRoot);
      const sess = sessions.createSession(proj.id, 'Failure Recovery', 'gemini', 'gemini-4-hydrogen');

      let shouldFail = true;
      const seenHistories: any[] = [];

      const flakyGemini = new GeminiProvider({
        apiKey: 'fake-key-for-orphan-test',
        clientFactory: () => ({
          interactions: {
            create: async (params: any) => {
              seenHistories.push(params.input);
              if (shouldFail) {
                throw new Error('Upstream provider temporarily unavailable');
              }
              return {
                output_text: 'Recovered response.',
                steps: [],
                usage: { total_tokens: 12 },
              };
            },
          },
        }),
      });

      await assert.rejects(
        () => sessions.sendSessionMessage(sess.id, 'First failed prompt', flakyGemini),
        /temporarily unavailable/
      );

      assert.equal(
        sessions.getSessionMessages(sess.id).length,
        0,
        'Failed provider call must not leave an orphan user message in SQLite'
      );

      shouldFail = false;
      const okRes = await sessions.sendSessionMessage(sess.id, 'Clean retry prompt', flakyGemini);
      assert.equal(okRes.content, 'Recovered response.');
      assert.equal(
        seenHistories[1],
        'Clean retry prompt',
        'Retry after failed call must not contain duplicate/orphan user turns'
      );

      const stored = sessions.getSessionMessages(sess.id);
      assert.deepEqual(
        stored.map((m) => [m.role, m.content]),
        [
          ['user', 'Clean retry prompt'],
          ['assistant', 'Recovered response.'],
        ]
      );

      return 'Verified failed provider calls roll back without orphan user messages or consecutive user turns.';
    });

    // 10. ChatMessage Tool-Call & Tool-Result Continuity Across Providers
    await record('ChatMessage Tool-Call & Tool-Result Serialization (Gemini & Ollama)', async () => {
      const sessions = new SessionService(testDb);
      const proj = sessions.createProject('Tool Continuity Project', tempRoot);
      const sess = sessions.createSession(proj.id, 'Tool Session', 'gemini', 'gemini-4-hydrogen');

      const geminiInputs: any[] = [];
      let turn = 0;

      const gemini = new GeminiProvider({
        apiKey: 'fake-key-for-tool-continuity',
        clientFactory: () => ({
          interactions: {
            create: async (params: any) => {
              geminiInputs.push(params.input);
              turn++;
              if (turn === 1) {
                return {
                  output_text: '',
                  steps: [
                    {
                      type: 'function_call',
                      id: 'call_dir_1',
                      name: 'list_directory',
                      arguments: { path: 'src' },
                    },
                  ],
                  usage: { total_tokens: 20 },
                };
              }
              return {
                output_text: 'Saw index.ts inside src.',
                steps: [],
                usage: { total_tokens: 30 },
              };
            },
          },
        }),
      });

      const r1 = await sessions.sendSessionMessage(sess.id, 'Check src folder', gemini);
      assert.equal(r1.toolCalls.length, 1);
      assert.equal(r1.toolCalls[0].name, 'list_directory');

      sessions.saveToolResults(sess.id, [
        {
          callId: 'call_dir_1',
          name: 'list_directory',
          result: JSON.stringify({ entries: ['index.ts'] }),
        },
      ]);

      // Turn 2 with Gemini: must receive assistant function_call AND tool function_result in steps
      const r2 = await sessions.sendSessionMessage(sess.id, 'What did you find?', gemini);
      assert.equal(r2.content, 'Saw index.ts inside src.');
      assert.equal(Array.isArray(geminiInputs[1]), true);
      const stepTypes = geminiInputs[1].map((s: any) => s.type);
      assert.equal(stepTypes.includes('function_call'), true);
      assert.equal(stepTypes.includes('function_result'), true);
      const fcStep = geminiInputs[1].find((s: any) => s.type === 'function_call');
      const frStep = geminiInputs[1].find((s: any) => s.type === 'function_result');
      assert.equal(fcStep.id, 'call_dir_1');
      assert.deepEqual(fcStep.arguments, { path: 'src' });
      assert.equal(frStep.call_id, 'call_dir_1');
      assert.equal(frStep.name, 'list_directory');

      // Turn 3 with Ollama: must preserve assistant.tool_calls AND tool role message
      let ollamaPayloadMessages: any[] = [];
      await withLocalHttpServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        ollamaPayloadMessages = JSON.parse(body).messages;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: { role: 'assistant', content: 'Ollama sees the tool history.' },
          })
        );
      }, async (ollamaUrl) => {
        const ollama = new OllamaProvider({ endpoint: ollamaUrl });
        sessions.switchSessionProvider(sess.id, 'ollama', 'llama3.1');
        const r3 = await sessions.sendSessionMessage(sess.id, 'Confirm tool call history', ollama);
        assert.equal(r3.content, 'Ollama sees the tool history.');

        const assistantWithTools = ollamaPayloadMessages.find(
          (m) => m.role === 'assistant' && Array.isArray(m.tool_calls)
        );
        assert.ok(assistantWithTools, 'Ollama must receive stored assistant.tool_calls');
        assert.equal(assistantWithTools.tool_calls[0].function.name, 'list_directory');

        const toolMsg = ollamaPayloadMessages.find((m) => m.role === 'tool');
        assert.ok(toolMsg, 'Ollama must receive stored tool result message');
        assert.equal(toolMsg.tool_name, 'list_directory');
        assert.equal(toolMsg.content, JSON.stringify({ entries: ['index.ts'] }));
      });

      return 'Verified tool_calls and tool_results survive SQLite storage and serialize for both Gemini and Ollama.';
    });

    // 11. API Security, Auth-Before-Parse, Sanitized Errors, 409 Conflict, Token Notice & IPv6
    await record('API Security, Auth-Before-Parse, JSON Errors, 409 Conflict & IPv6 Loopback', async () => {
      const allowedWsRoot = path.join(tempRoot, 'authorized-workspaces');
      const projectWs = path.join(allowedWsRoot, 'app-one');
      const projectWs2 = path.join(allowedWsRoot, 'app-two');
      const unauthorizedWs = path.join(tempRoot, 'unauthorized-dir');
      fs.mkdirSync(projectWs, { recursive: true });
      fs.mkdirSync(projectWs2, { recursive: true });
      fs.mkdirSync(unauthorizedWs, { recursive: true });
      fs.writeFileSync(path.join(projectWs, 'index.ts'), 'export const ok = true;\n', 'utf8');

      // Verify ephemeral startup token banner behavior without exposing over HTTP
      const ephemeralAuth = new ApiAuthManager('');
      assert.equal(ephemeralAuth.isEphemeralToken(), true);
      const localBanner = ephemeralAuth.getStartupTokenBanner({ isHosted: false });
      assert.ok(localBanner && localBanner.includes(ephemeralAuth.getOperatorToken()));
      assert.equal(ephemeralAuth.getStartupTokenBanner({ isHosted: true }), null);

      const authManager = new ApiAuthManager('test-secret-bearer-token');
      assert.equal(authManager.isEphemeralToken(), false);
      assert.equal(authManager.getStartupTokenBanner({ isHosted: false }), null);

      const workspacePolicy = new WorkspacePolicy([allowedWsRoot]);
      const { app } = createApiApp({ database: testDb, authManager, workspacePolicy });

      await withLocalHttpServer(app, async (baseUrl) => {
        // 1. Health endpoint is public and never leaks tokens
        const healthRes = await fetch(`${baseUrl}/api/health`);
        assert.equal(healthRes.status, 200);
        const healthText = await healthRes.text();
        assert.equal(healthText.includes('test-secret-bearer-token'), false);

        // 2. Removed /api/tests/phase1 returns 404
        const removedTestsRes = await fetch(`${baseUrl}/api/tests/phase1`, {
          headers: { Authorization: 'Bearer test-secret-bearer-token' },
        });
        assert.equal(removedTestsRes.status, 404);

        // 3. Unauthenticated malformed JSON must fail at auth (401) BEFORE express.json parses
        const unauthBadJson = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{invalid-json',
        });
        assert.equal(unauthBadJson.status, 401);

        // 4. Authenticated malformed JSON must return sanitized 400 JSON with no HTML/stack/paths
        const authBadJson = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            'Content-Type': 'application/json',
          },
          body: '{invalid-json',
        });
        assert.equal(authBadJson.status, 400);
        assert.equal(authBadJson.headers.get('content-type')?.includes('application/json'), true);
        const badJsonText = await authBadJson.text();
        assert.equal(JSON.parse(badJsonText).error, 'Invalid JSON request body.');
        assert.equal(badJsonText.includes('SyntaxError'), false);
        assert.equal(badJsonText.includes('server.ts'), false);
        assert.equal(badJsonText.includes('/app/'), false);

        // 5. Untrusted Host header denied; IPv6 loopback [::1]:3000 accepted; spoofed [::1]@evil denied
        const badHost = await rawHttpRequest({
          url: `${baseUrl}/api/projects`,
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            Host: 'evil.attacker.com',
          },
        });
        assert.equal(badHost.status, 403);

        const ipv6Host = await rawHttpRequest({
          url: `${baseUrl}/api/projects`,
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            Host: '[::1]:3000',
          },
        });
        assert.equal(ipv6Host.status, 200);

        const spoofedIpv6Host = await rawHttpRequest({
          url: `${baseUrl}/api/projects`,
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            Host: '[::1]@evil.com',
          },
        });
        assert.equal(spoofedIpv6Host.status, 403);

        // 6. Origin validation for evil origin vs IPv6 loopback origin
        const badOriginRes = await fetch(`${baseUrl}/api/projects`, {
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            Origin: 'https://evil.attacker.com',
          },
        });
        assert.equal(badOriginRes.status, 403);

        const ipv6OriginRes = await fetch(`${baseUrl}/api/projects`, {
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            Origin: 'http://[::1]:3000',
          },
        });
        assert.equal(ipv6OriginRes.status, 200);

        // 7. Unauthorized root blocked
        const forbiddenRootRes = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Escape', rootPath: unauthorizedWs }),
        });
        assert.equal(forbiddenRootRes.status, 403);

        // 8. Default ID uses randomUUID & duplicate ID returns 409 Conflict without overwriting
        const autoIdRes = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Auto UUID Project', rootPath: projectWs }),
        });
        assert.equal(autoIdRes.status, 200);
        const autoIdBody: any = await autoIdRes.json();
        assert.match(autoIdBody.projectId, /^proj-[0-9a-f-]{36}$/i);

        const okCreateRes = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ id: 'auth-proj', name: 'App One', rootPath: projectWs }),
        });
        assert.equal(okCreateRes.status, 200);

        const conflictRes = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer test-secret-bearer-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ id: 'auth-proj', name: 'Hijacked Name', rootPath: projectWs2 }),
        });
        assert.equal(conflictRes.status, 409);

        const existingRow = testDb
          .prepare('SELECT name, root_path FROM projects WHERE id = ?')
          .get('auth-proj') as { name: string; root_path: string };
        assert.equal(existingRow.name, 'App One');
        assert.equal(existingRow.root_path, fs.realpathSync(projectWs));

        // 9. Sandboxed file inspection & traversal check
        const filesRes = await fetch(`${baseUrl}/api/projects/auth-proj/files`, {
          headers: { Authorization: 'Bearer test-secret-bearer-token' },
        });
        assert.equal(filesRes.status, 200);
        const filesBody: any = await filesRes.json();
        assert.equal(filesBody.entries.some((e: any) => e.name === 'index.ts'), true);

        const traversalFilesRes = await fetch(
          `${baseUrl}/api/projects/auth-proj/files?path=${encodeURIComponent('../../etc')}`,
          { headers: { Authorization: 'Bearer test-secret-bearer-token' } }
        );
        assert.equal(traversalFilesRes.status, 403);
      });

      return 'Verified auth-before-parse, JSON error handler, 409 conflicts, token banner rules, and IPv6 loopback checks.';
    });

    // 12. Dev Vite Root Isolation, Dev File Guard & External DB Location
    await record('Dev Vite Root Isolation, Dev File Guard & External DB Location', async () => {
      // Default DB path must live outside the project root
      const defaultDbPath = resolveDefaultDbPath();
      assert.equal(
        FilesystemSandbox.isContainedPath(process.cwd(), defaultDbPath),
        false,
        `Default DB path '${defaultDbPath}' must reside outside project root '${process.cwd()}'`
      );

      const authManager = new ApiAuthManager('dev-guard-test-token');
      const workspacePolicy = new WorkspacePolicy([tempRoot]);
      const { app } = createApiApp({ database: testDb, authManager, workspacePolicy });
      const frontend = await attachFrontendMiddleware(app, { isProduction: false });

      try {
        await withLocalHttpServer(app, async (baseUrl) => {
          // Frontend root (client/index.html) is served cleanly
          const rootRes = await fetch(`${baseUrl}/`);
          assert.equal(rootRes.status, 200);
          const rootHtml = await rootRes.text();
          assert.equal(rootHtml.includes('OpenCode Studio'), true);

          // Sensitive project-root files & DB paths must be denied without a token
          const blockedPaths = [
            '/.opencode/opencode.db',
            '/.opencode/opencode.db-wal',
            '/server.ts',
            '/server/db.ts',
            '/.env',
            '/%2eenv',
            '/package.json',
            '/vite.config.ts',
            '/tsconfig.server.json',
            '/tsconfig.client.json',
          ];

          for (const p of blockedPaths) {
            const res = await fetch(`${baseUrl}${p}`);
            assert.equal(res.status, 403, `Expected 403 for sensitive dev path '${p}', got ${res.status}`);
          }

          // Unknown /api/tests/phase1 still returns 404 JSON even with SPA fallback attached
          const removedApiRes = await fetch(`${baseUrl}/api/tests/phase1`, {
            headers: { Authorization: `Bearer ${authManager.getOperatorToken()}` },
          });
          assert.equal(removedApiRes.status, 404);
        });
      } finally {
        await frontend.close?.();
      }

      return 'Verified client/ Vite isolation, 403 denial for DB/server/.env files, and out-of-tree DB default.';
    });

    // 13. Live Environment Probes (Reported as skipped if external credentials/daemon unavailable)
    await record('Live Gemini API Probe (Environment Dependent)', async () => {
      const key = process.env.GEMINI_API_KEY;
      if (!key || key === 'MY_GEMINI_API_KEY') {
        return { skipped: 'Skipped: GEMINI_API_KEY is not configured in environment.' };
      }
      const gemini = new GeminiProvider({ apiKey: key, timeoutMs: 15000 });
      const caps = await gemini.probeCapabilities('gemini-3.5-flash-lite');
      assert.equal(caps.functionalProbePassed, true, caps.notes);
      return `Live Gemini tool probe succeeded for 'gemini-3.5-flash-lite': ${caps.notes}`;
    });

    await record('Live Ollama Daemon Probe (Environment Dependent)', async () => {
      const endpoint = process.env.OLLAMA_ENDPOINT || 'http://localhost:11434';
      const ollama = new OllamaProvider({ endpoint, timeoutMs: 2500 });
      const conn = await ollama.testConnection();
      if (!conn.success) {
        return { skipped: `Skipped: local Ollama daemon unavailable (${conn.message}).` };
      }
      const models = await ollama.listModels();
      if (models.length === 0) {
        return { skipped: 'Skipped: Ollama is running but no local models are installed.' };
      }
      const caps = await ollama.probeCapabilities(models[0]);
      return `Live Ollama probe executed on '${models[0]}': advertised=${caps.advertisedToolSupport}, functional=${caps.functionalProbePassed}`;
    });
  } finally {
    testDb.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  return results;
}
