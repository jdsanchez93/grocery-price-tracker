/**
 * Thrown when an upstream scrape can't proceed because the requested circular
 * doesn't exist (or hasn't been published yet for a preview ask). Callers can
 * treat this as an expected 404 rather than an unexpected scraper failure.
 *
 * Shared between Kroger and Safeway scrapers so route handlers can use one
 * `instanceof NoCircularError` check regardless of which chain produced it.
 */
export class NoCircularError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoCircularError';
  }
}

/**
 * Thrown when an upstream (Kroger, Flipp) refuses a request with 403 or 429.
 * Callers must not retry automatically: more requests after a refusal only make
 * a block more likely. Stop, log it, and let a person look.
 */
export class UpstreamRefusedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'UpstreamRefusedError';
  }
}

export function isRefusalStatus(status: number): boolean {
  return status === 403 || status === 429;
}
