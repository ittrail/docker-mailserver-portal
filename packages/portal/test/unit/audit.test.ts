/**
 * The audit trail: every write flow leaves
 * exactly one entry with the right actor, action, target and outcome, also when the
 * worker refuses; no column ever holds a password or a token; old entries go.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TaskName } from '@mailadmin/contract';
import { audit, listAudit, pruneAudit, type AuditAction } from '../../src/db/audit.js';
import * as admins from '../../src/db/admins.js';
import { setRecoveryContact } from '../../src/db/recovery.js';
import { issueLink } from '../../src/policy/links.js';
import * as mb from '../../src/flows/mailboxes.js';
import * as al from '../../src/flows/aliases.js';
import { addDomain, setMailboxLimitFlow } from '../../src/flows/domains.js';
import { createPendingKey, discardPendingKey, switchKey } from '../../src/flows/dkim.js';
import { addPermanentIgnore, removeIgnore, unban } from '../../src/flows/fail2ban.js';
import { addDomainAdminFlow, addServerAdminFlow, removeDomainAdminFlow, removeServerAdminFlow } from '../../src/flows/admins.js';
import { changeOwnPassword, confirmRecovery, mailboxLogin, proposeRecovery, requestReset, resetWithLink } from '../../src/flows/selfservice.js';
import { seedPassword } from '../fake-worker.js';
import { splitTxt } from '../fake-dns.js';
import { flowSetup, NOW, type FlowSetup } from '../flow-helpers.js';

const PW = 'Dummy-Audit-Passwort-2026';
const IP = '192.0.2.1';

interface Row {
  actor: string;
  role: string;
  action: string;
  target: string;
  outcome: string;
}

/** A flow setup plus what a case's seed made: tokens (must never reach the trail) and values. */
type S = FlowSetup & { secrets: string[]; vars: Record<string, string> };

interface Case {
  name: string;
  /** `target` '' means: the seed's `vars.target`. */
  want: Omit<Row, 'outcome'>;
  /** Data the flow needs; returns any token it made, so the scan can look for it. */
  seed?: (s: S) => Promise<string[]> | string[];
  run: (s: S) => Promise<unknown>;
  /** The worker task to refuse, or a function that makes the flow refuse by itself. */
  refuse: TaskName | ((s: S) => Promise<unknown>);
  /** 'none': a refusal before anything happened, which this flow does not record. */
  refusedOutcome: string;
}

const ROOT = { actor: 'root@ops.test', role: 'server_admin' };

function tokensIn(value: unknown): string[] {
  return [...JSON.stringify(value ?? null).matchAll(/[A-Za-z0-9_-]{43}/g)].map((m) => m[0]);
}

