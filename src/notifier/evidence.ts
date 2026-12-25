// Gathers the same facts for any transaction. Nothing here may be specific to one Safe, token or strategy.
import {
  createPublicClient, decodeAbiParameters, decodeEventLog, decodeFunctionData, encodeFunctionData, formatUnits,
  getAddress, http, parseAbi, parseAbiItem, toFunctionSelector, type Abi, type Address, type Hex,
} from 'viem';
import { getChain } from '../chains.js';

export type Call = { to: string; value: string; data: string; operation?: number; module?: string };
type Log = { address: string; topics: Hex[]; data: Hex };
type Token = { symbol: string; decimals?: number; usd?: number };

const common = parseAbi([
  'function enableModule(address module)',
  'function disableModule(address prevModule,address module)',
  'function addOwnerWithThreshold(address owner,uint256 threshold)',
  'function removeOwner(address prevOwner,address owner,uint256 threshold)',
  'function swapOwner(address prevOwner,address oldOwner,address newOwner)',
  'function changeThreshold(uint256 threshold)',
  'function setGuard(address guard)',
  'function setFallbackHandler(address handler)',
  'function transfer(address recipient,uint256 amount)',
  'function transferFrom(address from,address to,uint256 amountOrTokenId)',
  'function approve(address spender,uint256 amountOrTokenId)',
  'function setApprovalForAll(address operator,bool approved)',
  'function multiSend(bytes transactions)',
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)',
]);
const reads = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function getModulesPaginated(address start,uint256 pageSize) view returns (address[] array,address next)',
]);
const valueEvents = parseAbi([
  'event Transfer(address indexed from,address indexed to,uint256 value)',
  'event Approval(address indexed owner,address indexed spender,uint256 value)',
]);
const nftEvents = parseAbi([
  'event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)',
  'event Approval(address indexed owner,address indexed spender,uint256 indexed tokenId)',
  'event ApprovalForAll(address indexed owner,address indexed operator,bool approved)',
  'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)',
]);
// Safe versions differ in whether these arguments are indexed.
const safeEvents = [
  'AddedOwner(address owner)', 'RemovedOwner(address owner)', 'ChangedThreshold(uint256 threshold)',
  'EnabledModule(address module)', 'DisabledModule(address module)', 'ChangedGuard(address guard)',
  'ChangedModuleGuard(address moduleGuard)', 'ChangedFallbackHandler(address handler)',
].flatMap((e) => [parseAbiItem(`event ${e}`), parseAbiItem(`event ${e.replace(/(address|uint256) /, '$1 indexed ')}`)]) as Abi;

/** keccak256('guard_manager.guard.address'), where every Safe stores its guard. */
const GUARD_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ZERO = '0x0000000000000000000000000000000000000000';
/** Canonical Safe batching contracts. Any other delegatecall runs foreign code as the Safe. */
const MULTISEND = new Set([
  '0x40a2accbd92bca938b02010e17a5b8929b49130d', '0xa238cbeb142c10ef7ad8442c6d1f9e89e07e7761',
  '0x9641d764fc13c8b624c04430c7356c1c7c8102e2', '0x38869bf66a61cf6bdb996a6ae40d5853fd43b526',
  '0x998739bfdaadde7c933b942a68053933098f9eda', '0x8d29be29923b68abfdd21e541b9374737b49cdad',
  '0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b', '0xf220d3b4dfb23c4ade8c88e526c1353abacbc38f',
]);
const lower = (a: string) => a.toLowerCase();
const isAddress = (a: unknown): a is Address => typeof a === 'string' && /^0x[0-9a-f]{40}$/i.test(a);

/** Split a multiSend payload into its calls. Anything else is returned as is. */
export function unpack(call: Call): Call[] {
  if (!call.data.startsWith('0x8d80ff0a')) return [call];
  const length = Number(BigInt('0x' + call.data.slice(74, 138))) * 2;
  let bytes = call.data.slice(138, 138 + length);
  const calls: Call[] = [];
  while (bytes.length) {
    const end = 170 + Number(BigInt('0x' + bytes.slice(106, 170))) * 2;
    if (end > bytes.length || calls.length >= 200) throw Error('Invalid or oversized batch');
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

async function json(url: string, ms = 8000, retry = true): Promise<any> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    if (r.ok) return await r.json();
    if (r.status < 429) return null; // not found is an answer, not a failure
  } catch { /* retry below */ }
  if (!retry) return null;
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return json(url, ms, false);
}

interface Contract { name?: string; implementation?: string; abi: Abi; source: string; deployBlock?: string }

