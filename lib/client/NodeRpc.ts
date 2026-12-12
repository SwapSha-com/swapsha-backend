/**
 * B4 (D36 item 2, D51, D67): a node's JSON-RPC, for the client service. On
 * its own on purpose: nothing here loads the provider's code, so the service
 * starts in a moment and can run where no provider does.
 */
export type NodeLogin = { url: string; user: string; password: string };

export type Rpc = <T>(
  method: string,
  params?: unknown[],
  timeoutMs?: number,
) => Promise<T>;

/** The node answered, with an error of its own (no such transaction, ...) */
export class RpcError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
  ) {
    super(message);
  }
}

/** The node did not answer, or not as a node does */
export class NodeUnreachable extends Error {}

export const RPC_TIMEOUT_MS = 30_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const nodeRpc =
  (node: NodeLogin, fetchFn: Fetch = fetch): Rpc =>
  async <T>(
    method: string,
    params: unknown[] = [],
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<T> => {
    let res: Response;
    try {
      res = await fetchFn(node.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${Buffer.from(`${node.user}:${node.password}`).toString('base64')}`,
        },
        body: JSON.stringify({
          jsonrpc: '1.0',
          id: 'swapsha-client',
          method,
          params,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new NodeUnreachable(
        error instanceof Error ? error.message : String(error),
      );
    }

    let body: {
      result?: T;
      error?: { message?: string; code?: number } | null;
    };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      // A wrong login answers 401 with no JSON
      throw new NodeUnreachable(`HTTP ${res.status}`);
    }

    if (body.error) {
      throw new RpcError(
        body.error.message ?? `HTTP ${res.status}`,
        body.error.code,
      );
    }
    return body.result as T;
  };
