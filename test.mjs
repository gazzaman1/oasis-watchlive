import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build, discover, render, selectVideo, youtubeApi } from './build.mjs';
import { CHANNEL, EXCEPTIONS, brisbaneDate, servicePolicy, viewerLabel } from './service-policy.mjs';
import { describePage, fingerprint } from './verify-published.mjs';

const id = 'aBcDeFgHiJ1';
const other = 'aBcDeFgHiJ2';
const previousId = 'aBcDeFgHiJ3';
const start = '2026-12-19T23:30:00Z';
const pre = new Date('2026-12-19T23:12:00Z');
const late = new Date('2026-12-20T01:15:00Z');
const previousEmbed = '<iframe src="https://www.youtube.com/embed/' + previousId + '"></iframe>';

function video(changes = {}) {
  const { snippet, status, liveStreamingDetails, ...fields } = changes;
  return {
    id, snippet: {
      channelId: CHANNEL, title: 'Sunday Service 20 DECEMBER 2026', liveBroadcastContent: 'upcoming', ...snippet,
    },
    status: { privacyStatus: 'public', embeddable: true, ...status },
    liveStreamingDetails: { scheduledStartTime: start, ...liveStreamingDetails },
    ...fields,
  };
}

const live = video({
  snippet: { liveBroadcastContent: 'live' },
  liveStreamingDetails: { scheduledStartTime: '2026-12-19T23:37:00Z', actualStartTime: '2026-12-20T00:42:00Z' },
});
const replay = video({
  id: other, snippet: { liveBroadcastContent: 'none' },
  liveStreamingDetails: { actualStartTime: start, actualEndTime: '2026-12-20T00:45:00Z' },
});

function choose(list, now = pre, prior, operatorId) {
  return selectVideo(new Map(list.map(item => [item.id, item])), servicePolicy(now), now, prior, operatorId);
}

function fixture({
  upcoming = [id], active = [], uploads = [], details = [video()], old = previousEmbed,
  now = pre, reply, ...options
} = {}) {
  const calls = [];
  const writes = [];
  const run = () => build({
    now, previous: async () => old, save: async html => writes.push(html), ...options,
    api: async (endpoint, params) => {
      calls.push({ endpoint, ...params });
      const overridden = await reply?.(endpoint, params);
      if (overridden !== undefined) return overridden;
      if (endpoint === 'playlistItems') return { items: uploads.map(videoId => ({ contentDetails: { videoId } })) };
      if (endpoint === 'search') {
        assert.equal(params.channelId, CHANNEL);
        assert.equal(params.type, 'video');
        assert.equal(params.part, 'snippet');
        assert.equal(params.fields, 'nextPageToken,items(id(videoId))');
        return { items: (params.eventType === 'live' ? active : upcoming).map(videoId => ({ id: { videoId } })) };
      }
      return { items: details.filter(item => params.id.split(',').includes(item.id)) };
    },
  });
  return { run, calls, writes };
}

test('upcoming, slightly late live, and finished transitions are validated from metadata', () => {
  assert.equal(choose([video()]).target.state, 'upcoming');
  assert.equal(choose([live], late).target.state, 'live');
  assert.equal(choose([replay], late).target.state, 'replay');
});

test('a replay on the dot does not suppress discovery of a live service seven minutes away', async () => {
  const f = fixture({ upcoming: [], active: [id], uploads: [other], details: [replay, live], now: late });
  const outcome = await f.run();
  assert.equal(outcome.id, id);
  assert.equal(outcome.state, 'live');
  assert.equal(outcome.source, 'search-live');
  assert.equal(f.calls.filter(call => call.endpoint === 'search').length, 2);
  assert.equal(describePage(f.writes[0]).id, id);
  assert.match(f.writes[0], /\/embed\/aBcDeFgHiJ1\?autoplay=1&mute=1/);
});

test('two plausible current broadcasts are ambiguous independent of order or distance', () => {
  const contender = video({ id: other, liveStreamingDetails: { scheduledStartTime: '2026-12-19T23:23:00Z' } });
  for (const list of [[contender, video()], [video(), contender]]) {
    assert.deepEqual(choose(list), { reason: 'ambiguous-service', candidateIds: [id, other] });
  }
});

