/**
 * Reading Dovecot's log lines for the probes. No imports, so it can be tested without a stack.
 */

/** Time at the start of a mail.log line (`2026-11-27T23:30:29.078036+00:00 host dovecot: …`), in ms; NaN when there is none. */
function lineTime(line: string): number {
  return Date.parse(line.slice(0, line.indexOf(' ')));
}

/** How far apart Dovecot's pause and the aborted login may be logged and still belong together. */
const NEAR_MS = 3000;

/**
 * Whether Dovecot's log says the login of `address` was lost to a clock step
 * (`docs/dms-notes.md` F15, third effect; seen 2026-11-28 in `00-stack`).
 *
 * The Docker Desktop VM's clock steps back, and Dovecot's master launches no new service for
 * that long ("master: Warning: Time moved backwards by … seconds, waiting for … seconds until
 * new services are launched again"). A login that has just authenticated then cannot be handed
 * to an `imap` process: Dovecot logs "Login aborted: Internal login failure … user=<address>"
 * and closes the session, and the client sees only the closed connection.
 *
 * True only when both lines are there, the failure for exactly this address and the master's
 * pause within three seconds of it. Any other dropped session is not this and stays an error.
 */
export function lostToClockStep(dovecotLines: string, address: string): boolean {
  const lines = dovecotLines.split('\n');
  const user = `user=<${address.toLowerCase()}>`;
  const failures = lines.filter((l) => l.includes(' dovecot: imap-login: Login aborted: Internal login failure') && l.toLowerCase().includes(user));
  const pauses = lines.filter((l) => / dovecot: master: Warning: Time moved backwards by [\d.]+ seconds, waiting for /.test(l));
  return failures.some((f) => pauses.some((p) => Math.abs(lineTime(f) - lineTime(p)) <= NEAR_MS));
}
