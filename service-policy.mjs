export const CHANNEL = 'UC_yAZzgTnNNndgiTLeXX1Hg';
export const UPLOADS = 'UU_yAZzgTnNNndgiTLeXX1Hg';
export const CHANNEL_STREAMS = 'https://www.youtube.com/channel/' + CHANNEL + '/streams';
export const MINUTE = 60_000;
export const EXCEPTIONS = Object.freeze({
  '2026-12-27': 'There is no in-person service scheduled. Check YouTube for updates.',
  '2027-01-03': 'An online message is planned. Check YouTube for its release.',
});

export function brisbaneDate(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Brisbane', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  return ['year', 'month', 'day'].map(part => parts.find(item => item.type === part).value).join('-');
}

export function servicePolicy(now) {
  const today = brisbaneDate(now);
  const date = new Date(today + 'T00:00:00Z');
  const weekday = date.getUTCDay();
  if (weekday !== 0) date.setUTCDate(date.getUTCDate() + 7 - weekday);
  const serviceDate = date.toISOString().slice(0, 10);
  const at = time => Date.parse(serviceDate + 'T' + time + ':00+10:00');
  const policy = {
    date: serviceDate, expected: at('09:30'), deadline: at('09:15'), opens: at('07:45'), closes: at('16:00'),
  };
  const quietMissing = Object.hasOwn(EXCEPTIONS, serviceDate);
  if (weekday !== 0) return { ...policy, quietMissing, phase: 'upcoming', activity: 'active' };
  if (now < policy.opens || now >= policy.closes) return { ...policy, quietMissing, activity: 'outside-window' };
  return { ...policy, quietMissing, phase: 'service', activity: 'active' };
}

export function isVideoId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
}

export function parseTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

export function isRockhamptonTitle(title, date, videoId) {
  if (typeof title !== 'string') return false;
  const dateWords = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(date + 'T00:00:00Z')).toLowerCase();
  const normalized = title.trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/^sunday morning service /, 'sunday service ')
    .replace(/^sunday service 0(?=\d )/, 'sunday service ')
    .replace(/\s*[-|–—]\s*(?:oasis church )?rockhampton$/, '');
  // The confirmed online-only Christmas Day replay premiere uses this exact dated suffix.
  if (date === '2026-12-27' && normalized === 'sunday service ' + dateWords + ' (christmas day service)') return true;
  // Confirmed official premiere on 3 Jan 2027 at 9:30 AEST, with a one-year title typo.
  // Scope to the one verified ID and actual service date; channel, time, visibility,
  // embeddability and candidate uniqueness remain required by the caller.
  if (date === '2027-01-03' && videoId === '6BXREnyuO3k' &&
      normalized === 'sunday service 3 january 2026') return true;
  return normalized === 'sunday service ' + dateWords;
}

export function viewerLabel(selection, today, exceptions) {
  if (selection.date === today) {
    if (selection.state === 'replay') return 'Today’s Sunday service replay';
    if (selection.state === 'upcoming') return 'Today’s Sunday service · Check the player for the broadcast start';
    return 'Today’s Sunday service · Check the player for live status';
  }
  if (selection.state === 'upcoming' && selection.date > today) return 'Upcoming Sunday service · ' + selection.date;
  const previous = 'Previous service · ' + selection.date;
  if (Object.hasOwn(exceptions, today)) return exceptions[today] + ' ' + previous;
  if (new Date(today + 'T00:00:00Z').getUTCDay() === 0) {
    return 'Today’s stream has not been confirmed here. ' + previous;
  }
  return previous;
}
