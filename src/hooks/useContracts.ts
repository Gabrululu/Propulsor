/**
 * useContracts — binds Soroban contract functions to the active wallet.
 *
 * Handles the two signing paths transparently:
 *   • custodial  → decrypts secret with PIN via loadEncryptedSecret + signCustodial
 *   • external   → delegates to wallet-kit (Varial, xBull, etc.)
 *
 * Usage:
 *   const { getBalances, executeSplit, lockVault, releaseVault } = useContracts();
 */

import { useSigner } from "./useSigner";
import type {
  ProgressFn,
  SplitRule,
  BeforeSubmitFn,
} from "@/lib/stellar/contracts";
import {
  setRules,
  executeSplit,
  getBalances,
  getRules,
  lockVault,
  checkRelease,
  releaseVault,
  addToLock,
  changeLock,
  cancelLock,
  discardLockChange,
  getPendingLockChange,
  getEscrow,
  getLock,
  getTimeRemaining,
  getAgent,
  authorizeAgent,
  revokeAgent,
} from "@/lib/stellar/contracts";

export function useContracts() {
  const { publicKey, makeSign } = useSigner();

  return {
    publicKey,

    // ── read-only (no PIN) ──────────────────────────────────
    getBalances: () => {
      if (!publicKey) return Promise.resolve([]);
      return getBalances(publicKey);
    },
    getRules: () => {
      if (!publicKey) return Promise.resolve([]);
      return getRules(publicKey);
    },
    checkRelease: (vaultId: number) => {
      if (!publicKey) return Promise.resolve(false);
      return checkRelease(publicKey, vaultId);
    },
    getLock: (vaultId: number) => {
      if (!publicKey) return Promise.resolve(null);
      return getLock(publicKey, vaultId);
    },
    getEscrow: (vaultId: number) => {
      if (!publicKey) return Promise.resolve(0n);
      return getEscrow(publicKey, vaultId);
    },
    getPendingLockChange: (vaultId: number) => {
      if (!publicKey) return Promise.resolve(null);
      return getPendingLockChange(publicKey, vaultId);
    },
    getTimeRemaining: (vaultId: number) => {
      if (!publicKey) return Promise.resolve(0);
      return getTimeRemaining(publicKey, vaultId);
    },

    getAgent: () => {
      if (!publicKey) return Promise.resolve(null);
      return getAgent(publicKey);
    },

    // ── state-changing (PIN for custodial) ─────────────────
    authorizeAgent: (agent: string, pin?: string) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return authorizeAgent(publicKey, agent, makeSign(pin));
    },
    revokeAgent: (pin?: string) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return revokeAgent(publicKey, makeSign(pin));
    },
    setRules: (
      rules: SplitRule[],
      pin?: string,
      onProgress?: ProgressFn,
      beforeSubmit?: BeforeSubmitFn,
    ) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return setRules(
        publicKey,
        rules,
        makeSign(pin),
        onProgress,
        beforeSubmit,
      );
    },
    executeSplit: (income: bigint, pin?: string, onProgress?: ProgressFn) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return executeSplit(publicKey, income, makeSign(pin), onProgress);
    },
    lockVault: (
      vaultId: number,
      amount: bigint,
      unlockTimestamp: number | null,
      goalAmount: bigint | null,
      pin?: string,
      onProgress?: ProgressFn,
    ) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return lockVault(
        publicKey,
        vaultId,
        amount,
        unlockTimestamp,
        goalAmount,
        makeSign(pin),
        onProgress,
      );
    },
    releaseVault: (vaultId: number, pin?: string, onProgress?: ProgressFn) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return releaseVault(publicKey, vaultId, makeSign(pin), onProgress);
    },
    addToLock: (
      vaultId: number,
      amount: bigint,
      pin?: string,
      onProgress?: ProgressFn,
    ) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return addToLock(publicKey, vaultId, amount, makeSign(pin), onProgress);
    },
    changeLock: (
      vaultId: number,
      unlockTimestamp: number | null,
      goalAmount: bigint | null,
      pin?: string,
    ) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return changeLock(publicKey, vaultId, unlockTimestamp, goalAmount, makeSign(pin));
    },
    cancelLock: (vaultId: number, pin?: string) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return cancelLock(publicKey, vaultId, makeSign(pin));
    },
    discardLockChange: (vaultId: number, pin?: string) => {
      if (!publicKey) throw new Error("Wallet no conectada");
      return discardLockChange(publicKey, vaultId, makeSign(pin));
    },
  };
}
