import { SafeError } from './errors.mjs';

// Fastmail over JMAP, read only. The client sends only the four read methods
// below and queries mail only in the one mailbox it is given by name. It never
// calls a /set method, so it sets no flag and moves or deletes nothing.

const SESSION_URL = 'https://api.fastmail.com/jmap/session';
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];
const READ_METHODS = new Set(['Mailbox/query', 'Mailbox/get', 'Email/query', 'Email/get']);
const PAGE = 100;
const MAX_EMAILS = 2000;

export function createJmapClient({ token, sessionUrl = SESSION_URL, fetchImpl = globalThis.fetch }) {
  if (!token) throw new SafeError('FASTMAIL_API_TOKEN is not set');
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  let session = null;

  async function getSession() {
    if (session) return session;
    const res = await fetchImpl(sessionUrl, { headers });
    if (!res.ok) throw new SafeError(`JMAP session request failed with HTTP ${res.status}`);
    const body = await res.json();
    const accountId = body.primaryAccounts?.['urn:ietf:params:jmap:mail'];
    if (!body.apiUrl || !accountId) throw new SafeError('JMAP session has no mail account');
    session = { apiUrl: body.apiUrl, accountId };
    return session;
  }

  async function call(methodCalls) {
    for (const [name] of methodCalls) {
      if (!READ_METHODS.has(name)) throw new SafeError('JMAP method is not on the read-only list');
    }
    const { apiUrl } = await getSession();
    const res = await fetchImpl(apiUrl, { method: 'POST', headers, body: JSON.stringify({ using: USING, methodCalls }) });
    if (!res.ok) throw new SafeError(`JMAP request failed with HTTP ${res.status}`);
    const body = await res.json();
    const responses = body.methodResponses ?? [];
    if (responses.some(([name]) => name === 'error')) throw new SafeError('JMAP method returned an error');
    return responses;
  }

  async function mailboxId(name) {
    const { accountId } = await getSession();
    const [, [, got]] = await call([
      ['Mailbox/query', { accountId, filter: { name } }, 'q'],
      ['Mailbox/get', { accountId, '#ids': { resultOf: 'q', name: 'Mailbox/query', path: '/ids' }, properties: ['id', 'name'] }, 'g'],
    ]);
    // Mailbox/query matches names that contain the text; keep the exact name.
    const exact = (got.list ?? []).filter((m) => m.name === name);
    if (exact.length !== 1) throw new SafeError(`expected one mailbox with the configured name, found ${exact.length}`);
    return exact[0].id;
  }

  // Emails in the named mailbox received after `since`, with their text and
  // HTML body values.
  async function fetchEmails({ mailbox, since }) {
    const { accountId } = await getSession();
    const inMailbox = await mailboxId(mailbox);
    const ids = [];
    for (let position = 0; position < MAX_EMAILS; position += PAGE) {
      const [[, q]] = await call([
        [
          'Email/query',
          {
            accountId,
            filter: { inMailbox, after: since.toISOString().replace(/\.\d{3}Z$/u, 'Z') },
            sort: [{ property: 'receivedAt', isAscending: false }],
            position,
            limit: PAGE,
          },
          'q',
        ],
      ]);
      ids.push(...q.ids);
      if (q.ids.length < PAGE) break;
    }
    const emails = [];
    for (let i = 0; i < ids.length; i += PAGE) {
      const [[, got]] = await call([
        [
          'Email/get',
          {
            accountId,
            ids: ids.slice(i, i + PAGE),
            properties: ['id', 'subject', 'receivedAt', 'textBody', 'htmlBody', 'bodyValues'],
            fetchTextBodyValues: true,
            fetchHTMLBodyValues: true,
            maxBodyValueBytes: 500000,
          },
          'g',
        ],
      ]);
      emails.push(...(got.list ?? []));
    }
    return emails;
  }

  return { fetchEmails };
}
