const { createHash } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");

const STATE_DIRECTORY_NAME = "copilot-indexing";

function stateDirectory(env = process.env) {
  const override = env.COPILOT_INDEXING_HOME;
  if (override && !path.isAbsolute(override)) {
    throw new Error("COPILOT_INDEXING_HOME must be absolute.");
  }
  return override
    ? path.resolve(override)
    : path.join(homedir(), ".config", STATE_DIRECTORY_NAME);
}

function resolveGitRoot(start) {
  if (!start) {
    return null;
  }
  let directory = realpathSync(start);
  while (true) {
    if (existsSync(path.join(directory, ".git"))) {
      return directory;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return null;
    }
    directory = parent;
  }
}

function workspaceKey(root) {
  return createHash("sha256").update(Buffer.from(root, "utf8")).digest("hex");
}

function isProcessRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "EPERM") {
      return true;
    }
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function setupInProgress(directory) {
  const lockPath = path.join(directory, ".setup.lock");
  if (!existsSync(lockPath)) {
    return false;
  }
  try {
    const contents = readFileSync(lockPath, "utf8");
    if (!contents.trim()) {
      return false;
    }
    const lock = JSON.parse(contents);
    if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0) {
      throw new Error("lock does not contain a valid process ID");
    }
    return isProcessRunning(lock.pid);
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw new Error(`Cannot read indexing setup lock: ${error.message}`);
  }
}

function indexStatus(root, env = process.env) {
  if (!root) {
    return { status: "not-repository" };
  }
  const canonicalRoot = realpathSync(root);
  const directory = stateDirectory(env);
  if (setupInProgress(directory)) {
    return { status: "setup-in-progress", root: canonicalRoot };
  }

  const markerPath = path.join(directory, "workspaces", workspaceKey(canonicalRoot));
  const settingsPath = path.join(canonicalRoot, ".cocoindex_code", "settings.yml");
  const configPath = path.join(directory, "config.json");
  const globalSettingsPath = path.join(directory, "engine", "global_settings.yml");
  const databasePath = path.join(
    directory,
    "indexes",
    canonicalRoot.replace(/^[/\\]+/, ""),
    "target_sqlite.db",
  );
  const requiredPaths = [markerPath, settingsPath, configPath, globalSettingsPath, databasePath];
  if (!requiredPaths.every(existsSync)) {
    return { status: "missing", root: canonicalRoot };
  }

  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    const globalSettings = JSON.parse(readFileSync(globalSettingsPath, "utf8"));
    const modelPath = globalSettings.embedding?.model;
    if (
      marker.root !== canonicalRoot
      || typeof config.python !== "string"
      || !path.isAbsolute(config.python)
      || !existsSync(config.python)
      || typeof modelPath !== "string"
      || !path.isAbsolute(modelPath)
      || !existsSync(path.join(modelPath, "model.safetensors"))
    ) {
      return { status: "missing", root: canonicalRoot };
    }
  } catch (error) {
    if (error.code === "ENOENT") {
      return { status: "missing", root: canonicalRoot };
    }
    return { status: "invalid", root: canonicalRoot, reason: error.message };
  }
  return { status: "ready", root: canonicalRoot };
}

function promptDisabled(root, env = process.env) {
  const preferencePath = path.join(
    stateDirectory(env),
    "preferences",
    `${workspaceKey(path.resolve(root))}.json`,
  );
  if (!existsSync(preferencePath)) {
    return false;
  }
  try {
    const preference = JSON.parse(readFileSync(preferencePath, "utf8"));
    return preference.disabled === true;
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw new Error(`Cannot read indexing prompt preference: ${error.message}`);
  }
}

function disablePrompt(root, env = process.env) {
  const preferenceDirectory = path.join(stateDirectory(env), "preferences");
  mkdirSync(preferenceDirectory, { recursive: true, mode: 0o700 });
  const preferencePath = path.join(
    preferenceDirectory,
    `${workspaceKey(path.resolve(root))}.json`,
  );
  writeFileSync(preferencePath, JSON.stringify({ disabled: true }) + "\n", {
    mode: 0o600,
  });
}

async function handleChoice(root, choice, setup, env = process.env) {
  if (choice === "Create index") {
    await setup();
    return "created";
  }
  if (choice === "Don't ask for this checkout") {
    disablePrompt(root, env);
    return "disabled";
  }
  return "later";
}

async function findPython(env = process.env) {
  const candidates = [
    "python3.13",
    "python3.12",
    "python3.11",
    "python3",
    "python",
  ];
  for (const candidate of candidates) {
    try {
      const { stdout, stderr } = await new Promise((resolve, reject) => {
        execFile(candidate, ["--version"], { env, encoding: "utf8" }, (error, out, err) => {
          if (error) {
            reject(error);
          } else {
            resolve({ stdout: out, stderr: err });
          }
        });
      });
      const version = `${stdout}${stderr}`.match(/Python (\d+)\.(\d+)/);
      const major = version ? Number(version[1]) : 0;
      const minor = version ? Number(version[2]) : 0;
      if (major > 3 || (major === 3 && minor >= 11)) {
        return candidate;
      }
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "EACCES") {
        throw error;
      }
    }
  }
  throw new Error("Python 3.11 or newer is required to prepare the code index.");
}

function shouldOfferSetup(root, status, disabled) {
  return Boolean(root)
    && status !== "ready"
    && status !== "setup-in-progress"
    && !disabled;
}

function runSetup(root, pluginRoot, onOutput = () => {}, env = process.env) {
  return findPython(env).then((python) => new Promise((resolve, reject) => {
    const child = spawn(
      python,
      [path.join(pluginRoot, "setup.py"), "--workspace", root],
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let tail = "";
    const collect = (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-8_000);
      onOutput(text);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(tail.trim() || `Index setup exited with status ${code}.`));
      }
    });
  }));
}

module.exports = {
  disablePrompt,
  handleChoice,
  indexStatus,
  promptDisabled,
  resolveGitRoot,
  runSetup,
  shouldOfferSetup,
  workspaceKey,
};
