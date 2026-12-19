import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { waitForArtifact } from '../artifact-readiness.mjs';
import { render } from '../build.mjs';
import {
  PAGES, SITE, assertBaseline, describePage, embedsPage, fingerprint, readStablePage, verifyPublished,
} from '../verify-published.mjs';

const id = 'aBcDeFgHiJ1';
const older = 'aBcDeFgHiJ3';
const date = '2026-12-20';
const latest = render({ id, date, state: 'live' });
const stale = render({ id: older, date: '2026-12-13', state: 'replay' });
const parent = '<iframe title="Oasis" src="' + PAGES + '"></iframe>';

test('named artifact is checked at most three times after two bounded waits', async () => {
  const waits = [];
  let calls = 0;
  const artifact = { id: 42, name: 'pages-123-1', expired: false, size_in_bytes: 10 };
  const observed = await waitForArtifact(async () => {
    calls++;
    return calls === 3 ? [artifact] : [{ ...artifact, expired: true }];
  }, artifact.name, async ms => waits.push(ms));
  assert.equal(observed.id, 42);
  assert.deepEqual(waits, [5000, 10000]);
  assert.equal(calls, 3);
});

test('unavailable, empty, duplicate and failing artifacts cannot pass readiness', async () => {
  const item = { name: 'a', size_in_bytes: 3, expired: false };
  for (const result of [[], [{ ...item, size_in_bytes: 0 }], [{ ...item, expired: true }]]) {
    let calls = 0;
    await assert.rejects(waitForArtifact(async () => { calls++; return result; }, 'a', async () => {}));
    assert.equal(calls, 3);
  }
  await assert.rejects(waitForArtifact(async () => [item, item], 'a', async () => {
    assert.fail('ambiguity should stop immediately');
  }), /Ambiguous/);
  let failures = 0;
  await assert.rejects(waitForArtifact(async () => { failures++; throw new Error('HTTP 503'); }, 'a', async () => {}));
  assert.equal(failures, 3);
});

test('artifact manifest must correspond to the actual nested player with a single iframe', () => {
  assert.deepEqual(describePage(latest), { id, date, state: 'live' });
  assert.throws(() => describePage(latest.replace('/embed/' + id, '/embed/' + older)), {
    reason: 'invalid-published-state',
  });
  assert.throws(() => describePage(latest + '<iframe src="https://www.youtube.com/embed/' + older + '"></iframe>'), {
    reason: 'bad-published-embed',
  });
});

test('upcoming, live and replay pages use the full frame for the video', () => {
  for (const state of ['upcoming', 'live', 'replay']) {
    const html = render({ id, date, state });
    const query = state === 'live' ? '?autoplay=1&mute=1' : '';
    assert.ok(html.includes('src="https://www.youtube.com/embed/' + id + query + '"'));
    assert.match(html, /iframe\s*\{[^}]*display:\s*block[^}]*width:\s*100%[^}]*height:\s*100%[^}]*border:\s*0/);
    assert.match(html, /<iframe\b[^>]*allowfullscreen><\/iframe>/);
    assert.doesNotMatch(html, /<footer\b|service-label/);
    assert.doesNotMatch(html, /\bbackground(?:-color)?\s*:/i);
    assert.equal((html.match(/<script\b/g) ?? []).length, 1);
    assert.deepEqual(describePage(html), { id, date, state });
  }
});

test('only the actual parent iframe source is accepted', () => {
  assert.equal(embedsPage(parent), true);
  for (const bad of [
    '<iframe data-src="' + PAGES + '"></iframe>',
    '<iframe title=\'misleading src="' + PAGES + '"\' src="https://elsewhere.test/"></iframe>',
    '<iframe src="https://gazzaman1.github.io.evil.test/oasis-watchlive/"></iframe>',
    '<script type="text/template">' + parent + '</script>',
    '<template>' + parent + '</template>',
    '<!-- ' + parent + ' -->',
    '<iframe src="https://wrong.test/" src="' + PAGES + '"></iframe>',
    '<iframe src="' + PAGES + '" srcdoc="wrong"></iframe>',
    '<iframe src="' + PAGES + '" hidden></iframe><iframe src="https://wrong.test/"></iframe>',
    parent + parent,
  ]) assert.equal(embedsPage(bad), false);
});

test('public HTML check verifies stable and fresh URLs without claiming playback', async () => {
  const urls = [];
  const report = await verifyPublished(async url => {
    urls.push(url);
    return url.startsWith(PAGES) ? latest : parent;
  }, latest, async () => assert.fail('unnecessary retry'));
  assert.deepEqual(report, { selection: { id, date, state: 'live' }, publicHtmlVerified: true });
  assert.ok(urls.includes(PAGES));
  assert.ok(urls.includes(SITE));
  assert.ok(urls.some(url => url.startsWith(PAGES + '?')));
  assert.ok(urls.some(url => url.startsWith(SITE + '?')));
});

test('stale Pages, disagreeing cache, and wrong parent iframe report separate failures', async () => {
  const cases = [
    ['stale-pages', url => url.startsWith(PAGES) ? stale : parent],
    ['pages-cache-disagreement', url => url === PAGES ? stale : url.startsWith(PAGES) ? latest : parent],
    ['wrong-parent-iframe', url => url.startsWith(PAGES) ? latest : '<iframe src="https://elsewhere.test/"></iframe>'],
    ['wrong-parent-iframe', url => url.startsWith(PAGES) ? latest : url === SITE ? parent : '<p>Old parent</p>'],
  ];
  for (const [reason, lookup] of cases) {
    const delays = [];
    await assert.rejects(verifyPublished(lookup, latest, async delay => delays.push(delay)), { reason });
    assert.deepEqual(delays, [5000, 10000]);
  }
});

