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
  date.setUTCDate(date.getUTCDate() - weekday);
  const serviceDate = date.toISOString().slice(0, 10);
  const at = time => Date.parse(serviceDate + 'T' + time + ':00+10:00');
  const policy = {
    date: serviceDate, expected: at('09:30'), deadline: at('09:15'), opens: at('07:45'), closes: at('16:00'),
  };
  if (weekday !== 0) return { ...policy, activity: 'between-services' };
  if (Object.hasOwn(EXCEPTIONS, today)) return { ...policy, activity: 'exception' };
  if (now < policy.opens || now >= policy.closes) return { ...policy, activity: 'outside-window' };
  return { ...policy, activity: 'active' };
}

export function isVideoId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
}

export function parseTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

export function isRockhamptonTitle(title, date) {
  if (typeof title !== 'string') return false;
  const dateWords = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(date + 'T00:00:00Z')).toLowerCase();
  const normalized = title.trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/^sunday morning service /, 'sunday service ')
    .replace(/^sunday service 0(?=\d )/, 'sunday service ')
    .replace(/\s*[-|–—]\s*(?:oasis church )?rockhampton$/, '');
  return normalized === 'sunday service ' + dateWords;
}

export function viewerLabel(selection, today, exceptions) {
  if (selection.date === today) {
    if (selection.state === 'replay') return 'Today’s Sunday service replay';
    if (selection.state === 'upcoming') return 'Today’s Sunday service · Check the player for the broadcast start';
    return 'Today’s Sunday service · Check the player for live status';
  }
  const previous = 'Previous service · ' + selection.date;
  if (Object.hasOwn(exceptions, today)) return exceptions[today] + ' ' + previous;
  if (new Date(today + 'T00:00:00Z').getUTCDay() === 0) {
    return 'Today’s stream has not been confirmed here. ' + previous;
  }
  return previous;
}
