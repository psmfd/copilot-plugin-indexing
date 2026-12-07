# ADR-003: Bind manual recovery to the inspected setup journal

* Status: Accepted
* Date: 2026-12-07

## Context and Problem Statement

ADR-002 requires manual investigation when setup may have left writers active.
Deleting a fixed journal path after that investigation can accidentally delete
a newer setup's journal if another operator recovers and starts setup first.

## Considered Options

* Continue deleting the journal directly after manual investigation.
* Inspect the journal and clear the same journal under the shared setup lock.

## Decision Outcome

Use the shared lock for inspection and recovery. Each new setup journal has a
unique run ID; inspection returns a digest of its complete bytes, and recovery
removes it only if the digest still matches while the lock is held. Legacy and
malformed journals can also be inspected and matched by their bytes.

The operator must still establish that all workers and daemon indexing have
stopped. The digest is not a quiescence check. This guarantee assumes that all
setup writers use the current locking and unique-run protocol; older script
copies and other nonparticipating writers must be stopped before recovery.
ADR-002's conservative interruption policy remains unchanged.
