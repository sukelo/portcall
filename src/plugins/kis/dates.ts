/**
 * KIS dates are Korean business dates, so they are worked out in Seoul rather
 * than wherever this happens to run. The two are not always the same day:
 * this host sits at UTC+7, two hours behind, so between midnight and 02:00 in
 * Korea the local date is still yesterday — which is the middle of the US
 * session, exactly when a default of "today" matters.
 */
const SEOUL_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function stamp(date: Date): string {
  return SEOUL_DATE.format(date).replaceAll('-', '');
}

export function today(): string {
  return stamp(new Date());
}

export function startOfYear(): string {
  return `${today().slice(0, 4)}0101`;
}

export function daysAgo(days: number): string {
  // Korea has no daylight saving, so a fixed day length is exact here.
  return stamp(new Date(Date.now() - days * 24 * 60 * 60 * 1000));
}

/** The same shift, from a given YYYYMMDD rather than from today. */
export function daysBefore(date: string, days: number): string {
  const at = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)));
  if (Number.isNaN(at)) return date;
  return new Date(at - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
}
