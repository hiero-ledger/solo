# Solo lane specification

The candidate is Solo itself: a build of a Solo pull request or of `main`, packed with `npm pack` and given as
`candidate-solo`. The lane installs it the way a user installs a Solo release, deploys Solo's default components with
it, and runs the `js-sdk` lane's Solo-side scenarios on the SDK that build pins (design §7.3, §13). It is the Solo
compatibility check: a Solo change runs against the kit release callers pin, so a paired kit change cannot hide a Solo
regression.

## Topology

One consensus node and a Mirror Node, both Solo's defaults, deployed by `solo one-shot falcon deploy`. Explorer, the
Relay, the block node and the mirror pinger are off, so the kit owns the test load. Resource limits are Solo's
defaults. The lane takes no `solo-version` or `solo-tarball`, since its candidate is the Solo under test, and no
component override or `companion-builds`: every component is the version the candidate pins.

Probe traffic uses the `@hiero-ledger/sdk` the candidate ships, resolved from its own installation.

## Probes

| Probe | Scenario and pass condition |
| --- | --- |
| P1 | Before any cluster exists: `candidate-solo` is set and is an `npm pack` tarball whose `package.json` names `@hiero-ledger/solo`; no other lane's input, no `solo-version` or `solo-tarball`, no component override and no `companion-builds` manifest. Any rejection exits 2. |
| P2 | Falcon deploy returns zero within eight minutes. Deployment and namespace are `solo-tck`. |
| P3 | The installed lock holds exactly one `@hiero-ledger/solo`, whose integrity equals the candidate tarball's sha512. The candidate's own CJS and ESM resolutions of `@hiero-ledger/sdk` reach the one installed copy. |
| P4 | As in every lane: no OOM kill, definitive image failure or crash loop at any time; no restart, replacement or NotReady pod from the end of the deploy to the end of the run. |
| P5 | The P7 account signs a 1-HBAR transfer to `0.0.2`, creates a topic and submits a unique message. Every receipt is SUCCESS. |
| P6 | Mirror REST (`http://127.0.0.1:38081`) returns the transfer by transaction ID with matching amounts and SUCCESS, and the message by topic and sequence with matching content, within 120 seconds. |
| P7 | The candidate creates a funded account (`solo ledger account create`) and installs a new ED25519 key on it (`solo ledger account update`). `AccountInfoQuery` returns that key, which then signs P5. |
| P8 | Sustain 20 transactions per second for 120 seconds, alternating transfers and topic messages. All 2,400 receive SUCCESS receipts. Mirror REST returns the final transfer and message; P4 still holds. |

All probes are required; this lane has no report-only probes. P1 and P3 run before deployment. P7, P5 and P6 run in
that order before P8; P4 spans them and is finalized before cleanup.

## Attribution

The reason routes triage; every reason fails the run (design §10).

| Evidence | Reason |
| --- | --- |
| A P1 rejection | `invalid` |
| The installed lock or the SDK resolution does not match the candidate (P3) | `candidate` |
| Solo rejects the kit's deploy inputs with exit 2 | `candidate` |
| Solo's account work fails, or the key it installed is not the account's (P7) | `candidate` |
| Any other failed deploy, a transaction without a SUCCESS receipt (P5, P8), or a missing mirror read (P6) | `unknown` |
| Any container fails, restarts or is replaced | `unknown` |
| A Kind cluster is not created, an image cannot be pulled, the install fails, or preflight fails | `environment` |

The kit's own deploy inputs are the contract, so a Solo that rejects them broke it. A failed deploy that Solo did not
reject, a failed transaction or a failed pod does not say whether the candidate, a default component or the runner is
wrong: the components are released versions the candidate pins, not builds of the change under test. These go through
baseline comparison with the nightly run of Solo `main` (design §10.5). Where another lane reports `solo`, this lane
reports `candidate` (design §10.2); none of its checks produces it yet.

## Negative controls

Each must fail with the reason above: a `candidate-solo` that is not a Solo package, a `solo-version` or a component
override, and a lock whose Solo integrity differs from the tarball.

Timing and runner evidence belong in the implementation's review packet until release verification admits a Solo
release that carries this lane. No release-verification or adoption result is implied by this spec.
