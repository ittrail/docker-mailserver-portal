# Security

## Reporting a vulnerability

Please report a vulnerability privately, through GitHub: open the
[Security tab](https://github.com/ittrail/docker-mailserver-portal/security) of this
repository and choose **Report a vulnerability**. Only the maintainers see the report.

Please do not open a public issue for a vulnerability, and do not send details by mail.

A useful report says:

- the version of the portal and of the worker (the overview of a server admin shows both),
  and the version of docker-mailserver;
- which settings matter, above all `ADMIN_SIGNIN` and `ADMIN_MAILBOX_SIGNIN`;
- what you did, what happened, and what you expected;
- which role you had when you did it: nobody, a mailbox owner, a domain admin or a server
  admin.

Leave real addresses, passwords and tokens out of the report.

## Which versions get fixes

The newest release. This is a 0.x project; older versions get no fixes.

## What to expect from the design

[`docs/security.md`](docs/security.md) describes what each part can reach and what limits
it. Two things are stated there openly and are not vulnerabilities by themselves:

- the worker's container has the Docker socket, because docker-mailserver can only be
  changed with commands inside its container;
- the admin sign-in with the mailbox password has no second factor.

A way around one of the limits described there is a vulnerability: reaching the worker from
outside, making it run something that is not one of its tasks, acting outside one's role,
or learning from a public page whether a mailbox exists.
