# Solo TCK

Development implementation of the Solo Technology Compatibility Kit. Each lane deploys one component's candidate
through Solo with Falcon and proves it is the one running and serving the network. The first, `js-sdk`, installs the
candidate SDK inside Solo, deploys CN and MN, and uses the same SDK as a client. It reuses the package-identity and
account/transaction scenarios from [SDK pilot #4537](https://github.com/hiero-ledger/hiero-sdk-js/pull/4537).

To add a lane to your component's CI, start with the [user guide](GUIDE.md).

| Lane | Candidate inputs | Topology | Spec |
| --- | --- | --- | --- |
| `js-sdk` | `candidate-packages` | CN, MN | [js-sdk](specs/js-sdk.md), [assumptions](specs/js-sdk-assumptions.md) |
| `mirror-node` | `candidate-version`, `candidate-image` (the module prefix), `candidate-archive`, `candidate-chart-dir` | CN, the candidate MN in RECORD mode, Explorer | [mirror-node](specs/mirror-node.md), [assumptions](specs/mirror-node-assumptions.md) |
| `relay` | `candidate-version`, `candidate-image`, `candidate-archive`, `candidate-chart-dir` | CN, MN, the candidate Relay with its WebSocket server | [relay](specs/relay.md), [assumptions](specs/relay-assumptions.md) |
| `block-node` | `candidate-version`, `candidate-image` (the `-solo-dev` image), `candidate-archive`, `candidate-chart-dir` | CN, the candidate BN, MN in BLOCK mode reading only from it | [block-node](specs/block-node.md), [assumptions](specs/block-node-assumptions.md) |
| `consensus-node` | `candidate-version`, `candidate-build-path` (the built `data` folder) | the candidate CN, MN in RECORD mode | [consensus-node](specs/consensus-node.md), [assumptions](specs/consensus-node-assumptions.md) |
| `solo` | `candidate-solo` (an `npm pack` tarball of a Solo build) | the candidate Solo's default CN and MN | [solo](specs/solo.md), [assumptions](specs/solo-assumptions.md) |

Each lane rejects another lane's candidate inputs, an override of its own component's version, and an override of a
component it does not deploy. The `solo` lane runs Solo's own compatibility check (design §13): its candidate is the
Solo under test, so it takes no `solo-version` and no component override.

This is separate from the SDK conformance TCK. No qualified kit release, supported Solo release, Linux acceptance,
or caller migration is claimed.
[Solo #6228](https://github.com/hiero-ledger/solo/pull/6228) fixes the operator-account ping exposed by the pilot.
The implementation is based on [co-release alignment #6235](https://github.com/hiero-ledger/solo/pull/6235)
and follows the merged [architecture #5165](https://github.com/hiero-ledger/solo/pull/5165).

The kit lives in Solo's `tck/` directory and uses Solo's version and release cycle. The action source shares the
CLI's `v*` release tag and commit. Consumers pin `hiero-ledger/solo/tck@<verified Solo release SHA>`, with the release
version in a comment. Solo's npm package excludes `tck/`; the action source is fetched from that Git ref.

## Run locally

Requirements: Node 22.4 or a later 22.x, npm, tar, Git, Docker, Kind and kubectl. Docker needs at least 6 CPUs and
12 GiB RAM; the working filesystem needs 20 GiB free. Linux is the intended CI platform; macOS is useful for local
validation.

Build the SDK and pack its three workspace packages in the SDK checkout:

```bash
task build
mkdir -p /tmp/sdk-candidate
for directory in packages/proto packages/cryptography .; do
  (cd "${directory}" && pnpm pack --pack-destination /tmp/sdk-candidate)
done
```

Then run from the Solo checkout, with the explicit full Solo source commit:

```bash
node tck/src/run.mjs --component js-sdk --candidate-packages /tmp/sdk-candidate \
  --solo-version 24dc1ffcd42d24876bdc422b1b459496afec220e
```

A commit input fetches exactly that SHA from `hiero-ledger/solo`, runs `npm ci`, compiles and packs Solo, then installs
the tarball in a fresh npm project. It imports no Solo source modules. Optional `--consensus-node-version` and
`--mirror-node-version` flags deliberately override companions; absent flags leave the defaults to Solo.

The normal path requires no existing `solo-cluster`. It never adopts an existing cluster. Every run has a fresh
`SOLO_HOME` and `KUBECONFIG`, deployment and namespace `solo-tck`, and fixed one-shot endpoints. Occupied one-shot
ports fail preflight. The existing shell's kubeconfig and Solo configuration are not used.

For local development beside an existing Solo cluster, `--cluster-name solo-tck-<unique-name>` creates a fresh named
Kind cluster before Falcon runs. It uses the installed Solo package's Kind configuration and `kindest/node:v1.31.9`.
Falcon reuses that isolated context; cleanup deletes only that newly created cluster. This local-only addition to the
design avoids the hardcoded `solo-cluster` name without changing Solo or adopting the developer's cluster.

To reuse a previously built Solo tarball locally, also pass `--solo-tarball /absolute/path/to/solo.tgz` with its full
`--solo-version` source SHA. The report records the tarball integrity and explicitly marks the source SHA as
caller-asserted, not independently verified. This option is not exposed by the composite action.

## Branch-built companions

`--companion-builds <manifest.json>` supplies built companions next to the candidate, using the schema version 1
manifest from design §4.1. The `js-sdk` lane deploys CN and MN, so it accepts those two companions:

| Component | Artifact fields | Falcon wiring |
| --- | --- | --- |
| `consensus-node` | `buildPath`: the built `data` folder with `apps/*.jar` and `lib/*.jar` | `setup` `--local-build-path`; `--consensus-node-version v<version>` |
| `mirror-node` | `image`: the prefix Solo expands; `archive`: a `docker save` of all six module images; `chartDir` | `mirrorNode` `--component-image`, `--component-image-archive`, `--mirror-node-chart-dir`; `--mirror-node-version v<version>` |

```json
{
  "schemaVersion": 1,
  "components": [
    {
      "component": "consensus-node",
      "source": {"repository": "hiero-ledger/hiero-consensus-node", "commit": "<full source commit SHA>"},
      "version": "0.80.0-tck.38712.1",
      "buildPath": "cn/data"
    }
  ]
}
```

Paths resolve relative to the manifest. Before any cluster exists, P1 rejects with exit 2: a schema version other
than 1; an unknown, duplicated or candidate component; a component the lane does not deploy; unknown fields, because
the manifest is not a passthrough for Helm values or CLI flags; a source that is not `owner/name` at a full commit
SHA; a version that is not semver; a missing artifact; an image tag that differs from `version`; an archive without
every image, which for MN is the full module set; and a version override for a component the manifest supplies.

`tck-result.json` records the manifest's sha256 and, per companion, the declared source (`sourceShaVerified: false`,
because build provenance belongs to the caller), the sha256 of every artifact (each CN jar, the archive, the chart
tree) and what ran after deployment. P3 requires every node pod's `data/apps` and `data/lib` jars to match
`buildPath` exactly, and every MN module except the disabled monitor to run from a Ready container with the supplied
image and `imagePullPolicy: Never`. A companion that is never observed running, including one replaced by another
tag of the same image, fails P3 with reason `solo`, because Solo did not deploy what it was given. A kubectl failure
while observing is `environment`. There is no release fallback.

## Action interface

`tck/action.yml` exposes `component`, the candidate inputs in the lanes table, `solo-version`, the two companion
overrides above and `companion-builds`.
It selects Node 22, runs the lane, and uploads its evidence even when the run fails. It needs only `contents: read`
and no secrets. The caller builds its candidate and owns its 30-minute job deadline, build included.

The action's shared release identifies its source. `solo-versions.json` independently records the qualified default
and supported CLI releases, which can differ from the action version. Only Solo's release workflow writes it, from
release verification below; nobody edits it by hand. Until a release has passed verification, the file has no default
and an empty `supported` list, so an explicit full Solo SHA is required. A released version cannot bypass this check.
The SDK caller switch is a separate change. [ADOPTION.md](ADOPTION.md) covers how a component repository makes a
lane a required check: triggers, forks, the observation gate, triage, the bypass and its audit. The audit is a
second action, `tck/audit/action.yml`, which the caller runs on each push.

## Release verification

Every Solo release verifies the kit it ships before publishing it (`.github/workflows/zxc-tck-release-verification.yaml`,
design §6.3 and §6.4). `src/release.mjs` holds each step:

1. `plan` lists the Solo releases to verify: the release being cut, packed from the verified commit, and each release
   already in `supported` that is still in Solo's support window (README "Current Releases"). A release outside the
   window leaves the list. A release that was never supported is not added; only a release that is being cut can join.
   A prerelease is verified against the list but never joins it.
2. Each planned release runs every implemented lane it supports but `solo`, which would test the same release again:
   every lane already installs it. A lane can name the first Solo release it passes with (the mirror-node lane needs
   0.101.0), and the kit rejects an older one with exit 2 `invalid`. `candidate` prepares each lane's candidate from
   what that Solo release pins: the SDK in its `package.json`, and the consensus node, mirror node, relay and block
   node releases in its `version.ts`, as their projects published them (the release build, images and release-tag
   chart folder), so no candidate is retagged.
3. `controls` runs the negative controls of the implemented lanes, each of which must fail with its expected exit code,
   reason and error. Most controls exit 2 `invalid`, so the error is what proves a control hit the rejection it names.
   Today these are an unsupported Solo version, a missing branch-companion manifest or artifact, an override of the
   relay or block-node candidate, a consensus-node build with no jars, and a mirror-node archive missing a module
   image. `control` runs the controls that need a deployment, each in its own job against the release candidate: a
   companion override Solo itself rejects (exit 2 `invalid`), and a relay candidate rebuilt from the release to exit
   at start or to never become Ready (exit 1 `candidate`). `exclusion` proves the Solo npm package leaves out `tck/`.
4. `admit` writes the new `solo-versions.json`: every release that passed every lane, newest as default. **A failed
   lane of the release being cut, or a missing or ambiguous result, blocks the Solo release.** A supported release
   that fails a lane leaves the list instead (design §6.3), and the release notes say so; only a later release can
   admit it again. The release commit carries the file (`.releaserc`).
5. The release job refuses to publish if its branch moved past the verified commit, and checks the packed npm tarball
   again. `notes` adds a Solo TCK section to the GitHub release notes: the supported list, the default, what changed
   in them, and the `uses:` pin for this release. Kit changes themselves need no changelog; their `feat(tck):` and
   `fix(tck):` commits are already in Solo's release notes.
6. After publication, `readback` checks the tag: the verified commit plus only the release files, the verified list
   and kit version, `tck/action.yml` served at the tag, the Solo TCK section in the release notes, and Solo's own
   assets and `releases/latest`.

Run the workflow by hand (`workflow_dispatch` with the version being released) to verify without releasing.

## Changing Solo and the kit

Two checks keep Solo and the kit honest with each other (design §13). Each changes one side and holds the other at a
release:

| Check | Workflow | Runs on | Kit | Solo |
| --- | --- | --- | --- | --- |
| Solo compatibility | `tck-solo-compatibility.yaml` | PRs that change `src/`, `resources/`, `version.ts`, `package.json` or `package-lock.json` | the newest verified release, pinned (until a release carries the `solo` lane, this commit's) | this PR's build, in the `solo` lane |
| Kit development | `tck-kit-development.yaml` | PRs that change `tck/` | this PR's | each `supported` release, in every lane it supports |

The nightly (`zxc-tck-nightly.yaml`) runs both directions on `main`.

**A green run of the new kit with the new Solo never stands in for a red Solo compatibility run.** Callers pin a
released kit, so that pair is what they get. What to do depends on what the change touches:

1. **A Solo change that keeps every interface in [solo-assumptions.md](specs/solo-assumptions.md)** needs a green
   Solo compatibility run. If it is red, Solo is wrong: fix the change.
2. **A kit change** needs a green kit-development run against every supported release, in each lane it supports. If
   a lane is red, the kit change broke a released Solo: fix the kit, or drop that release from `supported` at the next
   release (§6.3).
3. **A Solo change that alters an interface the released kit uses** (a CLI flag, an output field, a port, the package
   layout) takes a backward-compatible transition, done in this order:
   1. The Solo PR adds the new interface and keeps the old one working. The Solo compatibility run stays green.
   2. A kit PR moves to the new interface. Its kit-development run must stay green against every supported release,
      so the kit uses the new interface only where a release has it, or waits until every supported release does.
   3. A Solo release ships both and passes release verification. The Solo compatibility pin moves to it.
   4. Only then may a Solo PR remove the old interface, with a green Solo compatibility run against the new pin.
4. **When step 3.1 is impossible**, the PR description holds a migration plan instead:
   * which interface breaks and why it cannot be kept;
   * the kit PR that adapts, approved before this PR merges;
   * the release that ships both, which pins the Solo compatibility check to it.

   Two Solo maintainers approve it, and an issue tracks the red Solo compatibility and nightly released-kit runs until
   the pin moves. Until then, a red run on another PR must be checked against that issue, not waved through.

Changing a lane's contract (an input, a probe, a ceiling) is a kit change: it ships at a new verified kit release,
never by editing a released `uses:` ref (§6.2).

**Upkeep.** Dependabot bumps both released-kit pins, in `tck-solo-compatibility.yaml` and in the nightly's
`released-kit` job, like any caller's. Merge the bump after release verification has passed for that release. When a
release adds a lane, add the lane to the nightly's `released-kit` matrix in the same bump.

## Contract and reports

See [the lane spec](specs/js-sdk.md) and [the SDK assumptions exercised](specs/js-sdk-assumptions.md).

* P1 validates the lane, packages, Solo selection and any companion-builds manifest.
* P3 proves one copy of each candidate package by tarball sha512 and both SDK resolutions from Solo's package. After
  deployment it proves that every supplied companion runs its supplied artifact.
* P2 uses `solo one-shot falcon deploy`, CN and MN only, pinger off, default resource limits, metrics server on.
* P7 creates an account through Solo, changes its key through Solo, and reads that key through the candidate SDK.
* P5 obtains SUCCESS receipts for a transfer, topic creation and topic message.
* P6 reads the exact transfer and message from Mirror REST, with a 120-second ingestion deadline.
* P8 submits 2,400 alternating transfers and topic messages over two minutes at 20 transactions per second, checks
  every receipt, then reads back the last transfer and message.
* P4 watches pods from deployment onward, rejects OOMs, crashes, definitive image failures, and any post-deploy
  restart/replacement or non-Ready pod. Deployment ends once Solo returns, every pod is Ready and every Deployment and
  StatefulSet rollout has finished (Solo returns before some of these), or three minutes later. Container CPU/memory
  peaks are sampled every 15 seconds after deployment. A candidate container whose memory peak exceeds its lane's
  ceiling fails P4 as `candidate`; each lane spec lists its ceilings. CPU peaks are only reported, and missing metrics
  are reported explicitly rather than failed.

One 20-minute deadline covers the kit. Test stages stop by minute 17, reserving three minutes for diagnostics,
cleanup and results. Inner limits are setup/install 3 minutes, deploy 8, probes 3, load 3. Commands have absolute
deadlines and cancellation stops their process groups. Cleanup success is reported separately and does not change
the probe verdict, as proposed in the design.

`tck-result.json` carries `schemaVersion` 1; removing, renaming or changing the meaning of a field raises it. Its
`reportOnly` list names probes that run and are recorded but cannot fail the run; a report-only failure appears in
JUnit as skipped, never as passed.

The final `artifacts/` directory contains `tck-result.json`, `junit.xml`, `summary.md`, command logs, sanitized Solo
logs, and failure diagnostics. Results are written after cleanup and include requested inputs, observed package
identity, pod images/resource limits, recorded chart-version lines, probe times, load counts and resource peaks.
Generated account keys are kept in private working state outside that directory. Failure summaries include a draft
for manual issue triage; the kit never posts anything.

Exit codes are 0 pass, 1 candidate, 2 invalid input, 3 environment, 4 kit defect, 5 unknown, 6 Solo (a deployed
value does not match its input, such as a branch companion that never ran). Every nonzero exit fails the action. A missing probe cannot pass. A startup error such as `NodeAccountId not recognized: 0.0.2` stays red with
reason `unknown`; it does not automatically blame the SDK. Solo exiting with 2 (Solo 0.98.0 and later) means it
rejected the input: `invalid`. A failed Kind cluster creation is `environment`, whether the kit created the
local-only cluster or Falcon created `solo-cluster`: a deploy that fails and leaves no cluster failed before any
candidate pod existed.

A pod failure is `candidate` only when the failing container runs the candidate: a crash loop (including three
restarts during deployment with no `CrashLoopBackOff` between them, as a liveness probe causes), an OOM kill, an image
error, or staying unready for three minutes while every other container is Ready. A container runs the candidate when
it runs a candidate image or, in the consensus-node lane, when it is the `root-container` of a network node pod, where
Solo installs the candidate build. The same failure in any other container is `unknown`, except image errors, which
are `environment`. The js-sdk and solo candidates are npm packages, so no container runs them and those lanes never
report `candidate` from pod evidence.

## Test

```bash
npm test --prefix tck
```

The suite requires no dependency install. It tests real temporary npm installs and tarballs, HTTP mirror responses,
child-process termination, CLI failure reports and pod-watch negative controls. The dedicated GitHub workflow runs
these checks on `tck/` changes. Real deployment validation additionally needs the Docker environment above; unit
tests are not proof that the full network lane passes.
