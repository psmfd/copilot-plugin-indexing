# ADR-002: Recover interrupted setup conservatively

* Status: Accepted
* Date: 2026-12-07

## Context and Problem Statement

Setup writes shared state and may launch subprocesses and a CocoIndex daemon.
Those processes can outlive their launcher. An unlocked file or dead launcher
does not establish that all writes have stopped.

## Considered Options

* Retry whenever the setup lock is free.
* Journal setup phases and recover only when the journal proves that work had
  not started or had completed; require investigation for uncertain phases.

## Decision Outcome

Choose the journal and shared lock. Serialize workspace and configuration-only
setup, and record a phase before starting any work. A recovered journal never
starts a setup without consent. An interrupted active phase remains blocked
because the daemon can continue indexing after its client exits. A daemon
status snapshot is not a quiescence barrier.

This decision complements ADR-001's consent and serialization requirements.
Reboot-based recovery is not enabled without a reliable proof of same-host,
exclusive local-state ownership and daemon quiescence.