test('a different location and unrelated live event do not replace the confirmed service', () => {
  const prior = { id, date: '2026-12-20', state: 'upcoming' };
  const wrongLocation = video({ ...live, id: other, snippet: { ...live.snippet, title: 'Sunday Service 20 December 2026 — Moura' } });
  const unrelated = video({ ...live, id: previousId, snippet: { ...live.snippet, title: 'Carols stream' } });
  assert.equal(choose([wrongLocation, unrelated, video()], late, prior).target.id, id);
  assert.equal(choose([wrongLocation, unrelated], late).reason, 'no-current-service');
});

test('a published target is rechecked by ID even when an index drops it', async () => {
  const f = fixture({ upcoming: [], active: [other], old: render({ id, date: '2026-12-20', state: 'upcoming' }),
    details: [live, video({ ...live, id: other, snippet: { ...live.snippet, title: 'Carols' } })], now: late });
  const outcome = await f.run();
  assert.equal(outcome.id, id);
  assert.equal(outcome.state, 'live');
  assert.match(outcome.source, /published/);
});

test('a completed pinned service cannot hide a newly verified active service', async () => {
  const old = render({ id: other, date: '2026-12-20', state: 'replay' });
  for (const details of [[replay, live], [live, replay]]) {
    const f = fixture({ old, details, now: late, upcoming: [], active: [id] });
    assert.equal((await f.run()).id, id);
    const next = fixture({ old: f.writes[0], details, now: late, upcoming: [], active: [id] });
    assert.equal((await next.run()).outcome, 'unchanged');
  }
});

test('a second plausible active service is reported instead of silently picking the pinned candidate', async () => {
  const old = render({ id, date: '2026-12-20', state: 'upcoming' });
  const f = fixture({ old, now: late, active: [other], details: [video(), { ...live, id: other }] });
  assert.equal((await f.run()).reason, 'ambiguous-service');
  assert.deepEqual(f.writes, []);
});

test('an older API state cannot roll a verified live page back to upcoming', async () => {
  const f = fixture({ old: render({ id, date: '2026-12-20', state: 'live' }), now: late });
  const held = await f.run();
  assert.equal(held.reason, 'broadcast-state-regression');
  assert.equal(f.writes.length, 0);
});

test('temporary absence for a pinned service keeps the published page', async () => {
  const f = fixture({ old: render({ id, date: '2026-12-20', state: 'live' }), upcoming: [], details: [], now: late });
  assert.equal((await f.run()).reason, 'confirmed-service-metadata-incomplete');
  assert.equal(f.writes.length, 0);
});

test('overdue upcoming is distinct from no candidate, and recovers once the same ID starts late', async () => {
  const f = fixture({ now: late });
  assert.equal((await f.run()).reason, 'overdue-upcoming');
  const next = fixture({ now: late, old: f.writes[0], upcoming: [], details: [live] });
  assert.equal((await next.run()).state, 'live');
});

test('previous Sunday replay plus newer ordinary upload preserve the current page', async () => {
  const earlier = video({ id: previousId, snippet: {
    title: 'Sunday Service 13 December 2026', liveBroadcastContent: 'none',
  }, liveStreamingDetails: {
    scheduledStartTime: '2026-12-12T23:30:00Z', actualStartTime: '2026-12-12T23:30:00Z', actualEndTime: '2026-12-13T00:40:00Z',
  } });
  const f = fixture({ upcoming: [], uploads: [other, previousId], details: [
    video({ id: other, snippet: { title: 'Announcements', liveBroadcastContent: 'none' } }), earlier,
  ] });
  assert.equal((await f.run()).reason, 'no-current-service');
  assert.equal(f.writes.length, 0);
});

for (const [label, changes] of Object.entries({
  'wrong channel': { snippet: { channelId: 'UC_wrong' } },
  'private': { status: { privacyStatus: 'private' } },
  'unlisted': { status: { privacyStatus: 'unlisted' } },
  'non-embeddable': { status: { embeddable: false } },
  'invalid ID': { id: '<bad-id>' },
  'wrong date in title': { snippet: { title: 'Sunday Service 6 December 2026' } },
  'missing schedule': { liveStreamingDetails: { scheduledStartTime: undefined } },
  'invalid time': { liveStreamingDetails: { scheduledStartTime: 'tomorrow' } },
  'outside the scheduled band': { liveStreamingDetails: { scheduledStartTime: '2026-12-20T00:00:01Z' } },
  'not yet started reported as live': { snippet: { liveBroadcastContent: 'live' } },
  'upcoming with a completed timestamp': { liveStreamingDetails: { actualEndTime: start } },
  'reversed end time': { snippet: { liveBroadcastContent: 'none' }, liveStreamingDetails: {
    actualStartTime: start, actualEndTime: '2026-12-19T23:00:00Z',
  } },
})) {
  test(label + ' is ineligible', () => assert.equal(choose([video(changes)], late).reason, 'no-current-service'));
}

