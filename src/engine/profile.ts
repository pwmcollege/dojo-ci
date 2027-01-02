import type { CommandResult } from "./transport.ts";

export const lastCapability = 40;

const allCapabilities = ((1n << BigInt(lastCapability + 1)) - 1n).toString(16).padStart(16, "0");
const noCapabilities = "0000000000000000";
const mismatch = "Workspace profile mismatch";

type Phase = "init" | "learner";

export function processProfile(phase: Phase) {
  const id = phase === "init" ? "0" : "1000";
  const active = phase === "init" ? allCapabilities : noCapabilities;

  return {
    Uid: id,
    Gid: id,
    CapInh: noCapabilities,
    CapPrm: active,
    CapEff: active,
    CapBnd: allCapabilities,
    CapAmb: noCapabilities,
    Seccomp: "0",
  };
}

export function dockerProfile(privileged: boolean) {
  const security = ["seccomp=unconfined"];

  if (privileged) security.push("apparmor=unconfined");

  return {
    capabilities: ["ALL"],
    security,
    sysctls: { "net.ipv4.ip_unprivileged_port_start": "1024" },
  };
}

export function profileCheck(phase: Phase) {
  const checks = Object.entries(processProfile(phase))
    .map(([field, value]) => `  expect_field ${field} ${value}`)
    .join("\n");

  return `
expect_field() {
  local observed=\${fields[$1]:-missing}

  if [[ "$observed" != "$2" ]]; then
    printf '${mismatch} (${phase}): %s expected %s, got %s\\n' "$1" "$2" "$observed" >&2
    exit 125
  fi
}

check_profile() {
  local key value
  local -A fields=()

  while read -r key value _; do
    key=\${key%:}
    [[ -n "$key" ]] || continue

    fields[$key]=$value
  done < /proc/self/status

${checks}
}

check_profile
`;
}

export function isProfileMismatch(code: number, message: string) {
  return code === 125 && message.startsWith(mismatch + " (");
}

export function profileFailure(result: CommandResult) {
  if (result.code !== 125) return;

  const error = result.stderr.toString().trim();
  if (isProfileMismatch(result.code, error)) return error;
}
