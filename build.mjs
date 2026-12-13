import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  CHANNEL, CHANNEL_STREAMS, EXCEPTIONS, MINUTE, UPLOADS, brisbaneDate, isRockhamptonTitle,
  isVideoId, parseTime, servicePolicy, viewerLabel,
} from './service-policy.mjs';
import {
  PublicationError, describePage, fingerprint, playerUrl, readHtml, readStablePage,
} from './verify-published.mjs';

export class WatchLiveIssue extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function validateCandidate(video, service, now) {
  const { id, snippet, status, liveStreamingDetails: times } = video;
  if (!isVideoId(id) || snippet?.channelId !== CHANNEL ||
      status?.privacyStatus !== 'public' || status?.embeddable !== true ||
      !isRockhamptonTitle(snippet.title, service.date)) return null;

  const scheduled = parseTime(times?.scheduledStartTime);
  if (!Number.isFinite(scheduled) || Math.abs(scheduled - service.expected) > 30 * MINUTE) return null;
  const actual = parseTime(times?.actualStartTime);
  const end = parseTime(times?.actualEndTime);
  const hasStart = times?.actualStartTime != null;
  const hasEnd = times?.actualEndTime != null;
  const latestAllowed = Math.min(now.getTime() + 2 * MINUTE, service.closes);
  const started = Number.isFinite(actual) && actual >= service.opens && actual <= latestAllowed;

  let state;
  if (snippet.liveBroadcastContent === 'upcoming' && !hasStart && !hasEnd) state = 'upcoming';
  if (snippet.liveBroadcastContent === 'live' && started && !hasEnd) state = 'live';
  if (snippet.liveBroadcastContent === 'none' && started && end >= actual && end <= latestAllowed) state = 'replay';
  return state ? { id, date: service.date, state, scheduled } : null;
}

function candidateFacts(item) {
  return JSON.stringify([
    item.snippet?.channelId, item.snippet?.title, item.snippet?.liveBroadcastContent,
    item.status?.privacyStatus, item.status?.embeddable, item.liveStreamingDetails?.scheduledStartTime,
    item.liveStreamingDetails?.actualStartTime, item.liveStreamingDetails?.actualEndTime,
  ]);
}

function activeDetailsComplete(video, service) {
  const { snippet, status, liveStreamingDetails: times } = video;
  if (typeof snippet?.channelId !== 'string' || typeof snippet.title !== 'string' ||
      !['upcoming', 'live', 'none'].includes(snippet.liveBroadcastContent) ||
      typeof status?.privacyStatus !== 'string' || typeof status.embeddable !== 'boolean') return false;
  if (snippet.channelId !== CHANNEL || status.privacyStatus !== 'public' || !status.embeddable ||
      !isRockhamptonTitle(snippet.title, service.date)) return true;
  const scheduled = parseTime(times?.scheduledStartTime);
  if (!Number.isFinite(scheduled)) return false;
  if (Math.abs(scheduled - service.expected) > 30 * MINUTE) return true;
  if (snippet.liveBroadcastContent === 'upcoming') return times.actualStartTime == null && times.actualEndTime == null;
  if (!Number.isFinite(parseTime(times?.actualStartTime))) return false;
  if (snippet.liveBroadcastContent === 'live') return times.actualEndTime == null;
  return Number.isFinite(parseTime(times?.actualEndTime));
}

async function checkedList(api, endpoint, params) {
  const result = await api(endpoint, params);
  if (result?.error || !Array.isArray(result?.items)) {
    throw new WatchLiveIssue('youtube-malformed-response', 'Unexpected YouTube response for ' + endpoint);
  }
  return result;
}