/** Verified name, ABI, source and deployment block from Sourcify, following one proxy hop. */
async function fetchContract(chain: number, address: string): Promise<Contract | null> {
  const url = (a: string) =>
    `https://sourcify.dev/server/v2/contract/${chain}/${a}?fields=abi,compilation,sources,deployment,proxyResolution`;
  const meta = await json(url(address));
  if (!meta) return null;
  const target = meta.proxyResolution?.isProxy ? meta.proxyResolution.implementations?.[0]?.address : null;
  const impl = target ? await json(url(target)) : null;
  const used = impl ?? meta;
  const main = used.compilation?.fullyQualifiedName?.split(':')[0];
  const files = Object.entries((used.sources ?? {}) as Record<string, { content: string }>);
  files.sort(([a], [b]) => Number(b === main) - Number(a === main));
  return {
    name: used.compilation?.name,
    implementation: target ?? undefined,
    abi: [...((used.abi ?? []) as Abi), ...(impl ? ((meta.abi ?? []) as Abi) : [])] as Abi,
    source: files.map(([, f]) => f.content).join('\n'),
    deployBlock: meta.deployment?.blockNumber,
  };
}

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/\n\s*\n+/g, '\n');

/**
 * The called functions, everything they call, the meaning of enums and constants, and the functions that later use
 * what was changed. Long contracts are cut by relevance rather than by position.
 */
export function relevantSource(source: string, entry: string[], budget: number): string {
  const code = stripComments(source);
  const functions = new Map<string, string[]>();
  for (const m of code.matchAll(/\b(?:function|modifier)\s+(\w+)/g)) {
    const open = code.indexOf('{', m.index), semi = code.indexOf(';', m.index);
    if (open < 0 || (semi >= 0 && semi < open)) continue;
    let depth = 0, end = open;
    for (; end < code.length; end++) {
      if (code[end] === '{') depth++;
      else if (code[end] === '}' && --depth === 0) break;
    }
    const body = code.slice(m.index, end + 1);
    const list = functions.get(m[1]!) ?? [];
    if (!list.includes(body)) functions.set(m[1]!, [...list, body]);
  }
  const seen = new Set<string>();
  let out = '';
  const add = (names: string[]) => {
    const queue = [...names];
    while (queue.length) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      for (const body of functions.get(name) ?? []) {
        if (out.length + body.length > budget) { out += `\n[${name} omitted: too long]`; continue; }
        out += '\n' + body;
        for (const w of body.matchAll(/\b(\w+)\b/g)) if (functions.has(w[1]!) && !seen.has(w[1]!)) queue.push(w[1]!);
      }
    }
  };
  add(entry);
  if (!out) return '';
  const words = new Set(out.match(/\b\w+\b/g));
  const meanings = [...code.matchAll(/\benum\s+(\w+)\s*\{[^}]*\}|^[^\n;]*\bconstant\b[^;]*;/gm)]
    .map((m) => m[0].trim()).filter((d, k, all) => all.indexOf(d) === k && (d.match(/\b\w+\b/g) ?? []).some((w) => w.length > 3 && words.has(w) && !/^(enum|public|private|internal|constant|uint\d*|address|bytes\d*)$/.test(w)));
  const written = new Set([...out.matchAll(/(?:^|[;{}]\s*)(\w+)(?:\[[^\]]*\]|\.\w+)*\s*(?:=[^=]|\+=|-=)/g)].map((m) => m[1]!)
    .filter((v) => v.length > 3 && new RegExp(`(?:mapping[^;]*|public|private|internal|immutable)\\s+${v}\\s*[;=]`).test(code)));
  const users = [...functions].filter(([n, b]) => !seen.has(n) && b.some((x) => [...written].some((v) => new RegExp(`\\b${v}\\b`).test(x)))).map(([n]) => n);
  const limit = Math.min(budget, out.length + 14_000);
  let later = '';
  for (const n of users) for (const b of functions.get(n)!) if (out.length + later.length + b.length < limit) later += '\n' + b;
  return [meanings.join('\n').slice(0, 3_000), out.trim(), later && '// Other functions that use the values changed above:' + later].filter(Boolean).join('\n');
}

/** Function names for unverified contracts. Only a hint: different functions can share a selector. */
async function guessAbi(data: string): Promise<Abi | null> {
  const selector = data.slice(0, 10);
  const r = await json(`https://api.4byte.sourcify.dev/signature-database/v1/lookup?function=${selector}&filter=true`, 4000);
  for (const { name } of r?.result?.function?.[selector] ?? []) {
    try {
      const abi = [parseAbiItem(`function ${name}`)] as Abi;
      decodeFunctionData({ abi, data: data as Hex });
      return abi;
    } catch { /* wrong candidate */ }
  }
  return null;
}

