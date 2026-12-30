import { isUtf8 } from "node:buffer";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

type Files = ReadonlyMap<string, string | { data: Buffer; mode: number } | null>;

function checkPath(name: string) {
  if (name.includes("\\") || name.split("/").some((part) => !part || part === "." || part === ".."))
    throw new Error("Expected a relative scenario file path: " + name);
}

export function createProject(files: Files) {
  const root = mkdtempSync(join(tmpdir(), "moira-scenario-"));
  // Reuse only the exact spelling. Let the volume reject aliases at any depth.
  const directories = new Set([root]);
  function ensureDirectory(path: string) {
    if (directories.has(path)) return;
    ensureDirectory(dirname(path));
    mkdirSync(path);
    directories.add(path);
  }
  try {
    for (const [name, data] of files) {
      checkPath(name);
      const target = join(root, name);
      if (data === null) {
        ensureDirectory(target);
        continue;
      }
      ensureDirectory(dirname(target));
      writeFileSync(target, typeof data === "string" ? data : data.data, { flag: "wx" });
      if (typeof data !== "string") chmodSync(target, data.mode);
    }
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** Read only the scenario's private tree while its owner has stopped all writers. */
export function captureProject(root: string) {
  const files = new Map<string, { data: Buffer; mode: number } | null>();
  function visit(relative: string) {
    const path = join(root, relative);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      if (relative) files.set(relative, null);
      for (const entry of readdirSync(path, { encoding: "buffer" })) {
        if (!isUtf8(entry)) throw new Error("Expected a UTF-8 scenario file name");
        const name = entry.toString();
        checkPath(name);
        visit(posix.join(relative, name));
      }
    } else if (stat.isFile() && stat.nlink === 1 && relative) {
      files.set(relative, { data: readFileSync(path), mode: stat.mode & 0o777 });
    } else {
      throw new Error("Unsupported link or special file in scenario: " + relative);
    }
  }
  visit("");
  return files;
}
