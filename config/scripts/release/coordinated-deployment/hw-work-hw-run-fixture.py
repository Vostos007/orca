"""Compare installed packages using a disposable HW-run socket inherited as fd 0."""

import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import runpy
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time

PROBE = runpy.run_path(str(Path(__file__).with_name("hw-work-worker-probe.py")))
PUBLIC_KEY = bytes.fromhex(
    "302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
)
ACTOR = {"issuer": "https://fixture.invalid", "subject": "fixture"}
REPO_ID = "fixture-repo"
PROJECT_REF = hashlib.sha256(b"orca-repo\0" + REPO_ID.encode()).hexdigest()


def prepare_signed_fixture(root, socket_dir, key, policy, account):
    private_key = socket_dir / "private.pem"
    subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", private_key], check=True)
    subprocess.run(["openssl", "pkey", "-in", private_key, "-pubout", "-out", key], check=True)
    key.chmod(0o644)
    with sqlite3.connect(policy) as db:
        db.execute("CREATE TABLE approved_projects (repo_id TEXT, state TEXT)")
        db.execute("INSERT INTO approved_projects VALUES (?, 'active')", (REPO_ID,))
        db.execute("CREATE TABLE orchestrator_roles (issuer TEXT, subject TEXT, active INTEGER)")
        db.execute("INSERT INTO orchestrator_roles VALUES (?, ?, 1)", tuple(ACTOR.values()))
    policy.chmod(0o644)
    profile = root / "profile"
    profile.mkdir()
    (profile / "orca-data.json").write_text(json.dumps({
        "repos": [{"id": REPO_ID, "path": str(root), "displayName": "Fixture", "kind": "folder"}]
    }))
    os.chown(profile / "orca-data.json", account.pw_uid, account.pw_gid)
    os.chown(profile, account.pw_uid, account.pw_gid)
    return private_key


def verify_signed_receipt(root, endpoint, private_key, account):
    request = {
        "op": "submit", "actor": ACTOR, "jobId": "fixture_job",
        "projectRef": PROJECT_REF, "requestKey": "fixture_key", "description": "Fixture",
    }
    receipt = {"run_id": "fixture_run", "task_id": "fixture_task", "dispatch_id": "fixture_dispatch"}
    # Replay a bound receipt to exercise real signature, policy, and journal checks without launching a worker.
    fields = (
        request["jobId"], *ACTOR.values(), PROJECT_REF, request["requestKey"],
        hashlib.sha256(request["description"].encode("utf-16le")).hexdigest(), *receipt.values(),
    )
    subprocess.run(
        [sys.executable, "-I", "-c", """
import json
import sqlite3
import sys

with sqlite3.connect(sys.argv[1]) as db:
    db.execute(
        \"\"\"INSERT INTO hw_run_job_journal
           (job_id, issuer, subject, project_ref, request_key, digest, run_id, task_id, dispatch_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)\"\"\",
        json.loads(sys.argv[2]),
    )
""", str(root / "jobs.sqlite"), json.dumps(fields)],
        user=account.pw_uid, group=account.pw_gid, extra_groups=[], check=True,
    )
    valid = exchange_signed_request(endpoint, request, private_key, corrupt=False)
    assert valid == {"ok": True, "result": receipt}, valid
    denied = exchange_signed_request(endpoint, request, private_key, corrupt=True)
    assert denied == {"ok": False}, denied


def exchange_signed_request(endpoint, request, private_key, *, corrupt):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(4)
        client.connect(str(endpoint))
        with client.makefile("rb") as reader:
            challenge = base64.urlsafe_b64decode(json.loads(reader.readline())["challenge"] + "=")
            payload = json.dumps(request).encode()
            message = private_key.with_name("request.bin")
            message.write_bytes(b"orca-hw-run-v1\0" + challenge + payload)
            signature = subprocess.check_output(
                ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", private_key, "-in", message]
            )
            if corrupt:
                signature = bytes([signature[0] ^ 1]) + signature[1:]
            frame = {
                name: base64.urlsafe_b64encode(value).rstrip(b"=").decode()
                for name, value in (("payload", payload), ("signature", signature))
            }
            client.sendall(json.dumps(frame).encode() + b"\n")
            return json.loads(reader.readline())


def wait_for_orca(service, port):
    deadline = time.monotonic() + 15
    while service.poll() is None and time.monotonic() < deadline:
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=0.5)
        try:
            client.request("GET", "/fixture-not-found")
            if client.getresponse().status == 404:
                return
        except (OSError, http.client.HTTPException):
            pass
        finally:
            client.close()
        time.sleep(0.1)
    raise AssertionError(f"Orca did not become HTTP ready (launcher status: {service.poll()})")


