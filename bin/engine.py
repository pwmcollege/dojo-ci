import os
import socket
import subprocess
import tarfile
from contextlib import ExitStack, contextmanager
from functools import partial
from io import BytesIO
from pathlib import Path
from queue import Empty, LifoQueue
from time import monotonic, sleep
from uuid import uuid4

if __package__:
    from . import flagen
    from .archive import Archives
else:
    import flagen
    from archive import Archives


GUEST = Path(__file__).with_name("guest.bash").read_text()
TIMER = Path(__file__).with_name("measure.py").read_text()
INITIALIZE = (
    GUEST
    + r"""
initialize "$1"
leaks=$(tr "\0" "\n" </proc/1/environ | grep -ci flag || true)
if [ "$leaks" != 0 ]; then
  echo "LEAK     $2  (flag in PID 1 environment)" >&3
  exit 3
fi
"""
)
RUN_SCRIPT = GUEST + '\nmeasure "$1" script "$2" "$3"'
WORKDIR = "/home/hacker"


def guest_command(program, *args):
    return ["bash", "-c", program, "bash", TIMER, *args]


def docker_host():
    endpoint = os.getenv("DOCKER_HOST")

    if not endpoint or os.getenv("DOCKER_CONTEXT"):
        endpoint = subprocess.check_output(
            [
                "docker",
                "context",
                "inspect",
                "--format",
                '{{(index .Endpoints "docker").Host}}',
            ],
            stderr=subprocess.PIPE,
            text=True,
        ).strip()

    if not endpoint.startswith("unix://"):
        raise ValueError("Docker engine requires a local Unix socket")

    return endpoint


def create_container(client, task, init_timeout, timeout):
    lifetime = "infinity"
    if init_timeout and timeout:
        lifetime = str(max(3600, init_timeout + timeout + 300))

    caps = ["SYS_PTRACE"]
    security = []

    if task.privileged:
        caps.extend(["SYS_ADMIN", "NET_ADMIN"])
        security.extend(["apparmor=unconfined", "seccomp=unconfined"])

    host = client.create_host_config(
        auto_remove=True,
        extra_hosts={
            "challenge.localhost": "127.0.0.1",
            "hacker.localhost": "127.0.0.1",
            "vm": "127.0.0.1",
        },
        sysctls={"net.ipv4.ip_unprivileged_port_start": "1024"},
        pids_limit=1024,
        nano_cpus=4_000_000_000,
        mem_limit="4g",
        cap_add=caps,
        security_opt=security,
    )

    return client.create_container(
        image=task.image,
        name=f"dojo-ci-{task.key.replace('/', '-')}-{uuid4().hex[:12]}",
        hostname=task.key.replace("/", "~"),
        user="0",
        working_dir=WORKDIR,
        platform="linux/amd64",
        entrypoint=["sh"],
        command=["-c", 'exec sleep "$1"', "sh", lifetime],
        host_config=host,
    )["Id"]


def script_archive(name, content):
    stream = BytesIO()
    info = tarfile.TarInfo(name)
    info.mode = 0o555
    info.size = len(content)

    with tarfile.open(fileobj=stream, mode="w") as archive:
        archive.addfile(info, BytesIO(content))

    return stream.getvalue()


def start_with_stdin(client, command, data):
    from docker.utils.socket import frames_iter

    # The SDK's ordinary exec_start path does not accept input.
    with ExitStack() as resources:
        stream = client.exec_start(command, socket=True)
        resources.callback(stream.close)

        # The response owns the underlying upgraded HTTP connection.
        response = getattr(stream, "_response", None)
        if response is not None:
            resources.callback(response.close)

        with socket.fromfd(
            stream.fileno(), socket.AF_UNIX, socket.SOCK_STREAM
        ) as channel:
            channel.sendall(data)
            channel.shutdown(socket.SHUT_WR)

        stdout = bytearray()
        stderr = bytearray()

        for number, payload in frames_iter(stream, tty=False):
            destination = stdout if number == 1 else stderr
            destination.extend(payload)

        return bytes(stdout), bytes(stderr)


def execute(client, container, command, *, stdin=None, **kwargs):
    spec = client.exec_create(container, command, stdin=stdin is not None, **kwargs)
    command_id = spec["Id"]

    if stdin is None:
        stdout, stderr = client.exec_start(command_id, demux=True)
    else:
        stdout, stderr = start_with_stdin(client, command_id, stdin)

    # The daemon may publish the exit code shortly after it closes the stream.
    status = client.exec_inspect(command_id)
    while status["Running"]:
        sleep(0.01)
        status = client.exec_inspect(command_id)

    if status["ExitCode"] is None:
        raise OSError("Docker did not report an exit code")

    return status["ExitCode"], stdout or b"", stderr or b""


def save_timings(env, data):
    if data and env.get("TIMING_FILE"):
        with Path(env["TIMING_FILE"]).open("ab") as stream:
            stream.write(data)


