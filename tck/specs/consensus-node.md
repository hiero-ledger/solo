# Consensus Node lane specification

The candidate is a Consensus Node build from the caller's checkout: the built `data` folder, holding `apps/*.jar` and
`lib/*.jar`, given as `candidate-build-path`, and a semver `candidate-version` unique to the run and built into the
jars (design §5.4), for example `0.80.0-tck.38712.1`. The candidate is not an image: Solo installs the jars into the
node pods of its own runtime image.

## Topology

One consensus node running the candidate and Solo's default Mirror Node in RECORD mode, deployed by
`solo one-shot falcon deploy`. The candidate's `--local-build-path` goes in the falcon `setup` section and its
`--consensus-node-version v<candidate-version>` is a top-level flag. Explorer, the Relay, the block node and the mirror
pinger are off, so the kit owns the test load. Resource limits are Solo's defaults.

The node's runtime container image and the `solo-deployment` chart are Solo's, not the candidate's: they come from the
selected Solo release, and the result records both (`observed.pods`, `observed.soloConfiguration`). A run that
changes either changes the Solo version, never the candidate.

No Consensus Node version Solo supports needs a block node to run today, so the lane deploys none and the Mirror Node
reads the record files the candidate uploads to Solo's MinIO bucket. When a Consensus Node version does need one, the
lane adds the block node, with the Mirror Node reading from it as in the `block-node` lane (design §7.3), at a new
verified kit release. Callers whose `main` needs newer companions than the selected Solo release's defaults pass
`mirror-node-version`, or a branch-built Mirror Node in `companion-builds`.

Probe traffic uses the probe SDK: the `@hiero-ledger/sdk` that the selected Solo release ships, resolved from Solo's own
installation. It is pinned by the Solo version, not chosen by the caller.

## Probes

| Probe | Scenario and pass condition |
| --- | --- |
| P1 | Before any cluster exists: the lane's inputs are present and no other lane's input is set; `candidate-version` is semver; `candidate-build-path` holds at least one `apps/*.jar` and one `lib/*.jar`, each hashed; no `consensus-node-version` override, and no override of a component the lane does not deploy (`block-node-version`, `relay-version`); Solo selection and any `companion-builds` manifest are valid. Any rejection exits 2. |
| P2 | Falcon deploy returns zero within eight minutes. Deployment and namespace are `solo-tck`. |
| P3 | In every pod labelled `solo.hedera.com/type=network-node`, the `apps/*.jar` and `lib/*.jar` under `/opt/hgcapp/services-hedera/HapiApp2.0/data` of container `root-container` are exactly the candidate's: no jar missing, none extra, and every sha256 equal. The result records each pod's jar digest. Every branch-built companion passes its own identity check. |
| P4 | As in every lane: no OOM kill, definitive image failure or crash loop at any time; no restart, replacement or NotReady pod from the end of the deploy to the end of the run; no candidate container's memory peak above its [ceiling](#memory-ceilings). |
| P5 | An account Solo creates and re-keys signs a 1-HBAR transfer to `0.0.2`, creates a topic and submits a unique message. Every receipt is SUCCESS. |
| P6 | Mirror REST (`http://127.0.0.1:38081`) returns the transfer by transaction ID with matching amounts and SUCCESS, and the message by topic and sequence with matching content, within 120 seconds. |
| P7 | The candidate answers with its own build, in order. **Version** — `NetworkVersionInfoQuery` reports a services version whose major, minor and patch equal the candidate version's (the query carries no pre-release). **EVM** — the P5 account creates a contract whose code returns the 32-byte word 42 (SUCCESS receipt), and a `ContractCallQuery` to that contract returns it. |
| P8 | Sustain 20 transactions per second for 120 seconds, alternating transfers and topic messages. All 2,400 receive SUCCESS receipts. Mirror REST returns the final transfer and message; P4 still holds. |

All probes are required; this lane has no report-only probes. P1 runs before deployment, P2 and P3 at deployment. The
account setup, then P5, P6, P7 and P8 run in that order; P4 spans them and is finalized before cleanup. The account
setup is not a probe: JUnit and the summary report it as its own `setup` case, and when it fails P5 to P8 are reported
as not reached rather than failed.

P5 and P6 already go through the candidate: it executes every transaction and writes the record stream the Mirror Node
reads (design §7.3). P7 adds what only a Consensus Node answers. The version and EVM checks are the kit's proposal,
pending the Consensus Node team's review.

## Memory ceilings

P4 samples every container's CPU and memory every 15 seconds from the end of the deploy. A candidate container whose
memory peak exceeds its ceiling fails P4 with `candidate`; CPU peaks are only reported (design §8). Each ceiling is the
highest observed peak plus 25%, rounded up to a whole MiB. `tck-result.json` records the ceiling each container was
held to under `resources.ceilings`, and the summary prints its peak against it.

| Container | Observed peak | Ceiling |
| --- | --- | --- |
| `root-container` | 1830 MiB | 2288 MiB |

These ceilings are provisional: they come from 9 passing runs between 2026-12-16 and 2026-12-21, all with
the CN 0.79.2 build as the candidate, not from two weeks of the lane's `main` runs. They are recalibrated from the lane's
observation window and reviewed by the component team before the lane becomes a required check. Sources: temporary lane workflow runs [49809287238](https://github.com/hiero-ledger/solo/actions/runs/49809287238), [49823039860](https://github.com/hiero-ledger/solo/actions/runs/49823039860), [49827288638](https://github.com/hiero-ledger/solo/actions/runs/49827288638) and [49833287450](https://github.com/hiero-ledger/solo/actions/runs/49833287450); release verification dry run [50804267132](https://github.com/hiero-ledger/solo/actions/runs/50804267132) (Solo 0.102.0, 0.101.0 and 0.100.0); nightly [50806607871](https://github.com/hiero-ledger/solo/actions/runs/50806607871) (default and newest companions).

## Attribution

The reason routes triage; every reason fails the run (design §10).

| Evidence | Reason |
| --- | --- |
| A P1 rejection | `invalid` |
| The consensus node's `root-container` memory peak exceeds its ceiling (P4) | `candidate` |
| The `root-container` of a network node pod crash-loops, is OOM-killed, or stays unready for three minutes while every other container is Ready | `candidate` |
| A node pod's jars differ from the candidate's (P3) | `candidate` |
| A transaction does not reach a SUCCESS receipt (P5, P7, P8), the version query reports another version, or the contract call does not return 42 (P7) | `candidate` |
| Mirror REST does not return a transfer or message whose receipt was SUCCESS (P6, the P8 read-back) | `unknown` |
| Solo's account setup fails | `unknown` |
| A non-candidate container fails, or any container restarts or any pod is replaced or deleted after deploy | `unknown` |
| A non-candidate image cannot be pulled, kubectl fails while hashing the jars, or preflight fails | `environment` |
| A supplied companion never ran its artifact | `solo` |

A mirror read is not the candidate's: the Mirror Node is a released companion, and a missing record names the record
stream, the uploader or the importer alike. It goes through baseline comparison (design §10.5).

## Negative controls

Each must fail with the reason above: a build path without `lib` jars, a `consensus-node-version` override, a
`block-node-version` override, a node pod whose jars differ from the candidate's (a stale build), a candidate that
crash-loops at startup, a candidate built with another version than `candidate-version`, and a transaction the
candidate rejects.

Timing and runner evidence belong in the implementation's review packet until release verification admits a Solo
release that carries this lane. No release-verification or adoption result is implied by this spec.