export interface Subject {
  chainId: number;
  safe: string;
  to: string | null;
  value: string;
  data: string;
  operation?: number;
  calls?: Call[]; // module transactions: the calls the module made
  txHash?: string | null; // set once executed
  /** Other Safes watched by the same chat, to spot code they already use. */
  siblings?: { address: string; label: string | null }[];
  /** Tests only: read the chain as it was at this block, through this RPC. */
  block?: bigint;
  rpcUrl?: string;
}

export async function gather(input: Subject) {
  const { chainId, block, txHash } = input;
  const client = createPublicClient({ transport: http(input.rpcUrl ?? getChain(chainId).rpcUrl, { timeout: 12_000, retryCount: 4, retryDelay: 400 }) });
  const safe = getAddress(input.safe);
  const at = block ? { blockNumber: block } : {};
  const read = (address: string, functionName: string, args: unknown[] = [], abi: Abi = reads): Promise<any> =>
    client.readContract({ address: address as Address, abi, functionName, args, ...at }).catch(() => undefined);

  const contracts = new Map<string, Promise<Contract | null>>();
  const contract = (a: string) => {
    const key = lower(a);
    if (!contracts.has(key)) contracts.set(key, contracts.size < 32 ? fetchContract(chainId, key) : Promise.resolve(null));
    return contracts.get(key)!;
  };
  const addresses = new Set<string>();

  // ── What is being asked for ────────────────────────────────────────────
  const outer: Call = { to: input.to ?? ZERO, value: input.value, data: input.data, operation: input.operation };
  const isBatch = outer.operation === 1 && MULTISEND.has(lower(outer.to));
  const calls = input.calls ?? (isBatch ? unpack(outer) : [outer]);
  const entryPoints = new Map<string, Set<string>>();

  async function decode(call: Call, depth = 0): Promise<any> {
    const to = lower(call.to);
    addresses.add(to);
    const base: any = { to: getAddress(to), sendsNativeWei: call.value === '0' ? undefined : call.value };
    if (call.operation === 1 && !MULTISEND.has(to)) base.delegatecall = 'runs this contract\'s code as the Safe itself';
    if (call.data.length < 10) return { ...base, action: 'plain native-currency transfer' };
    const meta = await contract(to);
    const candidates: [Abi | null | undefined, string][] = [[meta?.abi, 'verified'], [common, 'standard interface']];
    for (let i = 0; i < 3; i++) {
      const [abi, basis] = candidates[i] ?? [await guessAbi(call.data), 'GUESSED from a public signature list; contract is not verified'];
      if (!abi) continue;
      let d: { functionName: string; args?: readonly unknown[] };
      try { d = decodeFunctionData({ abi, data: call.data as Hex }) as any; } catch { continue; }
      if (!entryPoints.has(to)) entryPoints.set(to, new Set());
      entryPoints.get(to)!.add(d.functionName);
      const fn: any = abi.find((f: any) => f.type === 'function' && f.name === d.functionName && toFunctionSelector(f) === call.data.slice(0, 10))
        ?? abi.find((f: any) => f.name === d.functionName);
      const args: Record<string, unknown> = {};
      const nested: any[] = [];
      for (const [j, a] of (d.args ?? []).entries()) {
        args[fn?.inputs[j]?.name || `argument ${j + 1}`] = a;
        collect(a, addresses);
      }
      if (d.functionName === 'multiSend' && depth < 3) {
        delete args.transactions;
        for (const c of unpack(call).slice(0, 20)) nested.push(await decode(c, depth + 1));
      } else if (d.functionName === 'execTransaction' && depth < 3) {
        const [t, v, data, op] = d.args as [string, bigint, string, number];
        for (const k of Object.keys(args)) delete args[k];
        nested.push(await decode({ to: t, value: v.toString(), data, operation: op }, depth + 1));
      } else if (depth < 3) {
        // Calls wrapped inside other calls: timelocks, governors, routers, multicalls.
        const targets = (d.args ?? []).flat().filter(isAddress);
        const payloads = (d.args ?? []).flat().filter((a): a is string => typeof a === 'string' && a.length >= 10 && (a.length - 10) % 64 === 0 && a.startsWith('0x'));
        for (const [k, data] of payloads.slice(0, 12).entries()) {
          for (const t of [...new Set([targets[k], ...targets, to])].filter(Boolean).slice(0, 5) as string[]) {
            const abis = [(await contract(t))?.abi, common].filter(Boolean) as Abi[];
            if (!abis.some((x) => { try { decodeFunctionData({ abi: x, data: data as Hex }); return true; } catch { return false; } })) continue;
            nested.push(await decode({ to: t, value: '0', data }, depth + 1));
            break;
          }
        }
      }
      return { ...base, function: d.functionName, decodedFrom: basis, args, innerCalls: nested.length ? nested : undefined };
    }
    return { ...base, action: `unknown function ${call.data.slice(0, 10)} on an unverified contract` };
  }
  const actions: any[] = [];
  for (const c of calls.slice(0, 25)) actions.push(await decode(c));

  // ── What it did, or would do ───────────────────────────────────────────
  const readSafe = async (when: { blockNumber?: bigint }) => {
    const get = (functionName: any, args: any = []): Promise<any> => client.readContract({ address: safe, abi: reads, functionName, args, ...when }).catch(() => undefined);
    const [signers, required, modules, guard] = await Promise.all([
      get('getOwners'), get('getThreshold'), get('getModulesPaginated', ['0x0000000000000000000000000000000000000001', 20n]),
      client.getStorageAt({ address: safe, slot: GUARD_SLOT, ...when }).catch(() => undefined),
    ]);
    return {
      signers: signers as Address[] | undefined, signaturesRequired: required as bigint | undefined,
      enabledModules: modules?.[0] as Address[] | undefined,
      guard: guard && BigInt(guard) !== 0n ? getAddress('0x' + guard.slice(-40)) : guard ? 'none' : undefined,
    };
  };
  const safeNow = await readSafe(at);
  let safeBefore: typeof safeNow | undefined;
  const owners = safeNow.signers;
  let logs: Log[] = [];
  let outcome: any;
  let nativeChange: bigint | undefined;
  if (txHash) {
    const receipt = await client.getTransactionReceipt({ hash: txHash as Hex }).catch(() => null);
    outcome = receipt
      ? { source: 'the real onchain receipt', result: receipt.status === 'success' ? 'succeeded' : 'failed' }
      : { source: 'none: receipt unavailable, so say only that it was executed' };
    logs = (receipt?.logs ?? []) as unknown as Log[];
    if (receipt && logs.some((l) => lower(l.address) === lower(safe) && tryEvent(safeEvents, l))) safeBefore = await readSafe({ blockNumber: receipt.blockNumber - 1n });
    if (receipt) {
      const [after, before] = await Promise.all([receipt.blockNumber, receipt.blockNumber - 1n].map((n) =>
        client.getBalance({ address: safe, blockNumber: n }).catch(() => undefined)));
      if (after !== undefined && before !== undefined) nativeChange = after - before;
    }
  } else {
    const sim = await simulate(client, safe, outer, owners?.[0], block);
    outcome = sim.ok
      ? { source: 'simulation of the whole transaction on current chain state', result: 'would succeed' }
      : { source: 'simulation on current chain state', result: 'would fail if executed right now', error: sim.error,
          note: 'An earlier queued transaction, a deadline or missing funds can cause this.' };
    if (sim.unavailable) outcome = { source: 'none: simulation unavailable, so describe the request and do not claim a result' };
    logs = sim.logs;
  }

  for (const l of logs) {
    addresses.add(lower(l.address));
    for (const t of l.topics.slice(1)) if (/^0x0{24}[0-9a-f]{40}$/i.test(t) && !/^0x0{50}/.test(t)) addresses.add('0x' + lower(t.slice(26)));
  }

  // Addresses this request may hand power to. Their code deserves the closest look.
  const powerful = new Set(flatten(actions).flatMap((a) => /module|guard|delegat|operator|owner|minter|role|keeper|admin|upgrade|implementation|approvalforall/i.test(a.function ?? '') ? found(a.args) : []));
  // When a contract appoints someone, that contract's own code says what they can do.
  for (const a of flatten(actions)) if (a.delegatecall || (/keeper|operator|role|admin|minter|delegat|whitelist|allowlist|authoriz/i.test(a.function ?? '') && found(a.args).length)) powerful.add(lower(a.to));
  for (const c of calls) if (c.module) { powerful.add(lower(c.module)); addresses.add(lower(c.module)); }
  for (const o of owners ?? []) powerful.delete(lower(o));

  // ── Who and what the addresses are ─────────────────────────────────────
  // Contracts the request names, plus their linked contracts, come before addresses that only appear in logs.
  const states = new Map<string, Record<string, unknown>>();
  await Promise.all([...new Set([...powerful, ...addresses].filter((a) => a !== ZERO && a !== NATIVE && a !== lower(safe)))].slice(0, 14).map(async (a) => {
    const meta = await contract(a);
    if (!meta || !(entryPoints.has(a) || powerful.has(a) || actionMentions(actions, a))) return;
    const getters = (meta.abi as any[]).filter((f) => f.type === 'function' && !f.inputs.length && ['view', 'pure'].includes(f.stateMutability)
      && !/DOMAIN|TYPEHASH|_ROLE$|eip712|^version$/i.test(f.name)).slice(0, 40);
    const state: Record<string, unknown> = {};
    await Promise.all(getters.map(async (f) => {
      const v = await read(a, f.name, [], meta.abi);
      if (v === undefined || (typeof v === 'object' && JSON.stringify(v, bigints).length > 600)) return;
      state[f.name] = v;
      collect(v, addresses);
    }));
    states.set(a, state);
  }));

  const tokens = new Map<string, Token>();
  const kinds = new Map<string, string>();
  const ownerSet = new Set((owners ?? []).map(lower));
  await Promise.all([...addresses].filter((a) => a !== NATIVE && a !== ZERO).slice(0, 60).map(async (a) => {
    const [symbol, decimals, code] = await Promise.all([read(a, 'symbol'), read(a, 'decimals'), client.getCode({ address: a as Address, ...at }).then((c) => c ?? '0x', () => null)]);
    if (typeof symbol === 'string') tokens.set(a, { symbol: clean(symbol), decimals: decimals === undefined ? undefined : Number(decimals) });
    if (a === lower(safe)) kinds.set(a, 'this Safe');
    else if (ownerSet.has(a)) kinds.set(a, 'a signer of this Safe');
    else if (code === null) kinds.set(a, 'unknown');
    else if (!code || code === '0x') kinds.set(a, 'a plain wallet, not a signer of this Safe');
    else if (code.startsWith('0xef0100')) kinds.set(a, 'a plain wallet (with smart features), not a signer of this Safe');
    else if (typeof symbol === 'string') kinds.set(a, `token ${clean(symbol)}`);
    else {
      const meta = await contract(a);
      kinds.set(a, meta?.name ? `contract, verified code name "${meta.name}"` : 'a contract without verified source');
    }
  }));

  const slug = ({ 1: 'ethereum', 8453: 'base', 10: 'optimism', 42161: 'arbitrum', 137: 'polygon', 100: 'xdai' } as Record<number, string>)[chainId];
  const nativeId = chainId === 137 ? 'coingecko:polygon-ecosystem-token' : chainId === 100 ? 'coingecko:xdai' : 'coingecko:ethereum';
  const blockTime = block ? Number((await client.getBlock({ blockNumber: block })).timestamp) : undefined;
  const prices = (await json(`https://coins.llama.fi/prices/${blockTime ? `historical/${blockTime}` : 'current'}/` + [...tokens.keys()].map((a) => `${slug}:${a}`).concat(nativeId).join(',')))?.coins ?? {};
  for (const [a, t] of tokens) t.usd = (prices[`${slug}:${getAddress(a)}`] ?? prices[`${slug}:${a}`])?.price;
  tokens.set(NATIVE, { symbol: getChain(chainId).nativeCurrency, decimals: 18, usd: prices[nativeId]?.price });

  const label = (a: string) => {
    const kind = lower(a) === ZERO ? 'the zero address (mint or burn)' : kinds.get(lower(a));
    return kind === 'this Safe' ? 'this Safe' : `${getAddress(a)}${kind ? ` (${kind})` : ''}`;
  };
  const money = (token: string, raw: bigint) => {
    const t = tokens.get(lower(token));
    if (!t || t.decimals === undefined) return { token: t?.symbol ?? getAddress(token), rawUnits: raw.toString() };
    if (raw >= 2n ** 96n - 1n && raw > 10n ** BigInt(t.decimals + 12)) return { token: t.symbol, amount: 'UNLIMITED' };
    const amount = Number(formatUnits(raw < 0n ? -raw : raw, t.decimals));
    return { token: t.symbol, amount: tidy(amount), usd: t.usd ? tidyUsd(amount * t.usd) : undefined };
  };

  // Put readable amounts next to raw integers, using only tokens the call or its contract refers to.
  for (const a of flatten(actions)) {
    if (a.sendsNativeWei) { a.sendsNative = money(NATIVE, BigInt(a.sendsNativeWei)); delete a.sendsNativeWei; }
    const own = lower(a.to);
    const linked = [own, ...found(a.args), ...found(states.get(own))].filter((x) => tokens.get(x)?.decimals !== undefined);
    const readable: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(a.args ?? {})) {
      if (typeof v !== 'bigint' || v < 1000n) continue;
      if (v > 1_600_000_000n && v < 2_200_000_000n && /time|deadline|expir|until|valid|start|end|date/i.test(k)) readable[k] = new Date(Number(v) * 1000).toISOString();
      else if (linked.length && !/id$|nonce|salt|hash/i.test(k)) readable[k] = tokens.has(own) ? money(own, v) : [...new Set(linked)].slice(0, 3).map((t) => ({ ifThisIs: tokens.get(t)!.symbol, ...money(t, v) }));
    }
    if (Object.keys(readable).length) a.readableValues = readable;
    a.toIs = label(a.to);
  }

  // ── Effects, from logs ─────────────────────────────────────────────────
  const net = new Map<string, bigint>();
  const movements: any[] = [], approvals: any[] = [], safeSettings: any[] = [], otherEvents: any[] = [];
  for (const log of logs) {
    const at_ = lower(log.address);
    if (at_ === lower(safe)) {
      const e = tryEvent(safeEvents, log);
      if (e) { safeSettings.push({ change: e.eventName, ...e.args }); continue; }
    }
    const e = tryEvent(valueEvents, log) ?? tryEvent(nftEvents, log);
    if (e) {
      const x = e.args as any;
      const what = x.value !== undefined && x.id === undefined ? money(at_, x.value)
        : { token: tokens.get(at_)?.symbol ?? getAddress(at_), nftId: String(x.tokenId ?? x.id ?? 'all') };
      if (e.eventName.startsWith('Transfer')) {
        if (x.value !== undefined && x.id === undefined) {
          if (lower(x.from) === lower(safe)) net.set(at_, (net.get(at_) ?? 0n) - x.value);
          if (lower(x.to) === lower(safe)) net.set(at_, (net.get(at_) ?? 0n) + x.value);
        }
        movements.push({ ...what, from: label(x.from), to: label(x.to) });
      } else {
        const left = x.value !== undefined ? await read(at_, 'allowance', [x.owner, x.spender]) : undefined;
        approvals.push({ ...what, owner: label(x.owner), spender: label(x.spender ?? x.operator), approved: x.approved,
          stillAllowedNow: txHash && typeof left === 'bigint' ? money(at_, left) : undefined });
      }
      continue;
    }
    if (otherEvents.length >= 14) continue;
    const meta = await contract(at_);
    const other = meta && tryEvent(meta.abi, log);
    if (other) otherEvents.push({ from: label(at_), event: other.eventName, ...(other.args as object) });
  }
  if (nativeChange) net.set(NATIVE, nativeChange);
  // Concentrated-liquidity NFTs all share one layout, so their contents can be valued from market prices.
  const positions = await Promise.all([...new Set(logs.flatMap((l) => {
    const e = tryEvent(nftEvents, l);
    return e?.args?.tokenId !== undefined && e.eventName === 'Transfer' ? [`${lower(l.address)}:${e.args.tokenId}`] : [];
  }))].slice(0, 4).map(async (key) => {
    const [nft, id] = key.split(':') as [string, string];
    const raw = await client.call({ to: nft as Address, data: `0x99fbab88${BigInt(id).toString(16).padStart(64, '0')}`, ...at }).then((c) => c.data, () => undefined);
    return raw && raw.length >= 2 + 64 * 8 ? positionValue(raw, tokens, id, tokens.get(nft)?.symbol) : null;
  }));
  // Most readers care about their own Safe: keep those rows first.
  movements.sort((a, b) => Number([b.from, b.to].includes('this Safe')) - Number([a.from, a.to].includes('this Safe')));

  const holdings: unknown[] = [];
  const native = await client.getBalance({ address: safe, ...at }).catch(() => undefined);
  if (native) holdings.push(money(NATIVE, native));
  await Promise.all([...tokens.keys()].filter((a) => a !== NATIVE).slice(0, 25).map(async (a) => {
    const bal = await read(a, 'balanceOf', [safe]);
    if (typeof bal === 'bigint' && bal > 0n) holdings.push(money(a, bal));
  }));

  // When something gains power, owners also want to know what stays out of its reach, and whether they already use it.
  let otherSafeAssets: unknown[] | undefined;
  let alreadyUsedBy: unknown[] | undefined;
  if (powerful.size && !txHash) {
    if (!block) otherSafeAssets = await otherAssets(chainId, slug, safe, tokens);
    const same: unknown[] = [];
    for (const a of [...powerful].slice(0, 3)) {
      const mine = await contract(a);
      if (!mine?.source) continue;
      const code = stripComments(mine.source);
      const matches = await Promise.all((input.siblings ?? []).filter((x) => lower(x.address) !== lower(safe)).slice(0, 12).map(async (x) => {
        const page = await read(x.address, 'getModulesPaginated', ['0x0000000000000000000000000000000000000001', 10n]);
        for (const m of (page?.[0] ?? []) as string[]) {
          const theirs = lower(m) === a ? mine : await fetchContract(chainId, lower(m));
          if (theirs?.source && stripComments(theirs.source) === code) return x.label ?? getAddress(x.address);
        }
        return null;
      }));
      if (matches.some(Boolean)) same.push({ contract: label(a), identicalVerifiedSourceIsAlreadyAnActiveModuleOn: matches.filter(Boolean) });
    }
    if (same.length) alreadyUsedBy = same;
  }

  // ── The code that matters ──────────────────────────────────────────────
  let budget = 64_000;
  const sources: Record<string, string> = {};
  const ranked = [...contracts.keys()].filter((a) => powerful.has(a) || entryPoints.has(a)).sort((a, b) => Number(powerful.has(b)) - Number(powerful.has(a)));
  for (const a of ranked) {
    const meta = await contract(a);
    if (!meta?.source || budget < 1500 || /^(FiatToken|WETH9?$|ERC20$|MultiSend)/.test(meta.name ?? '')) continue;
    // A contract gaining power can do anything it exposes; for a plain call only the called path matters.
    const external = (meta.abi as any[]).filter((f) => f.type === 'function' && !['view', 'pure'].includes(f.stateMutability)).map((f) => f.name);
    const text = relevantSource(meta.source, powerful.has(a) ? external : [...entryPoints.get(a)!], Math.min(budget, powerful.has(a) ? 42_000 : 12_000));
    if (!text) continue;
    budget -= text.length;
    sources[`${meta.name} at ${getAddress(a)}`] = text;
  }

  const involved = await Promise.all([...new Set([...entryPoints.keys(), ...powerful, ...calls.map((c) => lower(c.to))])].slice(0, 14).map(async (a) => {
    const meta = await contract(a);
    const deployed = meta?.deployBlock
      ? await client.getBlock({ blockNumber: BigInt(meta.deployBlock) }).then((b) => new Date(Number(b.timestamp) * 1000).toISOString().slice(0, 10)).catch(() => undefined)
      : undefined;
    return { address: label(a), codeName: meta?.name, sourceVerified: !!meta, upgradeableProxy: meta?.implementation ? true : undefined, deployed, currentState: states.get(a) };
  }));

  return JSON.parse(JSON.stringify({
    status: txHash ? 'EXECUTED' : 'PENDING (proposed, not executed)',
    network: getChain(chainId).name,
    now: new Date(blockTime ? blockTime * 1000 : Date.now()).toISOString(),
    safe: { address: safe, ...safeNow },
    safeBeforeThisTransaction: safeBefore,
    startedBy: input.calls ? `module ${input.calls[0]?.module ?? ''}, without signer approval` : 'signers',
    batch: calls.length > 1 ? `${calls.length} actions${calls.length > 25 ? ', only the first 25 shown' : ''}` : undefined,
    requestedActions: actions,
    outcome,
    netChangeForThisSafe: [...net].filter(([, v]) => v !== 0n).map(([t, v]) => ({ direction: v > 0n ? 'received' : 'left the Safe', ...money(t, v) })),
    movements: movements.slice(0, 30),
    liquidityPositions: positions.filter(Boolean),
    approvals: approvals.slice(0, 20),
    safeSettingsChanged: safeSettings,
    otherEvents,
    contractsInvolved: involved,
    tokens: Object.fromEntries([...tokens].filter(([a]) => a !== NATIVE).slice(0, 25).map(([a, t]) => [getAddress(a), `${t.symbol}, ${t.decimals ?? 'no'} decimals`])),
    safeBalancesOfTheseAssets: holdings,
    otherAssetsInThisSafe: otherSafeAssets,
    sameCodeOnOtherSafesOfThisGroup: alreadyUsedBy,
    sourceCode: sources,
  }, bigints));
}