const CASES: Case[] = [
  // ---------------------------------------------------------------- self-service
  {
    name: 'mailbox sign-in',
    want: { actor: 'carl@alpha.test', role: 'mailbox', action: 'mailbox.login', target: 'carl@alpha.test' },
    run: (s) => mailboxLogin(s.d, 'carl@alpha.test', seedPassword('carl@alpha.test'), IP, NOW, 'r'),
    refuse: 'mailbox.verifyPassword',
    refusedOutcome: 'error',
  },
  {
    name: 'own password change',
    want: { actor: 'carl@alpha.test', role: 'mailbox', action: 'mailbox.password_change', target: 'carl@alpha.test' },
    run: (s) => changeOwnPassword(s.d, 'carl@alpha.test', 'sess', PW, PW, IP, NOW, 'r'),
    refuse: 'mailbox.setPassword',
    refusedOutcome: 'failed',
  },
  {
    name: 'reset request',
    want: { actor: 'carl@alpha.test', role: 'anonymous', action: 'mailbox.reset_request', target: 'carl@alpha.test' },
    seed: (s) => {
      setRecoveryContact(s.d.db, { mailbox: 'carl@alpha.test', value: 'carl.home@example.test', verifiedAt: NOW, setBy: 'owner' }, NOW);
      return [];
    },
    run: async (s) => {
      await requestReset(s.d, 'carl@alpha.test', IP, NOW, 'r');
      await s.d.background.idle();
      return s.mailer.tokenFor('carl.home@example.test');
    },
    refuse: 'mailbox.get',
    refusedOutcome: 'not_sent',
  },
  {
    name: 'reset over a link',
    want: { actor: 'carl@alpha.test', role: 'mailbox', action: 'mailbox.password_reset', target: 'carl@alpha.test' },
    seed: (s) => [issueLink(s.d.db, 'reset', 'carl@alpha.test', 1800, NOW)],
    run: async (s) => resetWithLink(s.d, s.secrets[0]!, PW, PW, IP, NOW, 'r'),
    refuse: 'mailbox.setPassword',
    refusedOutcome: 'failed',
  },
  {
    name: 'recovery address proposed and confirmed',
    want: { actor: 'carl@alpha.test', role: 'mailbox', action: 'mailbox.recovery_propose', target: 'carl@alpha.test' },
    run: async (s) => proposeRecovery(s.d, 'carl@alpha.test', 'carl.home@example.test', IP, NOW),
    refuse: async (s) => proposeRecovery(s.d, 'carl@alpha.test', 'carl@alpha.test', IP, NOW),
    refusedOutcome: 'none',
  },
  {
    name: 'recovery confirmation',
    want: { actor: 'carl@alpha.test', role: 'mailbox', action: 'mailbox.recovery_confirm', target: 'carl@alpha.test' },
    seed: (s) => [issueLink(s.d.db, 'recovery_confirm', 'carl@alpha.test', 86400, NOW, { address: 'carl.home@example.test' })],
    run: async (s) => confirmRecovery(s.d, s.secrets[0]!, IP, NOW),
    refuse: async (s) => confirmRecovery(s.d, 'x'.repeat(43), IP, NOW),
    refusedOutcome: 'none',
  },
  // ---------------------------------------------------------------- mailboxes and aliases
  {
    name: 'create mailbox',
    want: { ...ROOT, action: 'mailbox.create', target: 'neu@alpha.test' },
    run: (s) => mb.createMailbox(s.d, s.server(), 'alpha.test', { local: 'neu', mode: 'link', password: '', password2: '', delivery: 'send_only' }),
    refuse: 'mailbox.create',
    refusedOutcome: 'refused',
  },
  {
    name: 'admin sets a password',
    want: { ...ROOT, action: 'mailbox.password_set', target: 'carl@alpha.test' },
    run: (s) => mb.adminSetPassword(s.d, s.server(), 'carl@alpha.test', PW, PW),
    refuse: 'mailbox.setPassword',
    refusedOutcome: 'refused',
  },
  {
    name: 'admin makes a link',
    want: { ...ROOT, action: 'mailbox.link_create', target: 'carl@alpha.test' },
    run: (s) => mb.adminCreateLink(s.d, s.server(), 'carl@alpha.test', false),
    refuse: 'mailbox.get',
    refusedOutcome: 'refused',
  },
  {
    name: 'admin sets the recovery address',
    want: { ...ROOT, action: 'mailbox.recovery_set', target: 'carl@alpha.test' },
    run: (s) => mb.adminSetRecovery(s.d, s.server(), 'carl@alpha.test', 'carl.home@example.test'),
    refuse: 'mailbox.get',
    refusedOutcome: 'refused',
  },
  {
    name: 'deactivate',
    want: { ...ROOT, action: 'mailbox.deactivate', target: 'carl@alpha.test' },
    run: (s) => mb.deactivate(s.d, s.server(), 'carl@alpha.test'),
    refuse: 'mailbox.deactivate',
    refusedOutcome: 'refused',
  },
  {
    name: 'reactivate',
    want: { ...ROOT, action: 'mailbox.reactivate', target: 'old@theta.test' },
    run: (s) => mb.reactivate(s.d, s.server(), 'old@theta.test'),
    refuse: 'mailbox.reactivate',
    refusedOutcome: 'refused',
  },
  {
    name: 'delete',
    want: { ...ROOT, action: 'mailbox.delete', target: 'carl@alpha.test' },
    run: (s) => mb.deleteMailbox(s.d, s.server(), 'carl@alpha.test', 'carl@alpha.test'),
    refuse: 'mailbox.delete',
    refusedOutcome: 'refused',
  },
  {
    name: 'restore',
    want: { ...ROOT, action: 'mailbox.restore', target: '' },
    seed: async (s) => {
      const item = await s.fake.call('mailbox.delete', { kind: 'server_admin', id: 'root@ops.test' }, { address: 'dora@alpha.test' }, 'seed');
      s.vars.target = item.id;
      return [];
    },
    run: (s) => mb.restoreMailbox(s.d, s.server(), 'alpha.test', s.vars.target!, 'password', PW, PW),
    refuse: 'mailbox.restore',
    refusedOutcome: 'refused',
  },
  {
    name: 'switch to "receives its own mail"',
    want: { ...ROOT, action: 'mailbox.make_receiving', target: 'dora@alpha.test' },
    run: (s) => mb.makeReceiving(s.d, s.server(), 'dora@alpha.test'),
    refuse: 'alias.addTarget',
    refusedOutcome: 'refused',
  },
  {
    name: 'switch to "send-only"',
    want: { ...ROOT, action: 'mailbox.make_sendonly', target: 'dora@alpha.test' },
    seed: async (s) => {
      await s.fake.call('alias.addTarget', { kind: 'server_admin', id: 'root@ops.test' }, { alias: 'dora@alpha.test', target: 'dora@alpha.test' }, 'seed');
      return [];
    },
    run: (s) => mb.makeSendOnly(s.d, s.server(), 'alpha.test', 'dora@alpha.test'),
    refuse: 'alias.removeTarget',
    refusedOutcome: 'refused',
  },
  {
    name: 'alias target added',
    want: { ...ROOT, action: 'alias.add_target', target: 'presse@alpha.test' },
    run: (s) => al.addAliasTarget(s.d, s.server(), 'alpha.test', { local: 'presse', catchAll: false, target: 'x@example.test' }),
    refuse: 'alias.addTarget',
    refusedOutcome: 'refused',
  },
  {
    name: 'alias target removed',
    want: { ...ROOT, action: 'alias.remove_target', target: 'sales@alpha.test' },
    run: (s) => al.removeAliasTarget(s.d, s.server(), 'alpha.test', 'sales@alpha.test', 'carl@alpha.test'),
    refuse: 'alias.removeTarget',
    refusedOutcome: 'refused',
  },
  // ---------------------------------------------------------------- domains and DKIM
  {
    name: 'add domain',
    want: { ...ROOT, action: 'domain.add', target: 'neu.test' },
    run: (s) => addDomain(s.d, s.server(), 'neu.test'),
    refuse: 'dkim.createPending',
    refusedOutcome: 'refused',
  },
  {
    name: 'mailbox limit',
    want: { ...ROOT, action: 'domain.limit', target: 'alpha.test' },
    run: (s) => setMailboxLimitFlow(s.d, s.server(), 'alpha.test', '20'),
    refuse: (s) => setMailboxLimitFlow(s.d, s.server(), 'alpha.test', 'zwanzig'),
    refusedOutcome: 'refused',
  },
  {
    name: 'new DKIM key',
    want: { ...ROOT, action: 'dkim.create_pending', target: 'alpha.test' },
    run: (s) => createPendingKey(s.d, s.server(), 'alpha.test'),
    refuse: 'dkim.createPending',
    refusedOutcome: 'refused',
  },
  {
    name: 'discard the new DKIM key',
    want: { ...ROOT, action: 'dkim.discard_pending', target: 'alpha.test' },
    seed: async (s) => {
      await s.fake.call('dkim.createPending', { kind: 'server_admin', id: 'root@ops.test' }, { domain: 'alpha.test' }, 'seed');
      return [];
    },
    run: (s) => discardPendingKey(s.d, s.server(), 'alpha.test'),
    refuse: 'dkim.discardPending',
    refusedOutcome: 'refused',
  },
  {
    name: 'switch DKIM keys',
    want: { ...ROOT, action: 'dkim.switch', target: 'alpha.test' },
    seed: async (s) => {
      const st = await s.fake.call('dkim.createPending', { kind: 'server_admin', id: 'root@ops.test' }, { domain: 'alpha.test' }, 'seed');
      s.dns.setTxt(st.pending!.dnsName, splitTxt(st.pending!.dnsValue));
      return [];
    },
    run: (s) => switchKey(s.d, s.server(), 'alpha.test'),
    refuse: 'dkim.activatePending',
    refusedOutcome: 'refused',
  },
  // ---------------------------------------------------------------- fail2ban
  {
    name: 'unban',
    want: { ...ROOT, action: 'fail2ban.unban', target: '203.0.113.5' },
    run: (s) => unban(s.d, s.server(), '203.0.113.5', 'until_restart', ''),
    refuse: 'fail2ban.unban',
    refusedOutcome: 'refused',
  },
  {
    name: 'permanent exception',
    want: { ...ROOT, action: 'fail2ban.ignore_add', target: '192.0.2.0/24' },
    run: (s) => addPermanentIgnore(s.d, s.server(), '192.0.2.0/24', 'Büro'),
    refuse: 'fail2ban.unban',
    refusedOutcome: 'refused',
  },
  {
    name: 'remove an exception',
    want: { ...ROOT, action: 'fail2ban.ignore_remove', target: '192.0.2.10' },
    run: (s) => removeIgnore(s.d, s.server(), '192.0.2.10', 'runtime'),
    refuse: 'fail2ban.ignore.remove',
    refusedOutcome: 'refused',
  },
  // ---------------------------------------------------------------- admins
  {
    name: 'add a server admin',
    want: { ...ROOT, action: 'admin.server_add', target: 'neu@ops.test' },
    run: (s) => addServerAdminFlow(s.d, s.server(), 'neu@ops.test', true),
    refuse: async (s) => {
      admins.addServerAdmin(s.d.db, 'neu@ops.test', 'test', NOW);
      return addServerAdminFlow(s.d, s.server(), 'neu@ops.test', false);
    },
    refusedOutcome: 'refused',
  },
  {
    name: 'remove a server admin',
    want: { ...ROOT, action: 'admin.server_remove', target: 'zweit@ops.test' },
    seed: (s) => {
      admins.addServerAdmin(s.d.db, 'root@ops.test', 'test', NOW);
      admins.addServerAdmin(s.d.db, 'zweit@ops.test', 'test', NOW);
      return [];
    },
    run: (s) => removeServerAdminFlow(s.d, s.server(), 'zweit@ops.test'),
    refuse: async (s) => {
      admins.removeServerAdmin(s.d.db, 'root@ops.test');
      return removeServerAdminFlow(s.d, s.server(), 'zweit@ops.test');
    },
    refusedOutcome: 'refused',
  },
  {
    name: 'add a domain admin',
    want: { ...ROOT, action: 'admin.domain_add', target: 'eva@example.test' },
    run: (s) => addDomainAdminFlow(s.d, s.server(), 'eva@example.test', 'alpha.test', true),
    refuse: 'domains.list',
    refusedOutcome: 'refused',
  },
  {
    name: 'remove a domain admin',
    want: { ...ROOT, action: 'admin.domain_remove', target: 'eva@example.test' },
    seed: (s) => {
      admins.addDomainAdmin(s.d.db, 'eva@example.test', 'alpha.test', 'root@ops.test', NOW);
      return [];
    },
    run: (s) => removeDomainAdminFlow(s.d, s.server(), 'eva@example.test', 'alpha.test'),
    refuse: (s) => removeDomainAdminFlow(s.d, s.server(), 'eva@example.test', 'beta.test'),
    refusedOutcome: 'refused',
  },
];

