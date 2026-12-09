/**
 * Yield for the savings vault, through Blend, DeFindex or XOXNO on Stellar Testnet.
 *
 * The user signs every deposit and withdrawal from their own account: there is
 * no shared account and the agent never moves these funds. What they deposit
 * doesn't change Propulsor's vault accounting.
 *
 * Which USDC each one takes on testnet:
 * - Blend and DeFindex use Blend's test USDC (issuer GATALTG…), not the Circle
 *   test USDC that remittances arrive in, and there's no way to convert one
 *   into the other on testnet. Users get Blend's USDC from its faucet.
 * - XOXNO's USDC market takes Circle's test USDC, the same remittances arrive
 *   in, so users deposit their own money.
 *
 * Addresses: blend-capital/blend-utils testnet.contracts.json and
 * defindex-io/stellar-contracts public/testnet.contracts.json (checked
 * 2026-11-09); XOXNO/rs-lending-xlm skills/xoxno-lending/addresses.md (checked
 * 2026-12-09).
 */

import * as S from "@stellar/stellar-sdk";
import { supabase } from "@/integrations/supabase/client";
import { NETWORK_PASSPHRASE } from "./client";
import {
  invoke,
  readContract,
  submitSigned,
  type ProgressFn,
  type SignFn,
} from "./contracts";

