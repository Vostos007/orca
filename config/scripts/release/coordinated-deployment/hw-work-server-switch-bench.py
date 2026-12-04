"""Isolated orcad processes and workload authority for the server switch rehearsal."""

import base64
import hashlib
import json
import os
from pathlib import Path
import pwd
import runpy
import shutil
import socket
import sqlite3
import subprocess
import time

HERE = Path(__file__).resolve().parent
FIXTURE = runpy.run_path(str(HERE / "hw-work-hw-run-fixture.py"))
ENTRY = Path("opt/Orca/resources/orcad-template/orcad-server.js")
CLI = Path("opt/Orca/resources/bin/orca-ide")
WORKLOADS = ("terminalSessions", "nativeChats", "automationRuns",
             "orchestrationWorkers", "backgroundJobs", "externalJobs")
ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "ORCA_BACKGROUND_LAUNCH": "1"}


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


class Bench:
    def __init__(self, root, incumbent, old_artifact, artifact, log):
        self.root, self.incumbent, self.log = root, incumbent, log
        self.profile = root / "profile"
        self.profile.mkdir(mode=0o700)
        user = pwd.getpwnam("nobody")
        os.chown(self.profile, user.pw_uid, user.pw_gid)
        self.identity = dict(user=user.pw_uid, group=user.pw_gid, extra_groups=[])
        self.listener = socket.socket(socket.AF_UNIX)
        self.endpoint = root / "hw-run.sock"
        self.listener.bind(str(self.endpoint))
        self.endpoint.chmod(0o660)
        self.listener.listen()
        key = root / "fixture.pem"
        key.write_bytes(b"-----BEGIN PUBLIC KEY-----\n" +
                        base64.b64encode(FIXTURE["PUBLIC_KEY"]) + b"\n-----END PUBLIC KEY-----\n")
        key.chmod(0o644)
        self.env = {
            **ENV, "HOME": str(self.profile), "TMPDIR": str(self.profile),
            "XDG_CONFIG_HOME": str(self.profile / "config"), "XDG_RUNTIME_DIR": str(self.profile),
            "ORCA_USER_DATA": str(self.profile / "orca"),
            "ORCA_USER_DATA_PATH": str(self.profile / "orca"),
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path={root}/absent-bus",
            "ORCA_HW_RUN_SOCKET_PATH": str(self.endpoint), "ORCA_HW_RUN_SOCKET_FD": "0",
            "ORCA_HW_RUN_PUBLIC_KEY": str(key), "ORCA_HW_RUN_POLICY_DB": str(root / "policy.sqlite"),
            "ORCA_HW_RUN_JOURNAL_DB": str(self.profile / "jobs.sqlite"),
            "ORCA_HW_RUN_ISSUER": "https://fixture.invalid", "ORCA_HW_RUN_SUBJECT": "fixture",
        }
        with sqlite3.connect(root / "policy.sqlite") as db:
            db.execute("CREATE TABLE fixture_only (value TEXT)")
        (root / "policy.sqlite").chmod(0o644)
        self.old_command = self.copy_runtime(old_artifact, "incumbent")
        self.command = self.copy_runtime(artifact, "candidate")
        self.pointer, self.fence = root / "current", root / "fence"
        self.pointer.symlink_to(incumbent)
        self.service = self.slot = self.job = None
        self.failure = None
        self.starts = 0

    def copy_runtime(self, artifact, label):
        runtime = "node-" + (artifact / ".runtime-node").read_text().strip()
        bundle = self.root / label / "orcad"
        shutil.copytree(artifact, bundle, symlinks=True)
        (bundle / ".version").chmod(0o644)
        node = bundle.parent / "runtimes" / runtime
        shutil.copytree(artifact.parent / "runtimes" / runtime, node, symlinks=True)
        for directory, _, _ in os.walk(bundle.parent):
            Path(directory).chmod(0o755)
        return [str(node / "bin/node"), str(bundle / "orcad-server.js")]

    def start(self, slot, expected):
        assert self.service is None and self.pointer.resolve() == slot
        command = self.old_command if slot == self.incumbent else self.command
        entry = Path(command[1])
        assert digest(entry) == digest(slot / ENTRY) == expected
        with socket.socket() as reserve:
            reserve.bind(("127.0.0.1", 0))
            port = reserve.getsockname()[1]
        self.service = subprocess.Popen(
            [*command, "--bind", "127.0.0.1", "--port", str(port), "--no-pairing", "--json"],
            cwd=self.profile, env={**self.env, "ORCA_VERSION": slot.name.split("-")[1]
                                   if slot != self.incumbent else slot.name},
            stdin=self.listener, stdout=self.log, stderr=self.log,
            start_new_session=True, **self.identity,
        )
        self.slot, self.entry = slot, entry
        self.starts += 1
        FIXTURE["wait_for_orca"](self.service, port)

    def stop(self):
        if self.service is not None:
            try:
                self.service.terminate()
                assert self.service.wait(timeout=12) == 0
            finally:
                if self.service.poll() is None:
                    os.killpg(self.service.pid, 9)
                    self.service.wait(timeout=5)
                self.service = None

    def observe(self):
        reply = {"quiescent": True, "fenceId": self.fence.read_text() if self.fence.exists() else None,
                 "incumbentId": None}
        if self.service is None:
            return reply
        assert self.service.poll() is None
        proc = Path(f"/proc/{self.service.pid}/stat")
        ticks = proc.read_text().rsplit(")", 1)[1].split()[19]
        status = json.loads(subprocess.check_output(
            [str(self.incumbent / CLI), "status", "--json"], cwd=self.profile,
            env=self.env, timeout=6, stderr=self.log, **self.identity,
        ))
        assert status["ok"] and status["result"]["runtime"]["reachable"], "Local RPC is not reachable"
        runtime = status["result"]["runtime"]
        assert runtime["state"] == "ready"
        runtime_pid = status["result"]["app"]["pid"]
        assert os.getpgid(runtime_pid) == self.service.pid
        FIXTURE["PROBE"]["verify_hw_run_listener"](self.endpoint)
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(2)
            client.connect(str(self.endpoint))
            with client.makefile("rb") as reader:
                assert len(json.loads(reader.readline())["challenge"]) == 43
                client.sendall(b'{"payload":"e30","signature":"' + b"A" * 86 + b'"}\n')
                assert json.loads(reader.readline()) == {"ok": False}
        return {**reply, "incumbentId": f"{self.service.pid}:{ticks}",
                "rpcReady": True, "hwRunReady": True, "slot": str(self.slot),
                "serverSha256": digest(self.entry), "appVersion": runtime["appVersion"]}

    def control(self, action, record):
        if action == "observe":
            return self.observe()
        lease = record["leaseId"]
        if action == "fence":
            process = self.observe()["incumbentId"]
            assert process == record["incumbent"]["incumbentId"]
            with self.fence.open("x") as fence:
                fence.write(lease)
                fence.flush()
                os.fsync(fence.fileno())
            self.sync_root()
            now = int(time.time() * 1000)
            busy = self.job is not None and self.job.poll() is None
            return {
                "deploymentId": record["id"], "leaseId": lease, "incumbentId": process,
                "observedAtMs": now, "admissionHeldUntilMs": now + 600_000,
                "workloads": [{"workload": name, "admissionClosed": True,
                               "inFlight": int(busy and name == "externalJobs")} for name in WORKLOADS],
            }
        assert self.fence.read_text() == lease
        if action == "stop":
            assert self.job is None or self.job.poll() is not None
            assert self.observe()["incumbentId"] == record["incumbent"]["incumbentId"]
            self.stop()
        elif action == "start":
            if self.failure == "before-start":
                self.failure = None
                return {"interrupt": True}
            target = record["target"]
            self.start(Path(target["slot"]), target["serverSha256"])
            if self.failure == "after-start":
                self.failure = None
                return {"interrupt": True}
        else:
            assert action == "release" and record["verifiedProcess"] == self.observe()["incumbentId"]
            self.fence.unlink()
            self.sync_root()
        return {}

    def sync_root(self):
        fd = os.open(self.root, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
