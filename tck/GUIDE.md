# Solo TCK user guide

This guide is for the teams whose components Solo deploys: the JavaScript SDK, Mirror Node, JSON-RPC Relay, Block
Node and Consensus Node. It shows how to add your component's lane to your repository's CI, how to read a failure,
and how a lane becomes a required check. The [README](README.md) is the reference for the runner contract, and each
[lane spec](specs/) says exactly what your lane proves.

## What a lane does

On every pull request, your CI builds the candidate (your component, from the pull request's commit) and hands it
to the kit's GitHub Action. The kit:

1. checks the inputs before anything is deployed;
2. creates a fresh Kind cluster and deploys your candidate with Solo, next to released versions of every other
   component;
3. proves the running component is your build, not a default image;
4. sends real transactions through the network and reads them back;
5. writes a result file, JUnit and a job summary, and deletes the cluster.

A red run means your candidate does not work in a Solo deployment. The reason (below) says who looks first.

## Pick your lane

| Your component | Lane | What you build | Inputs |
| --- | --- | --- | --- |
| JavaScript SDK | `js-sdk` | `pnpm pack` tarballs of the SDK, proto and cryptography packages | `candidate-packages` |
| Mirror Node | `mirror-node` | the six module images, a `docker save` archive of them, the `charts` folder | `candidate-version`, `candidate-image`, `candidate-archive`, `candidate-chart-dir` |
| JSON-RPC Relay | `relay` | the image from the repository's `Dockerfile`, its archive, the `charts` folder | `candidate-version`, `candidate-image`, `candidate-archive`, `candidate-chart-dir` |
| Block Node | `block-node` | the `-solo-dev` image, its archive, the `charts` folder | `candidate-version`, `candidate-image`, `candidate-archive`, `candidate-chart-dir` |
| Consensus Node | `consensus-node` | the built `data` folder (`apps/*.jar` and `lib/*.jar`) | `candidate-version`, `candidate-build-path` |

A lane rejects another lane's inputs, an override of its own component, and an override of a component it does not
deploy. The `solo` lane exists too, but only Solo's own CI runs it.

## Build a candidate the kit accepts

**Version.** Give the candidate a semver version that no registry has, unique to the run, and build it with that
version: `<next release>-tck.<run id>.<run attempt>`, for example `0.168.0-tck.38712.1`. In a workflow:

```bash
version="${base}-tck.${GITHUB_RUN_ID}.${GITHUB_RUN_ATTEMPT}"
```

Why it matters:

* The kit loads your images with `imagePullPolicy: Never` into a fresh cluster, so a container with a tag no registry
  has can only be your build.
* The `-tck` pre-release sorts below the release it leads to, so Solo's version gates treat your candidate as the
  next release.

**Build with the version; never retag.** A Block Node image installs the application under a path named for the
version it was built with. Retag a Block Node image and it starts but never serves, and its liveness probe restarts
it until the run fails with `candidate`. The Mirror Node tolerates a retag, but every lane follows the same rule.

**Charts.** The image lanes need your checkout's `charts` folder. Solo uses your version as the chart version too,
and no published chart has a per-run version.

Lane by lane:

* **js-sdk:** build, then pack each workspace package. `pnpm pack` turns `workspace:*` into real versions.

  ```bash
  task build
  for directory in packages/proto packages/cryptography .; do
    (cd "${directory}" && pnpm pack --pack-destination "${RUNNER_TEMP}/candidate")
  done
  ```

* **mirror-node:** build all six module images. Solo expands `candidate-image` into one image per module, and turns
  the monitor off, but every module must be in the archive.

  ```bash
  images=()
  tasks=()
  for module in importer grpc rest rest-java web3 monitor; do
    tasks+=(":${module}:dockerBuild")
    images+=("gcr.io/mirrornode/hedera-mirror-${module}:${version}")
  done
  ./gradlew -PimageTag="${version}" -x :rest:monitoring:dockerBuild "${tasks[@]}"
  docker save -o "${RUNNER_TEMP}/candidate.tar" "${images[@]}"
  helm dependency update charts/hedera-mirror
  ```

  `candidate-image` is the prefix: `gcr.io/mirrornode/hedera-mirror:<version>`.

* **relay:** build the repository's `Dockerfile` once, tagged with the version. Solo runs the same image for the HTTP
  relay and the WebSocket server. Save it with `docker save`.
* **block-node:** build the `-solo-dev` image with `./gradlew :app:createDockerImage`. It bundles the plugins Solo's
  deployment needs; the plain image starts without them. Pass the checkout's `charts` folder: Solo installs
  `charts/block-node-server` and runs `helm dependency update`, so the chart's other dependencies must be reachable.
* **consensus-node:** pass the built `data` folder, holding `apps/*.jar` and `lib/*.jar`, built with the candidate
  version. The candidate is not an image: Solo installs the jars into the node pods of its own runtime image.

Your lane spec lists everything P1 checks before deploying, and each check that rejects an input exits 2.

## Call the action

A complete Mirror Node job. The other image lanes differ only in the build step and the image reference.

```yaml
jobs:
  solo-tck:
    runs-on: <a runner with 6 CPUs, 12 GiB of memory for Docker and 20 GiB of free disk>
    timeout-minutes: 30
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@<sha> # <version>
      - name: Build the candidate
        run: |
          # The mirror-node build above, writing CANDIDATE_VERSION to "${GITHUB_ENV}".
      - name: Solo TCK
        uses: hiero-ledger/solo/tck@<verified Solo release SHA> # v<Solo release>
        with:
          component: mirror-node
          candidate-version: ${{ env.CANDIDATE_VERSION }}
          candidate-image: gcr.io/mirrornode/hedera-mirror:${{ env.CANDIDATE_VERSION }}
          candidate-archive: ${{ runner.temp }}/candidate.tar
          candidate-chart-dir: charts
```

The kit needs no secrets and only `contents: read`. It runs on Linux runners with Docker, Kind and kubectl installed;
it selects Node 22 itself. The job's 30 minutes include your build. [ADOPTION.md](ADOPTION.md#the-caller-workflow)
has the triggers and the `paths` rules a required check needs.

Optional inputs:

* `solo-version`: the Solo release to deploy with. Leave it out to use the default the kit release verified. Only a
  release in that kit's `supported` list, or a full Solo commit SHA, is accepted.
* `consensus-node-version`, `mirror-node-version`: deploy a newer released companion than Solo's default, when your
  `main` already needs one. The result records every override.
* `companion-builds`: deploy a branch build of a companion (below).
* `artifact-name`: needed only when one workflow run calls the kit more than once.

## Deploy a branch build of a companion

When your change needs an unreleased build of another component, supply it in a `companion-builds` manifest. For
example, a Mirror Node pull request that needs a Consensus Node branch:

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

```yaml
      - name: Solo TCK
        uses: hiero-ledger/solo/tck@<verified Solo release SHA> # v<Solo release>
        with:
          component: mirror-node
          # ...the candidate inputs as above
          companion-builds: companions.json
```

Paths resolve relative to the manifest. A Mirror Node companion takes `image`, `archive` and `chartDir` instead of
`buildPath`. The kit accepts only the companions your lane deploys, never your own component, and nothing that is not
a build: the manifest is not a way to pass Helm values or Solo flags. After deploying, the kit proves every companion
runs the artifact you supplied. The [README](README.md#branch-built-companions) lists every rule.

## Pin and bump the action

* **Pin the commit SHA of a verified Solo release**, with the release in a comment:
  `uses: hiero-ledger/solo/tck@<SHA> # v0.103.0`. Each Solo release's notes have a Solo TCK section with the exact
  line. Never pin a branch, a tag name or an unreleased commit: only a verified release's SHA is known to work.
* **Let Dependabot bump it**, with the `github-actions` ecosystem, like any other action. A bump can change the
  probes, the memory ceilings and the default Solo release; the release notes list what changed.
* A released pin never changes underneath you. A kit fix reaches you through a new Solo release and a bump, or
  sooner by passing the fix's full Solo commit SHA as `solo-version`.

## Read a failure

The job summary shows the outcome, the reason, every probe and, on a failure, a ready-to-file issue body. The
uploaded artifact (`solo-tck-<lane>-<attempt>`, or your `artifact-name`) holds:

* `tck-result.json`: the inputs, what ran (every container image, chart versions, your candidate's identity), each
  probe's result and the memory peaks;
* `junit.xml`: one test case per probe;
* `summary.md`, the logs of every stage, and Solo's own logs.

The reason says who looks first. Every reason fails the check.

| Reason | Exit | What it means | Who looks first |
| --- | --- | --- | --- |
| `candidate` | 1 | Your candidate failed: it crash-looped, was OOM-killed, exceeded its memory ceiling, stayed unready, did not run your build, or failed a probe only it answers | You: fix the pull request. If you dispute it, compare with the lane's nightly baseline |
| `invalid` | 2 | An input or override was rejected before deploying, or Solo rejected the combination | You: fix the workflow's inputs |
| `environment` | 3 | The runner or the network failed: preflight, Kind, an image pull of a non-candidate image, a dropped port-forward | The author: re-run. A repeat goes to CI and release engineering |
| `kit` | 4 | The kit itself failed | The Solo team: open a Solo issue with the body from the summary |
| `unknown` | 5 | The run failed and the evidence names nobody: a companion failed, or a probe failed that your candidate does not answer alone | The Solo team: compare with the nightly baseline, then open a Solo issue |
| `solo` | 6 | Solo did not deploy what it was given: a supplied companion never ran | The Solo team: open a Solo issue |

Each lane spec has an Attribution table with the exact evidence for each reason in that lane. The **baseline** is
the nightly run in Solo's CI with your component's latest release as the candidate: if it is red too, your change is
probably not the cause.

## Adopt the lane

The full path is in [ADOPTION.md](ADOPTION.md). In short:

1. Wait for a verified Solo release whose kit has your lane, and pin it.
2. Add the job as a **non-required** check, on pull requests and on pushes to `main`.
3. Observe it: at least 10 working days and 20 runs, no false red (a red that no fix to your candidate would clear),
   and a 90th percentile job time under 30 minutes. Record each run in the checklist from ADOPTION.md; any change of
   kit pin restarts the window.
4. Ask CI and release engineering for a ruleset that requires the job, with your team's bypass group as its only
   bypass actor.

## Non-goals

The kit proves that your candidate works when Solo deploys it. It does not:

* test a JDK matrix: every lane runs the JDK its component's image or Solo's runtime image ships;
* run against a public ledger: every run deploys its own network and deletes it;
* have an Explorer lane: the Explorer runs only as a released companion of the `mirror-node` lane;
* certify conformance beyond its probes, replace your own tests, or file issues on its own.

## Getting help

Open an issue in [hiero-ledger/solo](https://github.com/hiero-ledger/solo/issues) with the body from the job
summary, and attach `tck-result.json`.
