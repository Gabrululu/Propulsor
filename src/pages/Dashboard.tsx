import { useState, useEffect, useRef, useCallback } from "react";
import { errorMessage } from "@/lib/utils";
import DashboardLayout from "@/components/DashboardLayout";
import SplitBar from "@/components/SplitBar";
import TxRow from "@/components/TxRow";
import AgentStatusCard from "@/components/agent/AgentStatusCard";
import SavingsProgress from "@/components/SavingsProgress";
import AgentActivityFeed from "@/components/agent/AgentActivityFeed";
import AgentAuthorization from "@/components/agent/AgentAuthorization";
import ZKProofPanel from "@/components/ZKProofPanel";
import ConsistentSavingProofPanel from "@/components/ConsistentSavingProofPanel";
import { useExchangeRate } from "@/hooks/useExchangeRate";
import { useStellarBalance } from "@/hooks/useStellarBalance";
import { useAgentStatus } from "@/hooks/useAgentStatus";
import { useAgentAuthorization } from "@/hooks/useAgentAuthorization";
import { getHorizonServer } from "@/lib/stellar/client";
import { useContracts } from "@/hooks/useContracts";
import { useWallet } from "@/lib/stellar/WalletContext";
import { useAuth } from "@/hooks/useAuth";
import { VAULT_META, useVaultNames } from "@/lib/vaults";
import { supabase } from "@/integrations/supabase/client";
import { getCachedBalances, stroopsToUsdc, usdcToStroops } from "@/lib/stellar/contracts";
import type { SplitRule, VaultBalance, VaultLock } from "@/lib/stellar/contracts";
import { toast } from "@/hooks/use-toast";
import { triggerManualSplit } from "@/lib/agent/client";
import type { AgentSplitResult } from "@/lib/agent/client";

// Terminal progress messages shown while a split is executing
const SPLIT_STEPS = [
  "Preparando la operación...",
  "Firmando con tu clave...",
  "Enviando a Stellar...",
  "Confirmando...",
];


const toVaultAmounts = (balances: VaultBalance[]) => {
  const amounts = [0, 0, 0];
  balances.forEach((b) => { if (b.vault_id <= 2) amounts[b.vault_id] = stroopsToUsdc(b.balance); });
  return amounts;
};

