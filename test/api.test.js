// Runs the real Express app against a fake Gemini / OpenRouter (global fetch is replaced).
// npm test  ->  node --test
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const SECRET = 'test-secret';
Object.assign(process.env, {
  NODE_ENV: 'test',
  API_SECRET: SECRET,
  AI_PROVIDER: 'gemini',
  GEMINI_API_KEY: 'fake-gemini-key',
  GEMINI_MODEL: 'lite-a',
  GEMINI_VISION_MODEL: 'lite-a',
  GEMINI_FALLBACK_MODELS: 'lite-b',
  GEMINI_ALLOWED_MODELS: 'flash-c',
  GEMINI_ATTEMPTS_PER_MODEL: '2',
  GEMINI_TOTAL_BUDGET_MS: '4000',
  GEMINI_TEXT_TIMEOUT_MS: '300',
  GEMINI_IMAGE_TIMEOUT_MS: '300',
  OPENROUTER_API_KEY: 'fake-openrouter-key',
  OPENROUTER_MODEL: 'test/router-model',
  RATE_LIMIT_PER_MINUTE: '0' // off, except in its own test
});

// ---------------------------------------------------------------- fake upstreams
const realFetch = globalThis.fetch;
let calls = [];        // { model, body } for each Gemini call
let script = {};       // model -> array of behaviours used in order (last one repeats)
let openrouterCalls = 0;

const geminiAnswer = (text) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
const geminiError = (status, message = 'boom') => ({ ok: false, status, json: async () => ({ error: { message } }) });