test('missing deadlines, Brisbane midnight and the two exceptions are explicit', async () => {
  const saturday = new Date('2026-12-19T13:59:59Z');
  const midnight = new Date('2026-12-19T14:00:00Z');
  assert.equal(brisbaneDate(saturday), '2026-12-19');
  assert.equal(brisbaneDate(midnight), '2026-12-20');
  assert.equal(servicePolicy(saturday).activity, 'active');
  assert.equal(servicePolicy(saturday).phase, 'upcoming');
  assert.equal(servicePolicy(saturday).date, '2026-12-20');
  assert.equal(servicePolicy(midnight).activity, 'outside-window');
  assert.equal(servicePolicy(new Date('2026-12-19T21:45:00Z')).activity, 'active');
  assert.equal(servicePolicy(new Date('2026-12-20T06:00:00Z')).activity, 'outside-window');
  for (const day of ['2026-12-27', '2027-01-03']) {
    const f = fixture({ now: new Date(day + 'T09:30:00+10:00') });
    const outcome = await f.run();
    assert.equal(outcome.reason, 'exception');
    assert.ok(f.calls.length > 0);
    assert.equal(outcome.checkpointDue, false);
    assert.deepEqual(f.writes, []);
  }
  for (const [now, due] of [['2026-12-19T23:14:59Z', false], ['2026-12-19T23:15:00Z', true]]) {
    const f = fixture({ now: new Date(now), upcoming: [], details: [] });
    assert.equal((await f.run()).checkpointDue, due);
  }
});

test('old videos are labelled as previous even if a last successful build said live', () => {
  const selection = { date: '2026-12-20', id, state: 'live' };
  assert.match(viewerLabel(selection, '2026-12-21', EXCEPTIONS), /Previous service/);
  assert.match(viewerLabel(selection, '2026-12-27', EXCEPTIONS), /no in-person service scheduled.*Previous service/);
  assert.match(viewerLabel(selection, '2027-01-03', EXCEPTIONS), /online message is planned.*Previous service/);
  assert.match(viewerLabel(selection, '2027-01-10', EXCEPTIONS), /stream has not been confirmed.*Previous service/);
  assert.match(viewerLabel({ ...selection, state: 'replay' }, selection.date, EXCEPTIONS), /replay/);
});

test('search and details requests are bounded, sorted and deduplicated', async () => {
  const calls = [];
  const numbered = i => 'x' + String(i).padStart(10, '0');
  const ids = Array.from({ length: 150 }, (_, i) => numbered(i)).reverse();
  await discover(async (endpoint, params) => {
    calls.push({ endpoint, ...params });
    if (endpoint === 'videos') return { items: params.id.split(',').map(id => ({ id })) };
    const from = endpoint === 'playlistItems' ? 100 : (params.eventType === 'live' ? 50 : 0);
    const items = ids.slice(from, from + 50).map(videoId => ({
      id: { videoId }, contentDetails: { videoId },
    }));
    if (endpoint === 'playlistItems') items.push({ contentDetails: { videoId: '<bad>' } });
    return { items };
  }, id);
  assert.equal(calls.filter(c => c.endpoint === 'search').length, 2);
  assert.equal(calls.filter(c => c.endpoint === 'playlistItems').length, 1);
  const detailIds = calls.filter(c => c.endpoint === 'videos').map(c => c.id.split(','));
  assert.deepEqual(detailIds.map(ids => ids.length), [50, 50, 50, 1]);
  assert.deepEqual(detailIds.flat(), [id, ...ids].sort());
});

