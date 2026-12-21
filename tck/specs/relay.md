# Relay lane specification

The candidate is a JSON-RPC Relay build from the caller's checkout: one image, built from the repository's
`Dockerfile`, tagged with a semver `candidate-version` unique to the run; a `docker save` archive holding that
image; and the checkout's `charts` folder. The one image serves both of the chart's workloads, the HTTP relay
(`relay`) and the WebSocket server (`ws`), because Solo sets the same reference on both. An example reference is
`ghcr.io/hiero-ledger/hiero-json-rpc-relay:0.84.0-tck.38712.1`.

The chart is required, not optional. Without a chart folder Solo installs the published `hedera-json-rpc` chart at
`--version <candidate-version>`, and no published chart carries a per-run version.

## Topology

One consensus node and one Mirror Node (Solo's defaults, or branch-built ones from `companion-builds`) and the
candidate Relay with both `relay` and `ws` enabled, deployed by `solo one-shot falcon deploy`. The candidate's
`--relay-version`, `--component-image`, `--component-image-archive` and `--relay-chart-dir` go in the falcon
`relayNode` section, so they cannot reach another component (#6225). Explorer, the block node and the mirror pinger
are off, so the kit owns the test load. Solo deploys one replica of each workload. Resource limits are Solo's
defaults for `relay` and the chart's own defaults for `ws`, which Solo does not set.

The chain ID is Solo's default, 298 (`0x12a`); the lane does not override it, so the consensus node and the Relay
agree on it by construction.

Probe traffic uses the probe SDK: the `@hiero-ledger/sdk` that the selected Solo release ships, resolved from Solo's
own installation. JSON-RPC traffic is plain HTTP and WebSocket requests the kit makes itself. Neither is chosen by the
caller.

## Probes

| Probe | Scenario and pass condition |
| --- | --- |
| P1 | Before any cluster exists: the lane's inputs are present and no other lane's input is set; `candidate-version` is semver; the image is a tagged reference whose tag equals the version; the archive's `manifest.json` lists that image; the chart folder holds `hedera-json-rpc/Chart.yaml` and the two subcharts it reaches through `file://` (`hedera-json-rpc-relay` and `hedera-json-rpc-relay-websocket`); no `relay-version` override; Solo selection and any `companion-builds` manifest are valid. Any rejection exits 2. |
| P2 | Falcon deploy returns zero within eight minutes. Deployment and namespace are `solo-tck`. |
| P3 | The pods of release `relay-1` are found by `app.kubernetes.io/instance=relay-1` and `app.kubernetes.io/name` `relay` or `ws`, so every replica is checked whatever image it runs: each application container of every replica, and every Ready container in the namespace running an image from the candidate's repository, runs the candidate's image with `imagePullPolicy: Never`. Each of `relay` and `ws` has one running, Ready application container; an init container or one that has exited does not count. Solo waits for `relay` but not for `ws` before returning, so P3 gives `ws` up to three minutes to become Ready. The result records each container's image ID. Every branch-built companion passes its own identity check. |
| P4 | As in every lane: no OOM kill, definitive image failure or crash loop at any time; no restart, replacement or NotReady pod from the end of the deploy to the end of the run; no candidate container's memory peak above its [ceiling](#memory-ceilings). |
| P5 | An account Solo creates and re-keys signs a 1-HBAR transfer to `0.0.2`, creates a topic and submits a unique message. Every receipt is SUCCESS. |
| P6 | Mirror REST (`http://127.0.0.1:38081`) returns the transfer by transaction ID with matching amounts and SUCCESS, and the message by topic and sequence with matching content, within 120 seconds. |
| P7 | The candidate answers JSON-RPC with this run's data, in order. **Chain** — `eth_chainId` returns `0x12a`. **Blocks** — `eth_blockNumber` returns a quantity, and a later call returns a larger one within 60 seconds. An idle network closes no record file, so the kit submits a 1-tinybar transfer every few seconds while it waits. **Sender** — the kit generates a secp256k1 key and Solo creates an account for it with its EVM alias set and 100 HBAR (`solo ledger account create --ecdsa-private-key <key> --set-alias --hbar-amount 100`). **Subscription** — over WebSocket, `eth_subscribe` with `["newHeads"]` returns a subscription ID. **Transfer** — the sender signs an EIP-1559 transaction of 1 HBAR to the long-zero EVM address of the P5 account, with its nonce from `eth_getTransactionCount` and its fee from `eth_gasPrice`; `eth_sendRawTransaction` returns the transaction's hash, and `eth_getTransactionReceipt` returns, within 60 seconds, status `0x1` with that hash and the same `from` and `to`. Mirror REST `GET /api/v1/contracts/results/<hash>` returns that transaction with result SUCCESS and an amount of 100,000,000 tinybars within 120 seconds. **Heads** — the subscription delivers a `newHeads` notification whose `number` is at or past the receipt's `blockNumber` within 60 seconds of the receipt, and `eth_unsubscribe` returns `true`. |
| P8 | Sustain 20 transactions per second for 120 seconds, alternating transfers and topic messages. All 2,400 receive SUCCESS receipts. Mirror REST returns the final transfer and message, and the Relay still answers `eth_blockNumber` with a quantity at or past the receipt's block from P7; P4 still holds. |

All probes are required; this lane has no report-only probes. P1 runs before deployment, P2 and P3 at deployment. The
account setup, then P5, P6, P7 and P8 run in that order; P4 spans them and is finalized before cleanup. The account
setup is not a probe: JUnit and the summary report it as its own `setup` case, and when it fails P5 to P8 are reported
as not reached rather than failed. The sender's creation in P7 is Solo's work, not the candidate's, and is attributed
as the account setup is.

The JSON-RPC methods and the EVM transfer are the kit's proposal, pending the Relay team's review (design §7.3 names
the probes and leaves their details to this spec). One-shot exposes the Relay on a fixed NodePort only in a Kind
cluster it created; in the kit's own cluster Solo keeps a port-forward of its own instead. The kit therefore forwards
its own local ports, for the probes and the load stage, to the `jsonrpcrelay` port of the one service labelled
`app.kubernetes.io/name=relay` and `app.kubernetes.io/instance=relay-1`, and for the subscription to the `websocket`
port of the one service labelled `app.kubernetes.io/name=ws` and the same instance.

## Memory ceilings

P4 samples every container's CPU and memory every 15 seconds from the end of the deploy. A candidate container whose
memory peak exceeds its ceiling fails P4 with `candidate`; CPU peaks are only reported (design §8). Each ceiling is the
highest observed peak plus 25%, rounded up to a whole MiB. `tck-result.json` records the ceiling each container was
held to under `resources.ceilings`, and the summary prints its peak against it.

| Container | Observed peak | Ceiling |
| --- | --- | --- |
| `relay` | 86 MiB | 108 MiB |
| `ws` | 113 MiB | 142 MiB |

These ceilings are provisional: they come from 6 passing runs between 2026-12-16 and 2026-12-21, all with
Relay 0.82.0 as the candidate, not from two weeks of the lane's `main` runs. They are recalibrated from the lane's
observation window and reviewed by the component team before the lane becomes a required check. Sources: temporary lane workflow run [49833287450](https://github.com/hiero-ledger/solo/actions/runs/49833287450); release verification dry run [50804267132](https://github.com/hiero-ledger/solo/actions/runs/50804267132) (Solo 0.102.0, 0.101.0 and 0.100.0); nightly [50806607871](https://github.com/hiero-ledger/solo/actions/runs/50806607871) (default and newest companions).

## Attribution

The reason routes triage; every reason fails the run (design §10).

| Evidence | Reason |
| --- | --- |
| A P1 rejection | `invalid` |
| A `relay` or `ws` container's memory peak exceeds its ceiling (P4) | `candidate` |
| A `relay` or `ws` container crash-loops, is OOM-killed or cannot find its loaded image, or stays unready for three minutes while every other container is Ready | `candidate` |
| A `relay` or `ws` container does not run the candidate image, or runs it with a pull policy other than `Never`; or the chart deploys no `ws` workload (P3) | `candidate` |
| `eth_chainId` returns another chain, `eth_blockNumber` does not advance, or any P7 method returns a JSON-RPC error, while Mirror REST answers (P7, the P8 read-back) | `candidate` |
| `eth_sendRawTransaction` rejects the signed transfer, or its receipt is missing, has status `0x0` or disagrees with the transaction sent (P7) | `candidate` |
| The subscription is refused, or no `newHeads` notification reaches the receipt's block in time (P7) | `candidate` |
| The chart has no single `relay` service with a `jsonrpcrelay` port, or no single `ws` service with a `websocket` port | `candidate` |
| A consensus transaction or Solo's account setup, including the sender's creation, fails (P5, P7, P8 submissions) | `unknown` |
| Mirror REST does not return a transfer whose receipt the Relay reported as `0x1` | `unknown` |
| A non-candidate container fails, or any container restarts or any pod is replaced or deleted after deploy | `unknown` |
| A non-candidate image cannot be pulled, the kit's HTTP or WebSocket port-forward cannot start or drops, or preflight fails | `environment` |
| A supplied companion never ran its artifact | `solo` |

## Negative controls

Each must fail with the reason above: an archive that does not hold the image, an image tag other than the version, a
chart folder without `hedera-json-rpc`, a `relay-version` override, a `relay` that crash-loops at startup, a `ws`
workload left on a released image, a candidate chart with `ws` removed, a candidate pulled instead of loaded, a
candidate chart that sets `WS_NEW_HEADS_ENABLED: false`, a relay that rejects the signed transfer, a P7 read that never
returns the run's data, and a dropped HTTP or WebSocket port-forward.

Timing and runner evidence belong in the implementation's review packet until release verification admits a Solo
release that carries this lane. No release-verification or adoption result is implied by this spec.
