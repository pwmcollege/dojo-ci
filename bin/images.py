import json
import os
import shutil
import subprocess
import sys
from pathlib import Path


class ImageTooLarge(RuntimeError):
    pass


def docker_output(*args):
    return subprocess.check_output(
        ["docker", *args],
        text=True,
        stderr=subprocess.PIPE,
    ).strip()


def manifest(image):
    return json.loads(docker_output("manifest", "inspect", image))


def download_size(image):
    data = manifest(image)

    if "manifests" in data:
        candidates = [
            entry
            for entry in data["manifests"]
            if entry.get("platform", {}).get("os") == "linux"
            and entry["platform"].get("architecture") == "amd64"
        ]

        if not candidates:
            raise ValueError("No linux/amd64 manifest")

        # Strip the tag or digest, preserving a registry port.
        repository = image.split("@")[0]

        if ":" in repository.rsplit("/", 1)[-1]:
            repository = repository.rsplit(":", 1)[0]

        data = manifest(f"{repository}@{candidates[0]['digest']}")

    # Registry descriptors contain transfer sizes, usually compressed.
    sizes = {layer["digest"]: layer["size"] for layer in data["layers"]}

    return sum(sizes.values()) + data["config"]["size"]


def storage_path():
    if sys.platform != "linux":
        return None

    endpoint = os.getenv("DOCKER_HOST") or docker_output(
        "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"
    )

    if not endpoint.startswith("unix://"):
        return None

    root, drivers = docker_output(
        "info", "--format", "{{.DockerRootDir}}\n{{json .DriverStatus}}"
    ).splitlines()

    # Docker Engine's containerd store keeps image layers outside DockerRootDir.
    containerd = Path("/var/lib/containerd")

    if "io.containerd.snapshotter.v1" in drivers and containerd.is_dir():
        return containerd

    return Path(root)


def format_size(size):
    if size >= 1024**3:
        return f"{size / 1024**3:.2f} GiB"

    if size >= 1024**2:
        return f"{size / 1024**2:.2f} MiB"

    return f"{size:,} bytes"


def check_space(image):
    try:
        path = storage_path()

        if path is None:
            print("Disk estimate unavailable (non-local Docker filesystem)")
            return

        size = download_size(image)
        free = shutil.disk_usage(path).free

    except (
        OSError,
        subprocess.CalledProcessError,
        KeyError,
        TypeError,
        ValueError,
    ) as error:
        print(f"Disk estimate unavailable for {image}: {error}", file=sys.stderr)
        return

    usage = f"{format_size(size)} in registry, {format_size(free)} free on {path}"

    if size > free:
        raise ImageTooLarge(f"Insufficient space for {image} ({usage})")

    print(f"Image size: {image} ({usage})")


def ensure_image(image):
    try:
        image_id = docker_output("image", "inspect", "--format", "{{.Id}}", image)
    except subprocess.CalledProcessError:
        check_space(image)
        print(f"Pulling {image}")

        subprocess.run(
            ["docker", "pull", "--platform", "linux/amd64", "-q", image],
            check=True,
        )

        image_id = docker_output("image", "inspect", "--format", "{{.Id}}", image)

    print(f"Image: {image} {image_id}")
