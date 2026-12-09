"""Root-only Linux rehearsal. Reads the incumbent release but never controls its service."""

import fcntl
import json
import os
from pathlib import Path
import runpy
import socketserver
import subprocess
import sys
import tempfile
import threading

HERE = Path(__file__).resolve().parent
BENCH = runpy.run_path(str(HERE / "hw-work-server-switch-bench.py"))
Bench, ENTRY, digest = BENCH["Bench"], BENCH["ENTRY"], BENCH["digest"]


def rehearse(root, incumbent, old_artifact, artifact, archive, expected, node, log, mode):
    bench = Bench(root, incumbent, old_artifact, artifact, log)
    authority = root / "fixture-authority"
    endpoint = root / "authority.sock"
    authority.write_text(f"""#!/usr/bin/python3 -I
import json, os, signal, socket, sys
with socket.socket(socket.AF_UNIX) as client:
    client.connect({str(endpoint)!r})
    client.sendall(json.dumps([sys.argv[1], json.load(sys.stdin)]).encode() + b'\\n')
    result = json.loads(client.makefile('rb').readline())
    if result.get('interrupt'):
        os.kill(os.getppid(), signal.SIGKILL)
    print(json.dumps(result))
""")
    authority.chmod(0o700)

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            reply = bench.control(*json.loads(self.rfile.readline()))
            self.wfile.write(json.dumps(reply).encode() + b"\n")

    stage = root / "stage"
    stage.mkdir(mode=0o700)
    stager = HERE / "hw-work-package-stage.mjs"
    receipt = json.loads(subprocess.check_output(
        [node, stager, "prepare", stage, "1.4.288", expected, archive], timeout=200,
    ))
    config = {"authority": str(authority), "pointer": str(bench.pointer), "stageDirectory": str(stage),
              "version": receipt["version"], "sha256": expected, "serverSha256": receipt["serverSha256"],
              "workloads": []}
    config_path = root / "config.json"
    config_path.write_text(json.dumps(config))
    wrong = root / "wrong.json"
    wrong.write_text(json.dumps({**config, "serverSha256": "0" * 64}))

    def run(action, transaction, error=None, path=config_path):
        result = subprocess.run([node, HERE / "hw-work-server-switch.mjs", action, path, transaction],
                                text=True, capture_output=True, timeout=240)
        if error is not None:
            assert result.returncode != 0 and error in result.stderr, result
            print(f"{transaction}: refused as expected ({error})", flush=True)
            return None
        assert result.returncode == 0, result
        record = json.loads(result.stdout)
        assert record["phase"] == "complete"
        assert not bench.fence.exists()
        print(f"{transaction}: {record['result']} ({record['verifiedProcess']})", flush=True)
        return record

    try:
        with socketserver.UnixStreamServer(str(endpoint), Handler) as server:
            endpoint.chmod(0o600)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                bench.start(incumbent, digest(incumbent / ENTRY))
                old = bench.observe()
                assert old["appVersion"] == "1.4.274"
                lock = os.open(root, os.O_DIRECTORY)
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    run("switch", "locked", "Another server switch holds")
                finally:
                    os.close(lock)
                run("switch", "wrong-server-digest", "Pinned package verification failed", wrong)
                staged_archive = Path(receipt["archive"])
                size = staged_archive.stat().st_size
                with staged_archive.open("ab") as file:
                    file.write(b"corruption fixture")
                try:
                    run("switch", "corrupt-deb", "does not match the pinned SHA-256")
                finally:
                    with staged_archive.open("r+b") as file:
                        file.truncate(size)
                assert bench.observe() == old and not bench.fence.exists()
                with subprocess.Popen(["/usr/bin/sleep", "60"], **bench.identity) as job:
                    bench.job = job
                    try:
                        run("switch", "busy", "externalJobs is not drained")
                        assert bench.fence.exists() and bench.starts == 1
                        assert run("recover", "busy")["result"] == "unchanged"
                    finally:
                        job.terminate()
                bench.failure = "before-start"
                run("switch", "rollback", "Switch did not complete")
                assert bench.fence.exists() and bench.service is None
                assert bench.pointer.resolve() != incumbent
                assert run("rollback", "rollback")["result"] == "rolled-back"
                assert bench.observe()["appVersion"] == "1.4.274" and bench.starts == 2
                if mode == "recover":
                    bench.failure = "after-start"
                    run("switch", "interrupted", "Switch did not complete")
                    assert bench.fence.exists()
                    started = bench.observe()
                    run("switch", "new-id", "Recover the pending deployment")
                    assert run("recover", "interrupted")["result"] == "switched"
                    record = run("recover", "interrupted")
                else:
                    record = run("switch", "normal")
                    started = bench.observe()
                assert started["appVersion"] == "1.4.288"
                assert started["serverSha256"] == receipt["serverSha256"]
                assert record["result"] == "switched" and record["verifiedProcess"] == started["incumbentId"]
                assert bench.starts == 3 and bench.observe()["incumbentId"] == started["incumbentId"]
                assert (bench.profile / "jobs.sqlite").is_file()
            finally:
                server.shutdown()
                thread.join()
    finally:
        bench.stop()
        bench.listener.close()


if __name__ == "__main__":
    node, incumbent, old_artifact, artifact, archive, expected, log_path, mode = sys.argv[1:]
    assert os.getuid() == 0 and mode in {"normal", "recover"}
    with tempfile.TemporaryDirectory(prefix="orca-switch-", dir="/var/lib") as directory:
        root = Path(directory)
        root.chmod(0o755)
        with Path(log_path).open("xb") as log:
            rehearse(root, Path(incumbent).resolve(), Path(old_artifact).resolve(), Path(artifact).resolve(),
                     Path(archive).resolve(), expected, node, log, mode)
