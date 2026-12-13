import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const channel = 'UC_yAZzgTnNNndgiTLeXX1Hg';
const stale = {
  id: 'fLODN7pHIak',
  snippet: { channelId: channel, title: 'Sunday Service 6 DECEMBER 2026', liveBroadcastContent: 'none' },
  status: { privacyStatus: 'public', embeddable: true },
  liveStreamingDetails: {
    scheduledStartTime: '2026-12-05T23:30:00Z',
    actualStartTime: '2026-12-05T23:30:00Z',
    actualEndTime: '2026-12-06T00:40:00Z',
  },
};
const upcoming = {
  id: '47B7hWUxHzY',
  snippet: { channelId: channel, title: 'Sunday Service 13 DECEMBER 2026', liveBroadcastContent: 'upcoming' },
  status: { privacyStatus: 'public', embeddable: true },
  liveStreamingDetails: { scheduledStartTime: '2026-12-12T23:30:00Z' },
};
const upload = { id: 'regularUp01', snippet: { channelId: channel, title: 'Announcements', liveBroadcastContent: 'none' } };

test('13 December at 08:15 finds the scheduled video absent from uploads and embeds it', async () => {
  const publish = await mkdtemp(join(tmpdir(), 'watchlive-incident-'));
  const buildFile = process.env.INCIDENT_LEGACY_BUILD
    ? resolve(process.env.INCIDENT_LEGACY_BUILD)
    : fileURLToPath(new URL('../build.mjs', import.meta.url));
  const mock = `
    const { stale, upload, upcoming } = JSON.parse(process.env.INCIDENT_FIXTURE);
    const Clock = Date;
    const now = '2026-12-12T22:15:20Z';
    globalThis.Date = class extends Clock {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return Clock.parse(now); }
    };
    globalThis.fetch = async input => {
      const u = new URL(input);
      if (u.origin === 'https://gazzaman1.github.io') {
        return new Response('<iframe src="https://www.youtube.com/embed/' + stale.id + '"></iframe>');
      }
      if (u.origin !== 'https://www.googleapis.com') throw new Error('Unexpected fixture request');
      const items = u.pathname.endsWith('/playlistItems') ? [upload, stale].map(({ id }) => ({
        snippet: { resourceId: { videoId: id } }, contentDetails: { videoId: id },
      })) : u.pathname.endsWith('/search') ? (
        u.searchParams.get('eventType') === 'upcoming' && u.searchParams.get('channelId') === upcoming.snippet.channelId
          ? [{ id: { videoId: upcoming.id } }] : []
      ) : [upload, stale, upcoming].filter(video => u.searchParams.get('id').split(',').includes(video.id));
      return Response.json({ items });
    };
  `;
  try {
    await exec(process.execPath, ['--import', `data:text/javascript;base64,${Buffer.from(mock).toString('base64')}`, buildFile], {
      cwd: publish,
      env: { YT_API_KEY: 'fixture-key', INCIDENT_FIXTURE: JSON.stringify({ stale, upload, upcoming }) },
    });
    const html = await readFile(join(publish, 'public/index.html'), 'utf8');
    assert.deepEqual([...html.matchAll(/\bsrc="(https:\/\/www\.youtube\.com\/embed\/[^"?]+)/g)].map(match => match[1]), [
      `https://www.youtube.com/embed/${upcoming.id}`,
    ]);
  } finally {
    await rm(publish, { recursive: true, force: true });
  }
});
