import { fetchQueueIfDue, fetchTxByHash, type QueueTx } from './safeApi.js';
import { fetchExecutions, getThreshold, type ExecutionEvent } from './onchain.js';
import { decodeTx } from '../decoder/index.js';
import {
  getAllDistinctMonitoredSafes,
  getChainCursor,
  getSafeTransaction,
  getSharedSafes,
  getWatchersForSafe,
  recordNotificationSent,
  setChainCursor,
  upsertSafeTransaction,
  wasNotificationSent,
} from '../db/queries.js';
import { explain } from '../notifier/explain.js';
import { sendNotification } from '../notifier/index.js';
import type { DecodedSummaryJson, NotificationType, safeTransactions } from '../db/schema.js';

type SafeTx = typeof safeTransactions.$inferSelect;

export interface PollResult {
  safesWatched: number;
  notificationsSent: number;
  errors: string[];
}

/**
 * One poll cycle:
 *  1. Read executions (multisig and module) from each chain's RPC. No Safe API quota.
 *  2. Read pending transactions for all Safes from the Safe API, when the quota allows.
 */
export async function runPoll(): Promise<PollResult> {
  const safes = await getAllDistinctMonitoredSafes();
  const result: PollResult = { safesWatched: safes.length, notificationsSent: 0, errors: [] };

  for (const chainId of new Set(safes.map((s) => s.chainId))) {
    try {
      const addresses = safes.filter((s) => s.chainId === chainId).map((s) => s.safeAddress);
      const { events, cursor } = await fetchExecutions(addresses, chainId, await getChainCursor(chainId));
      for (const event of events) result.notificationsSent += await handleExecution(event, chainId);
      // Saved only after every event is handled, so a failure is retried next time.
      await setChainCursor(chainId, cursor);
    } catch (err) {
      result.errors.push(`executions on chain ${chainId}: ${errorText(err)}`);
    }
  }

  try {
    const thresholds = new Map<string, number>();
    for (const tx of (await fetchQueueIfDue(safes)) ?? []) {
      try {
        const key = `${tx.chainId}:${tx.safe.toLowerCase()}`;
        const threshold = thresholds.get(key) ?? (await getThreshold(tx.safe, tx.chainId));
        thresholds.set(key, threshold);
        result.notificationsSent += await handlePending(tx, threshold);
      } catch (err) {
        result.errors.push(`pending ${tx.safeTxHash}: ${errorText(err)}`);
      }
    }
  } catch (err) {
    result.errors.push(`queue: ${errorText(err)}`);
  }
  return result;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message.split('\n')[0]! : 'Unknown error';
}

async function safeDecode(
  tx: { to: string; value: string; data: string | null },
  chainId: number,
): Promise<DecodedSummaryJson | null> {
  try {
    return await decodeTx({ ...tx, chainId });
  } catch (err) {
    console.error('[poller] Decode error:', err);
    return null;
  }
}

async function handlePending(tx: QueueTx, threshold: number): Promise<number> {
  const existing = await getSafeTransaction(tx.safeTxHash, tx.chainId);
  const decoded = existing?.decodedSummary ?? (await safeDecode(tx, tx.chainId));
  const dbTx = await upsertSafeTransaction({
    safeAddress: tx.safe,
    chainId: tx.chainId,
    safeTxHash: tx.safeTxHash,
    nonce: tx.nonce,
    status: 'pending',
    txType: decoded?.type ?? null,
    toAddress: tx.to,
    valueWei: tx.value,
    calldata: tx.data,
    decodedSummary: decoded,
    onChainHash: null,
    confirmationCount: tx.confirmations.length,
    requiredConfirmations: threshold,
    rawPayload: tx,
  });
  if (dbTx.status !== 'pending') return 0; // executed, or in the queue before Siggy was added

  const since = new Date(tx.created);
  const isReady = tx.confirmations.length >= threshold;
  const { sent, justSentTo } = await notify(dbTx, 'pending', since);
  if (!isReady) return sent;
  // The "proposed" message already says "Ready to execute" when it is.
  const ready = await notify(dbTx, 'ready', since, justSentTo);
  return sent + ready.sent;
}