test('equal duplicate metadata deduplicates and conflicting duplicates fail closed', async () => {
  const once = fixture({ active: [id], uploads: [id], details: [video(), video()] });
  assert.equal((await once.run()).id, id);
  const conflict = fixture({ details: [video(), video({ status: { embeddable: false } })] });
  await assert.rejects(conflict.run, { reason: 'conflicting-video-details' });
  assert.equal(conflict.writes.length, 0);
});

test('a truncated search cannot commission a partial candidate set', async () => {
  const f = fixture({ reply: endpoint => endpoint === 'search' ? { items: [], nextPageToken: 'next' } : undefined });
  await assert.rejects(f.run, { reason: 'search-incomplete' });
  assert.equal(f.writes.length, 0);
});

test('malformed search hits and absent or partial active details cannot publish a replay', async () => {
  for (const [active, details, reason] of [
    [['bad'], [replay], 'malformed-search-id'],
    [[id], [replay], 'active-details-incomplete'],
    [[id], [replay, { ...live, status: undefined }], 'active-details-incomplete'],
    [[id], [replay, video({ liveStreamingDetails: { scheduledStartTime: undefined } })], 'active-details-incomplete'],
  ]) {
    const f = fixture({ active, details, uploads: [other], upcoming: [], now: late });
    await assert.rejects(f.run, { reason });
    assert.deepEqual(f.writes, []);
  }
});

for (const payload of [null, {}, { items: null }, { items: false }, { items: [], error: {} }]) {
  test('malformed list payload holds the page: ' + JSON.stringify(payload), async () => {
    const f = fixture({ reply: () => payload });
    await assert.rejects(f.run, { reason: 'youtube-malformed-response' });
    assert.equal(f.writes.length, 0);
  });
}

for (const [status, payload, reason] of [
  [403, {}, 'youtube-http-403'],
  [403, { error: { errors: [{ reason: 'quotaExceeded', message: 'secret fixture text' }] } }, 'youtube-quota-exhausted'],
  [429, {}, 'youtube-http-429'],
  [503, {}, 'youtube-http-503'],
]) {
  test(status + ' reports a safe ' + reason, async () => {
    const api = youtubeApi('fixture-key', async () => Response.json(payload, { status }));
    await assert.rejects(() => api('search', {}), error => error.reason === reason && !error.message.includes('secret'));
  });
}

test('missing key, timeout, network and invalid JSON receive distinct safe errors', async () => {
  await assert.rejects(() => youtubeApi('', () => assert.fail('should not fetch'))('search', {}), { reason: 'missing-api-key' });
  for (const [failure, reason] of [
    [new DOMException('fixture-key', 'TimeoutError'), 'youtube-timeout'],
    [new Error('fixture-key'), 'youtube-network'],
  ]) {
    const api = youtubeApi('fixture-key', async () => { throw failure; });
    await assert.rejects(() => api('search', {}), error => error.reason === reason && !error.message.includes('fixture-key'));
  }
  await assert.rejects(() => youtubeApi('fixture-key', async () => new Response('{'))('videos', {}), {
    reason: 'youtube-malformed-response',
  });
});

test('stable rebuilds, dry runs and missing services never write artifacts', async () => {
  const old = render({ id, date: '2026-12-20', state: 'upcoming' });
  const stable = fixture({ old });
  assert.equal((await stable.run()).outcome, 'unchanged');
  assert.deepEqual(stable.writes, []);
  const dry = fixture({ verifyOnly: true, expectedId: id });
  const result = await dry.run();
  assert.equal(result.outcome, 'verified-selection');
  assert.equal(result.changed, true);
  assert.equal(result.published, false);
  assert.deepEqual(dry.writes, []);
  const empty = fixture({ upcoming: [], details: [], verifyOnly: true });
  const missing = await empty.run();
  assert.equal(missing.outcome, 'kept-known-good');
  assert.equal(missing.verificationFailed, true);
  assert.deepEqual(empty.writes, []);
  const ambiguous = fixture({ expectedId: id, upcoming: [id, other], details: [video(), video({ id: other })] });
  assert.equal((await ambiguous.run()).reason, 'ambiguous-service');
  assert.deepEqual(ambiguous.writes, []);
});

test('expected ID mismatch and invalid operator IDs stop without writing', async () => {
  for (const [expectedId, reason] of [[other, 'expected-id-mismatch'], ['invalid', 'invalid-expected-id']]) {
    const f = fixture({ expectedId });
    await assert.rejects(f.run, { reason });
    assert.deepEqual(f.writes, []);
  }
});

