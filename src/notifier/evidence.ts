// Gathers the same facts for any transaction. Nothing here may be specific to one contract or protocol.
import {
  createPublicClient, decodeFunctionData, decodeEventLog, formatUnits, getAddress, http, parseAbi,
  type Abi, type Address, type Hex,
} from 'viem';
import { getChain } from '../chains.js';

export type Call = { to: string; value: string; data: string; operation?: number; module?: string };

const common = parseAbi([
  'function enableModule(address module)',
  'function disableModule(address prevModule,address module)',
  'function addOwnerWithThreshold(address owner,uint256 threshold)',
  'function removeOwner(address prevOwner,address owner,uint256 threshold)',
  'function swapOwner(address prevOwner,address oldOwner,address newOwner)',
  'function changeThreshold(uint256 threshold)',
  'function setGuard(address guard)',
  'function transfer(address recipient,uint256 amount)',
  'function approve(address spender,uint256 amountOrTokenId)',
  'function deposit(uint256 amountOrTokenId)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
]);
const nftEvents = parseAbi([
  'event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)',
  'event Approval(address indexed owner,address indexed spender,uint256 indexed tokenId)',
]);
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const isAddress = (a: unknown): a is Address => typeof a === 'string' && /^0x[0-9a-f]{40}$/i.test(a);
const lower = (a: string) => a.toLowerCase();

export function unpack(call: Call): Call[] {
  if (!call.data.startsWith('0x8d80ff0a')) return [call];
  const length = Number(BigInt('0x' + call.data.slice(74, 138))) * 2;
  let bytes = call.data.slice(138, 138 + length);
  const calls: Call[] = [];
  while (bytes.length) {
    const end = 170 + Number(BigInt('0x' + bytes.slice(106, 170))) * 2;
    if (end > bytes.length || calls.length >= 32) throw Error('Invalid or oversized batch');
    calls.push({
      operation: parseInt(bytes.slice(0, 2), 16),
      to: '0x' + bytes.slice(2, 42),
      value: BigInt('0x' + bytes.slice(42, 106)).toString(),
      data: '0x' + bytes.slice(170, end),
    });
    bytes = bytes.slice(end);
  }
  return calls;
}

async function json(url: string): Promise<any> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Verified name, ABI, source and deployment block from Sourcify, following one proxy hop. */
async function contract(chain: number, address: string) {
  const url = (a: string) =>
    `https://sourcify.dev/server/v2/contract/${chain}/${a}?fields=abi,compilation,sources,deployment,proxyResolution`;
  const meta = await json(url(address));
  if (!meta) return null;
  const target = meta.proxyResolution?.isProxy ? meta.proxyResolution.implementations?.[0]?.address : null;
  const impl = target ? await json(url(target)) : null;
  const used = impl ?? meta;
  const path = used.compilation?.fullyQualifiedName?.split(':')[0];
  return {
    name: used.compilation?.name as string | undefined,
    proxy: !!target,
    abi: [...((used.abi ?? []) as Abi), ...(impl ? ((meta.abi ?? []) as Abi) : [])] as Abi,
    source: (used.sources?.[path]?.content ?? '') as string,
    deployBlock: meta.deployment?.blockNumber as string | undefined,
  };
}

/** Drop comments and imports so more of the real logic fits. */
function compact(source: string, budget: number) {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*(\/\/.*|import .*|pragma .*|event .*|error .*)$/gm, '')
    .replace(/\n{2,}/g, '\n');
  return code.length > budget ? code.slice(0, budget) + '\n[TRUNCATED]' : code;
}

