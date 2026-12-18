// SPDX-License-Identifier: Apache-2.0

import {appendFileSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {Failure} from './contract.mjs';

// The bypass audit (tck/ADOPTION.md "Bypass audit"). Runs on a push to a branch the lane's ruleset protects and fails
// when the pushed commit was merged without a green lane and without a linked Solo issue. It reads only what a
// workflow token with contents, pull-requests and checks read can read: the ruleset's own bypass log is admin-only.
export class Audit {
  static EXIT = {bypass: 1, invalid: 2, environment: 3};
  // Same form as ADOPTION.md; any link to an existing Solo issue in the description counts.
  static LINK = /Solo TCK bypass: hiero-ledger\/solo#(\d+)\b/g;
  static DEFAULT_FILTER = String.raw`^docs/|\.md$`;

  static client(token, base, request = fetch) {
    const call = async url => {
      let response;
      try {
        response = await request(url.startsWith('https://') ? url : `${base}${url}`, {
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'x-github-api-version': '2022-11-28',
          },
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        throw new Failure('environment', `GitHub API ${url}: ${error.message}`);
      }
      if (response.status === 404) {
        return {response};
      }
      if (!response.ok) {
        throw new Failure('environment', `GitHub API ${url}: HTTP ${response.status}`);
      }
      return {response, body: await response.json()};
    };
    return {
      // undefined when GitHub answers 404
      async get(url) {
        const {body} = await call(url);
        return body;
      },
      // Follows `Link: rel="next"`; `key` names the array in an object-shaped page such as check-runs.
      async all(url, key) {
        const items = [];
        for (let next = url; next;) {
          const {response, body} = await call(next);
          if (!body) {
            throw new Failure('environment', `GitHub API ${next}: HTTP 404`);
          }
          items.push(...(key ? body[key] : body));
          next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
        }
        return items;
      },
    };
  }

  // GitHub evaluates the latest check run with the required name that exists when the merge happens. One that started
  // later, such as a re-run after the merge or this push's own lane run, did not decide the merge.
  static latest(checkRuns, at) {
    return checkRuns
      .filter(run => run.started_at && Date.parse(run.started_at) < Date.parse(at))
      .toSorted((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || b.id - a.id)[0];
  }

  // Docs only when every path, including the old name of a renamed file, matches the caller's `changes` filter.
  static docsOnly(files, changedFiles, filter) {
    if (files.length === 0 || files.length < changedFiles) {
      // GitHub lists at most 3000 files; a list it cut short cannot prove the rest are docs.
      return false;
    }
    return files.every(
      file => filter.test(file.filename) && (!file.previous_filename || filter.test(file.previous_filename)),
    );
  }

  static async audit(api, {repository, sha, pushedAt, check, filter, mergeQueue}) {
    const pulls = await api.get(`/repos/${repository}/commits/${sha}/pulls`);
    const pull = pulls?.find(candidate => candidate.merged_at && candidate.merge_commit_sha === sha);
    // The commit GitHub evaluated: the pull request's head, or the commit the merge queue tested, which is the one
    // pushed. A push without a pull request was evaluated on the pushed commit.
    const evaluated = pull && !mergeQueue ? pull.head.sha : sha;
    const at = pull ? pull.merged_at : pushedAt;
    const checkRun = Audit.latest(
      await api.all(
        `/repos/${repository}/commits/${evaluated}/check-runs?check_name=${encodeURIComponent(check)}&filter=all&per_page=100`,
        'check_runs',
      ),
      at,
    );
    const result = {
      commit: sha,
      pullRequest: pull?.number,
      evaluated,
      mergedAt: at,
      checkRun: checkRun && {
        id: checkRun.id,
        status: checkRun.status,
        conclusion: checkRun.conclusion,
        completedAt: checkRun.completed_at,
        url: checkRun.html_url,
      },
    };
    const finished = checkRun?.status === 'completed' && Date.parse(checkRun.completed_at) <= Date.parse(at);
    if (finished && checkRun.conclusion === 'success') {
      return {...result, outcome: 'green'};
    }
    if (!pull) {
      return {...result, outcome: 'unlinked'};
    }
    const details = await api.get(`/repos/${repository}/pulls/${pull.number}`);
    if (
      finished &&
      checkRun.conclusion === 'skipped' &&
      Audit.docsOnly(
        await api.all(`/repos/${repository}/pulls/${pull.number}/files?per_page=100`),
        details.changed_files,
        filter,
      )
    ) {
      return {...result, outcome: 'docs-only'};
    }
    // The description as it is now: the bypass group adds a missing link after the merge, then re-runs the audit.
    for (const [, number] of (details.body ?? '').matchAll(Audit.LINK)) {
      const issue = await api.get(`/repos/hiero-ledger/solo/issues/${number}`);
      if (issue && !issue.pull_request) {
        return {...result, outcome: 'linked', issue: Number(number)};
      }
    }
    return {...result, outcome: 'unlinked'};
  }

  static explain(result, check) {
    const pull = result.pullRequest ? `pull request #${result.pullRequest}` : 'a push without a pull request';
    const run = result.checkRun;
    const lane = run
      ? `\`${check}\` was ${run.status === 'completed' ? run.conclusion : run.status} on ${result.evaluated} at the merge (${run.url})`
      : `\`${check}\` had not started on ${result.evaluated} before the merge`;
    switch (result.outcome) {
      case 'green': {
        return `Not a bypass: ${pull} merged with ${lane}.`;
      }
      case 'docs-only': {
        return `Not a bypass: ${pull} changes only files the lane's filter skips, and ${lane}.`;
      }
      case 'linked': {
        return `Bypass linked: ${pull} merged while ${lane}. It links hiero-ledger/solo#${result.issue}.`;
      }
      default: {
        return result.pullRequest
          ? `Unlinked bypass: ${pull} merged while ${lane}. The bypass group adds ` +
              '`Solo TCK bypass: hiero-ledger/solo#<number>` to its description, linking the Solo issue, then ' +
              're-runs this job.'
          : `Unlinked bypass: ${result.commit} reached the branch as ${pull} while ${lane}. There is no ` +
              'description to link a Solo issue from; record the reason on the lane adoption issue.';
      }
    }
  }

  static inputs(arguments_, environment) {
    let values;
    try {
      ({values} = parseArgs({
        args: arguments_,
        options: {check: {type: 'string'}, filter: {type: 'string'}, 'merge-queue': {type: 'string'}},
      }));
    } catch (error) {
      throw new Failure('invalid', error.message);
    }
    if (!values.check) {
      throw new Failure('invalid', 'check, the lane job name the ruleset requires, is required.');
    }
    if (!['', 'true', 'false', undefined].includes(values['merge-queue'])) {
      throw new Failure('invalid', `merge-queue must be true or false, not ${values['merge-queue']}.`);
    }
    let filter;
    try {
      filter = new RegExp(values.filter || Audit.DEFAULT_FILTER);
    } catch (error) {
      throw new Failure('invalid', `filter is not a regular expression: ${error.message}`);
    }
    if (environment.GITHUB_EVENT_NAME !== 'push') {
      throw new Failure('invalid', `The bypass audit runs on push, not ${environment.GITHUB_EVENT_NAME}.`);
    }
    for (const name of ['GITHUB_TOKEN', 'GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_EVENT_PATH']) {
      if (!environment[name]) {
        throw new Failure('invalid', `${name} is not set.`);
      }
    }
    const event = JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH, 'utf8'));
    return {
      repository: environment.GITHUB_REPOSITORY,
      sha: environment.GITHUB_SHA,
      // A deleted branch has no commit to audit.
      deleted: event.deleted === true,
      // Seconds since the epoch: when the push reached GitHub, so before any of this push's check runs started.
      pushedAt: new Date(event.repository.pushed_at * 1000).toISOString(),
      check: values.check,
      filter,
      mergeQueue: values['merge-queue'] === 'true',
    };
  }

  static async main(arguments_, environment = process.env, request = fetch) {
    let code = 0;
    let message;
    try {
      const inputs = Audit.inputs(arguments_, environment);
      if (inputs.deleted) {
        message = `Nothing to audit: ${environment.GITHUB_REF} was deleted.`;
      } else {
        const api = Audit.client(
          environment.GITHUB_TOKEN,
          environment.GITHUB_API_URL || 'https://api.github.com',
          request,
        );
        const result = await Audit.audit(api, inputs);
        message = Audit.explain(result, inputs.check);
        code = result.outcome === 'unlinked' ? Audit.EXIT.bypass : 0;
      }
    } catch (error) {
      if (!(error instanceof Failure)) {
        throw error;
      }
      code = Audit.EXIT[error.reason];
      message = `The bypass audit could not run (${error.reason}): ${error.message}`;
    }
    (code === 0 ? console.log : console.error)(`Solo TCK bypass audit: ${message}`);
    if (environment.GITHUB_STEP_SUMMARY) {
      appendFileSync(environment.GITHUB_STEP_SUMMARY, `## Solo TCK bypass audit\n\n${message}\n`);
    }
    return code;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await Audit.main(process.argv.slice(2));
}
