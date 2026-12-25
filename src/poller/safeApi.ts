import { z } from 'zod';

/**
 * Client for the Safe Queue Service (pending transactions and signatures).
 *
 * Every request, including a rejected one, counts against a 30-day quota
 * shared by the whole account (or by IP without a key). So requests are
 * batched across Safes, spaced out, and paced by the quota headers.
 * Docs: https://docs.safe.global/core-api/api-authentication
 */
const BASE_URL = 'https://api.safe.global/queue/api/v1';
const FETCH_TIMEOUT_MS = 15_000;
const MIN_REQUEST_GAP_MS = 1_100;
const MIN_QUEUE_INTERVAL_MS = 60_000;
const MAX_QUEUE_INTERVAL_MS = 60 * 60_000;
const SAFES_PER_REQUEST = 100;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;

const QueueTxSchema = z.object({
  safeTxHash: z.string(),
  chainId: z.coerce.number(),
  safe: z.string(),
  nonce: z.coerce.number(),
  to: z.string(),
  value: z.coerce.string(),
  data: z.string().nullable(),
  created: z.string(),
  confirmations: z.array(z.object({ owner: z.string() }).passthrough()),
}).passthrough();

export type QueueTx = z.infer<typeof QueueTxSchema>;

const QueuePageSchema = z.object({
  next: z.string().nullable(),
  results: z.array(QueueTxSchema),
}).passthrough();

export class SafeApiError extends Error {}

let lastRequestAt = 0;
let blockedUntil = 0;
let nextQueueAt = 0;
let quota: { remaining: number; resetSeconds: number } | null = null;
let chain: Promise<unknown> = Promise.resolve();

/** Run requests one at a time so concurrent callers cannot exceed the per-second limit. */
function request(path: string): Promise<unknown | null> {
  const run = chain.then(() => doRequest(path));
  chain = run.catch(() => undefined);
  return run;
}

async function doRequest(path: string): Promise<unknown | null> {
  if (Date.now() < blockedUntil) {
    throw new SafeApiError(`Safe API paused until ${new Date(blockedUntil).toISOString()}`);
  }
  const wait = lastRequestAt + MIN_REQUEST_GAP_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));

  const headers: Record<string, string> = { Accept: 'application/json' };
  const apiKey = process.env.SAFE_API_KEY;
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } finally {
    lastRequestAt = Date.now();
  }

  const remaining = Number(response.headers.get('x-ratelimit-remaining') ?? NaN);
  const resetSeconds = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
  if (Number.isFinite(remaining) && Number.isFinite(resetSeconds)) {
    quota = { remaining, resetSeconds };
  }

  if (response.status === 404) return null;
  if (response.status === 429) {
    // Never retry in a loop: rejected requests also use up quota.
    const pauseMs = quota && quota.remaining <= 0 ? quota.resetSeconds * 1000 : MIN_QUEUE_INTERVAL_MS;
    blockedUntil = Date.now() + pauseMs;
    throw new SafeApiError(`Safe API rate limit hit, pausing for ${Math.round(pauseMs / 1000)}s`);
  }
  if (!response.ok) throw new SafeApiError(`Safe API returned ${response.status}`);
  return response.json();
}

/** Spread the remaining quota evenly over the time left, keeping 10% spare. */
export function queueIntervalMs(q: { remaining: number; resetSeconds: number } | null): number {
  if (!q) return MIN_QUEUE_INTERVAL_MS;
  const usable = Math.max(1, q.remaining * 0.9);
  const interval = (q.resetSeconds * 1000) / usable;
  return Math.min(MAX_QUEUE_INTERVAL_MS, Math.max(MIN_QUEUE_INTERVAL_MS, interval));
}

/**
 * Fetch pending transactions for all Safes.
 * Returns null when it is not time for the next request yet.
 */
export async function fetchQueueIfDue(
  safes: Array<{ safeAddress: string; chainId: number }>,
): Promise<QueueTx[] | null> {
  // Small tolerance so a 60s interval is not skipped by timer jitter.
  if (safes.length === 0 || Date.now() < nextQueueAt - 5_000) return null;

  const startedAt = Date.now();
  let requests = 0;
  const txs: QueueTx[] = [];
  try {
    for (let i = 0; i < safes.length; i += SAFES_PER_REQUEST) {
      const query = safes
        .slice(i, i + SAFES_PER_REQUEST)
        .map((s) => `safes=${s.safeAddress}:${s.chainId}`)
        .join('&');
      for (let page = 0; page < MAX_PAGES; page++) {
        requests++;
        const body = await request(
          `/multisig-transactions/queue?${query}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
        );
        const parsed = QueuePageSchema.safeParse(body);
        if (!parsed.success) {
          throw new SafeApiError(`Unexpected Safe API response: ${parsed.error.issues[0]?.message}`);
        }
        txs.push(...parsed.data.results);
        if (!parsed.data.next) break;
      }
    }
  } finally {
    nextQueueAt = startedAt + queueIntervalMs(quota) * Math.max(1, requests);
  }
  console.log(
    `[safe-api] ${txs.length} pending, quota left ${quota?.remaining ?? '?'}, ` +
    `next check in ${Math.round((nextQueueAt - Date.now()) / 1000)}s`,
  );
  return txs;
}

/** Look up one transaction, for executions that Siggy never saw in the queue. */
export async function fetchTxByHash(safeTxHash: string): Promise<QueueTx | null> {
  const body = await request(`/multisig-transactions/${safeTxHash}`);
  if (body === null) return null;
  const parsed = QueueTxSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}
