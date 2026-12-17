import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { promisify } from 'node:util';

// The runner must not inherit any open handles from the test process.
const child = (script: string) => promisify(execFile)(process.execPath, [
  '--input-type=module', '-e', `import {waitForHealth} from './scripts/smoke-health.mjs'; ${script}`,
], { timeout: 8000 });

test('pending health request stays alive and times out explicitly instead of exit 13', async () => {
  await assert.rejects(child(`globalThis.fetch = (_, {signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }); await waitForHealth('http://127.0.0.1', 150, 20);`), (error: any) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /health request timed out/);
    return true;
  });
});

test('only successful HTTP with explicit readiness lets the smoke run proceed', async () => {
  let calls = 0;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/health');
    calls++;
    if (calls === 1) return req.socket.destroy();
    if (calls === 2) res.statusCode = 503;
    res.end(JSON.stringify({ ready: calls !== 3 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const {port} = server.address() as import('node:net').AddressInfo;
    await child(`await waitForHealth('http://127.0.0.1:${port}', 4000, 50);`);
    assert.equal(calls, 4);
  } finally {server.close();server.closeAllConnections();}
});

test('the actual smoke entry point uses the configured address and waits through a delayed start', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/health') res.end(JSON.stringify({ready:true}));
    else res.writeHead(418).end('{}'); // Deliberate stop at the first API assertion.
  });
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  const {port} = server.address() as import('node:net').AddressInfo;
  server.close();
  await once(server, 'close');
  const start = setTimeout(() => server.listen(port, '127.0.0.1'), 500);
  try {
    await assert.rejects(promisify(execFile)(process.execPath, ['scripts/self-hosted-smoke.mjs'], {
      env: {HUMANLY_API_KEY:'fixture', HUMANLY_BASE_URL:`http://127.0.0.1:${port}`}, timeout: 10000,
    }), (error: any) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /POST \/v1\/agents failed \(418\)/);
      return true;
    });
  } finally {clearTimeout(start);server.close();server.closeAllConnections();}
});
