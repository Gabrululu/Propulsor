import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getSplitHistory } from "@/lib/stellar/contracts";
import { getIncomingUsdc } from "@/lib/stellar/incomingPayments";
import {
  PROOF_THRESHOLD_MONTHS,
  achievements,
  computeStreak,
  monthLabel,
  monthSummary,
  recentMonths,
  shareText,
  type IncomingPayment,
  type SplitRecord,
} from "@/lib/savingsProgress";

const SUMMARY_MONTHS = 6;

interface Data {
  history: SplitRecord[];
  payments: IncomingPayment[];
}

/**
 * Saving streak, badges and the monthly summary. `protectedUsdc` is what the
 * savings vaults (not the everyday one) hold now; null while it loads.
 */
export default function SavingsProgress({
  publicKey,
  protectedUsdc,
}: {
  publicKey: string | null;
  protectedUsdc: number | null;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [month, setMonth] = useState(() => recentMonths(new Date(), 1)[0]);
  const [shared, setShared] = useState("");
  const loading = useRef(false);

  const load = useCallback(async () => {
    if (!publicKey || loading.current) return;
    loading.current = true;
    setFailed(false);
    try {
      const since = new Date();
      since.setUTCMonth(since.getUTCMonth() - SUMMARY_MONTHS, 1);
      const [history, payments] = await Promise.all([
        getSplitHistory(publicKey),
        getIncomingUsdc(publicKey, since),
      ]);
      setData({ history, payments });
    } catch {
      setFailed(true);
    } finally {
      loading.current = false;
    }
  }, [publicKey]);

  useEffect(() => {
    load();
  }, [load]);

  const now = useMemo(() => new Date(), []);
  const months = useMemo(() => recentMonths(now, SUMMARY_MONTHS), [now]);
  const streak = useMemo(() => (data ? computeStreak(data.history, now) : null), [data, now]);
  const badges = useMemo(
    () => (data && streak ? achievements(data.history, streak, protectedUsdc ?? 0) : []),
    [data, streak, protectedUsdc],
  );
  const summary = useMemo(
    () => (data ? monthSummary(month, data.payments, data.history) : null),
    [data, month],
  );

  const share = async () => {
    if (!streak) return;
    const text = shareText(streak);
    const url = window.location.origin;
    try {
      if (navigator.share) {
        await navigator.share({ text, url });
        return;
      }
      await navigator.clipboard.writeText(`${text} ${url}`);
      setShared("Copiado. Pégalo donde quieras compartirlo.");
    } catch {
      // The user closed the share sheet
    }
  };

  if (!publicKey) return null;

  return (
    <section aria-labelledby="progress-title" className="bg-card-dark border border-pink-subtle rounded-sm p-5 mb-8 space-y-5">
      <div>
        <span className="font-mono text-[0.65rem] uppercase tracking-widest text-primary">→ Tu progreso</span>
        <h2 id="progress-title" className="sr-only">Tu progreso de ahorro</h2>
      </div>

      {failed && (
        <div role="alert" className="flex items-center justify-between gap-3">
          <p className="text-xs font-mono text-body-muted">No pudimos leer tu historial. Puede ser la red de Stellar.</p>
          <button type="button" onClick={load} className="btn-outline-pink text-xs py-1.5 px-3 rounded-sm shrink-0">
            Reintentar
          </button>
        </div>
      )}

      {!failed && !streak && <p className="text-xs font-mono text-body-muted" aria-live="polite">Cargando tu progreso…</p>}

      {streak && (
        <>
          {/* Streak */}
          <div>
            <p className="text-2xl font-bold text-foreground">
              {streak.current > 0 ? (
                <>
                  🔥 {streak.current} {streak.current === 1 ? "mes" : "meses seguidos"}
                </>
              ) : (
                "Empieza tu racha"
              )}
            </p>
            <p className="text-xs text-body-muted mt-1">
              {streak.savedThisMonth
                ? "Este mes ya ahorraste ✓"
                : streak.atRisk
                  ? "Separa un ingreso este mes para no perder tu racha."
                  : "Cada mes en que separas un ingreso suma a tu racha."}
            </p>

            <div className="mt-4">
              <div className="flex justify-between gap-2 text-xs font-mono text-body-muted mb-1">
                <span>Prueba de ahorro constante</span>
                <span className="whitespace-nowrap">
                  {Math.min(streak.monthsThisYear, PROOF_THRESHOLD_MONTHS)}/{PROOF_THRESHOLD_MONTHS} meses
                </span>
              </div>
              <div
                className="h-1.5 bg-deep rounded-sm overflow-hidden"
                role="progressbar"
                aria-label="Meses ahorrados para la prueba de ahorro constante"
                aria-valuemin={0}
                aria-valuemax={PROOF_THRESHOLD_MONTHS}
                aria-valuenow={Math.min(streak.monthsThisYear, PROOF_THRESHOLD_MONTHS)}
              >
                <div
                  className="h-full transition-all duration-700"
                  style={{ width: `${(Math.min(streak.monthsThisYear, PROOF_THRESHOLD_MONTHS) / PROOF_THRESHOLD_MONTHS) * 100}%`, backgroundColor: "var(--mint)" }}
                />
              </div>
              <p className="text-[0.7rem] text-body-muted mt-1">
                {streak.monthsThisYear >= PROOF_THRESHOLD_MONTHS
                  ? "Ya puedes demostrar que ahorras, sin mostrar cuánto."
                  : `Ahorra ${PROOF_THRESHOLD_MONTHS - streak.monthsThisYear} ${PROOF_THRESHOLD_MONTHS - streak.monthsThisYear === 1 ? "mes más" : "meses más"} en el año para poder demostrarlo.`}
              </p>
            </div>
          </div>

          {/* Badges */}
          <div>
            <h3 className="font-mono text-xs uppercase tracking-widest text-body-muted mb-2">Logros</h3>
            <ul className="grid grid-cols-3 sm:grid-cols-6 gap-2">
              {badges.map((badge) => (
                <li
                  key={badge.id}
                  className={`rounded-sm border p-2 text-center ${
                    badge.unlocked ? "border-mint-visible bg-deep" : "border-border opacity-40"
                  }`}
                  title={badge.description}
                >
                  <span className="text-xl" aria-hidden="true">{badge.icon}</span>
                  <p className="text-[0.65rem] leading-tight text-foreground mt-1">{badge.title}</p>
                  <span className="sr-only">
                    {badge.unlocked ? "Conseguido" : "Pendiente"}: {badge.description}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {/* Monthly summary */}
          {summary && (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <h3 className="font-mono text-xs uppercase tracking-widest text-body-muted">Resumen del mes</h3>
                <label className="sr-only" htmlFor="summary-month">Mes</label>
                <select
                  id="summary-month"
                  value={month}
                  onChange={(e) => setMonth(e.target.value)}
                  className="bg-deep border border-border rounded-sm px-2 py-1 text-xs font-mono text-foreground"
                >
                  {months.map((m) => (
                    <option key={m} value={m}>{monthLabel(m)}</option>
                  ))}
                </select>
              </div>
              <dl className="grid grid-cols-2 gap-3">
                <div className="bg-deep rounded-sm p-3">
                  <dt className="font-mono text-[0.6rem] uppercase tracking-wider text-body-muted">Recibiste</dt>
                  <dd className="font-mono text-sm font-bold text-foreground mt-0.5">
                    {summary.received.toFixed(2)} USDC
                  </dd>
                  <dd className="text-[0.65rem] text-body-muted">
                    {summary.payments} {summary.payments === 1 ? "pago" : "pagos"}
                  </dd>
                </div>
                <div className="bg-deep rounded-sm p-3">
                  <dt className="font-mono text-[0.6rem] uppercase tracking-wider text-body-muted">Ahorraste</dt>
                  <dd className={`font-mono text-sm font-bold mt-0.5 ${summary.saved ? "text-mint" : "text-body-muted"}`}>
                    {summary.saved ? "Sí ✓" : month === months[0] ? "Aún no" : "No"}
                  </dd>
                  {month === months[0] && protectedUsdc !== null && (
                    <dd className="text-[0.65rem] text-body-muted">{protectedUsdc.toFixed(2)} USDC protegidos hoy</dd>
                  )}
                </div>
              </dl>
            </div>
          )}

          <div>
            <button type="button" onClick={share} className="btn-outline-pink text-xs py-2 px-4 rounded-sm min-h-11">
              Compartir mi racha
            </button>
            <p className="text-[0.65rem] text-body-muted mt-1">Se comparte sin montos.</p>
            {shared && <p className="text-xs font-mono text-mint mt-1" aria-live="polite">{shared}</p>}
          </div>
        </>
      )}
    </section>
  );
}