function rows(s: FlowSetup): Row[] {
  return (s.d.db.prepare('SELECT actor, role, action, target, outcome FROM audit ORDER BY id').all() as unknown as Row[]).map((r) => ({ ...r }));
}

function scan(s: FlowSetup, secrets: string[]): void {
  const all = s.d.db.prepare('SELECT * FROM audit').all() as Array<Record<string, unknown>>;
  for (const row of all) {
    for (const [col, value] of Object.entries(row)) {
      const text = String(value ?? '');
      assert.ok(!text.includes(PW), `password in audit.${col}`);
      assert.ok(!text.includes(seedPassword('carl@alpha.test')), `password in audit.${col}`);
      for (const t of secrets) if (t) assert.ok(!text.includes(t), `token in audit.${col}`);
    }
  }
}

async function prepare(c: Case): Promise<S> {
  const s = Object.assign(flowSetup(), { secrets: [] as string[], vars: {} as Record<string, string> });
  s.secrets = c.seed ? await c.seed(s) : [];
  s.d.db.prepare('DELETE FROM audit').run();
  return s;
}

for (const c of CASES) {
  test(`audit: ${c.name} → one entry when it works, one when it is refused`, async () => {
    const s = await prepare(c);
    const result = await c.run(s);
    const secrets = [...s.secrets, ...tokensIn(result)];
    const target = c.want.target || (s.vars.target ?? '');
    assert.deepEqual(rows(s), [{ ...c.want, target, outcome: 'ok' }], 'ok');
    scan(s, secrets);

    const r = await prepare(c);
    if (typeof c.refuse === 'string') {
      r.fake.failNext(c.refuse, { code: 'FORBIDDEN_SCOPE', message: 'refused by the worker', details: { reason: 'domain', applied: 'no' } });
      await c.run(r).catch(() => undefined);
    } else {
      await c.refuse(r).catch(() => undefined);
    }
    const got = rows(r);
    if (c.refusedOutcome === 'none') {
      assert.deepEqual(got, [], 'a refusal before anything happened writes nothing here');
    } else {
      assert.deepEqual(got, [{ ...c.want, target: c.want.target || (r.vars.target ?? ''), outcome: c.refusedOutcome }], 'refused');
    }
    scan(r, [...r.secrets, ...secrets]);
  });
}

test('pruneAudit: entries older than the retention go, younger ones stay', () => {
  const s = flowSetup();
  const day = 86400_000;
  for (const age of [400, 366, 364, 1]) {
    audit(s.d.db, new Date(NOW.getTime() - age * day), { actor: 'root@ops.test', role: 'server_admin', ip: IP, action: `t.${age}` as AuditAction, target: 'alpha.test', outcome: 'ok' });
  }
  assert.equal(pruneAudit(s.d.db, NOW, 365), 2);
  assert.deepEqual(listAudit(s.d.db, {}, 1, 10).rows.map((r) => r.action), ['t.1', 't.364']);
});
