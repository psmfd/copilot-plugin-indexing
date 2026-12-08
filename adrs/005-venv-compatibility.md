# ADR-005: Compatible virtual environment trust checks

* Status: Accepted
* Date: 2026-12-08

## Context and Problem Statement

ADR-004 requires the resolved virtual environment interpreter to match the
recorded `executable` and its directory to match `home`. This rejects supported
layouts: a venv created from a copies-based parent records that parent as its
creator while linking to the system Python, and Python's `home` can contain a
symlink whose resolved target lives elsewhere. Virtualenv also records
`version_info` and `base-executable`, instead of `version` and `executable`.

The consented setup launcher additionally dropped `PIP_INDEX_URL`, preventing
installation on systems that require an environment-configured package mirror.

## Considered Options

* Retain ADR-004's exact comparisons and reject these supported environments.
* Accept any symlink target outside the workspace without checking its source.
* Validate each supported metadata layout against its recorded base location,
  while retaining workspace exclusions and fail-closed lock handling.

## Decision Outcome

Supersede ADR-004 with the third option. Preserve its consent boundary, trusted
state assumptions, managed and external `ccc` environment restrictions,
environment isolation and conservative lock and recovery behavior. Accept
Python 3.11+ versions recorded as `version` or `version_info`.

For stdlib `venv` symlinks, require a recorded creator executable and verify
that a standard Python executable in the recorded `home` resolves to the same
target. The creator need not be that target. For Virtualenv's
`base-executable` layout, require its directory to resolve to `home` and its
target to match the environment's interpreter. Reject workspace-controlled
metadata paths and targets, and fail closed when validation is indeterminate.

Forward `PIP_INDEX_URL` only to explicitly consented setup, so pip can use a
configured mirror. Do not forward it to pre-consent checks or discovery probes.
ADRs 001 through 003 continue to govern consent and recovery.