export async function gather(input: {
  chainId: number; safe: string; calls: Call[]; outerOperation?: number; block?: bigint;
}) {
  const { chainId, block } = input;
  const rpcUrl = getChain(chainId).rpcUrl;
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 8000, retryCount: 1 }) });
  const safe = getAddress(input.safe);
  const at = block ? { blockNumber: block } : {};
  const read = async (address: string, functionName: string, args: unknown[] = [], abi: Abi = common) => {
    try {
      return await client.readContract({ address: address as Address, abi, functionName, args, ...at });
    } catch {
      return undefined;
    }
  };

  const [owners, threshold] = await Promise.all([read(safe, 'getOwners'), read(safe, 'getThreshold')]);
  const calls = input.calls.slice(0, 32);
  const targets = [...new Set(calls.map((c) => lower(c.to)))].slice(0, 8);
  const metas = new Map(await Promise.all(targets.map(async (a) => [a, await contract(chainId, a)] as const)));

  const addresses = new Set<string>(targets);
  const actions = calls.map((call, i) => {
    const meta = metas.get(lower(call.to));
    const base = { step: i + 1, to: getAddress(call.to), nativeValueWei: call.value, delegatecall: call.operation === 1 };
    if (call.data.length < 10) return { ...base, plainTransfer: true };
    for (const abi of [meta?.abi, common]) {
      if (!abi) continue;
      try {
        const d = decodeFunctionData({ abi, data: call.data as Hex });
        const fn: any = abi.find((f: any) => f.type === 'function' && f.name === d.functionName && f.inputs.length === (d.args?.length ?? 0));
        const args = Object.fromEntries((d.args ?? []).map((a, j) => {
          const name = fn?.inputs[j]?.name || `arg${j}`;
          if (isAddress(a)) addresses.add(lower(a));
          if (typeof a === 'bigint' && a > 1600000000n && a < 2200000000n && /time|deadline|expir|until|valid/i.test(name))
            return [name, new Date(Number(a) * 1000).toISOString()];
          return [name, a];
        }));
        return { ...base, function: d.functionName, args, abi: abi === common ? 'guessed from selector' : 'verified' };
      } catch {
        /* try next ABI */
      }
    }
    return { ...base, unknownSelector: call.data.slice(0, 10) };
  });

  // Modules being enabled, or addresses otherwise handed power, deserve their own source.
  for (const a of actions as any[]) {
    for (const key of ['module', 'guard']) {
      const address = a.args?.[key];
      if (isAddress(address) && !metas.has(lower(address))) metas.set(lower(address), await contract(chainId, lower(address)));
    }
  }

  // Current values of every no-argument getter on the contracts involved.
  const contracts = await Promise.all([...metas].map(async ([address, meta]) => {
    if (!meta) {
      const code = await client.getCode({ address: address as Address }).catch(() => undefined);
      return { address: getAddress(address), verified: false, isContract: !!code };
    }
    const getters = (meta.abi as any[]).filter((f) => f.type === 'function' && !f.inputs.length && ['view', 'pure'].includes(f.stateMutability)).slice(0, 40);
    const state: Record<string, unknown> = {};
    await Promise.all(getters.map(async (f) => {
      const v = await read(address, f.name, [], meta.abi);
      if (v !== undefined && f.name !== 'DOMAIN_SEPARATOR') state[f.name] = v;
      if (isAddress(v)) addresses.add(lower(v));
    }));
    const deployed = meta.deployBlock
      ? await client.getBlock({ blockNumber: BigInt(meta.deployBlock) }).then((b) => new Date(Number(b.timestamp) * 1000).toISOString()).catch(() => undefined)
      : undefined;
    return { address: getAddress(address), verified: true, name: meta.name, proxy: meta.proxy, deployed, currentState: state };
  }));

  // Simulate the Safe making each call in order. Delegatecalls run code as the Safe and cannot be replayed this way.
  let simulation: any = { available: false, reason: 'delegatecall or unsupported' };
  if (calls.every((c) => c.operation !== 1)) {
    try {
      const res: any = await client.request({
        method: 'eth_simulateV1' as any,
        params: [{ traceTransfers: true, blockStateCalls: [{ calls: calls.map((c) => ({
          from: safe, to: c.to, data: c.data, value: '0x' + BigInt(c.value).toString(16),
        })) }] }, block ? '0x' + block.toString(16) : 'latest'] as any,
      });
      const results = res[0].calls;
      simulation = {
        available: true,
        allSucceed: results.every((r: any) => r.status === '0x1'),
        failedSteps: results.flatMap((r: any, i: number) => (r.status === '0x1' ? [] : [{ step: i + 1, error: r.error?.message }])),
        logs: results.flatMap((r: any) => r.logs ?? []),
      };
    } catch (err) {
      simulation = { available: false, reason: 'simulation request failed' };
    }
  }

  // Token metadata and prices for anything that behaves like a token.
  for (const log of simulation.logs ?? []) addresses.add(lower(log.address));
  const tokens = new Map<string, { symbol: string; decimals?: number; usd?: number }>();
  await Promise.all([...addresses].slice(0, 30).map(async (a) => {
    if (a === NATIVE) return;
    const symbol = await read(a, 'symbol');
    if (typeof symbol !== 'string') return;
    const decimals = await read(a, 'decimals');
    tokens.set(a, { symbol: symbol.slice(0, 30), decimals: decimals === undefined ? undefined : Number(decimals) });
  }));
  const slug = ({ 1: 'ethereum', 8453: 'base', 10: 'optimism' } as Record<number, string>)[chainId];
  const ids = [...tokens.keys()].map((a) => `${slug}:${a}`).concat('coingecko:ethereum');
  const prices = (await json('https://coins.llama.fi/prices/current/' + ids.join(',')))?.coins ?? {};
  for (const [a, t] of tokens) t.usd = prices[`${slug}:${getAddress(a)}`]?.price ?? prices[`${slug}:${a}`]?.price;
  const ethUsd: number | undefined = prices['coingecko:ethereum']?.price;

  const money = (token: string, raw: bigint) => {
    const native = token === NATIVE;
    const t = native ? { symbol: 'ETH', decimals: 18, usd: ethUsd } : tokens.get(token);
    if (!t || t.decimals === undefined) return { token: t?.symbol ?? getAddress(token), rawAmountOrNftId: raw.toString() };
    const amount = Number(formatUnits(raw, t.decimals));
    return { token: t.symbol, amount, usd: t.usd ? Number((amount * t.usd).toFixed(2)) : undefined, unlimited: raw > 2n ** 128n || undefined };
  };

  const holdings: unknown[] = [];
  const native = await client.getBalance({ address: safe, ...at }).catch(() => undefined);
  if (native) holdings.push(money(NATIVE, native));
  await Promise.all([...tokens.keys()].map(async (a) => {
    const bal = await read(a, 'balanceOf', [safe]);
    if (typeof bal === 'bigint' && bal > 0n) holdings.push(money(a, bal));
  }));

  if (simulation.available) {
    const moves: unknown[] = [];
    for (const log of simulation.logs) {
      for (const abi of [common, nftEvents]) {
        try {
          const e: any = decodeEventLog({ abi, data: log.data, topics: log.topics });
          const token = lower(log.address);
          const nft = abi === nftEvents;
          const what = nft ? { token: tokens.get(token)?.symbol ?? getAddress(token), nftId: String(e.args.tokenId) } : money(token, e.args.value);
          if (e.eventName === 'Transfer') moves.push({ type: 'transfer', from: e.args.from, to: e.args.to, ...what });
          else moves.push({ type: 'approval', owner: e.args.owner, spender: e.args.spender, ...what });
          break;
        } catch {
          /* other event */
        }
      }
    }
    delete simulation.logs;
    simulation.movements = moves.slice(0, 30);
  }

  let budget = 45000;
  const sources: Record<string, string> = {};
  const wanted = new Set((actions as any[]).flatMap((a) => [a.args?.module, a.args?.guard]).filter(isAddress).map(lower));
  for (const [address, meta] of [...metas].sort((a, b) => Number(wanted.has(b[0])) - Number(wanted.has(a[0])))) {
    if (!meta?.source || budget < 2000 || /^(FiatToken|WETH|ERC20|.*Token$)/.test(meta.name ?? '')) continue;
    const text = compact(meta.source, Math.min(budget, wanted.has(address) ? 30000 : 10000));
    budget -= text.length;
    sources[`${meta.name} ${getAddress(address)}`] = text;
  }

  return JSON.parse(JSON.stringify({
    safe: { address: safe, owners, signaturesRequired: threshold },
    outerDelegatecall: input.outerOperation === 1,
    totalCalls: input.calls.length,
    actions,
    contracts,
    tokenAddresses: Object.fromEntries([...tokens].map(([a, t]) => [getAddress(a), t.symbol])),
    safeHoldingsOfReferencedAssets: holdings,
    simulation,
    now: new Date().toISOString(),
    sources,
  }, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
}
