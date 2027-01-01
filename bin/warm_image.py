#!/usr/bin/env python3

import fcntl
import json
import os
import subprocess
import sys
from pathlib import Path
from time import monotonic

if __package__:
    from . import images
else:
    import images


def start(plan_path, batch):
    status = plan_path.with_name(f"image-{batch}.json")

    # Keep the runner's process tracking. Only the image worker inherits the
    # lock, so a crash releases the waiting step without a polling loop.
    with status.open("w") as result, status.with_suffix(".log").open("w") as log:
        fcntl.flock(result, fcntl.LOCK_EX)
        descriptor = result.fileno()
        subprocess.Popen(
            [sys.executable, "-u", __file__, str(plan_path), batch, str(descriptor)],
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=subprocess.STDOUT,
            pass_fds=(descriptor,),
        )

    with Path(os.environ["GITHUB_ENV"]).open("a") as stream:
        print(f"DOJO_CI_IMAGE={status}", file=stream)


def prepare(plan, batch):
    details = plan["details"][batch]
    image = details["image"]
    scripts = sum(map(len, details["tests"].values()))
    config = plan["config"]
    policy = config["images"]["pull-policy"]
    if config["cache"]["images"] == "off":
        policy = "always"

    workers = images.worker_count(config["scheduler"]["workers"])
    storage = config["storage"]
    result = {
        "generation": plan["generation"],
        "batch": batch,
        "image": image,
        "reserve": storage["disk-reserve-gib"],
    }

    try:
        result["metadata"] = images.ensure_image(
            image,
            pull_policy=policy,
            disk_cleanup=storage["disk-cleanup"],
            disk_reserve_gib=result["reserve"],
            metadata=plan["images"].get(image),
            workers=min(workers, scripts),
        )
    except images.ImageError as error:
        result["error"] = str(error)
        result["metadata"] = error.metadata
    except (OSError, subprocess.CalledProcessError) as error:
        result["error"] = str(error)

    return result


def prepared_image(checkpoint, image):
    location = os.getenv("DOJO_CI_IMAGE")
    if not location:
        return None

    path = Path(location)
    started = monotonic()
    with path.open() as stream:
        fcntl.flock(stream, fcntl.LOCK_SH)
        waited = round(monotonic() - started, 3)

        print(path.with_suffix(".log").read_text(errors="replace"), end="")
        try:
            result = json.load(stream)
        except ValueError as error:
            raise images.ImageError(
                f"Image preparation interrupted for {image}"
            ) from error

    if (
        not isinstance(result, dict)
        or result.get("generation") != checkpoint.generation
        or result.get("batch") != checkpoint.batch
        or result.get("image") != image
    ):
        raise images.ImageError("Prepared image differs from job assignment")

    metadata = result.get("metadata", {})
    metadata["image_wait_seconds"] = waited

    if "error" in result:
        raise images.ImageError(result["error"], metadata)

    if metadata.get("image") != image or not metadata.get("image_id"):
        raise images.ImageError(f"Missing image metadata for {image}")

    # Checkout and dependency installation may have used space during the pull.
    ready = images.exit_snapshot()
    metadata["storage"]["ready"] = ready
    images.verify_reserve(metadata, ready, result["reserve"], "during setup for")
    return metadata


if __name__ == "__main__":
    path = Path(sys.argv[1])
    batch = sys.argv[2]

    if len(sys.argv) == 3:
        start(path, batch)
    else:
        with os.fdopen(int(sys.argv[3]), "w") as stream:
            json.dump(prepare(json.loads(path.read_text()), batch), stream)
