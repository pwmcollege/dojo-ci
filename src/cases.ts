import type { Scope } from "./types.ts";

function escapePart(text: string) {
  return text.replaceAll("%", "%25").replaceAll("@", "%40");
}

function unescapePart(text: string) {
  return text.replaceAll("%40", "@").replaceAll("%25", "%");
}

export function caseId(scope: Scope, name: string, variant?: string) {
  if (!variant) return scope + "/" + name;
  return scope + "/" + escapePart(name) + "@" + escapePart(variant);
}

export function parseCaseId(
  id: string,
  variants: string[] = [],
): { scope: Scope; name: string; variant?: string } {
  const [scope, script] = id.split("/");
  if ((scope !== "private" && scope !== "public") || !script) {
    throw new Error("Unknown case: " + id);
  }

  const separator = script.indexOf("@");
  if (!variants.length || separator < 0) return { scope, name: script };

  const variant = unescapePart(script.slice(separator + 1));
  if (!variants.includes(variant)) throw new Error("Unknown variant: " + variant);

  return { scope, name: unescapePart(script.slice(0, separator)), variant };
}
