import { describe, expect, test } from "bun:test";

import { dayHeading, shortAge } from "./dates.ts";

const now = new Date(2026, 11, 31, 10, 0).getTime();
const at = (...parts: [number, number, number, number, number]) => new Date(...parts).toISOString();

describe("dates", () => {
  test("an age is short, and a date once it is no longer today's business", () => {
    expect(shortAge(at(2026, 11, 31, 9, 15), "ja", now)).toBe("45分前");
    expect(shortAge(at(2026, 11, 30, 23, 0), "ja", now)).toBe("11時間前");
    expect(shortAge(at(2026, 11, 28, 9, 0), "ja", now)).toBe("12月28日");
    expect(shortAge(at(2025, 11, 28, 9, 0), "ja", now)).toBe("2025年12月28日");
  });

  test("a date in the future is not a negative age", () => {
    expect(shortAge(at(2027, 0, 1, 9, 0), "en", now)).not.toContain("-");
  });

  test("today and yesterday go by the calendar and not by hours", () => {
    expect(dayHeading(at(2026, 11, 31, 0, 5), "ja", now)).toStartWith("今日");
    expect(dayHeading(at(2026, 11, 30, 23, 55), "ja", now)).toStartWith("昨日");
    expect(dayHeading(at(2026, 11, 29, 12, 0), "ja", now)).toBe("12月29日(火)");
  });
});
