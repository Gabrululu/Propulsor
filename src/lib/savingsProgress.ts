/**
 * Saving streak, achievements and the monthly summary.
 *
 * A month counts as "saved" when the user split at least one income that
 * calendar month (UTC), read from SplitProtocol's split history: the same rule
 * the consistent-saving proof uses (zk/risc0/consistent_saving), so the streak
 * and the proof never disagree. Amounts received come from the user's incoming
 * USDC payments.
 */

export interface SplitRecord {
  timestamp: number; // seconds
  income: bigint; // stroops
}

export interface IncomingPayment {
  createdAt: string; // ISO date
  amount: number; // USDC
}

/** Months the consistent-saving proof needs out of the last 12. */
export const PROOF_THRESHOLD_MONTHS = 6;

/** "2026-12", in UTC, like the proof. */
export function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function previousMonth(key: string): string {
  const [year, month] = key.split("-").map(Number);
  return monthKey(new Date(Date.UTC(year, month - 2, 1)));
}

/** The last `count` month keys, newest first, starting at `now`'s month. */
export function recentMonths(now: Date, count: number): string[] {
  const months = [monthKey(now)];
  while (months.length < count) months.push(previousMonth(months[months.length - 1]));
  return months;
}

export function savedMonths(history: SplitRecord[]): Set<string> {
  return new Set(history.map((record) => monthKey(new Date(record.timestamp * 1000))));
}

export interface Streak {
  /** Consecutive months saved, up to this month or, if not yet, last month. */
  current: number;
  /** Saved last month but not yet this month: the streak ends if this month passes. */
  atRisk: boolean;
  savedThisMonth: boolean;
  /** Months saved among the 12 ending this month (what the proof counts). */
  monthsThisYear: number;
  longest: number;
}

export function computeStreak(history: SplitRecord[], now: Date): Streak {
  const saved = savedMonths(history);
  const thisMonth = monthKey(now);
  const savedThisMonth = saved.has(thisMonth);

  let current = 0;
  let cursor = savedThisMonth ? thisMonth : previousMonth(thisMonth);
  while (saved.has(cursor)) {
    current++;
    cursor = previousMonth(cursor);
  }

  let longest = 0;
  for (const month of saved) {
    if (saved.has(previousMonth(month))) continue; // not the start of a run
    let length = 0;
    let next = month;
    while (saved.has(next)) {
      length++;
      const [year, m] = next.split("-").map(Number);
      next = monthKey(new Date(Date.UTC(year, m, 1)));
    }
    longest = Math.max(longest, length);
  }

  const lastYear = new Set(recentMonths(now, 12));
  const monthsThisYear = [...saved].filter((month) => lastYear.has(month)).length;

  return { current, atRisk: !savedThisMonth && current > 0, savedThisMonth, monthsThisYear, longest };
}

export type AchievementId =
  | "first-split"
  | "streak-3"
  | "proof-ready"
  | "streak-12"
  | "protected-100"
  | "protected-1000";

export interface Achievement {
  id: AchievementId;
  icon: string;
  title: string;
  description: string;
  unlocked: boolean;
}

/** Badges from what the user has done; nothing is stored. */
export function achievements(history: SplitRecord[], streak: Streak, protectedUsdc: number): Achievement[] {
  return [
    {
      id: "first-split",
      icon: "🌱",
      title: "Primer paso",
      description: "Separaste tu primer ingreso.",
      unlocked: history.length > 0,
    },
    {
      id: "streak-3",
      icon: "🔥",
      title: "3 meses seguidos",
      description: "Separaste tres meses sin cortar.",
      unlocked: streak.longest >= 3,
    },
    {
      id: "proof-ready",
      icon: "✅",
      title: "Ahorro constante",
      description: `Ahorraste ${PROOF_THRESHOLD_MONTHS} meses del último año: ya puedes demostrarlo.`,
      unlocked: streak.monthsThisYear >= PROOF_THRESHOLD_MONTHS,
    },
    {
      id: "streak-12",
      icon: "🏆",
      title: "Un año entero",
      description: "Doce meses seguidos ahorrando.",
      unlocked: streak.longest >= 12,
    },
    {
      id: "protected-100",
      icon: "🛡️",
      title: "Primeros 100",
      description: "Tienes 100 USDC protegidos en tus bóvedas de ahorro.",
      unlocked: protectedUsdc >= 100,
    },
    {
      id: "protected-1000",
      icon: "💎",
      title: "Mil protegidos",
      description: "Tienes 1.000 USDC protegidos en tus bóvedas de ahorro.",
      unlocked: protectedUsdc >= 1000,
    },
  ];
}

export interface MonthSummary {
  month: string; // "2026-12"
  received: number; // USDC
  payments: number;
  saved: boolean;
}

export function monthSummary(month: string, payments: IncomingPayment[], history: SplitRecord[]): MonthSummary {
  const inMonth = payments.filter((payment) => monthKey(new Date(payment.createdAt)) === month);
  return {
    month,
    received: inMonth.reduce((sum, payment) => sum + payment.amount, 0),
    payments: inMonth.length,
    saved: savedMonths(history).has(month),
  };
}

const MONTH_NAMES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

/** "diciembre de 2026" */
export function monthLabel(month: string): string {
  const [year, m] = month.split("-").map(Number);
  return `${MONTH_NAMES[m - 1]} de ${year}`;
}

/**
 * What the user shares. No amounts: privacy is the promise, and the
 * consistent-saving proof is the way to show more without showing balances.
 */
export function shareText(streak: Streak): string {
  if (streak.current >= 2) {
    return `Llevo ${streak.current} meses seguidos ahorrando con Propulsor 💜 Mi dinero se separa solo apenas llega.`;
  }
  if (streak.current === 1) {
    return "Este mes empecé a ahorrar con Propulsor 💜 Mi dinero se separa solo apenas llega.";
  }
  return "Estoy ahorrando con Propulsor 💜 Mi dinero se separa solo apenas llega.";
}
