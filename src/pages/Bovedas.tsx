import { useState, useEffect, useCallback, useRef } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import VaultCard from "@/components/VaultCard";
import YieldPanel from "@/components/YieldPanel";
import { useWallet } from "@/lib/stellar/WalletContext";
import { useContracts } from "@/hooks/useContracts";
import {
  stroopsToUsdc,
  usdcToStroops,
  formatTimeRemaining,
  isStricterLock,
  LOCK_CHANGE_DELAY_S,
  type PendingLockChange,
  type VaultLock,
} from "@/lib/stellar/contracts";
import { toast } from "@/hooks/use-toast";
import { userError } from "@/lib/userErrors";
import { useAuth } from "@/hooks/useAuth";
import { getRemittanceUsdcBalance } from "@/lib/stellar/yield";
import PercentageSlider from "@/components/PercentageSlider";
import { VAULT_META, VAULT_NAME_MAX, saveVaultNames, useVaultNames } from "@/lib/vaults";

interface VaultData {
  vault_id: number;
  icon: string;
  colorVariant: "pink" | "mint" | "pink-soft";
  balance: number;
  percentage: number;
  isLocked: boolean;
  canRelease: boolean;
  unlockDate?: string;
  goalAmount?: number;
  lockedAmount?: number;
  lock: VaultLock | null;
  escrow: number;          // USDC the contract holds for the lock (v3)
  pending: PendingLockChange | null;
  timeRemaining: number;
}

const dateInput = (ts: bigint) => new Date(Number(ts) * 1000).toISOString().slice(0, 10);
const formatDate = (ts: number | bigint) =>
  new Date(Number(ts) * 1000).toLocaleDateString("es-PE", { day: "numeric", month: "short", year: "numeric" });

/** One line for the vault card: what will change and when. */
function describePending(p: PendingLockChange): string {
  const when = formatDate(p.effective_at);
  if (p.cancel) return `Se podrá liberar el ${when}`;
  const parts: string[] = [];
  parts.push(p.unlock_timestamp !== null ? `fecha ${formatDate(p.unlock_timestamp)}` : "sin fecha");
  parts.push(p.goal_amount !== null ? `meta $${stroopsToUsdc(p.goal_amount).toFixed(2)}` : "sin meta");
  return `Cambia a ${parts.join(" y ")} el ${when}`;
}

// Last vaults shown in this session, to paint instantly when returning to the tab
let lastVaults: { publicKey: string; vaults: VaultData[] } | null = null;

