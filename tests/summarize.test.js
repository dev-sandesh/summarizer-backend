const test = require('node:test');
const assert = require('node:assert/strict');

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    ended: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { this.ended = true; return this; },
  };
  return res;
}

test('handler falls back when primary model is unavailable and returns formatted label', async () => {
  const originalFetch = globalThis.fetch;
  process.env.EXTENSION_TOKEN = 'secret-tok';
  process.env.GROQ_API_KEY = 'gsk_test';

  const attempted = [];
  globalThis.fetch = async (url, opts) => {
    if (url.includes('posthog.com')) {
      return { ok: true, status: 200, async json() { return {}; } };
    }
    const body = JSON.parse(opts.body);
    attempted.push(body.model);
    if (body.model === 'openai/gpt-oss-20b') {
      return {
        ok: false,
        status: 404,
        async json() {
          return { error: { message: 'The model `openai/gpt-oss-20b` does not exist or you do not have access to it.' } };
        },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { model: body.model, choices: [{ message: { content: '• Clean summary' } }] };
      },
    };
  };

  try {
    delete require.cache[require.resolve('../api/summarize.js')];
    const handler = require('../api/summarize.js');
    const req = {
      method: 'POST',
      headers: { 'x-extension-token': 'secret-tok', 'x-forwarded-for': '1.2.3.4' },
      body: { title: 'Test', text: 'Word '.repeat(40), style: 'bullet', tone: 'professional' },
    };
    const res = createMockRes();
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(attempted, ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']);
    assert.equal(res.body.summary, '• Clean summary');
    assert.equal(res.body.model, 'GPT-OSS 120B · Groq');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.EXTENSION_TOKEN;
    delete process.env.GROQ_API_KEY;
  }
});

test('handler discovers Groq models dynamically when all static candidates fail', async () => {
  const originalFetch = globalThis.fetch;
  process.env.GROQ_API_KEY = 'gsk_test';

  globalThis.fetch = async (url, opts) => {
    if (url.endsWith('/models')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { data: [{ id: 'whisper-large-v3' }, { id: 'llama-4-scout-17b-16e-instruct' }] };
        },
      };
    }
    const body = JSON.parse(opts.body);
    if (body.model !== 'llama-4-scout-17b-16e-instruct') {
      return {
        ok: false,
        status: 404,
        async json() { return { error: { message: 'does not exist' } }; },
      };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { model: body.model, choices: [{ message: { content: 'Discovered!' } }] };
      },
    };
  };

  try {
    delete require.cache[require.resolve('../api/summarize.js')];
    const handler = require('../api/summarize.js');
    const req = {
      method: 'POST',
      headers: {},
      body: { title: 'Test', text: 'Word '.repeat(40), style: 'tldr', tone: 'casual' },
    };
    const res = createMockRes();
    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.summary, 'Discovered!');
    assert.equal(res.body.model, 'llama-4-scout-17b-16e-instruct · Groq');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.GROQ_API_KEY;
  }
});
