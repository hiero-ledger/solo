# Adopting a Solo TCK lane as a required check

Every lane ends with the same rollout (design §14): the component team adds the caller workflow as a non-required
check, observes it, then asks CI and release engineering to make it required. This page is the part of that rollout
no single lane owns: the caller workflow rules, the fork policy, the observation gate, the bypass and its audit, and
where each reason is triaged. Lane specs say what a lane proves; this page says how a repository adopts it.

## Before a lane can start

* The kit release that adds the lane passed release verification (design §6.4). The observation window starts at
  the first run with that release's `uses:` pin, never with a branch or unreleased kit.
* No lane is made required while a failed candidate deploy is attributed away from `candidate`
  ([#6391](https://github.com/hiero-ledger/solo/issues/6391)). Observation can start before that.

## The caller workflow

The kit needs no secrets and only `contents: read`, so the same workflow runs for every pull request.

* **Triggers:** `pull_request` on `main` and `release/**`, and `push` on the same branches. The `push` runs are the
  `main` half of the observation gate and the lane's baseline (design §10.5). Never use `pull_request_target` or
  `workflow_run`: they run with the base repository's token and secrets, which the kit does not need.
* **No `paths` or `paths-ignore` on a required check.** A pull request that matches no path never starts the
  workflow, so the required check never reports and the pull request waits on "Expected" forever. To skip runs that
  cannot change the candidate, always start the workflow and decide in a first job; a job skipped by `if:` reports
  success and satisfies the required check:

  ```yaml
  permissions:
    contents: read
    pull-requests: read

  jobs:
    changes:
      runs-on: ubuntu-latest
      outputs:
        candidate: ${{ steps.files.outputs.candidate }}
      steps:
        - id: files
          env:
            GH_TOKEN: ${{ github.token }}
            NUMBER: ${{ github.event.pull_request.number }}
          run: |
            candidate=true
            if [[ -n "${NUMBER}" ]]; then
              # a renamed file counts under both names: moving a source file into docs/ still changes the build
              gh api --paginate "repos/${GITHUB_REPOSITORY}/pulls/${NUMBER}/files" \
                --jq '.[] | .filename, (.previous_filename // empty)' > files
              grep -qvE '^docs/|\.md$' files || candidate=false
            fi
            echo "candidate=${candidate}" >> "${GITHUB_OUTPUT}"

    solo-tck:
      name: Solo TCK (mirror node)
      needs: changes
      # also runs when `changes` failed: a skipped job would satisfy the required check without the lane running
      if: ${{ !cancelled() && needs.changes.outputs.candidate != 'false' }}
      # ...
  ```

  Keep the filter to files that cannot reach the candidate build. When in doubt, run the lane.
* **Job name:** the required check is matched by name, so the `name:` of the lane job is fixed once the check is
  required. Renaming it silently drops the requirement until the ruleset is updated.
* **Merge queue:** none of the consuming repositories uses one today. A repository that enables one adds the
  `merge_group` trigger in the same change, or every queued pull request waits on the check.
* **Runner and deadline:** a runner with at least 6 CPUs, 12 GiB RAM and 20 GiB free disk (see the table below), and
  `timeout-minutes: 30` on the job, build included (design §9).

## Fork pull requests

The lane runs on a fork's pull request exactly as on a branch of the repository: `pull_request` trigger, read-only
`GITHUB_TOKEN`, no secrets, no step that writes anywhere. A required check that skips forks would block every fork
pull request, so there is no fork exception.

* The repository's existing fork controls apply unchanged, for example GitHub's approval for first-time
  contributors' workflow runs.
* Steps that need secrets stay out of the lane job. Repositories that log in to Docker Hub for rate limits only on
  their own branches keep doing so; a fork run then pulls anonymously, and a rate-limited pull is reported as
  `environment`.
* The fork's code builds the candidate on the repository's runner, as every other CI job of these repositories
  already does. A runner group that does not allow public-fork jobs cannot host a required lane.

## Per repository

The status-check rulesets below were read from the GitHub API on 2026-12-04. The rulesets' bypass actors and admins
are visible only to repository admins, so they are confirmed with each repository's admins.

| Repository | Lane | Runners that already deploy Solo there | Existing status-check ruleset | Merge queue |
| --- | --- | --- | --- | --- |
| `hiero-sdk-js` | `js-sdk` | `hiero-client-sdk-linux-large` (`build.yml`) | 650010 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-mirror-node` | `mirror-node` | `hiero-mirror-node-linux-large` (`wrb-differential.yaml`) | 613873 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-json-rpc-relay` | `relay` | `hiero-smart-contracts-linux-large` (`acceptance-workflow.yml`) | 864354 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-consensus-node` | `consensus-node` | `hl-cn-*-lin-lg`, for example `hl-cn-mn-regression-lin-lg` (`820-call-mirror-node-regression.yaml`) | 498478 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-block-node` | `block-node` | `hl-bn-lin-lg` (`solo-e2e-test.yml`) | 780873 `[Branch] Layer 4: Test Status Check Requirements` | no |

Each of these rulesets targets the default branch and `release/**`. The lane gets a ruleset of its own with the same
targets (see [Making it required](#making-it-required)); the existing ruleset is not changed. For each repository, CI
and release engineering confirm that the runner meets the size above, accepts pull request jobs from forks, and has
capacity for one more job per pull request and per `main` push.

## Observation gate

Copy this checklist into the lane's adoption issue and fill it from the lane's runs:

```markdown
- [ ] Kit pin: `hiero-ledger/solo/tck@<sha>` (Solo `<version>`), a release that passed verification
- [ ] Window start (first run with that pin): <date>
- [ ] At least 10 working days since the start: <end date>
- [ ] At least 20 completed attempts of the lane job, on pull requests and on `main` pushes: <PR> + <main>
- [ ] No false red: every red attempt below is attributed, and none is a red that no fix to the candidate would clear
- [ ] 90th percentile lane job time under 30 minutes, build included: <p90>
- [ ] Memory ceilings recalibrated to this window's highest `main` peak per candidate container plus 25%: <kit pin>
- [ ] Reviewed by the component team: <name>, <date>

| Run and attempt | Event | Reason | Attribution | Linked issue |
| --- | --- | --- | --- | --- |
```

A false red is any red that no fix to the candidate would clear, whatever its reason: an `environment` failure that a
re-run clears counts, because that is what a required check would have blocked. A red the candidate caused is not a
false red. Any change of kit pin restarts the window.

The gate counts attempts of the lane job, not workflow runs:

* **The lane job, by name.** A run whose lane was skipped by the `changes` filter is green without the lane having
  run, so it is not counted.
* **Every attempt.** A re-run replaces the run's conclusion with the latest attempt's, so a green re-run would hide
  the red attempt before it. Each attempt counts on its own.
* **`main` pushes only.** The workflow also runs on pushes to `release/**`; those are neither pull requests nor
  `main`, so they do not count toward the `main` runs.

The counts and the 90th percentile come from the lane job's attempts. The lane job's time includes the build; the
`changes` job before it takes seconds.

```bash
repo=hiero-ledger/<repo>
job='<lane job name>' # the lane job's `name:`, for example 'Solo TCK (mirror node)'
gh api --paginate -X GET "repos/${repo}/actions/workflows/solo-tck.yaml/runs" \
  -f created='>=<window start>' -f per_page=100 \
  --jq '.workflow_runs[] | select(.event == "pull_request" or (.event == "push" and .head_branch == "main"))
        | "\(.id) \(.run_attempt) \(.event)"' |
  while read -r id attempts event; do
    for ((attempt = 1; attempt <= attempts; attempt++)); do
      gh api "repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs" \
        --jq ".jobs[] | {run: ${id}, event: \"${event}\", name, conclusion, started_at, completed_at}"
    done
  done |
  jq -s --arg job "${job}" '
    [unique_by([.run, .name, .started_at])[]
     | select(.name == $job and (.conclusion | IN("success", "failure", "timed_out")))
     | {event, conclusion, minutes: (((.completed_at | fromdate) - (.started_at | fromdate)) / 60)}]
    | {attempts: length, pullRequests: map(select(.event == "pull_request")) | length,
       main: map(select(.event == "push")) | length, red: map(select(.conclusion != "success")) | length,
       p90: (map(.minutes) | sort | .[((length * 0.9) | ceil) - 1])}'
```

"Re-run failed jobs" lists the jobs it did not re-run under the new attempt too, with a new job id but the same start
time, so the attempts are de-duplicated by run, job name and start time.

## Making it required

When the gate is met, the component team asks CI and release engineering for one change: a new ruleset dedicated to
the lane, with the same targets as the repository's existing status-check ruleset above. It requires only the lane
job's check name, and its only bypass actor is that repository's bypass group (below), with mode "pull requests
only". The existing ruleset is not changed, so the bypass group can bypass the lane and nothing else, and the lane
ruleset's rule insights list only lane bypasses. The ruleset and its bypass actor are created together; a required
lane is never live without its bypass group.

## Triage routing

Every reason fails the check; the reason only says who looks first (design §10.2 and §14).

| Reason | Exit | First triage | Next step |
| --- | --- | --- | --- |
| `candidate` | 1 | The component team | Fix the pull request. If the team disputes it, compare with the lane's baseline (design §10.5) |
| `invalid` | 2 | The caller | Fix the workflow's inputs or overrides |
| `environment` | 3 | The pull request's author | Re-run the failed job. A repeat goes to CI and release engineering |
| `kit` | 4 | The Solo team | Open a Solo issue with the body from the job summary |
| `unknown` | 5 | The Solo team | Compare with the baseline, then open a Solo issue; the Solo team attributes it |
| `solo` | 6 | The Solo team | Open a Solo issue with the body from the job summary |

The job summary of every failed run has a ready-to-file Solo issue body. The kit never files issues itself.

**Fix target.** For a failure attributed to Solo or the kit, the Solo team aims for a fix or workaround within two
working days of the Solo issue being opened. This is a target, not a guarantee, and it is adjusted with experience.
The fix reaches callers through a Solo release, or sooner by the caller pinning the fix's full Solo commit as
`solo-version` (design §5.2).

## Bypass

Each consuming repository has a small bypass group: a GitHub team with the component's tech lead and at most two
maintainers. Only that group can merge a pull request whose lane is red, and the check stays red: a bypass is a
repository decision, not a kit outcome.

A bypass is legitimate only when all of these hold:

* The failure is not the candidate's: its reason is `kit`, `solo` or `unknown`, or it is a `candidate` the team
  disputes and the lane's baseline is red for the same failure.
* An `environment` failure was re-run first and failed again.
* A Solo issue exists with the body from the job summary.
* The pull request's description links that issue in this form: `Solo TCK bypass: hiero-ledger/solo#<number>`.

A bypass is not the path for a planned break, where the component change needs a Solo change. There, Solo merges its
change first and the component pull request pins `solo-version` to that commit until it is released (design §10.5).

## Bypass audit

Every bypass must be traceable to a Solo issue. GitHub records bypasses in the ruleset's rule insights, which only
repository admins can read, so the audit uses what any workflow can read: a pull request that was merged while its
required lane was not green can only have been merged through a bypass.

The kit provides the audit as a second action, `hiero-ledger/solo/tck/audit`, pinned to the same Solo commit as the
lane. The caller workflow runs it in its own job on each `push`, beside the lane, from the day the lane is added, so
the audit is proven before the lane becomes required:

```yaml
  bypass-audit:
    name: Solo TCK bypass audit
    if: ${{ github.event_name == 'push' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
      checks: read
    steps:
      - uses: hiero-ledger/solo/tck/audit@<same SHA as the lane>
        with:
          check: Solo TCK (mirror node) # the lane job's `name:`
          filter: '^docs/|\.md$' # the `changes` job's filter, as a JavaScript regular expression
          # merge-queue: 'true' # only on a branch that uses a merge queue
```

The audit finds the pull request whose merge commit is the pushed commit and reads the lane's check run on the commit
GitHub evaluated for the merge: the pull request's last head commit or, with `merge-queue: 'true'`, the pushed commit
itself, which is the commit the queue tested. Like GitHub, it takes the latest check run with the lane job's name that
had started before the merge; a re-run after the merge, or the lane run of the push itself, did not decide it. The
merge was not a bypass when that check run finished before the merge and:

* succeeded, or
* was skipped, and the pull request's files, including the old name of a renamed file, all match `filter`. A skip the
  filter does not explain counts as not green, and so does a file list GitHub cut short at 3000 files.

Otherwise, if the pull request's description has no `Solo TCK bypass: hiero-ledger/solo#<number>` link to an existing
issue (not a pull request), the audit job fails. A red audit on `main` is visible to the repository and is the trigger
for the bypass group to add the link and re-run the audit job, which reads the description as it is then.

A commit pushed without a pull request is read the same way on the pushed commit, against the time of the push. It
fails the audit unless the lane was green on it before the push: there is no description to link an issue from, so
the reason goes on the lane's adoption issue. The bypass group's "pull requests only" mode means it cannot be one of
theirs.

The audit fails with exit 1 for an unlinked bypass, 2 for invalid inputs (including any event but `push`) and 3 when
the GitHub API cannot be read; a re-run settles the last.
