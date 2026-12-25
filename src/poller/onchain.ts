import {
  createPublicClient,
  decodeAbiParameters,
  http,
  keccak256,
  parseAbiParameters,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { getChain } from '../chains.js';

const topic = (signature: string): Hex => keccak256(toBytes(signature));

// topic0 is the same whether or not a Safe version indexes the arguments.
const EXECUTION_SUCCESS = topic('ExecutionSuccess(bytes32,uint256)');
const EXECUTION_FAILURE = topic('ExecutionFailure(bytes32,uint256)');
const MODULE_SUCCESS = topic('ExecutionFromModuleSuccess(address)');
const MODULE_FAILURE = topic('ExecutionFromModuleFailure(address)');
const MODULE_DETAILS = topic('SafeModuleTransaction(address,address,uint256,bytes,uint8)'); // L2 Safes only

const LOG_RANGE = 2_000n;
const MAX_RANGES_PER_POLL = 25;
const REORG_BUFFER = 25n; // about 5s on Base, which has ~0.2s blocks
const INITIAL_LOOKBACK = 9_000n;

export interface ModuleCall {
  module: string;
  to: string;
  value: string;
  data: string;
}

export interface ExecutionEvent {
  kind: 'multisig' | 'module';
  safeAddress: string;
  success: boolean;
  txHash: string;
  executedAt: Date;
  safeTxHash?: string;
  calls: ModuleCall[];
}

const clients = new Map<number, ReturnType<typeof createPublicClient>>();
function getClient(chainId: number) {
  let client = clients.get(chainId);
  if (!client) {
    client = createPublicClient({ transport: http(getChain(chainId).rpcUrl, { timeout: 15_000 }) });
    clients.set(chainId, client);
  }
  return client;
}

export async function getThreshold(safeAddress: string, chainId: number): Promise<number> {
  const result = await getClient(chainId).call({ to: safeAddress as Address, data: '0xe75235b8' });
  if (!result.data) throw new Error(`No threshold returned for ${safeAddress}`);
  return Number(BigInt(result.data));
}

/** Read Safe executions after `cursor`. Returns the new cursor to store once they are handled. */
export async function fetchExecutions(
  safeAddresses: string[],
  chainId: number,
  cursor: number | null,
): Promise<{ events: ExecutionEvent[]; cursor: number }> {
  const client = getClient(chainId);
  const head = (await client.getBlockNumber({ cacheTime: 0 })) - REORG_BUFFER;
  let from = cursor === null ? head - INITIAL_LOOKBACK : BigInt(cursor) + 1n;
  const events = new Map<string, ExecutionEvent>();
  const blockTimes = new Map<bigint, Date>();

  for (let i = 0; i < MAX_RANGES_PER_POLL && from <= head; i++) {
    const to = from + LOG_RANGE - 1n < head ? from + LOG_RANGE - 1n : head;
    const logs = await client.getLogs({
      address: safeAddresses as Address[],
      fromBlock: from,
      toBlock: to,
    });

    for (const log of logs) {
      const topics = log.topics as readonly Hex[];
      const topic0 = topics[0];
      const isMultisig = topic0 === EXECUTION_SUCCESS || topic0 === EXECUTION_FAILURE;
      const isModule = topic0 === MODULE_SUCCESS || topic0 === MODULE_FAILURE || topic0 === MODULE_DETAILS;
      if (!isMultisig && !isModule) continue;

      const safeAddress = log.address.toLowerCase();
      const txHash = log.transactionHash;
      const safeTxHash = isMultisig ? (topics[1] ?? log.data.slice(0, 66)) : undefined;
      // A module often makes several calls in one transaction: report them together.
      const key = safeTxHash ?? `module:${txHash}:${safeAddress}`;

      let event = events.get(key);
      if (!event) {
        let executedAt = blockTimes.get(log.blockNumber);
        if (!executedAt) {
          const block = await client.getBlock({ blockNumber: log.blockNumber });
          executedAt = new Date(Number(block.timestamp) * 1000);
          blockTimes.set(log.blockNumber, executedAt);
        }
        event = {
          kind: isMultisig ? 'multisig' : 'module',
          safeAddress,
          success: true,
          txHash,
          executedAt,
          safeTxHash,
          calls: [],
        };
        events.set(key, event);
      }
      if (topic0 === EXECUTION_FAILURE || topic0 === MODULE_FAILURE) event.success = false;
      if (topic0 === MODULE_DETAILS) {
        const [module, target, value, data] = decodeAbiParameters(
          parseAbiParameters('address, address, uint256, bytes, uint8'),
          log.data,
        );
        event.calls.push({ module, to: target, value: value.toString(), data });
      }
    }
    from = to + 1n;
  }
  return { events: [...events.values()], cursor: Number(from - 1n) };
}
