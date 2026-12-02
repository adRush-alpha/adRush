import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.js';

const ctx = { waitUntil() {} };

test('config returns the public site key and the round, and no secrets', async () => {
  const response = await worker.fetch(new Request('https://adrush.test/api/config'), {
    TURNSTILE_SITE_KEY: 'site-key-public',
    FIREBASE_PROJECT_ID: 'adrush-825e9'
  }, ctx);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.siteKey, 'site-key-public');
  assert.equal(typeof body.open, 'number');
  assert.equal(typeof body.show, 'number');
  const text = JSON.stringify(body);
  assert.equal(text.includes('private'), false);
  assert.equal(text.includes('secret'), false);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('practice config is open on a rest day', async () => {
  const response = await worker.fetch(new Request('https://adrush.test/api/config'), {
    SCHEDULE: 'open',
    TURNSTILE_SITE_KEY: 'site'
  }, ctx);
  const body = await response.json();
  assert.equal(body.daily, 1);
  assert.equal(body.open, 1);
});

test('a run cannot start without a Firebase sign-in', async () => {
  const response = await worker.fetch(new Request('https://adrush.test/api/run/start', {
    method: 'POST',
    body: '{}'
  }), { FIREBASE_PROJECT_ID: 'adrush-825e9' }, ctx);
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.code, 'auth');
  assert.equal(JSON.stringify(body).includes('ans'), false);
});

test('unknown api paths 404 and pages fall through to the static files', async () => {
  const missing = await worker.fetch(new Request('https://adrush.test/api/nope'), {}, ctx);
  assert.equal(missing.status, 404);
  const page = await worker.fetch(new Request('https://adrush.test/index.html'), {
    ASSETS: { fetch: async () => new Response('page', { status: 200 }) }
  }, ctx);
  assert.equal(await page.text(), 'page');
});

test('health does not touch Firebase', async () => {
  const response = await worker.fetch(new Request('https://adrush.test/api/health'), {}, ctx);
  assert.deepEqual(await response.json(), { ok: true });
});