test('operator mode does exactly one verified lookup with an expiring release', async () => {
  const expiry = '2026-12-20T09:40:00+10:00';
  const args = { expectedId: id, expiry, now: new Date('2026-12-20T09:20:00+10:00'),
    details: [video({ snippet: { title: 'Sunday service 20 December 2026 — Rockhampton' } })] };
  const check = fixture({ ...args, verifyOnly: true });
  const verified = await check.run();
  assert.equal(verified.baseline, fingerprint(previousEmbed));
  assert.deepEqual(check.writes, []);
  const f = fixture({ ...args, operatorBaseline: verified.baseline });
  const result = await f.run();
  assert.equal(result.source, 'operator');
  assert.equal(result.publishUntil, Date.parse(expiry));
  assert.equal(result.baseline, fingerprint(previousEmbed));
  assert.deepEqual(f.calls.map(call => call.endpoint), ['videos']);
  assert.equal(describePage(f.writes[0]).id, id);
  const started = fixture({ old: f.writes[0], now: late, upcoming: [], active: [id], details: [live] });
  assert.equal((await started.run()).state, 'live');
  const ended = fixture({ old: started.writes[0], now: late, upcoming: [], details: [{ ...replay, id }] });
  assert.equal((await ended.run()).state, 'replay');
});

test('expired, oversized or unverifiable operator requests never publish', async () => {
  for (const [expiry, reason, details] of [
    ['2026-12-20T09:12:00+10:00', 'invalid-operator-expiry', [video()]],
    ['2026-12-20T10:00:00+10:00', 'invalid-operator-expiry', [video()]],
    ['2026-12-20T09:35:00+10:00', 'operator-id-unverified', [video({ snippet: { channelId: 'UC_other' } })]],
  ]) {
    const f = fixture({ expectedId: id, expiry, details, operatorBaseline: fingerprint(previousEmbed) });
    await assert.rejects(f.run, { reason });
    assert.equal(f.writes.length, 0);
  }
});

test('queued overrides cannot replace a changed page or regress a verified broadcast', async () => {
  const expiry = '2026-12-20T11:40:00+10:00';
  const args = { expectedId: id, expiry, now: late };
  const newer = render({ id: other, date: '2026-12-20', state: 'live' });
  const staleOverride = fixture({ ...args, old: newer, operatorBaseline: fingerprint(previousEmbed) });
  await assert.rejects(staleOverride.run, { reason: 'operator-baseline-changed' });
  assert.deepEqual(staleOverride.calls, []);
  const finished = render({ id, date: '2026-12-20', state: 'replay' });
  const regressed = fixture({ ...args, old: finished, operatorBaseline: fingerprint(finished) });
  await assert.rejects(regressed.run, { reason: 'broadcast-state-regression' });
  assert.deepEqual(regressed.writes, []);
  const unsafeTitle = fixture({ ...args, verifyOnly: true, details: [video({ snippet: { title: 'Carols in Mackay' } })] });
  await assert.rejects(unsafeTitle.run, { reason: 'operator-id-unverified' });
  const undatedTitle = fixture({ ...args, verifyOnly: true, details: [video({ snippet: { title: 'Oasis Church Rockhampton Sunday service' } })] });
  await assert.rejects(undatedTitle.run, { reason: 'operator-id-unverified' });
  const unverified = fixture(args);
  await assert.rejects(unverified.run, { reason: 'operator-baseline-required' });
});

test('unknown Pages baseline and disk failure cannot report a publishable result', async () => {
  const broken = fixture({ old: '<html>Not an embed</html>' });
  await assert.rejects(broken.run, { reason: 'bad-published-embed' });
  assert.equal(broken.writes.length, 0);
  const disk = fixture({ save: async () => { throw new Error('disk full'); } });
  await assert.rejects(disk.run, /disk full/);
});

