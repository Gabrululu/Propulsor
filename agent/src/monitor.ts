/**
 * monitor.ts — Autonomous agent for Propulsor
 *
 * Watches Stellar Testnet for incoming USDC payments to *any* Propulsor
 * user's account, and when one arrives, asks the agent server to split it for
 * users who authorized the agent, and logs the on-chain vault breakdown.
 *
 * This is a single process that serves every user: it opens one global
 * Horizon payment stream (not scoped to one account) and filters incoming
 * payments against a watchlist of Stellar public keys fetched from Supabase
 * (via the agent-watchlist Edge Function) and refreshed on an interval, so
 * a newly onboarded user is picked up automatically without redeploying.
 *
 * Runs on its own (`node dist/monitor.js`, or `pnpm run monitor`) or inside the
 * agent server's process when RUN_MONITOR=true, which saves a second Railway
 * service and its memory.
 *
 * Usage:
 *   INTERNAL_API_KEY=... AGENT_SERVER_URL=... SUPABASE_URL=... AGENT_WEBHOOK_SECRET=... pnpm run monitor
 */

import { EventSource } from 'eventsource';
// Stellar SDK streaming requires EventSource in the global scope (Node.js polyfill)
(global as unknown as Record<string, unknown>).EventSource = EventSource;

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { Account, Address, BASE_FEE, Contract, Horizon, Networks, TransactionBuilder, rpc, scValToNative } from '@stellar/stellar-sdk';
import { SPLIT_CONTRACT_ID } from './config.js';
import { notifyAgentWebhook } from './supabase.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const HORIZON_URL = 'https://horizon-testnet.stellar.org';
// Set by startMonitor: the server's own address when running inside it
let AGENT_SERVER_URL = process.env.AGENT_SERVER_URL ?? 'http://localhost:3001';
const USDC_CODE = 'USDC';
const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const RPC_URL = process.env.RPC_URL ?? 'https://soroban-testnet.stellar.org';
const CONTRACT_ID = SPLIT_CONTRACT_ID;
const RECONNECT_DELAY_MS = 5_000;
const WATCHLIST_REFRESH_MS = 60_000;
// On start, payments this recent are checked, so a redeploy or crash doesn't
// drop the ones that arrived while the process was down. Kept short so a
// restart never splits money that arrived long before.
const CATCH_UP_WINDOW_MS = Number(process.env.CATCH_UP_WINDOW_MINUTES ?? 15) * 60_000;

const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY ?? '';
const SUPABASE_URL = process.env.SUPABASE_URL ?? '';
const AGENT_WEBHOOK_SECRET = process.env.AGENT_WEBHOOK_SECRET ?? '';

function checkConfig() {
  if (!INTERNAL_API_KEY) {
    throw new Error('INTERNAL_API_KEY is required, the same value as the agent server.');
  }
  if (!SUPABASE_URL || !AGENT_WEBHOOK_SECRET) {
    throw new Error(
      'SUPABASE_URL and AGENT_WEBHOOK_SECRET are required — the monitor has no other way to ' +
      'know which accounts to watch (see agent-watchlist Edge Function) or to report activity ' +
      'back to the dashboard.'
    );
  }
}

// ---------------------------------------------------------------------------
// Logging helpers
// ---------------------------------------------------------------------------

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function logSection(title: string) {
  console.log('\n' + '─'.repeat(60));
  console.log(`  ${title}`);
  console.log('─'.repeat(60));
}

// ---------------------------------------------------------------------------
// Watchlist — the set of Stellar accounts to react to, refreshed from
// Supabase on an interval so new users are picked up without a redeploy.
// ---------------------------------------------------------------------------

const watchedAccounts = new Set<string>();