export async function discover(api, priorId, operatorId) {
  const records = new Map();
  const sources = new Map();
  const add = (id, source) => {
    if (!isVideoId(id)) return;
    if (!sources.has(id)) sources.set(id, new Set());
    sources.get(id).add(source);
  };

  if (operatorId) {
    add(operatorId, 'operator');
  } else {
    add(priorId, 'published');
    const search = async eventType => {
      const result = await checkedList(api, 'search', {
        part: 'snippet', type: 'video', channelId: CHANNEL, eventType, maxResults: 50,
        fields: 'nextPageToken,items(id(videoId))',
      });
      if (result.nextPageToken) {
        throw new WatchLiveIssue('search-incomplete', 'Channel ' + eventType + ' results exceed the bounded search');
      }
      for (const item of result.items) {
        if (!isVideoId(item?.id?.videoId)) {
          throw new WatchLiveIssue('malformed-search-id', 'An active search result lacked a valid video ID');
        }
        add(item.id.videoId, 'search-' + eventType);
      }
    };
    const uploads = async () => {
      const result = await checkedList(api, 'playlistItems', {
        part: 'contentDetails', playlistId: UPLOADS, maxResults: 50,
      });
      for (const item of result.items) add(item?.contentDetails?.videoId, 'uploads');
    };
    await Promise.all([search('upcoming'), search('live'), uploads()]);
  }

  const ids = [...sources.keys()].sort();
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50);
    const result = await checkedList(api, 'videos', {
      part: 'snippet,liveStreamingDetails,status', id: batch.join(','),
    });
    if (result.nextPageToken) throw new WatchLiveIssue('details-incomplete', 'YouTube video detail results were incomplete');
    for (const item of result.items) {
      if (!batch.includes(item?.id)) continue;
      const earlier = records.get(item.id);
      if (earlier && candidateFacts(earlier) !== candidateFacts(item)) {
        throw new WatchLiveIssue('conflicting-video-details', 'YouTube returned conflicting metadata for a requested ID');
      }
      records.set(item.id, item);
    }
  }
  for (const [id, foundBy] of sources) {
    if (!records.has(id) && (foundBy.has('search-upcoming') || foundBy.has('search-live'))) {
      throw new WatchLiveIssue('active-details-incomplete', 'An active search result was missing from video details');
    }
  }
  return { records, sources };
}

export function selectVideo(records, service, now, prior, operatorId) {
  const valid = [];
  for (const video of records.values()) {
    const candidate = validateCandidate(video, service, now);
    if (candidate) valid.push(candidate);
  }
  const current = prior?.date === service.date ? prior : null;
  const pinned = current && valid.find(candidate => candidate.id === current.id);
  const order = { upcoming: 0, live: 1, replay: 2 };
  if (pinned && order[pinned.state] < order[current.state]) return { reason: 'broadcast-state-regression' };
  if (operatorId) {
    const target = valid.find(candidate => candidate.id === operatorId);
    return target ? { target } : { reason: 'operator-id-unverified' };
  }
  const active = valid.filter(candidate => candidate.state !== 'replay');
  if (active.length > 1) return { reason: 'ambiguous-service', candidateIds: active.map(c => c.id).sort() };
  if (current && !pinned) return { reason: 'confirmed-service-metadata-incomplete' };
  if (active.length === 1) return { target: active[0] };
  if (pinned) return { target: pinned };
  if (valid.length === 1) return { target: valid[0] };
  if (valid.length) return { reason: 'ambiguous-service', candidateIds: valid.map(c => c.id).sort() };
  return { reason: 'no-current-service' };
}

