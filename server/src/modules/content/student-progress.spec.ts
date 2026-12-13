import { describe, expect, it } from "@jest/globals";
import { liveStreak, streakFromDates } from "./student-progress";

const now = new Date(2026, 11, 13, 15, 0); // Sun 13 Dec 2026, 15:00 local
const day = (offset: number, hour = 10) => new Date(2026, 11, 13 + offset, hour, 0);

describe("streakFromDates", () => {
  it("is 0 with no activity", () => {
    expect(streakFromDates([], now)).toBe(0);
  });

  it("counts consecutive days ending today", () => {
    expect(streakFromDates([day(0), day(-1), day(-2), day(-2, 18)], now)).toBe(3);
  });

  it("keeps yesterday's streak alive before the student studies today", () => {
    expect(streakFromDates([day(-1), day(-2)], now)).toBe(2);
  });

  it("stops at the first missed day", () => {
    expect(streakFromDates([day(0), day(-1), day(-3), day(-4)], now)).toBe(2);
  });

  it("is 0 when the last activity was two or more days ago", () => {
    expect(streakFromDates([day(-2), day(-3)], now)).toBe(0);
  });
});

describe("liveStreak", () => {
  it("keeps the stored streak when the last activity was today or yesterday", () => {
    expect(liveStreak(4, day(0), now)).toBe(4);
    expect(liveStreak(4, day(-1, 1), now)).toBe(4);
  });

  it("drops to 0 once a full day has passed without study", () => {
    expect(liveStreak(4, day(-2, 23), now)).toBe(0);
    expect(liveStreak(4, null, now)).toBe(0);
  });
});
