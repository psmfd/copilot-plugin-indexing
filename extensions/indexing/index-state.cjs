const { createHash, randomBytes } = require("node:crypto");
const { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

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
  const home = realpathSync(homedir());
  while (true) {
    if (directory !== home && existsSync(path.join(directory, ".git"))) {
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

function validRecordedPython(python) {
  return typeof python === "string"
    && path.isAbsolute(python)
    && path.basename(python) === "python"
    && Boolean(statSync(python, { throwIfNoEntry: false })?.isFile());
}

function setupStatus(directory, env) {
  const lockPath = path.join(directory, ".setup.lock");
  if (!existsSync(lockPath) && !existsSync(path.join(directory, ".setup.pending"))) {
    return "idle";
  }
  try {
    const safeEnv = setupEnvironment(env);
    let recordedPython;
    try {
      recordedPython = JSON.parse(readFileSync(path.join(directory, "config.json"), "utf8"))?.python;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
    const python = validRecordedPython(recordedPython) ? recordedPython : findPython(env);
    const output = execFileSync(python, [
      "-I", path.resolve(__dirname, "../../setup.py"), "--lock-status",
    ], { env: safeEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
    if (!["idle", "busy", "interrupted", "recovered"].includes(output)) {
      throw new Error(`unexpected lock status: ${output}`);
    }
    return output;
  } catch (error) {
    throw new Error(`Cannot check indexing setup lock: ${error.stderr?.toString().trim() || error.message}`);
  }
}

function indexStatus(root, env = process.env) {
  if (!root) {
    return { status: "not-repository" };
  }
  const canonicalRoot = realpathSync(root);
  const directory = stateDirectory(env);
  const setup = setupStatus(directory, env);
  if (setup === "busy") {
    return { status: "setup-in-progress", root: canonicalRoot };
  }
  if (setup === "interrupted") {
    return {
      status: "invalid",
      root: canonicalRoot,
      reason: `A previous setup may still have active workers or daemon work. Investigate before recovering ${path.join(directory, ".setup.pending")}.`,
    };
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
      || !validRecordedPython(config.python)
      || typeof modelPath !== "string"
      || !path.isAbsolute(modelPath)
      || !existsSync(path.join(modelPath, "model.safetensors"))
    ) {
      return { status: "missing", root: canonicalRoot };
    }
    execFileSync(config.python, [
      "-I", path.resolve(__dirname, "../../setup.py"), "--check-ready", canonicalRoot,
    ], { env: setupEnvironment(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000 });
  } catch (error) {
    if (error.code === "ENOENT") {
      return { status: "missing", root: canonicalRoot };
    }
    return {
      status: "invalid",
      root: canonicalRoot,
      reason: error.stderr?.toString().trim() || error.message,
    };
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
  const temporaryPath = `${preferencePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify({ disabled: true }) + "\n", {
      mode: 0o600, flag: "wx",
    });
    renameSync(temporaryPath, preferencePath);
  } finally {
    try {
      unlinkSync(temporaryPath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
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

function sanitizedPath(env) {
  return (env.PATH ?? "/usr/bin:/bin").split(path.delimiter)
    .filter((entry) => entry && path.isAbsolute(entry)).join(path.delimiter);
}

function setupEnvironment(env) {
  // An empty PATH would search the current directory; use a non-directory instead.
  return { ...env, PATH: sanitizedPath(env) || "/dev/null" };
}

function findPython(env = process.env) {
  const safePath = sanitizedPath(env);
  if (!safePath) {
    throw new Error("PATH has no absolute directories for Python discovery.");
  }
  env = { ...env, PATH: safePath };
  const candidates = [
    "python3.13",
    "python3.12",
    "python3.11",
    "python3",
    "python",
  ];
  for (const candidate of candidates) {
    for (const directory of env.PATH.split(path.delimiter)) {
      const executable = path.join(directory, candidate);
      try {
        const stdout = execFileSync(executable, ["-I", "--version"], {
          env, encoding: "utf8", timeout: 10_000,
        });
        const version = stdout.match(/Python (\d+)\.(\d+)/);
        const major = version ? Number(version[1]) : 0;
        const minor = version ? Number(version[2]) : 0;
        if (major > 3 || (major === 3 && minor >= 11)) {
          return executable;
        }
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "EACCES") {
          throw error;
        }
      }
    }
  }
  throw new Error("Python 3.11 or newer is required to prepare the code index.");
}

function shouldOfferSetup(root, status, disabled) {
  return Boolean(root)
    && status !== "ready"
    && status !== "setup-in-progress"
    && status !== "invalid"
    && !disabled;
}

function runSetup(root, pluginRoot, onOutput = () => {}, env = process.env) {
  return Promise.resolve().then(() => {
    const safeEnv = setupEnvironment(env);
    const python = findPython(env);
    return new Promise((resolve, reject) => {
      const child = spawn(
        python,
        ["-I", path.join(pluginRoot, "setup.py"), "--workspace", root],
        { cwd: root, env: safeEnv, stdio: ["ignore", "pipe", "pipe"] },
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
    });
  });
}

module.exports = {
  disablePrompt,
  findPython,
  handleChoice,
  indexStatus,
  promptDisabled,
  resolveGitRoot,
  runSetup,
  shouldOfferSetup,
  workspaceKey,
};
