const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, realpathSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const Module = require("node:module");
const { Worker } = require("node:worker_threads");
const indexState = require("../extensions/indexing/index-state.cjs");

const temporaryDirectories = [];

function createWorkspace() {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-test-"));
  temporaryDirectories.push(temporaryDirectory);
  const root = path.join(temporaryDirectory, "checkout");
  const state = path.join(temporaryDirectory, "state");
  const env = { ...process.env, COPILOT_INDEXING_HOME: state };
  mkdirSync(path.join(root, ".git"), { recursive: true });
  return { root: realpathSync(root), state, env };
}

function createReadyIndex(root, state) {
  const key = indexState.workspaceKey(root);
  const model = path.join(state, "models", "pinned");
  const database = path.join(state, "indexes", root.replace(/^[/\\]+/, ""), "target_sqlite.db");
  const python = path.join(state, "bin", "python");
  mkdirSync(path.join(root, ".cocoindex_code"), { recursive: true });
  mkdirSync(path.join(state, "workspaces"), { recursive: true });
  mkdirSync(path.join(state, "engine"), { recursive: true });
  mkdirSync(path.dirname(database), { recursive: true });
  mkdirSync(model, { recursive: true });
  mkdirSync(path.dirname(python), { recursive: true });
  writeFileSync(python, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(path.join(state, "workspaces", key), JSON.stringify({ root }));
  writeFileSync(path.join(root, ".cocoindex_code", "settings.yml"), "settings: true\n");
  writeFileSync(path.join(state, "config.json"), JSON.stringify({ python }));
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

test("skips the home directory but continues searching its parents", () => {
  const { root } = createWorkspace();
  const home = path.join(root, "home");
  const nested = path.join(home, "nested");
  mkdirSync(path.join(home, ".git"), { recursive: true });
  mkdirSync(nested);
  const filename = require.resolve("../extensions/indexing/index-state.cjs");
  const previous = require.cache[filename];
  const load = Module._load;
  delete require.cache[filename];
  Module._load = function (request, parent, isMain) {
    if (request === "node:os") return { homedir: () => home };
    return load.call(this, request, parent, isMain);
  };
  try {
    assert.equal(require(filename).resolveGitRoot(nested), root);
  } finally {
    Module._load = load;
    require.cache[filename] = previous;
  }
});

test("distinguishes missing and ready indexes", () => {
  const { root, state, env } = createWorkspace();

  assert.equal(indexState.indexStatus(root, env).status, "missing");
  createReadyIndex(root, state);
  assert.equal(indexState.indexStatus(root, env).status, "ready");
});

test("does not offer setup while a setup process is active with an empty lock file", async () => {
  const { root, state, env } = createWorkspace();
  mkdirSync(state, { recursive: true });
  const process = spawn("python3.13", ["-c", [
    "import fcntl, sys",
    "f = open(sys.argv[1], 'w')",
    "fcntl.flock(f, fcntl.LOCK_EX)",
    "print('ready', flush=True)",
    "sys.stdin.read()",
  ].join("\n"), path.join(state, ".setup.lock")], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    await once(process.stdout, "data");
    assert.equal(indexState.indexStatus(root, env).status, "setup-in-progress");
    assert.equal(indexState.shouldOfferSetup(root, "setup-in-progress", false), false);
  } finally {
    process.stdin.end();
    await once(process, "close");
  }
});

test("surfaces invalid project configuration rather than offering setup", () => {
  const { root, state, env } = createWorkspace();
  createReadyIndex(root, state);
  writeFileSync(path.join(state, "bin", "python"), "#!/bin/sh\necho 'unsafe settings' >&2\nexit 1\n");
  const status = indexState.indexStatus(root, env);
  assert.equal(status.status, "invalid");
  assert.match(status.reason, /unsafe settings/);
  assert.equal(indexState.shouldOfferSetup(root, status.status, false), false);
});

test("recovers a pre-worker journal and blocks an uncertain one", () => {
  const { root, state, env } = createWorkspace();
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, ".setup.lock"), "");
  const journal = path.join(state, ".setup.pending");
  writeFileSync(journal, JSON.stringify({ version: 1, phase: "created", workspace: root }));
  assert.equal(indexState.indexStatus(root, env).status, "missing");
  writeFileSync(journal, JSON.stringify({ version: 1, phase: "active", workspace: root }));
  assert.equal(indexState.indexStatus(root, env).status, "invalid");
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

test("concurrent preference writes never expose partial JSON", async () => {
  const { root, state, env } = createWorkspace();
  indexState.disablePrompt(root, env);
  const worker = new Worker(`
    const { workerData } = require("node:worker_threads");
    const state = require(workerData.module);
    for (let i = 0; i < 300; i++) state.disablePrompt(workerData.root, workerData.env);
  `, { eval: true, workerData: {
    module: require.resolve("../extensions/indexing/index-state.cjs"), root, env,
  } });
  const completed = once(worker, "exit");
  for (let i = 0; i < 300; i++) {
    assert.equal(indexState.promptDisabled(root, env), true);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal((await completed)[0], 0);
  assert.equal(readdirSync(path.join(state, "preferences")).length, 1);
});

test("setup ignores relative PATH entries and launches the probed executable", async () => {
  const { root, state, env } = createWorkspace();
  const trusted = path.join(state, "bin");
  const relative = path.join(root, "relative");
  mkdirSync(trusted, { recursive: true });
  mkdirSync(relative);
  writeFileSync(path.join(trusted, "python3.13"), [
    "#!/bin/sh",
    "if [ \"$2\" = --version ]; then echo 'Python 3.13.0'; exit 0; fi",
    "printf 'trusted:%s' \"$PATH\"",
  ].join("\n"), { mode: 0o700 });
  writeFileSync(path.join(relative, "python3.13"), "#!/bin/sh\necho untrusted\nexit 1\n", { mode: 0o700 });
  let output = "";
  await indexState.runSetup(root, root, (text) => { output += text; }, {
    ...env, PATH: `relative:${trusted}`,
  });
  assert.equal(output, `trusted:${trusted}`);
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
