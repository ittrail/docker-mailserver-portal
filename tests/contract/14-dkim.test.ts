/**
 * Worker contract: dkim.get, dkim.createPending, dkim.discardPending, dkim.activatePending.
 * Proof: the tables in the config volume and in /etc/opendkim (docs/dms-notes.md F7), and the
 * DKIM-Signature of a message actually submitted on port 587.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal, MS, passwordOf } from '../lib/fixtures.js';
import { mailserverFile, submit, waitForMail } from '../lib/probes.js';
import { readText } from '../lib/mailserver.js';
import { annaAlphaBeta, applied, assertFinalNewline, benGamma, callWorker, err, mailboxOf, ok, serverAdmin, system } from '../lib/worker.js';
import { dkimValueFromBindTxt } from '../lib/dns.js';

const subjectFor = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

function signatureOf(headers: string): string[] {
  return [...headers.replace(/\r?\n[ \t]+/g, ' ').matchAll(/^DKIM-Signature:\s*(.*)$/gim)].map((m) => m[1] ?? '');
}

async function signedSelector(from: string, to: string, password = passwordOf(from)): Promise<{ d: string | null; s: string | null }> {
  const subject = subjectFor('dkim');
  const r = await submit(from, password, to, subject);
  assert.equal(r.accepted, true, r.reply);
  const m = await waitForMail(to, (x) => x.subject === subject);
  const sig = signatureOf(m.headers)[0] ?? '';
  return { d: /\bd=([^;\s]+)/.exec(sig)?.[1] ?? null, s: /\bs=([^;\s]+)/.exec(sig)?.[1] ?? null };
}

async function tables(): Promise<Record<string, string>> {
  return {
    keyTable: await mailserverFile(MS.keyTable),
    signingTable: await mailserverFile(MS.signingTable),
    etcKeyTable: await mailserverFile('/etc/opendkim/KeyTable'),
    etcSigningTable: await mailserverFile('/etc/opendkim/SigningTable'),
  };
}

test('dkim.get: the seeded key of alpha.test, matching the key files in the config volume', async () => {
  const st = ok(await callWorker('dkim.get', serverAdmin, { domain: 'alpha.test' }));
  assert.equal(st.domain, 'alpha.test');
  assert.equal(st.active?.selector, 'mail');
  assert.equal(st.active?.bits, 2048);
  assert.equal(st.active?.dnsName, 'mail._domainkey.alpha.test');
  assert.match(st.active?.dnsValue ?? '', /^v=DKIM1;.*\bk=rsa;.*\bp=[A-Za-z0-9+/]+=*$/);
  assert.equal(st.pending, null);
  const fromFile = dkimValueFromBindTxt(await readText(`${MS.dkimKeys}/alpha.test/mail.txt`));
  assert.equal(st.active?.publicKey, /\bp=([A-Za-z0-9+/=]+)/.exec(fromFile)?.[1]);
});

/** A new domain with one mailbox and no DKIM key (fresh name: the suite can run twice on one stack). */
async function keylessDomain(): Promise<{ domain: string; sender: string; password: string }> {
  const domain = `${freshLocal('dk')}.test`;
  const sender = `sender@${domain}`;
  const password = `Dummy-${domain}-0001`;
  ok(await callWorker('mailbox.create', serverAdmin, { address: sender, password }));
  await applied();
  return { domain, sender, password };
}

