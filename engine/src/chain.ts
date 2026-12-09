/**
 * Minimal JSON-RPC client — real chain reads with zero dependencies.
 *
 * Every number the risk scorer and quoter use should come from here where
 * possible: read the chain, never guess (Truvian's rule, applied to us).
 *
 * All calls carry a timeout; a dead RPC must surface as an error so the
 * fail-closed guard can refuse instead of proceeding on stale data.
 */

export interface RpcClient {
  /** Raw JSON-RPC call. Throws on network error, timeout or RPC error. */
  call<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  /** The endpoint this client reads (for evidence/audit trails). */
  readonly url: string;
}

export interface RpcOptions {
  /** Injectable fetch for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-call timeout ms (default 5000). */
  timeoutMs?: number;
}

export function createRpc(url: string, opts: RpcOptions = {}): RpcClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  let nextId = 1;

  return {
    url,
    async call<T>(method: string, params: unknown[] = []): Promise<T> {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status} from ${url}`);

      const body = (await res.json()) as {
        result?: T;
        error?: { code: number; message: string };
      };
      if (body.error) throw new Error(`RPC error ${body.error.code}: ${body.error.message}`);
      if (body.result === undefined) throw new Error(`RPC ${method} returned no result`);
      return body.result;
    },
  };
}

/** On-chain evidence attached to every risk decision made with real reads. */
export interface ChainEvidence {
  address: string;
  /** Real transaction count (nonce) — how active this address is. */
  txCount: number;
  /** Native balance in wei (hex-decoded to decimal string). */
  balanceWei: string;
  /** True if bytecode sits at the address (contract, not EOA). */
  isContract: boolean;
  /** Block the evidence was read at. */
  blockNumber: number;
  /** Where it was read from + when — the audit trail. */
  source: string;
  asOf: number;
}

/**
 * Gather real evidence for an address:
 *  - eth_getTransactionCount → real tx history
 *  - eth_getBalance          → real funds
 *  - eth_getCode             → EOA vs contract
 *  - eth_blockNumber         → read context
 *
 * Throws on any failure — callers wrap with failClosed().
 */
export async function gatherEvidence(rpc: RpcClient, address: string): Promise<ChainEvidence> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`invalid address: ${address}`);
  }

  const [nonceHex, balanceHex, code, blockHex] = await Promise.all([
    rpc.call<string>("eth_getTransactionCount", [address, "latest"]),
    rpc.call<string>("eth_getBalance", [address, "latest"]),
    rpc.call<string>("eth_getCode", [address, "latest"]),
    rpc.call<string>("eth_blockNumber"),
  ]);

  return {
    address,
    txCount: Number(BigInt(nonceHex)),
    balanceWei: BigInt(balanceHex).toString(),
    isContract: code !== "0x" && code !== "0x0",
    blockNumber: Number(BigInt(blockHex)),
    source: rpc.url,
    asOf: Date.now(),
  };
}

/** Current gas price in wei — real fee pressure for the quoting engine. */
export async function getGasPriceWei(rpc: RpcClient): Promise<bigint> {
  const hex = await rpc.call<string>("eth_gasPrice");
  return BigInt(hex);
}
