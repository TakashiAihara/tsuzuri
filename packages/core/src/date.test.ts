import { describe, expect, test } from "bun:test";

import { parseFeedDate, timeZoneOffsetMinutes, tryParseFeedDate } from "./date.ts";

const NOW = new Date("2026-08-09T12:00:00Z");

describe("tryParseFeedDate: standard formats", () => {
  test("parses RFC 822 as used by RSS 2.0", () => {
    expect(tryParseFeedDate("Sat, 09 Aug 2026 03:04:05 GMT", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T03:04:05.000Z",
    );
  });

  test("parses RFC 3339 as used by Atom", () => {
    expect(tryParseFeedDate("2026-08-09T12:04:05+09:00", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T03:04:05.000Z",
    );
  });

  test("parses zone abbreviations the engine does not know", () => {
    expect(tryParseFeedDate("Sat, 09 Aug 2026 12:04:05 JST", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T03:04:05.000Z",
    );
  });

  test("leaves ambiguous abbreviations to the engine instead of guessing", () => {
    // IST is India, Israel or Ireland depending on the publisher. Guessing one
    // would silently shift timestamps by hours, so it must not be in our map.
    const parsed = tryParseFeedDate("Sat, 09 Aug 2026 12:04:05 IST", { now: NOW });
    expect(parsed === null || parsed instanceof Date).toBe(true);
  });
});

describe("tryParseFeedDate: locale formats from scraped pages", () => {
  test("parses a Japanese date with time", () => {
    expect(
      tryParseFeedDate("2026年8月9日 12:04", { now: NOW, assumeOffsetMinutes: 540 })?.toISOString(),
    ).toBe("2026-08-09T03:04:00.000Z");
  });

  test("parses a Japanese date with 時分 notation and a weekday", () => {
    expect(
      tryParseFeedDate("2026年08月09日（土） 12時04分", {
        now: NOW,
        assumeOffsetMinutes: 540,
      })?.toISOString(),
    ).toBe("2026-08-09T03:04:00.000Z");
  });

  test("treats a zoneless timestamp as UTC unless told otherwise", () => {
    expect(tryParseFeedDate("2026-08-09 03:04:05", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T03:04:05.000Z",
    );
  });
});

describe("tryParseFeedDate: what scraped pages and APIs write", () => {
  const read = (input: string, timeZone?: string) =>
    tryParseFeedDate(input, { now: NOW, ...(timeZone ? { timeZone } : {}) })?.toISOString();

  test("dots, and a weekday in brackets", () => {
    expect(read("2026.8.9")).toBe("2026-08-09T00:00:00.000Z");
    expect(read("2026/08/09（日） 10:00")).toBe("2026-08-09T10:00:00.000Z");
  });

  test("seconds and milliseconds since 1970", () => {
    expect(read("1786233600")).toBe("2026-08-09T00:00:00.000Z");
    expect(read("1786233600000")).toBe("2026-08-09T00:00:00.000Z");
  });

  test("a time without a zone is in the one given, summer and winter", () => {
    expect(read("2026-08-09 12:00", "Asia/Tokyo")).toBe("2026-08-09T03:00:00.000Z");
    expect(read("2026-07-01 12:00", "Europe/Berlin")).toBe("2026-07-01T10:00:00.000Z");
    expect(read("2026-01-01 12:00", "Europe/Berlin")).toBe("2026-01-01T11:00:00.000Z");
    // The night the clocks go forward: 00:30 is still winter time.
    expect(read("2026-03-29 00:30", "Europe/Berlin")).toBe("2026-03-28T23:30:00.000Z");
    expect(read("2026-03-29 03:30", "Europe/Berlin")).toBe("2026-03-29T01:30:00.000Z");
  });

  test("a time that says its zone keeps it", () => {
    expect(read("2026-08-09T03:00:00Z", "Asia/Tokyo")).toBe("2026-08-09T03:00:00.000Z");
    expect(read("Sun, 09 Aug 2026 03:00:00 GMT", "Asia/Tokyo")).toBe("2026-08-09T03:00:00.000Z");
    expect(read("Sun, 09 Aug 2026 12:00:00 JST", "Europe/Berlin")).toBe("2026-08-09T03:00:00.000Z");
  });

  test("a date without a year is not a date in 2001", () => {
    for (const input of [
      "12/31",
      "12/31 10:00",
      "Aug 9",
      "Aug 9 10:00:00 +0900",
      "Aug 9 10am",
      "01/01",
    ]) {
      expect(read(input)).toBeUndefined();
    }
    expect(read("Sun, 09 Aug 26 03:00:00 GMT")).toBe("2026-08-09T03:00:00.000Z");
  });

  test("a written-out date does not depend on the zone of this machine", () => {
    // Date reads these in the local zone, so one host would store another
    // time than the next.
    expect(read("Aug 9, 2026 1:05 AM")).toBe("2026-08-09T01:05:00.000Z");
    expect(read("9 August 2026", "Asia/Tokyo")).toBe("2026-08-08T15:00:00.000Z");
  });

  test.each(["UTC", "America/New_York", "Asia/Tokyo"])("on a machine in %s", (zone) => {
    const before = process.env.TZ;
    process.env.TZ = zone;
    try {
      // No clock in New York shows this time: it goes from 2:00 to 3:00.
      expect(read("March 8, 2026 2:30 AM")).toBe("2026-03-08T02:30:00.000Z");
      expect(read("Aug 9, 2026 1:05 PM", "Asia/Tokyo")).toBe("2026-08-09T04:05:00.000Z");
      expect(read("2026-08-09T12:57:01.123")).toBe("2026-08-09T12:57:01.123Z");
      expect(read("2026-08")).toBe("2026-08-01T00:00:00.000Z");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});

describe("tryParseFeedDate: which zone, and which number is the year", () => {
  const inTokyo = (raw: string) =>
    tryParseFeedDate(raw, {
      now: new Date("2027-01-01T00:00:00Z"),
      timeZone: "Asia/Tokyo",
    })?.toISOString();

  test.each([
    ["Wed, 30 Dec 2026 10:00:00 Z", "2026-12-30T10:00:00.000Z"],
    ["2026-12-30T10:00:00z", "2026-12-30T10:00:00.000Z"],
    ["Wed, 30 Dec 2026 10:00:00 gmt", "2026-12-30T10:00:00.000Z"],
    ["Wed, 30 Dec 2026 10:00:00 GMT+9", "2026-12-30T01:00:00.000Z"],
    ["Wed, 30 Dec 2026 10:00:00 -9:00", "2026-12-30T19:00:00.000Z"],
    ["Wed, 30 Dec 2026 10:00:00 +0000 (UTC)", "2026-12-30T10:00:00.000Z"],
    ["Wed Dec 30 10:00:00 +0000 2026", "2026-12-30T10:00:00.000Z"],
    ["Wed Dec 30 10:00:00 JST 2026", "2026-12-30T01:00:00.000Z"],
    ["Dec 30, 2026 10:00 AM EST", "2026-12-30T15:00:00.000Z"],
    ["Wed, 30-Dec-2026 10:00:00 GMT", "2026-12-30T10:00:00.000Z"],
    ["30-Dec-2026 10:00:00 +0000", "2026-12-30T10:00:00.000Z"],
    ["30 Dec 2026 GMT", "2026-12-30T00:00:00.000Z"],
  ])("%s says its zone", (raw, instant) => {
    expect(inTokyo(raw)).toBe(instant);
  });

  test.each([
    ["30-Dec-2026", "2026-12-29T15:00:00.000Z"],
    ["12-30-2026", "2026-12-29T15:00:00.000Z"],
    ["Dec 30, 2026 10:00 am", "2026-12-30T01:00:00.000Z"],
    ["Wed Dec 30 10:00:00 2026", "2026-12-30T01:00:00.000Z"],
  ])("%s does not", (raw, instant) => {
    expect(inTokyo(raw)).toBe(instant);
  });

  test.each(["30 Dec 10:00 +0900", "Dec 30 10:00", "12-30 10:00:00 GMT"])(
    "%s has no year",
    (raw) => {
      expect(inTokyo(raw)).toBeUndefined();
    },
  );
});

describe("tryParseFeedDate: relative timestamps", () => {
  test("resolves Japanese relative times against now", () => {
    expect(tryParseFeedDate("3分前", { now: NOW })?.toISOString()).toBe("2026-08-09T11:57:00.000Z");
    expect(tryParseFeedDate("2時間前", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T10:00:00.000Z",
    );
  });

  test("resolves English relative times against now", () => {
    expect(tryParseFeedDate("5 minutes ago", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T11:55:00.000Z",
    );
    expect(tryParseFeedDate("an hour ago", { now: NOW })?.toISOString()).toBe(
      "2026-08-09T11:00:00.000Z",
    );
  });
});

describe("tryParseFeedDate: implausible values", () => {
  test("rejects timestamps far in the future", () => {
    // Publisher clock drift regularly produces these, and they pin an item to
    // the top of every timeline until someone notices.
    expect(tryParseFeedDate("2031-01-01T00:00:00Z", { now: NOW })).toBeNull();
  });

  test("accepts a small amount of future skew", () => {
    expect(tryParseFeedDate("2026-08-09T13:00:00Z", { now: NOW })).not.toBeNull();
  });

  test("rejects the Unix epoch and other pre-2000 dates", () => {
    expect(tryParseFeedDate("1970-01-01T00:00:00Z", { now: NOW })).toBeNull();
    expect(tryParseFeedDate("Thu, 01 Jan 1970 00:00:00 GMT", { now: NOW })).toBeNull();
  });

  test("rejects unparseable junk", () => {
    expect(tryParseFeedDate("sometime last week-ish", { now: NOW })).toBeNull();
    expect(tryParseFeedDate("", { now: NOW })).toBeNull();
    expect(tryParseFeedDate(null, { now: NOW })).toBeNull();
  });
});

describe("parseFeedDate", () => {
  test("falls back to fetch time rather than dropping the item", () => {
    const fetchedAt = new Date("2026-08-09T11:00:00Z");
    expect(parseFeedDate("garbage", { now: NOW, fallback: fetchedAt })).toEqual(fetchedAt);
    expect(parseFeedDate("1970-01-01T00:00:00Z", { now: NOW, fallback: fetchedAt })).toEqual(
      fetchedAt,
    );
  });
});

describe("timeZoneOffsetMinutes", () => {
  test("resolves IANA names so rules can say tz: Asia/Tokyo", () => {
    expect(timeZoneOffsetMinutes("Asia/Tokyo", NOW)).toBe(540);
    expect(timeZoneOffsetMinutes("UTC", NOW)).toBe(0);
  });

  test("returns null for names the runtime does not know", () => {
    expect(timeZoneOffsetMinutes("Mars/Olympus_Mons", NOW)).toBeNull();
  });
});
