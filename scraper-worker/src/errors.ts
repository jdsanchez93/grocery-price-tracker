/**
 * Kroger refused a request (403 or 429). Reported to api/ as `upstreamStatus` so
 * it can tell a refusal from an ordinary failure and not retry.
 */
export class UpstreamRefusedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'UpstreamRefusedError';
  }
}

export function upstreamError(message: string, status: number): Error {
  return status === 403 || status === 429 ? new UpstreamRefusedError(message, status) : new Error(message);
}
