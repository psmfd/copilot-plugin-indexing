import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { joinSession } from "@github/copilot-sdk/extension";
import indexState from "./index-state.cjs";

const engine = fileURLToPath(new URL("./engine.py", import.meta.url));
const extensionDirectory = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(extensionDirectory, "../..");

async function search(request) {
  const directory = process.env.COPILOT_INDEXING_HOME || join(homedir(), ".config", "copilot-indexing");
  if (!isAbsolute(directory)) {
    throw new Error("COPILOT_INDEXING_HOME must be absolute.");
  }
  const config = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
  if (typeof config.python !== "string" || !isAbsolute(config.python) || basename(config.python) !== "python") {
    throw new Error("Run copilot-indexing setup to configure the Python environment.");
  }
  const env = { COPILOT_INDEXING_HOME: directory };
  for (const key of ["HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"]) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }

  return new Promise((resolve, reject) => {
    const child = execFile(config.python, ["-I", engine], {
      cwd: process.cwd(),
      env,
      timeout: 35_000,
      maxBuffer: 96_000,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr.trim().slice(0, 1_000) || "CocoIndex search timed out or could not start."));
      } else {
        resolve(stdout.trim());
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

async function offerIndexSetup(session) {
  const root = indexState.resolveGitRoot(process.cwd());
  if (!root) {
    return;
  }
  const status = indexState.indexStatus(root);
  if (status.status === "invalid") {
    console.error(`Copilot indexing cannot use ${root}: ${status.reason}`);
    return;
  }
  if (!indexState.shouldOfferSetup(root, status.status, indexState.promptDisabled(root))) {
    return;
  }
  if (session.capabilities?.ui?.elicitation !== true) {
    console.error(
      `No local code index is ready for ${root}, and this Copilot host does not support setup prompts.`,
    );
    return;
  }

  const choice = await session.ui.select(
    `No local code index is ready for ${root}. Creating one may download dependencies and model files and update .gitignore.`,
    ["Create index", "Later", "Don't ask for this checkout"],
  );
  await indexState.handleChoice(root, choice, () =>
    indexState.runSetup(root, pluginRoot, (output) => process.stderr.write(output)));
}

const session = await joinSession({
  tools: [{
    name: "search_codebase",
    description: "Find relevant code or documentation by meaning in the current checkout's local CocoIndex index.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 2000, description: "What to find." },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Maximum snippets, default 5." },
        lang: { type: "string", description: "Optional language filter, such as python." },
        path: { type: "string", description: "Optional checkout-relative glob." },
      },
      required: ["query"],
    },
    handler: async (request) => {
      try {
        return await search(request);
      } catch (error) {
        const message = error.code === "ENOENT"
          ? "CocoIndex has not been configured. Run copilot-indexing setup with --workspace."
          : error.message;
        return { textResultForLlm: message, resultType: "failure" };
      }
    },
  }],
});

try {
  await offerIndexSetup(session);
} catch (error) {
  console.error(`Copilot indexing startup check failed: ${error.message}`);
}