async function handleExecution(event: ExecutionEvent, chainId: number): Promise<number> {
  const status = event.success ? 'executed' : 'cancelled';
  const base = { safeAddress: event.safeAddress, chainId, status, onChainHash: event.txHash } as const;
  let dbTx: SafeTx;

  if (event.kind === 'module') {
    const summaries: string[] = [];
    for (const call of event.calls.slice(0, 5)) {
      const decoded = await safeDecode(call, chainId);
      if (decoded) summaries.push(decoded.summary);
    }
    if (event.calls.length > 5) summaries.push(`…and ${event.calls.length - 5} more calls`);
    dbTx = await upsertSafeTransaction({
      ...base,
      safeTxHash: `module:${event.txHash}:${event.safeAddress}`,
      nonce: null,
      txType: 'contract_call',
      toAddress: event.calls[0]?.to ?? null,
      valueWei: null,
      calldata: null,
      decodedSummary: {
        type: 'contract_call',
        summary: summaries.join('\n') || 'Details not available',
        confidence: 'medium',
      },
      confirmationCount: 0,
      requiredConfirmations: null,
      rawPayload: { calls: event.calls, module: event.calls[0]?.module ?? null },
    });
  } else {
    const safeTxHash = event.safeTxHash!;
    const existing = await getSafeTransaction(safeTxHash, chainId);
    let details: QueueTx | null = null;
    if (!existing?.toAddress) {
      try {
        details = await fetchTxByHash(safeTxHash);
      } catch (err) {
        // The alert matters more than its details, so send it without them.
        console.error(`[poller] No details for ${safeTxHash}: ${errorText(err)}`);
      }
    }
    const decoded = existing?.decodedSummary ?? (details && (await safeDecode(details, chainId)));
    dbTx = await upsertSafeTransaction({
      ...base,
      safeTxHash,
      nonce: existing?.nonce ?? details?.nonce ?? null,
      txType: decoded?.type ?? null,
      toAddress: existing?.toAddress ?? details?.to ?? null,
      valueWei: existing?.valueWei ?? details?.value ?? null,
      calldata: existing?.calldata ?? details?.data ?? null,
      decodedSummary: decoded ?? null,
      confirmationCount: existing?.confirmationCount || details?.confirmations.length || 0,
      requiredConfirmations: existing?.requiredConfirmations ?? null,
      rawPayload: details ?? (existing?.rawPayload as Record<string, unknown> | undefined) ?? {},
    });
  }
  return (await notify(dbTx, status, event.executedAt)).sent;
}

/** Notify every chat that was already watching this Safe at `since`, once per type. */
async function notify(
  dbTx: SafeTx,
  notificationType: NotificationType,
  since: Date,
  alreadyCovered: Set<number> = new Set(),
): Promise<{ sent: number; justSentTo: Set<number> }> {
  let explanation: string | null | undefined;
  const justSentTo = new Set<number>();
  const watchers = await getWatchersForSafe(dbTx.safeAddress, dbTx.chainId);
  for (const { community, watchingSince } of watchers) {
    if (since < watchingSince) continue;
    if (await wasNotificationSent(dbTx.id, community.id, notificationType)) continue;
    let telegramMessageId: number | null = null;
    if (!alreadyCovered.has(community.id)) {
      if (explanation === undefined && (notificationType === 'pending' || notificationType === 'executed')) {
        // One text goes to every chat, so only mention other Safes that all of them already watch.
        const siblings = await getSharedSafes(watchers.map((w) => w.community.id), dbTx.chainId);
        explanation = await explain(dbTx, { siblings });
      }
      telegramMessageId = await sendNotification({
        community,
        safeTx: dbTx,
        explanation: explanation ?? null,
        notificationType,
        safeAddress: dbTx.safeAddress,
        chainId: dbTx.chainId,
      });
      justSentTo.add(community.id);
    }
    await recordNotificationSent({
      safeTxId: dbTx.id,
      communityId: community.id,
      notificationType,
      telegramMessageId,
    });
  }
  return { sent: justSentTo.size, justSentTo };
}
