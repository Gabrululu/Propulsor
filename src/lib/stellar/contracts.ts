/**
 * Propulsor — Soroban contract client
 *
 * Two call patterns:
 *   invoke()   → build / simulate / assemble / sign / submit / poll
 *   simulate() → read-only: build + simulate only, no signing
 *
 * State-changing functions accept a `SignFn` callback so they work with
 * both custodial (PIN-based) and external (Varial/xBull) wallets.
 */

import * as S from "@stellar/stellar-sdk";
import {
  SOROBAN_RPC_URL,
  NETWORK_PASSPHRASE,
  SPLIT_CONTRACT_ID,
  VAULT_CONTRACT_ID,
} from "./client";

// ── Types ────────────────────────────────────────────────────

export type SignFn = (txXdr: string) => Promise<string>;

export type ProgressFn = (msg: string) => void;
export type BeforeSubmitFn = (transaction: {
  hash: string;
  expiresAt: number;
}) => Promise<void>;

export interface SplitRule {
  vault_id: number; // 0 | 1 | 2
  percentage: number; // 1-100, all rules sum to 100
}

export interface VaultBalance {
  vault_id: number;
  balance: bigint; // in stroops
}

export interface VaultLock {
  vault_id: number;
  locked_amount: bigint;
  unlock_timestamp: bigint | null; // unix seconds or null
  goal_amount: bigint | null;
  created_at: bigint;
}

// Legacy compat — pages that existed before this rewrite
export interface SplitResult {
  txHash: string;
  success: boolean;
  vaultAmounts: number[];
  simulated: boolean;
}

export interface LockResult {
  txHash: string;
  success: boolean;
  simulated: boolean;
}

// ── Helpers ──────────────────────────────────────────────────

// The public testnet RPC sometimes takes several seconds to answer, and
// without a limit a stuck request would leave a page loading indefinitely.
const RPC_TIMEOUT_MS = 15_000;

let _rpcServer: S.rpc.Server | null = null;
function rpcServer(): S.rpc.Server {
  if (!_rpcServer) {
    _rpcServer = new S.rpc.Server(SOROBAN_RPC_URL, {
      allowHttp: false,
      timeout: RPC_TIMEOUT_MS,
    });
  }
  return _rpcServer;
}

function addressVal(pk: string): S.xdr.ScVal {
  return new S.Address(pk).toScVal();
}

/** Encode a SplitRule struct → ScMap (keys sorted alphabetically). */
function encodeSplitRule(r: SplitRule): S.xdr.ScVal {
  return S.xdr.ScVal.scvMap([
    new S.xdr.ScMapEntry({
      key: S.xdr.ScVal.scvSymbol("percentage"),
      val: S.nativeToScVal(r.percentage, { type: "u32" }),
    }),
    new S.xdr.ScMapEntry({
      key: S.xdr.ScVal.scvSymbol("vault_id"),
      val: S.nativeToScVal(r.vault_id, { type: "u32" }),
    }),
  ]);
}

/** Encode Option<u64>: None → ScVoid, Some(n) → U64 */
function optU64(v: number | null): S.xdr.ScVal {
  return v !== null
    ? S.nativeToScVal(BigInt(v), { type: "u64" })
    : S.xdr.ScVal.scvVoid();
}

/** Encode Option<i128>: None → ScVoid, Some(n) → I128 */
function optI128(v: bigint | null): S.xdr.ScVal {
  return v !== null
    ? S.nativeToScVal(v, { type: "i128" })
    : S.xdr.ScVal.scvVoid();
}

// ── Core: invoke (state-changing) ────────────────────────────

export interface InvokeResult {
  returnValue: S.xdr.ScVal;
  txHash: string;
}

const WALLET_SIGNING_WINDOW_S = 300;
// Flows that record the hash before sending (onboarding) wait for an
// interrupted attempt to expire before offering a new one, so they use a
// shorter window, still long enough to approve in an external wallet.
const JOURNALED_SIGNING_WINDOW_S = 120;
// Seconds a signed transaction needs left to reach the network.
const MIN_TIME_LEFT_S = 5;
const SEND_RETRIES = 5;
const SEND_RETRY_DELAY_MS = 2000;

