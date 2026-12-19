import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { createApiApp } from '../server.js';
import { createDatabase } from './db.js';
import { ApiAuthManager, WorkspacePolicy } from './security.js';

test('Stage B.5: GET /api/providers/status requires auth and never exposes GEMINI_API_KEY value', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-stageb-'));
  const db = createDatabase(path.join(tmpDir, 'test.db'));
  const authManager = new ApiAuthManager('stageb-test-token-123456');
  const workspacePolicy = new WorkspacePolicy([tmpDir]);
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const fakeSecret = 'AIzaSyTESTSECRET_DO_NOT_LEAK_999';

  const { app } = createApiApp({ database: db, authManager, workspacePolicy });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Unauthenticated must be 401
    const unauth = await fetch(`${baseUrl}/api/providers/status`);
    assert.equal(unauth.status, 401);

    // Without key configured
    delete process.env.GEMINI_API_KEY;
    const resUnset = await fetch(`${baseUrl}/api/providers/status`, {
      headers: { Authorization: 'Bearer stageb-test-token-123456' },
    });
    assert.equal(resUnset.status, 200);
    const jsonUnset = (await resUnset.json()) as any;
    assert.equal(jsonUnset.gemini.configured, false);
    assert.equal(typeof jsonUnset.ollama.endpoint, 'string');

    // With key configured — reports true and NEVER leaks the secret
    process.env.GEMINI_API_KEY = fakeSecret;
    const resSet = await fetch(`${baseUrl}/api/providers/status`, {
      headers: { Authorization: 'Bearer stageb-test-token-123456' },
    });
    assert.equal(resSet.status, 200);
    const rawBody = await resSet.text();
    assert.equal(rawBody.includes(fakeSecret), false);
    const jsonSet = JSON.parse(rawBody);
    assert.equal(jsonSet.gemini.configured, true);
  } finally {
    if (prevGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
