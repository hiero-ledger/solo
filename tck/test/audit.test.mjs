// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Audit} from '../src/audit.mjs';

const repository = 'hiero-ledger/hiero-mirror-node';
const check = 'Solo TCK (mirror node)';
const pushed = 'a'.repeat(40);
const head = 'b'.repeat(40);
const mergedAt = '2026-12-10T12:00:00Z';
const pushedAt = Date.parse('2026-12-10T12:00:02Z') / 1000;

function checkRun(id, conclusion, startedAt, completedAt = startedAt) {
  return {
    id,
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
    started_at: startedAt,
    completed_at: conclusion ? completedAt : undefined,
    html_url: `https://github.com/${repository}/runs/${id}`,
  };
}

// A merged pull request #42 whose squash commit is the pushed commit; `routes` adds or replaces API paths.
function routes({checkRuns = [], body = '', files = [{filename: 'src/main.rs'}], changedFiles, extra = {}} = {}) {
  return {
    [`/repos/${repository}/commits/${pushed}/pulls`]: [
      {number: 42, merged_at: mergedAt, merge_commit_sha: pushed, head: {sha: head}},
    ],
    [`/repos/${repository}/commits/${head}/check-runs`]: {check_runs: checkRuns},
    [`/repos/${repository}/pulls/42`]: {number: 42, body, changed_files: changedFiles ?? files.length},
    [`/repos/${repository}/pulls/42/files`]: files,
    ...extra,
  };
}

// A paginated route is an array of pages built by page(); everything else is one page. Unknown paths answer 404.
function page(body) {
  return {page: body};
}

async function run(api, {event = 'push', arguments_ = ['--check', check], payload = {}} = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'solo-tck-audit-'));
  const eventPath = path.join(directory, 'event.json');
  writeFileSync(eventPath, JSON.stringify({repository: {pushed_at: pushedAt}, ...payload}));
  const summary = path.join(directory, 'summary.md');
  writeFileSync(summary, '');
  const requests = [];
  const request = async url => {
    requests.push(url);
    const parsed = new URL(url);
    const route = api[parsed.pathname];
    if (route === undefined) {
      return new Response('{"message":"Not Found"}', {status: 404});
    }
    if (route instanceof Response) {
      return route;
    }
    if (Array.isArray(route) && route[0]?.page) {
      const index = Number(parsed.searchParams.get('page') ?? 1);
      const headers =
        index < route.length ? {link: `<${url.replace(/&page=\d+/, '')}&page=${index + 1}>; rel="next"`} : {};
      return Response.json(route[index - 1].page, {headers});
    }
    return Response.json(route);
  };
  const code = await Audit.main(
    arguments_,
    {
      GITHUB_EVENT_NAME: event,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_TOKEN: 'token',
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: pushed,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_STEP_SUMMARY: summary,
    },
    request,
  );
  return {code, summary: readFileSync(summary, 'utf8'), requests};
}

