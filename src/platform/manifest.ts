import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isNode, LineCounter, parseDocument } from "yaml";

import type { Interface } from "../types.ts";

const idPattern = /^[a-z0-9-]{1,32}$/;

interface Origin {
  dojo?: string;
  module?: string;
  challenge?: string;
}

export interface Definition {
  id?: string;
  type?: string;
  files?: { path: string }[];
  modules?: Definition[];
  resources?: Definition[];
  challenges?: Definition[];
  image?: string;
  privileged?: boolean;
  interfaces?: Interface[];
  import?: Origin;
}

function interfaceError(tab: Interface, seen: Set<unknown>) {
  if (!tab || typeof tab !== "object" || Array.isArray(tab)) return "Expected an interface mapping";

  if (Object.hasOwn(tab, "service") === Object.hasOwn(tab, "port")) {
    const hint = tab.name === "SSH" ? ". SSH uses the workspace gateway." : "";
    return "Specify exactly one interface service or port" + hint;
  }
  if (
    "service" in tab &&
    (typeof tab.service !== "string" || !/^[a-z][a-z0-9_-]*$/.test(tab.service))
  ) {
    return "Invalid interface service";
  }
  if ("port" in tab && (!Number.isInteger(tab.port) || tab.port! < 1 || tab.port! > 65535)) {
    return "Invalid interface port";
  }

  const target = tab.service ?? tab.port;

  if (seen.has(target)) return "Duplicate interface service or port";
  seen.add(target);

  if (Object.keys(tab).some((key) => !["name", "icon", "service", "port"].includes(key))) {
    return "Invalid interface field";
  }
  if (
    "name" in tab &&
    (typeof tab.name !== "string" || !tab.name.trim() || !/^[\S ]{1,32}$/u.test(tab.name))
  ) {
    return "Invalid interface name";
  }
  if (
    "icon" in tab &&
    (typeof tab.icon !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(tab.icon))
  ) {
    return "Invalid interface icon";
  }
}

function document(root: string, file: string, errors: string[], parent?: Definition): Definition {
  const lines = new LineCounter();
  const source = parseDocument(readFileSync(join(root, file), "utf8"), { lineCounter: lines });

  if (source.errors.length) {
    errors.push(...source.errors.map((error) => `${file}: ${error.message}`));
    return {};
  }

  const data: Definition = source.toJS();

  if (parent && data && typeof data === "object") {
    for (const key of [
      "image",
      "privileged",
      "interfaces",
      "resources",
      "challenges",
      "import",
    ] as const) {
      if (Object.hasOwn(parent, key)) delete data[key];
    }
  }

  function diagnostic(path: (string | number)[], message: string) {
    const node = source.getIn(path, true);
    const line = isNode(node) && node.range ? lines.linePos(node.range[0]).line : 1;
    errors.push(`${file}:${line}: ${path.join(".") || "manifest"}: ${message}`);
  }

  function check(item: Definition, path: (string | number)[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      diagnostic(path, "Expected a mapping");
      return false;
    }

    if (file === "dojo.yml" && !path.length && "id" in item) {
      if (typeof item.id !== "string" || !idPattern.test(item.id)) {
        diagnostic(["id"], "Invalid dojo ID");
      }
    }

    if ("import" in item) {
      const origin = item.import;
      if (
        !origin ||
        typeof origin !== "object" ||
        Array.isArray(origin) ||
        Object.entries(origin).some(
          ([field, value]) =>
            !["dojo", "module", "challenge"].includes(field) ||
            typeof value !== "string" ||
            !/^[a-z0-9-~]{1,128}$/.test(value),
        )
      ) {
        diagnostic([...path, "import"], "Invalid import");
      }
    }

    if ("privileged" in item && typeof item.privileged !== "boolean") {
      diagnostic([...path, "privileged"], "Expected a boolean");
    }
    if ("image" in item && (typeof item.image !== "string" || !/^\S+$/.test(item.image))) {
      diagnostic([...path, "image"], "Invalid image reference");
    }
    if ("interfaces" in item) {
      const seen = new Set<unknown>();
      if (!Array.isArray(item.interfaces)) {
        diagnostic([...path, "interfaces"], "Expected a list");
      } else {
        item.interfaces.forEach((tab, index) => {
          const error = interfaceError(tab, seen);
          if (error) diagnostic([...path, "interfaces", index], error);
        });
      }
    }

    for (const key of ["modules", "resources", "challenges"] as const) {
      if (!(key in item)) continue;
      const list = item[key];
      if (!Array.isArray(list)) {
        diagnostic([...path, key], "Expected a list");
        delete item[key];
      } else {
        item[key] = list.filter((child, index) => check(child, [...path, key, index]));
      }
    }

    return true;
  }

  return check(data, []) ? data : {};
}

function indexed(
  entries: Definition[],
  kind: "module" | "challenge",
  file: string,
  errors: string[],
) {
  const result = new Map<string, Definition>();

  for (const [index, entry] of entries.entries()) {
    const id = entry.id ?? entry.import?.[kind];

    if (typeof id !== "string" || !idPattern.test(id)) {
      errors.push(`${file}: ${kind}s.${index}.id: Invalid or missing ${kind} ID`);
    } else if (result.has(id)) {
      errors.push(`${file}: Duplicate ${kind} ID: ${id}`);
    } else {
      result.set(id, { ...entry, id });
    }
  }

  return result;
}

export function localDefinition(root: string) {
  const errors: string[] = [];
  const dojo = document(root, "dojo.yml", errors);
  const modules = indexed(dojo.modules ?? [], "module", "dojo.yml", errors);

  function merge(file: string, parent: Definition) {
    if (!existsSync(join(root, file))) return parent;

    const nested = document(root, file, errors, parent);
    return { ...nested, ...parent };
  }

  dojo.modules = [];

  for (const [id, entry] of modules) {
    const file = `${id}/module.yml`;
    const module = merge(file, entry);
    const resources = module.resources?.filter((resource) => resource.type === "challenge") ?? [];
    const challenges = indexed(
      [...resources, ...(module.challenges ?? [])],
      "challenge",
      file,
      errors,
    );

    module.resources = [];

    for (const [challenge, definition] of challenges) {
      const item = merge(`${id}/${challenge}/challenge.yml`, definition);
      module.resources.push({ ...item, type: "challenge" });
    }

    dojo.modules.push(module);
  }

  if (errors.length) throw new Error(errors.join("\n"));

  return dojo;
}
