import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { fetchWithRetry, fetchJsonWithRetry, HttpError } from '../src/http.js';

async function withServer(handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: path => `http://127.0.0.1:${port}${path}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('fetchWithRetry retries 429 and honors Retry-After', async () => {
  let calls = 0;
  const server = await withServer((req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'rate limited' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  try {
    const data = await fetchJsonWithRetry(server.url('/x'), { retries: 2, retryDelayMs: 5 });
    assert.deepEqual(data, { ok: true });
    assert.equal(calls, 2);
  } finally {
    await server.close();
  }
});

test('fetchWithRetry does not retry non-retryable 4xx', async () => {
  let calls = 0;
  const server = await withServer((req, res) => {
    calls++;
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('bad request');
  });
  try {
    await assert.rejects(
      () => fetchWithRetry(server.url('/x'), { retries: 3, retryDelayMs: 5, timeoutMs: 500 }),
      error => error instanceof HttpError && error.status === 400,
    );
    assert.equal(calls, 1);
  } finally {
    await server.close();
  }
});

test('fetchWithRetry retries retryable statuses up to the retry count', async () => {
  let calls = 0;
  const server = await withServer((req, res) => {
    calls++;
    res.writeHead(503, { 'content-type': 'text/plain' });
    res.end('unavailable');
  });
  try {
    await assert.rejects(
      () => fetchWithRetry(server.url('/x'), { retries: 2, retryDelayMs: 5, timeoutMs: 500 }),
      error => error instanceof HttpError && error.status === 503,
    );
    assert.equal(calls, 3);
  } finally {
    await server.close();
  }
});
