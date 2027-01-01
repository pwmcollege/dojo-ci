import json
import os
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import monotonic

if __package__:
    from . import storage
else:
    import storage


GIB = storage.GIB
PLATFORM = "linux/amd64"


class ImageError(RuntimeError):
    def __init__(self, message, metadata=None):
        super().__init__(message)
        self.metadata = metadata or {}


class ImageTooLarge(ImageError):
    pass


class UnsupportedPlatform(ValueError):
    pass


def worker_count(requested):
    if requested:
        return requested

    cores = (
        os.process_cpu_count() if hasattr(os, "process_cpu_count") else os.cpu_count()
    )

    return min(16, (cores or 4) * 4)


def docker_output(*args):
    return subprocess.check_output(
        ["docker", *args],
        text=True,
        stderr=subprocess.PIPE,
    ).strip()


def manifest(image):
    # Docker's verbose inspection of a multi-platform tag fetches every platform.
    # Buildx can select the digest first, leaving just one image to inspect.
    if "@" not in image:
        try:
            descriptor = docker_output(
                "buildx",
                "imagetools",
                "inspect",
                "--format",
                "{{json .Manifest}}",
                image,
            )
            index = json.loads(descriptor)
        except (subprocess.CalledProcessError, ValueError):
            index = {}

        if isinstance(index, dict) and "manifests" in index:
            return index

        if isinstance(index, dict) and index.get("digest"):
            image = by_digest(image, index["digest"])

    return json.loads(docker_output("manifest", "inspect", "--verbose", image))


def by_digest(image, digest):
    # Strip a tag or index digest, preserving a registry port.
    repository = image.split("@")[0]
    if ":" in repository.rsplit("/", 1)[-1]:
        repository = repository.rsplit(":", 1)[0]

    return f"{repository}@{digest}"


def runtime_reference(image, metadata):
    digest = (metadata or {}).get("digest")
    return by_digest(image, digest) if digest else image


def select_platform(entries):
    known = False
    incomplete = False

    for entry in entries:
        platform = entry.get("Descriptor", entry).get("platform", {})
        name = f"{platform.get('os')}/{platform.get('architecture')}"
        if name == PLATFORM:
            return entry

        if not platform.get("os") or not platform.get("architecture"):
            incomplete = True
        elif name != "unknown/unknown":
            known = True

    if known and not incomplete:
        raise UnsupportedPlatform(f"No {PLATFORM} manifest")

    raise ValueError("Platform metadata unavailable")


def image_manifest(image):
    data = manifest(image)
    digest = None
    if "manifests" in data:
        digest = select_platform(data["manifests"])["digest"]
        data = manifest(by_digest(image, digest))

    if isinstance(data, list):
        data = select_platform(data)

    descriptor = data.get("Descriptor", {})
    if descriptor.get("platform"):
        select_platform([descriptor])

    layers = data.get("OCIManifest") or data.get("SchemaV2Manifest") or data
    return descriptor.get("digest", digest), layers


def transfer_size(data):
    layers = {layer["digest"]: layer["size"] for layer in data["layers"]}
    sizes = [data["config"]["size"], *layers.values()]
    if any(type(size) is not int or size < 0 for size in sizes):
        raise ValueError("Invalid registry layer sizes")

    return sum(sizes)


def download_size(image):
    _, data = image_manifest(image)
    return transfer_size(data)


def inspect_registry(image):
    info = {
        "status": "unknown",
        "platform": PLATFORM,
        "digest": None,
        "estimate_bytes": None,
        "error": None,
        "warning": None,
    }

    try:
        digest, data = image_manifest(image)
        info["estimate_bytes"] = transfer_size(data)
        info["digest"] = digest
        info["status"] = "available"
    except UnsupportedPlatform as error:
        info["status"] = "unsupported"
        info["error"] = f"{image}: {error}"
    except subprocess.CalledProcessError as error:
        message = (error.stderr or "").strip().lower()
        if any(word in message for word in ("denied", "unauthorized", "forbidden")):
            info["warning"] = f"Registry access unavailable for {image}"
        elif any(
            word in message for word in ("429", "too many requests", "rate limit")
        ):
            info["warning"] = f"Registry rate limit for {image}"
        elif any(
            word in message
            for word in ("no such manifest", "manifest unknown", "manifest_unknown")
        ):
            info["status"] = "missing"
            info["error"] = f"Image manifest missing: {image}"
        else:
            info["warning"] = (
                f"Registry lookup failed for {image} (exit {error.returncode})"
            )
    except (
        OSError,
        subprocess.TimeoutExpired,
        AttributeError,
        KeyError,
        TypeError,
        ValueError,
    ) as error:
        info["warning"] = f"Registry metadata unavailable for {image} ({error})"

    return info


def inspect_images(refs):
    images = sorted(set(refs))
    with ThreadPoolExecutor(max_workers=8) as executor:
        return dict(zip(images, executor.map(inspect_registry, images)))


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
        subprocess.SubprocessError,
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


