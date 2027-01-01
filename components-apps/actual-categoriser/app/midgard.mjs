// Is Midgard, the PC behind the local models, available right now? The same
// rules as ingestbuddy's ADR-0005 (docs/adr/0005-midgard-aware-ocr-queue.md,
// "Decision" point 1 and "Healthz shape"; code ingest_core/midgard.py):
// GET /healthz with a 3 s timeout, no key. 200 with
// {"state": idle|busy|loading|ready, "model": alias|null}. Only idle and
// ready are usable. busy (or a 503) is busy_gaming: a game owns the GPU. No
// answer, another status or an answer not understood is unavailable.

export const DEFAULT_HEALTH_URL = 'http://10.42.0.5:18080/healthz';
export const HEALTH_TIMEOUT_MS = 3000;

const status = (state, reason) => ({ state, reason, usable: state === 'idle' || state === 'ready' });

// Maps one /healthz answer to { state, reason, usable }; a port of
// ingestbuddy's parse_health. `reason` is a fixed identifier, fit for the log.
export function parseHealth(httpStatus, payload) {
  if (httpStatus === 503) return status('busy_gaming', 'gate_closed');
  if (httpStatus !== 200) return status('unavailable', `http_${httpStatus}`);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return status('unavailable', 'unrecognized_payload');
  }
  const state = String(payload.state ?? '').trim().toLowerCase();
  if (state === 'idle') return status('idle', 'idle');
  if (state === 'busy' || state === 'gaming') return status('busy_gaming', 'gate_closed');
  if (state === 'loading') return status('loading', 'loading');
  if (state === 'ready') return status('ready', 'ready');
  // The supervisor may report the resident model's alias as the state.
  if (state || payload.model) return status('ready', 'ready');
  return status('unavailable', 'unrecognized_payload');
}

// Asks the health endpoint once. Never throws: no answer is unavailable with
// the reason `unreachable` or `timeout`. `fetch` is injected by the tests.
export async function checkMidgard({ url = DEFAULT_HEALTH_URL, fetch = globalThis.fetch, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return status('unavailable', err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'unreachable');
  }
  let payload = null;
  if (res.status === 200) {
    try {
      payload = await res.json();
    } catch {
      return status('unavailable', 'unrecognized_payload');
    }
  }
  return parseHealth(res.status, payload);
}
