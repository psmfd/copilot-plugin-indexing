# ADR-001: Prompt for missing checkout indexes

* Status: Accepted
* Date: 2026-04-04

## Context and Problem Statement

Index setup currently requires a separate command. Users may start Copilot in a
checkout without an index and not know why local code search is unavailable.
Copilot CLI can prompt during session startup when its UI capability is
available, but it does not provide VS Code's workspace-open lifecycle.

## Considered Options

* Keep setup entirely manual.
* Add a CLI startup check and a companion VS Code extension that checks trusted
  workspaces, with setup gated on explicit user consent.

## Decision Outcome

Choose the CLI startup check and companion VS Code extension. Both use a shared
local readiness check and per-checkout prompt preference. Setup is serialized
per user state directory and starts only after the user chooses **Create
index**. If the CLI host does not expose elicitation, it reports that no index
is ready and skips the prompt; it does not attempt an unapproved setup.
