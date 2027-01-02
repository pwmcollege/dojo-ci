# Runtime comparison for v1.3

For v1.3, dojo-ci kept the runner's Docker configuration and installed
Python dependencies with pip. Two local experiments informed that choice.

- A separate mount added usable capacity only for files stored on it.
- Both Python environments passed the same manifest tests. The Nix shell
  used more disk space and took longer to set up in these containers.

The measurements cover local setup and filesystem accounting. Hosted
workflow execution fell outside the scope of these trials.

## Image storage

Both Linux containers used a 32 MiB `tmpfs`. One container also mounted
a second 96 MiB `tmpfs` beneath it. Each trial wrote 1 MiB to a Docker
directory and 3 MiB to a containerd directory. The test removed those
files between trials.

| Layout | Free on original filesystem | Free at mount path |
| --- | ---: | ---: |
| Shared device, all three placements | 28 MiB | 28 MiB, same device |
| Separate device, both directories on original | 28 MiB | 96 MiB |
| Separate device, only Docker moved | 29 MiB | 95 MiB |
| Separate device, both directories moved | 32 MiB | 92 MiB |

[`disk_snapshot`][snapshot] reported the expected device IDs and free
space in all six trials. When both paths used the same device, adding the
readings would have counted the same 28 MiB twice. With separate devices,
moving only the Docker directory freed 1 MiB on the original filesystem.
The 3 MiB containerd write still landed there.

The test wrote ordinary files and left the running Docker engine
unchanged. To estimate how much space `/mnt` adds on a particular runner,
check the device backing the active image store.

## Python and Nix

Both environments passed all four [manifest tests][tests] on every run.
Each container used the same source archive from `v1.2.0` (`1d6500a`).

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

The pip trial started with Python installed. The Nix trial started with
Nix and a nixpkgs snapshot. It fetched Python along with the dependencies.
The timing excludes the cost of installing Nix itself.

### Reproducing the comparison

Use the `v1.2.0` source tree as the working directory inside each
container. The original runs used these images.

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

[snapshot]: https://github.com/pwmcollege/dojo-ci/blob/v1.3.0/bin/images.py
[tests]: https://github.com/pwmcollege/dojo-ci/blob/v1.2.0/test/test_manifest.py
