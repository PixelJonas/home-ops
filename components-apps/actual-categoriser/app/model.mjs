import { SafeError } from './errors.mjs';

// The client for the local model on Midgard, through LiteLLM in the cluster
// (OpenAI-compatible chat completions). No transaction content may reach a
// cloud model, so it holds three guards of its own:
// - it accepts only the two Midgard models below and refuses any other name
//   before a request is sent (`ocr-escalation-local` falls back to a cloud
//   model);
// - every request carries `disable_fallbacks: true`;
// - an answer whose `model` field is not the requested name is an error.
// Prompts and answers are never logged; callers get a target key, null for
// `none`, or an error kind.

export const ALLOWED_MODELS = Object.freeze(['midgard-qwen3.6-27b', 'midgard-qwen3.6-35b-a3b']);
export const DEFAULT_MODEL = 'midgard-qwen3.6-27b';
export const DEFAULT_LITELLM_URL = 'http://litellm-app.litellm.svc.cluster.local:4000';
export const DEFAULT_TIMEOUT_SECONDS = 60;
export const NONE = 'none';

export function assertAllowedModel(model) {
  if (!ALLOWED_MODELS.includes(model)) throw new SafeError('model is not one of the allowed Midgard models');
}

// Actual stores amounts as integer cents.
export function formatAmount(cents) {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

// The prompt: payee, the bank's raw payee, notes and amount, and the target
// keys with their Actual names. Nothing else.
export function buildMessages(booking, targets) {
  const list = targets.map((t) => `${t.key}: ${t.actualName}`).join('\n');
  return [
    {
      role: 'system',
      content:
        'You assign a bank transaction of a German household to one spending category. ' +
        'Answer with exactly one category key from the list, or with none when no category fits ' +
        'or you are unsure. Answer with the key only, no other text.\n\nCategories (key: name):\n' +
        `${list}\n${NONE}: no category fits`,
    },
    {
      role: 'user',
      content: JSON.stringify({
        payee: booking.payee ?? '',
        bank_payee: booking.importedPayee ?? '',
        notes: booking.notes ?? '',
        amount_eur: formatAmount(booking.amount),
      }),
    },
  ];
}

// createModelClient({ model, apiKey, targets, fetch }): `fetch` is injected
// by the tests. A model name outside ALLOWED_MODELS stops here, before any
// request. predict(booking) resolves to { key } (a target key or null for
// `none`) or { error } with one of: http_error, timeout, network,
// unparsable, model_mismatch, invalid_answer. It never throws for a model
// failure and never returns content.
export function createModelClient({
  model = DEFAULT_MODEL,
  apiKey,
  targets,
  baseURL = DEFAULT_LITELLM_URL,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
  fetch = globalThis.fetch,
}) {
  assertAllowedModel(model);
  if (!apiKey) throw new SafeError('LITELLM_API_KEY is not set');
  const keys = new Set(targets.map((t) => t.key));
  const url = `${baseURL.replace(/\/+$/, '')}/v1/chat/completions`;

  return {
    model,
    async predict(booking) {
      assertAllowedModel(model);
      const body = {
        model,
        messages: buildMessages(booking, targets),
        temperature: 0,
        disable_fallbacks: true,
      };
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutSeconds * 1000),
        });
      } catch (err) {
        return { error: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network' };
      }
      if (!res.ok) return { error: 'http_error' };
      let data;
      try {
        data = await res.json();
      } catch (err) {
        return { error: err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'unparsable' };
      }
      if (data?.model !== model) return { error: 'model_mismatch' };
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') return { error: 'unparsable' };
      const answer = content.trim();
      if (answer === NONE) return { key: null };
      if (keys.has(answer)) return { key: answer };
      return { error: 'invalid_answer' };
    },
  };
}