def check_space(
    image,
    *,
    pull=True,
    disk_cleanup="never",
    disk_reserve_gib=0,
    metadata=None,
    workers=1,
):
    snapshot = exit_snapshot()
    size = 0
    if pull:
        if metadata is None:
            size = estimate_size(image) if snapshot else None
        else:
            size = metadata.get("estimate_bytes")

    space = storage.estimate_space(
        snapshot, size, disk_reserve_gib, workers, metadata or {}
    )
    result = {
        "image": image,
        "reference": runtime_reference(image, metadata),
        "workers": workers,
        "image_id": None,
        "pulled": False,
        "pull_seconds": 0,
        "estimate_bytes": space.transfer,
        "estimated_disk_bytes": space.image,
        "reserve_bytes": space.reserve,
        "cleanup": False,
        "storage": {"before": snapshot},
    }
    if metadata and metadata.get("digest"):
        result["digest"] = metadata["digest"]

    pressure = snapshot is not None and space.needs_cleanup(snapshot["free_bytes"])
    if disk_cleanup == "always" or (disk_cleanup == "auto" and pressure):
        try:
            result["cleanup"] = cleanup_sdks()
        except (OSError, subprocess.CalledProcessError) as error:
            raise ImageError(
                f"SDK cleanup failed for {image} ({error})", result
            ) from error

    if result["cleanup"]:
        snapshot = exit_snapshot()
        result["storage"]["after_cleanup"] = snapshot

    if snapshot is None:
        return result

    free = snapshot["free_bytes"]
    transfer = "cached"
    if pull:
        transfer = (
            f"{format_size(size)} in registry" if size is not None else "unknown size"
        )

    usage = (
        f"{transfer}, {format_size(space.reserve)} reserved, "
        f"{format_size(free)} free on {snapshot['store']}"
    )
    if space.insufficient(free):
        raise ImageTooLarge(f"Insufficient space for {image} ({usage})", result)

    if space.image is not None:
        usage += f", {format_size(space.image)} estimated on disk"

    print(f"Image size: {image} ({usage})")
    if space.needs_cleanup(free):
        print(
            f"Estimated disk usage exceeds available space for {image}", file=sys.stderr
        )

    return result


def pull_image(image, metadata):
    print(f"Pulling {image}")
    started = monotonic()

    try:
        subprocess.run(
            ["docker", "pull", "--platform", PLATFORM, "-q", image],
            check=True,
            stderr=subprocess.PIPE,
            text=True,
        )
        metadata["pulled"] = True
    except subprocess.CalledProcessError as error:
        reason = f"Pull failed for {image} (exit {error.returncode})"

        if error.stderr:
            print(error.stderr, file=sys.stderr)
            reason += f". {error.stderr.splitlines()[-1]}"

        raise ImageError(reason, metadata) from error
    finally:
        metadata["pull_seconds"] = round(monotonic() - started, 3)
        metadata["storage"]["after_pull"] = exit_snapshot()


def inspect_image(image):
    return docker_output("image", "inspect", "--format", "{{.Id}}", image)


def verify_reserve(metadata, snapshot, reserve_gib, stage):
    if not snapshot or reserve_gib == "auto":
        return

    if metadata["reserve_bytes"] > snapshot["free_bytes"]:
        raise ImageTooLarge(
            f"Insufficient space {stage} {metadata['image']} "
            f"({format_size(metadata['reserve_bytes'])} reserved, "
            f"{format_size(snapshot['free_bytes'])} free)",
            metadata,
        )


def ensure_image(
    image,
    *,
    pull_policy="missing",
    disk_cleanup="never",
    disk_reserve_gib=0,
    metadata=None,
    workers=1,
):
    if metadata and metadata.get("error"):
        raise ImageError(metadata["error"], {"image": image})

    reference = runtime_reference(image, metadata)
    image_id = None

    if pull_policy == "missing":
        try:
            image_id = inspect_image(reference)
        except subprocess.CalledProcessError:
            pass

    result = check_space(
        image,
        pull=image_id is None,
        disk_cleanup=disk_cleanup,
        disk_reserve_gib=disk_reserve_gib,
        metadata=metadata,
        workers=workers,
    )

    if image_id is None:
        with storage.track_storage(result, pulling=True):
            pull_image(reference, result)

        snapshots = result["storage"]
        before = snapshots.get("after_cleanup", snapshots["before"])
        after = snapshots["after_pull"]
        result["disk_bytes"] = storage.used_bytes(before, after)

        verify_reserve(result, after, disk_reserve_gib, "after pulling")

        try:
            image_id = inspect_image(reference)
        except subprocess.CalledProcessError as error:
            raise ImageError(
                f"Image inspection failed for {image} after pull", result
            ) from error

    result["image_id"] = image_id
    print(f"Image: {reference} {image_id}")

    return result
