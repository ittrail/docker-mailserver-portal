#!/bin/bash
# Seeds the config volume of the worker's integration stack with invented .test data,
# shaped like the files of a server in use: hashes made by the image's own
# doveadm, an accounts file WITHOUT a final newline, single-space alias lines, DKIM keys
# with selector `mail` for most domains (none for mu.test and lambda.test).
set -euo pipefail
CFG=/tmp/docker-mailserver
mkdir -p "${CFG}"

if [[ -s ${CFG}/postfix-accounts.cf ]]; then
  echo 'seed: config volume already seeded'
  exit 0
fi

out=''
while read -r addr pw; do
  [[ -z ${addr} ]] && continue
  hash=$(doveadm pw -s SHA512-CRYPT -u "${addr}" -p "${pw}")
  out+="${addr}|${hash}"$'\n'
done < <(tr -d '\r' < /seed/accounts.txt)
# No trailing newline (docs/dms-notes.md F2).
printf '%s' "${out%$'\n'}" > "${CFG}/postfix-accounts.cf"
tr -d '\r' < /seed/virtual.cf > "${CFG}/postfix-virtual.cf"
: > "${CFG}/dovecot-quotas.cf"

DKIM=${CFG}/opendkim
mkdir -p "${DKIM}/keys"
: > "${DKIM}/KeyTable"
: > "${DKIM}/SigningTable"
printf '127.0.0.1\nlocalhost\n' > "${DKIM}/TrustedHosts"
for d in alpha.test beta.test gamma.test delta.test epsilon.test theta.test kappa.test zeta.test; do
  mkdir -p "${DKIM}/keys/${d}"
  opendkim-genkey -b 2048 -s mail -d "${d}" -D "${DKIM}/keys/${d}"
  echo "mail._domainkey.${d} ${d}:mail:/etc/opendkim/keys/${d}/mail.private" >> "${DKIM}/KeyTable"
  echo "*@${d} mail._domainkey.${d}" >> "${DKIM}/SigningTable"
done

# A throw-away CA for the signing tests (v0.2), shaped like a public chain: root →
# intermediate → leaf mail.wdev.test for server authentication only. The CA keys are
# deleted at once; the root certificate stays for `openssl smime -verify -CAfile`.
SSL=${CFG}/ssl
mkdir -p "${SSL}"
(
  cd "${SSL}"
  openssl req -x509 -new -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 30 \
    -subj '/O=Wdev Test/CN=Wdev Test Root CA' \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null
  openssl req -new -newkey rsa:2048 -nodes -keyout int.key -out int.csr -subj '/O=Wdev Test/CN=Wdev Test Intermediate' 2>/dev/null
  printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n' > int.ext
  openssl x509 -req -in int.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out int.pem -days 30 -extfile int.ext 2>/dev/null
  openssl req -new -newkey rsa:2048 -nodes -keyout key.pem -out leaf.csr -subj '/CN=mail.wdev.test' 2>/dev/null
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:mail.wdev.test\n' > leaf.ext
  openssl x509 -req -in leaf.csr -CA int.pem -CAkey int.key -CAcreateserial -out leaf.pem -days 30 -extfile leaf.ext 2>/dev/null
  cat leaf.pem int.pem > fullchain.pem
  rm -f ca.key int.key ./*.csr ./*.ext ./*.srl
  chmod 600 key.pem
)
echo "seed: done ($(wc -l < /seed/accounts.txt) accounts, certificate for mail.wdev.test)"