export function render(target) {
  const selection = { schema: 1, id: target.id, date: target.date, state: target.state };
  const asScriptJson = value => JSON.stringify(value).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Oasis Church — Watch Live</title>
<style>
  html, body { margin: 0; height: 100%; background: #000; color: #fff; }
  body { display: flex; flex-direction: column; font: 0.875rem system-ui, sans-serif; }
  iframe { display: block; width: 100%; min-height: 0; flex: 1; border: 0; }
  footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0.35rem 1rem; padding: 0.45rem 0.75rem; }
  a { color: inherit; }
</style>
</head>
<body>
<iframe title="Oasis Church Rockhampton Sunday service" src="${playerUrl(selection.id, selection.state)}"
  allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe>
<footer><span id="service-label" aria-live="polite">Rockhampton Sunday service · ${selection.date}</span>
<a href="${CHANNEL_STREAMS}" target="_blank" rel="noopener">Oasis Church on YouTube</a></footer>
<script id="watchlive-state" type="application/json">${asScriptJson(selection)}</script>
<script>
  const selection = JSON.parse(document.getElementById('watchlive-state').textContent);
  const exceptions = ${asScriptJson(EXCEPTIONS)};
  ${brisbaneDate.toString()}
  ${viewerLabel.toString()}
  function updateLabel() {
    const label = document.getElementById('service-label');
    const text = viewerLabel(selection, brisbaneDate(new Date()), exceptions);
    if (label.textContent !== text) label.textContent = text;
  }
  updateLabel();
  addEventListener('pageshow', updateLabel);
  setInterval(updateLabel, 60_000);
</script>
</body>
</html>
`;
}

function operatorInput(expectedId, expiry, baseline, verifyOnly, now, service) {
  if (expectedId && !isVideoId(expectedId)) {
    throw new WatchLiveIssue('invalid-expected-id', 'Enter an exact YouTube video ID');
  }
  if (!expiry && !baseline) return null;
  const expires = parseTime(expiry);
  if (!expectedId || !Number.isFinite(expires) || expires <= now ||
      expires > now.getTime() + 30 * MINUTE || expires > service.closes || service.activity !== 'active') {
    throw new WatchLiveIssue('invalid-operator-expiry', 'Use an expected ID and expiry within the active service window and next 30 minutes');
  }
  if ((!verifyOnly || baseline) && !/^[a-f0-9]{64}$/.test(baseline)) {
    throw new WatchLiveIssue('operator-baseline-required', 'Use the public baseline from a fresh verify-only run');
  }
  return { id: expectedId, expires, baseline };
}

export async function build({
  api, previous, save, now = new Date(), expectedId = '', expiry = '', operatorBaseline = '', verifyOnly = false,
}) {
  const service = servicePolicy(now);
  const operator = operatorInput(expectedId, expiry, operatorBaseline, verifyOnly, now, service);
  const base = { serviceDate: service.date, checkpointDue: now >= service.deadline, published: false };
  const held = (reason, details = {}) => ({ ...base, outcome: 'kept-known-good', reason, ...details });

  if (service.activity !== 'active') {
    if (expectedId) throw new WatchLiveIssue('service-inactive', 'No active ordinary Sunday service to verify');
    return held(service.activity);
  }

  const old = await previous();
  const prior = describePage(old);
  const baseline = fingerprint(old);
  if (operator?.baseline && operator.baseline !== baseline) {
    throw new WatchLiveIssue('operator-baseline-changed', 'The published player changed after verify-only; verify it again');
  }
  const { records, sources } = await discover(api, prior.id, operator?.id);
  for (const [id, foundBy] of sources) {
    if ((foundBy.has('search-upcoming') || foundBy.has('search-live')) &&
        !activeDetailsComplete(records.get(id), service)) {
      throw new WatchLiveIssue('active-details-incomplete', 'An active search result had incomplete broadcast metadata');
    }
  }
  const { target, reason, candidateIds } = selectVideo(records, service, now, prior, operator?.id);
  if (!target && operator) throw new WatchLiveIssue(reason, 'The direct override could not verify a safe service selection');
  if (!target) return held(reason, { candidateIds, verificationFailed: verifyOnly || Boolean(expectedId) });
  if (expectedId && target.id !== expectedId) {
    throw new WatchLiveIssue('expected-id-mismatch', 'The verified service did not match the expected video ID');
  }

  const html = render(target);
  describePage(html);
  const selection = {
    ...base, id: target.id, state: target.state, source: [...sources.get(target.id)].sort().join(','),
    reason: target.state === 'upcoming' && now >= target.scheduled ? 'overdue-upcoming' : 'service-valid',
  };

  if (verifyOnly) return {
    ...selection, outcome: 'verified-selection', changed: html !== old, baseline, publishedId: prior.id,
  };
  if (html === old) return { ...selection, outcome: 'unchanged' };
  await save(html);
  return {
    ...selection, outcome: 'ready-to-publish', baseline,
    publishUntil: operator?.expires ?? service.closes,
  };
}

export function youtubeApi(key, fetcher = fetch) {
  return async (endpoint, params) => {
    if (!key) throw new WatchLiveIssue('missing-api-key', 'The existing YouTube API key is unavailable');
    const url = new URL('https://www.googleapis.com/youtube/v3/' + endpoint);
    url.search = new URLSearchParams({ ...params, key });
    let response;
    try {
      response = await fetcher(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    } catch (error) {
      const reason = ['TimeoutError', 'AbortError'].includes(error?.name) ? 'youtube-timeout' : 'youtube-network';
      throw new WatchLiveIssue(reason, 'YouTube request failed for ' + endpoint);
    }

    let payload;
    try { payload = await response.json(); } catch {
      if (response.ok) throw new WatchLiveIssue('youtube-malformed-response', 'Invalid JSON from YouTube ' + endpoint);
    }
    if (!response.ok || payload?.error) {
      const reasons = Array.isArray(payload?.error?.errors) ? payload.error.errors : [];
      const exhausted = reasons.some(e => ['quotaExceeded', 'dailyLimitExceeded'].includes(e?.reason));
      const reason = exhausted ? 'youtube-quota-exhausted' : 'youtube-http-' + response.status;
      throw new WatchLiveIssue(reason, 'YouTube rejected ' + endpoint + ' with HTTP ' + response.status);
    }
    return payload;
  };
}

async function main() {
  const now = new Date();
  const context = {
    commit: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
  };
  let result;
  let error;
  try {
    result = await build({
      api: youtubeApi(process.env.YT_API_KEY),
      previous: () => readStablePage(readHtml),
      save: async html => {
        await mkdir('public', { recursive: true });
        await writeFile('public/index.html', html);
      },
      now, expectedId: process.env.EXPECTED_VIDEO_ID ?? '',
      expiry: process.env.OVERRIDE_EXPIRES_AT ?? '', operatorBaseline: process.env.OVERRIDE_BASELINE ?? '',
      verifyOnly: process.env.VERIFY_ONLY === 'true',
    });
  } catch (problem) {
    const known = problem instanceof WatchLiveIssue || problem instanceof PublicationError;
    error = known ? problem.message : 'The build stopped before publication';
    result = {
      outcome: 'kept-known-good', reason: known ? problem.reason : 'build-error',
      serviceDate: servicePolicy(now).date, published: false,
    };
  }

  const publish = result.outcome === 'ready-to-publish';
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, [
      'publish=' + publish,
      'video_id=' + (result.id ?? ''),
      'state=' + (result.state ?? ''),
      'service_date=' + result.serviceDate,
      'outcome=' + result.outcome,
      'reason=' + result.reason,
      'baseline=' + (result.baseline ?? ''),
      'publish_until=' + (result.publishUntil ?? ''),
      '',
    ].join('\n'));
  }
  console.log(JSON.stringify({ ...result, ...context }));
  if (error) {
    console.error('::error::' + error);
    process.exitCode = 1;
  } else if ((result.checkpointDue || result.verificationFailed) && result.outcome === 'kept-known-good' &&
      !['between-services', 'outside-window', 'exception'].includes(result.reason)) {
    console.error('::error::No change to the public page: ' + result.reason);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('::error::Watch Live could not record the build outcome');
    process.exitCode = 1;
  });
}
