import { bot } from './bot/index.js';
import { runPoll } from './poller/index.js';

/**
 * Self-hosted entry point: one long-running process that receives Telegram
 * updates by long polling and checks monitored Safes every 60 seconds.
 *
 * Do not run this alongside the Vercel webhook/cron: starting long polling
 * removes the bot's Telegram webhook.
 */
const POLL_INTERVAL_MS = 60_000;

let stopping = false;
let timer: NodeJS.Timeout | undefined;
let currentPoll: Promise<void> = Promise.resolve();

async function pollOnce(): Promise<void> {
  const startTime = Date.now();
  try {
    const { results, totalNotifications } = await runPoll();
    const errors = results.filter((r) => r.error);
    console.log(
      `[poll] Completed in ${Date.now() - startTime}ms — ` +
      `${results.length} Safes processed, ` +
      `${totalNotifications} notifications sent, ` +
      `${errors.length} errors`,
    );
    for (const e of errors) {
      console.error(`[poll] Error for ${e.safeAddress} (chain ${e.chainId}): ${e.error}`);
    }
  } catch (err) {
    console.error('[poll] Fatal error:', err);
  }
}

// Schedule the next poll only after the current one finishes, so polls never overlap.
function pollLoop(): void {
  const startTime = Date.now();
  currentPoll = pollOnce().then(() => {
    if (stopping) return;
    timer = setTimeout(pollLoop, Math.max(0, POLL_INTERVAL_MS - (Date.now() - startTime)));
  });
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`[server] ${signal} received, stopping`);
  clearTimeout(timer);
  await Promise.allSettled([bot.stop(), currentPoll]);
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

bot
  .start({
    onStart: (me) => {
      console.log(`[server] @${me.username} is listening via long polling`);
      pollLoop();
    },
  })
  .catch((err) => {
    console.error('[server] Telegram long polling failed:', err);
    process.exit(1);
  });
