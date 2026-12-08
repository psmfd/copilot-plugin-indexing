# ADR-006: Consented pip configuration

* Status: Accepted
* Date: 2026-12-08

## Context and Problem Statement

ADR-005 forwards `PIP_INDEX_URL` to consented setup but does not restore other
pip configuration inputs that the earlier launcher inherited. Installations
may select package sources with `PIP_CONFIG_FILE` or `PIP_EXTRA_INDEX_URL`.
Dropping them can prevent an explicitly requested setup from installing its
toolchain and leave an active recovery journal.

These settings can change package sources or other pip behavior. They must not
be exposed to pre-consent checks, and users must trust the configuration and
sources they provide.

## Considered Options

* Keep only `PIP_INDEX_URL` and require manual setup for other configurations.
* Inherit every environment variable during consented setup.
* Forward the specifically supported pip configuration variables only during
  consented setup, retaining a minimal pre-consent environment.

## Decision Outcome

Choose the third option. In addition to `PIP_INDEX_URL`, pass `PIP_CONFIG_FILE`
and `PIP_EXTRA_INDEX_URL` to the consented setup process. Do not pass them to
automatic readiness or lock checks or to interpreter discovery probes.
Document the source trust implications. Other pip environment variables remain
outside the allowlist. This supplements ADR-005 without changing its
pre-consent interpreter trust policy or the recovery guarantees in ADR-002
and ADR-003.
