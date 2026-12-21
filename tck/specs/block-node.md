# Block Node lane specification

The candidate is a Block Node build from the caller's checkout: the `-solo-dev` image `./gradlew :app:createDockerImage`
builds, which bundles the plugins Solo's deployment uses, tagged with a semver `candidate-version` unique to the run;
a `docker save` archive holding that image; and the checkout's `charts` folder. An example reference is
`ghcr.io/hiero-ledger/hiero-block-node-solo-dev:0.48.0-tck.38712.1`.

The image must be **built with the version, not retagged**: the image installs the application under a path named
for the version it was built with, so a retagged image starts but never serves, and its liveness probe restarts it
until the run fails (design §5.4). The chart is required, not
optional: Solo's `--block-node-version` is also the chart version, and no published chart carries a per-run version.

## Topology

One consensus node writing SHA-256 blocks (Solo's default), the candidate Block Node, and Solo's default Mirror Node
importing in BLOCK mode from the candidate only, deployed by `solo one-shot falcon deploy` with
`ONE_SHOT_WITH_BLOCK_NODE=true` (one-shot has no flag for the block node yet, design §15). The candidate's
`--component-image`, `--component-image-archive` and `--block-node-chart-dir` go in the falcon `blockNode` section and
its `--block-node-version` is a top-level flag. Explorer, the Relay and the mirror pinger are off, so the kit owns the
test load. Resource limits are Solo's defaults.

With a block node, Solo turns the importer's record download off and points the importer at the Block Node, so the
P6 mirror read-back can only pass if the transaction went through the candidate (design §7.3). P7 checks that wiring
before relying on it. The same switch also turns TSS on and MinIO off, so there is no record stream to fall back on
([block-node-assumptions.md](block-node-assumptions.md)).

Probe traffic uses the probe SDK: the `@hiero-ledger/sdk` that the selected Solo release ships, resolved from Solo's own
installation. Block Node traffic is two unary gRPC calls the kit makes itself. Neither is chosen by the caller.

## Probes

| Probe | Scenario and pass condition |
| --- | --- |
| P1 | Before any cluster exists: the lane's inputs are present and no other lane's input is set; `candidate-version` is semver; the image is a tagged reference whose tag equals the version; the archive's `manifest.json` lists that image; the chart folder holds `block-node-server/Chart.yaml`; no `block-node-version` override, and no `relay-version` override (the lane deploys no Relay); Solo selection and any `companion-builds` manifest are valid. Any rejection exits 2. |
| P2 | Falcon deploy returns zero within eight minutes. Deployment and namespace are `solo-tck`. |
| P3 | The pods of release `block-node-1` are found by `app.kubernetes.io/instance=block-node-1`, the label Solo selects them with, so every replica is checked whatever image it runs: each application container of every replica, and every Ready container in the namespace running an image from the candidate's repository, runs the candidate's image with `imagePullPolicy: Never`. One running, Ready application container serves; an init container, such as the chart's `init-storage-dirs`, or one that has exited does not count. The result records each container's image ID. Every branch-built companion passes its own identity check. |
| P4 | As in every lane: no OOM kill, definitive image failure or crash loop at any time; no restart, replacement or NotReady pod from the end of the deploy to the end of the run; no candidate container's memory peak above its [ceiling](#memory-ceilings). |
| P5 | An account Solo creates and re-keys signs a 1-HBAR transfer to `0.0.2`, creates a topic and submits a unique message. Every receipt is SUCCESS. |
| P6 | Mirror REST (`http://127.0.0.1:38081`) returns the transfer by transaction ID with matching amounts and SUCCESS, and the message by topic and sequence with matching content, within 120 seconds. |
| P7 | Before P5: **Wiring** — the `mirror-1` release's values turn the importer's record download off and name exactly one block node with one endpoint, `block-node-1.solo-tck.svc.<domain>:40840`, and that service reaches only pods P3 proved run the candidate. After P6, in order: **Advance** — `BlockNodeService/serverStatus` reports a `last_available_block`, and a later call reports a larger one within 60 seconds. **Block** — Mirror REST names the block that holds the P5 transfer (its timestamp range holds the transfer's consensus timestamp), and `BlockAccessService/getBlock` for that number returns SUCCESS, within 60 seconds, with a block that holds the transfer: one of its fields hashes (SHA-384) to the transfer's Mirror Node `transaction_hash`. |
| P8 | Sustain 20 transactions per second for 120 seconds, alternating transfers and topic messages. All 2,400 receive SUCCESS receipts. Mirror REST returns the final transfer and message; P4 still holds. |

All probes are required; this lane has no report-only probes. P1 runs before deployment, P2 and P3 at deployment. The
wiring check, the account setup, then P5, P6, the rest of P7 and P8 run in that order; P4 spans them and is finalized
before cleanup. The account setup is not a probe: JUnit and the summary report it as its own `setup` case, and when it
fails P5 to P8 are reported as not reached rather than failed.

**The "blocks advance and verify" signal is the kit's proposal, pending the Block Node team's review** (design §7.3
leaves it to them). It rests on the Block Node only serving verified blocks: the recent-blocks store writes a block
only after its verification succeeds (`BlockFileRecentPlugin.handleVerification`), so a `last_available_block` that
advances is a block that verified, and `getBlock` returns only a verified block. The gRPC port has no fixed one-shot
port, so the kit forwards a local port to port 40840 of service `block-node-1`.

## Memory ceilings

P4 samples every container's CPU and memory every 15 seconds from the end of the deploy. A candidate container whose
memory peak exceeds its ceiling fails P4 with `candidate`; CPU peaks are only reported (design §8). Each ceiling is the
highest observed peak plus 25%, rounded up to a whole MiB. `tck-result.json` records the ceiling each container was
held to under `resources.ceilings`, and the summary prints its peak against it.

| Container | Observed peak | Ceiling |
| --- | --- | --- |
| `block-node-server` | 501 MiB | 627 MiB |

These ceilings are provisional: they come from 8 passing runs between 2026-12-16 and 2026-12-21, all with
BN 0.47.0 as the candidate, not from two weeks of the lane's `main` runs. They are recalibrated from the lane's
observation window and reviewed by the component team before the lane becomes a required check. Sources: temporary lane workflow runs [49823039860](https://github.com/hiero-ledger/solo/actions/runs/49823039860), [49827288638](https://github.com/hiero-ledger/solo/actions/runs/49827288638) and [49833287450](https://github.com/hiero-ledger/solo/actions/runs/49833287450); release verification dry run [50804267132](https://github.com/hiero-ledger/solo/actions/runs/50804267132) (Solo 0.102.0, 0.101.0 and 0.100.0); nightly [50806607871](https://github.com/hiero-ledger/solo/actions/runs/50806607871) (default and newest companions).

## Attribution

The reason routes triage; every reason fails the run (design §10).

| Evidence | Reason |
| --- | --- |
| A P1 rejection | `invalid` |
| A `block-node-server` container's memory peak exceeds its ceiling (P4) | `candidate` |
| The Block Node container crash-loops, which includes its liveness probe restarting it three times during deployment (as a retagged image does: it starts and never serves), is OOM-killed or cannot find its loaded image, or stays unready for three minutes while every other container is Ready | `candidate` |
| A Block Node container does not run the candidate image, or runs it with a pull policy other than `Never` (P3) | `candidate` |
| Mirror REST does not return the run's data after the consensus transaction succeeded (P6, the P8 read-back): with the wiring proven, it can only have arrived through the candidate | `candidate` |
| `serverStatus` or `getBlock` fails, the last available block does not advance, or the block does not hold the transfer (P7) | `candidate` |
| Solo did not wire the importer to the candidate alone (P7 wiring) | `solo` |
| Mirror REST does not name the block holding a transfer it already returned (P7) | `unknown` |
| A consensus transaction or Solo's account setup fails (P5, P8 submissions) | `unknown` |
| A non-candidate container fails, or any container restarts or any pod is replaced or deleted after deploy | `unknown` |
| A non-candidate image cannot be pulled, the gRPC port-forward cannot start or drops, the Mirror Node release values cannot be read, or preflight fails | `environment` |
| A supplied companion never ran its artifact | `solo` |

## Negative controls

Each must fail with the reason above: an archive that does not hold the image, an image tag other than the version, a
chart folder without `block-node-server`, a `block-node-version` override, a retagged image (built for another
version), a Block Node left on a released image, a candidate pulled instead of loaded, a Block Node that stops
verifying blocks, a block that does not hold the run's transfer, a P6 read that never returns the run's data, and a
dropped gRPC port-forward.

Timing and runner evidence belong in the implementation's review packet until release verification admits a Solo
release that carries this lane. No release-verification or adoption result is implied by this spec.
