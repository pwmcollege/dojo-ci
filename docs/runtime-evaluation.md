# Runtime evaluation for v1.3

Keep the runner's Docker engine and the Python setup for v1.3. A separate
mount helps only when the image store uses its capacity. The Nix development
shell passed the same manifest tests and used more disk space in this trial.

## Image storage

Two disposable Linux containers used a 32 MiB `tmpfs` for the test filesystem.
One also mounted a separate 96 MiB `tmpfs` under it. Each trial wrote 1 MiB to
a Docker directory and 3 MiB to a containerd directory, then removed the test
files before changing the layout.

| Layout | Free on original filesystem | Free at mount path |
| --- | ---: | ---: |
| Shared device, all three placements | 28 MiB | 28 MiB, same device |
| Separate device, both directories on original | 28 MiB | 96 MiB |
| Separate device, only Docker moved | 29 MiB | 95 MiB |
| Separate device, both directories moved | 32 MiB | 92 MiB |

[`disk_snapshot`](../bin/images.py) matched the device IDs and available
bytes for both paths in all six trials. On a shared device, the two readings
describe the same 28 MiB. Adding them would double the available capacity.
On separate devices, moving only the Docker directory left the 3 MiB
containerd write on the original filesystem.

The test used ordinary files in temporary directories. It left the engine
configuration intact and measured filesystem accounting only. Check the
active image store on each runner before considering a dedicated mount.

## Python and Nix

Both environments passed all four [manifest tests](../test/test_manifest.py)
on every run. The source came from `git archive v1.2.0` at `1d6500a` so
both environments saw identical inputs throughout development.

| Environment | Fresh setup | Warm setup | Disk growth after first setup |
| --- | ---: | ---: | ---: |
| Python with pip | 3.33 s | 0.38 s | 30.4 MiB |
| Nix development shell | 4.47 s | 0.50 s | 648.3 MiB |

Each row reports medians from three fresh Linux arm64 containers on Docker
Desktop and three additional runs per container, giving nine warm samples.
Timing starts before dependency resolution and ends when the environment
is ready. It excludes base image pulls, container startup and test execution.
Disk growth covers `/usr/local` or `/nix` plus `/root/.cache`, measured by
`du -sk` before setup and after the first test run.

| Resolver | Python | PyYAML | Pydantic | itsdangerous |
| --- | --- | --- | --- | --- |
| pip 26.3 | 3.15.3 | 6.0.5 | 2.14.4 | 2.2.0 |
| Nix 2.36.1, nixpkgs `ff8c1669a92f` | 3.14.10 | 6.0.4 | 2.13.4 | 2.2.0 |

The Python image included Python. The Nix image included Nix and its
nixpkgs snapshot, and the shell fetched Python along with the packages.
These measurements compare those two starting points. Hosted runner timing,
challenge execution and the cost of installing Nix on a runner remain
outside the experiment.

### Reproducing the comparison

Use the baseline checkout as the working directory in each container.
The image references used for these measurements were

- `python@sha256:0f67aa500f18586fe4e9bb124c4431661e28e5254fddab76027fc8b8fc751b8a`
- `nixos/nix@sha256:c6d705b3a31501522d4492c4c136d785618a593ea0f30a6be1cbf3e5d8e0fc90`

In the Python container, install the dependencies and run the manifest suite.

```bash
python -m pip install --quiet --upgrade --disable-pip-version-check -r requirements.txt

python -B -m unittest discover -s test -p test_manifest.py -v
```

In the Nix container, save this expression as `/tmp/dev.nix`.

```nix
let
  pkgs = import <nixpkgs> {};
  python = pkgs.python3.withPackages (p: [
    p.pyyaml
    p.itsdangerous
    p.pydantic
  ]);
in
pkgs.mkShellNoCC { packages = [ python ]; }
```

Run the same suite inside the shell.

```bash
nix-shell --pure /tmp/dev.nix \
  --run 'python -B -m unittest discover -s test -p test_manifest.py -v'
```

Repeat the setup and test commands three times in each existing container
for warm measurements. The pip requirements allow newer releases, so the
resolved versions can change between experiments.
