# Security

casita holds a Home Assistant access token and can run scripts in a home. Reports about it are welcome.

## Reporting a vulnerability

Report privately through GitHub: open this repository's **Security** tab and choose **Report a vulnerability**. Please do not open a public issue for a security problem.

Include the casita version (`casita --version`), your Node version, what you ran and what happened. Redact your token and anything that identifies your home.

This is a one-person project. Expect a first reply within a week.

## What counts

- Reading an entity that the policy or Home Assistant's exposure setting should hide.
- Running a script the policy does not allow, or running anything without `--execute`.
- Sending a call to Home Assistant with no `dispatching` record in the audit log.
- Leaking the access token into output, logs or the local database.
- A crafted entity name, state or script field that makes casita do any of the above.

## Known limits, not vulnerabilities

- An agent with a shell on the same machine can read the token directly. There casita is a guardrail, not a boundary.
- casita controls which scripts run, not what a script does.
- The policy check and the call to Home Assistant are separate steps, so a change made between them can slip through.
- A read permission that was just revoked can stay cached for up to twice `catalog_ttl_s`.

## Supported versions

Fixes go into the latest release only.
