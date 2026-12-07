const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, mkdirSync, realpathSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");

const extensionPath = path.resolve(__dirname, "../extension.js");

function loadExtension(vscode) {
  const originalLoad = Module._load;
  delete require.cache[extensionPath];
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") {
      return vscode;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(extensionPath);
  } finally {
    Module._load = originalLoad;
  }
}

function fakeVscode(trusted, workspaceRoot) {
  const prompts = [];
  const warnings = [];
  return {
    prompts,
    warnings,
    vscode: {
      ProgressLocation: { Notification: 1 },
      commands: { registerCommand: () => ({ dispose() {} }) },
      workspace: {
        isTrusted: trusted,
        workspaceFolders: workspaceRoot
          ? [{ uri: { fsPath: workspaceRoot } }]
          : [],
        onDidChangeWorkspaceFolders: () => ({ dispose() {} }),
        onDidGrantWorkspaceTrust: () => ({ dispose() {} }),
      },
      window: {
        createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),
        showErrorMessage: async () => {},
        showInformationMessage: async (message) => {
          prompts.push(message);
          return "Later";
        },
        showWarningMessage: async (message) => { warnings.push(message); },
        showQuickPick: async () => undefined,
        withProgress: async (_options, callback) => callback(),
      },
    },
  };
}

test("does not prompt for an untrusted workspace", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-vscode-test-"));
  const root = path.join(directory, "checkout");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  const mock = fakeVscode(false, root);
  const oldState = process.env.COPILOT_INDEXING_HOME;
  process.env.COPILOT_INDEXING_HOME = path.join(directory, "state");

  try {
    const extension = loadExtension(mock.vscode);
    await extension.checkWorkspace();
    assert.equal(mock.prompts.length, 0);
  } finally {
    if (oldState === undefined) delete process.env.COPILOT_INDEXING_HOME;
    else process.env.COPILOT_INDEXING_HOME = oldState;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prompts a trusted workspace with a missing index", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-vscode-test-"));
  const root = path.join(directory, "checkout");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  const mock = fakeVscode(true, root);
  const oldState = process.env.COPILOT_INDEXING_HOME;
  process.env.COPILOT_INDEXING_HOME = path.join(directory, "state");

  try {
    const extension = loadExtension(mock.vscode);
    await extension.checkWorkspace();
    assert.equal(mock.prompts.length, 1);
    assert.match(mock.prompts[0], /No local code index is ready/);
    assert.ok(mock.prompts[0].includes(realpathSync(root)));
  } finally {
    if (oldState === undefined) delete process.env.COPILOT_INDEXING_HOME;
    else process.env.COPILOT_INDEXING_HOME = oldState;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("manual confirmation identifies the enclosing checkout", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-vscode-test-"));
  const root = path.join(directory, "checkout");
  const nested = path.join(root, "subdirectory");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  mkdirSync(nested);
  const mock = fakeVscode(true, nested);
  try {
    const extension = loadExtension(mock.vscode);
    await extension.setupCommand();
    assert.equal(mock.warnings.length, 1);
    assert.ok(mock.warnings[0].includes(realpathSync(root)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cancelling the checkout picker does not warn about a missing checkout", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-vscode-test-"));
  const roots = [path.join(directory, "one"), path.join(directory, "two")];
  for (const root of roots) mkdirSync(path.join(root, ".git"), { recursive: true });
  const mock = fakeVscode(true, roots[0]);
  mock.vscode.workspace.workspaceFolders = roots.map((root) => ({ uri: { fsPath: root } }));
  try {
    const extension = loadExtension(mock.vscode);
    await extension.setupCommand();
    assert.deepEqual(mock.warnings, []);
    mock.vscode.workspace.workspaceFolders = [];
    await extension.setupCommand();
    assert.match(mock.warnings[0], /Open a Git checkout/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
