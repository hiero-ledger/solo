# Solo lane specification

The candidate is Solo itself: an `npm pack` tarball of the Solo build under test, supplied as `candidate-solo`. The
lane is how Solo checks that a change still works with the kit callers pin (design §13, "Solo compatibility"). Every
other component is the one the candidate selects by default, so the change under test is the only thing that
differs from a released Solo.

## Topology

The same as the `js-sdk` lane: one consensus node and its mirror node, deployed by `solo one-shot falcon deploy`, with
Explorer, the Relay and the mirror pinger off. Resource limits are the candidate's defaults. `consensus-node-version`,
`mirror-node-version` and `companion-builds` may replace either companion.

No Solo release is selected: `solo-version` and the local-only `solo-tarball` are rejected, because either would
replace the candidate, and the supported list does not apply. Probe traffic uses the `@hiero-ledger/sdk` the candidate
ships, resolved from the candidate's own installation.

## Probes

| Probe | Scenario and pass condition |
| --- | --- |
| P1 | Before any cluster exists: `candidate-solo` is set and no other lane's input is; the tarball is a readable npm package named `@hiero-ledger/solo`; no `solo-version` or `solo-tarball`; companion overrides are semver and any `companion-builds` manifest is valid. Any rejection exits 2. |
| P2 | Falcon deploy returns zero within eight minutes. Deployment and namespace are `solo-tck`. |
| P3 | The installed lock holds exactly one `@hiero-ledger/solo`, and its integrity equals the tarball's sha512. The installed package has the tarball's version, and the `solo` binary runs from it. After deployment, every branch-built companion runs its supplied artifact, as in the `js-sdk` lane. |
| P4 | As in every lane: no OOM kill, crash loop or definitive image failure at any time, no restart or replacement after deploy, and every workload pod Ready at the end. |
| P5 | The P7 account signs a 1-HBAR transfer to `0.0.2`, creates a topic and submits a unique message. Every receipt is SUCCESS. |
| P6 | Mirror REST returns the transfer and the message with the same content within 120 seconds. |
| P7 | The candidate creates a funded account (`solo ledger account create`) and installs a new ED25519 key on it (`solo ledger account update`). An `AccountInfoQuery` through the candidate's SDK returns that key, which then signs P5. |
| P8 | Sustain 20 transactions per second for 120 seconds, alternating transfers and topic messages. All 2,400 receive SUCCESS receipts, Mirror REST confirms the last transfer and message, and P4 still holds. |

All probes are required; this lane has no report-only probes. P1 and P3 happen before deployment, except P3's
branch-companion check. P7, P5 and P6 run before P8. P4 spans the other probes.

## Attribution

Solo is the candidate, so evidence that names Solo is reported as `candidate`, never `solo` (design §10.2):

- A failed P3, or a candidate installation that resolves no SDK, is `candidate`.
- A failed P7 is `candidate`: Solo's account commands failed, returned no account ID, or installed a key that its own
  SDK does not read back.
- Solo exiting with 2 during deploy is `candidate` when the caller supplied no override or manifest. Solo then parsed
  only the kit's fixed arguments and its own defaults, so rejecting them is the candidate breaking the CLI contract
  that the [Solo assumptions](solo-assumptions.md) list. With an override, exit 2 stays `invalid`.
- A branch companion that never ran (`solo` in other lanes) is `candidate`.
- A failed P5, P6 or P8 is `unknown`: the evidence does not say whether Solo or the network it deployed is wrong.
- A failed install of the tarball is `environment`, as in the other lanes.

Pod evidence never names the candidate, because no container runs a candidate image.
