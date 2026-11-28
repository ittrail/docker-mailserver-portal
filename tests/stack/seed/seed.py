#!/usr/bin/env python3
"""Seed the named volumes of the mailadmin-test stack.

Runs once per fresh set of volumes, in an image built FROM the pinned
docker-mailserver image (so `doveadm pw`, `open-dkim` and `openssl` are the
image's own). Nothing from the host is bind-mounted: the seed files are baked
into the seed image at build time.

What it writes:
  /pki                       throw-away test CA (ca.crt: the only thing clients trust), an
                             intermediate CA, leaf certificates (mailserver, edge, signin)
  /etc/letsencrypt           certbot's layout (SSL_TYPE=letsencrypt):
                             archive/mx1.example.test/{cert,chain,fullchain,privkey}1.pem and
                             live/mx1.example.test/*.pem as relative symlinks to them; the
                             mail certificate is issued by the intermediate, so fullchain.pem is
                             leaf + intermediate like Let's Encrypt's (the root is not in it)
                             mailadmin-test/{self-signed,expired}/{privkey,fullchain}.pem: test
                             only, outside live/ (the image never reads them); for the signing
                             cases "self signed" and "expired"
  /tmp/docker-mailserver     postfix-accounts.cf (no final newline, LF), postfix-virtual.cf,
                             dovecot.cf, dovecot-quotas.cf (empty), fail2ban-jail.cf,
                             postfix-main.cf (test only: service_throttle_time, F15),
                             opendkim/ (made by the image's own `setup config dkim`)
  /dex                       config.yaml for Dex: issuer https://dex.test/dex, memory
                             storage, one static client (secret from DEX_CLIENT_SECRET), the
                             static users of fixtures.json `dexUsers` with bcrypt hashes made by
                             the image's own `doveadm pw -s BLF-CRYPT` (cost 10, Dex's minimum)

Every command is an argument list; no shell is involved.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys

SEED = '/seed'
CONFIG = '/tmp/docker-mailserver'
PKI = '/pki'
LE = '/etc/letsencrypt'
MAIL_HOST = 'mx1.example.test'
MARKER = os.path.join(PKI, '.seeded')
DEX = '/dex'
DEX_ISSUER = 'https://dex.test/dex'
DEX_CLIENT_ID = 'mailadmin-dex'
DEX_REDIRECT = 'https://dex.mailadmin.test/admin/callback'


def log(msg):
    print(f'[seed] {msg}', flush=True)


def run(argv, **kw):
    return subprocess.run(argv, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **kw).stdout


def lf(text):
    return text.replace('\r\n', '\n').replace('\r', '\n')


def write(path, content, mode=0o644, owner=(0, 0)):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as fh:
        fh.write(content.encode('utf-8'))
    os.chmod(path, mode)
    os.chown(path, *owner)


def read(path):
    with open(path) as fh:
        return fh.read()


def make_pki():
    os.makedirs(PKI, exist_ok=True)
    ca_key, ca_crt = f'{PKI}/ca.key', f'{PKI}/ca.crt'
    run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
         '-subj', '/CN=mailadmin-test CA (dummy, tests only)',
         '-addext', 'basicConstraints=critical,CA:TRUE',
         '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
         '-keyout', ca_key, '-out', ca_crt])
    os.chmod(ca_key, 0o600)
    os.chmod(ca_crt, 0o644)

    # name: files /pki/<name>.{key,crt}; issuer: (crt, key) or None for a self-signed one;
    # dates: ['-days', N] or ['-not_before', …, '-not_after', …].
    def cert(name, cn, ext_lines, issuer, dates, key_mode=0o644):
        key, csr, crt, ext = (f'{PKI}/{name}.{s}' for s in ('key', 'csr', 'crt', 'ext'))
        run(['openssl', 'req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256',
             '-subj', f'/CN={cn}', '-keyout', key, '-out', csr])
        with open(ext, 'w') as fh:
            fh.write(''.join(f'{line}\n' for line in ext_lines))
        signer = ['-key', key] if issuer is None else ['-CA', issuer[0], '-CAkey', issuer[1], '-CAcreateserial']
        run(['openssl', 'x509', '-req', '-in', csr, *signer, '-sha256', *dates, '-extfile', ext, '-out', crt])
        os.remove(csr)
        os.remove(ext)
        os.chmod(crt, 0o644)
        # Dummy keys of a throwaway CA; the mocks run as an unprivileged user and must read them.
        os.chmod(key, key_mode)
        return key, crt

    def server_ext(sans):
        return ['basicConstraints=CA:FALSE',
                'keyUsage=critical,digitalSignature,keyEncipherment',
                'extendedKeyUsage=serverAuth',
                'subjectAltName=' + ','.join(f'DNS:{s}' for s in sans)]

    root = (ca_crt, ca_key)
    int_key, int_crt = cert('intermediate', 'mailadmin-test Intermediate (dummy, tests only)',
                            ['basicConstraints=critical,CA:TRUE,pathlen:0',
                             'keyUsage=critical,keyCertSign,cRLSign'],
                            root, ['-days', '3650'], key_mode=0o600)
    intermediate = (int_crt, int_key)

    mail_sans = [MAIL_HOST, 'mailserver']
    mail_key, mail_crt = cert('mailserver', MAIL_HOST, server_ext(mail_sans), intermediate, ['-days', '825'])
    # Test-only variants for the signing cases: same name, one flaw each.
    ss_key, ss_crt = cert('mailserver-self-signed', MAIL_HOST, server_ext(mail_sans), None, ['-days', '825'])
    ex_key, ex_crt = cert('mailserver-expired', MAIL_HOST, server_ext(mail_sans), intermediate,
                          ['-not_before', '20250101000000Z', '-not_after', '20251231235959Z'])
    cert('edge', 'mailadmin.test',
         server_ext(['mailadmin.test', 'alt.mailadmin.test', 'ro.mailadmin.test', 'min.mailadmin.test',
                     'echo.mailadmin.test', 'autoconfig.alpha.test',
                     # The portals of profile v03, and Dex behind the edge
                     'oidc.mailadmin.test', 'oidc-ignore.mailadmin.test', 'dex.mailadmin.test', 'pw.mailadmin.test',
                     'both.mailadmin.test', 'dex.test']),
         root, ['-days', '825'])
    cert('signin', 'signin.test', server_ext(['signin.test', 'signin']), root, ['-days', '825'])

    # certbot's layout: archive/<name>/*1.pem, live/<name>/*.pem -> ../../archive/<name>/*1.pem,
    # both directories 0700, the key 0600.
    archive, live = f'{LE}/archive/{MAIL_HOST}', f'{LE}/live/{MAIL_HOST}'
    files = {
        'cert': (read(mail_crt), 0o644),
        'chain': (read(int_crt), 0o644),
        'fullchain': (read(mail_crt) + read(int_crt), 0o644),
        'privkey': (read(mail_key), 0o600),
    }
    for stem, (content, mode) in files.items():
        write(f'{archive}/{stem}1.pem', content, mode)
        os.makedirs(live, exist_ok=True)
        os.symlink(f'../../archive/{MAIL_HOST}/{stem}1.pem', f'{live}/{stem}.pem')
    for d in (f'{LE}/archive', archive, f'{LE}/live', live):
        os.chmod(d, 0o700)

    variants = f'{LE}/mailadmin-test'
    write(f'{variants}/self-signed/fullchain.pem', read(ss_crt), 0o644)
    write(f'{variants}/self-signed/privkey.pem', read(ss_key), 0o600)
    write(f'{variants}/expired/fullchain.pem', read(ex_crt) + read(int_crt), 0o644)
    write(f'{variants}/expired/privkey.pem', read(ex_key), 0o600)
    os.chmod(variants, 0o700)
    log('PKI and letsencrypt layout written')


def make_config(fx):
    os.makedirs(CONFIG, exist_ok=True)

    # Accounts: hashes made exactly as `setup email add` makes them (doveadm pw -s SHA512-CRYPT).
    lines = []
    for mb in fx['mailboxes']:
        h = run(['doveadm', 'pw', '-s', 'SHA512-CRYPT', '-u', mb['address'], '-p', mb['password']]).strip()
        lines.append(f"{mb['address']}|{h}")
    write(f'{CONFIG}/postfix-accounts.cf', '\n'.join(lines))  # production: no final newline

    with open(f'{SEED}/postfix-virtual.cf') as fh:
        write(f'{CONFIG}/postfix-virtual.cf', lf(fh.read()))

    write(f'{CONFIG}/dovecot.cf', 'mail_max_userip_connections = 100\n')
    write(f'{CONFIG}/dovecot-quotas.cf', '')

    # Test stack only. On this Docker Desktop the VM clock steps
    # back now and then (docs/dms-notes.md F15). When that happens during a Dovecot reload, one
    # submission smtpd exits ("no SASL authentication mechanisms"), and Postfix's master then
    # holds the whole submission service for service_throttle_time (default 60 s). The portal's
    # mails in that minute time out after 15 s and are dropped. 5 s keeps that one lost
    # connection from turning into a minute of lost mail.
    write(f'{CONFIG}/postfix-main.cf',
          '# Test stack only: shorter hold after a failed smtpd start (docs/dms-notes.md F15).\n'
          'service_throttle_time = 5s\n')

    ignore = ' '.join(['127.0.0.1/8'] + fx.get('fail2banIgnoreForTestClients', []))
    write(f'{CONFIG}/fail2ban-jail.cf',
          '# Test stack only: the runner and the browser must never be banned by the\n'
          '# wrong-password probes the tests make on purpose.\n'
          '[DEFAULT]\n'
          f'ignoreip = {ignore}\n')

    # DKIM keys and tables with the image's own tool, selector `mail`, RSA 2048.
    env = dict(os.environ)
    out = subprocess.run(['/usr/local/bin/open-dkim', 'keysize', '2048', 'selector', 'mail',
                          'domain', ','.join(fx['dkimDomains'])],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    if out.returncode != 0:
        log(out.stdout)
        raise SystemExit('open-dkim failed')

    # Production has a stray backup directory next to opendkim/; mirror it.
    shutil.copytree(f'{CONFIG}/opendkim', f'{CONFIG}/opendkim-backup-20261016-214912')
    log(f"config volume written: {len(lines)} accounts, DKIM for {len(fx['dkimDomains'])} domains")


def make_dex(fx):
    """Dex's whole configuration. JSON strings are valid YAML scalars, so values are quoted that way."""
    secret = os.environ.get('DEX_CLIENT_SECRET', '')
    if not secret:
        raise SystemExit('DEX_CLIENT_SECRET is not set (tests/stack/compose.yaml, service seed)')
    q = json.dumps
    users = []
    for u in fx['dexUsers']:
        h = run(['doveadm', 'pw', '-s', 'BLF-CRYPT', '-r', '10', '-p', u['password']]).strip()
        h = h.removeprefix('{BLF-CRYPT}')
        d = hashlib.sha256(u['email'].encode()).hexdigest()
        uid = f'{d[:8]}-{d[8:12]}-{d[12:16]}-{d[16:20]}-{d[20:32]}'
        users += [f'  - email: {q(u["email"])}',
                  f'    hash: {q(h)}',
                  f'    username: {q(u["username"])}',
                  f'    userID: {q(uid)}']
    config = '\n'.join([
        '# Written by tests/stack/seed/seed.py. Test stack only: dummy users and secret.',
        f'issuer: {q(DEX_ISSUER)}',
        'storage:',
        '  type: memory',
        'web:',
        '  http: 0.0.0.0:5556',
        'logger:',
        '  level: info',
        '  format: json',
        'oauth2:',
        '  responseTypes: [code]',
        '  skipApprovalScreen: true',
        'enablePasswordDB: true',
        'staticClients:',
        f'  - id: {q(DEX_CLIENT_ID)}',
        '    name: "mailadmin (test stack)"',
        f'    secret: {q(secret)}',
        f'    redirectURIs: [{q(DEX_REDIRECT)}]',
        'staticPasswords:',
        *users,
    ]) + '\n'
    # Dex runs as uid 1001 and only reads it; the secret is a dummy of the test stack.
    write(f'{DEX}/config.yaml', config, 0o644)
    log(f"dex config written: {len(fx['dexUsers'])} static users, client {DEX_CLIENT_ID}")


def main():
    if os.path.exists(MARKER):
        log('volumes already seeded, nothing to do')
        return 0
    with open(f'{SEED}/fixtures.json') as fh:
        fx = json.load(fh)
    make_pki()
    make_config(fx)
    make_dex(fx)
    write(MARKER, 'seeded\n')
    log('done')
    return 0


if __name__ == '__main__':
    sys.exit(main())