export const BLEND_TESTNET_POOL = "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF";
export const BLEND_TESTNET_USDC = "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU";
export const BLEND_TESTNET_ISSUER = "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56";
export const DEFINDEX_TESTNET_USDC_VAULT = "CBMVK2JK6NTOT2O4HNQAIQFJY232BHKGLIMXDVQVHIIZKDACXDFZDWHN";
// XOXNO Lending. The controller is the only contract users call; each lending
// account is a position NFT (token id == account id) owned by the user.
export const XOXNO_TESTNET_CONTROLLER = "CCXRWJ6SIU2WPFEGLFGJVITPL57QAYIMIO6OAM2NBGNDQSSCK2FFV3F3";
export const XOXNO_TESTNET_POSITION_NFT = "CDVN5JU675MEDPVRPCYC45AHFC275UH57WEU5OTFE4WFGZBNN7HTLPSY";
// The token contract of Propulsor's USDC (USDC_ISSUER), XOXNO's hub 1 USDC
// market. yield.test.ts checks it matches USDC_ISSUER.
export const REMITTANCE_USDC_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
// Hub 1 "Core" holds the USDC market; spoke 1 "Blue Chip" lists it
const XOXNO_HUB_ID = 1;
const XOXNO_SPOKE_ID = 1;
const XOXNO_NORMAL_MODE = 0;
const NEW_XOXNO_ACCOUNT = 0n;
const I128_MAX = (1n << 127n) - 1n; // XOXNO: withdraw everything
// XOXNO controller errors a user can act on (docs/reference/errors.md)
const XOXNO_SUPPLY_CAP_REACHED = /Error\(Contract, #311\)/;
const XOXNO_MARKET_CLOSED = /Error\(Contract, #31[56]\)/; // paused or frozen

/** Turns XOXNO refusals the user can act on into user-facing error codes. */
function xoxnoError(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  if (XOXNO_SUPPLY_CAP_REACHED.test(message)) throw new Error("YIELD_CAP_REACHED");
  if (XOXNO_MARKET_CLOSED.test(message)) throw new Error("YIELD_MARKET_CLOSED");
  throw err;
}

export type YieldProviderId = "blend" | "defindex" | "xoxno";

/** Which USDC a provider takes: Blend's test USDC, or the one remittances arrive in. */
export type YieldAsset = "blend-test" | "remittance";

export const YIELD_PROVIDERS: Record<
  YieldProviderId,
  { name: string; description: string; contractId: string; asset: YieldAsset }
> = {
  blend: {
    name: "Blend",
    description:
      "Prestas tu USDC en un pool de préstamos y ganas intereses. Puedes retirarlo cuando quieras.",
    contractId: BLEND_TESTNET_POOL,
    asset: "blend-test",
  },
  defindex: {
    name: "DeFindex",
    description:
      "Una bóveda que reparte tu USDC entre estrategias, como Blend. En testnet su bóveda aún no invierte, así que el saldo no crece.",
    contractId: DEFINDEX_TESTNET_USDC_VAULT,
    asset: "blend-test",
  },
  xoxno: {
    name: "XOXNO",
    description:
      "Prestas tu USDC en el mercado de préstamos de XOXNO y ganas intereses. Usa el mismo USDC de tus remesas.",
    contractId: XOXNO_TESTNET_CONTROLLER,
    asset: "remittance",
  },
};

// Blend's b_rate has 12 decimals; RequestType 0 = Supply, 1 = Withdraw.
const B_RATE_SCALE = 1_000_000_000_000n;
const BLEND_SUPPLY = 0;
const BLEND_WITHDRAW = 1;
// Most a DeFindex deposit or withdrawal may come in below the expected amount.
const SLIPPAGE_BPS = 100n;

const addressVal = (address: string) => new S.Address(address).toScVal();
const i128 = (value: bigint) => S.nativeToScVal(value, { type: "i128" });
const minAfterSlippage = (value: bigint) => (value * (10_000n - SLIPPAGE_BPS)) / 10_000n;

function blendRequest(requestType: number, amount: bigint): S.xdr.ScVal {
  // Struct fields must be sorted by name
  return S.xdr.ScVal.scvMap([
    new S.xdr.ScMapEntry({
      key: S.xdr.ScVal.scvSymbol("address"),
      val: addressVal(BLEND_TESTNET_USDC),
    }),
    new S.xdr.ScMapEntry({ key: S.xdr.ScVal.scvSymbol("amount"), val: i128(amount) }),
    new S.xdr.ScMapEntry({
      key: S.xdr.ScVal.scvSymbol("request_type"),
      val: S.nativeToScVal(requestType, { type: "u32" }),
    }),
  ]);
}

async function readOrThrow(contractId: string, method: string, args: S.xdr.ScVal[], publicKey: string) {
  const value = await readContract(contractId, method, args, publicKey);
  if (!value) throw new Error("YIELD_UNAVAILABLE");
  return S.scValToNative(value);
}

/** Blend test USDC in the user's account, in stroops. null = no trustline yet. */
export async function getTestUsdcBalance(publicKey: string): Promise<bigint | null> {
  const value = await readContract(BLEND_TESTNET_USDC, "balance", [addressVal(publicKey)], publicKey);
  return value ? BigInt(S.scValToNative(value)) : null;
}

/** Remittance USDC in the user's account, in stroops. null = no trustline yet. */
export async function getRemittanceUsdcBalance(publicKey: string): Promise<bigint | null> {
  const value = await readContract(REMITTANCE_USDC_CONTRACT, "balance", [addressVal(publicKey)], publicKey);
  return value ? BigInt(S.scValToNative(value)) : null;
}

/** USDC in the user's account that `asset` providers take, in stroops. null = no trustline. */
export function getWalletUsdc(asset: YieldAsset, publicKey: string): Promise<bigint | null> {
  return asset === "remittance" ? getRemittanceUsdcBalance(publicKey) : getTestUsdcBalance(publicKey);
}

const u32 = (value: number) => S.nativeToScVal(value, { type: "u32" });
const u64 = (value: bigint) => S.nativeToScVal(value, { type: "u64" });

/** XOXNO's market key, `HubAssetKey { hub_id, asset }`. Struct fields sorted by name. */
function xoxnoUsdcMarket(): S.xdr.ScVal {
  return S.xdr.ScVal.scvMap([
    new S.xdr.ScMapEntry({ key: S.xdr.ScVal.scvSymbol("asset"), val: addressVal(REMITTANCE_USDC_CONTRACT) }),
    new S.xdr.ScMapEntry({ key: S.xdr.ScVal.scvSymbol("hub_id"), val: u32(XOXNO_HUB_ID) }),
  ]);
}

/** `Vec<(HubAssetKey, i128)>` with one USDC entry. */
const xoxnoUsdcAmounts = (amount: bigint) =>
  S.xdr.ScVal.scvVec([S.xdr.ScVal.scvVec([xoxnoUsdcMarket(), i128(amount)])]);

/**
 * The user's XOXNO account for USDC in the Blue Chip spoke, or 0 if they have
 * none. Accounts are position NFTs the user owns, so this enumerates them.
 */
export async function findXoxnoAccount(publicKey: string): Promise<bigint> {
  const me = addressVal(publicKey);
  const count = Number(await readOrThrow(XOXNO_TESTNET_POSITION_NFT, "balance", [me], publicKey));
  for (let index = 0; index < count; index++) {
    const id = BigInt(
      await readOrThrow(XOXNO_TESTNET_POSITION_NFT, "get_owner_token_id", [me, u32(index)], publicKey),
    );
    const attributes = await readOrThrow(XOXNO_TESTNET_CONTROLLER, "get_account_attributes", [u64(id)], publicKey);
    if (Number(attributes.spoke_id) === XOXNO_SPOKE_ID && Number(attributes.mode) === XOXNO_NORMAL_MODE) {
      return id;
    }
  }
  return NEW_XOXNO_ACCOUNT;
}

/** USDC the user has supplied to XOXNO, interest included, in stroops. */
async function getXoxnoPosition(publicKey: string): Promise<bigint> {
  const account = await findXoxnoAccount(publicKey);
  if (account === NEW_XOXNO_ACCOUNT) return 0n;
  return BigInt(
    await readOrThrow(XOXNO_TESTNET_CONTROLLER, "get_collateral_amount", [u64(account), xoxnoUsdcMarket()], publicKey),
  );
}

/** USDC the user has supplied to the Blend pool, interest included, in stroops. */
export async function getBlendPosition(publicKey: string): Promise<bigint> {
  const [reserve, positions] = await Promise.all([
    readOrThrow(BLEND_TESTNET_POOL, "get_reserve", [addressVal(BLEND_TESTNET_USDC)], publicKey),
    readOrThrow(BLEND_TESTNET_POOL, "get_positions", [addressVal(publicKey)], publicKey),
  ]);
  const bTokens = BigInt(positions.supply?.[reserve.config.index] ?? 0);
  return (bTokens * BigInt(reserve.data.b_rate)) / B_RATE_SCALE;
}

async function getDefindexShares(publicKey: string): Promise<bigint> {
  return BigInt(
    await readOrThrow(DEFINDEX_TESTNET_USDC_VAULT, "balance", [addressVal(publicKey)], publicKey),
  );
}

async function sharesToUsdc(shares: bigint, publicKey: string): Promise<bigint> {
  if (shares === 0n) return 0n;
  const amounts = await readOrThrow(
    DEFINDEX_TESTNET_USDC_VAULT,
    "get_asset_amounts_per_shares",
    [i128(shares)],
    publicKey,
  );
  return BigInt(amounts[0]);
}

/** USDC the user holds in the provider, in stroops. */
export async function getYieldPosition(provider: YieldProviderId, publicKey: string): Promise<bigint> {
  if (provider === "blend") return getBlendPosition(publicKey);
  if (provider === "xoxno") return getXoxnoPosition(publicKey);
  return sharesToUsdc(await getDefindexShares(publicKey), publicKey);
}

export async function depositToYield(
  provider: YieldProviderId,
  publicKey: string,
  amount: bigint,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<string> {
  if (amount <= 0n) throw new Error("INVALID_AMOUNT");
  const me = addressVal(publicKey);
  if (provider === "blend") {
    const { txHash } = await invoke(
      BLEND_TESTNET_POOL,
      "submit",
      [me, me, me, S.xdr.ScVal.scvVec([blendRequest(BLEND_SUPPLY, amount)])],
      publicKey,
      signFn,
      onProgress,
    );
    return txHash;
  }
  if (provider === "xoxno") {
    // Account 0 opens a new one (a position NFT minted to the user)
    const account = await findXoxnoAccount(publicKey);
    const { txHash } = await invoke(
      XOXNO_TESTNET_CONTROLLER,
      "supply",
      [me, u64(account), u32(XOXNO_SPOKE_ID), xoxnoUsdcAmounts(amount)],
      publicKey,
      signFn,
      onProgress,
    ).catch(xoxnoError);
    return txHash;
  }
  const { txHash } = await invoke(
    DEFINDEX_TESTNET_USDC_VAULT,
    "deposit",
    [
      S.xdr.ScVal.scvVec([i128(amount)]),
      S.xdr.ScVal.scvVec([i128(minAfterSlippage(amount))]),
      me,
      S.xdr.ScVal.scvBool(true), // invest right away in the vault's strategies
    ],
    publicKey,
    signFn,
    onProgress,
  );
  return txHash;
}

/** Withdraws everything the user has in the provider back to their account. */
export async function withdrawAllFromYield(
  provider: YieldProviderId,
  publicKey: string,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<string> {
  const me = addressVal(publicKey);
  if (provider === "blend") {
    const position = await getBlendPosition(publicKey);
    if (position === 0n) throw new Error("NOTHING_TO_WITHDRAW");
    // Interest keeps accruing until the transaction lands. Blend withdraws at
    // most the whole position, so asking a little more empties it.
    const amount = position + position / 100n + 1n;
    const { txHash } = await invoke(
      BLEND_TESTNET_POOL,
      "submit",
      [me, me, me, S.xdr.ScVal.scvVec([blendRequest(BLEND_WITHDRAW, amount)])],
      publicKey,
      signFn,
      onProgress,
    );
    return txHash;
  }
  if (provider === "xoxno") {
    const account = await findXoxnoAccount(publicKey);
    if (account === NEW_XOXNO_ACCOUNT) throw new Error("NOTHING_TO_WITHDRAW");
    // i128::MAX withdraws the whole position, interest included. With nothing
    // else in the account, XOXNO closes it and burns its NFT.
    const { txHash } = await invoke(
      XOXNO_TESTNET_CONTROLLER,
      "withdraw",
      [me, u64(account), xoxnoUsdcAmounts(I128_MAX), S.xdr.ScVal.scvVoid()],
      publicKey,
      signFn,
      onProgress,
    ).catch(xoxnoError);
    return txHash;
  }
  const shares = await getDefindexShares(publicKey);
  if (shares === 0n) throw new Error("NOTHING_TO_WITHDRAW");
  const expected = await sharesToUsdc(shares, publicKey);
  const { txHash } = await invoke(
    DEFINDEX_TESTNET_USDC_VAULT,
    "withdraw",
    [i128(shares), S.xdr.ScVal.scvVec([i128(minAfterSlippage(expected))]), me],
    publicKey,
    signFn,
    onProgress,
  );
  return txHash;
}

/**
 * Blend's faucet returns a transaction already signed by its issuer, which the
 * user co-signs. It comes from a third party through our relay, so before the
 * user signs check that their signature can only add trustlines to Blend's test
 * assets: every other operation must be the issuer paying the user.
 */
export function assertSafeFaucetTransaction(xdr: string, publicKey: string): void {
  const reject = () => {
    throw new Error("FAUCET_TX_REJECTED");
  };
  let tx: S.Transaction | S.FeeBumpTransaction;
  try {
    tx = S.TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
  } catch {
    return reject();
  }
  if (!(tx instanceof S.Transaction) || tx.source !== BLEND_TESTNET_ISSUER) return reject();
  if (tx.operations.length === 0) return reject();

  for (const op of tx.operations) {
    if (op.type === "changeTrust") {
      const line = op.line;
      const ok =
        op.source === publicKey &&
        line instanceof S.Asset &&
        line.getIssuer() === BLEND_TESTNET_ISSUER &&
        op.limit !== "0.0000000";
      if (!ok) return reject();
    } else if (op.type === "payment") {
      const ok =
        (op.source === undefined || op.source === BLEND_TESTNET_ISSUER) &&
        op.destination === publicKey &&
        !op.asset.isNative() &&
        op.asset.getIssuer() === BLEND_TESTNET_ISSUER;
      if (!ok) return reject();
    } else {
      return reject();
    }
  }
}

/** Gets Blend's test USDC (and its other test assets) into the user's account. */
export async function requestTestUsdc(
  publicKey: string,
  signFn: SignFn,
  onProgress?: ProgressFn,
): Promise<string> {
  onProgress?.("Pidiendo USDC de prueba a Blend...");
  const { data, error } = await supabase.functions.invoke("blend-faucet", {
    body: { address: publicKey },
  });
  if (error || typeof data?.xdr !== "string") throw new Error("FAUCET_UNAVAILABLE");
  assertSafeFaucetTransaction(data.xdr, publicKey);
  onProgress?.("Firmando con tu clave...");
  const signed = await signFn(data.xdr);
  return submitSigned(signed, onProgress);
}