test('a merge with a green lane on the pull request head is not a bypass', async () => {
  const {code, summary, requests} = await run(
    routes({checkRuns: [checkRun(1, 'success', '2026-12-10T11:30:00Z', '2026-12-10T11:50:00Z')]}),
  );
  assert.equal(code, 0);
  assert.match(summary, /Not a bypass: pull request #42 merged with `Solo TCK \(mirror node\)` was success/);
  assert.ok(requests.some(url => url.includes(`/commits/${head}/check-runs?check_name=Solo%20TCK%20(mirror%20node)`)));
  assert.ok(!requests.some(url => url.includes('/pulls/42/files')), 'a green lane needs no file list');
});

test('the lane is read as it was at the merge, not as a later re-run left it', async () => {
  const rerunAfterMerge = await run(
    routes({
      checkRuns: [
        checkRun(1, 'failure', '2026-12-10T11:30:00Z', '2026-12-10T11:50:00Z'),
        checkRun(2, 'success', '2026-12-10T12:05:00Z', '2026-12-10T12:25:00Z'),
      ],
    }),
  );
  assert.equal(rerunAfterMerge.code, Audit.EXIT.bypass);
  assert.match(
    rerunAfterMerge.summary,
    /Unlinked bypass: pull request #42 merged while `Solo TCK \(mirror node\)` was failure/,
  );

  const stillRunningAtMerge = await run(
    routes({checkRuns: [checkRun(1, 'success', '2026-12-10T11:50:00Z', '2026-12-10T12:10:00Z')]}),
  );
  assert.equal(stillRunningAtMerge.code, Audit.EXIT.bypass, 'a run that finished after the merge did not decide it');

  const neverStarted = await run(routes());
  assert.equal(neverStarted.code, Audit.EXIT.bypass);
  assert.match(neverStarted.summary, /had not started on b{40} before the merge/);
});

test('a skipped lane is green only when the pull request changes docs alone', async () => {
  const skipped = [checkRun(1, 'skipped', '2026-12-10T11:30:00Z')];
  const documentation = await run(
    routes({checkRuns: skipped, files: [{filename: 'docs/guide.md'}, {filename: 'README.md'}]}),
  );
  assert.equal(documentation.code, 0);
  assert.match(documentation.summary, /Not a bypass: pull request #42 changes only files the lane's filter skips/);

  const source = await run(routes({checkRuns: skipped, files: [{filename: 'docs/guide.md'}, {filename: 'src/a.rs'}]}));
  assert.equal(source.code, Audit.EXIT.bypass, 'a skip the filter does not explain is not green');

  const moved = await run(
    routes({checkRuns: skipped, files: [{filename: 'docs/a.rs', previous_filename: 'src/a.rs', status: 'renamed'}]}),
  );
  assert.equal(moved.code, Audit.EXIT.bypass, 'moving a source file into docs/ still changes the build');

  const cutShort = await run(routes({checkRuns: skipped, files: [{filename: 'docs/guide.md'}], changedFiles: 3001}));
  assert.equal(cutShort.code, Audit.EXIT.bypass, 'a file list GitHub cut short cannot prove the rest are docs');

  const ownFilter = await run(routes({checkRuns: skipped, files: [{filename: 'charts/README.txt'}]}), {
    arguments_: ['--check', check, '--filter', String.raw`^charts/.*\.txt$`],
  });
  assert.equal(ownFilter.code, 0, 'the caller passes the same filter as its changes job');
});

test('a bypass passes the audit once its description links an existing Solo issue', async () => {
  const red = [checkRun(1, 'failure', '2026-12-10T11:30:00Z')];
  const issue = {'/repos/hiero-ledger/solo/issues/6600': {number: 6600}};
  const pullRequest = {'/repos/hiero-ledger/solo/issues/6601': {number: 6601, pull_request: {}}};

  const linked = await run(
    routes({checkRuns: red, body: 'Kit bug.\n\nSolo TCK bypass: hiero-ledger/solo#6600\n', extra: issue}),
  );
  assert.equal(linked.code, 0);
  assert.match(linked.summary, /Bypass linked: pull request #42 merged while .* links hiero-ledger\/solo#6600/);

  const pullFirst = await run(
    routes({
      checkRuns: red,
      body: 'Solo TCK bypass: hiero-ledger/solo#6601\nSolo TCK bypass: hiero-ledger/solo#6600',
      extra: {...issue, ...pullRequest},
    }),
  );
  assert.equal(pullFirst.code, 0, 'a link to a pull request is skipped, the issue after it counts');

  for (const body of [
    'Solo TCK bypass: hiero-ledger/solo#6601',
    'Solo TCK bypass: hiero-ledger/solo#9999',
    'See hiero-ledger/solo#6600',
    null, // GitHub's body for an empty description
  ]) {
    const {code, summary} = await run(routes({checkRuns: red, body, extra: {...issue, ...pullRequest}}));
    assert.equal(code, Audit.EXIT.bypass, `${body} is not a link to an existing issue`);
    assert.match(summary, /adds `Solo TCK bypass: hiero-ledger\/solo#<number>` to its description/);
  }
});

test('a push without a pull request is read on the pushed commit and cannot be linked', async () => {
  const api = {
    [`/repos/${repository}/commits/${pushed}/pulls`]: [],
    // the lane this push started, after the push reached GitHub
    [`/repos/${repository}/commits/${pushed}/check-runs`]: {
      check_runs: [checkRun(7, 'success', '2026-12-10T12:00:10Z', '2026-12-10T12:20:00Z')],
    },
  };
  const unchecked = await run(api);
  assert.equal(unchecked.code, Audit.EXIT.bypass);
  assert.match(unchecked.summary, /reached the branch as a push without a pull request .* no description to link/);

  api[`/repos/${repository}/commits/${pushed}/check-runs`].check_runs.push(
    checkRun(3, 'success', '2026-12-10T11:00:00Z', '2026-12-10T11:20:00Z'),
  );
  const checkedBefore = await run(api);
  assert.equal(checkedBefore.code, 0, 'a commit with a green lane before the push was not a bypass');
});

test('with a merge queue the lane is read on the pushed commit the queue tested', async () => {
  const api = routes({
    checkRuns: [checkRun(1, 'success', '2026-12-10T11:30:00Z')],
    extra: {
      [`/repos/${repository}/commits/${pushed}/check-runs`]: {
        check_runs: [
          checkRun(5, 'failure', '2026-12-10T11:40:00Z', '2026-12-10T11:55:00Z'),
          // this push's own lane run starts after the merge and is ignored
          checkRun(6, 'success', '2026-12-10T12:00:10Z'),
        ],
      },
    },
  });
  const {code, requests} = await run(api, {arguments_: ['--check', check, '--merge-queue', 'true']});
  assert.equal(code, Audit.EXIT.bypass, 'the queue run failed, whatever the pull request head showed');
  assert.ok(!requests.some(url => url.includes(`/commits/${head}/`)));
});

test('check runs are read across pages', async () => {
  const api = routes({
    extra: {
      [`/repos/${repository}/commits/${head}/check-runs`]: [
        page({check_runs: [checkRun(1, 'failure', '2026-12-10T11:00:00Z')]}),
        page({check_runs: [checkRun(2, 'success', '2026-12-10T11:30:00Z', '2026-12-10T11:50:00Z')]}),
      ],
    },
  });
  const {code, requests} = await run(api);
  assert.equal(code, 0);
  assert.equal(requests.filter(url => url.includes('/check-runs')).length, 2);
});

test('inputs and GitHub failures are reported apart from a bypass', async () => {
  const notPush = await run(routes(), {event: 'pull_request'});
  assert.equal(notPush.code, Audit.EXIT.invalid);
  assert.match(notPush.summary, /runs on push, not pull_request/);

  for (const arguments_ of [[], ['--check', check, '--merge-queue', 'yes'], ['--check', check, '--filter', '(']]) {
    const {code} = await run(routes(), {arguments_});
    assert.equal(code, Audit.EXIT.invalid, `${arguments_.join(' ')} is rejected`);
  }

  const deleted = await run(routes(), {payload: {deleted: true}});
  assert.equal(deleted.code, 0);
  assert.equal(deleted.requests.length, 0);

  const unavailable = await run(
    routes({extra: {[`/repos/${repository}/commits/${pushed}/pulls`]: new Response('', {status: 502})}}),
  );
  assert.equal(unavailable.code, Audit.EXIT.environment);
  assert.match(unavailable.summary, /could not run \(environment\): GitHub API .* HTTP 502/);
});
