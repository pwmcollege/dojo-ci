# Platform compatibility

dojo-ci uses the [pwn.college](https://github.com/pwncollege/pwncollege)
publisher to check what a dojo will ship. It then runs the selected
scripts in containers, either on the runner or inside a Firecracker VM.
The package check requires no publishing credentials and leaves the
hosted dojo unchanged.

| Check | What it covers |
| --- | --- |
| Package validation | Manifests, page content, image references and files |
| Runtime preflight | Process profiles and required kernel operations |
| Script execution | Initialization, readiness and script behavior |
| Reference check | Upstream workspace agent with a synthetic fixture |

[Package validation](#package-validation) |
[Workspace startup](#workspace-startup) |
[Linux capabilities](#linux-capabilities) |
[Firecracker batches](#firecracker-batches) |
[Local package check](#local-package-check)

## Package validation

The planning job checks out a fixed revision of the [upstream publisher][publisher]
and calls its package builder once for the whole dojo. The builder works
on a temporary copy so it can generate files without changing the checkout.

For a dojo with challenge files, the planner extracts the EROFS image
and compares its paths with the manifest inventory. Each test job
reconstructs the trees it needs from its own checkout and verifies them
against the plan. The package stays on the planning runner.

### Manifests and images

Keep the definitions in `dojo.yml`, or split them across `module.yml`
and `challenge.yml`. When the same field appears in both an inline entry
and its separate file, the inline value wins. The publisher accepts the
legacy dojo fields `type`, `comparator` and `password` but ignores them.

For a dojo that uses one workspace image, set `image` once in `dojo.yml`.
An individual module or challenge can override that image. The lookup
order is challenge, module, dojo, then `pwncollege/challenge-legacy`.

A challenge can ship all its files in the workspace image. If it has
no source directory, the runner skips the challenge file upload.
Local aliases share their owner's files and runtime. For an external
import with no local owner, see **Unresolved imports** in the summary.
A selected script that depends on an unresolved import cannot run.

### Generated files and variants

A file already in the checkout takes precedence over a `files` entry
in `dojo.yml`. For a missing file, the publisher writes the declared
text or downloads the content. Workers repeat this step for the files
their assignments need. The plan carries paths and declaration indexes
so that file contents and download URLs stay out of job outputs.

If the content at a URL changes between planning and execution, the
worker reports a digest mismatch before running the script. The same
check applies to the common files and the overlay for each
[variant](configuration.md#variants).

The runner omits `__pycache__` directories at any depth. A standalone
`.pyc` file remains part of the challenge tree.

## Workspace startup

Each attempt starts in a fresh `linux/amd64` container with hostname
`workspace`. The runner requests a four-CPU quota, 4 GiB of memory
and a limit of 1,024 processes.

The runner follows the [workspace entrypoint][entrypoint] when choosing
an initializer. If the image provides `/run/challenge/init`, that path
takes precedence. Otherwise, the runner links it to `/challenge/.init`
when present. A broken or non-executable image initializer fails startup
even if the challenge provides a valid `.init`.

Initialization runs as root with the image's working directory and
`PATH`. For a service that needs time to bind its port, configure a
[readiness check](configuration.md#initialization). Once startup finishes,
the runner copies the selected script to `/tmp/test` or `/tmp/solve` and
runs it as `hacker` in `/home/hacker`. The script's `PATH` starts with
`/run/challenge/bin:/run/workspace/profile/bin`.

| Variable | Value in CI |
| --- | --- |
| `PWN_CHALLENGE_REF` | Local `dojo/module/challenge` reference |
| `PWN_CHALLENGE_UUID` | Synthetic ID shared by the owner and its aliases |
| `PWN_USER_UUID` | Stable synthetic learner ID |
| `PWN_WORKSPACE_UUID` | Fresh ID for each attempt |
| `PWN_SUDO` | `false` |

The runner supplies a new test flag on standard input during setup.
The value in `/flag` follows the workspace format, with 16 random bytes
and a four-byte expiration time seven days in the future. A CI flag has
no solve credit on the site. The legacy path
`/run/dojo/sys/workspace/privileged` contains `0`.

## Linux capabilities

The runner checks `/proc/self/status` before initialization and again
before running the learner script. Both Docker transports use the same
[process profiles](../src/engine/profile.ts), based on the
[workspace daemon][daemon] and the [Linux capability range][capabilities].

| Process attribute | Initializer | Learner |
| --- | --- | --- |
| UID and GID | 0 | 1000 |
| Effective and permitted capabilities | All 41 | None |
| Bounding set | All 41 | All 41 |
| Inheritable and ambient capabilities | None | None |
| Seccomp | Unconfined | Unconfined |
| AppArmor | Unconfined | Unconfined |

Preflight and challenge containers use the same Docker settings. The
runner sets `apparmor=unconfined` on each container so `ip netns add` can
mount named network namespaces under `/run/netns`. The host's AppArmor
configuration stays unchanged.

Both profiles use `net.ipv4.ip_unprivileged_port_start=1024`. With legacy
`privileged: true` metadata, preflight also checks `pivot_root` in a private
mount namespace, using the image's `pivot_root` command or Python 3 when
the command is absent.

A profile mismatch during [preflight](configuration.md#runtime-preflight)
can trigger a VM in `auto` mode. If the mismatch first appears during an
attempt, the runner records an infrastructure failure with the expected
and observed values and skips further attempts of that case.

## Firecracker batches

A Firecracker batch uses the platform kernel, an Ubuntu guest and a
Docker daemon inside the VM. The host still schedules the scripts and
records the results. Use `runtime.engine: firecracker` to select this
path explicitly, or leave `auto` in place for [host fallback](architecture.md#runtime-selection).

The host needs x86-64 Linux, a local Docker daemon with BuildKit, access
to `/dev/kvm` and at least 5 GiB of memory. The first build uses
`nixos/nix:latest` to build the [kernel and runtime][runtime] for the
platform revision below. BuildKit can reuse those layers on later runs.
To supply prebuilt binaries, point `DOJO_CI_FIRECRACKER_DIR` at a
directory containing an executable `firecracker` and the kernel `vmlinux`.

Before boot, the host verifies the prepared image ID and exports the
image to a read-only disk. The guest imports it once and repeats preflight.
Workers communicate with the guest Docker daemon over vsock. The VM has
no external network interface, and registry credentials stay on the host.

All scripts in the batch share the VM. Each attempt still gets a new
container. At the end of the batch the runner removes the VM, scratch
disk, image archive and temporary runner image tag.

## Workspace tabs

By default, a workspace includes Terminal, Code and Desktop. An explicit
`interfaces` list in a dojo, module or challenge manifest replaces the
inherited list, so include each [workspace service][interfaces] you want
to keep. Each entry needs one service or one port.

```yaml
interfaces:
  - name: Challenge
    port: 80
  - service: terminal
  - service: code
  - service: desktop
```

In this example, the application opens on port 80 and the other tabs
remain available. SSH uses the workspace gateway. A name-only SSH entry
in a legacy manifest fails validation.

Declaring a tab does not start the application. Use a script to check
its behavior and `ready-port` to wait for a specific listener. To verify
service activation, the workspace proxy or persistent home directories,
use the [upstream workspace suite][workspace] on a prepared node.

## Local package check

Use Node.js 26 and install the [CLI dependencies](local.md#getting-started)
first. From the dojo-ci checkout on Ubuntu, prepare the same publisher
revision as the reusable workflow in a separate directory.

```bash
sudo apt-get update
sudo apt-get install -y erofs-utils skopeo xz-utils zstd

git clone https://github.com/pwncollege/pwncollege.git ../pwncollege
git -C ../pwncollege checkout 27b6c28ec226b7ddef9df02a70657144a469e8e8
npm ci --prefix ../pwncollege/site --ignore-scripts
npm --prefix ../pwncollege/site run prepare:theme

./bin/test.sh ../my-dojo --platform ../pwncollege --package
```

The build can contact registries and download declared files. Add
`--results DIR` to write sizes and hashes to `DIR/build.json`.
For a [matrix preview](local.md#preview-the-matrix) with resolved
images and generated files, replace `--package` with `--plan-only`.

## Firecracker reference check

The optional reference check boots the upstream workspace entrypoint
and agent with a synthetic fixture. It uses a BusyBox root filesystem
and a minimal Nix profile. Run it on x86-64 Linux with KVM, Nix, Node.js
26, a C compiler, Linux headers, OpenSSL and e2fsprogs.

```bash
npm run test:firecracker -- --preflight
npm run test:firecracker -- ../pwncollege
```

The probe boots twice for each initialization path, with a new root disk
and home directory on each boot. It compares the initializer and learner
profiles with the values used by the Docker runner and reports whether
the guest exposes KVM and TUN devices.

[publisher]: https://github.com/pwncollege/pwncollege/blob/27b6c28ec226b7ddef9df02a70657144a469e8e8/site/scripts/dojo-artifact.ts
[entrypoint]: https://github.com/pwncollege/pwncollege/blob/27b6c28ec226b7ddef9df02a70657144a469e8e8/workspace/runtime/agent/cmd/workspace-entrypoint/main.go
[daemon]: https://github.com/pwncollege/pwncollege/blob/27b6c28ec226b7ddef9df02a70657144a469e8e8/workspace/platform/daemon/internal/workspaces.go
[capabilities]: https://github.com/torvalds/linux/blob/v6.18/include/uapi/linux/capability.h
[interfaces]: https://github.com/pwncollege/pwncollege/blob/27b6c28ec226b7ddef9df02a70657144a469e8e8/docs/interfaces.md
[workspace]: https://github.com/pwncollege/pwncollege/blob/27b6c28ec226b7ddef9df02a70657144a469e8e8/workspace/README.md
[runtime]: ../src/engine/firecracker/guest/runtime.nix