/** Remaining Safe assets worth mentioning. One Safe API request, only for alerts about new power. */
async function otherAssets(chainId: number, slug: string | undefined, safe: string, known: Map<string, Token>): Promise<unknown[] | undefined> {
  const short = getChain(chainId).safePrefix;
  const body = await json(`https://api.safe.global/tx-service/${short}/api/v2/safes/${safe}/balances/?trusted=true&exclude_spam=true`, 8000, false);
  const rows = ((body?.results ?? []) as any[]).filter((b) => b.tokenAddress && !known.has(lower(b.tokenAddress)));
  if (!rows.length || !slug) return undefined;
  const prices = (await json('https://coins.llama.fi/prices/current/' + rows.map((b) => `${slug}:${b.tokenAddress}`).join(',')))?.coins ?? {};
  return rows.map((b) => {
    const amount = Number(formatUnits(BigInt(b.balance), b.token?.decimals ?? 18));
    return { token: clean(b.token?.symbol ?? '?'), amount: tidy(amount), usd: tidyUsd(amount * (prices[`${slug}:${b.tokenAddress}`]?.price ?? 0)) };
  }).filter((x) => x.usd >= 10).sort((a, b) => b.usd - a.usd).slice(0, 5);
}

/** Runs the real Safe with one signer's approval counted as enough, so delegatecalls and settings changes are included. */
async function simulate(client: any, safe: Address, call: Call, owner: Address | undefined, block?: bigint):
  Promise<{ ok: boolean; logs: Log[]; error?: string; unavailable?: boolean }> {
  if (!owner) return { ok: false, logs: [], unavailable: true };
  const data = encodeFunctionData({ abi: common, functionName: 'execTransaction', args: [
    call.to as Address, BigInt(call.value), call.data as Hex, call.operation ?? 0, 0n, 0n, 0n, ZERO, ZERO,
    `0x${owner.slice(2).padStart(64, '0')}${'0'.repeat(64)}01`,
  ] });
  const slot4 = '0x' + '4'.padStart(64, '0'), one = '0x' + '1'.padStart(64, '0'); // Safe storage: signature threshold
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await client.request({ method: 'eth_simulateV1', params: [{ traceTransfers: true, blockStateCalls: [{
        stateOverrides: { [safe]: { stateDiff: { [slot4]: one } } }, calls: [{ from: owner, to: safe, data }],
      }] }, block ? '0x' + block.toString(16) : 'latest'] });
      const r = res[0].calls[0];
      return r.status === '0x1' ? { ok: true, logs: r.logs ?? [] } : { ok: false, logs: [], error: reason(r) };
    } catch { /* retry once, then report as unavailable */ }
  }
  return { ok: false, logs: [], unavailable: true };
}

