# Mirror Node lane specification

The candidate is a Mirror Node build from the caller's checkout: six module images (`importer`, `grpc`, `rest`,
`rest-java`, `web3`, `monitor`) tagged with a semver `candidate-version` unique to the run, a `docker save` archive
holding all six, and the checkout's `charts` folder. `candidate-image` is the prefix Solo expands into each module
image, for example `gcr.io/mirrornode/hedera-mirror:0.168.0-tck.38712.1` becomes
`gcr.io/mirrornode/hedera-mirror-importer:0.168.0-tck.38712.1`.

## Topology

One consensus node (Solo's default, or a branch-built one from `companion-builds`), the candidate Mirror Node and
Solo's default Explorer, deployed by `solo one-shot falcon deploy`. The Relay, the block node, the mirror monitor and
the pinger are off: the pinger goes off through the `mirrorNode` section key `--pinger: false`, because a PR chart's
pinger image exists in no registry, and Solo turns the monitor off with it. Resource limits are Solo's defaults;
for the JVM build that `dockerBuild` produces, those are Solo's JVM limits. Solo has applied them to a JVM build only
since 0.101.0 (#6504); an older release gives its modules the native images' limits, and they are OOMKilled, so the
lane requires Solo 0.101.0 or later.

The lane runs in **RECORD mode**: with no block node the importer ingests the record stream files the consensus node
uploads to Solo's MinIO bucket, so P6 can only pass if the candidate's record-stream ingestion works. BLOCK mode, in
which the importer reads from a block node, belongs to the `block-node` lane and the nightly additions (design §13);
it is not a variant of this lane.

Probe traffic uses the probe SDK: the `@hiero-ledger/sdk` that the selected Solo release ships, resolved from Solo's
own installation. It is pinned by the Solo version, not chosen by the caller.

## Probes

| Probe | Scenario and pass condition |
| --- | --- |
| P1 | Before any cluster exists: the lane's inputs are present and no other lane's input is set; `candidate-version` is semver; the image is a tagged prefix whose tag equals the version; the archive's `manifest.json` lists all six module images; the chart folder holds `hedera-mirror/Chart.yaml`; no `mirror-node-version` override; Solo selection and any `companion-builds` manifest are valid, and a Solo release is 0.101.0 or later. Any rejection exits 2. |
| P2 | Falcon deploy returns zero within eight minutes. Deployment and namespace are `solo-tck`. |
| P3 | Each module's pods are found by the `app.kubernetes.io/component` label its chart sets, so every replica is checked whatever image it runs: each application container of every replica, and every Ready container running a Mirror Node module image, runs the candidate's image with `imagePullPolicy: Never`. Each of `importer`, `grpc`, `rest`, `rest-java` and `web3` has one running, Ready application container; an init container or one that has exited does not count. The monitor is not deployed. The result records each container's image ID and that the monitor is not running. Every branch-built companion passes its own identity check. |
| P4 | As in every lane: no OOM kill, definitive image failure or crash loop at any time; no restart, replacement or NotReady pod from the end of the deploy to the end of the run; no candidate container's memory peak above its [ceiling](#memory-ceilings). |
| P5 | An account Solo creates and re-keys signs a 1-HBAR transfer to `0.0.2`, creates a topic and submits a unique message. Every receipt is SUCCESS. |
| P6 | Mirror REST (`http://127.0.0.1:38081`) returns the transfer by transaction ID with matching amounts and SUCCESS, and the message by topic and sequence with matching content, within 120 seconds. |
| P7 | Each module the candidate runs answers with this run's data, in order: **gRPC** — a `TopicMessageQuery` subscription from the epoch streams the P5 message (sequence and content) within 60 seconds; **rest-java** — `GET /api/v1/topics/<P5 topic>` returns that `topic_id` within 60 seconds; **web3** — the account creates a contract whose code returns the word 42, and `POST /api/v1/contracts/call` to that contract returns it within 60 seconds; **Explorer** — `GET http://127.0.0.1:38080/api/v1/transactions/<P5 transfer>` returns the transfer through Explorer's proxied route. |
| P8 | Sustain 20 transactions per second for 120 seconds, alternating transfers and topic messages. All 2,400 receive SUCCESS receipts. Mirror REST returns the final transfer and message; P4 still holds. |

All probes are required; this lane has no report-only probes. P1 runs before deployment, P2 and P3 at deployment. The
account setup, then P5, P6, P7 and P8 run in that order; P4 spans them and is finalized before cleanup. The account
setup is not a probe: JUnit and the summary report it as its own `setup` case, and when it fails P5 to P8 are reported
as not reached rather than failed.

The rest-java and web3 endpoints are the kit's proposal, pending the Mirror Node team's review (design §7.3 leaves them
to this spec). Both are routed by the candidate chart's own ingress rules, as Solo users reach them. The gRPC module has
no fixed one-shot port, so the kit forwards a local port to the `grpc` port of the one service labelled
`app.kubernetes.io/component=grpc` for the subscription.

## Memory ceilings

P4 samples every container's CPU and memory every 15 seconds from the end of the deploy. A candidate container whose
memory peak exceeds its ceiling fails P4 with `candidate`; CPU peaks are only reported (design §8). Each ceiling is the
highest observed peak plus 25%, rounded up to a whole MiB. `tck-result.json` records the ceiling each container was
held to under `resources.ceilings`, and the summary prints its peak against it.

| Container | Observed peak | Ceiling |
| --- | --- | --- |
| `grpc` | 342 MiB | 428 MiB |
| `importer` | 451 MiB | 564 MiB |
| `rest` | 41 MiB | 52 MiB |
| `restjava` | 390 MiB | 488 MiB |
| `web3` | 428 MiB | 535 MiB |

These ceilings come from 5 passing runs between 2026-12-16 and 2026-12-21, all with the MN 0.167.1 JVM images as the candidate. Changing one
ships at a new verified kit pin. Sources: release verification dry run [50804267132](https://github.com/hiero-ledger/solo/actions/runs/50804267132) (Solo 0.102.0 and 0.101.0); nightly [50806607871](https://github.com/hiero-ledger/solo/actions/runs/50806607871) (the released kit, and default and newest companions).

## Attribution

The reason routes triage; every reason fails the run (design §10).

| Evidence | Reason |
| --- | --- |
| A P1 rejection | `invalid` |
| A candidate module container's memory peak exceeds its ceiling (P4) | `candidate` |
| A candidate container crash-loops, is OOM-killed or cannot find its loaded image, or stays unready for three minutes while every other container is Ready | `candidate` |
| A module does not run the candidate image, or runs it with a pull policy other than `Never` (P3) | `candidate` |
| The monitor is deployed although Solo turns it off with the pinger (P3) | `candidate` |
| Mirror REST, rest-java, web3 or gRPC does not return the run's data after the consensus transaction succeeded (P6, P7, the P8 read-back) | `candidate` |
| The chart has no single gRPC service with a `grpc` port | `candidate` |
| A consensus transaction, the contract creation or Solo's account setup fails (P5, P7, P8 submissions) | `unknown` |
| Explorer does not return a transfer Mirror REST already returned | `unknown` |
| A non-candidate container fails, or any container restarts or any pod is replaced or deleted after deploy | `unknown` |
| A non-candidate image cannot be pulled, the gRPC port-forward cannot start or drops, or preflight fails | `environment` |
| A supplied companion never ran its artifact | `solo` |

## Negative controls

Each must fail with the reason above: an archive missing the monitor image, an image tag other than the version, a
single module image instead of the prefix, a chart folder without `hedera-mirror`, a `mirror-node-version` override, an
`importer` that crash-loops on a bad migration, a module left on a released image, a second replica of a module on a
release image from another registry, a deployed monitor, a module pulled instead of loaded, a P6 or P7 read that never
returns the run's data, and a dropped gRPC port-forward.

Timing and runner evidence belong in the implementation's review packet until release verification admits a Solo
release that carries this lane. No release-verification or adoption result is implied by this spec.
