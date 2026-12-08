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
              gh api --paginate "repos/${GITHUB_REPOSITORY}/pulls/${NUMBER}/files" --jq '.[].filename' > files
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

| Repository | Lane | Runners that already deploy Solo there | Ruleset for the required check | Merge queue |
| --- | --- | --- | --- | --- |
| `hiero-sdk-js` | `js-sdk` | `hiero-client-sdk-linux-large` (`build.yml`) | 650010 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-mirror-node` | `mirror-node` | `hiero-mirror-node-linux-large` (`wrb-differential.yaml`) | 613873 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-json-rpc-relay` | `relay` | `hiero-smart-contracts-linux-large` (`acceptance-workflow.yml`) | 864354 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-consensus-node` | `consensus-node` | `hl-cn-*-lin-lg`, for example `hl-cn-mn-regression-lin-lg` (`820-call-mirror-node-regression.yaml`) | 498478 `[Branch] Layer 4: Test Status Check Requirements` | no |
| `hiero-block-node` | `block-node` | `hl-bn-lin-lg` (`solo-e2e-test.yml`) | 780873 `[Branch] Layer 4: Test Status Check Requirements` | no |

Each of these rulesets targets the default branch and `release/**`. For each repository, CI and release engineering
confirm that the runner meets the size above, accepts pull request jobs from forks, and has capacity for one more job
per pull request and per `main` push.

## Observation gate

Copy this checklist into the lane's adoption issue and fill it from the lane's runs:

```markdown
- [ ] Kit pin: `hiero-ledger/solo/tck@<sha>` (Solo `<version>`), a release that passed verification
- [ ] Window start (first run with that pin): <date>
- [ ] At least 10 working days since the start: <end date>
- [ ] At least 20 runs, on pull requests and on `main`: <PR runs> + <main runs>
- [ ] No false red: every red run below is attributed, and none is a red that no fix to the candidate would clear
- [ ] 90th percentile full-workflow time under 30 minutes, build included: <p90>
- [ ] Reviewed by the component team: <name>, <date>

| Run | Event | Reason | Attribution | Linked issue |
| --- | --- | --- | --- | --- |
```

A false red is any red that no fix to the candidate would clear, whatever its reason: an `environment` failure that a
re-run clears counts, because that is what a required check would have blocked. A red the candidate caused is not a
false red. Any change of kit pin restarts the window.

The counts and the 90th percentile come from the workflow's runs:

```bash
gh run list --repo hiero-ledger/<repo> --workflow solo-tck.yaml --created ">=<window start>" --limit 200 \
  --json event,conclusion,startedAt,updatedAt \
  --jq '[.[] | select(.conclusion | IN("success", "failure", "timed_out"))
         | {event, conclusion, minutes: (((.updatedAt | fromdate) - (.startedAt | fromdate)) / 60)}]
        | {runs: length, pullRequests: map(select(.event == "pull_request")) | length,
           main: map(select(.event == "push")) | length, red: map(select(.conclusion != "success")) | length,
           p90: (map(.minutes) | sort | .[((length * 0.9) | ceil) - 1])}'
```

## Making it required

When the gate is met, the component team asks CI and release engineering for one ruleset change: add the lane job's
check name to the repository's ruleset above, and add that repository's bypass group (below) as a bypass actor with
mode "pull requests only". Both happen in the same change; a required lane is never live without its bypass group.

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

On each `push` to `main` or `release/**`, the caller workflow runs an audit job that finds the merged pull request
for the pushed commit and reads the lane's check run on that pull request's head commit. If the check run did not
succeed and the pull request's description has no `Solo TCK bypass: hiero-ledger/solo#<number>` link to an
existing issue, the audit job fails. A red audit on `main` is visible to the repository and is the trigger for the
bypass group to add the link. The audit needs only `contents: read`, `pull-requests: read` and `checks: read`.

The kit provides this job; it is added before the first lane becomes required.
