import { config } from './config.js';
import { rawToUi } from './price.js';

const QUOTE_MINTS = new Set([config.solMint, config.usdcMint, config.usdtMint]);

function addBalance(map, mint, amount, decimals) {
  const current = map.get(mint) || { amount: 0n, decimals };
  current.amount += BigInt(amount);
  map.set(mint, current);
}

function tokenBalances(tx, wallet) {
  const result = new Map();
  const pre = new Map();
  const post = new Map();
  for (const balance of tx.meta?.preTokenBalances || []) {
    if (balance.owner === wallet) addBalance(pre, balance.mint, balance.uiTokenAmount.amount, balance.uiTokenAmount.decimals);
  }
  for (const balance of tx.meta?.postTokenBalances || []) {
    if (balance.owner === wallet) addBalance(post, balance.mint, balance.uiTokenAmount.amount, balance.uiTokenAmount.decimals);
  }
  for (const mint of new Set([...pre.keys(), ...post.keys()])) {
    const before = pre.get(mint) || { amount: 0n, decimals: post.get(mint)?.decimals || 0 };
    const after = post.get(mint) || { amount: 0n, decimals: before.decimals };
    result.set(mint, { before: before.amount, after: after.amount, delta: after.amount - before.amount, decimals: after.decimals });
  }
  return result;
}

export function walletTokenDeltas(tx, wallet) {
  const balances = tokenBalances(tx, wallet);
  const message = tx.transaction.message;
  const staticKeys = message.staticAccountKeys || message.accountKeys || [];
  const keys = [...staticKeys, ...(tx.meta.loadedAddresses?.writable || []), ...(tx.meta.loadedAddresses?.readonly || [])];
  const keyIndex = keys.findIndex(key => (key.pubkey?.toBase58?.() || key.pubkey || key.toBase58?.() || String(key)) === wallet);
  let solDelta = 0n;
  if (keyIndex >= 0) {
    solDelta = BigInt(tx.meta.postBalances[keyIndex]) - BigInt(tx.meta.preBalances[keyIndex]);
    const isFeePayer = keyIndex === 0;
    if (isFeePayer) solDelta += BigInt(tx.meta.fee || 0);
  }
  const beforeSol = keyIndex >= 0 ? BigInt(tx.meta.preBalances[keyIndex]) : 0n;
  const afterSol = keyIndex >= 0 ? BigInt(tx.meta.postBalances[keyIndex]) + (keyIndex === 0 ? BigInt(tx.meta.fee || 0) : 0n) : 0n;
  const wrappedSol = balances.get(config.solMint);
  if (!wrappedSol || wrappedSol.delta === 0n) {
    balances.set(config.solMint, { before: beforeSol, after: afterSol, delta: solDelta, decimals: 9 });
  }
  return balances;
}

export function identifyTrades(tx, wallet, solPrice = 0) {
  const deltas = walletTokenDeltas(tx, wallet);
  const quotes = [...deltas.entries()].filter(([mint, balance]) => QUOTE_MINTS.has(mint) && balance.delta !== 0n);
  const trades = [];
  for (const [mint, token] of deltas) {
    if (QUOTE_MINTS.has(mint) || token.delta === 0n) continue;
    const matchingQuotes = quotes
      .filter(([, quote]) => (token.delta > 0n && quote.delta < 0n) || (token.delta < 0n && quote.delta > 0n))
      .map(([quoteMint, quote]) => {
        const rawQuote = quote.delta < 0n ? -quote.delta : quote.delta;
        const amount = rawToUi(rawQuote, quote.decimals);
        const quoteUsd = quoteMint === config.solMint ? amount * solPrice : amount;
        return { quoteMint, quoteAmount: amount, quoteUsd };
      })
      .sort((a, b) => b.quoteUsd - a.quoteUsd);
    if (!matchingQuotes.length) continue;
    const quote = matchingQuotes[0];
    const sold = token.delta < 0n;
    const tokenAmount = rawToUi(sold ? -token.delta : token.delta, token.decimals);
    const soldPercent = sold && token.before > 0n ? Number((-token.delta * 10_000n) / token.before) / 100 : null;
    trades.push({
      type: sold ? 'SELL' : 'BUY',
      tokenMint: mint,
      tokenAmount,
      tokenDecimals: token.decimals,
      amountUsd: quote.quoteUsd,
      quoteAmount: quote.quoteAmount,
      quoteMint: quote.quoteMint,
      quoteSymbol: quote.quoteMint === config.solMint ? 'SOL' : quote.quoteMint === config.usdtMint ? 'USDT' : 'USDC',
      soldPercent,
      soldAll: soldPercent != null && soldPercent >= 99.5,
      balanceBefore: rawToUi(token.before, token.decimals),
      balanceAfter: rawToUi(token.after, token.decimals),
    });
  }
  return trades;
}