function reason(r: any): string {
  const data = r.returnData ?? r.error?.data;
  if (typeof data === 'string' && data.startsWith('0x08c379a0')) {
    try { return String(decodeAbiParameters([{ type: 'string' }], ('0x' + data.slice(10)) as Hex)[0]).slice(0, 200); } catch { /* fall through */ }
  }
  return String(r.error?.message ?? 'reverted').slice(0, 200);
}

function positionValue(raw: Hex, tokens: Map<string, Token>, id: string, name?: string): unknown {
  const word = (i: number) => raw.slice(2 + 64 * i, 66 + 64 * i);
  const signed = (i: number) => Number(BigInt.asIntN(24, BigInt('0x' + word(i))));
  const a = tokens.get('0x' + word(2).slice(24)), b = tokens.get('0x' + word(3).slice(24));
  const [low, high, liquidity] = [signed(5), signed(6), Number(BigInt('0x' + word(7)))];
  if (!a?.usd || !b?.usd || a.decimals === undefined || b.decimals === undefined || low >= high) return null;
  const root = (tick: number) => 1.0001 ** (tick / 2);
  const price = Math.sqrt((a.usd / 10 ** a.decimals) / (b.usd / 10 ** b.decimals));
  const p = Math.min(Math.max(price, root(low)), root(high));
  const usd = a.usd * liquidity * (1 / p - 1 / root(high)) / 10 ** a.decimals + b.usd * liquidity * (p - root(low)) / 10 ** b.decimals;
  // Market prices are too rough to say how a narrow position is split or whether it is in range.
  return { nft: name, id, pair: `${a.symbol}/${b.symbol}`, approximateUsd: tidyUsd(usd) };
}

