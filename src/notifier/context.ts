import { createHash } from 'node:crypto';
import { createPublicClient, formatEther, formatUnits, http, parseAbi, type Address } from 'viem';
import { getChain } from '../chains.js';

const abi = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
  'function POOL() view returns (address)',
  'function positions(uint256) view returns (uint96,address,address,address,int24,int24,int24,uint128,uint256,uint256,uint128,uint128)',
  'function slot0() view returns (uint160,int24,uint16,uint16,uint16,bool)',
  'function SAFE() view returns (address)',
  'function NPM() view returns (address)',
  'function GAUGE() view returns (address)',
  'function TOKEN0() view returns (address)',
  'function TOKEN1() view returns (address)',
  'function FEED0() view returns (address)',
  'function FEED1() view returns (address)',
]);
type Action = { to: string; functionName?: string; args?: readonly unknown[]; operation?: number };
const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

// Only apply reviewed semantics to this source revision, not lookalike method names.
const aeroSource = 'a944e0c5d005fff50aaaa65436cb83590416bc3845a9be576276ed82682e65db';
export async function moduleContext(chain: number, safe: string, actions: Action[]) {
  const enable = actions.find(
    (a) => same(a.to, safe) && a.functionName === 'enableModule' && !a.operation,
  );
  const address = enable?.args?.[0] as Address;
  if (!address || !/^0x[a-f0-9]{40}$/i.test(address)) return;
  const client = createPublicClient({
    transport: http(getChain(chain).rpcUrl, { timeout: 3500, retryCount: 0, batch: true }),
  });
  const wallet = safe as Address;
  const [meta, owners, threshold] = await Promise.all([
    fetch(
      'https://sourcify.dev/server/v2/contract/' +
        chain +
        '/' +
        address.toLowerCase() +
        '?fields=compilation,sources,deployment',
      { signal: AbortSignal.timeout(4000) },
    ).then(async (r) => (r.ok ? ((await r.json()) as any) : null)),
    client.readContract({ address: wallet, abi, functionName: 'getOwners' }),
    client.readContract({ address: wallet, abi, functionName: 'getThreshold' }),
  ]);
  const keeper = actions.find(
    (a) => same(a.to, address) && a.functionName === 'setKeeper' && a.args?.[1] === true,
  )?.args?.[0];
  const base = {
    module: address,
    name: meta?.compilation?.name,
    ownerCount: owners.length,
    threshold,
    keeper,
    keeperIsOwner: keeper ? owners.some((o) => same(o, keeper)) : undefined,
  };
  const src = meta?.sources?.['src/AeroRebalancer.sol']?.content;
  if (
    chain !== 8453 ||
    !src ||
    meta.compilation.fullyQualifiedName !== 'src/AeroRebalancer.sol:AeroRebalancer' ||
    createHash('sha256').update(src).digest('hex') !== aeroSource
  )
    return base;
  const [bound, npm, gauge, t0, t1, f0, f1, pool] = await Promise.all(
    (['SAFE', 'NPM', 'GAUGE', 'TOKEN0', 'TOKEN1', 'FEED0', 'FEED1', 'POOL'] as const).map(
      (functionName) => client.readContract({ address, abi, functionName }),
    ),
  );
  if (!same(bound, safe) || !same(npm, '0x4857db576ee0e45f10525ec59527bfd10beec60b')) return base;
  const deployment = await client
    .getBlock({ blockNumber: BigInt(meta.deployment.blockNumber) })
    .catch(() => null);
  const all = actions.find((a) => same(a.to, address) && a.functionName === 'setUseAllBalances')
    ?.args?.[0];
  const deposit = actions.find((a) => same(a.to, gauge) && a.functionName === 'deposit');
  const context = {
    ...base,
    protocol: 'Aerodrome liquidity rebalancer',
    deployedUTC: deployment ? new Date(Number(deployment.timestamp) * 1000).toISOString() : undefined,
    stakedPositionId: deposit?.args?.[0],
    useAllPoolBalances: all,
    rules:
      'Safe or allowed keeper may trigger automated repositioning subject to market and safety checks. Redeploy request temporarily permits in-range repositioning; after expiry confirmed range exit required. Expiry does not revoke module. Only Safe changes settings or pauses. Removing module stops its access but does not withdraw staked position. All balances mode includes future deposits of both pool tokens, not unrelated assets.',
  };
  if (
    !same(t0, '0x4200000000000000000000000000000000000006') ||
    !same(t1, '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf')
  )
    return context;
  const balance = (token: Address) =>
    client.readContract({ address: token, abi, functionName: 'balanceOf', args: [wallet] });
  const price = async (feed: Address, asset: string) => {
    const [round, dec, name] = await Promise.all([
      client.readContract({ address: feed, abi, functionName: 'latestRoundData' }),
      client.readContract({ address: feed, abi, functionName: 'decimals' }),
      client.readContract({ address: feed, abi, functionName: 'description' }),
    ]);
    if (
      name.replaceAll(' ', '') !== asset + '/USD' ||
      round[1] <= 0n ||
      Math.abs(Date.now() / 1000 - Number(round[3])) > 7200
    )
      return;
    return Number(formatUnits(round[1], dec));
  };
  const [w, b, eth, aero, p, q] = await Promise.all([
    balance(t0),
    balance(t1),
    client.getBalance({ address: wallet }),
    balance('0x940181a94a35a4569e4529a3cdfb74e38fd98631'),
    price(f0, 'ETH').catch(() => undefined),
    price(f1, 'BTC').catch(() => undefined),
  ]);
  const WETH = Number(formatEther(w)),
    cbBTC = Number(formatUnits(b, 8));
  let positionUSD: number | undefined;
  if (deposit && p && q) {
    try {
      const [pos, slot] = await Promise.all([
        client.readContract({
          address: npm,
          abi,
          functionName: 'positions',
          args: [deposit.args?.[0] as bigint],
        }),
        client.readContract({ address: pool, abi, functionName: 'slot0' }),
      ]);
      // Concentrated liquidity principal only; no accrued fees. Floating point for display only.
      const lo = 1.0001 ** (pos[5] / 2),
        hi = 1.0001 ** (pos[6] / 2);
      const x = Math.max(lo, Math.min(hi, Number(slot[0]) / 2 ** 96));
      if (same(pos[2], t0) && same(pos[3], t1) && pos[7] > 0n)
        positionUSD = Number(pos[7]) * (((1 / x - 1 / hi) * p) / 1e18 + ((x - lo) * q) / 1e8);
    } catch {
      /* withdrawn or unavailable */
    }
  }
  const expiry = actions[7]?.args?.[0];
  const setup =
    actions.length === 8 &&
    actions.every((a) => !a.operation) &&
    actions.map((a) => a.functionName).join(',') ===
      'approve,deposit,enableModule,setKeeper,setTargetWidth,setUseAllBalances,setCurrentTokenId,requestRedeploy' &&
    same(actions[0].to, npm) &&
    same(actions[0].args?.[0], gauge) &&
    deposit === actions[1] &&
    actions.slice(3).every((a) => same(a.to, address)) &&
    all === true &&
    keeper &&
    typeof expiry === 'bigint' &&
    actions[0].args?.[1] === deposit.args?.[0] &&
    deposit.args?.[0] === actions[6].args?.[0];
  return {
    ...context,
    setup: !!setup,
    positionUSD,
    expiry,
    currentPoolTokenBalancesNotTransfers: {
      WETH,
      cbBTC,
      approxUSDusingETHBTC: p && q ? Math.round(WETH * p + cbBTC * q) : undefined,
    },
    outsidePool: { nativeETH: Number(formatEther(eth)), AERO: Number(formatEther(aero)) },
  };
}

