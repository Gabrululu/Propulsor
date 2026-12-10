import SplitBar from "./SplitBar";
import { formatTimeRemaining } from "@/lib/stellar/contracts";

interface VaultCardProps {
  name: string;
  icon: string;
  percentage: number;
  balance: number;
  goalAmount?: number;
  lockedAmount?: number;  // what the lock counts toward the goal (not the vault balance)
  unlockDate?: string;
  isLocked?: boolean;
  canRelease?: boolean;   // lock conditions are met → allow withdraw
  timeRemaining?: number; // seconds; 0 = no time condition
  colorVariant: "pink" | "mint" | "pink-soft";
  onLock?: () => void;
  onRelease?: () => void;
  onAdd?: () => void;
  onChangeLock?: () => void;
  escrow?: number;              // USDC held by the contract; undefined = no lock
  pendingChange?: string;       // a relaxation waiting for its 7 days
  onDiscardChange?: () => void;
}

const colorTextMap = {
  pink: "text-pink",
  mint: "text-mint",
  "pink-soft": "text-pink-soft",
};

const VaultCard = ({
  name,
  icon,
  percentage,
  balance,
  goalAmount,
  lockedAmount,
  unlockDate,
  isLocked,
  canRelease,
  timeRemaining = 0,
  colorVariant,
  onLock,
  onRelease,
  onAdd,
  onChangeLock,
  escrow,
  pendingChange,
  onDiscardChange,
}: VaultCardProps) => {
  // The contract releases on a goal when the LOCKED amount reaches it; new
  // splits raise the balance but not the lock until the user adds them.
  const counted = lockedAmount ?? balance;
  const goalProgress = goalAmount ? (counted / goalAmount) * 100 : 0;
  const progress = goalAmount ? goalProgress : percentage;
  const locked = isLocked && !canRelease;
  const notCounted = lockedAmount !== undefined ? balance - lockedAmount : 0;

  return (
    <div className="bg-card-dark border border-pink-subtle rounded-sm p-5 hover:bg-hover-dark transition-colors">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <span className="text-2xl">{icon}</span>
          <div>
            <h3 className={`text-sm font-bold uppercase tracking-wide ${colorTextMap[colorVariant]}`}>
              {name}
            </h3>
            <span className="text-body-muted text-xs font-mono">{percentage}%</span>
          </div>
        </div>

        {/* Status badge */}
        {canRelease && (
          <span className="text-xs font-mono text-mint bg-deep px-2 py-1 rounded-sm animate-pulse">
            🔓 Lista
          </span>
        )}
        {locked && (
          <span className="text-xs font-mono text-body-muted bg-deep px-2 py-1 rounded-sm">
            🔒 {unlockDate ? `Hasta ${unlockDate}` : "Bloqueada"}
          </span>
        )}
        {!locked && !canRelease && balance > 0 && (
          <span className="text-xs font-mono text-mint bg-deep px-2 py-1 rounded-sm">
            ✓ Disponible
          </span>
        )}
      </div>

      {/* Balance */}
      <div className="mb-3">
        <span className={`font-mono text-2xl font-bold ${colorTextMap[colorVariant]}`}>
          ${balance.toFixed(2)}
        </span>
        <span className="text-body-muted text-sm ml-2">USDC</span>
      </div>

      {/* Progress bar */}
      <SplitBar
        segments={[{ percentage: Math.min(progress, 100), color: colorVariant }]}
        height={4}
      />

      {/* Goal info */}
      {goalAmount && (
        <div className="flex justify-between mt-2">
          <span className="text-xs text-dimmed font-mono">
            {Math.min(goalProgress, 100).toFixed(0)}% completado
          </span>
          <span className="text-xs text-dimmed font-mono">
            Meta: ${goalAmount.toFixed(2)}
          </span>
        </div>
      )}

      {goalAmount && locked && notCounted >= 0.01 && (
        <p className="text-xs font-mono text-body-muted mt-2">
          ${notCounted.toFixed(2)} nuevos aún no cuentan para la meta.
          {onAdd && " Usa «+ Agregar» para sumarlos."}
        </p>
      )}

      {/* Time remaining */}
      {timeRemaining > 0 && locked && (
        <p className="text-xs font-mono text-dimmed mt-2">
          ⏱ {formatTimeRemaining(timeRemaining)}
        </p>
      )}

      {escrow !== undefined && (locked || canRelease) && (
        <p className="text-xs font-mono text-body-muted mt-2">
          {escrow > 0
            ? `🔐 $${escrow.toFixed(2)} guardados en el contrato`
            : "Bloqueo anterior: este dinero sigue en tu cuenta"}
        </p>
      )}

      {pendingChange && (
        <div className="mt-3 p-2 rounded-sm bg-deep flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono text-body-muted flex-1 min-w-0">⏳ {pendingChange}</span>
          {onDiscardChange && (
            <button type="button" onClick={onDiscardChange} className="text-xs font-mono text-pink underline min-h-11 px-1">
              Deshacer
            </button>
          )}
        </div>
      )}

      {/* Action buttons */}
      <div className="flex gap-2 mt-4">
        {/* Bloquear / Agregar fondos */}
        {!locked && !canRelease ? (
          <button
            onClick={onLock}
            className="btn-pink text-xs py-2 px-4 rounded-sm flex-1"
          >
            Bloquear
          </button>
        ) : locked && onAdd ? (
          <button
            onClick={onAdd}
            className="btn-pink text-xs py-2 px-4 rounded-sm flex-1"
          >
            + Agregar
          </button>
        ) : (
          <button className="btn-pink text-xs py-2 px-4 rounded-sm flex-1 opacity-40" disabled>
            Bloqueada
          </button>
        )}

        {/* Retirar / Liberar */}
        {canRelease ? (
          <button
            onClick={onRelease}
            className="btn-outline-pink text-xs py-2 px-4 rounded-sm flex-1"
          >
            Retirar →
          </button>
        ) : (
          <button
            className="btn-outline-pink text-xs py-2 px-4 rounded-sm flex-1"
            disabled={locked}
            style={{ opacity: locked ? 0.4 : 1 }}
          >
            Retirar
          </button>
        )}
      </div>
      {onChangeLock && (
        <button type="button" onClick={onChangeLock} className="w-full text-xs font-mono text-body-muted underline mt-3 min-h-11">
          Cambiar fecha, meta o cancelar
        </button>
      )}
    </div>
  );
};

export default VaultCard;
