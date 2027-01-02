import type { Interface, Placement } from "../types.ts";
import { contentHasher, indexContent } from "./content.ts";
import { localDefinition, type Definition } from "./manifest.ts";

const builtins = ["terminal", "code", "desktop"].map((service) => ({ service }));

interface Alias {
  key: string;
  interfaces?: Interface[];
}

interface Location extends Pick<
  Placement,
  "key" | "image" | "privileged" | "interfaces" | "imported"
> {
  owner?: string;
}

function indexPlacements(
  root: string,
  entries: Map<string, Location>,
  only: string[],
  dojo: string,
) {
  const indexed = new Map<string, ReturnType<typeof indexContent>>();
  const digest = contentHasher();

  for (const key of only.length ? only : entries.keys()) {
    const owner = entries.get(key)?.owner;
    if (!owner || indexed.has(owner)) continue;
    indexed.set(owner, indexContent(root, owner, digest));
  }

  return Array.from(entries.values(), ({ owner, ...placement }): Placement => {
    const content = owner ? indexed.get(owner) : undefined;
    const workspace = {
      reference: `${dojo}/${placement.key}`,
      owner: `${dojo}/${owner ?? placement.key}`,
    };

    return { ...placement, workspace, ...(content ?? { variants: [], digests: {} }) };
  });
}

export function inventory(root: string, spec: Definition, only: string[] = []) {
  const entries = new Map<string, Location>();
  const aliases = new Map<string, Alias[]>();
  const imports = new Set<string>();

  if (spec.import?.dojo) imports.add(spec.import.dojo);

  for (const module of spec.modules ?? []) {
    const moduleId = module.id ?? module.import?.module;
    const from = { ...spec.import, ...module.import };

    if (module.import) imports.add([from.dojo, from.module].filter(Boolean).join("/"));

    for (const item of module.resources ?? []) {
      if (item.type !== "challenge") continue;

      const key = `${moduleId}/${item.id}`;
      const interfaces = item.interfaces ?? module.interfaces ?? spec.interfaces;

      if (!item.import) {
        entries.set(key, {
          key,
          owner: key,
          interfaces: interfaces ?? builtins,
          image: item.image ?? module.image ?? spec.image ?? "pwncollege/challenge-legacy",
          privileged: item.privileged ?? module.privileged ?? spec.privileged ?? false,
        });
        continue;
      }

      const source = { ...from, ...item.import };
      const external = source.dojo && source.dojo !== spec.id;
      const target = [
        external ? source.dojo : undefined,
        source.module ?? moduleId,
        source.challenge,
      ]
        .filter(Boolean)
        .join("/");

      if (!external && source.challenge) {
        const placements = aliases.get(target) ?? [];
        placements.push({ key, interfaces });
        aliases.set(target, placements);
      }

      entries.set(key, {
        key,
        imported: target,
        interfaces: interfaces ?? builtins,
        image: "",
        privileged: false,
      });
    }
  }

  const resolved = [...entries.values()].filter((item) => item.owner);

  for (const owner of resolved) {
    for (const { key, interfaces } of aliases.get(owner.key) ?? []) {
      const placement = { ...owner, key, interfaces: interfaces ?? owner.interfaces };
      entries.set(key, placement);
      resolved.push(placement);
    }
  }

  const placements = indexPlacements(root, entries, only, spec.id ?? spec.import?.dojo ?? "dojo");
  for (const { imported } of placements) {
    if (imported) imports.add(imported);
  }

  return { placements, imports: [...imports] };
}

export function loadPlacements(dojo: string, only: string[] = []): Placement[] {
  return inventory(dojo, localDefinition(dojo), only).placements;
}
