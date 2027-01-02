import { statSync } from "node:fs";
import { basename } from "node:path";

const cache = "__pycache__";

export function includeSource(path: string, name = basename(path)) {
  if (name === ".git") return false;
  if (name !== cache) return true;

  return !statSync(path, { throwIfNoEntry: false })?.isDirectory();
}

export function inPythonCache(path: string) {
  return path.startsWith(cache + "/") || path.includes("/" + cache + "/");
}
