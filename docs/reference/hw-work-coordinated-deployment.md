# HW-work coordinated deployment

This runbook is for a disposable Debian-compatible Linux host and desktop profile. Merging the code does not deploy it or make the **Update** button ready for live HW-work. Do not rehearse with production credentials, jobs, profiles, or release directories.

## Prerequisites

- A ready stable desktop release and a compatible `orca-ide` Debian package for the same exact version and host architecture. Verify the archive digest against trusted release metadata. The local `0.1.0+…` daemon build can exercise the protocol, but is not a stable update candidate.
- A trusted, root-owned driver at `/usr/local/libexec/orca-hw-work-fenced-deployment`. The driver is not included. It must implement `resolve`, `prepare`, `revalidate`, `verify`, and `fenced-cutover`; pin the artifact and incumbent process; close admission; and prove that workloads affected by restart have completed or will survive. The fixture workload gate covers only jobs enrolled in that gate.
- A dedicated update account and a pinned-host-key SSH alias `orca-hw-work-update`, restricted to the [desktop adapter](../../config/scripts/release/coordinated-deployment/hw-work-desktop-adapter.py). On the bench desktop, set `ORCA_HW_WORK_UPDATE_PROGRAM` to the absolute path of the trusted [SSH wrapper](../../config/scripts/release/coordinated-deployment/hw-work-desktop-ssh.sh). Coordination applies to interactive, stable desktop installs.
- A non-root Linux orcad process with a protected, root-owned Unix socket path and matching inherited listener. Configure `ORCA_HW_RUN_SOCKET_PATH`, `ORCA_HW_RUN_SOCKET_FD`, `ORCA_HW_RUN_PUBLIC_KEY`, `ORCA_HW_RUN_POLICY_DB`, `ORCA_HW_RUN_JOURNAL_DB`, `ORCA_HW_RUN_ISSUER`, and `ORCA_HW_RUN_SUBJECT`. Use test signing credentials and an administrator-controlled policy database. The separate TCP/WebSocket listener does not prove HW-run compatibility.

## Isolated checks

From the repository root on Linux with build prerequisites installed:

```bash
export ORCA_BACKGROUND_LAUNCH=1
suite=config/scripts/release/coordinated-deployment

timeout 900 pnpm build:orcad
timeout 900 pnpm test src/main/managed-server/ src/main/updater/ "$suite/" \
  src/main/runtime/orchestration/hw-run --maxWorkers=2
python3 -I "$suite/hw-work-slot-stage-test.py"
python3 -I "$suite/hw-work-desktop-adapter-test.py"
python3 -I "$suite/hw-work-orcad-socket-fixture.py" out/orcad
python3 -I "$suite/hw-work-socket-fixture.py"
```

On the disposable host, run the following fixture as root. It puts the socket under a temporary directory in `/run` and runs the test daemon as `nobody`:

```bash
python3 -I config/scripts/release/coordinated-deployment/hw-work-hw-run-fixture.py \
  --artifact out/orcad
```

The packaged fixture expects a challenge on the correct inherited descriptor, rejection of an invalid signature, and no challenge on the wrong descriptor even though HTTP responds. The adapter fixtures use a simulated driver; they do not prove a real cutover.

## Cutover and interruption rehearsal

1. Run `hw-work-package-stage.mjs prepare` with an owner-only staging directory outside `/opt/orca-ide`, the stable version, the trusted archive digest, and the absolute path to the verified `.deb`. Pass its returned `serverSha256` to `stage-slot` with the same directory, version, and archive digest. Verify the receipt and `.orca-ide-ok` marker. Staging extracts files; it does not run package hooks or activate a release.
2. With a representative workload running on the incumbent, exercise **Update**. When the driver cannot prove preservation or completion, verify that the incumbent is unchanged and the desktop installer is held.
3. With the bench ready for a safe cutover, exercise **Update** again. Verify the pinned package, incumbent and candidate process identities, ordinary RPC, and the HW-run protocol. The desktop installer must run only after candidate verification. Check the final versions and the workload outcome.
4. Interrupt the update after server cutover but before desktop installation. Confirm recovery uses the original deployment ID, version, and digest, and that it verifies the existing worker and restart evidence before allowing the pinned desktop installer.

## Stop conditions