async function refreshWatchlist(): Promise<void> {
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/agent-watchlist`, {
      headers: { Authorization: `Bearer ${AGENT_WEBHOOK_SECRET}` },
    });

    if (!res.ok) {
      log(`[watchlist] Refresh failed: HTTP ${res.status}`);
      return;
    }

    const { accounts } = (await res.json()) as { accounts: string[] };

    const added = accounts.filter((a) => !watchedAccounts.has(a));
    const removed = [...watchedAccounts].filter((a) => !accounts.includes(a));

    for (const a of added) {
      watchedAccounts.add(a);
      log(`[watchlist] + now watching ${a.slice(0, 8)}...`);
      // Lets that user's dashboard flip to "Activo" immediately, without
      // waiting for their first payment.
      void notifyAgentWebhook({ watchedAccount: a, eventType: 'agent_started' });
    }
    for (const a of removed) {
      watchedAccounts.delete(a);
      log(`[watchlist] - stopped watching ${a.slice(0, 8)}...`);
    }

    if (added.length || removed.length) {
      log(`[watchlist] Now watching ${watchedAccounts.size} account(s)`);
    }
  } catch (err) {
    log(`[watchlist] Refresh error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Authorization check — most users on the watchlist may not have authorized the
// agent, and those aren't errors worth reporting to their dashboard.
// ---------------------------------------------------------------------------

async function isServerAuthorizedBy(user: string): Promise<boolean> {
  const health = await fetch(`${AGENT_SERVER_URL}/health`);
  if (!health.ok) throw new Error(`Agent server /health returned ${health.status}`);
  const { serverAddress } = (await health.json()) as { serverAddress: string };

  const tx = new TransactionBuilder(new Account(user, '0'), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(new Contract(CONTRACT_ID).call('get_agent', new Address(user).toScVal()))
    .setTimeout(30)
    .build();
  const sim = await new rpc.Server(RPC_URL).simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) {
    throw new Error('Could not read the user authorization from the contract');
  }
  return scValToNative(sim.result.retval) === serverAddress;
}

// ---------------------------------------------------------------------------
// Ask the agent server to split a payment. It re-checks the payment on the
// network, so this can't be used to record money that never arrived.
// ---------------------------------------------------------------------------

type SplitResult = { txHash: string; vaultBreakdown: Array<{ vaultId: number; balance: string }> };

/** Resolves to null when the contract says this payment was already split. */
async function requestSplit(userPublicKey: string, paymentId: string): Promise<SplitResult | null> {
  const response = await fetch(`${AGENT_SERVER_URL}/split`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${INTERNAL_API_KEY}` },
    body: JSON.stringify({ userPublicKey, paymentId }),
  });
  if (response.status === 409) return null;
  if (!response.ok) {
    throw new Error(`Agent server returned ${response.status}: ${await response.text()}`);
  }
  return response.json() as Promise<SplitResult>;
}

// ---------------------------------------------------------------------------
// Horizon payment stream — global, filtered against the dynamic watchlist
// ---------------------------------------------------------------------------

type HorizonPayment = {
  id: string;
  type: string;
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  amount: string;
  from: string;
  to: string;
  transaction_hash: string;
  paging_token: string;
  created_at: string;
};

function isUsdcPayment(payment: HorizonPayment): boolean {
  return (
    payment.type === 'payment' &&
    payment.asset_type !== 'native' &&
    payment.asset_code === USDC_CODE &&
    payment.asset_issuer === USDC_ISSUER &&
    watchedAccounts.has(payment.to)
  );
}

// Payments being handled or already handled by this process. The stream and
// the catch-up can see the same payment; the contract would reject the second
// split anyway (#8), this just avoids the extra work. Bounded.
const handledPayments = new Set<string>();
const MAX_HANDLED = 5_000;

function claimPayment(id: string): boolean {
  if (handledPayments.has(id)) return false;
  handledPayments.add(id);
  if (handledPayments.size > MAX_HANDLED) {
    handledPayments.delete(handledPayments.values().next().value as string);
  }
  return true;
}

async function handlePayment(p: HorizonPayment) {
  if (!isUsdcPayment(p)) return; // ignore non-USDC, outgoing, or unwatched accounts
  if (!claimPayment(p.id)) return;

  logSection('USDC PAYMENT DETECTED');
  log(`  From:    ${p.from}`);
  log(`  To:      ${p.to}`);
  log(`  Amount:  ${p.amount} USDC`);
  log(`  TxHash:  ${p.transaction_hash}`);

  // Convert USDC amount string (7 decimal places) to stroops without float precision loss
  const [whole, frac = ''] = p.amount.split('.');
  const incomeAmount = Number(
    BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, '0').slice(0, 7))
  );

  try {
    if (!(await isServerAuthorizedBy(p.to))) {
      log('  Recipient has not authorized the agent — skipping');
      return;
    }

    logSection('Requesting split from the agent server');
    const result = await requestSplit(p.to, p.id);
    if (!result) {
      log('  Payment was already split — skipping');
      return;
    }

    logSection('SPLIT EXECUTED SUCCESSFULLY');
    log(`  Contract txHash:  ${result.txHash}`);
    log('  Vault Breakdown:');
    for (const vault of result.vaultBreakdown) {
      const usdcAmount = (Number(vault.balance) / 10_000_000).toFixed(7);
      log(`    Vault ${vault.vaultId}: ${vault.balance} stroops  (${usdcAmount} USDC)`);
    }
    // ── Notify agent-webhook so the dashboard status card updates ────
    // watchedAccount is the actual recipient of this payment (p.to), not
    // a fixed account — agent-webhook resolves it to the right user.
    await notifyAgentWebhook({
      watchedAccount: p.to,
      eventType: 'split_executed',
      amountUsdc: incomeAmount / 10_000_000,
      txHash: result.txHash,
      vaultBreakdown: Object.fromEntries(
        result.vaultBreakdown.map((v) => [`vault_${v.vaultId}`, Number(v.balance) / 10_000_000]),
      ),
    });

    log('');

    // Yield is the user's choice: they deposit from their own account in the
    // app (src/components/YieldPanel.tsx). The agent never moves those funds.
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logSection('SPLIT FAILED');
    log(`  Error: ${message}`);
    log('  (Not retrying to avoid infinite loops)');
    log('');

    await notifyAgentWebhook({
      watchedAccount: p.to,
      eventType: 'agent_error',
      errorMessage: message,
    });
  }
}

// Last payment the stream delivered. Reconnecting from here instead of "now"
// keeps payments that arrive while the connection is down.
let streamCursor = 'now';

function startStream(): void {
  const server = new Horizon.Server(HORIZON_URL);

  log(`[stream] Watching all Stellar Testnet USDC payments from cursor ${streamCursor}, filtered against the live watchlist`);

  let stopped = false;
  const stopStream = server
    .payments()
    .cursor(streamCursor)
    .stream({
      // Errors must not escape: an unhandled rejection would stop the process,
      // which is the agent server too when RUN_MONITOR=true.
      onmessage: (payment: unknown) => {
        const p = payment as HorizonPayment;
        if (p.paging_token) streamCursor = p.paging_token;
        handlePayment(p).catch((err) => {
          log(`[stream] Payment handling failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      },

      onerror: (err: unknown) => {
        if (stopped) return;
        stopped = true;
        log(`[stream] Connection error: ${err instanceof Error ? err.message : String(err)}`);
        log(`[stream] Reconnecting in ${RECONNECT_DELAY_MS / 1000}s from cursor ${streamCursor}...`);
        (stopStream as () => void)();
        setTimeout(startStream, RECONNECT_DELAY_MS);
      },
    });
}

