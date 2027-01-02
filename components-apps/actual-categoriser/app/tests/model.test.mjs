import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { createModelClient } from '../model.mjs';
import { config } from './fixtures.mjs';

// Synthetic booking; the fake fetch never leaves the process.
const booking = { payee: 'Freshmart', importedPayee: 'FRESHMART 0815', notes: 'card 4711', amount: -1234 };

function fakeFetch(respond) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return respond(init);
  };
  return { calls, fetch };
}

const answer = (content, model = 'midgard-qwen3.6-27b', status = 200) => () =>
  new Response(JSON.stringify({ model, choices: [{ message: { role: 'assistant', content } }] }), { status });

const client = (fetch, extra = {}) => createModelClient({ apiKey: 'test-key', targets: config.targets, fetch, ...extra });

test('a model name outside the two Midgard models stops before any request', () => {
  for (const model of ['ocr-escalation-local', 'gpt-4o']) {
    const { calls, fetch } = fakeFetch(answer('groceries'));
    assert.throws(() => client(fetch, { model }), /not one of the allowed Midgard models/, model);
    assert.equal(calls.length, 0, model);
  }
});

test('every request carries disable_fallbacks and the configured model', async () => {
  for (const model of [undefined, 'midgard-qwen3.6-35b-a3b']) {
    const { calls, fetch } = fakeFetch(answer('groceries', model ?? 'midgard-qwen3.6-27b'));
    const c = client(fetch, model ? { model } : {});
    assert.deepEqual(await c.predict(booking), { key: 'groceries' });
    assert.deepEqual(await c.predict({ ...booking, notes: undefined }), { key: 'groceries' });
    assert.equal(calls.length, 2);
    for (const { url, body } of calls) {
      assert.equal(url, 'http://litellm-app.litellm.svc.cluster.local:4000/v1/chat/completions');
      assert.equal(body.disable_fallbacks, true);
      assert.equal(body.model, model ?? 'midgard-qwen3.6-27b');
    }
    // The prompt holds the booking fields and the targets with their names.
    const prompt = calls[0].body.messages.map((m) => m.content).join('\n');
    for (const piece of ['Freshmart', 'FRESHMART 0815', 'card 4711', 'groceries: Food', 'clothing: Not In Actual']) {
      assert.ok(prompt.includes(piece), piece);
    }
  }

  // The shipped config: the prompt lists all 19 targets with their names.
  const shippedConfig = await loadConfig(fileURLToPath(new URL('../categories.json', import.meta.url)));
  const shipped = shippedConfig.targets;
  assert.equal(shipped.length, 19);
  // Jonas released every target but income for the model (#2115).
  assert.deepEqual([...shippedConfig.modelAllowedTargets], shipped.map((t) => t.key).filter((k) => k !== 'income'));
  const listed = fakeFetch(answer('none'));
  await client(listed.fetch, { targets: shipped }).predict(booking);
  const listedPrompt = listed.calls[0].body.messages[0].content;
  for (const t of shipped) assert.ok(listedPrompt.includes(`\n${t.key}: ${t.actualName}\n`), t.key);

  // No amount and no IBAN leave the cluster, in the model run and the model
  // evaluation alike: both build their requests here. Made-up IBANs with a
  // valid format, written together and in groups of four.
  const { calls, fetch } = fakeFetch(answer('none'));
  await client(fetch).predict({
    payee: 'Landlord GmbH DE75512108001245126199',
    importedPayee: 'SEPA GB33 BUKB 2020 1555 5555 55 Miete',
    notes: 'rent november, iban nl02abna0123456789 thanks',
    amount: -98765,
  });
  const [system, user] = calls[0].body.messages;
  const sent = JSON.parse(user.content);
  assert.deepEqual(sent, { payee: 'Landlord GmbH', bank_payee: 'SEPA Miete', notes: 'rent november, iban thanks' });
  const prompt = `${system.content}\n${user.content}`;
  for (const trace of ['amount', '987', '98765', '-98765', 'DE75', 'GB33', 'BUKB', '5555', 'nl02', 'abna']) {
    assert.ok(!prompt.toLowerCase().includes(trace.toLowerCase()), trace);
  }
});

test('none is an abstain; every failure is a model error without a category', async () => {
  const predict = async (respond) => client(fakeFetch(respond).fetch, { timeoutSeconds: 0.05 }).predict(booking);
  assert.deepEqual(await predict(answer('none')), { key: null });
  assert.deepEqual(await predict(answer('groceries', 'ocr-escalation-local')), { error: 'model_mismatch' });
  assert.deepEqual(await predict(answer('groceries', 'midgard-qwen3.6-27b', 500)), { error: 'http_error' });
  // A request that never answers. AbortSignal.timeout does not hold the
  // event loop open, so the fake does until the client gives up.
  const hang = (init) =>
    new Promise((_, reject) => {
      const hold = setTimeout(() => {}, 5000);
      init.signal.addEventListener('abort', () => {
        clearTimeout(hold);
        reject(init.signal.reason);
      });
    });
  assert.deepEqual(await predict(hang), { error: 'timeout' });
  assert.deepEqual(await predict(() => new Response('<html>proxy error</html>', { status: 200 })), { error: 'unparsable' });
  assert.deepEqual(await predict(answer('Groceries, I think')), { error: 'invalid_answer' });
});