const bigints = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
/** Token symbols are attacker-controlled: keep them short and plain. */
const clean = (s: string) => s.replace(/[^\p{L}\p{N} ._$₮+/-]/gu, '').slice(0, 24) || 'unnamed token';
const tidy = (n: number) => (n === 0 ? 0 : n >= 1000 ? Number(n.toFixed(2)) : Number(n.toPrecision(6)));
const tidyUsd = (n: number) => (n >= 1 ? Number(n.toFixed(2)) : Number(n.toPrecision(2)));

function tryEvent(abi: Abi, log: Log): { eventName: string; args: any } | null {
  try { return decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex] }) as any; } catch { /* try item by item */ }
  for (const item of abi as any[]) {
    if (item.type !== 'event') continue;
    try { return decodeEventLog({ abi: [item], data: log.data, topics: log.topics as [Hex] }) as any; } catch { /* next */ }
  }
  return null;
}
function collect(v: unknown, into: Set<string>, depth = 0): void {
  if (isAddress(v)) into.add(lower(v));
  else if (v && typeof v === 'object' && depth < 4) for (const x of Object.values(v).slice(0, 40)) collect(x, into, depth + 1);
}
function found(v: unknown): string[] {
  const s = new Set<string>();
  collect(v, s);
  return [...s];
}
const flatten = (actions: any[]): any[] => actions.flatMap((a) => [a, ...flatten(a.innerCalls ?? [])]);
const actionMentions = (actions: any[], a: string) => flatten(actions).some((x) => lower(x.to) === a || found(x.args).includes(a));
