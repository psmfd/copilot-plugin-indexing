const assert = require("node:assert/strict");
const Module = require("node:module");
const { mkdtempSync, mkdirSync, rmSync } = require("node:fs");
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
  return {
    prompts,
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
        showWarningMessage: async () => {},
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

  try {
    const extension = loadExtension(mock.vscode);
    await extension.checkWorkspace();
    assert.equal(mock.prompts.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prompts a trusted workspace with a missing index", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "copilot-indexing-vscode-test-"));
  const root = path.join(directory, "checkout");
  mkdirSync(path.join(root, ".git"), { recursive: true });
  const mock = fakeVscode(true, root);

  try {
    const extension = loadExtension(mock.vscode);
    await extension.checkWorkspace();
    assert.equal(mock.prompts.length, 1);
    assert.match(mock.prompts[0], /No local code index is ready/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
