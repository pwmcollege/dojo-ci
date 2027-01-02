import { execFileSync } from "node:child_process";
import { normalize, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { inPythonCache } from "../platform/source.ts";
import { ancestors, checkoutFor } from "./checkout.ts";
import {
  type Config,
  configPath,
  isolated,
  parseConfig,
  parseYamlConfig,
  scriptPolicy,
} from "./config.ts";
import { discoverTests } from "./discovery.ts";

function previousConfig(dojo: string, since: string) {
  if (!since) return undefined;

  const options = {
    cwd: dojo,
    encoding: "utf8",
    stdio: "pipe",
  } as const;

  try {
    const paths = execFileSync("git", ["ls-tree", "--name-only", since, "--", configPath], options);
    if (!paths) return parseConfig();

    const source = execFileSync("git", ["show", since + ":./" + configPath], options);
    return parseYamlConfig(source);
  } catch {
    return undefined;
  }
}

function runtimeSettings(config: Config) {
  return [
    config["tests-dir"],
    config.runtime.engine,
    config.runtime["require-solve"],
    config.runtime["timeout-minutes"],
    config.checkout.include,
  ];
}

function changedSettings(dojo: string, keys: string[], config: Config, since: string) {
  const old = previousConfig(dojo, since);
  if (!old || !isDeepStrictEqual(runtimeSettings(old), runtimeSettings(config))) return keys;

  if (
    isDeepStrictEqual(old.runtime, config.runtime) &&
    isDeepStrictEqual(old.modules, config.modules)
  ) {
    return [];
  }

  return keys.filter((key) => {
    if (isolated(old, key) !== isolated(config, key)) return true;

    const [module, challenge] = key.split("/");
    const before = old.modules[module]?.challenges?.[challenge]?.variants;
    const after = config.modules[module]?.challenges?.[challenge]?.variants;
    if (!isDeepStrictEqual(before, after)) return true;

    const names = discoverTests(dojo, key, config).map((test) => test.name);
    if (!names.length) names.push("test", "solve");

    return names.some(
      (name) => !isDeepStrictEqual(scriptPolicy(old, key, name), scriptPolicy(config, key, name)),
    );
  });
}

export function affected(
  dojo: string,
  keys: string[],
  changed: string[],
  config: Config,
  since = "",
): string[] {
  const paths = new Set(
    changed
      .filter(Boolean)
      .map(normalize)
      .filter((path) => !inPythonCache(path)),
  );
  if (paths.size === 0) return [];

  const checkout = checkoutFor(dojo, config);
  const hits = new Set<string>();

  for (const path of checkout.dependencies(configPath)) {
    if (!paths.has(path)) continue;
    for (const key of changedSettings(dojo, keys, config, since)) hits.add(key);
    paths.delete(configPath);
    break;
  }

  if (paths.size === 0 || hits.size === keys.length) return [...hits].sort();

  const changedPaths = new Set<string>();
  for (const path of paths) {
    for (const parent of ancestors(path)) changedPaths.add(parent);
  }

  function changedDependency(path: string) {
    for (const dependency of checkout.dependencies(path)) {
      if (changedPaths.has(dependency)) return true;
    }
    return false;
  }

  if (
    changedPaths.has(".gitmodules") ||
    changedPaths.has(".gitattributes") ||
    changedDependency("dojo.yml") ||
    config.checkout.include.some(changedDependency)
  ) {
    return [...keys].sort();
  }

  const folders = config["tests-dir"].flatMap((root) => [
    resolve(dojo, root, "public"),
    resolve(dojo, root, "private"),
  ]);

  for (const key of keys) {
    const module = key.split("/")[0];
    if (
      changedDependency(module + "/module.yml") ||
      changedDependency(key) ||
      folders.some((folder) => changedDependency(resolve(folder, key)))
    ) {
      hits.add(key);
    }
  }

  return [...hits].sort();
}
