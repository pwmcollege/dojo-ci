import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from time import monotonic

GIB = 1024**3


class ImageError(RuntimeError):
    def __init__(self, message, metadata=None):
        super().__init__(message)
        self.metadata = metadata or {}


class ImageTooLarge(ImageError):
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
    if size >= GIB:
        return f"{size / GIB:.2f} GiB"

    if size >= 1024**2:
        return f"{size / 1024**2:.2f} MiB"

    return f"{size:,} bytes"


def disk_snapshot(path, mount=Path("/mnt")):
    device = path.stat().st_dev
    free = shutil.disk_usage(path).free

    snapshot = {"store": str(path), "device": device, "free_bytes": free}

    # /mnt may share the image store's filesystem.
    try:
        mount_device = mount.stat().st_dev
        shared = mount_device == device
        mount_free = free if shared else shutil.disk_usage(mount).free
    except OSError:
        return snapshot

    snapshot["mnt"] = {
        "device": mount_device,
        "free_bytes": mount_free,
        "shared": shared,
    }

    return snapshot


def exit_snapshot():
    try:
        path = storage_path()

        if path is None:
            print("Disk snapshot unavailable (non-local Docker filesystem)")
            return None

        snapshot = disk_snapshot(path)
    except (OSError, subprocess.CalledProcessError, ValueError) as error:
        print(f"Disk snapshot unavailable ({error})", file=sys.stderr)
        return None

    print(
        f"Disk snapshot: {path}  Device {snapshot['device']}  "
        f"Free {format_size(snapshot['free_bytes'])}"
    )

    if mount := snapshot.get("mnt"):
        usage = (
            "Shared" if mount["shared"] else f"Free {format_size(mount['free_bytes'])}"
        )
        print(f"Disk snapshot: /mnt  Device {mount['device']}  {usage}")

    return snapshot


def estimate_size(image):
    try:
        return download_size(image)
    except (
        OSError,
        subprocess.CalledProcessError,
        AttributeError,
        KeyError,
        TypeError,
        ValueError,
    ) as error:
        print(f"Disk estimate unavailable for {image}: {error}", file=sys.stderr)
        return None


def cleanup_sdks():
    if (
        os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"
        or os.getenv("RUNNER_OS") != "Linux"
    ):
        print("SDK cleanup skipped (runner type)")
        return False

    print("Removing unused SDKs")

    subprocess.run(
        [
            "sudo",
            "rm",
            "-rf",
            "/usr/local/lib/android/sdk",
            "/usr/share/dotnet",
            "/usr/local/.ghcup",
        ],
        check=True,
    )

    return True


def check_space(image, *, pull=True, disk_cleanup="never", disk_reserve_gib=0):
    snapshot = exit_snapshot()
    reserve = round(disk_reserve_gib * GIB)
    size = 0

    if pull:
        size = estimate_size(image) if snapshot else None

    metadata = {
        "image": image,
        "image_id": None,
        "pulled": False,
        "pull_seconds": 0,
        "estimate_bytes": size,
        "reserve_bytes": reserve,
        "cleanup": False,
        "storage": {"before": snapshot},
    }

    cleanup = disk_cleanup == "always" or (
        disk_cleanup == "auto"
        and snapshot is not None
        and size is not None
        and size + reserve > snapshot["free_bytes"]
    )

    if cleanup:
        try:
            metadata["cleanup"] = cleanup_sdks()
        except (OSError, subprocess.CalledProcessError) as error:
            raise ImageError(
                f"SDK cleanup failed for {image} ({error})", metadata
            ) from error

    if metadata["cleanup"]:
        snapshot = exit_snapshot()
        metadata["storage"]["after_cleanup"] = snapshot

    if snapshot is None or size is None:
        return metadata

    free = snapshot["free_bytes"]
    transfer = f"{format_size(size)} in registry" if pull else "cached"
    usage = (
        f"{transfer}, {format_size(reserve)} reserved, "
        f"{format_size(free)} free on {snapshot['store']}"
    )

    if size + reserve > free:
        raise ImageTooLarge(f"Insufficient space for {image} ({usage})", metadata)

    if pull:
        print(f"Image size: {image} ({usage})")

    return metadata


def pull_image(image, metadata):
    print(f"Pulling {image}")
    started = monotonic()

    try:
        subprocess.run(
            ["docker", "pull", "--platform", "linux/amd64", "-q", image],
            check=True,
            stderr=subprocess.PIPE,
            text=True,
        )
        metadata["pulled"] = True
    except subprocess.CalledProcessError as error:
        reason = f"Pull failed for {image} (exit {error.returncode})"

        if error.stderr:
            print(error.stderr, file=sys.stderr)
            reason += f" · {error.stderr.splitlines()[-1]}"

        raise ImageError(reason, metadata) from error
    finally:
        metadata["pull_seconds"] = round(monotonic() - started, 3)
        metadata["storage"]["after_pull"] = exit_snapshot()


def inspect_image(image):
    return docker_output("image", "inspect", "--format", "{{.Id}}", image)


def ensure_image(
    image, *, pull_policy="missing", disk_cleanup="never", disk_reserve_gib=0
):
    image_id = None

    if pull_policy == "missing":
        try:
            image_id = inspect_image(image)
        except subprocess.CalledProcessError:
            pass

    metadata = check_space(
        image,
        pull=image_id is None,
        disk_cleanup=disk_cleanup,
        disk_reserve_gib=disk_reserve_gib,
    )

    if image_id is None:
        pull_image(image, metadata)

        try:
            image_id = inspect_image(image)
        except subprocess.CalledProcessError as error:
            raise ImageError(
                f"Image inspection failed for {image} after pull", metadata
            ) from error

    metadata["image_id"] = image_id
    print(f"Image: {image} {image_id}")

    return metadata
