// The only way this program writes to stdout. It takes fixed event names,
// numeric counts and opaque transaction IDs, so no payee, booking text,
// amount, note, mail subject or product name can reach the logs.

const NAME = /^[a-z][a-z0-9_-]*$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLogger(write = (line) => process.stdout.write(`${line}\n`)) {
  return {
    // event('start', { mode: 'dry-run' }): string values must be names too.
    event(name, fields = {}) {
      if (!NAME.test(name)) throw new Error('log event name must be a fixed identifier');
      const parts = [`actual-categoriser ${name}`];
      for (const [k, v] of Object.entries(fields)) {
        if (!NAME.test(k)) throw new Error('log field name must be a fixed identifier');
        if (typeof v === 'number' && Number.isFinite(v)) parts.push(`${k}=${v}`);
        else if (typeof v === 'string' && NAME.test(v)) parts.push(`${k}=${v}`);
        else parts.push(`${k}=[redacted]`);
      }
      write(parts.join(' '));
    },
    // ids('unclear', [...]): anything that is not a UUID is dropped.
    ids(name, ids) {
      if (!NAME.test(name)) throw new Error('log event name must be a fixed identifier');
      const clean = ids.filter((id) => typeof id === 'string' && ID.test(id));
      if (clean.length) write(`actual-categoriser ${name} ids=${clean.join(',')}`);
    },
  };
}
