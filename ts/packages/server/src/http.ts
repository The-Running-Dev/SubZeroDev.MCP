// The HTTP checks the contract puts in front of authentication.

const loopback = ['localhost', '127.0.0.1', '[::1]'];
const hostAndPort = /^(\[[^\]]*\]|[^[\]:/@]+)(:[0-9]*)?$/;

/** The host name of the `Host` header, without its port and ignoring case, is in the list. */
export function hostAllowed(host: string | null, allowed: readonly string[] = loopback): boolean {
  const name = host === null ? undefined : hostAndPort.exec(host)?.[1];
  return name !== undefined && allowed.includes(name.toLowerCase());
}

/** No `Origin` passes. A present one must equal an entry as a whole, ignoring case. */
export function originAllowed(origin: string | null, allowed: readonly string[] = []): boolean {
  if (origin === null) return true;
  const value = origin.toLowerCase();
  return allowed.some((entry) => entry.toLowerCase() === value);
}

/** The request body, or `undefined` when it is longer than the limit. */
export async function readBody(request: Request, limit: number): Promise<Buffer | undefined> {
  if (Number(request.headers.get('content-length')) > limit) return undefined;
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks);
      length += value.byteLength;
      // Left unread, not cancelled: cancelling a Node stream closes the socket the answer needs.
      if (length > limit) return undefined;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