const Dashboard = () => {
  const { publicKey, mode } = useWallet();
  const { user } = useAuth();
  const vaultNames = useVaultNames(user?.id);
  const contracts = useContracts();
  const { balance } = useStellarBalance(publicKey);
  const { rate: penPerUsd } = useExchangeRate();
  const streamRef = useRef<(() => void) | null>(null);

  // User profile name
  const [userName, setUserName] = useState<string>("");

  // On-chain vault balances (USDC floats for display)
  const cachedBalances = publicKey ? getCachedBalances(publicKey) : undefined;
  const [vaultBalances, setVaultBalances] = useState<number[]>(() => toVaultAmounts(cachedBalances ?? []));
  const [balancesLoading, setBalancesLoading] = useState(!cachedBalances);
  const [recentTxs, setRecentTxs] = useState<{
    type: "split" | "deposit" | "lock" | "withdrawal";
    description: string;
    amount: number;
    vault: string;
    txHash: string;
    timestamp: string;
    status: "confirmed" | "pending";
  }[]>([]);

  // On-chain split rules & lock states
  const [rules, setRules] = useState<SplitRule[]>([]);
  const [locks, setLocks] = useState<(VaultLock | null)[]>([null, null, null]);
  const [releaseFlags, setReleaseFlags] = useState<boolean[]>([false, false, false]);

  // Execute-split modal state
  const [showSplitModal, setShowSplitModal] = useState(false);
  const [splitAmount, setSplitAmount] = useState("");
  const [splitPin, setSplitPin] = useState("");
  const [splitting, setSplitting] = useState(false);
  const [splitProgress, setSplitProgress] = useState("");
  const [splitError, setSplitError] = useState("");

  // Agent manual trigger state
  const { isOnline: agentOnline } = useAgentStatus();
  const agentAuthorization = useAgentAuthorization();
  const [agentAmount, setAgentAmount] = useState("");
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentResult, setAgentResult] = useState<AgentSplitResult | null>(null);
  const [agentError, setAgentError] = useState("");

  // ── Load profile name ────────────────────────────────────
  useEffect(() => {
    if (!user?.id) return;
    supabase
      .from("users_profile")
      .select("name")
      .eq("id", user.id)
      .single()
      .then(({ data }) => {
        if (data?.name) setUserName(data.name);
      });
  }, [user?.id]);

  // ── Load balances + rules + locks from chain ─────────────
  const balancesInFlight = useRef(false);
  const loadBalances = useCallback(async () => {
    if (!publicKey) { setBalancesLoading(false); return; }
    // A poll must not start while the previous one is still waiting on the network
    if (balancesInFlight.current) return;
    balancesInFlight.current = true;
    try {
      // Locks are read alongside balances instead of after them
      const locksPromise = Promise.all([0, 1, 2].map((id) => contracts.getLock(id)));
      const [bals, chainRules] = await Promise.all([
        contracts.getBalances(),
        contracts.getRules(),
      ]);

      setVaultBalances(toVaultAmounts(bals));
      setBalancesLoading(false);

      if (chainRules.length > 0) setRules(chainRules);

      // Only a locked vault can be released
      const lockResults = await locksPromise;
      const releaseResults = await Promise.all(
        lockResults.map((lock, id) => (lock ? contracts.checkRelease(id) : false)),
      );
      setLocks(lockResults);
      setReleaseFlags(releaseResults);
    } catch {
      // Keep previous values on RPC failure
    } finally {
      balancesInFlight.current = false;
      setBalancesLoading(false);
    }
  }, [publicKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadBalances();
    const poll = setInterval(loadBalances, 30_000);
    return () => clearInterval(poll);
  }, [loadBalances]);

  // ── Horizon payment stream ───────────────────────────────
  useEffect(() => {
    if (!publicKey) return;
    let cancelled = false;
    const setupStream = async () => {
      try {
        const server = await getHorizonServer();
        if (cancelled) return;
        const closeStream = server
          .payments()
          .forAccount(publicKey)
          // Without a cursor Horizon replays the account's whole payment
          // history, which showed old payments as new on every visit.
          .cursor("now")
          .stream({
            onmessage: (payment: { type: string; to: string; amount: string; asset_code?: string }) => {
              if (payment.type === "payment" && payment.to === publicKey) {
                toast({
                  title: "💜 Pago recibido",
                  description: `+${parseFloat(payment.amount).toFixed(2)} ${payment.asset_code || "XLM"}`,
                });
                loadBalances();
              }
            },
          });
        streamRef.current = closeStream as unknown as () => void;
      } catch { /* stream setup failed, proceed without live updates */ }
    };
    setupStream();
    return () => {
      cancelled = true;
      if (streamRef.current) streamRef.current();
      streamRef.current = null;
    };
  }, [publicKey, loadBalances]);

  // ── Supabase realtime: agent split activity ──────────────
  useEffect(() => {
    if (!user?.id) return;
    const channel = supabase
      .channel("agent-activity")
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "transactions",
          filter: `user_id=eq.${user.id}`,
        },
        (payload) => {
          const tx = payload.new as {
            description?: string;
            amount_usdc?: number;
            stellar_tx_hash?: string;
          };
          if (!tx.description?.startsWith("🤖")) return;
          setRecentTxs((prev) => [
            {
              type: "split" as const,
              description: tx.description ?? "🤖 Agent split",
              amount: tx.amount_usdc ?? 0,
              vault: "Agente",
              txHash: tx.stellar_tx_hash ?? "",
              timestamp: "Ahora",
              status: "confirmed" as const,
            },
            ...prev.slice(0, 4),
          ]);
          loadBalances();
        },
      )
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [user?.id, loadBalances]);

  // ── Agent manual trigger ─────────────────────────────────
  const handleAgentSplit = async () => {
    const usdc = parseFloat(agentAmount);
    if (!usdc || usdc <= 0 || !publicKey) return;
    setAgentLoading(true);
    setAgentError("");
    setAgentResult(null);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    try {
      const result = await triggerManualSplit(
        { incomeAmount: Number(usdcToStroops(usdc)) },
        controller.signal
      );
      setAgentResult(result);
      toast({ title: "🤖 Separación ejecutada por el agente", description: `Comprobante: ${result.txHash.slice(0, 8)}...` });
      loadBalances();
    } catch (err) {
      const isTimeout = err instanceof DOMException && err.name === "AbortError";
      setAgentError(isTimeout ? "Tiempo de espera agotado (30s). Intenta de nuevo." : (err instanceof Error ? err.message : "Error desconocido"));
    } finally {
      clearTimeout(timeout);
      setAgentLoading(false);
    }
  };

  // ── Execute split ────────────────────────────────────────
  const handleSplit = async () => {
    const usdc = parseFloat(splitAmount);
    if (!usdc || usdc <= 0) return;

    if (mode === "custodial" && splitPin.length < 4) return;
    if (mode === "custodial_social" && splitPin.length > 0) setSplitPin(""); // PIN not needed

    setSplitting(true);
    setSplitError("");
    setSplitProgress(SPLIT_STEPS[0]);

    try {
      const stroops = usdcToStroops(usdc);
      const { txHash, balances } = await contracts.executeSplit(
        stroops,
        mode === "custodial" ? splitPin : undefined,
        (msg) => setSplitProgress(msg)
      );

      // Update vault balances locally
      setVaultBalances(toVaultAmounts(balances));

      const shortHash = `${txHash.slice(0, 8)}...${txHash.slice(-4)}`;
      setRecentTxs((prev) => [
        {
          type: "split" as const,
          description: "Separación automática",
          amount: usdc,
          vault: "Todas",
          txHash,
          timestamp: "Ahora",
          status: "confirmed" as const,
        },
        ...prev.slice(0, 4),
      ]);

      toast({ title: "✓ Separación ejecutada", description: `Comprobante: ${shortHash}` });
      setShowSplitModal(false);
      setSplitAmount("");
      setSplitPin("");
    } catch (err: unknown) {
      const msg = errorMessage(err);
      setSplitError(msg);
    } finally {
      setSplitting(false);
    }
  };

  const totalBalance = vaultBalances.reduce((s, v) => s + v, 0);

  return (
    <DashboardLayout>
      <div className="p-6 md:p-10 max-w-5xl pb-24 md:pb-10">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-8">
          <div>
            <h1 className="text-2xl font-bold text-foreground">Hola, {userName || "amiga"} 👋</h1>
            <p className="text-body-muted text-xs font-mono mt-1">{new Date().toLocaleDateString("es-PE", { day: "numeric", month: "long", year: "numeric" })}</p>
          </div>
          <div className="flex items-center gap-3">
            {mode && (
              <span className="font-mono text-[0.6rem] text-body-muted bg-deep border border-pink-subtle px-2 py-1 rounded-sm">
                {mode === "custodial" && "🔐 PIN"}
                {mode === "custodial_social" && "🌐 Social"}
                {mode === "external" && "💎 Wallet propia"}
              </span>
            )}
            <button
              onClick={() => setShowSplitModal(true)}
              className="btn-pink text-xs py-2 px-5 rounded-sm"
            >
              + Recibí dinero
            </button>
          </div>
        </div>

        {/* Balance card */}
        <div className="bg-card-dark border border-pink-subtle rounded-sm p-6 mb-8">
          <span className="text-body-muted text-xs font-mono uppercase tracking-widest">Balance total</span>
          <div className="mt-2 flex items-baseline gap-3">
            <span className="font-mono text-4xl md:text-5xl font-bold text-pink">
              {balancesLoading ? "..." : `$${totalBalance.toFixed(2)}`}
            </span>
            <span className="text-body-muted text-sm">USDC</span>
          </div>
          <p className="text-dimmed text-xs font-mono mt-1">≈ S/ {(totalBalance * penPerUsd).toFixed(2)}</p>
          {balance.xlm > 0 && (
            <p className="text-dimmed text-xs font-mono mt-0.5">{balance.xlm.toFixed(4)} XLM</p>
          )}
          <div className="mt-6">
            <SplitBar
              segments={VAULT_META.map((v) => ({ percentage: vaultBalances[VAULT_META.indexOf(v)] / (totalBalance || 1) * 100, color: v.color, label: vaultNames[VAULT_META.indexOf(v)] }))}
              height={8}
            />
          </div>
        </div>

        {/* Streak, badges and monthly summary. Protected = the savings vaults, not Hogar */}
        <SavingsProgress
          publicKey={publicKey}
          protectedUsdc={balancesLoading ? null : vaultBalances[1] + vaultBalances[2]}
        />

        {/* Agent status + activity feed */}
        <AgentStatusCard authorized={agentAuthorization.authorized} />
        {agentOnline && <AgentAuthorization {...agentAuthorization} />}
        <AgentActivityFeed />

        {/* ZK Privacy Layer */}
        <ZKProofPanel />
        <ConsistentSavingProofPanel />

        {/* Agent manual trigger — only when the server is online and may act for this user */}
        {agentOnline && agentAuthorization.authorized && (
          <div className="bg-card-dark border border-pink-subtle rounded-sm p-5 mb-8">
            <h3 className="font-mono text-xs uppercase tracking-widest text-body-muted mb-4">
              ⚡ Activar separación con el agente
            </h3>
            <div className="flex gap-3">
              <input
                type="number"
                min="0"
                step="0.01"
                value={agentAmount}
                onChange={(e) => setAgentAmount(e.target.value)}
                placeholder="50.00 USDC"
                className="flex-1 bg-card border border-border rounded-sm px-4 py-2.5 text-foreground text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary"
              />
              <button
                onClick={handleAgentSplit}
                disabled={agentLoading || !agentAmount}
                className="btn-pink text-xs py-2.5 px-5 rounded-sm"
                style={{ opacity: agentLoading || !agentAmount ? 0.5 : 1 }}
              >
                {agentLoading ? "Ejecutando..." : "→ Ejecutar"}
              </button>
            </div>

            {agentError && (
              <p className="font-mono text-xs text-dimmed mt-3">⚠ {agentError}</p>
            )}

            {agentResult && (
              <div className="mt-4 p-3 bg-deep rounded-sm border border-mint/20">
                <p className="font-mono text-xs text-mint mb-2">
                  ✓ Separación confirmada · {agentResult.txHash.slice(0, 8)}...{agentResult.txHash.slice(-6)}
                </p>
                <div className="flex gap-4 flex-wrap">
                  {agentResult.vaultBreakdown.map((v) => (
                    <span key={v.vaultId} className="font-mono text-xs text-foreground">
                      {vaultNames[v.vaultId] ?? `Bóveda ${v.vaultId + 1}`}:{" "}
                      <span className="text-mint">
                        ${(Number(v.balance) / 10_000_000).toFixed(2)}
                      </span>
                      {v.vaultId === 2 && (
                        <span className="text-[0.6rem] text-mint ml-1">→ puede generar rendimiento</span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Vault mini-cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8">
          {VAULT_META.map((v, i) => {
            const rule = rules.find((r) => r.vault_id === i);
            const pct = rule?.percentage ?? 0;
            const lock = locks[i];
            const canRelease = releaseFlags[i];
            const isLocked = lock != null && !canRelease;

            return (
              <div
                key={i}
                className="bg-card-dark p-4 rounded-sm border border-pink-subtle"
                style={{ borderLeft: `3px solid ${v.colorHex}` }}
              >
                <div className="flex items-center gap-2 mb-2">
                  <span>{v.icon}</span>
                  <span className="text-sm font-bold uppercase" style={{ color: v.colorHex }}>{vaultNames[i]}</span>
                  <span className="ml-auto text-xs font-mono text-body-muted">{pct}%</span>
                </div>

                {/* Lock / release status */}
                <div className="flex items-center gap-2 mb-2">
                  <span className="font-mono text-xl font-bold text-foreground">
                    {balancesLoading ? "..." : `$${vaultBalances[i].toFixed(2)}`}
                  </span>
                  {canRelease && (
                    <span className="text-xs font-mono text-mint bg-deep px-1.5 py-0.5 rounded-sm animate-pulse">🔓 Lista</span>
                  )}
                  {isLocked && (
                    <span className="text-xs font-mono text-body-muted bg-deep px-1.5 py-0.5 rounded-sm">🔒</span>
                  )}
                </div>

                <div className="w-full h-1 bg-deep rounded-sm mt-2 overflow-hidden">
                  <div
                    className="h-full transition-all duration-700"
                    style={{
                      width: `${totalBalance > 0 ? (vaultBalances[i] / totalBalance) * 100 : 0}%`,
                      backgroundColor: v.colorHex,
                    }}
                  />
                </div>

                {lock?.goal_amount && (
                  <p className="text-xs font-mono text-dimmed mt-1">
                    Meta: ${stroopsToUsdc(lock.goal_amount).toFixed(2)} · {Math.min(100, (stroopsToUsdc(lock.locked_amount) / stroopsToUsdc(lock.goal_amount)) * 100).toFixed(0)}%
                  </p>
                )}

                {/* vault_2 — the user can put it to work in Bóvedas (YieldPanel) */}
                {i === 2 && (
                  <div className="flex items-center gap-1 mt-2">
                    <span className="text-[0.6rem]">💰</span>
                    <span className="font-mono text-[0.55rem] text-mint uppercase tracking-wider">
                      Puede generar rendimiento
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Recent activity */}
        <div>
          <h2 className="text-lg font-bold text-foreground mb-4">ACTIVIDAD RECIENTE</h2>
          <div className="bg-card-dark rounded-sm border border-pink-subtle overflow-hidden">
            {recentTxs.length > 0 ? (
              recentTxs.map((tx, i) => <TxRow key={i} {...tx} />)
            ) : (
              <p className="text-body-muted text-xs font-mono p-4">
                Aún no hay transacciones. Usa el botón "Recibí dinero" para empezar.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* ── Execute Split Modal ──────────────────────────────── */}
      {showSplitModal && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6">
            <h3 className="font-bold text-foreground mb-1">Separar ingreso</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              El monto se repartirá automáticamente entre tus bóvedas, según tus porcentajes.
            </p>

            {!splitting ? (
              <>
                <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                  Monto recibido (USDC)
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={splitAmount}
                  onChange={(e) => setSplitAmount(e.target.value)}
                  className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                  placeholder="0.00"
                />

                {mode === "custodial" && (
                  <>
                    <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      PIN de confirmación
                    </label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={splitPin}
                      onChange={(e) => setSplitPin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                      placeholder="••••"
                    />
                  </>
                )}

                {splitError && (
                  <p className="text-xs font-mono text-dimmed mb-3">{splitError}</p>
                )}

                <div className="flex gap-3">
                  <button
                    onClick={() => { setShowSplitModal(false); setSplitError(""); setSplitPin(""); }}
                    className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm"
                  >
                    Cancelar
                  </button>
                  <button
                    onClick={handleSplit}
                    disabled={!splitAmount || (mode === "custodial" && splitPin.length < 4)}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm"
                    style={{ opacity: !splitAmount || (mode === "custodial" && splitPin.length < 4) ? 0.4 : 1 }}
                  >
                    Separar →
                  </button>
                </div>
              </>
            ) : (
              <div className="py-4">
                <p className="font-mono text-xs text-pink animate-pulse">{splitProgress}</p>
                <div className="mt-3 w-full h-0.5 bg-deep rounded-sm overflow-hidden">
                  <div className="h-full bg-primary animate-[slide_2s_ease-in-out_infinite]" style={{ width: "40%" }} />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </DashboardLayout>
  );
};


export default Dashboard;