/**
 * Checks each watched account's recent USDC payments, so payments that arrived
 * while the process was down (redeploy, crash) still get split. Runs after the
 * stream starts, so nothing falls between the two.
 */
async function catchUp(): Promise<void> {
  const server = new Horizon.Server(HORIZON_URL);
  const since = Date.now() - CATCH_UP_WINDOW_MS;
  let found = 0;

  for (const account of watchedAccounts) {
    try {
      const page = await server.payments().forAccount(account).order('desc').limit(50).call();
      const recent = (page.records as unknown as HorizonPayment[])
        .filter((p) => Date.parse(p.created_at) >= since)
        .reverse(); // oldest first
      for (const p of recent) {
        if (!isUsdcPayment(p) || handledPayments.has(p.id)) continue;
        found++;
        await handlePayment(p).catch((err) => {
          log(`[catch-up] Payment handling failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } catch (err) {
      log(`[catch-up] Could not read payments for ${account.slice(0, 8)}...: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  log(`[catch-up] Checked the last ${CATCH_UP_WINDOW_MS / 60_000} min: ${found} payment(s) to process`);
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

let started = false;

/**
 * Starts watching payments. `agentServerUrl` overrides AGENT_SERVER_URL, so the
 * server can point an embedded monitor at itself. Throws if config is missing.
 */
export async function startMonitor(options: { agentServerUrl?: string } = {}) {
  if (started) return;
  checkConfig();
  started = true;
  if (options.agentServerUrl) AGENT_SERVER_URL = options.agentServerUrl;

  logSection('PROPULSOR AUTONOMOUS AGENT — STARTING');
  log(`  Agent server:      ${AGENT_SERVER_URL}`);
  log(`  USDC issuer:       ${USDC_ISSUER.slice(0, 8)}...`);
  log(`  Network:           Stellar Testnet`);
  log('');

  await refreshWatchlist();
  log(`  Watching:          ${watchedAccounts.size} account(s) (refreshed every ${WATCHLIST_REFRESH_MS / 1000}s)`);
  log('');
  log('Waiting for incoming USDC payments...');
  log('');

  setInterval(refreshWatchlist, WATCHLIST_REFRESH_MS);
  startStream();
  void catchUp();
}

// Run as its own process (`node dist/monitor.js`)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startMonitor().catch((err) => {
    console.error(`[monitor] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

  process.on('SIGINT', () => {
    log('[monitor] Shutting down...');
    process.exit(0);
  });
}
