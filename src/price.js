import { PublicKey } from '@solana/web3.js';
import { config } from './config.js';
import { fetchWithRetry, fetchJsonWithRetry, HttpError } from './http.js';

export { HttpError };

let solCache = { at: 0, price: 0 };

function jupiterHeaders() {
  return config.jupiterApiKey ? { 'x-api-key': config.jupiterApiKey } : {};
}

export function cachedSolPrice() {
  return solCache.price || 0;
}

export async function solPriceUsd() {
  if (Date.now() - solCache.at < 60_000 && solCache.price > 0) return solCache.price;
  try {
    const data = await fetchJsonWithRetry(
      `${config.jupiterBaseUrl}/price/v3?ids=${config.solMint}`,
      { headers: jupiterHeaders(), timeoutMs: 3_000, retries: 1 },
    );
    const price = Number(data?.[config.solMint]?.usdPrice);
    if (price > 0) {
      solCache = { at: Date.now(), price };
      return price;
    }
  } catch { /* fallback below */ }
  try {
    const data = await fetchJsonWithRetry(
      'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd',
      { timeoutMs: 3_000, retries: 1 },
    );
    const price = Number(data?.solana?.usd);
    if (price > 0) {
      solCache = { at: Date.now(), price };
      return price;
    }
  } catch { /* give up */ }
  return solCache.price || 0;
}

// Convert a raw token amount into its UI amount.
export function rawToUi(raw, decimals) {
  const s = raw.toString();
  const neg = s.startsWith('-');
  const digits = (neg ? s.slice(1) : s).padStart(decimals + 1, '0');
  const int = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  const val = Number(`${int}${frac ? '.' + frac : ''}`);
  return neg ? -val : val;
}

/**
 * Jupiter token search: symbol, name, decimals, price, mcap, liquidity, first pool age.
 */
export async function tokenInfo(mint, { timeoutMs = 3_000, retries = 1 } = {}) {
  if (!mint) return null;
  const url = new URL('/tokens/v2/search', config.jupiterBaseUrl);
  url.searchParams.set('query', mint);
  const data = await fetchJsonWithRetry(url, {
    headers: jupiterHeaders(),
    timeoutMs,
    retries,
    retryDelayMs: 200,
  });
  const tokens = Array.isArray(data) ? data : (data?.tokens || []);
  return tokens.find(item => item?.id === mint) || null;
}

// Token metadata (symbol and name), cached for 30 minutes.
const metaCache = new Map();

export async function tokenMeta(mint) {
  if (!mint) return null;
  const hit = metaCache.get(mint);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.meta;
  try {
    const exact = await tokenInfo(mint, { timeoutMs: 2_000, retries: 0 });
    if (exact) {
      const meta = { symbol: exact.symbol || null, name: exact.name || null };
      metaCache.set(mint, { at: Date.now(), meta });
      return meta;
    }
  } catch { /* fall through */ }
  metaCache.set(mint, { at: Date.now(), meta: null });
  return null;
}

function pickMarket(pairs, mint) {
  if (!Array.isArray(pairs)) return null;
  const byLiquidity = (a, b) => (Number(b?.liquidity?.usd) || 0) - (Number(a?.liquidity?.usd) || 0);
  const basePairs = pairs.filter(pair => pair?.baseToken?.address === mint).sort(byLiquidity);
  const pool = basePairs[0]
    || pairs.filter(pair => pair?.baseToken?.address === mint || pair?.quoteToken?.address === mint).sort(byLiquidity)[0];
  if (!pool) return null;
  const priceUsd = pool.baseToken?.address === mint ? Number(pool.priceUsd) : null;
  const liquidityUsd = Number(pool?.liquidity?.usd);
  const marketCapUsd = Number.isFinite(Number(pool?.marketCap))
    ? Number(pool.marketCap)
    : (Number.isFinite(Number(pool?.fdv)) ? Number(pool.fdv) : null);
  return {
    priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
    liquidityUsd: Number.isFinite(liquidityUsd) ? liquidityUsd : null,
    marketCapUsd,
    pairAddress: pool.pairAddress ?? null,
    dexId: pool.dexId ?? null,
    pairCreatedAt: pool.pairCreatedAt ?? null,
  };
}

/**
 * DexScreener market snapshot for one token (largest base-token pair).
 */
export async function tokenMarketData(mint, { timeoutMs = 3_000, retries = 1 } = {}) {
  if (!mint) return null;
  const url = `${config.dexscreenerBaseUrl}/token-pairs/v1/solana/${encodeURIComponent(mint)}`;
  const pairs = await fetchJsonWithRetry(url, { timeoutMs, retries, retryDelayMs: 200 });
  return pickMarket(pairs, mint);
}

/**
 * Batch market snapshot for open positions. Falls back to per-mint calls if the batch fails.
 */
export async function tokenMarketDataBatch(mints, { timeoutMs = 3_000, retries = 1 } = {}) {
  const result = new Map();
  const unique = [...new Set(mints.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 30) {
    const chunk = unique.slice(i, i + 30);
    try {
      const url = `${config.dexscreenerBaseUrl}/tokens/v1/solana/${chunk.map(encodeURIComponent).join(',')}`;
      const pairs = await fetchJsonWithRetry(url, { timeoutMs, retries, retryDelayMs: 200 });
      for (const mint of chunk) {
        const market = pickMarket(pairs, mint);
        if (market) result.set(mint, market);
      }
    } catch {
      await Promise.all(chunk.map(async mint => {
        try {
          const market = await tokenMarketData(mint, { timeoutMs: Math.min(timeoutMs, 2_000), retries: 0 });
          if (market) result.set(mint, market);
        } catch { /* leave missing */ }
      }));
    }
  }
  return result;
}

export async function largestTokenPool(mint) {
  const market = await tokenMarketData(mint).catch(() => null);
  if (!market || !market.pairAddress) return null;
  return { address: market.pairAddress, dex: market.dexId, tvlUsd: market.liquidityUsd };
}

/**
 * Mint account safety data: mint/freeze authorities and decimals.
 */
export async function tokenSafety(mint, connection) {
  if (!connection) throw new Error('RPC connection is unavailable');
  const info = await connection.getParsedAccountInfo(new PublicKey(mint), 'confirmed');
  const parsed = info?.value?.data?.parsed?.info;
  if (!parsed) throw new Error('mint account data is unavailable');
  return {
    decimals: Number(parsed.decimals),
    supply: parsed.supply != null ? String(parsed.supply) : null,
    mintAuthority: parsed.mintAuthority ?? null,
    freezeAuthority: parsed.freezeAuthority ?? null,
    isInitialized: parsed.isInitialized !== false,
  };
}

/**
 * Heuristic top-holder concentration (largest token account / supply).
 * Note: pool vaults and burn addresses can appear as the largest account.
 */
export async function topHolderPercent(mint, connection, supplyRaw, decimals = 0) {
  if (!connection) return null;
  const supply = Number(supplyRaw) / (10 ** Number(decimals || 0));
  if (!Number.isFinite(supply) || supply <= 0) return null;
  const largest = await connection.getTokenLargestAccounts(new PublicKey(mint), 'confirmed');
  const top = Number(largest?.value?.[0]?.uiAmount);
  if (!Number.isFinite(top)) return null;
  return (top / supply) * 100;
}

export function tokenLabel(meta, mint) {
  if (meta?.symbol && meta?.name && meta.name !== meta.symbol) return `${meta.symbol} (${meta.name})`;
  if (meta?.symbol) return meta.symbol;
  if (meta?.name) return meta.name;
  return mint ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : 'Unknown';
}

export { fetchWithRetry };
