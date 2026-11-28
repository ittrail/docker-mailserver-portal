/**
 * Before the browser starts: Chromium trusts the test CA (it reads the NSS database in
 * $HOME/.pki/nssdb, not NODE_EXTRA_CA_CERTS), so the portal is opened over real TLS with
 * certificate checks on; and the screenshots of an earlier run are removed.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SHOTS } from './helpers.js';

export default function globalSetup(): void {
  const db = path.join(os.homedir(), '.pki', 'nssdb');
  fs.mkdirSync(db, { recursive: true });
  if (!fs.existsSync(path.join(db, 'cert9.db'))) execFileSync('certutil', ['-d', `sql:${db}`, '-N', '--empty-password']);
  execFileSync('certutil', ['-d', `sql:${db}`, '-A', '-t', 'C,,', '-n', 'mailadmin-test-ca', '-i', '/pki/ca.crt']);
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });
}
