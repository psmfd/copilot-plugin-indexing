const vscode = require("vscode");
const path = require("node:path");
const indexState = require("./extensions/indexing/index-state.cjs");

const pluginRoot = __dirname;
const output = vscode.window.createOutputChannel("Copilot Indexing");
const pendingRoots = new Set();

function workspaceRoots() {
  const folders = vscode.workspace.workspaceFolders || [];
  return [...new Set(folders
    .map((folder) => indexState.resolveGitRoot(folder.uri.fsPath))
    .filter(Boolean))];
}

async function selectRoot(roots) {
  if (roots.length === 0) {
    return null;
  }
  if (roots.length === 1) {
    return roots[0];
  }
  const selected = await vscode.window.showQuickPick(
    roots.map((root) => ({
      label: path.basename(root),
      description: root,
      root,
    })),
    { placeHolder: "Choose the checkout to prepare a local code index" },
  );
  return selected?.root || null;
}

async function runSetup(root) {
  output.show(true);
  output.appendLine(`Preparing index for ${root}`);
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Preparing local code index for ${path.basename(root)}`,
      cancellable: false,
    },
    async () => {
      try {
        await indexState.runSetup(root, pluginRoot, (text) => output.append(text));
        output.appendLine(`Index ready for ${root}`);
        await vscode.window.showInformationMessage(
          `Local code index ready for ${path.basename(root)}.`,
        );
      } catch (error) {
        output.appendLine(`Setup failed: ${error.message}`);
        await vscode.window.showErrorMessage(
          `Could not prepare the code index: ${error.message}`,
        );
      }
    },
  );
}

async function offerSetup(root) {
  if (!vscode.workspace.isTrusted || pendingRoots.has(root)) {
    return;
  }
  pendingRoots.add(root);
  try {
    const status = indexState.indexStatus(root);
    if (status.status === "invalid") {
      await vscode.window.showErrorMessage(`Copilot Indexing cannot use ${root}: ${status.reason}`);
      return;
    }
    if (!indexState.shouldOfferSetup(root, status.status, indexState.promptDisabled(root))) {
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      `No local code index is ready for ${root}. First setup may download dependencies and model files and update .gitignore.`,
      "Create index",
      "Later",
      "Don't ask for this checkout",
    );
    await indexState.handleChoice(root, choice, () => runSetup(root));
  } catch (error) {
    output.appendLine(`Startup check failed for ${root}: ${error.message}`);
    await vscode.window.showErrorMessage(
      `Copilot Indexing could not check this checkout: ${error.message}`,
    );
  } finally {
    pendingRoots.delete(root);
  }
}

async function checkWorkspace() {
  if (!vscode.workspace.isTrusted) {
    return;
  }
  try {
    const roots = [];
    for (const root of workspaceRoots()) {
      const status = indexState.indexStatus(root);
      if (status.status === "invalid") {
        await vscode.window.showErrorMessage(`Copilot Indexing cannot use ${root}: ${status.reason}`);
      } else if (indexState.shouldOfferSetup(root, status.status, indexState.promptDisabled(root))) {
        roots.push(root);
      }
    }
    const root = await selectRoot(roots);
    if (root) {
      await offerSetup(root);
    }
  } catch (error) {
    output.appendLine(`Workspace check failed: ${error.message}`);
    await vscode.window.showErrorMessage(
      `Copilot Indexing could not check this workspace: ${error.message}`,
    );
  }
}

async function setupCommand() {
  try {
    if (!vscode.workspace.isTrusted) {
      await vscode.window.showWarningMessage("Trust this workspace before preparing its code index.");
      return;
    }
    const roots = workspaceRoots();
    if (roots.length === 0) {
      await vscode.window.showWarningMessage("Open a Git checkout to prepare a code index.");
      return;
    }
    const root = await selectRoot(roots);
    if (!root) {
      return;
    }
    const confirmed = await vscode.window.showWarningMessage(
      `Create or refresh the local code index for ${root}?`,
      { modal: true },
      "Create index",
    );
    if (confirmed === "Create index") {
      await runSetup(root);
    }
  } catch (error) {
    output.appendLine(`Setup command failed: ${error.message}`);
    await vscode.window.showErrorMessage(
      `Copilot Indexing could not prepare this checkout: ${error.message}`,
    );
  }
}

function activate(context) {
  context.subscriptions.push(output);
  context.subscriptions.push(
    vscode.commands.registerCommand("copilot-indexing.setup", setupCommand),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void checkWorkspace()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void checkWorkspace()),
  );
  void checkWorkspace();
}

module.exports = { activate, checkWorkspace, setupCommand };
