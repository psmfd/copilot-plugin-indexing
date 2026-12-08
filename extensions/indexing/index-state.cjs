const { createHash, randomBytes } = require("node:crypto");
const { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require("node:fs");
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

function isWithin(candidate, directory) {
  const relative = path.relative(directory, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative));
}

function venvConfiguration(venvRoot) {
  let contents;
  try {
    contents = readFileSync(path.join(venvRoot, "pyvenv.cfg"), "utf8");
  } catch {
    return null;
  }
  const values = Object.fromEntries(contents.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
    return match ? [[match[1].toLowerCase(), match[2]]] : [];
  }));
  const minor = (values.version ?? values.version_info)
    ?.match(/^3\.(\d+)(?:\.\d+(?:\.(?:alpha|beta|candidate|final)\.\d+)?)?$/);
  if (!path.isAbsolute(values.home || "") || !minor || Number(minor[1]) < 11) {
    return null;
  }
  if (values.executable && !path.isAbsolute(values.executable)) {
    return null;
  }
  if (values["base-executable"] && !path.isAbsolute(values["base-executable"])) {
    return null;
  }
  values.minor = minor[1];
  return values;
}

function matchesHomePython(home, minor, resolvedPython) {
  for (const name of [`python3.${minor}`, `python3.${minor}t`, "python3", "python"]) {
    try {
      if (realpathSync(path.join(home, name)) === resolvedPython) {
        return true;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return false;
}

function validRecordedPython(python, directory, workspace) {
  if (typeof python !== "string" || !path.isAbsolute(python) || path.basename(python) !== "python") {
    return false;
  }
  try {
    const resolvedPython = realpathSync(python);
    const binDirectory = realpathSync(path.dirname(python));
    const venvRoot = realpathSync(path.dirname(binDirectory));
    const stateRoot = realpathSync(directory);
    const resolvedWorkspace = workspace ? realpathSync(workspace) : null;
    const executable = statSync(python);
    accessSync(python, constants.X_OK);
    if (
      !executable.isFile()
      || path.basename(binDirectory) !== "bin"
      || (resolvedWorkspace && (
        isWithin(venvRoot, resolvedWorkspace)
        || isWithin(resolvedPython, resolvedWorkspace)
        || isWithin(stateRoot, resolvedWorkspace)
      ))
    ) {
      return false;
    }

    const config = venvConfiguration(venvRoot);
    if (
      !config
      || !statSync(realpathSync(config.home)).isDirectory()
      || (resolvedWorkspace && (
        isWithin(path.resolve(config.home), resolvedWorkspace)
        || isWithin(realpathSync(config.home), resolvedWorkspace)
        || (config.executable && (
          isWithin(path.resolve(config.executable), resolvedWorkspace)
          || isWithin(realpathSync(config.executable), resolvedWorkspace)
        ))
        || (config["base-executable"] && (
          isWithin(path.resolve(config["base-executable"]), resolvedWorkspace)
          || isWithin(realpathSync(config["base-executable"]), resolvedWorkspace)
        ))
      ))
      || resolveGitRoot(venvRoot)
      || resolveGitRoot(stateRoot)
    ) {
      return false;
    }
    const managedVenv = venvRoot === path.join(stateRoot, "venv");
    const ccc = path.join(binDirectory, "ccc");
    const externalCccVenv = !managedVenv
      && existsSync(ccc)
      && statSync(ccc).isFile()
      && realpathSync(ccc).startsWith(`${binDirectory}${path.sep}`);
    if (!managedVenv && !externalCccVenv) {
      return false;
    }

    if (isWithin(resolvedPython, venvRoot)) {
      return true;
    }
    if (!lstatSync(python).isSymbolicLink()) {
      return false;
    }
    if (config["base-executable"]) {
      const base = config["base-executable"];
      return realpathSync(path.dirname(base)) === realpathSync(config.home)
        && realpathSync(base) === resolvedPython;
    }
    return Boolean(config.executable)
      && statSync(realpathSync(config.executable)).isFile()
      && matchesHomePython(config.home, config.minor, resolvedPython);
  } catch {
    return false;
  }
}

function setupStatus(directory, env, workspace) {
  const lockPath = path.join(directory, ".setup.lock");
  if (!existsSync(lockPath) && !existsSync(path.join(directory, ".setup.pending"))) {
    return { status: "idle" };
  }
  try {
    const safeEnv = setupEnvironment(env, workspace);
    let recordedPython;
    try {
      recordedPython = JSON.parse(readFileSync(path.join(directory, "config.json"), "utf8"))?.python;
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
    if (!validRecordedPython(recordedPython, directory, workspace)) {
      return {
        status: "invalid",
        reason: "A setup lock or journal exists, but no trusted recorded Python interpreter is available. "
          + "Use a trusted Python 3.11+ to run setup.py --lock-status with the same indexing home; "
          + "see the README recovery instructions.",
      };
    }
    const python = recordedPython;
    safeEnv.COPILOT_INDEXING_HOME = directory;
    const output = execFileSync(python, [
      "-I", path.resolve(__dirname, "../../setup.py"), "--lock-status",
    ], { env: safeEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
    if (!["idle", "busy", "interrupted", "recovered"].includes(output)) {
      throw new Error(`unexpected lock status: ${output}`);
    }
    return { status: output };
  } catch (error) {
    return {
      status: "invalid",
      reason: `Cannot check indexing setup lock: ${error.stderr?.toString().trim() || error.message}`,
    };
  }
}

function indexStatus(root, env = process.env) {
  if (!root) {
    return { status: "not-repository" };
  }
  const canonicalRoot = realpathSync(root);
  const directory = stateDirectory(env);
  const setup = setupStatus(directory, env, canonicalRoot);
  if (setup.status === "invalid") {
    return { status: "invalid", root: canonicalRoot, reason: setup.reason };
  }
  if (setup.status === "busy") {
    return { status: "setup-in-progress", root: canonicalRoot };
  }
  if (setup.status === "interrupted") {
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
    if (marker.root !== canonicalRoot) {
      return { status: "missing", root: canonicalRoot };
    }
    if (!validRecordedPython(config.python, directory, canonicalRoot)) {
      return {
        status: "invalid",
        root: canonicalRoot,
        reason: "The recorded Python interpreter is not in a trusted virtual environment.",
      };
    }
    if (
      typeof modelPath !== "string"
      || !path.isAbsolute(modelPath)
      || !existsSync(path.join(modelPath, "model.safetensors"))
    ) {
      return { status: "missing", root: canonicalRoot };
    }
    const safeEnv = setupEnvironment(env, canonicalRoot);
    safeEnv.COPILOT_INDEXING_HOME = directory;
    execFileSync(config.python, [
      "-I", path.resolve(__dirname, "../../setup.py"), "--check-ready", canonicalRoot,
    ], { env: safeEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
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

function sanitizedPath(env, workspace) {
  return (env.PATH ?? "/usr/bin:/bin").split(path.delimiter)
    .filter((entry) => {
      if (!entry || !path.isAbsolute(entry)) {
        return false;
      }
      if (!workspace) {
        return true;
      }
      try {
        return !isWithin(realpathSync(entry), realpathSync(workspace));
      } catch {
        return false;
      }
    }).join(path.delimiter);
}

function setupEnvironment(env, workspace) {
  const keys = ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "COPILOT_INDEXING_HOME"];
  const safeEnv = Object.fromEntries(keys.filter((key) => env[key] !== undefined)
    .map((key) => [key, env[key]]));
  // An empty PATH would search the current directory; use a non-directory instead.
  safeEnv.PATH = sanitizedPath(env, workspace) || "/dev/null";
  return safeEnv;
}

function setupRunEnvironment(env, workspace) {
  const keys = [
    "HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "COPILOT_INDEXING_HOME",
    "HF_HOME", "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HTTPS_PROXY", "HTTP_PROXY",
    "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE", "PIP_INDEX_URL", "PIP_CONFIG_FILE", "PIP_EXTRA_INDEX_URL",
  ];
  return { ...setupEnvironment(env, workspace), ...Object.fromEntries(keys
    .filter((key) => env[key] !== undefined && key !== "PATH")
    .map((key) => [key, env[key]])) };
}

function findPython(env = process.env, workspace) {
  const safePath = sanitizedPath(env, workspace);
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
    for (const directory of safePath.split(path.delimiter)) {
      const executable = path.join(directory, candidate);
      try {
        const resolved = realpathSync(executable);
        if (workspace && isWithin(resolved, realpathSync(workspace))) {
          continue;
        }
        if (!statSync(resolved).isFile()) {
          continue;
        }
        accessSync(resolved, constants.X_OK);
        const stdout = execFileSync(executable, ["-I", "--version"], {
          env: setupEnvironment(env, workspace), encoding: "utf8", timeout: 10_000,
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
    const safeEnv = setupRunEnvironment(env, root);
    const python = findPython(env, root);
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
