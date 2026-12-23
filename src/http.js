export class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function retryAfterMs(response, fallbackMs) {
  const header = response?.headers?.get?.('retry-after');
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, seconds * 1000);
  const at = Date.parse(header);
  if (Number.isFinite(at)) return Math.min(30_000, Math.max(0, at - Date.now()));
  return fallbackMs;
}

/**
 * fetch() with retries on network errors and retryable HTTP statuses (429/5xx by default).
 * Non-retryable 4xx responses fail immediately.
 */
export async function fetchWithRetry(url, options = {}) {
  const {
    retries = 3,
    retryDelayMs = 400,
    timeoutMs = 12_000,
    retryStatuses = [429, 500, 502, 503, 504],
    ...init
  } = options;
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await fetch(url, { ...init, signal: init.signal ?? controller.signal });
      if (response.ok) return response;
      const body = await response.text().catch(() => '');
      const error = new HttpError(`HTTP ${response.status}: ${body.slice(0, 300)}`, response.status);
      if (!retryStatuses.includes(response.status) || attempt === retries) throw error;
      lastError = error;
      await sleep(retryAfterMs(response, retryDelayMs * 2 ** attempt));
    } catch (error) {
      if (error instanceof HttpError && !retryStatuses.includes(error.status)) throw error;
      lastError = error;
      if (attempt === retries) throw error;
      await sleep(retryDelayMs * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

export async function fetchJsonWithRetry(url, options = {}) {
  const response = await fetchWithRetry(url, options);
  return response.json();
}
