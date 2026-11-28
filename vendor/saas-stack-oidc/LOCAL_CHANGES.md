# Local changes to this copy

This directory is a copy of `packages/oidc` of the IT-Trail SaaS Stack at the commit named
in `SOURCE_COMMIT.txt`. It is published here under this repository's licence (MIT, see
`LICENSE` at the root of the repository). It differs from that commit in the points below.
Carry them over when the copy is refreshed, or bring them upstream first.

- **2026-11-28, `exactIssuer`:** new optional field of `OidcClientConfig`
  (`src/client.ts`). With it the client keeps `issuer` exactly as given; without it one
  trailing slash is cut off, as before. Providers whose issuer ends in `/` (Authentik,
  Auth0) could not sign in otherwise, because discovery and `iss` are compared exactly.
  mailadmin sets it in mode `ADMIN_SIGNIN=oidc` only. Test:
  "exactIssuer keeps the issuer as written" in `test/oidc.test.ts`.
- **2026-11-28, publication:** no code changed. Names of other products and of fixtures
  were replaced by neutral ones in `README.md`, in comments under `src/` and in `test/`.
  Pointers to the stack's own documents were reworded, because those documents are not
  part of this repository; relative links in `README.md` that lead into the stack's
  repository do not resolve here. `package.json` names this repository and its licence.