test('Friday discovery publishes the verified Sunday Christmas premiere before service day', async () => {
  const premiere = video({ id, snippet: { title: 'Sunday Service 27 DECEMBER 2026 (Christmas day service)' },
    liveStreamingDetails: { scheduledStartTime: '2026-12-26T23:30:00Z' } });
  const f = fixture({ now: new Date('2026-12-25T04:00:00Z'), upcoming: [], uploads: [id], details: [premiere] });
  const outcome = await f.run();
  assert.equal(outcome.outcome, 'ready-to-publish');
  assert.equal(outcome.state, 'upcoming');
  assert.equal(outcome.id, id);
  assert.equal(outcome.serviceDate, '2026-12-27');
  assert.equal(f.calls.filter(call => call.endpoint === 'search').length, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(describePage(f.writes[0]).date, '2026-12-27');
});

test('weekday discovery holds a previous replay without alerting when no matching upcoming service exists', async () => {
  const f = fixture({ now: new Date('2026-12-25T04:00:00Z'), upcoming: [], uploads: [other], details: [replay] });
  const outcome = await f.run();
  assert.equal(outcome.outcome, 'kept-known-good');
  assert.equal(outcome.checkpointDue, false);
  assert.equal(f.writes.length, 0);
});

test('online-only date permits validated premiere and retains identity during Sunday transition', async () => {
  const premiere = video({ id, snippet: { title: 'Sunday Service 27 DECEMBER 2026 (Christmas day service)' },
    liveStreamingDetails: { scheduledStartTime: '2026-12-26T23:30:00Z' } });
  const f = fixture({ now: new Date('2026-12-26T23:00:00Z'), details: [premiere] });
  const result = await f.run();
  assert.equal(result.id, id);
  assert.equal(result.state, 'upcoming');
  assert.equal(result.checkpointDue, false);
});

test('weekday discovery rejects ambiguous or wrongly dated future streams', async () => {
  const now = new Date('2026-12-25T04:00:00Z');
  const scheduled = { scheduledStartTime: '2026-12-26T23:30:00Z' };
  const a = video({ id, snippet: { title: 'Sunday Service 27 December 2026' }, liveStreamingDetails: scheduled });
  const b = video({ id: other, snippet: { title: 'Sunday Service 27 December 2026' }, liveStreamingDetails: scheduled });
  const f = fixture({ now, upcoming: [id, other], details: [a,b] });
  assert.equal((await f.run()).reason, 'ambiguous-service');
  assert.equal(f.writes.length, 0);
  const wrong = fixture({ now, details: [video({ snippet: { title: 'Sunday Service 27 December 2026 - Moura' },
    liveStreamingDetails: scheduled })] });
  assert.equal((await wrong.run()).outcome, 'kept-known-good');
  assert.equal(wrong.writes.length, 0);
});

test('a future selected service is labelled upcoming, not a previous service', () => {
  assert.match(viewerLabel({ date: '2026-12-27', id, state: 'upcoming' }, '2026-12-25', EXCEPTIONS), /Upcoming Sunday service/);
});

test('verified 3 January 2027 premiere tolerates its exact published title typo only for its exact video ID', async () => {
  const januaryId = '6BXREnyuO3k';
  const now = new Date('2026-12-30T01:24:00Z');
  const january = video({
    id: januaryId,
    snippet: { title: 'Sunday Service 3 January 2026' },
    liveStreamingDetails: { scheduledStartTime: '2027-01-02T23:30:00Z' },
  });
  const f = fixture({ now, upcoming: [januaryId], details: [january] });
  const result = await f.run();
  assert.equal(result.id, januaryId);
  assert.equal(result.state, 'upcoming');
  assert.equal(describePage(f.writes[0]).date, '2027-01-03');
  for (const invalid of [
    { ...january, id: other },
    { ...january, snippet: { ...january.snippet, channelId: 'wrong' } },
    { ...january, status: { ...january.status, embeddable: false } },
    { ...january, status: { ...january.status, privacyStatus: 'unlisted' } },
    { ...january, snippet: { ...january.snippet, title: 'Sunday Service 3 January 2026 - Moura' } },
    { ...january, liveStreamingDetails: { scheduledStartTime: '2027-01-09T23:30:00Z' } },
  ]) assert.equal(choose([invalid], now).reason, 'no-current-service');
  assert.equal(choose([january], new Date('2027-01-06T01:24:00Z')).reason, 'no-current-service');
  assert.equal(choose([{...january, snippet:{...january.snippet,title:'Sunday Service 3 January 2027'}}], now).target.id,januaryId);
});