If the artifact, worker identity, HW-run challenge, or workload evidence cannot be verified, stop. Do not substitute HTTP readiness or bypass the guard. If the outcome is unknown, preserve the journal, driver receipt or logs, and restart fence. Do not clear the marker or retry cutover as a new deployment. The original outcome must be recovered using `verify` or escalated to the fence owner.

Keep production updates disabled until successful cutover and interruption rehearsals pass with a real driver and a stable compatible package.

## Server-only switch

[`hw-work-server-switch.mjs`](../../config/scripts/release/coordinated-deployment/hw-work-server-switch.mjs) does not use the desktop adapter or its driver contract. As root on a Debian-compatible bench, run it with `switch`, `recover`, or `rollback`, followed by the absolute JSON config path and deployment ID. The config requires `pointer` (the existing release symlink), `stageDirectory` (the owner-only directory from `prepare`), `version`, `sha256`, `serverSha256`, `authority` (an absolute executable path), and `workloads` (additional enrolled sources, or `[]`). Keep all privileged code and configuration in protected root-owned paths; never install the fixture authority as a system service.

The authority takes one action argument, reads a JSON request on stdin, and returns a JSON object on stdout:

- `observe`: report `quiescent`, `fenceId` (or `null`), and `incumbentId` (or `null` only once the worker and its affected children are confirmed stopped). A serving worker also reports `slot`, `serverSha256`, `rpcReady`, and `hwRunReady`. Bind the identity to the actual launcher and serving process, not a reusable PID, and independently verify both RPC and HW-run.
- `fence`: persist the restart and admission barrier for the given `leaseId`, then return the fresh [drain evidence](../../config/scripts/release/coordinated-deployment/hw-work-drain.mjs) for this process and every affected workload source. The barrier must survive driver and host interruption and remain closed until explicitly released, even if the advertised evidence window expires.
- `stop`, `start`, `release`: act only under that lease. Stop only the pinned worker. Start only `target` through the closed barrier; the authority must launch the exact verified package or a verified materialization of it, not a version-only lookup. Release only when `verifiedProcess` still matches the independently verified serving worker. Do not allow concurrent or delayed operations to invalidate an `observe` result.

The driver rechecks the Debian archive and server entry point before fencing, serializes changes using the release-directory lock, and stores `.orca-server-switch.json` next to the pointer. If a switch is interrupted, preserve the journal and fence. Run `recover` with the _original_ ID and unchanged configuration. It verifies an existing outcome without replaying stop or start. `rollback` is explicit and only works while that transaction's fence is held and the service is confirmed stopped; it restarts the pinned incumbent, not an arbitrary older package. If neither succeeds, escalate to the fence owner.

### Rehearse the server switch

On a disposable Debian host, set `INCUMBENT_RELEASE` to the staged `1.4.274` release directory and `INCUMBENT_ARTIFACT` to its assembled Node runtime. Set `CANDIDATE_ARTIFACT` to the Node runtime assembled from the custom `1.4.288` DEB, `CANDIDATE_DEB` to that archive, and `CANDIDATE_SHA256` to its independently recorded digest. An official DEB with the same version is not a substitute. Each artifact directory must contain `orcad-server.js` and `.runtime-node`, with the pinned Node installation under the sibling `runtimes/` directory.

With the repository dependencies installed, run from the checkout as root on the bench:

```bash
suite=config/scripts/release/coordinated-deployment
logs=$(mktemp -d)
for case in normal-1 normal-2 recover-1 recover-2; do
  timeout 900 python3 -I "$suite/hw-work-server-switch-fixture.py" \
    "$(command -v node)" "$INCUMBENT_RELEASE" "$INCUMBENT_ARTIFACT" \
    "$CANDIDATE_ARTIFACT" "$CANDIDATE_DEB" "$CANDIDATE_SHA256" \
    "$logs/$case.log" "${case%-*}" || break
done
printf 'Worker logs: %s\n' "$logs"
```

All four cases must pass. The fixture uses a disposable pointer, profile, and sockets. Expect refusal for a locked release directory, a corrupt archive, a wrong server digest, and an active enrolled job. Verify that rollback returns to `1.4.274`, and that both `normal` and `recover` end with `1.4.288` serving local RPC and HW-run. Recovery must keep the same candidate process without replaying the start.

The bench job does not prove production workload coverage. Do not wire this command into a production timer until a host authority can cover every admission and restart path, and all release writers use the same lock.
