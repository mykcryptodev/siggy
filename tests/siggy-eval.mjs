// Read-only replay: needs Siggy DB and Surplus; no bot imports or sends.
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { explain } from '../dist/src/notifier/explain.js';
const sql = postgres(process.env.DATABASE_URL, { transform: postgres.camel });
const [tx] =
  await sql`select * from safe_transactions where chain_id=8453 and safe_tx_hash=${process.env.EVAL_SAFE_TX_HASH}`;
await sql.end();
assert.ok(tx?.calldata);
for (const status of ['pending', 'executed']) {
  const result = await explain({ ...tx, status });
  console.log(status, result);
  assert.ok(result);
  for (const re of [
    /without|no (new|further)/i,
    /Aerodrome position #9900427/,
    /0xf05f…7381/i,
    /future deposits/,
    /WETH/,
    /cbBTC/,
    /one of 3 signers/,
    /Only the Safe/,
    /2026-12-26 16:51 UTC/,
    /2 signatures/,
    /Access does not expire/,
    /Withdraw separately/,
    status === 'pending' ? /If executed/ : /Executed/,
  ])
    assert.match(result, re);
  assert.doesNotMatch(result, /within minutes|delegatecall|multiSend|target width/i);
}
