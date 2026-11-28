/** Flow dependencies without HTTP, for unit tests of src/flows. */
import type { DomainAdminActor, ServerAdminActor } from '@mailadmin/contract';
import { openDatabase } from '../src/db/db.js';
import { SessionStore } from '../src/http/session.js';
import { Background } from '../src/jobs/background.js';
import { emailChannel } from '../src/mail/channel.js';
import { Outbox } from '../src/mail/outbox.js';
import { guardWorker } from '../src/worker/guard.js';
import type { AdminWho, FlowDeps } from '../src/flows/common.js';
import { FakeWorker, type FakeOptions } from './fake-worker.js';
import { FakeMailer } from './fake-mailer.js';
import { FakeDns } from './fake-dns.js';
import { captureLog, testConfig, type CapturedLog } from './helpers.js';

export const NOW = new Date('2026-11-25T10:00:00Z');

export interface FlowSetup {
  d: FlowDeps;
  fake: FakeWorker;
  dns: FakeDns;
  mailer: FakeMailer;
  logs: CapturedLog;
  server(email?: string): AdminWho;
  domainAdmin(email: string, domains: string[], protectedAddresses?: string[]): AdminWho;
}

export function flowSetup(opts: { env?: Record<string, string>; fake?: FakeOptions } = {}): FlowSetup {
  const config = testConfig(opts.env);
  const db = openDatabase(':memory:');
  const logs = captureLog();
  const fake = new FakeWorker({ clock: () => NOW, ...opts.fake });
  const mailer = new FakeMailer();
  const dns = new FakeDns();
  const background = new Background(logs.log);
  const outbox = new Outbox({ mailer, db, log: logs.log, clock: () => NOW, background }, { delaysMs: [1, 1, 1] });
  const d: FlowDeps = {
    config,
    db,
    worker: guardWorker(fake, logs.log),
    log: logs.log,
    sessions: new SessionStore(db, config),
    outbox,
    channel: emailChannel(outbox),
    background,
    dns,
  };
  const base = { ip: '192.0.2.1', reqId: 'req-1', now: NOW };
  return {
    d,
    fake,
    dns,
    mailer,
    logs,
    server: (email = 'root@ops.test') => {
      const actor: ServerAdminActor = { kind: 'server_admin', id: email, ip: base.ip };
      return { ...base, actor, email, role: 'server_admin' };
    },
    domainAdmin: (email, domains, protectedAddresses = []) => {
      const actor: DomainAdminActor = { kind: 'domain_admin', id: email, domains, protectedAddresses };
      return { ...base, actor, email, role: 'domain_admin' };
    },
  };
}
