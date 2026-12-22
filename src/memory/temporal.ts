import * as chrono from "chrono-node";
import { DateTime } from "luxon";
import type { Clock } from "../clock.js";

export type DateWindow = { start: string; end: string };
export type TimeRef = {
  text: string;
  kind: "point" | "range" | "since";
  candidates: DateWindow[];
};

export function resolveTimeRefs(
  fullMessage: string,
  clock: Clock,
  tz: string,
): TimeRef[] {
  // The user's own words are at the start or end of a long paste; parsing all of it is slow.
  const message = ends(fullMessage, 2000);
  const now = DateTime.fromJSDate(clock.now(), { zone: tz });
  const refs: TimeRef[] = [];
  // Tell chrono the user's offset: otherwise "yesterday" is computed in the server's zone and can be a day off.
  const allParsed = chrono.parse(message, { instant: clock.now(), timezone: now.offset }, {
    forwardDate: false,
  });

  const lower = message.toLowerCase();

  // "between 22 and 24 October", "from 1 to 5 Nov": chrono reads only the last day of these.
  const span = lower.match(SPAN);
  if (span) {
    const month = MONTHS.indexOf(span[3]!.slice(0, 3)) + 1;
    let from = DateTime.fromObject({ year: now.year, month, day: +span[1]! }, { zone: tz });
    let to = DateTime.fromObject({ year: now.year, month, day: +span[2]! }, { zone: tz });
    if (from > now) (from = from.minus({ years: 1 })), (to = to.minus({ years: 1 }));
    if (from.isValid && to.isValid && from <= to) {
      refs.push({ text: span[0], kind: "range", candidates: [{ start: from.toFormat("yyyy-MM-dd"), end: to.toFormat("yyyy-MM-dd") }] });
    }
  }
  const dayOfThisMonth = lower.match(DAY_OF_THIS_MONTH);
  if (dayOfThisMonth) {
    const d = DateTime.fromObject({ year: now.year, month: now.month, day: +dayOfThisMonth[1]! }, { zone: tz });
    if (d.isValid && d <= now) refs.push(pointRef(dayOfThisMonth[0], [dayWindow(d)]));
  }
  // Those two are read above; chrono's partial reading of the same words would be wrong.
  const taken = [span, dayOfThisMonth].flatMap((m) => (m ? [[m.index!, m.index! + m[0].length] as const] : []));
  const parsed = allParsed.filter((r) => !taken.some(([a, b]) => r.index < b && r.index + r.text.length > a));

  if (/(?<!day before )\byesterday\b/.test(lower)) {
    refs.push(pointRef("yesterday", [dayWindow(now.minus({ days: 1 }))]));
  }
  if (/\btoday\b/.test(lower) || /\bthis morning\b/.test(lower)) {
    refs.push(pointRef("today", [dayWindow(now)]));
  }

  const lastWeekday = lower.match(/\blast\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/);
  if (lastWeekday) {
    const wd = weekdayIndex(lastWeekday[1]);
    refs.push(
      pointRef(lastWeekday[0], lastWeekdayCandidates(now, wd)),
    );
  }

  const bareWeekday = lower.match(
    /\b(on\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/,
  );
  if (bareWeekday && !lastWeekday) {
    const wd = weekdayIndex(bareWeekday[2]!);
    refs.push(pointRef(bareWeekday[0]!, bareWeekdayCandidates(now, wd)));
  }

  const lowerNum = lower.replace(/\b(a|one|two|three|four|five|six|seven|eight|nine|ten)\b(?=\s+(?:days?|weeks?)\s+ago\b)/g, (w) => String(NUMBER_WORDS[w]));
  const daysAgo = lowerNum.match(/\b(\d+)\s+days?\s+ago\b/);
  if (daysAgo) {
    const n = parseInt(daysAgo[1]!, 10);
    refs.push(pointRef(daysAgo[0]!, [dayWindow(now.minus({ days: n }))]));
  }

  const weeksAgo = lowerNum.match(/\b(\d+)\s+weeks?\s+ago\b/);
  if (weeksAgo) {
    const n = parseInt(weeksAgo[1]!, 10);
    const center = now.minus({ weeks: n });
    refs.push(
      pointRef(weeksAgo[0]!, [
        {
          start: center.minus({ days: 1 }).toFormat("yyyy-MM-dd"),
          end: center.plus({ days: 1 }).toFormat("yyyy-MM-dd"),
        },
      ]),
    );
  }

  const sinceMatch = lower.match(/\bsince\s+(.+?)(?:\?|$|,|\s+has|\s+any)/);
  if (sinceMatch) {
    const anchor = resolveTimeRefs(sinceMatch[1]!, clock, tz)[0];
    if (anchor?.candidates[0]) {
      refs.push({
        text: sinceMatch[0],
        kind: "since",
        candidates: [
          { start: anchor.candidates[0].start, end: now.toFormat("yyyy-MM-dd") },
        ],
      });
    }
  }

  if (/\blast week\b/.test(lower)) {
    const end = now.startOf("week").minus({ days: 1 });
    const start = end.startOf("week");
    refs.push({
      text: "last week",
      kind: "range",
      candidates: [
        {
          start: start.toFormat("yyyy-MM-dd"),
          end: end.toFormat("yyyy-MM-dd"),
        },
      ],
    });
  }

  if (/\b(last|this) month\b/.test(lower)) {
    const m = /\blast month\b/.test(lower) ? now.minus({ months: 1 }) : now;
    refs.push({ text: m === now ? "this month" : "last month", kind: "range", candidates: [monthWindow(m)] });
  }

  for (const r of parsed) {
    // "at night", "the weekend", "in the morning": a time of day or a habit, not a date.
    if (/^(?:(?:at|in|on|during|this|the)\s+)*(?:night|morning|afternoon|evening|noon|midnight|weekends?)\W*$/i.test(r.text.trim())) continue;
    // A bare clock time or number range ("from 5 to 10") names no day.
    if (r.start.isCertain("hour") && !(["day", "weekday", "month"] as const).some((k) => r.start.isCertain(k))) continue;
    if (/^(last|this) (month|week|year)$/i.test(r.text.trim())) continue; // handled above as ranges, not as one day
    if (r.start.isCertain("month") && !r.start.isCertain("day") && !r.start.isCertain("weekday")) {
      // "in October" is the whole month, not its first day.
      let m = DateTime.fromObject({ year: r.start.get("year")!, month: r.start.get("month")! }, { zone: tz });
      if (!r.start.isCertain("year") && m > now) m = m.minus({ years: 1 });
      refs.push({ text: r.text, kind: "range", candidates: [monthWindow(m)] });
      continue;
    }
    const start = DateTime.fromJSDate(r.start.date(), { zone: tz });
    if (r.end?.isCertain("day")) {
      // "between 22 and 24 October", "1-5 Nov"
      let from = start;
      let to = DateTime.fromJSDate(r.end.date(), { zone: tz });
      if (!r.start.isCertain("year") && from > now) (from = from.minus({ years: 1 })), (to = to.minus({ years: 1 }));
      if (to >= from) {
        refs.push({ text: r.text, kind: "range", candidates: [{ start: from.toFormat("yyyy-MM-dd"), end: to.toFormat("yyyy-MM-dd") }] });
        continue;
      }
    }
    if (r.start.isCertain("year")) {
      refs.push(
        pointRef(r.text, [dayWindow(start)]),
      );
    } else {
      let d = start.set({ year: now.year });
      if (d > now) d = d.set({ year: now.year - 1 });
      refs.push(pointRef(r.text, [dayWindow(d)]));
    }
  }

  const seen = new Set<string>();
  return refs.filter((r) => {
    const key = r.text + JSON.stringify(r.candidates);
    if (seen.has(key)) return false;
    seen.add(key);
    return r.candidates.length > 0;
  });
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const SPAN =
  /\b(?:between|from)\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:and|to|till|until|-)\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/;
const DAY_OF_THIS_MONTH = /\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\s+(?:of\s+)?this month\b/;

/** At most `max` characters: the start and the end of a longer text. */
export function ends(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max / 2)}\n${text.slice(-max / 2)}`;
}

const NUMBER_WORDS: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function monthWindow(m: DateTime): DateWindow {
  return { start: m.startOf("month").toFormat("yyyy-MM-dd"), end: m.endOf("month").toFormat("yyyy-MM-dd") };
}

function pointRef(text: string, candidates: DateWindow[]): TimeRef {
  return { text, kind: "point", candidates };
}

function dayWindow(dt: DateTime): DateWindow {
  const d = dt.toFormat("yyyy-MM-dd");
  return { start: d, end: d };
}

function weekdayIndex(name: string): number {
  const map: Record<string, number> = {
    monday: 1,
    tuesday: 2,
    wednesday: 3,
    thursday: 4,
    friday: 5,
    saturday: 6,
    sunday: 7,
  };
  return map[name] ?? 1;
}

function lastWeekdayCandidates(now: DateTime, targetIso: number): DateWindow[] {
  const candidates: DateWindow[] = [];
  let d = now.startOf("day");
  for (let i = 0; i < 14; i++) {
    d = d.minus({ days: 1 });
    if (d.weekday === targetIso) {
      candidates.push(dayWindow(d));
      if (candidates.length >= 2) break;
    }
  }
  if (now.weekday === targetIso) {
    const today = dayWindow(now);
    const prev = dayWindow(now.minus({ days: 7 }));
    return [today, prev];
  }
  return candidates.length ? candidates : [dayWindow(now.minus({ days: 7 }))];
}

function bareWeekdayCandidates(now: DateTime, targetIso: number): DateWindow[] {
  if (now.weekday === targetIso) {
    return [dayWindow(now), dayWindow(now.minus({ days: 7 }))];
  }
  let d = now.startOf("day");
  for (let i = 0; i < 7; i++) {
    d = d.minus({ days: 1 });
    if (d.weekday === targetIso) return [dayWindow(d)];
  }
  return [dayWindow(now.minus({ days: 7 }))];
}

export function formatDisplayDate(ymd: string, tz: string): string {
  const dt = DateTime.fromISO(ymd, { zone: tz });
  return dt.isValid ? dt.toFormat("ccc d LLL yyyy") : ymd;
}

export function stripDateExpressions(message: string): string {
  let out = message.replace(new RegExp(SPAN.source, "gi"), " ").replace(new RegExp(DAY_OF_THIS_MONTH.source, "gi"), " ");
  const refs = chrono.parse(out);
  for (const r of refs) {
    out = out.replace(r.text, " ");
  }
  return out.replace(/\b(yesterday|today|last week|last \w+day)\b/gi, " ");
}

export function resolveTemporal(message: string, now: Date, tz: string): TimeRef[] {
  return resolveTimeRefs(message, { now: () => now }, tz);
}