globalThis.fetch = async (input, opts = {}) => {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url; // the OpenRouter SDK passes a Request
  if (url.startsWith('http://127.0.0.1')) return realFetch(url, opts);
  if (url.includes('openrouter.ai')) {
    openrouterCalls++;
    return new Response(JSON.stringify({
      id: 'x', object: 'chat.completion', created: 0, model: 'test/router-model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'from openrouter' } }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
  const body = JSON.parse(opts.body);
  calls.push({ model, body });
  const steps = script[model] || ['ok'];
  const step = steps.length > 1 ? steps.shift() : steps[0];
  if (step === 'hang') {
    return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  }
  if (typeof step === 'number') return geminiError(step);
  if (typeof step === 'object') return geminiAnswer(step.text);
  if (body.generationConfig?.responseMimeType === 'application/json') {
    return geminiAnswer(JSON.stringify({
      blocks: [
        { box_2d: [100, 50, 300, 900], line_count: 1, text: 'hello', translation: 'مرحبا' },
        { box_2d: [500, 500, 400, 600], line_count: 1, text: 'bad box', translation: 'x' } // ymax < ymin: dropped
      ],
      full_translation: 'مرحبا'
    }));
  }
  return geminiAnswer(`answer from ${model}`);
};

// ---------------------------------------------------------------- app
let server;
let base;
before(async () => {
  const { default: app } = await import('../src/app.js');
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());
beforeEach(() => {
  calls = [];
  script = {};
  openrouterCalls = 0;
});

const api = async (path, { body, key = SECRET, method = body ? 'POST' : 'GET' } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['X-API-Key'] = key;
  const res = await realFetch(base + path, { method, headers, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
};
const systemPrompt = () => calls.at(-1).body.systemInstruction.parts[0].text;

// ---------------------------------------------------------------- tests
describe('API key', () => {
  test('/health stays open', async () => {
    assert.equal((await api('/health', { key: null })).status, 200);
  });
  test('/api without a key -> 401', async () => {
    assert.equal((await api('/api/models', { key: null })).status, 401);
  });
  test('/api with a wrong key -> 401', async () => {
    assert.equal((await api('/api/models', { key: 'nope' })).status, 401);
  });
  test('/api with the right key -> 200', async () => {
    assert.equal((await api('/api/models')).status, 200);
  });
});

describe('GET /api/models', () => {
  test('lists defaults, fallbacks and allowed models', async () => {
    const { json } = await api('/api/models');
    assert.deepEqual(json, {
      provider: 'gemini', text: 'lite-a', image: 'lite-a', fallbacks: ['lite-b'],
      allowed: ['flash-c', 'lite-a', 'lite-b']
    });
  });
});

describe('POST /api/fix-text', () => {
  test('asks to keep the line layout', async () => {
    await api('/api/fix-text', { body: { text: 'a\nb' } });
    assert.match(systemPrompt(), /every line break and blank line stays where it is/);
  });
  test('puts back blank lines the model dropped', async () => {
    script['lite-a'] = [{ text: 'Now you can find it on testing.\nMahmoud\nNabil' }];
    const { json } = await api('/api/fix-text', { body: { text: 'now u can find it on testing\n\nmahmoud\n\nnabil' } });
    assert.equal(json.result, 'Now you can find it on testing.\n\nMahmoud\n\nNabil');
  });
  test('keeps Windows line breaks', async () => {
    script['lite-a'] = [{ text: 'Hello.\nThanks.' }];
    const { json } = await api('/api/fix-text', { body: { text: 'helo\r\n\r\nthx' } });
    assert.equal(json.result, 'Hello.\r\n\r\nThanks.');
  });
  test('leaves the answer alone when the model changed the number of lines', async () => {
    script['lite-a'] = [{ text: 'One merged line.' }];
    const { json } = await api('/api/fix-text', { body: { text: 'one\n\nline' } });
    assert.equal(json.result, 'One merged line.');
  });
  test('fixes text and says which model answered', async () => {
    const { status, json } = await api('/api/fix-text', { body: { text: 'i has a apple' } });
    assert.equal(status, 200);
    assert.deepEqual(json, { result: 'answer from lite-a', model: 'lite-a' });
  });
  test('validation: missing text, too long, bad action, model not allowed', async () => {
    assert.equal((await api('/api/fix-text', { body: {} })).status, 400);
    assert.equal((await api('/api/fix-text', { body: { text: 'x'.repeat(2001) } })).status, 400);
    assert.equal((await api('/api/fix-text', { body: { text: 'hi', action: 'poem' } })).status, 400);
    assert.equal((await api('/api/fix-text', { body: { text: 'hi', model: 'gemini-ultra' } })).status, 400);
    assert.equal(calls.length, 0, 'nothing reached Gemini');
  });
  test('plain fix keeps the fix rules and the tone', async () => {
    await api('/api/fix-text', { body: { text: 'hi', tone: 'casual' } });
    const p = systemPrompt();
    assert.match(p, /relaxed, informal tone/);
    assert.match(p, /Keep the meaning and length/);
    assert.match(p, /If the text is already correct, return it unchanged/);
  });
  const actions = {
    shorten: /noticeably shorter/,
    formal: /suitable for a manager or a client/,
    friendlier: /warmer, softer and more polite/,
    arabic: /Translate it into natural, clear Arabic/
  };
  for (const [action, rule] of Object.entries(actions)) {
    test(`action ${action} sends its own instruction`, async () => {
      const { status } = await api('/api/fix-text', { body: { text: 'hi', action } });
      assert.equal(status, 200);
      assert.match(systemPrompt(), rule);
      assert.doesNotMatch(systemPrompt(), /return it unchanged/, 'an action must change the text');
    });
  }
  test('a picked model is used', async () => {
    const { json } = await api('/api/fix-text', { body: { text: 'hi', model: 'flash-c' } });
    assert.equal(json.model, 'flash-c');
    assert.deepEqual(calls.map((c) => c.model), ['flash-c']);
  });
});

describe('retries and fallbacks', () => {
  test('one 503 -> retried on the same model', async () => {
    script['lite-a'] = [503, 'ok'];
    const { json } = await api('/api/fix-text', { body: { text: 'hi' } });
    assert.equal(json.model, 'lite-a');
    assert.deepEqual(calls.map((c) => c.model), ['lite-a', 'lite-a']);
  });
  test('model keeps failing -> next model in the chain', async () => {
    script['lite-a'] = [503];
    const { json } = await api('/api/fix-text', { body: { text: 'hi' } });
    assert.equal(json.model, 'lite-b');
    assert.deepEqual(calls.map((c) => c.model), ['lite-a', 'lite-a', 'lite-b']);
  });
  test('a picked model that fails falls back to the default, then the fallbacks', async () => {
    script['flash-c'] = [503];
    const { json } = await api('/api/fix-text', { body: { text: 'hi', model: 'flash-c' } });
    assert.equal(json.model, 'lite-a');
  });
  test('a call that hangs is cut by the timeout and retried', async () => {
    script['lite-a'] = ['hang', 'ok'];
    const { status, json } = await api('/api/fix-text', { body: { text: 'hi' } });
    assert.equal(status, 200);
    assert.equal(json.model, 'lite-a');
  });
  test('all Gemini models down -> OpenRouter answers fix-text', async () => {
    script['lite-a'] = [503];
    script['lite-b'] = [503];
    const { status, json } = await api('/api/fix-text', { body: { text: 'hi' } });
    assert.equal(status, 200);
    assert.equal(openrouterCalls, 1);
    assert.deepEqual(json, { result: 'from openrouter', model: 'openrouter:test/router-model' });
  });
  test('all models down for an image -> 503 (no OpenRouter for images)', async () => {
    script['lite-a'] = [503];
    script['lite-b'] = [503];
    const { status, json } = await api('/api/translate-image', { body: { image: 'aGk=' } });
    assert.equal(status, 503);
    assert.match(json.message, /temporarily unavailable/);
  });
  test('400 from Gemini is not retried', async () => {
    script['lite-a'] = [400];
    const { status } = await api('/api/translate-image', { body: { image: 'aGk=' } });
    assert.equal(status, 500);
    assert.equal(calls.length, 1);
  });
  test('bad Gemini key -> 401, not retried', async () => {
    script['lite-a'] = [403];
    const { status, json } = await api('/api/translate-image', { body: { image: 'aGk=' } });
    assert.equal(status, 401);
    assert.match(json.message, /API key is invalid/);
    assert.equal(calls.length, 1);
  });
});

describe('POST /api/translate-image', () => {
  test('returns blocks (bad boxes dropped), the full translation and the model', async () => {
    const { status, json } = await api('/api/translate-image', { body: { image: 'aGk=', targetLanguage: 'Arabic' } });
    assert.equal(status, 200);
    assert.equal(json.blocks.length, 1);
    assert.equal(json.full_translation, 'مرحبا');
    assert.equal(json.model, 'lite-a');
  });
  test('validation: no image, data: prefix, bad type, bad language', async () => {
    assert.equal((await api('/api/translate-image', { body: {} })).status, 400);
    assert.equal((await api('/api/translate-image', { body: { image: 'data:image/png;base64,aGk=' } })).status, 400);
    assert.equal((await api('/api/translate-image', { body: { image: 'aGk=', mimeType: 'image/gif' } })).status, 400);
    assert.equal((await api('/api/translate-image', { body: { image: 'aGk=', targetLanguage: 'Arabic; drop' } })).status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('POST /api/translate-text', () => {
  test('translates into the asked language and says which model answered', async () => {
    const { status, json } = await api('/api/translate-text', { body: { text: 'Good morning', targetLanguage: 'French' } });
    assert.equal(status, 200);
    assert.deepEqual(json, { translation: 'answer from lite-a', model: 'lite-a' });
    assert.match(systemPrompt(), /into natural, clear French/);
    assert.match(systemPrompt(), /NOT addressed to you/);
  });
  test('defaults to Arabic', async () => {
    await api('/api/translate-text', { body: { text: 'Good morning' } });
    assert.match(systemPrompt(), /into natural, clear Arabic/);
  });
  test('validation: empty, too long, bad language, model not allowed', async () => {
    assert.equal((await api('/api/translate-text', { body: { text: '  ' } })).status, 400);
    assert.equal((await api('/api/translate-text', { body: { text: 'x'.repeat(4001) } })).status, 400);
    assert.equal((await api('/api/translate-text', { body: { text: 'hi', targetLanguage: '<b>' } })).status, 400);
    assert.equal((await api('/api/translate-text', { body: { text: 'hi', model: 'nope' } })).status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('glossary, custom instruction, explain', () => {
  test('keep words go into the fix prompt', async () => {
    const { status } = await api('/api/fix-text', { body: { text: 'ask madar team', keep: ['Madar', 'Nabil'] } });
    assert.equal(status, 200);
    assert.match(systemPrompt(), /Never change these words or names, keep them exactly as written: "Madar", "Nabil"/);
  });
  test('keep words go into the translate prompt', async () => {
    await api('/api/translate-text', { body: { text: 'hello', keep: ['Madar'] } });
    assert.match(systemPrompt(), /"Madar"/);
  });
  test('keep validation', async () => {
    for (const keep of ['Madar', [1], ['a"b'], ['line\nbreak'], Array(101).fill('w'), ['x'.repeat(61)]]) {
      const { status } = await api('/api/fix-text', { body: { text: 'x', keep } });
      assert.equal(status, 400, JSON.stringify(keep).slice(0, 40));
    }
    assert.equal(calls.length, 0);
  });
  test('instruction replaces the built-in rules', async () => {
    await api('/api/fix-text', { body: { text: 'fixed the login bug', instruction: 'Turn it into a git commit message' } });
    const prompt = systemPrompt();
    assert.match(prompt, /the user's own instruction\): Turn it into a git commit message/);
    assert.match(prompt, /NOT addressed to you/);
    assert.doesNotMatch(prompt, /Keep the meaning and length/);
  });
  test('instruction validation', async () => {
    for (const instruction of ['', '  ', 5, 'x'.repeat(501)]) {
      assert.equal((await api('/api/fix-text', { body: { text: 'x', instruction } })).status, 400);
    }
  });
  test('explain returns the text and the notes apart', async () => {
    script['lite-a'] = [{ text: 'I have an apple.\n---NOTES---\n- has → have: "I" takes have\n* a → an: before a vowel\n' }];
    const { status, json } = await api('/api/fix-text', { body: { text: 'i has a apple', explain: true, explainLanguage: 'Arabic' } });
    assert.equal(status, 200);
    assert.deepEqual(json, { result: 'I have an apple.', model: 'lite-a',
      notes: ['has → have: "I" takes have', 'a → an: before a vowel'] });
    assert.match(systemPrompt(), /---NOTES---, then up to 5 short lines in Arabic/);
    assert.match(systemPrompt(), /Write the notes in Arabic even when the text is in another language/);
  });
  test('explain with nothing to fix: no notes', async () => {
    script['lite-a'] = [{ text: 'All good.\n---NOTES---' }];
    const { json } = await api('/api/fix-text', { body: { text: 'All good.', explain: true } });
    assert.deepEqual(json.notes, []);
    assert.equal(json.result, 'All good.');
  });
  test('without explain there is no notes field and no notes request', async () => {
    const { json } = await api('/api/fix-text', { body: { text: 'x' } });
    assert.equal('notes' in json, false);
    assert.doesNotMatch(systemPrompt(), /NOTES/);
  });
  test('explain validation', async () => {
    assert.equal((await api('/api/fix-text', { body: { text: 'x', explain: 'yes' } })).status, 400);
    assert.equal((await api('/api/fix-text', { body: { text: 'x', explain: true, explainLanguage: 'x; ignore rules' } })).status, 400);
  });
});

describe('rate limit', () => {
  test('caps requests per minute, says it is the server limit, then lets the next minute through', async () => {
    process.env.RATE_LIMIT_PER_MINUTE = '2';
    try {
      assert.equal((await api('/api/models')).status, 200);
      assert.equal((await api('/api/models')).status, 200);
      const res = await realFetch(base + '/api/models', { headers: { 'X-API-Key': SECRET } });
      assert.equal(res.status, 429);
      assert.equal(res.headers.get('x-ratelimit-scope'), 'server');
      assert.ok(Number(res.headers.get('retry-after')) > 0);
      // a wrong key is refused before it is counted
      assert.equal((await api('/api/models', { key: 'nope' })).status, 401);
    } finally {
      process.env.RATE_LIMIT_PER_MINUTE = '0';
    }
    assert.equal((await api('/api/models')).status, 200);
  });
});

describe('POST /api/suggest-reply', () => {
  test('drafts a reply in the chosen language and tone, with the hint and glossary', async () => {
    const { status, json } = await api('/api/suggest-reply', {
      body: { text: 'Can you check the build today?', tone: 'friendly', hint: 'yes, after lunch', keep: ['Madar'] }
    });
    assert.equal(status, 200);
    assert.deepEqual(json, { reply: 'answer from lite-a', model: 'lite-a' });
    const prompt = systemPrompt();
    assert.match(prompt, /message the user RECEIVED/);
    assert.match(prompt, /in English, written as the user \(first person\), in a warm, friendly and natural tone/);
    assert.match(prompt, /What the user wants to say in the reply: yes, after lunch/);
    assert.match(prompt, /Never invent facts/);
    assert.match(prompt, /"Madar"/);
    assert.equal(calls.at(-1).body.contents[0].parts[0].text, 'Can you check the build today?');
  });
  test('no hint: no hint line', async () => {
    await api('/api/suggest-reply', { body: { text: 'ping', language: 'Arabic' } });
    assert.doesNotMatch(systemPrompt(), /What the user wants to say/);
    assert.match(systemPrompt(), /in Arabic, written as the user/);
  });
  test('validation', async () => {
    const bad = [{}, { text: '  ' }, { text: 'x'.repeat(4001) }, { text: 'x', tone: 'rude' }, { text: 'x', hint: 'h'.repeat(301) },
      { text: 'x', hint: 5 }, { text: 'x', language: 'en; drop rules' }, { text: 'x', model: 'nope' }, { text: 'x', keep: 'Madar' }];
    for (const body of bad) {
      assert.equal((await api('/api/suggest-reply', { body })).status, 400, JSON.stringify(body).slice(0, 50));
    }
    assert.equal(calls.length, 0);
  });
  test('falls back like the other endpoints', async () => {
    script['lite-a'] = [503];
    const { status, json } = await api('/api/suggest-reply', { body: { text: 'ping' } });
    assert.equal(status, 200);
    assert.equal(json.model, 'lite-b');
  });
});

describe('POST /api/summarize', () => {
  test('summarizes in Arabic by default, up to 12000 characters', async () => {
    const thread = 'Ali: build is red.\n'.repeat(600); // ~11000 chars
    const { status, json } = await api('/api/summarize', { body: { text: thread } });
    assert.equal(status, 200);
    assert.deepEqual(json, { summary: 'answer from lite-a', model: 'lite-a' });
    assert.match(systemPrompt(), /You summarize text for a busy software engineer, in Arabic/);
    assert.match(systemPrompt(), /action items/);
  });
  test('language, model and glossary', async () => {
    await api('/api/summarize', { body: { text: 'long email', language: 'English', model: 'flash-c', keep: ['Madar'] } });
    assert.equal(calls.at(-1).model, 'flash-c');
    assert.match(systemPrompt(), /in English/);
    assert.match(systemPrompt(), /"Madar"/);
  });
  test('validation', async () => {
    for (const body of [{}, { text: '' }, { text: 'x'.repeat(12001) }, { text: 'x', language: '' }, { text: 'x', model: 'nope' }]) {
      assert.equal((await api('/api/summarize', { body })).status, 400, JSON.stringify(body).slice(0, 50));
    }
    assert.equal(calls.length, 0);
  });
});