test('dkim.get: a domain without key has active null; scope rules', async () => {
  const { domain } = await keylessDomain();
  assert.equal(ok(await callWorker('dkim.get', serverAdmin, { domain })).active, null);
  ok(await callWorker('dkim.get', annaAlphaBeta, { domain: 'beta.test' }));
  ok(await callWorker('dkim.get', system, { domain: 'beta.test' }));
  err(await callWorker('dkim.get', annaAlphaBeta, { domain: 'gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('dkim.get', mailboxOf('carl@alpha.test'), { domain: 'alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('dkim.get', serverAdmin, { domain: 'not_a_domain' }), 'INVALID_INPUT');
});

test('dkim.createPending changes no table and no signing; a second one → CONFLICT; discardPending removes it', async () => {
  const before = await tables();
  // seeded: `mail`; after an earlier run on the same stack: the selector that run activated
  const current = ok(await callWorker('dkim.get', serverAdmin, { domain: 'gamma.test' })).active?.selector;
  assert.ok(current);
  const st = ok(await callWorker('dkim.createPending', serverAdmin, { domain: 'gamma.test' }));
  assert.ok(st.pending);
  assert.notEqual(st.pending.selector, current);
  assert.match(st.pending.selector, /^[a-z0-9]{1,32}$/);
  assert.equal(st.pending.dnsName, `${st.pending.selector}._domainkey.gamma.test`);
  assert.equal(st.active?.selector, current);
  assert.deepEqual(await tables(), before);
  assert.deepEqual(await signedSelector('ben@gamma.test', 'gina@gamma.test'), { d: 'gamma.test', s: current });
  err(await callWorker('dkim.createPending', serverAdmin, { domain: 'gamma.test' }), 'CONFLICT');
  const gone = ok(await callWorker('dkim.discardPending', serverAdmin, { domain: 'gamma.test' }));
  assert.equal(gone.pending, null);
  assert.deepEqual(await tables(), before);
  err(await callWorker('dkim.discardPending', serverAdmin, { domain: 'gamma.test' }), 'NOT_FOUND');
});

test('dkim.activatePending: the next submitted message carries the new selector; another domain keeps its key; old key retired', async () => {
  const old = ok(await callWorker('dkim.get', serverAdmin, { domain: 'gamma.test' })).active?.selector;
  assert.ok(old);
  const pending = ok(await callWorker('dkim.createPending', serverAdmin, { domain: 'gamma.test' })).pending;
  assert.ok(pending);
  const st = ok(await callWorker('dkim.activatePending', serverAdmin, { domain: 'gamma.test' }));
  assert.equal(st.active?.selector, pending.selector);
  assert.equal(st.pending, null);
  assert.ok(st.retired.some((k) => k.selector === old));
  assert.deepEqual(await signedSelector('ben@gamma.test', 'gina@gamma.test'), { d: 'gamma.test', s: pending.selector });
  assert.deepEqual(await signedSelector('carl@alpha.test', 'dana@alpha.test'), { d: 'alpha.test', s: 'mail' });
  // F6/F7: the change must also be in the config volume, or a re-created container signs with the old key
  const t = await tables();
  assert.match(t.keyTable ?? '', new RegExp(`^${pending.selector}\\._domainkey\\.gamma\\.test gamma\\.test:${pending.selector}:/etc/opendkim/keys/gamma\\.test/${pending.selector}\\.private$`, 'm'));
  assert.match(t.signingTable ?? '', new RegExp(`^\\*@gamma\\.test ${pending.selector}\\._domainkey\\.gamma\\.test$`, 'm'));
  assert.equal(t.etcSigningTable?.includes(`${pending.selector}._domainkey.gamma.test`), true);
  // every other domain's lines untouched
  assert.match(t.keyTable ?? '', /^mail\._domainkey\.alpha\.test alpha\.test:mail:\/etc\/opendkim\/keys\/alpha\.test\/mail\.private$/m);
  // decision 2: every file the worker writes ends with \n
  for (const [name, text] of Object.entries(t)) assertFinalNewline(name, text);
  err(await callWorker('dkim.activatePending', serverAdmin, { domain: 'gamma.test' }), 'NOT_FOUND');
});

test('dkim.createPending + activatePending for a domain without any key starts signing it', async () => {
  const k = await keylessDomain();
  assert.deepEqual(await signedSelector(k.sender, 'dana@alpha.test', k.password), { d: null, s: null });
  ok(await callWorker('dkim.createPending', serverAdmin, { domain: k.domain }));
  const st = ok(await callWorker('dkim.activatePending', serverAdmin, { domain: k.domain }));
  assert.ok(st.active);
  assert.deepEqual(await signedSelector(k.sender, 'dana@alpha.test', k.password), { d: k.domain, s: st.active.selector });
});

test('dkim write tasks: only the server admin', async () => {
  for (const task of ['dkim.createPending', 'dkim.discardPending', 'dkim.activatePending'] as const) {
    err(await callWorker(task, annaAlphaBeta, { domain: 'alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
    err(await callWorker(task, benGamma, { domain: 'gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
    err(await callWorker(task, system, { domain: 'gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  }
  err(await callWorker('dkim.createPending', serverAdmin, { domain: 'gamma.test; rm -rf /' }), 'INVALID_INPUT');
});