/** TRY_AGAIN_LATER means "not queued": usually the account has a transaction in flight. */
async function sendWithRetry(server: S.rpc.Server, tx: S.Transaction) {
  let response = await server.sendTransaction(tx);
  for (let i = 0; response.status === "TRY_AGAIN_LATER" && i < SEND_RETRIES; i++) {
    await new Promise((r) => setTimeout(r, SEND_RETRY_DELAY_MS));
    response = await server.sendTransaction(tx);
  }
  if (response.status === "ERROR") {
    throw new Error(`Envío fallido: ${JSON.stringify(response.errorResult)}`);
  }
  if (response.status === "TRY_AGAIN_LATER") {
    throw new Error("La red está ocupada. Vuelve a intentarlo en unos segundos.");
  }
  return response;
}

export async function invoke(
  contractId: string,
  method: string,
  args: S.xdr.ScVal[],
  publicKey: string,
  signFn: SignFn,
  onProgress?: ProgressFn,
  beforeSubmit?: BeforeSubmitFn,
): Promise<InvokeResult> {
  const server = rpcServer();

  onProgress?.("Simulando transacción en Soroban...");
  const account = await server.getAccount(publicKey);
  const contract = new S.Contract(contractId);

  const tx = new S.TransactionBuilder(account, {
    fee: S.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(beforeSubmit ? JOURNALED_SIGNING_WINDOW_S : WALLET_SIGNING_WINDOW_S)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (S.rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulación fallida: ${sim.error}`);
  }

  const assembled = S.rpc.assembleTransaction(tx, sim).build();

  onProgress?.("Firmando con tu clave...");
  const signedXdr = await signFn(assembled.toXDR());

  onProgress?.("Enviando a Stellar Testnet...");
  const signedTx = S.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  // Persist the hash BEFORE broadcasting. If persistence fails, nothing is sent.
  const timeBounds =
    "innerTransaction" in signedTx
      ? signedTx.innerTransaction.timeBounds
      : signedTx.timeBounds;
  const expiresAt = Number(timeBounds?.maxTime ?? 0);
  // Approving in a wallet can take longer than the transaction is valid for.
  // Stop here rather than send it to be rejected, and before its hash is
  // recorded, so the user can simply try again.
  if (expiresAt && Date.now() / 1000 > expiresAt - MIN_TIME_LEFT_S) {
    throw new Error("SIGNATURE_EXPIRED");
  }
  const hash = Array.from(signedTx.hash(), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  await beforeSubmit?.({ hash, expiresAt });
  const response = await sendWithRetry(server, signedTx as S.Transaction);

  onProgress?.("Confirmando en el ledger...");
  const getResponse = await server.pollTransaction(response.hash, {
    attempts: 30,
  });

  if (getResponse.status !== S.rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transacción fallida con estado: ${getResponse.status}`);
  }

  const shortHash = `${response.hash.slice(0, 8)}...${response.hash.slice(-4)}`;
  onProgress?.(`✓ Ejecutado · ${shortHash}`);

  return {
    returnValue: getResponse.returnValue ?? S.xdr.ScVal.scvVoid(),
    txHash: response.hash,
  };
}

// ── Core: simulate (read-only) ────────────────────────────────

async function simulate(
  contractId: string,
  method: string,
  args: S.xdr.ScVal[],
  publicKey: string,
): Promise<S.xdr.ScVal | null> {
  try {
    const server = rpcServer();
    // Reads are never submitted, so the sequence number is irrelevant and
    // fetching the account would only add an RPC round trip per read.
    const account = new S.Account(publicKey, "0");
    const contract = new S.Contract(contractId);

    const tx = new S.TransactionBuilder(account, {
      fee: S.BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    // A read that fails in transit (timeout, overloaded node) is worth one
    // more try; a simulation error is the contract's answer and isn't.
    const sim = await server
      .simulateTransaction(tx)
      .catch(() => server.simulateTransaction(tx));
    if (S.rpc.Api.isSimulationError(sim) || !sim.result) return null;
    return sim.result.retval;
  } catch {
    return null;
  }
}

/** Read-only contract call. Returns null if the simulation fails. */
export const readContract = simulate;

/** Submit a transaction that is already signed (e.g. one built by a third party). */
export async function submitSigned(
  signedXdr: string,
  onProgress?: ProgressFn,
): Promise<string> {
  const server = rpcServer();
  const tx = S.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  onProgress?.("Enviando a Stellar Testnet...");
  const response = await sendWithRetry(server, tx as S.Transaction);
  onProgress?.("Confirmando en el ledger...");
  const result = await server.pollTransaction(response.hash, { attempts: 30 });
  if (result.status !== S.rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transacción fallida con estado: ${result.status}`);
  }
  return response.hash;
}

// ── SPLIT PROTOCOL ───────────────────────────────────────────

/**
 * Set the split rules for a user on-chain.
 * Must be called during onboarding before any execute_split.
 */
export async function setRules(
  publicKey: string,
  rules: SplitRule[],
  signFn: SignFn,
  onProgress?: ProgressFn,
  beforeSubmit?: BeforeSubmitFn,
): Promise<string> {
  const rulesVal = S.xdr.ScVal.scvVec(rules.map(encodeSplitRule));
  const { txHash } = await invoke(
    SPLIT_CONTRACT_ID,
    "set_rules",
    [addressVal(publicKey), rulesVal],
    publicKey,
    signFn,
    onProgress,
    beforeSubmit,
  );
  return txHash;
}

/**
 * Distribute income across vaults according to stored rules.
 * income is in stroops (1 USDC = 10_000_000).
 */
export async function executeSplit(
  publicKey: string,
  income: bigint,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<{ txHash: string; balances: VaultBalance[] }> {
  const { returnValue, txHash } = await invoke(
    SPLIT_CONTRACT_ID,
    "execute_split",
    [addressVal(publicKey), S.nativeToScVal(income, { type: "i128" })],
    publicKey,
    signFn,
    onProgress,
  );

  let balances: VaultBalance[] = [];
  try {
    const raw = S.scValToNative(returnValue);
    if (Array.isArray(raw)) {
      balances = raw.map((v) => ({
        vault_id: Number(v.vault_id),
        balance: BigInt(v.balance),
      }));
    }
  } catch {
    // Contract returned unexpected value — balances will be refreshed on next poll
  }

  return { txHash, balances };
}

const lastBalances = new Map<string, VaultBalance[]>();

/** Get on-chain vault balances (read-only). Returns [] on any error. */
export async function getBalances(publicKey: string): Promise<VaultBalance[]> {
  const retval = await simulate(
    SPLIT_CONTRACT_ID,
    "get_balances",
    [addressVal(publicKey)],
    publicKey,
  );
  // Showing an empty vault when the network didn't answer would look like
  // the money was gone, so a failed read is an error, not zero.
  if (!retval) throw new Error("RPC_UNAVAILABLE");
  try {
    const raw = S.scValToNative(retval) as Array<{
      balance: bigint;
      vault_id: number;
    }>;
    const balances = raw.map((v) => ({
      vault_id: v.vault_id,
      balance: BigInt(v.balance),
    }));
    lastBalances.set(publicKey, balances);
    return balances;
  } catch {
    return [];
  }
}

/** Last balances read in this session, to paint instantly while revalidating. */
export function getCachedBalances(publicKey: string): VaultBalance[] | undefined {
  return lastBalances.get(publicKey);
}

/**
 * The user's splits over about the last year, oldest first: at most one per
 * 10-day window (the largest), enough to tell which months they saved in.
 * Throws when the network doesn't answer, so that isn't shown as "never saved".
 */
export async function getSplitHistory(publicKey: string): Promise<Array<{ timestamp: number; income: bigint }>> {
  const retval = await simulate(SPLIT_CONTRACT_ID, "get_split_history", [addressVal(publicKey)], publicKey);
  if (!retval) throw new Error("RPC_UNAVAILABLE");
  const raw = S.scValToNative(retval) as Array<{ timestamp: bigint; income: bigint }>;
  return raw.map((r) => ({ timestamp: Number(r.timestamp), income: BigInt(r.income) }));
}

/** Get configured split rules for a user (read-only). Returns [] on any error. */
export async function getRules(publicKey: string): Promise<SplitRule[]> {
  const retval = await simulate(
    SPLIT_CONTRACT_ID,
    "get_rules",
    [addressVal(publicKey)],
    publicKey,
  );
  if (!retval) return [];
  try {
    const raw = S.scValToNative(retval) as Array<{
      percentage: number;
      vault_id: number;
    }>;
    return raw.map((r) => ({ vault_id: r.vault_id, percentage: r.percentage }));
  } catch {
    return [];
  }
}

/** Let an agent run splits for this user until revoked. */
export async function authorizeAgent(
  publicKey: string,
  agent: string,
  signFn: SignFn,
): Promise<string> {
  const { txHash } = await invoke(
    SPLIT_CONTRACT_ID,
    "authorize_agent",
    [addressVal(publicKey), addressVal(agent)],
    publicKey,
    signFn,
  );
  return txHash;
}

export async function revokeAgent(publicKey: string, signFn: SignFn): Promise<string> {
  const { txHash } = await invoke(
    SPLIT_CONTRACT_ID,
    "revoke_agent",
    [addressVal(publicKey)],
    publicKey,
    signFn,
  );
  return txHash;
}

/** The agent this user authorized. Returns null if none or on any error. */
export async function getAgent(publicKey: string): Promise<string | null> {
  const retval = await simulate(
    SPLIT_CONTRACT_ID,
    "get_agent",
    [addressVal(publicKey)],
    publicKey,
  );
  if (!retval) return null;
  try {
    return S.scValToNative(retval) as string | null;
  } catch {
    return null;
  }
}

// ── TIME VAULT ───────────────────────────────────────────────

/**
 * Lock a vault with a time condition, a goal condition, or both.
 * vault_id: 0 | 1 | 2
 * amount: in stroops
 * unlockTimestamp: unix seconds or null
 * goalAmount: in stroops or null
 */
export async function lockVault(
  publicKey: string,
  vaultId: number,
  amount: bigint,
  unlockTimestamp: number | null,
  goalAmount: bigint | null,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<string> {
  const { txHash } = await invoke(
    VAULT_CONTRACT_ID,
    "lock_vault",
    [
      addressVal(publicKey),
      S.nativeToScVal(vaultId, { type: "u32" }),
      S.nativeToScVal(amount, { type: "i128" }),
      optU64(unlockTimestamp),
      optI128(goalAmount),
    ],
    publicKey,
    signFn,
    onProgress,
  ).catch(lockFundsError);
  return txHash;
}

/**
 * Since TimeVault v3 a lock moves the USDC into the contract, so the token can
 * refuse it. SAC #10 = not enough balance, #13 = no trustline; TimeVault #9 =
 * token not configured.
 */
function lockFundsError(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  const code = /Error\(Contract, #(\d+)\)/.exec(msg)?.[1];
  const mapped: Record<string, string> = {
    "9": "LOCK_NOT_CONFIGURED",
    "10": "LOCK_NOT_ENOUGH_USDC",
    "13": "LOCK_NO_USDC_TRUSTLINE",
  };
  if (code && mapped[code]) throw new Error(mapped[code]);
  throw err;
}

/** USDC the TimeVault contract holds for this lock, in stroops (0 for pre-v3 locks). */
export async function getEscrow(publicKey: string, vaultId: number): Promise<bigint> {
  const retval = await simulate(
    VAULT_CONTRACT_ID,
    "get_escrow",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
  );
  return retval ? BigInt(S.scValToNative(retval) as bigint) : 0n;
}

/**
 * Returns true if the vault's lock conditions are met (read-only).
 * A vault with no lock returns true.
 */
export async function checkRelease(
  publicKey: string,
  vaultId: number,
): Promise<boolean> {
  const retval = await simulate(
    VAULT_CONTRACT_ID,
    "check_release",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
  );
  if (!retval) return false;
  try {
    return S.scValToNative(retval) as boolean;
  } catch {
    return false;
  }
}

/** Release a vault whose conditions are met. Returns the liberated amount in stroops. */
export async function releaseVault(
  publicKey: string,
  vaultId: number,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<{ txHash: string; amount: bigint }> {
  const { returnValue, txHash } = await invoke(
    VAULT_CONTRACT_ID,
    "release_vault",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
    signFn,
    onProgress,
  );
  const amount = BigInt(S.scValToNative(returnValue) as bigint);
  return { txHash, amount };
}

/** Add more funds to an existing lock (periodic savings). */
export async function addToLock(
  publicKey: string,
  vaultId: number,
  amount: bigint,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<string> {
  const { txHash } = await invoke(
    VAULT_CONTRACT_ID,
    "add_to_lock",
    [
      addressVal(publicKey),
      S.nativeToScVal(vaultId, { type: "u32" }),
      S.nativeToScVal(amount, { type: "i128" }),
    ],
    publicKey,
    signFn,
    onProgress,
  ).catch(lockFundsError);
  return txHash;
}

/** Get the full lock state for a vault (read-only). Returns null if no lock. */
export async function getLock(
  publicKey: string,
  vaultId: number,
): Promise<VaultLock | null> {
  const retval = await simulate(
    VAULT_CONTRACT_ID,
    "get_lock",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
  );
  if (!retval) return null;
  try {
    const raw = S.scValToNative(retval);
    if (!raw) return null;
    const r = raw as Record<string, unknown>;
    return {
      vault_id: r.vault_id as number,
      locked_amount: BigInt(r.locked_amount as bigint),
      unlock_timestamp:
        r.unlock_timestamp != null
          ? BigInt(r.unlock_timestamp as bigint)
          : null,
      goal_amount:
        r.goal_amount != null ? BigInt(r.goal_amount as bigint) : null,
      created_at: BigInt(r.created_at as bigint),
    };
  } catch {
    return null;
  }
}

// ── TimeVault v2: changing a lock ────────────────────────
// Tightening (later date, higher goal, dropping a condition) applies at once.
// Relaxing or cancelling waits LOCK_CHANGE_DELAY_S; until then it can be undone.

/** Mirrors CHANGE_DELAY in contracts/time_vault. */
export const LOCK_CHANGE_DELAY_S = 7 * 24 * 60 * 60;

export interface PendingLockChange {
  unlock_timestamp: bigint | null;
  goal_amount: bigint | null;
  cancel: boolean;
  requested_at: bigint;
  effective_at: bigint;
}

/** Same rule as is_stricter in the contract: release needs ANY condition. */
export function isStricterLock(
  lock: Pick<VaultLock, "unlock_timestamp" | "goal_amount">,
  unlockTimestamp: bigint | null,
  goalAmount: bigint | null,
): boolean {
  const timeOk =
    unlockTimestamp === null ||
    (lock.unlock_timestamp !== null && unlockTimestamp >= lock.unlock_timestamp);
  const goalOk =
    goalAmount === null ||
    (lock.goal_amount !== null && goalAmount >= lock.goal_amount);
  return timeOk && goalOk;
}

/** TimeVault contract errors → codes userError() explains. */
function lockChangeError(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  const code = /Error\(Contract, #(\d+)\)/.exec(msg)?.[1];
  const mapped: Record<string, string> = {
    "3": "LOCK_INVALID_CONDITIONS",
    "6": "LOCK_DATE_PAST",
    "7": "LOCK_NO_PENDING_CHANGE",
    "8": "LOCK_NO_CHANGE",
  };
  if (code && mapped[code]) throw new Error(mapped[code]);
  throw err;
}

/**
 * Change a lock's conditions. Returns when it applies (unix seconds):
 * about now if stricter, now + LOCK_CHANGE_DELAY_S otherwise.
 */
export async function changeLock(
  publicKey: string,
  vaultId: number,
  unlockTimestamp: number | null,
  goalAmount: bigint | null,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<{ txHash: string; effectiveAt: number }> {
  const { returnValue, txHash } = await invoke(
    VAULT_CONTRACT_ID,
    "change_lock",
    [
      addressVal(publicKey),
      S.nativeToScVal(vaultId, { type: "u32" }),
      optU64(unlockTimestamp),
      optI128(goalAmount),
    ],
    publicKey,
    signFn,
    onProgress,
  ).catch(lockChangeError);
  return { txHash, effectiveAt: Number(S.scValToNative(returnValue)) };
}

/** Ask to end a lock early; releasable after LOCK_CHANGE_DELAY_S. */
export async function cancelLock(
  publicKey: string,
  vaultId: number,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<{ txHash: string; effectiveAt: number }> {
  const { returnValue, txHash } = await invoke(
    VAULT_CONTRACT_ID,
    "cancel_lock",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
    signFn,
    onProgress,
  ).catch(lockChangeError);
  return { txHash, effectiveAt: Number(S.scValToNative(returnValue)) };
}

/** Undo a change that is still waiting. */
export async function discardLockChange(
  publicKey: string,
  vaultId: number,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<string> {
  const { txHash } = await invoke(
    VAULT_CONTRACT_ID,
    "discard_change",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
    signFn,
    onProgress,
  ).catch(lockChangeError);
  return txHash;
}

export async function getPendingLockChange(
  publicKey: string,
  vaultId: number,
): Promise<PendingLockChange | null> {
  const retval = await simulate(
    VAULT_CONTRACT_ID,
    "get_pending_change",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
  );
  if (!retval) return null;
  const raw = S.scValToNative(retval) as Record<string, unknown> | null;
  if (!raw) return null;
  return {
    unlock_timestamp: raw.unlock_timestamp != null ? BigInt(raw.unlock_timestamp as bigint) : null,
    goal_amount: raw.goal_amount != null ? BigInt(raw.goal_amount as bigint) : null,
    cancel: Boolean(raw.cancel),
    requested_at: BigInt(raw.requested_at as bigint),
    effective_at: BigInt(raw.effective_at as bigint),
  };
}

/**
 * Seconds remaining until the time lock expires.
 * Negative = already past. 0 = no lock or no time condition.
 */
export async function getTimeRemaining(
  publicKey: string,
  vaultId: number,
): Promise<number> {
  const retval = await simulate(
    VAULT_CONTRACT_ID,
    "get_time_remaining",
    [addressVal(publicKey), S.nativeToScVal(vaultId, { type: "u32" })],
    publicKey,
  );
  if (!retval) return 0;
  try {
    return Number(S.scValToNative(retval) as bigint);
  } catch {
    return 0;
  }
}

// ── UI Helpers ───────────────────────────────────────────────

const STROOPS_PER_USDC = 10_000_000n;

export function stroopsToUsdc(stroops: bigint): number {
  return Number(stroops) / Number(STROOPS_PER_USDC);
}

export function usdcToStroops(usdc: number): bigint {
  return BigInt(Math.round(usdc * Number(STROOPS_PER_USDC)));
}

export function formatTimeRemaining(seconds: number): string {
  if (seconds <= 0) return "Desbloqueada";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  if (days > 0) return `${days} días restantes`;
  if (hours > 0) return `${hours} horas restantes`;
  return `${Math.floor(seconds / 60)} minutos restantes`;
}

/** Strict read for recovery: a network failure must never look like missing rules. */
export async function getRulesStrict(publicKey: string): Promise<SplitRule[]> {
  const server = rpcServer();
  const tx = new S.TransactionBuilder(new S.Account(publicKey, "0"), {
    fee: S.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      new S.Contract(SPLIT_CONTRACT_ID).call(
        "get_rules",
        addressVal(publicKey),
      ),
    )
    .setTimeout(30)
    .build();
  const result = await server.simulateTransaction(tx);
  if (S.rpc.Api.isSimulationError(result))
    throw new Error(`Simulation failed: ${result.error}`);
  if (!result.result) throw new Error("Simulation returned no result");
  const rules: unknown = S.scValToNative(result.result.retval);
  if (
    !Array.isArray(rules) ||
    rules.some(
      (r) =>
        !r || !Number.isInteger(r.vault_id) || !Number.isInteger(r.percentage),
    )
  ) {
    throw new Error("Invalid rules response");
  }
  return rules;
}

export async function getSetupTransactionStatus(
  hash: string,
  expiresAt: number,
): Promise<"confirmed" | "failed" | "expired" | "pending"> {
  const result = await rpcServer().getTransaction(hash);
  if (result.status === S.rpc.Api.GetTransactionStatus.SUCCESS)
    return "confirmed";
  if (result.status === S.rpc.Api.GetTransactionStatus.FAILED) return "failed";
  // Use the ledger's clock, not the phone clock. A delayed RPC must not permit a duplicate.
  return expiresAt > 0 && result.latestLedgerCloseTime > expiresAt
    ? "expired"
    : "pending";
}
