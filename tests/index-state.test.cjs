const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const indexState = require("../extensions/indexing/index-state.cjs");

const temporaryDirectories = [];

function createWorkspace() {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-test-"));
  temporaryDirectories.push(temporaryDirectory);
  const root = path.join(temporaryDirectory, "checkout");
  const state = path.join(temporaryDirectory, "state");
  const env = { COPILOT_INDEXING_HOME: state };
  mkdirSync(path.join(root, ".git"), { recursive: true });
  return { root: realpathSync(root), state, env };
}

function createReadyIndex(root, state) {
  const key = indexState.workspaceKey(root);
  const model = path.join(state, "models", "pinned");
  const database = path.join(state, "indexes", root.replace(/^[/\\]+/, ""), "target_sqlite.db");
  mkdirSync(path.join(root, ".cocoindex_code"), { recursive: true });
  mkdirSync(path.join(state, "workspaces"), { recursive: true });
  mkdirSync(path.join(state, "engine"), { recursive: true });
  mkdirSync(path.dirname(database), { recursive: true });
  mkdirSync(model, { recursive: true });
  writeFileSync(path.join(state, "workspaces", key), JSON.stringify({ root }));
  writeFileSync(path.join(root, ".cocoindex_code", "settings.yml"), "settings: true\n");
  writeFileSync(path.join(state, "config.json"), JSON.stringify({ python: "/usr/bin/python3" }));
  writeFileSync(
    path.join(state, "engine", "global_settings.yml"),
    JSON.stringify({ embedding: { model } }),
  );
  writeFileSync(path.join(database), "");
  writeFileSync(path.join(model, "model.safetensors"), "");
}

test.after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("resolves nested folders to their Git checkout root", () => {
  const { root } = createWorkspace();
  const nested = path.join(root, "src", "nested");
  mkdirSync(nested, { recursive: true });

  assert.equal(indexState.resolveGitRoot(nested), root);
});

test("distinguishes missing and ready indexes", () => {
  const { root, state, env } = createWorkspace();

  assert.equal(indexState.indexStatus(root, env).status, "missing");
  createReadyIndex(root, state);
  assert.equal(indexState.indexStatus(root, env).status, "ready");
});

test("does not offer setup while a setup process is active", () => {
  const { root, state, env } = createWorkspace();
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, ".setup.lock"), JSON.stringify({ pid: process.pid }));

  assert.equal(indexState.indexStatus(root, env).status, "setup-in-progress");
  assert.equal(indexState.shouldOfferSetup(root, "setup-in-progress", false), false);
});

test("persists prompt suppression for the checkout", async () => {
  const { root, env } = createWorkspace();
  let setupCalls = 0;

  const result = await indexState.handleChoice(
    root,
    "Don't ask for this checkout",
    async () => { setupCalls += 1; },
    env,
  );

  assert.equal(result, "disabled");
  assert.equal(setupCalls, 0);
  assert.equal(indexState.promptDisabled(root, env), true);
});

test("runs setup only after the explicit create choice", async () => {
  const { root } = createWorkspace();
  const choices = ["Later", undefined, "Create index"];
  const calls = [];

  for (const choice of choices) {
    await indexState.handleChoice(root, choice, async () => { calls.push(choice); });
  }

  assert.deepEqual(calls, ["Create index"]);
});
