/**
 * The probes' own rule for a login that Dovecot dropped (`tests/lib/dovecot-log.ts`): it is
 * tried again only when Dovecot's log shows the clock step of `docs/dms-notes.md` F15, and for
 * nothing else. Pure: no stack needed. The first fixture is what the complete run of
 * 2026-11-28 captured when `00-stack` lost the login of hans@beta.test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lostToClockStep } from '../lib/dovecot-log.js';

const CAPTURED = [
  '2026-11-27T23:30:29.766511+00:00 mx1 dovecot: imap-login: Logged in: user=<gert@beta.test>, method=PLAIN, rip=10.231.77.10, lip=10.231.77.9, mpid=2170, TLS, session=<RHsVckph0MQK500K>',
  '2026-11-27T23:30:29.770592+00:00 mx1 dovecot: imap(gert@beta.test)<2170><RHsVckph0MQK500K>: Disconnected: Logged out in=9 out=524 deleted=0 expunged=0 trashed=0 hdr_count=0 hdr_bytes=0 body_count=0 body_bytes=0',
  '2026-11-27T23:30:29.073960+00:00 mx1 dovecot: log(1708): Warning: Time moved backwards by 0.707809 seconds.',
  '2026-11-27T23:30:29.074011+00:00 mx1 dovecot: anvil: Warning: Time moved backwards by 0.707612 seconds.',
  '2026-11-27T23:30:29.076872+00:00 mx1 dovecot: imap-login: Warning: Time moved backwards by 0.713254 seconds.',
  '2026-11-27T23:30:29.077367+00:00 mx1 dovecot: master: Warning: Time moved backwards by 0.704518 seconds, waiting for 0.704 seconds until new services are launched again.',
  '2026-11-27T23:30:29.077484+00:00 mx1 dovecot: imap-login: Error: master(imap): read() failed: Remote closed connection (destination service { process_limit } reached?) (client-pid=2172, client-id=1, rip=10.231.77.10, created 0 msecs ago, received 0/4 bytes)',
  '2026-11-27T23:30:29.078036+00:00 mx1 dovecot: imap-login: Login aborted: Internal login failure (pid=2172 id=1) (internal failure, 1/1 successful auths in 0 secs) (internal_failure): user=<hans@beta.test>, method=PLAIN, rip=10.231.77.10, lip=10.231.77.9, TLS, session=<abc>',
  '2026-11-27T23:30:28.857548+00:00 mx1 dovecot: master: Warning: Time moved backwards by 0.222972 seconds, waiting for 0.222 seconds until new services are launched again.',
  '2026-11-27T23:30:29.139555+00:00 mx1 dovecot: config: Warning: Time moved backwards by 0.641096 seconds.',
].join('\n');

const FAILURE = CAPTURED.split('\n')[7]!;
const PAUSE = CAPTURED.split('\n')[5]!;
const LOGGED_IN = CAPTURED.split('\n')[0]!;

test('a login lost to a clock step: Dovecot aborted this user\'s login while its master paused (the captured lines)', () => {
  assert.equal(lostToClockStep(CAPTURED, 'hans@beta.test'), true);
  assert.equal(lostToClockStep(CAPTURED, 'Hans@Beta.Test'), true, 'the address compares without regard to case');
});

test('not a clock step: the failure names another user', () => {
  assert.equal(lostToClockStep(CAPTURED, 'gert@beta.test'), false);
  assert.equal(lostToClockStep(CAPTURED, 'hans@beta.tes'), false, 'a prefix of the address is not the address');
});

test('not a clock step: Dovecot aborted the login, but its master did not pause', () => {
  assert.equal(lostToClockStep([LOGGED_IN, FAILURE].join('\n'), 'hans@beta.test'), false);
  const otherProcessOnly = CAPTURED.split('\n').filter((l) => !l.includes(' dovecot: master: ')).join('\n');
  assert.equal(lostToClockStep(otherProcessOnly, 'hans@beta.test'), false, 'only the master\'s pause counts, not the other processes\' warnings');
});

test('not a clock step: the master paused, but more than three seconds away from the failure', () => {
  const earlier = PAUSE.replace('23:30:29.077367', '23:30:20.077367');
  assert.equal(lostToClockStep([earlier, FAILURE].join('\n'), 'hans@beta.test'), false);
  const near = PAUSE.replace('23:30:29.077367', '23:30:27.500000');
  assert.equal(lostToClockStep([near, FAILURE].join('\n'), 'hans@beta.test'), true, 'within three seconds it counts');
});

test('not a clock step: a session that just ended (no line from Dovecot about it), and an empty log', () => {
  assert.equal(lostToClockStep([LOGGED_IN, PAUSE].join('\n'), 'hans@beta.test'), false);
  assert.equal(lostToClockStep('', 'hans@beta.test'), false);
  assert.equal(lostToClockStep('connection closed by peer', 'hans@beta.test'), false);
});