const short = (a: unknown) => String(a).slice(0, 6) + '…' + String(a).slice(-4);
const amount = (v: number) =>
  Number(v.toPrecision(3)).toLocaleString('en-US', { maximumSignificantDigits: 3 });
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

export function setupText(m: Awaited<ReturnType<typeof moduleContext>>, pending: boolean) {
  if (!m || !('setup' in m) || !m.setup || typeof m.expiry !== 'bigint' || m.expiry > 8640000000000n)
    return;
  const { WETH, cbBTC, approxUSDusingETHBTC: usd } = m.currentPoolTokenBalancesNotTransfers;
  const { nativeETH, AERO } = m.outsidePool;
  const value = m.positionUSD ? ' (~$' + amount(m.positionUSD) + ')' : '';
  const lines = [
    pending ? 'If executed' : 'Executed',
    '• ' +
      (pending ? 'Stake' : 'Staked') +
      ' Aerodrome position #' +
      m.stakedPositionId +
      value +
      ' and ' +
      (pending ? 'enable' : 'enabled') +
      ' module ' +
      short(m.module) +
      '.',
    'What can happen next',
    '• Rebalancing can use the Safe’s available WETH and cbBTC, including future deposits.',
    '• Current wallet balances: ' +
      amount(WETH) +
      ' WETH + ' +
      amount(cbBTC) +
      ' cbBTC' +
      (usd ? ' (~$' + usd.toLocaleString('en-US') + ')' : '') +
      '. Not a transfer amount.',
    '• Outside this strategy: ' +
      amount(nativeETH) +
      ' native ETH' +
      (AERO ? ' and ' + amount(AERO) + ' AERO' : '') +
      '.',
    'Who controls it',
    '• The Safe or ' +
      short(m.keeper) +
      (m.keeperIsOwner ? ' (one of ' + m.ownerCount + ' signers)' : ' (not a signer)') +
      ' can trigger a rebalance if safety checks pass.',
    '• Only the Safe can change settings or pause it.',
    'Worth checking',
    ...(m.deployedUTC ? ['• Module deployed ' + m.deployedUTC.slice(0, 10) + '.'] : []),
    '• Until ' +
      utc(Number(m.expiry) * 1000) +
      ', the position can move even inside its price range. After that it needs a confirmed range exit. Access does not expire.',
    'To stop: pause or remove the module (' +
      m.threshold +
      ' signatures). Withdraw separately to exit Aerodrome.',
  ];
  return lines.map((s, i) => (i && !s.startsWith('•') ? '\n' + s : s)).join('\n');
}
