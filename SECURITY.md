# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |

## Reporting a Vulnerability

If you discover a security vulnerability, please report it privately. Do not open a public issue.

**Email:** evtivity@gmail.com

Include:

- Description of the vulnerability
- Steps to reproduce
- Affected version(s)
- Impact assessment if known

We aim to acknowledge reports within 48 hours and provide a fix or mitigation within 7 days for critical issues.

## Security Practices

- Runtime dependencies are audited on every CI run (`npm audit --omit=dev --audit-level=high`)
- TLS on both sides: stations connect with security profile 2 (password) or 3 (client certificate), and the controller connects to the CSMS over `wss://` only
- Only the stations on the member list the CSMS sends may connect
- Station password checks are rate limited per address and per station
- Cached station passwords are hashed with argon2id
- The store is encrypted at rest (SQLCipher), and key files must be encrypted PKCS#8
- The image runs as an unprivileged user on a read-only root filesystem, and its base image is pinned by digest
- Updates come only from the configured image repository, pinned by digest, and roll back when the new controller is not healthy

## Disclosure Policy

We follow coordinated disclosure. Once a fix is released, we will credit the reporter (unless they prefer to remain anonymous) in the release notes.
