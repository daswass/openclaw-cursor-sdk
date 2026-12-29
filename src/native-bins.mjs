/**
 * Repair Cursor SDK native binaries after OpenClaw plugin capture.
 *
 * Gateway capture can replace `@cursor/sdk-darwin-arm64/bin/rg` (and
 * `cursorsandbox`) with a symlink into a native-admission directory that a
 * later cleanup deletes. The SDK then spawns that absolute captured path and
 * fails with ENOENT while initializing ignore maps. Restore a real executable
 * next to the loaded package before the first SDK turn.
 */

import { createRequire } from "node:module";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_BIN_NAMES = ["rg", "cursorsandbox"];

function platformPackageName() {
  if (process.platform === "darwin" && process.arch === "arm64") {
    return "@cursor/sdk-darwin-arm64";
  }
  if (process.platform === "darwin" && process.arch === "x64") {
    return "@cursor/sdk-darwin-x64";
  }
  if (process.platform === "linux" && process.arch === "arm64") {
    return "@cursor/sdk-linux-arm64";
  }
  if (process.platform === "linux" && process.arch === "x64") {
    return "@cursor/sdk-linux-x64";
  }
  if (process.platform === "win32" && process.arch === "x64") {
    return "@cursor/sdk-win32-x64";
  }
  return undefined;
}

function isHealthyExecutable(filePath) {
  if (!filePath) {
    return false;
  }
  try {
    const resolved = realpathSync(filePath);
    accessSync(resolved, constants.X_OK);
    return lstatSync(resolved).isFile();
  } catch {
    return false;
  }
}

function isPluginCapturePath(filePath) {
  return String(filePath ?? "").includes(`${path.sep}plugin-captures${path.sep}`);
}

function isLocalRealExecutable(filePath) {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink() && isHealthyExecutable(filePath);
  } catch {
    return false;
  }
}

function readOpenClawLoadPaths() {
  const configPath = path.join(homedir(), ".openclaw", "openclaw.json");
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    const loadPaths = parsed?.plugins?.load?.paths;
    return Array.isArray(loadPaths)
      ? loadPaths.filter((entry) => typeof entry === "string" && entry.trim())
      : [];
  } catch {
    return [];
  }
}

function candidateBinPaths(binName, packageName) {
  const candidates = [];
  const pushPackageBin = (root) => {
    if (!root) {
      return;
    }
    candidates.push(path.join(root, "node_modules", packageName, "bin", binName));
    candidates.push(path.join(root, packageName, "bin", binName));
  };

  pushPackageBin(PLUGIN_ROOT);
  pushPackageBin(process.cwd());
  for (const loadPath of readOpenClawLoadPaths()) {
    pushPackageBin(loadPath);
  }
  for (const modulePath of module.paths ?? []) {
    candidates.push(path.join(modulePath, packageName, "bin", binName));
  }

  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (dir) {
      candidates.push(path.join(dir, binName));
    }
  }
  if (binName === "rg") {
    candidates.push("/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg");
  }
  return candidates;
}

function findHealthySource(binName, packageName, destination) {
  for (const candidate of candidateBinPaths(binName, packageName)) {
    if (path.resolve(candidate) === path.resolve(destination)) {
      continue;
    }
    if (isHealthyExecutable(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function resolveLoadedNativeBin(packageName, binName) {
  try {
    const packageJson = require.resolve(`${packageName}/package.json`);
    return path.join(path.dirname(packageJson), "bin", binName);
  } catch {
    const fallback = path.join(PLUGIN_ROOT, "node_modules", packageName, "bin", binName);
    return existsSync(path.dirname(fallback)) ? fallback : undefined;
  }
}

function listCapturedNativeBins(packageName, binName) {
  const root = path.join(homedir(), ".openclaw", "tmp", "plugin-captures");
  const found = [];
  const visit = (dir, depth) => {
    if (depth > 16) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
        continue;
      }
      if (
        entry.name === binName &&
        full.includes(`${path.sep}${packageName}${path.sep}bin${path.sep}${binName}`)
      ) {
        found.push(full);
      }
    }
  };
  visit(root, 0);
  return found;
}

function destinationsForBin(packageName, binName) {
  const destinations = [];
  const loaded = resolveLoadedNativeBin(packageName, binName);
  if (loaded) {
    destinations.push(loaded);
  }
  for (const captured of listCapturedNativeBins(packageName, binName)) {
    if (!destinations.includes(captured)) {
      destinations.push(captured);
    }
  }
  return destinations;
}

function replaceWithCopy(destination, source) {
  mkdirSync(path.dirname(destination), { recursive: true });
  try {
    unlinkSync(destination);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
  copyFileSync(source, destination);
  chmodSync(destination, 0o755);
}

/**
 * Ensure the loaded Cursor SDK package can spawn its native helpers.
 * Safe to call repeatedly; no-ops when the current binaries are already real.
 * Never throws: a repair failure must not block plugin registration or a turn.
 */
export function repairCursorSdkNativeBins() {
  try {
    const packageName = platformPackageName();
    if (!packageName) {
      return { repaired: [], healthy: [], missing: [], skipped: NATIVE_BIN_NAMES };
    }

    const repaired = [];
    const healthy = [];
    const missing = [];

    for (const binName of NATIVE_BIN_NAMES) {
      const destinations = destinationsForBin(packageName, binName);
      if (destinations.length === 0) {
        missing.push(binName);
        continue;
      }

      let binHealthy = true;
      let binRepaired = false;
      for (const destination of destinations) {
        const captureSymlink =
          isPluginCapturePath(destination) &&
          (() => {
            try {
              return lstatSync(destination).isSymbolicLink();
            } catch {
              return true;
            }
          })();
        if (isLocalRealExecutable(destination) && !captureSymlink) {
          continue;
        }
        if (isHealthyExecutable(destination) && !captureSymlink) {
          continue;
        }
        const source =
          (isHealthyExecutable(destination) ? realpathSync(destination) : undefined) ||
          findHealthySource(binName, packageName, destination);
        if (!source) {
          binHealthy = false;
          continue;
        }
        replaceWithCopy(destination, source);
        if (isLocalRealExecutable(destination) || isHealthyExecutable(destination)) {
          binRepaired = true;
        } else {
          binHealthy = false;
        }
      }

      if (binRepaired) {
        repaired.push(binName);
      } else if (binHealthy) {
        healthy.push(binName);
      } else {
        missing.push(binName);
      }
    }

    if (repaired.length > 0) {
      console.warn(
        `[cursor-sdk] repaired native SDK binaries after plugin capture: ${repaired.join(", ")}`,
      );
    }
    if (missing.length > 0) {
      console.warn(
        `[cursor-sdk] native SDK binaries still unavailable: ${missing.join(", ")}`,
      );
    }

    return { repaired, healthy, missing };
  } catch (err) {
    console.warn(
      `[cursor-sdk] native SDK binary repair failed: ${String(err?.message ?? err)}`,
    );
    return { repaired: [], healthy: [], missing: NATIVE_BIN_NAMES };
  }
}

export function listNativeBinDirEntries(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
