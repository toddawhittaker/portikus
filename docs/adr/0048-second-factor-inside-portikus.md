# 0048. The second factor is built inside Portikus, not in Dex

- **Status**: Accepted (Epic 34). Superseded in part by ADR 0053, which
  moves the second-factor counts into PostgreSQL and lets a recovery
  code or passkey past the daily lockout.
- **Date**: 2026-10-04
- **References**: SPEC.md sections 5.1 and 24.13; issues #914, #1135

## Context

Every Dex local-password account must have a second factor before a site
faces the internet. Dex has multi-factor support only in unreleased code,
and the pinned Dex (v2.45.1) has none for its own passwords.

## Decision

Todd ruled on 2026-10-04 that Portikus builds the second factor itself.
After Dex accepts the password, Portikus asks for a time-based code
(TOTP), a passkey (WebAuthn), or one of ten single-use recovery codes.
It is a session gate on the same list as "must change password". TOTP
secrets are sealed with their own key, `/etc/portikus/second-factor.key`,
which backups carry, so factors survive a rebuild and do not depend on the
session secret. Recovery codes are long and random, so only a SHA-256 hash
of each is stored, with no key. Wrong codes
count per account, with one counter for sign-in and linking. An
administrator may reset a person's factor, and the holder is always told.

## Consequences

- Dex-password accounts get the same factor screens on every site. SSO
  accounts rely on their provider's own factor.
- The counters and passkey challenges live in the API's memory, so they
  assume one API process and reset on restart.
- Moving to Dex's own multi-factor later would mean everyone enrols
  again, because Dex cannot read Portikus's sealed secrets.

**Amended 2026-12-03 by #2465:** the session lifecycle rules of SPEC.md section 5.3 apply (30-minute idle limit, a new session ID at each gate, single-use tokens).

**Amended 2026-12-03 by #2414:** a named list of sensitive staff actions needs a second-factor proof made in the same session within 30 minutes, and exporting the backup key or opening the root shell needs a proof every time. Accounts without a Portikus second factor rely on their provider (SPEC.md section 5.3).

**Amended 2026-12-04 by #2428:** once an account has a factor, adding another or replacing its recovery codes needs the step-up proof from an existing factor; the first enrolment stays open. The sign-in gate counts as a proof, and the single-use proofs for the every-time actions live in the API's memory for about a minute, like the challenges above.
