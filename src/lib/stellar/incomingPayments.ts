/**
 * USDC the user received (remittances, payments, deposits), from Horizon.
 * Used by the monthly summary.
 */
import { HORIZON_URL, USDC_ASSET_CODE, USDC_ISSUER } from "./client";
import type { IncomingPayment } from "@/lib/savingsProgress";

const PAGE_SIZE = 200;
const MAX_PAGES = 5;
const PAYMENT_TYPES = new Set(["payment", "path_payment_strict_receive", "path_payment_strict_send"]);

interface HorizonPayment {
  type: string;
  created_at: string;
  to?: string;
  from?: string;
  amount?: string;
  asset_code?: string;
  asset_issuer?: string;
}

/** Incoming USDC payments to `publicKey` since `since`, newest first. */
export async function getIncomingUsdc(publicKey: string, since: Date): Promise<IncomingPayment[]> {
  const payments: IncomingPayment[] = [];
  let url: string | null =
    `${HORIZON_URL}/accounts/${publicKey}/payments?order=desc&limit=${PAGE_SIZE}`;

  for (let page = 0; url && page < MAX_PAGES; page++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (response.status === 404) return payments; // account not created yet
    if (!response.ok) throw new Error("RPC_UNAVAILABLE");
    const body = (await response.json()) as {
      _embedded: { records: HorizonPayment[] };
      _links: { next?: { href: string } };
    };
    const records = body._embedded.records;
    for (const record of records) {
      if (new Date(record.created_at) < since) return payments;
      const incomingUsdc =
        PAYMENT_TYPES.has(record.type) &&
        record.to === publicKey &&
        record.from !== publicKey &&
        record.asset_code === USDC_ASSET_CODE &&
        record.asset_issuer === USDC_ISSUER;
      if (incomingUsdc) payments.push({ createdAt: record.created_at, amount: Number(record.amount) });
    }
    url = records.length === PAGE_SIZE ? (body._links.next?.href ?? null) : null;
  }
  return payments;
}
