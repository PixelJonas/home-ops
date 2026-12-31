// An error whose message this program wrote itself and that holds no mail
// or booking content, so main.mjs may log it. Every other error is logged by
// its name only.
export class SafeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SafeError';
  }
}
