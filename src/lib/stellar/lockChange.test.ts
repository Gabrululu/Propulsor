import { describe, expect, it } from "vitest";
import { isStricterLock, LOCK_CHANGE_DELAY_S } from "./contracts";

// Same cases as contracts/time_vault/src/test.rs; the screen uses this to say
// whether a change applies now or in 7 days.
const lock = { unlock_timestamp: 1_000n, goal_amount: 500n };

describe("isStricterLock", () => {
  it("later date or higher goal is stricter", () => {
    expect(isStricterLock(lock, 2_000n, 500n)).toBe(true);
    expect(isStricterLock(lock, 1_000n, 900n)).toBe(true);
  });

  it("dropping a condition is stricter", () => {
    expect(isStricterLock(lock, 1_000n, null)).toBe(true);
    expect(isStricterLock(lock, null, 500n)).toBe(true);
  });

  it("earlier date or lower goal must wait", () => {
    expect(isStricterLock(lock, 900n, 500n)).toBe(false);
    expect(isStricterLock(lock, 1_000n, 100n)).toBe(false);
  });

  it("adding a condition must wait, even a far date", () => {
    expect(isStricterLock({ unlock_timestamp: null, goal_amount: 500n }, 99_999_999n, 500n)).toBe(false);
    expect(isStricterLock({ unlock_timestamp: 1_000n, goal_amount: null }, 1_000n, 1n)).toBe(false);
  });

  it("waits seven days, like CHANGE_DELAY", () => {
    expect(LOCK_CHANGE_DELAY_S).toBe(604_800);
  });
});