const Bovedas = () => {
  const { mode } = useWallet();
  const { user } = useAuth();
  const vaultNames = useVaultNames(user?.id);
  const contracts = useContracts();
  const { publicKey } = contracts;
  const cachedVaults = lastVaults?.publicKey === publicKey ? lastVaults.vaults : null;
  const [vaults, setVaults] = useState<VaultData[]>(cachedVaults ?? []);
  const [loading, setLoading] = useState(!cachedVaults);
  const [loadError, setLoadError] = useState("");
  // USDC in the user's account: a lock can only take what is really there
  const [walletUsdc, setWalletUsdc] = useState<number | null>(null);

  // Release modal state
  const [releaseModal, setReleaseModal] = useState<{ vaultId: number; name: string } | null>(null);
  const [releasePin, setReleasePin] = useState("");
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState("");

  // Lock modal state
  const [lockModal, setLockModal] = useState<{ vaultId: number; name: string } | null>(null);
  const [lockPin, setLockPin] = useState("");
  const [lockDate, setLockDate] = useState("");
  const [lockGoal, setLockGoal] = useState("");
  const [locking, setLocking] = useState(false);
  const [lockError, setLockError] = useState("");

  // Add funds modal state
  const [addModal, setAddModal] = useState<{ vaultId: number; name: string } | null>(null);
  const [addAmount, setAddAmount] = useState("");
  const [addPin, setAddPin] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState("");

  // Edit split modal state
  const [editOpen, setEditOpen] = useState(false);
  const [editNames, setEditNames] = useState<string[]>([]);
  const [editPcts, setEditPcts] = useState<number[]>([]);
  const [editPin, setEditPin] = useState("");
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState("");

  // Change lock modal state (TimeVault v2)
  const [changeModal, setChangeModal] = useState<{ vaultId: number; name: string; lock: VaultLock } | null>(null);
  const [changeDate, setChangeDate] = useState("");
  const [changeGoal, setChangeGoal] = useState("");
  const [changeCancel, setChangeCancel] = useState(false);
  const [changePin, setChangePin] = useState("");
  const [changing, setChanging] = useState(false);
  const [changeError, setChangeError] = useState("");

  // Discard pending change modal state
  const [discardModal, setDiscardModal] = useState<{ vaultId: number; name: string } | null>(null);
  const [discardPin, setDiscardPin] = useState("");
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState("");

  const isCustodial = mode === "custodial";

  const loading_ = useRef(false);
  const loadVaults = useCallback(async () => {
    // A poll must not start while the previous one is still waiting on the network
    if (loading_.current) return;
    loading_.current = true;
    try {
      // One round trip for everything a vault card needs; only locked vaults
      // need a second one to know whether they can be released.
      const [bals, rules, locks, wallet] = await Promise.all([
        contracts.getBalances(),
        contracts.getRules(),
        Promise.all(VAULT_META.map((_, i) => contracts.getLock(i))),
        publicKey ? getRemittanceUsdcBalance(publicKey).catch(() => null) : Promise.resolve(null),
      ]);
      setWalletUsdc(wallet === null ? null : stroopsToUsdc(wallet));

      const vaultList: VaultData[] = await Promise.all(
        VAULT_META.map(async (meta, i) => {
          const balEntry = bals.find((b) => b.vault_id === i);
          const ruleEntry = rules.find((r) => r.vault_id === i);
          const balUsdc = balEntry ? stroopsToUsdc(balEntry.balance) : 0;
          const pct = ruleEntry?.percentage ?? 0;

          const lock = locks[i];
          const [canRelease, timeRemaining, pending, escrow] = lock
            ? await Promise.all([
                contracts.checkRelease(i),
                contracts.getTimeRemaining(i),
                contracts.getPendingLockChange(i),
                contracts.getEscrow(i),
              ])
            : [false, 0, null, 0n];

          let unlockDate: string | undefined;
          if (lock?.unlock_timestamp) {
            const d = new Date(Number(lock.unlock_timestamp) * 1000);
            unlockDate = d.toLocaleDateString("es-PE", { day: "numeric", month: "short", year: "numeric" });
          }

          const goalUsdc = lock?.goal_amount ? stroopsToUsdc(lock.goal_amount) : undefined;

          return {
            vault_id: i,
            icon: meta.icon,
            colorVariant: meta.color,
            balance: balUsdc,
            percentage: pct,
            isLocked: !!lock && !canRelease,
            canRelease: !!lock && canRelease,
            unlockDate,
            goalAmount: goalUsdc,
            lockedAmount: lock ? stroopsToUsdc(lock.locked_amount) : undefined,
            lock,
            escrow: stroopsToUsdc(escrow),
            pending,
            timeRemaining,
          };
        })
      );

      setVaults(vaultList);
      setLoadError("");
      if (publicKey) lastVaults = { publicKey, vaults: vaultList };
    } catch (err) {
      // Keep whatever is on screen; say so instead of showing empty vaults
      setLoadError(userError(err));
    } finally {
      loading_.current = false;
      setLoading(false);
    }
  }, [publicKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadVaults();
    const poll = setInterval(loadVaults, 30_000);
    return () => clearInterval(poll);
  }, [loadVaults]);

  // ── Release vault ────────────────────────────────────────
  const handleRelease = async () => {
    if (!releaseModal) return;
    if (isCustodial && releasePin.length < 4) return;
    setReleasing(true);
    setReleaseError("");
    try {
      const held = vaults.find((v) => v.vault_id === releaseModal.vaultId)?.escrow ?? 0;
      const { txHash } = await contracts.releaseVault(
        releaseModal.vaultId,
        isCustodial ? releasePin : undefined
      );
      const shortHash = `${txHash.slice(0, 8)}...${txHash.slice(-4)}`;
      toast({
        title: held > 0 ? `✓ Volvieron $${held.toFixed(2)} USDC a tu cuenta` : "✓ Bóveda liberada",
        description: `Comprobante: ${shortHash}`,
      });
      setReleaseModal(null);
      setReleasePin("");
      await loadVaults();
    } catch (err: unknown) {
      setReleaseError(userError(err));
    } finally {
      setReleasing(false);
    }
  };

  // ── Lock vault ───────────────────────────────────────────
  const handleLock = async () => {
    if (!lockModal) return;
    const lockAmount = lockableFunds(lockModal.vaultId);
    if (lockAmount <= 0) {
      setLockError((vaults.find((v) => v.vault_id === lockModal.vaultId)?.balance ?? 0) <= 0
        ? "No hay fondos en esta bóveda."
        : "Tu cuenta no tiene USDC para bloquear.");
      return;
    }
    if (!lockDate && !lockGoal) { setLockError("Debes especificar una fecha o una meta."); return; }
    if (isCustodial && lockPin.length < 4) return;
    setLocking(true);
    setLockError("");
    try {
      const amount = usdcToStroops(lockAmount);
      const unlockTs = lockDate ? Math.floor(new Date(lockDate).getTime() / 1000) : null;
      const goalStroops = lockGoal ? usdcToStroops(parseFloat(lockGoal)) : null;
      const txHash = await contracts.lockVault(
        lockModal.vaultId,
        amount,
        unlockTs,
        goalStroops,
        isCustodial ? lockPin : undefined
      );
      const shortHash = `${txHash.slice(0, 8)}...${txHash.slice(-4)}`;
      toast({ title: "🔒 Bóveda bloqueada", description: `Comprobante: ${shortHash}` });
      setLockModal(null);
      setLockPin("");
      setLockDate("");
      setLockGoal("");
      await loadVaults();
    } catch (err: unknown) {
      setLockError(userError(err));
    } finally {
      setLocking(false);
    }
  };

  // ── Add to lock ──────────────────────────────────────────
  // Balance in the vault that the lock does not count yet
  // Also capped by the USDC really in the account, since it moves to the contract.
  const unlockedFunds = (vaultId: number) => {
    const v = vaults.find((x) => x.vault_id === vaultId);
    if (!v) return 0;
    const free = Math.min(v.balance - (v.lockedAmount ?? 0), walletUsdc ?? 0);
    return Math.max(0, Math.floor(free * 100) / 100);
  };
  const lockableFunds = (vaultId: number) => {
    const v = vaults.find((x) => x.vault_id === vaultId);
    if (!v) return 0;
    return Math.max(0, Math.floor(Math.min(v.balance, walletUsdc ?? 0) * 100) / 100);
  };
  const openAddModal = (vaultId: number) => {
    const free = unlockedFunds(vaultId);
    setAddAmount(free > 0 ? free.toFixed(2) : "");
    setAddError("");
    setAddModal({ vaultId, name: vaultNames[vaultId] });
  };

  // ── Edit split (percentages and names) ───────────────────
  const openEdit = () => {
    const current = vaults.map((v) => v.percentage);
    const valid = current.length === 3 && current.every((p) => p >= 1) && current.reduce((a, b) => a + b, 0) === 100;
    setEditPcts(valid ? current : [60, 30, 10]);
    setEditNames([...vaultNames]);
    setEditPin("");
    setEditError("");
    setEditOpen(true);
  };
  const pctsChanged = editPcts.some((p, i) => p !== vaults[i]?.percentage);
  const namesChanged = editNames.some((n, i) => n.trim() !== vaultNames[i]);

  const handleEdit = async () => {
    if (editNames.some((n) => !n.trim())) { setEditError("Cada bóveda necesita un nombre."); return; }
    if (!pctsChanged && !namesChanged) { setEditOpen(false); return; }
    if (pctsChanged && isCustodial && editPin.length < 4) return;
    setEditing(true);
    setEditError("");
    try {
      if (pctsChanged) {
        const txHash = await contracts.setRules(
          editPcts.map((percentage, vault_id) => ({ vault_id, percentage })),
          isCustodial ? editPin : undefined,
        );
        const shortHash = `${txHash.slice(0, 8)}...${txHash.slice(-4)}`;
        toast({ title: "✓ Reparto actualizado", description: `Se aplica a tus próximos ingresos · ${shortHash}` });
      }
      if (namesChanged && user?.id) {
        try {
          await saveVaultNames(user.id, editNames);
          if (!pctsChanged) toast({ title: "✓ Nombres guardados" });
        } catch (err) {
          // The split is already on chain; keep the modal open only for the names
          setEditError(userError(err));
          return;
        }
      }
      setEditOpen(false);
      setEditPin("");
      await loadVaults();
    } catch (err: unknown) {
      setEditError(userError(err));
    } finally {
      setEditing(false);
    }
  };

  const handleAddToLock = async () => {
    if (!addModal) return;
    const usdc = parseFloat(addAmount);
    if (!usdc || usdc <= 0) { setAddError("Ingresa un monto válido."); return; }
    const free = unlockedFunds(addModal.vaultId);
    if (usdc > free + 1e-7) {
      setAddError(`Solo tienes $${free.toFixed(2)} en esta bóveda que aún no están en el bloqueo.`);
      return;
    }
    if (isCustodial && addPin.length < 4) return;
    setAdding(true);
    setAddError("");
    try {
      const txHash = await contracts.addToLock(
        addModal.vaultId,
        usdcToStroops(usdc),
        isCustodial ? addPin : undefined
      );
      const shortHash = `${txHash.slice(0, 8)}...${txHash.slice(-4)}`;
      toast({ title: `✓ $${usdc.toFixed(2)} agregados`, description: `Comprobante: ${shortHash}` });
      setAddModal(null);
      setAddAmount("");
      setAddPin("");
      await loadVaults();
    } catch (err: unknown) {
      setAddError(userError(err));
    } finally {
      setAdding(false);
    }
  };

  // ── Change lock (TimeVault v2) ───────────────────────────
  const openChange = (v: VaultData) => {
    if (!v.lock) return;
    setChangeModal({ vaultId: v.vault_id, name: vaultNames[v.vault_id], lock: v.lock });
    setChangeDate(v.lock.unlock_timestamp !== null ? dateInput(v.lock.unlock_timestamp) : "");
    setChangeGoal(v.lock.goal_amount !== null ? stroopsToUsdc(v.lock.goal_amount).toFixed(2) : "");
    setChangeCancel(false);
    setChangePin("");
    setChangeError("");
  };
  const closeChange = () => { setChangeModal(null); setChangePin(""); setChangeError(""); };

  // Unchanged fields keep the exact on-chain values, so only real edits count.
  const requestedConditions = (lock: VaultLock) => {
    const unlockTs =
      changeDate === ""
        ? null
        : lock.unlock_timestamp !== null && changeDate === dateInput(lock.unlock_timestamp)
          ? lock.unlock_timestamp
          : BigInt(Math.floor(new Date(changeDate).getTime() / 1000));
    const goal =
      changeGoal.trim() === ""
        ? null
        : lock.goal_amount !== null && changeGoal === stroopsToUsdc(lock.goal_amount).toFixed(2)
          ? lock.goal_amount
          : usdcToStroops(parseFloat(changeGoal));
    return { unlockTs, goal };
  };
  const changePreview = (() => {
    if (!changeModal) return null;
    if (changeCancel) return "delayed" as const;
    const { unlockTs, goal } = requestedConditions(changeModal.lock);
    if (unlockTs === null && goal === null) return "invalid" as const;
    if (unlockTs === changeModal.lock.unlock_timestamp && goal === changeModal.lock.goal_amount) return "same" as const;
    return isStricterLock(changeModal.lock, unlockTs, goal) ? ("now" as const) : ("delayed" as const);
  })();
  const effectiveDate = formatDate(Math.floor(Date.now() / 1000) + LOCK_CHANGE_DELAY_S);

  const handleChange = async () => {
    if (!changeModal) return;
    if (changePreview === "invalid") { setChangeError("Elige una fecha, una meta, o ambas."); return; }
    if (changePreview === "same") { closeChange(); return; }
    const { unlockTs, goal } = requestedConditions(changeModal.lock);
    if (!changeCancel && goal !== null && goal <= 0n) { setChangeError("La meta tiene que ser mayor que cero."); return; }
    if (isCustodial && changePin.length < 4) return;
    setChanging(true);
    setChangeError("");
    try {
      const { effectiveAt } = changeCancel
        ? await contracts.cancelLock(changeModal.vaultId, isCustodial ? changePin : undefined)
        : await contracts.changeLock(
            changeModal.vaultId,
            unlockTs === null ? null : Number(unlockTs),
            goal,
            isCustodial ? changePin : undefined,
          );
      const immediate = effectiveAt <= Math.floor(Date.now() / 1000) + 60;
      toast({
        title: immediate ? "🔒 Bloqueo actualizado" : "⏳ Cambio programado",
        description: immediate
          ? "Tus nuevas condiciones ya están activas."
          : `Se aplicará el ${formatDate(effectiveAt)}. Hasta entonces puedes deshacerlo.`,
      });
      closeChange();
      await loadVaults();
    } catch (err) {
      setChangeError(userError(err));
    } finally {
      setChanging(false);
    }
  };

  const handleDiscard = async () => {
    if (!discardModal) return;
    if (isCustodial && discardPin.length < 4) return;
    setDiscarding(true);
    setDiscardError("");
    try {
      await contracts.discardLockChange(discardModal.vaultId, isCustodial ? discardPin : undefined);
      toast({ title: "✓ Cambio deshecho", description: "Tu bloqueo sigue como estaba." });
      setDiscardModal(null);
      setDiscardPin("");
      await loadVaults();
    } catch (err) {
      setDiscardError(userError(err));
    } finally {
      setDiscarding(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="p-6 md:p-10 max-w-5xl pb-24 md:pb-10">
        <div className="flex justify-between items-center mb-8">
          <div>
            <h1 className="text-2xl font-bold text-foreground">MIS BÓVEDAS</h1>
            <p className="text-body-muted text-xs font-mono mt-1">
              {loading ? "Cargando..." : `${vaults.filter((v) => v.balance > 0).length} bóvedas activas`}
            </p>
          </div>
          {!loading && vaults.length === 3 && (
            <button type="button" onClick={openEdit} className="btn-outline-pink text-xs px-3 py-2 rounded-sm">
              Editar reparto
            </button>
          )}
        </div>

        {loadError && (
          <div role="alert" className="mb-6 flex flex-wrap items-center gap-3 p-3 rounded-sm border border-destructive/30 bg-destructive/10">
            <p className="text-xs text-destructive font-mono">{loadError}</p>
            <button type="button" onClick={loadVaults} className="btn-outline-pink text-xs px-3 py-1.5 rounded-sm">
              Reintentar
            </button>
          </div>
        )}

        {loading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {[0, 1, 2].map((i) => (
              <div key={i} className="bg-card-dark border border-pink-subtle rounded-sm p-5 animate-pulse h-56" />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {vaults.map((v) => (
              <VaultCard
                key={v.vault_id}
                name={vaultNames[v.vault_id]}
                icon={v.icon}
                percentage={v.percentage}
                balance={v.balance}
                goalAmount={v.goalAmount}
                lockedAmount={v.lockedAmount}
                escrow={v.lock ? v.escrow : undefined}
                unlockDate={v.unlockDate}
                isLocked={v.isLocked}
                canRelease={v.canRelease}
                timeRemaining={v.timeRemaining}
                colorVariant={v.colorVariant}
                onLock={() => setLockModal({ vaultId: v.vault_id, name: vaultNames[v.vault_id] })}
                onRelease={() => setReleaseModal({ vaultId: v.vault_id, name: vaultNames[v.vault_id] })}
                onAdd={v.isLocked ? () => openAddModal(v.vault_id) : undefined}
                onChangeLock={v.isLocked && v.lock ? () => openChange(v) : undefined}
                pendingChange={v.pending ? describePending(v.pending) : undefined}
                onDiscardChange={v.pending ? () => { setDiscardPin(""); setDiscardError(""); setDiscardModal({ vaultId: v.vault_id, name: vaultNames[v.vault_id] }); } : undefined}
              />
            ))}
          </div>
        )}

        {!loading && (
          <div className="mt-8 max-w-xl">
            {/* What the TimeVault contract holds is no longer in the wallet to deposit */}
            <YieldPanel savingsBalance={Math.max(0, (vaults.find((v) => v.vault_id === 2)?.balance ?? 0) - (vaults.find((v) => v.vault_id === 2)?.escrow ?? 0))} />
          </div>
        )}
      </div>

      {/* ── Release Modal ─────────────────────────────────── */}
      {releaseModal && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6">
            <h3 className="font-bold text-foreground mb-1">Liberar bóveda</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              {releaseModal.name} · Las condiciones están cumplidas.
            </p>

            {!releasing ? (
              <>
                {isCustodial && (
                  <>
                    <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      PIN de confirmación
                    </label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={releasePin}
                      onChange={(e) => setReleasePin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                      placeholder="••••"
                    />
                  </>
                )}
                {releaseError && <p className="text-xs font-mono text-dimmed mb-3">{releaseError}</p>}
                <div className="flex gap-3">
                  <button onClick={() => { setReleaseModal(null); setReleasePin(""); }} className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm">
                    Cancelar
                  </button>
                  <button
                    onClick={handleRelease}
                    disabled={isCustodial && releasePin.length < 4}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm"
                    style={{ opacity: isCustodial && releasePin.length < 4 ? 0.4 : 1 }}
                  >
                    Retirar →
                  </button>
                </div>
              </>
            ) : (
              <p className="font-mono text-xs text-pink animate-pulse py-4">Liberando bóveda...</p>
            )}
          </div>
        </div>
      )}

      {/* ── Lock Modal ────────────────────────────────────── */}
      {lockModal && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6">
            <h3 className="font-bold text-foreground mb-1">Bloquear bóveda</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              {lockModal.name} · Define una fecha, una meta, o ambas.
            </p>
            <p className="text-xs text-foreground mb-5 p-3 rounded-sm bg-deep">
              🔐 Se moverán <strong>${lockableFunds(lockModal.vaultId).toFixed(2)} USDC</strong> de tu cuenta al contrato de la bóveda.
              Nadie puede sacarlos antes de que se cumpla la condición, ni tú; si cambias de idea, cancelar tarda 7 días. Vuelven a tu cuenta al liberarla.
              {(() => {
                const v = vaults.find((x) => x.vault_id === lockModal.vaultId);
                return v && walletUsdc !== null && walletUsdc < v.balance
                  ? ` Tu bóveda marca $${v.balance.toFixed(2)}, pero en tu cuenta hay $${walletUsdc.toFixed(2)}: se bloquea lo que hay.`
                  : "";
              })()}
            </p>

            {!locking ? (
              <>
                <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                  Fecha de desbloqueo (opcional)
                </label>
                <input
                  type="date"
                  value={lockDate}
                  onChange={(e) => setLockDate(e.target.value)}
                  className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                />

                <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                  Meta en USDC (opcional)
                </label>
                <input
                  type="number"
                  min="1"
                  step="0.01"
                  value={lockGoal}
                  onChange={(e) => setLockGoal(e.target.value)}
                  className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                  placeholder="500.00"
                />

                {isCustodial && (
                  <>
                    <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      PIN de confirmación
                    </label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={lockPin}
                      onChange={(e) => setLockPin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                      placeholder="••••"
                    />
                  </>
                )}

                {lockError && <p className="text-xs font-mono text-dimmed mb-3">{lockError}</p>}
                <div className="flex gap-3">
                  <button onClick={() => { setLockModal(null); setLockPin(""); setLockDate(""); setLockGoal(""); }} className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm">
                    Cancelar
                  </button>
                  <button
                    onClick={handleLock}
                    disabled={isCustodial && lockPin.length < 4}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm"
                    style={{ opacity: isCustodial && lockPin.length < 4 ? 0.4 : 1 }}
                  >
                    Bloquear →
                  </button>
                </div>
              </>
            ) : (
              <p className="font-mono text-xs text-pink animate-pulse py-4">Bloqueando bóveda...</p>
            )}
          </div>
        </div>
      )}

      {/* ── Add Funds Modal ───────────────────────────────── */}
      {addModal && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6">
            <h3 className="font-bold text-foreground mb-1">Agregar fondos</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              {addModal.name} · Los fondos se suman a tu bloqueo actual y cuentan para tu meta.
            </p>
            <p className="text-xs font-mono text-body-muted mb-4">
              Disponible para sumar: ${unlockedFunds(addModal.vaultId).toFixed(2)}
            </p>

            {!adding ? (
              <>
                <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                  Monto a agregar (USDC)
                </label>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={addAmount}
                  onChange={(e) => setAddAmount(e.target.value)}
                  className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                  placeholder="10.00"
                />

                {isCustodial && (
                  <>
                    <label className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      PIN de confirmación
                    </label>
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={addPin}
                      onChange={(e) => setAddPin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                      placeholder="••••"
                    />
                  </>
                )}

                {addError && <p className="text-xs font-mono text-dimmed mb-3">{addError}</p>}
                <div className="flex gap-3">
                  <button onClick={() => { setAddModal(null); setAddAmount(""); setAddPin(""); }} className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm">
                    Cancelar
                  </button>
                  <button
                    onClick={handleAddToLock}
                    disabled={isCustodial && addPin.length < 4}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm"
                    style={{ opacity: isCustodial && addPin.length < 4 ? 0.4 : 1 }}
                  >
                    Agregar →
                  </button>
                </div>
              </>
            ) : (
              <p className="font-mono text-xs text-pink animate-pulse py-4">Agregando fondos...</p>
            )}
          </div>
        </div>
      )}

      {/* ── Change Lock Modal (TimeVault v2) ──────────────── */}
      {changeModal && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="change-lock-title"
            className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6 max-h-[90vh] overflow-y-auto"
          >
            <h3 id="change-lock-title" className="font-bold text-foreground mb-1">Cambiar bloqueo</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              {changeModal.name} · Alargar la fecha o subir la meta se aplica al instante. Acortar, bajar la meta o cancelar se aplica en 7 días, y puedes deshacerlo antes.
            </p>

            {!changing ? (
              <>
                {!changeCancel ? (
                  <>
                    <label htmlFor="change-date" className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      Fecha de desbloqueo (vacía = sin fecha)
                    </label>
                    <input
                      id="change-date"
                      type="date"
                      value={changeDate}
                      onChange={(e) => setChangeDate(e.target.value)}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                    />
                    <label htmlFor="change-goal" className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      Meta en USDC (vacía = sin meta)
                    </label>
                    <input
                      id="change-goal"
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={changeGoal}
                      onChange={(e) => setChangeGoal(e.target.value)}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm font-mono focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                    />
                  </>
                ) : (
                  <p className="text-sm text-foreground mb-4">
                    Tu bóveda se podrá liberar el <strong>{effectiveDate}</strong>, sin importar la fecha ni la meta. Hasta ese día sigue bloqueada y puedes deshacerlo.
                  </p>
                )}

                <p role="status" className="text-xs font-mono mb-4 text-body-muted">
                  {changePreview === "now" && "✓ Es más estricto: se aplica al instante."}
                  {changePreview === "delayed" && !changeCancel && `⏳ Se aplicará el ${effectiveDate}. Hasta entonces tu bóveda sigue como está.`}
                  {changePreview === "same" && "Sin cambios todavía."}
                  {changePreview === "invalid" && "Necesitas una fecha, una meta, o ambas."}
                </p>

                {isCustodial && changePreview !== "same" && changePreview !== "invalid" && (
                  <>
                    <label htmlFor="change-pin" className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      PIN de confirmación
                    </label>
                    <input
                      id="change-pin"
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={changePin}
                      onChange={(e) => setChangePin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                      placeholder="••••"
                    />
                  </>
                )}

                {changeError && <p role="alert" className="text-xs font-mono text-dimmed mb-3">{changeError}</p>}
                <div className="flex gap-3">
                  <button onClick={closeChange} className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm">
                    Volver
                  </button>
                  <button
                    onClick={handleChange}
                    disabled={changePreview === "invalid" || (isCustodial && changePreview !== "same" && changePin.length < 4)}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm disabled:opacity-40"
                  >
                    {changeCancel ? "Programar cancelación →" : "Guardar →"}
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => { setChangeCancel(!changeCancel); setChangeError(""); }}
                  className="w-full text-xs font-mono text-body-muted underline mt-4 min-h-11"
                >
                  {changeCancel ? "Mejor cambiar la fecha o la meta" : "Quiero cancelar el bloqueo"}
                </button>
              </>
            ) : (
              <p className="font-mono text-xs text-pink animate-pulse py-4">Guardando en Stellar...</p>
            )}
          </div>
        </div>
      )}

      {/* ── Discard Pending Change Modal ──────────────────── */}
      {discardModal && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="discard-title" className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6">
            <h3 id="discard-title" className="font-bold text-foreground mb-1">Deshacer cambio</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              {discardModal.name} · Tu bloqueo se queda con sus condiciones actuales.
            </p>
            {!discarding ? (
              <>
                {isCustodial && (
                  <>
                    <label htmlFor="discard-pin" className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                      PIN de confirmación
                    </label>
                    <input
                      id="discard-pin"
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={discardPin}
                      onChange={(e) => setDiscardPin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary mb-4"
                      placeholder="••••"
                    />
                  </>
                )}
                {discardError && <p role="alert" className="text-xs font-mono text-dimmed mb-3">{discardError}</p>}
                <div className="flex gap-3">
                  <button onClick={() => setDiscardModal(null)} className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm">
                    Volver
                  </button>
                  <button
                    onClick={handleDiscard}
                    disabled={isCustodial && discardPin.length < 4}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm disabled:opacity-40"
                  >
                    Deshacer →
                  </button>
                </div>
              </>
            ) : (
              <p className="font-mono text-xs text-pink animate-pulse py-4">Deshaciendo...</p>
            )}
          </div>
        </div>
      )}

      {/* ── Edit Split Modal ──────────────────────────────── */}
      {editOpen && (
        <div className="fixed inset-0 bg-black/60 flex items-end sm:items-center justify-center z-50 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-split-title"
            className="bg-card-dark border border-pink-subtle rounded-sm w-full max-w-md p-6 max-h-[90vh] overflow-y-auto"
          >
            <h3 id="edit-split-title" className="font-bold text-foreground mb-1">Editar reparto</h3>
            <p className="text-body-muted text-xs font-mono mb-5">
              Los porcentajes nuevos se aplican a tus próximos ingresos. Lo que ya está en cada bóveda no se mueve.
            </p>

            {!editing ? (
              <>
                <div className="space-y-3 mb-5">
                  {editNames.map((value, i) => (
                    <div key={i}>
                      <label htmlFor={`edit-vault-${i}`} className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1">
                        {VAULT_META[i].icon} Nombre de la bóveda {i + 1}
                      </label>
                      <input
                        id={`edit-vault-${i}`}
                        value={value}
                        maxLength={VAULT_NAME_MAX}
                        onChange={(e) => {
                          const next = [...editNames];
                          next[i] = e.target.value;
                          setEditNames(next);
                        }}
                        className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-sm focus:outline-none focus:ring-1 focus:ring-primary"
                      />
                    </div>
                  ))}
                </div>

                <PercentageSlider
                  values={editPcts}
                  labels={editNames.map((n, i) => n.trim() || `Bóveda ${i + 1}`)}
                  colors={["pink", "mint", "pink-soft"]}
                  onChange={setEditPcts}
                />

                {isCustodial && pctsChanged && (
                  <>
                    <label htmlFor="edit-pin" className="block text-xs font-mono text-muted-foreground uppercase tracking-widest mb-1 mt-5">
                      PIN de confirmación
                    </label>
                    <input
                      id="edit-pin"
                      type="password"
                      inputMode="numeric"
                      maxLength={4}
                      value={editPin}
                      onChange={(e) => setEditPin(e.target.value.replace(/\D/g, ""))}
                      className="w-full bg-card border border-border rounded-sm px-4 py-3 text-foreground text-center text-xl tracking-[1rem] focus:outline-none focus:ring-1 focus:ring-primary"
                      placeholder="••••"
                    />
                  </>
                )}

                {editError && <p role="alert" className="text-xs font-mono text-dimmed mt-3">{editError}</p>}
                <div className="flex gap-3 mt-5">
                  <button onClick={() => { setEditOpen(false); setEditPin(""); }} className="flex-1 btn-outline-pink text-xs py-2.5 rounded-sm">
                    Cancelar
                  </button>
                  <button
                    onClick={handleEdit}
                    disabled={pctsChanged && isCustodial && editPin.length < 4}
                    className="flex-1 btn-pink text-xs py-2.5 rounded-sm"
                    style={{ opacity: pctsChanged && isCustodial && editPin.length < 4 ? 0.4 : 1 }}
                  >
                    Guardar →
                  </button>
                </div>
              </>
            ) : (
              <p className="font-mono text-xs text-pink animate-pulse py-4">
                {pctsChanged ? "Guardando tu reparto en Stellar..." : "Guardando nombres..."}
              </p>
            )}
          </div>
        </div>
      )}
    </DashboardLayout>
  );
};

export default Bovedas;
