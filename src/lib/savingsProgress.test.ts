import { describe, expect, it } from "vitest";
import {
  achievements,
  computeStreak,
  monthLabel,
  monthSummary,
  recentMonths,
  shareText,
  type SplitRecord,
} from "./savingsProgress";

const at = (iso: string): SplitRecord => ({ timestamp: Date.parse(iso) / 1000, income: 10_0000000n });
const now = new Date("2026-12-09T12:00:00Z");

describe("computeStreak", () => {
  it("counts consecutive months up to this month", () => {
    const streak = computeStreak([at("2026-10-03T00:00:00Z"), at("2026-11-20T00:00:00Z"), at("2026-12-01T00:00:00Z")], now);
    expect(streak).toMatchObject({ current: 3, atRisk: false, savedThisMonth: true, monthsThisYear: 3, longest: 3 });
  });

  it("keeps last month's streak alive, at risk, until this month ends", () => {
    const streak = computeStreak([at("2026-10-03T00:00:00Z"), at("2026-11-20T00:00:00Z")], now);
    expect(streak).toMatchObject({ current: 2, atRisk: true, savedThisMonth: false });
  });

  it("breaks on a skipped month but remembers the longest run", () => {
    const history = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-10", "2026-12"].map((m) => at(`${m}-15T00:00:00Z`));
    expect(computeStreak(history, now)).toMatchObject({ current: 1, longest: 4, monthsThisYear: 6 });
  });

  it("uses UTC months, like the consistent-saving proof", () => {
    // 1 Dec 02:00 UTC is still 30 Nov in Lima
    const streak = computeStreak([at("2026-12-01T02:00:00Z")], now);
    expect(streak.savedThisMonth).toBe(true);
  });

  it("crosses the new year", () => {
    const streak = computeStreak([at("2026-12-20T00:00:00Z"), at("2027-01-05T00:00:00Z")], new Date("2027-01-10T00:00:00Z"));
    expect(streak.current).toBe(2);
  });

  it("only counts the last 12 months toward the proof", () => {
    const streak = computeStreak([at("2025-11-15T00:00:00Z"), at("2025-12-15T00:00:00Z"), at("2026-12-02T00:00:00Z")], now);
    expect(streak.monthsThisYear).toBe(1);
  });

  it("is zero with no splits", () => {
    expect(computeStreak([], now)).toMatchObject({ current: 0, atRisk: false, longest: 0, monthsThisYear: 0 });
  });
});

describe("achievements", () => {
  it("unlocks from the history and the protected balance", () => {
    const history = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"].map((m) => at(`${m}-10T00:00:00Z`));
    const unlocked = achievements(history, computeStreak(history, now), 150)
      .filter((a) => a.unlocked)
      .map((a) => a.id);
    expect(unlocked).toEqual(["first-split", "streak-3", "proof-ready", "protected-100"]);
  });

  it("starts with everything locked", () => {
    expect(achievements([], computeStreak([], now), 0).some((a) => a.unlocked)).toBe(false);
  });
});

describe("monthSummary", () => {
  it("adds up the month's incoming payments only", () => {
    const payments = [
      { createdAt: "2026-12-02T10:00:00Z", amount: 100 },
      { createdAt: "2026-12-20T10:00:00Z", amount: 50.5 },
      { createdAt: "2026-11-30T23:00:00Z", amount: 999 },
    ];
    expect(monthSummary("2026-12", payments, [at("2026-12-03T00:00:00Z")])).toEqual({
      month: "2026-12",
      received: 150.5,
      payments: 2,
      saved: true,
    });
  });
});

describe("formatting", () => {
  it("names months in Spanish", () => {
    expect(monthLabel("2026-09")).toBe("septiembre de 2026");
    expect(recentMonths(new Date("2026-02-10T00:00:00Z"), 3)).toEqual(["2026-02", "2026-01", "2025-12"]);
  });

  it("shares the streak without any amount", () => {
    const text = shareText(computeStreak([at("2026-11-02T00:00:00Z"), at("2026-12-02T00:00:00Z")], now));
    expect(text).toContain("2 meses seguidos");
    expect(text).not.toMatch(/\d+(\.\d+)?\s*(USDC|S\/)/);
  });
});
