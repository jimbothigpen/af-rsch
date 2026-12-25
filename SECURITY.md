# Security Policy

## Supported Versions

Security fixes are provided only for the latest release on the `main` branch (`1.12.x`). Older versions are not maintained and should be upgraded to the latest release before reporting an issue.

## Reporting a Vulnerability

Please **do not** open a public issue for security vulnerabilities. Publicly disclosing a vulnerability before a fix is available puts all users at risk.

Instead, report vulnerabilities privately through the repository's **Security** tab by selecting **Report a vulnerability** (GitHub Security Advisories). Include the following in your report:

- The affected version and/or commit.
- Steps to reproduce the issue.
- The expected impact of the vulnerability.

You can expect an acknowledgment within a few business days. We will keep you informed of our progress toward a fix and coordinate disclosure with you.

## Security Architecture & Public Hygiene

`af-rsch` is designed with security as a first-class concern:

- **Fail-closed production secrets**: production credentials are handled so that missing or invalid configuration fails closed rather than falling back to unsafe defaults.
- **SSRF-hardened outbound fetching**: outbound requests are validated and restricted to prevent server-side request forgery.
- **Tenant/owner isolation**: data access is scoped to the owning tenant or owner to prevent cross-tenant exposure.

The `af-verify` scrub check, part of `npm run verify` and run before a merge, checks public repository hygiene: credentials, internal hostnames, private IPs, and personal paths. CI does not run it.