test('the public verifier tolerates a bounded propagation delay', async () => {
  let read = 0;
  const waits = [];
  const result = await verifyPublished(async url => {
    if (!url.startsWith(PAGES)) return parent;
    return ++read <= 2 ? stale : latest;
  }, latest, async delay => waits.push(delay));
  assert.equal(result.publicHtmlVerified, true);
  assert.deepEqual(waits, [5000]);
});

test('a second run cannot publish from a stale or conflicting public snapshot', async () => {
  const until = Date.parse('2026-12-20T16:00:00+10:00');
  const now = Date.parse('2026-12-20T10:00:00+10:00');
  const olderRun = { expected: fingerprint(stale), until, now };
  await assertBaseline({ ...olderRun, fetchText: async () => stale });
  await assert.rejects(assertBaseline({ ...olderRun, fetchText: async () => latest }), { reason: 'published-baseline-changed' });
  await assert.rejects(readStablePage(async url => url === PAGES ? stale : latest, 'test'), { reason: 'pages-cache-disagreement' });
  await assert.rejects(assertBaseline({
    ...olderRun, now: until, fetchText: () => assert.fail('expired window must not read Pages'),
  }), { reason: 'publish-window-expired' });
});

const workflow = await readFile(new URL('../.github/workflows/watchlive.yml', import.meta.url), 'utf8');
const jobs = Object.fromEntries([...workflow.split('\njobs:\n')[1].matchAll(/^  ([\w-]+):\n((?:(?!^  [\w-]+:\n)[\s\S])*)/gm)]
  .map(([, name, body]) => [name, body]));

function eligible(job, event, ref, verifyOnly, repository = 'gazzaman1/oasis-watchlive') {
  const condition = jobs[job].match(/^    if: (?:>-\n((?:      [^\n]+\n)+)|([^\n]+))/m);
  const expression = condition[1]?.trim().replace(/\s+/g, ' ') ?? condition[2];
  return runInNewContext(expression, {
    github: { repository, event_name: event, ref },
    inputs: { verify_only: verifyOnly },
  }, { timeout: 1000 });
}

test('the real workflow gates production to current main and isolates PR and dry run jobs', () => {
  const main = 'refs/heads/main';
  const prBranch = 'refs/heads/jarvis/sunday-watchlive-reliability';
  const prMerge = 'refs/pull/1/merge';
  for (const [event, ref, verify, testJob, dry, prod] of [
    ['pull_request', prMerge, false, true, false, false],
    ['pull_request', main, false, true, false, false],
    ['workflow_dispatch', prBranch, false, false, false, false],
    ['workflow_dispatch', prBranch, true, false, true, false],
    ['workflow_dispatch', main, true, false, true, false],
    ['workflow_dispatch', main, false, false, false, true],
    ['schedule', main, undefined, false, false, true],
    ['schedule', prBranch, undefined, false, false, false],
    ['push', main, false, false, false, false],
  ]) {
    assert.deepEqual(['pull-request-check', 'commission', 'build-deploy'].map(job => eligible(job, event, ref, verify)),
      [testJob, dry, prod], event + ' ' + ref + ' ' + verify);
  }
  assert.equal(eligible('build-deploy', 'workflow_dispatch', main, false, 'fork/oasis-watchlive'), false);
  assert.doesNotMatch(jobs['pull-request-check'], /secrets\.|environment:|upload-pages|deploy-pages|id-token:/);
  assert.doesNotMatch(jobs.commission, /environment:|upload-pages|deploy-pages|id-token:|pages: write/);
  assert.match(jobs.commission, /VERIFY_ONLY: 'true'/);
  assert.match(jobs.commission, /allowed\.includes\(context\.ref\)[\s\S]*actions\/checkout/);
  assert.match(jobs['build-deploy'], /group: pages\n      cancel-in-progress: false/);
  assert.match(jobs['build-deploy'], /context\.ref !== 'refs\/heads\/main'[\s\S]*actions\/checkout/);
  assert.doesNotMatch(jobs['build-deploy'], /actions: (?:read|write)/);
  for (const step of ['upload-pages-artifact', 'download-artifact', 'deploy-pages']) {
    assert.match(jobs['build-deploy'], new RegExp("if: steps\\.build\\.outputs\\.publish == 'true'\\n        uses: actions/" + step));
  }
  assert.match(jobs['build-deploy'], /Confirm current main before building[\s\S]*getRef/);
  assert.match(jobs['build-deploy'], /Compare artifact and generated HTML[\s\S]*cmp public\/index.html -/);
  assert.match(jobs['build-deploy'], /Confirm source and public baseline before publishing[\s\S]*assertBaseline\([\s\S]*data\.object\.sha !== context\.sha[\s\S]*uses: actions\/deploy-pages/);
  assert.match(jobs['build-deploy'], /Check the unchanged public player source[\s\S]*steps\.build\.outputs\.outcome == 'unchanged'[\s\S]*run: node verify-published\.mjs --existing/);
});