def check(version, expected, command=None, *, fd="0", bad_key=None):
    account = pwd.getpwnam("nobody")
    cli = Path("/opt/orca-ide/releases") / version / "opt/Orca/resources/bin/orca-ide"
    with (
        tempfile.TemporaryDirectory(dir="/dev/shm", prefix="orca-hw-run-") as directory,
        tempfile.TemporaryDirectory(dir="/run", prefix="orca-fixture-") as socket_dir,
    ):
        root = Path(directory)
        # The signing key is a trust root: only a root-owned 0o644 file in a root-owned 0o755
        # directory names it, readable by the daemon UID but unmodifiable by it.
        key = Path(socket_dir) / "public.pem"
        key.write_bytes(
            b"-----BEGIN PUBLIC KEY-----\n" + base64.b64encode(PUBLIC_KEY) + b"\n-----END PUBLIC KEY-----\n"
        )
        key.chmod(0o644)
        policy = Path(socket_dir) / "policy.sqlite"
        if command:
            private_key = prepare_signed_fixture(root, Path(socket_dir), key, policy, account)
        else:
            with sqlite3.connect(policy) as db:
                db.execute("CREATE TABLE fixture_only (value TEXT)")
        if bad_key == "foreign":
            os.chown(key, account.pw_uid, account.pw_gid)
        elif bad_key == "symlink":
            actual = Path(socket_dir) / "actual.pem"
            key.replace(actual)
            key.symlink_to(actual)
        os.chown(root, account.pw_uid, account.pw_gid)
        os.chmod(socket_dir, 0o755)
        endpoint = Path(socket_dir) / "fixture.sock"
        with socket.socket() as reserve:
            reserve.bind(("127.0.0.1", 0))
            port = reserve.getsockname()[1]
        env = {
            "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": directory, "TMPDIR": directory,
            "XDG_CONFIG_HOME": str(root / "config"), "XDG_RUNTIME_DIR": directory,
            "ORCA_USER_DATA": str(root / "profile"), "ORCA_BACKGROUND_LAUNCH": "1",
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path={root}/absent-bus",
            "ORCA_HW_RUN_SOCKET_PATH": str(endpoint), "ORCA_HW_RUN_SOCKET_FD": fd,
            "ORCA_HW_RUN_PUBLIC_KEY": str(key), "ORCA_HW_RUN_POLICY_DB": str(policy),
            "ORCA_HW_RUN_JOURNAL_DB": str(root / "jobs.sqlite"),
            "ORCA_HW_RUN_ISSUER": "https://fixture.invalid", "ORCA_HW_RUN_SUBJECT": "fixture",
        }
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(endpoint))
            endpoint.chmod(0o660)
            listener.listen()
            service = subprocess.Popen(
                [*(command or [str(cli), "serve"]), "--bind", "127.0.0.1", "--port",
                 str(port), "--no-pairing", "--json"],
                cwd=root, env=env, stdin=listener, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                user=account.pw_uid, group=account.pw_gid, extra_groups=[], start_new_session=True,
            )
            try:
                wait_for_orca(service, port)
                try:
                    PROBE["verify_hw_run_listener"](endpoint)
                    challenge = True
                except (TimeoutError, PROBE["ProbeError"]):
                    challenge = False
                assert challenge == expected, (
                    f"{version}: expected challenge={expected}, got {challenge}; "
                    f"isolated journal created={(root / 'jobs.sqlite').exists()}"
                )
                if challenge and command:
                    assert (root / "jobs.sqlite").is_file()
                    verify_signed_receipt(root, endpoint, private_key, account)
            finally:
                if service.poll() is None:
                    service.terminate()
                    try:
                        service.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        os.killpg(service.pid, signal.SIGKILL)
                        service.wait(timeout=5)
                        raise
            assert service.returncode == 0, f"{version}: launcher exit {service.returncode}"
    print(f"{version}: HTTP ready; HW-run challenge={challenge}; signed receipt={bool(challenge and command)}",
          flush=True)


def copy_for_fixture(source, target, group):
    shutil.copytree(source, target, symlinks=True)
    for directory, _, files in os.walk(target):
        os.chown(directory, 0, group)
        os.chmod(directory, 0o750)
        for name in files:
            path = Path(directory) / name
            if not path.is_symlink():
                os.chown(path, 0, group)
                mode = path.stat().st_mode
                path.chmod(0o750 if mode & 0o100 else 0o640)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        for _ in range(2):
            check("1.4.274", True)
            check("1.4.285", False)
            check("1.4.286", False)
    elif len(sys.argv) == 3 and sys.argv[1] == "--artifact":
        artifact = Path(sys.argv[2]).resolve()
        digest = (artifact / ".runtime-node").read_text().strip()
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise SystemExit("Packaged orcad must name its pinned Node runtime by digest")
        runtime = "node-" + digest
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="orca-hw-run-artifact-") as directory:
            root = Path(directory)
            root.chmod(0o755)
            copied = root / "orcad"
            group = pwd.getpwnam("nobody").pw_gid
            copy_for_fixture(artifact, copied, group)
            bundled_node = root / "runtimes" / runtime
            bundled_node.parent.mkdir()
            os.chown(bundled_node.parent, 0, group)
            bundled_node.parent.chmod(0o750)
            copy_for_fixture(artifact.parent / "runtimes" / runtime, bundled_node, group)
            command = [str(bundled_node / "bin/node"), str(copied / "orcad-server.js")]
            for _ in range(2):
                check("packaged orcad", True, command)
                check("packaged orcad (wrong descriptor)", False, command, fd="1")
                check("packaged orcad (foreign-owned key)", False, command, bad_key="foreign")
                check("packaged orcad (symlinked key)", False, command, bad_key="symlink")
    else:
        raise SystemExit("usage: hw-work-hw-run-fixture.py [--artifact OUT_ORCAD]")