def verdict(task, test, flag, code, contents, env, output):
    contents = contents.replace(b"\0", b"")
    if test.is_solve:
        success = flag in contents
        label = "solved"
        name = "solve"
    else:
        if flag in b"".join(contents.split()):
            print(
                f"LEAK     {task.key}  (flag in {test.scope} test output)", file=output
            )
            return 3, "script"

        success = code == 0
        label = "checked"
        name = f"{test.scope} test"

    if success:
        Path(env["VERDICT_FILE"]).write_text(label + "\n")
        print(f"{label.upper():<9}{task.key}", file=output)
        return 0, ""

    print(f"FAILED   {task.key}  ({name} exit {code})", file=output)
    title = "Solve" if test.is_solve else "Test"
    print(f"{title} output (last 40 lines)", file=output)
    print(b"\n".join(contents.splitlines()[-40:]).decode(errors="replace"), file=output)

    timed_out = code == 124 and int(env["TEST_TIMEOUT"]) > 0
    return 1, "timeout" if timed_out else "script"


class Engine:
    def __init__(self, client, connect, errors, cache_archives):
        self.clients = LifoQueue()
        self.clients.put(client)
        self.connect = connect
        self.errors = errors
        self.archives = Archives(enabled=cache_archives)

    @classmethod
    def open(cls, mode, cache_archives=True):
        if mode == "cli":
            return None

        if mode not in ("auto", "docker"):
            raise ValueError(f"Unknown execution engine: {mode}")

        try:
            import docker
        except ImportError as error:
            if mode == "auto":
                return None
            raise ValueError("Docker SDK unavailable") from error

        errors = (docker.errors.DockerException, OSError)
        try:
            endpoint = docker_host()
            client = docker.APIClient(base_url=endpoint, version="auto")
        except (*errors, ValueError, subprocess.CalledProcessError) as error:
            if mode == "auto":
                return None
            raise ValueError(f"Docker engine unavailable: {error}") from error

        connect = partial(
            docker.APIClient, base_url=endpoint, version=client.api_version
        )
        return cls(client, connect, errors, cache_archives)

    @contextmanager
    def client(self):
        try:
            client = self.clients.get_nowait()
        except Empty:
            client = self.connect()

        try:
            yield client
        finally:
            self.clients.put(client)

    def discard(self, dojo, key):
        self.archives.discard(dojo, key)

    def close(self):
        self.archives.close()

        while True:
            try:
                client = self.clients.get_nowait()
            except Empty:
                return

            client.close()

    def run(self, dojo, task, test, env, output):
        try:
            with self.client() as client:
                code, reason = self.attempt(client, dojo, task, test, env, output)
        except self.errors as error:
            print(f"BOOTFAIL {task.key}  ({error})", file=output)
            code, reason = 125, "infrastructure"

        if reason and env.get("FAILURE_FILE"):
            Path(env["FAILURE_FILE"]).write_text(reason + "\n")

        return code

    def attempt(self, client, dojo, task, test, env, output):
        script = "solve" if test.is_solve else "test"
        if not test.path.is_file():
            print(
                f"NO{script.upper()}  {task.key}  (missing file: {test.path})",
                file=output,
            )
            return 1, "script"

        content = test.path.read_bytes()
        if not content.startswith(b"#!"):
            print(
                f"NO{script.upper()}  {task.key}  (missing shebang: {test.path})",
                file=output,
            )
            return 1, "script"

        payload = self.archives.get(dojo, task.key, prefix="challenge")
        flag = flagen.generate().encode()
        init_timeout = int(env["INIT_TIMEOUT"])
        timeout = int(env["TEST_TIMEOUT"])
        container = create_container(client, task, init_timeout, timeout)

        try:
            client.put_archive(container, "/", payload)
            del payload
            client.start(container)

            code, log, timings = execute(
                client,
                container,
                guest_command(INITIALIZE, task.key),
                stdin=flag + b"\n",
                environment={"INIT_TIMEOUT": str(init_timeout)},
            )
            Path(env["INIT_LOG"]).write_bytes(log)
            save_timings(env, timings)

            if code:
                reason = "init-timeout" if code == 124 and init_timeout else "init"
                return code, reason

            client.put_archive(container, "/tmp", script_archive(script, content))
            code, contents, timings = execute(
                client,
                container,
                guest_command(RUN_SCRIPT, str(timeout), f"/tmp/{script}"),
                user="1000",
                workdir=WORKDIR,
            )
            save_timings(env, timings)
            return verdict(task, test, flag, code, contents, env, output)
        finally:
            started = monotonic()
            try:
                client.remove_container(container, force=True)
            except self.errors as error:
                if getattr(error, "status_code", None) != 404:
                    print(f"Cleanup failed for {task.key}: {error}", file=output)

            save_timings(env, f"cleanup {monotonic() - started:.6f}\n".encode())
