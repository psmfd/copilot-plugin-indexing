# ADR-004: Pre-consent interpreter trust

* Status: Superseded by ADR-005
* Date: 2026-12-08

## Context and Problem Statement

Automatic startup readiness and setup-lock checks run before a user consents to
index setup. Previously, a missing or invalid recorded interpreter could cause
the extension to discover and execute a Python interpreter from `PATH`, and
those checks inherited most of the host environment. A workspace-controlled
executable or inherited loader/startup variable could therefore influence
pre-consent execution. Failing to inspect an existing lock or recovery journal
must also never make setup appear idle or safe to repeat.

The policy must support the plugin-managed virtual environment and an existing
`ccc` virtual environment selected during an earlier, explicitly consented
setup, on supported macOS and Linux systems.

## Considered Options

* Keep PATH fallback and sanitize its environment; this still executes an
  interpreter before consent and cannot establish its provenance.
* Refuse all pre-consent interpreter execution; this avoids the execution risk
  but loses automatic busy/interrupted-lock detection and ready-index checks.
* Execute only a previously recorded interpreter after validating its
  virtual-environment provenance, and fail closed when validation or lock
  inspection is indeterminate.

## Decision Outcome

Choose the third option. Before consent, readiness and lock checks execute only
the interpreter recorded in shared configuration after confirming it belongs
to the managed `COPILOT_INDEXING_HOME/venv` or to a recorded external `ccc`
virtual environment. Both layouts require a valid Python 3.11+ `pyvenv.cfg`.
An external `ccc` environment must have its `ccc` executable beside Python.
An executable resolved inside the venv is accepted; a standard symlink to a
base interpreter is accepted only when its resolved target matches the
environment's recorded `executable` and `home`. Workspace-controlled paths
are rejected.

Pre-consent child processes receive only `HOME`, sanitized `PATH`, `TMPDIR`,
locale values, and the indexing-home override needed to inspect the correct
state. Loader variables (`LD_*`, `DYLD_*`) and Python startup/configuration
variables are not inherited. No interpreter is discovered from `PATH` until
the user explicitly chooses setup; setup discovery also rejects candidates
resolving inside the checkout.

If a lock or journal exists without a trusted interpreter, or its status cannot
be determined, report an invalid state. Do not fall back to `PATH`, report
idle, or remove recovery barriers. Preserve the journal and lock semantics in
ADRs 002 and 003. `COPILOT_INDEXING_HOME` is a trust anchor: it must be an
absolute, locally controlled location outside workspaces. Its contents and a
previously selected external `ccc` environment are trusted local state, not a
security boundary against the owning user.
