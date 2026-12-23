import bs58 from 'bs58';
import {
  Keypair, PublicKey, VersionedTransaction, Transaction, sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  createCloseAccountInstruction, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import { config, paths, maxTotalExposureSol } from './config.js';
import { loadState, saveState } from './monitoring.js';
import { appendHistory, appendJournal } from './journal.js';
import {
  rawToUi, solPriceUsd, tokenInfo, tokenMarketData, tokenMarketDataBatch,
  tokenSafety, topHolderPercent,
} from './price.js';
import { evaluateExit, evaluateRisk, evaluateScreening, scaleAmount } from './rules.js';
import { fetchWithRetry } from './http.js';

const SOL = config.solMint;
const LAMPORTS = 1_000_000_000;
const ATA_RENT_LAMPORTS = 2_039_280;
const cfg = config.copytrade;

const state = loadState(paths.state);
state.copytrade ??= {};
state.copytrade.cooldowns ??= {};
state.copytrade.positions ??= {};
state.copytrade.smartwalletBuys ??= {};
state.copytrade.dailyPnl ??= null;

let connection;
let pendingBuys = 0;
let exitInFlight = false;

function wibDate(timestamp = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(timestamp));
}

function normalizePositions() {
  if (!state.copytrade.positions || Array.isArray(state.copytrade.positions)) {
    state.copytrade.positions = {};
    return;
  }
  for (const [key, position] of Object.entries(state.copytrade.positions)) {
    if (!position || typeof position !== 'object') {
      delete state.copytrade.positions[key];
      continue;
    }
    if (!position.id) position.id = key;
    if (!position.mint) {
      // Legacy position keyed by mint from the original bot.
      position.mint = key;
      position.tokenAmountRaw ??= String(position.tokenAmountOut ?? '0');
      position.initialTokenAmountRaw ??= position.tokenAmountRaw;
      position.costSol ??= 0;
      position.entryPriceUsd ??= null;
      position.peakPriceUsd ??= position.entryPriceUsd;
      position.openedAt ??= Date.now();
      position.dryrun ??= cfg.mode === 'dryrun';
      position.targetSignature ??= position.signature ?? null;
    }
  }
}
normalizePositions();

function save() {
  const latest = loadState(paths.state);
  latest.copytrade = state.copytrade;
  saveState(paths.state, latest);
}

function dailyPnl() {
  const today = wibDate();
  if (!state.copytrade.dailyPnl || state.copytrade.dailyPnl.date !== today) {
    state.copytrade.dailyPnl = { date: today, realizedSol: 0 };
  }
  return state.copytrade.dailyPnl;
}

function recordDailyPnl(deltaSol) {
  const daily = dailyPnl();
  daily.realizedSol = Math.round((daily.realizedSol + (Number(deltaSol) || 0)) * 1e9) / 1e9;
  return daily.realizedSol;
}

function openPositions() {
  return Object.values(state.copytrade.positions);
}

function positionCostSol(position) {
  return (Number(position.costSol) || 0) + ((Number(position.gasLamports) || 0) / LAMPORTS);
}

function jupiterHeaders() {
  return {
    'Content-Type': 'application/json',
    ...(config.jupiterApiKey ? { 'x-api-key': config.jupiterApiKey } : {}),
  };
}

function trader() {
  if (!config.privateSecretKey) throw new Error('PRIVATE_SECRET_KEY is required in live mode.');
  const raw = config.privateSecretKey.trim();
  let secret;
  try { secret = raw.startsWith('[') ? Uint8Array.from(JSON.parse(raw)) : bs58.decode(raw); }
  catch { throw new Error('PRIVATE_SECRET_KEY must be base58 or a Solana JSON byte array.'); }
  return Keypair.fromSecretKey(secret);
}

export function setCopytradeConnection(conn) {
  connection = conn;
}

/**
 * Build the Jupiter Swap API v2 /order query params.
 * slippageBps, priorityFeeLamports and jitoTipLamports are sent explicitly.
 */
export function buildOrderParams({
  inputMint,
  outputMint,
  amount,
  taker = '',
  slippageBps,
  priorityFeeLamports,
  jitoTipLamports,
}) {
  const params = { inputMint, outputMint, amount: String(amount) };
  if (taker) params.taker = taker;
  if (Number.isFinite(Number(slippageBps))) params.slippageBps = String(Math.round(Number(slippageBps)));
  if (Number(priorityFeeLamports) > 0) params.priorityFeeLamports = String(Math.round(Number(priorityFeeLamports)));
  if (Number(jitoTipLamports) > 0) params.jitoTipLamports = String(Math.round(Number(jitoTipLamports)));
  return params;
}

async function quote(inputMint, outputMint, amount, options = {}) {
  const {
    taker = '',
    slippageBps = cfg.slippageBps,
    priorityFeeLamports = cfg.priorityFeeLamports,
    jitoTipLamports = cfg.jitoTipLamports,
  } = options;
  const url = new URL('/swap/v2/order', config.jupiterBaseUrl);
  url.search = new URLSearchParams(buildOrderParams({
    inputMint, outputMint, amount, taker, slippageBps, priorityFeeLamports, jitoTipLamports,
  }));
  const response = await fetchWithRetry(url, {
    headers: jupiterHeaders(),
    timeoutMs: 12_000,
    retries: 2,
    retryDelayMs: 250,
  });
  const result = await response.json();
  if (!result.outAmount || result.error || (taker && !result.transaction)) {
    throw new Error(result.errorMessage || result.error || 'No swap route is available.');
  }
  return result;
}

async function executeSwap(inputMint, outputMint, amount, options = {}) {
  const signer = trader();
  const order = await quote(inputMint, outputMint, amount, {
    ...options,
    taker: signer.publicKey.toBase58(),
  });
  const tx = VersionedTransaction.deserialize(Buffer.from(order.transaction, 'base64'));
  tx.sign([signer]);
  const response = await fetchWithRetry(`${config.jupiterBaseUrl}/swap/v2/execute`, {
    method: 'POST',
    headers: jupiterHeaders(),
    timeoutMs: 30_000,
    retries: 1,
    retryStatuses: [429],
    body: JSON.stringify({
      signedTransaction: Buffer.from(tx.serialize()).toString('base64'),
      requestId: order.requestId,
      lastValidBlockHeight: order.lastValidBlockHeight,
    }),
  });
  const result = await response.json();
  if (result.status !== 'Success') {
    throw new Error(result.error || `Swap failed (${result.status || 'unknown'}).`);
  }
  return {
    signature: result.signature,
    outAmount: result.outputAmountResult || order.outAmount,
    inAmount: result.totalInputAmount || order.inAmount,
  };
}

async function txFeeLamports(signature) {
  if (!connection || !signature) return null;
  try {
    const tx = await connection.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    });
    const fee = tx?.meta?.fee;
    return Number.isFinite(fee) ? fee : null;
  } catch {
    return null;
  }
}

async function closeTokenAccounts(mint) {
  if (!connection) return 0;
  const owner = trader();
  let closed = 0;
  try {
    const accounts = await connection.getParsedTokenAccountsByOwner(
      owner.publicKey, { mint: new PublicKey(mint) }, 'confirmed',
    );
    for (const account of accounts.value) {
      const amount = BigInt(account.account.data.parsed.info.tokenAmount.amount);
      if (amount > 0n) continue;
      try {
        const programId = new PublicKey(account.account.owner);
        const instruction = createCloseAccountInstruction(
          new PublicKey(account.pubkey), owner.publicKey, owner.publicKey, [], programId,
        );
        const signature = await sendAndConfirmTransaction(
          connection, new Transaction().add(instruction), [owner], { commitment: 'confirmed' },
        );
        closed++;
        console.log(`[copytrade][LIVE] closed empty ATA ${account.pubkey} tx=${signature}`);
      } catch (error) {
        console.warn(`[copytrade][LIVE] close ATA failed for ${account.pubkey}: ${error.message}`);
      }
    }
  } catch (error) {
    console.warn(`[copytrade][LIVE] close ATA lookup failed for ${mint}: ${error.message}`);
  }
  return closed;
}

function buyCount(mint) {
  const cutoff = Date.now() - cfg.screening.smartwalletBuyWindowMinutes * 60_000;
  const buys = (state.copytrade.smartwalletBuys[mint] || []).filter(at => at >= cutoff);
  state.copytrade.smartwalletBuys[mint] = buys;
  return buys.length;
}

function cooldownRemaining(mint) {
  const until = Number(state.copytrade.cooldowns[mint] || 0);
  return Math.max(0, until - Date.now());
}

async function screenBuy(mint, event, count) {
  const marketPromise = tokenMarketData(mint, { timeoutMs: 2_500, retries: 1 }).catch(() => null);
  const mintPromise = connection
    ? tokenSafety(mint, connection).catch(error => ({ error: error.message }))
    : Promise.resolve({ error: 'RPC connection unavailable' });

  let token;
  try {
    token = await tokenInfo(mint, { timeoutMs: 2_500, retries: 1 });
  } catch (error) {
    return { ok: false, reason: `token metadata failed: ${error.message}`, token: null };
  }

  const [market, mintInfo] = await Promise.all([marketPromise, mintPromise]);
  let topHolder = null;
  if (cfg.screening.maxTopHolderPercent > 0 && connection && mintInfo?.supply) {
    topHolder = await topHolderPercent(mint, connection, mintInfo.supply, mintInfo.decimals).catch(() => null);
  }

  const decision = evaluateScreening({
    token,
    market,
    mintInfo,
    topHolderPercent: topHolder,
    smartwalletBuys: count,
    screening: cfg.screening,
    now: Date.now(),
    targetBuySol: event.quoteSymbol === 'SOL' ? event.quoteAmount : null,
  });
  return { ...decision, token, market, mintInfo };
}

function createPosition({
  mint, targetSignature, tokenAmountRaw, costSol, entryPriceUsd,
  symbol, decimals, dryrun, botSignature = null, gasLamports = null,
}) {
  const now = Date.now();
  return {
    id: `${mint}:${targetSignature}:${now}`,
    mint,
    targetSignature,
    openedAt: now,
    dryrun,
    tokenAmountRaw: String(tokenAmountRaw),
    initialTokenAmountRaw: String(tokenAmountRaw),
    costSol,
    entryPriceUsd: entryPriceUsd ?? null,
    peakPriceUsd: entryPriceUsd ?? null,
    symbol: symbol ?? null,
    decimals: decimals ?? null,
    botSignature,
    gasLamports,
  };
}

function closePosition(position) {
  delete state.copytrade.positions[position.id];
  state.copytrade.cooldowns[position.mint] = Date.now() + cfg.cooldownHours * 3_600_000;
  save();
}

async function buy(event) {
  const mint = event.tokenMint;
  if (cooldownRemaining(mint)) return { status: 'skipped', reason: 'cooldown is active' };
  if (openPositions().some(position => position.mint === mint)) {
    return { status: 'skipped', reason: 'position already open for this token' };
  }
  if (!(cfg.minSolDeployPerToken > 0)) {
    return { status: 'skipped', reason: 'minSolDeployPerToken must be greater than zero' };
  }

  const spend = Math.floor(cfg.minSolDeployPerToken * LAMPORTS);
  const amountSol = spend / LAMPORTS;
  const daily = dailyPnl();

  pendingBuys++;
  try {
    const open = openPositions();
    const risk = evaluateRisk({
      openPositions: open,
      maxPositions: cfg.maxPositions,
      maxTotalExposureSol: maxTotalExposureSol(),
      dailyLossSol: daily.realizedSol,
      dailyLossLimitSol: cfg.dailyLossLimitSol,
      spendSol: amountSol,
      pendingPositions: pendingBuys - 1,
    });
    if (!risk.ok) return { status: 'skipped', reason: risk.reason };

    const count = buyCount(mint);
    const screening = await screenBuy(mint, event, count);
    const token = screening.token;
    if (!screening.ok) {
      return {
        status: 'skipped',
        reason: screening.reason,
        tokenSymbol: token?.symbol ?? event.tokenSymbol ?? null,
        tokenName: token?.name ?? event.tokenName ?? null,
        tokenDecimals: token?.decimals ?? event.tokenDecimals ?? null,
      };
    }

    const symbol = token?.symbol || null;
    const decimals = token?.decimals ?? event.tokenDecimals ?? null;
    const marketPrice = Number(screening.market?.priceUsd);
    const jupiterPrice = Number(token?.usdPrice);
    const entryPriceUsd = Number.isFinite(marketPrice) && marketPrice > 0
      ? marketPrice
      : (Number.isFinite(jupiterPrice) && jupiterPrice > 0 ? jupiterPrice : null);

    if (cfg.mode === 'dryrun') {
      const route = await quote(SOL, mint, spend, { slippageBps: cfg.slippageBps });
      const position = createPosition({
        mint,
        targetSignature: event.signature,
        tokenAmountRaw: route.outAmount,
        costSol: amountSol,
        entryPriceUsd,
        symbol,
        decimals,
        dryrun: true,
      });
      state.copytrade.positions[position.id] = position;
      save();
      console.log(`[copytrade][DRYRUN] BUY ${amountSol} SOL -> ${mint}; estimated output=${route.outAmount} raw units`);
      return {
        status: 'dryrun_quoted',
        action: 'BUY',
        solAmountIn: amountSol,
        tokenAmountOut: route.outAmount,
        tokenSymbol: symbol,
        tokenName: token?.name ?? null,
        tokenDecimals: decimals,
        positionId: position.id,
        entryPriceUsd,
        token,
        notify: true,
      };
    }

    if (!connection) throw new Error('RPC connection is not ready.');
    const owner = trader();
    const balance = await connection.getBalance(owner.publicKey, 'confirmed');
    const reserve = (cfg.minSolOpen + cfg.gasReserve) * LAMPORTS;
    if (balance - spend < reserve) {
      throw new Error(`Insufficient SOL balance: ${(reserve / LAMPORTS).toFixed(4)} SOL must remain`);
    }

    const result = await executeSwap(SOL, mint, spend, {
      slippageBps: cfg.slippageBps,
      priorityFeeLamports: cfg.priorityFeeLamports,
      jitoTipLamports: cfg.jitoTipLamports,
    });
    const gasLamports = await txFeeLamports(result.signature);
    const position = createPosition({
      mint,
      targetSignature: event.signature,
      tokenAmountRaw: result.outAmount,
      costSol: amountSol,
      entryPriceUsd,
      symbol,
      decimals,
      dryrun: false,
      botSignature: result.signature,
      gasLamports,
    });
    state.copytrade.positions[position.id] = position;
    save();
    console.log(`[copytrade][LIVE] BUY ${mint} tx=${result.signature}`);
    return {
      status: 'executed',
      action: 'BUY',
      solAmountIn: amountSol,
      tokenAmountOut: result.outAmount,
      tokenSymbol: symbol,
      tokenName: token?.name ?? null,
      tokenDecimals: decimals,
      botSignature: result.signature,
      positionId: position.id,
      entryPriceUsd,
      gasLamports,
      slippageBps: cfg.slippageBps,
      priorityFeeLamports: cfg.priorityFeeLamports,
      jitoTipLamports: cfg.jitoTipLamports,
      token,
      notify: true,
    };
  } finally {
    pendingBuys--;
  }
}

/**
 * Sell a percentage of one bot position.
 * Returns a result object; on live failure the position stays open so the exit monitor retries.
 */
async function sellPosition(position, percent, reason) {
  const fraction = Math.max(0, Math.min(100, Number(percent)));
  if (!(fraction > 0)) return { status: 'skipped', reason: 'sell percent is zero', exitReason: reason };
  if (!state.copytrade.positions[position.id]) {
    return { status: 'skipped', reason: 'no bot position exists', exitReason: reason };
  }

  const tracked = BigInt(position.tokenAmountRaw || '0');
  if (tracked <= 0n) {
    closePosition(position);
    return { status: 'empty_balance', tokenAmountIn: '0', exitReason: reason };
  }

  const costBasis = positionCostSol(position) * (fraction / 100);

  if (position.dryrun) {
    const amount = fraction >= 100 ? tracked : scaleAmount(tracked, fraction);
    if (amount <= 0n) return { status: 'skipped', reason: 'sell amount is zero', exitReason: reason };
    let route = null;
    let quoteError = null;
    try {
      route = await quote(position.mint, SOL, amount.toString(), { slippageBps: cfg.sellSlippageBps });
    } catch (error) {
      quoteError = error.message;
      console.warn(`[copytrade][DRYRUN] SELL quote unavailable for ${position.mint}: ${error.message}`);
    }
    const proceedsRaw = route?.outAmount ?? null;
    const solReceived = proceedsRaw != null ? rawToUi(proceedsRaw, 9) : null;
    const realizedPnlSol = solReceived != null ? solReceived - costBasis : null;
    const realizedPnlPct = realizedPnlSol != null && costBasis > 0 ? (realizedPnlSol / costBasis) * 100 : null;

    if (fraction >= 100 || tracked - amount <= 0n) {
      closePosition(position);
    } else {
      position.tokenAmountRaw = (tracked - amount).toString();
      position.costSol = Math.max(0, position.costSol - position.costSol * (fraction / 100));
      position.gasLamports = Math.round((position.gasLamports ?? 0) * (1 - fraction / 100));
      save();
    }
    const result = {
      status: 'dryrun_simulated',
      tokenAmountIn: amount.toString(),
      solAmountOut: proceedsRaw,
      costBasisSol: costBasis,
      realizedPnlSol,
      realizedPnlPct,
      exitReason: reason,
      quoteError,
      notify: true,
    };
    if (realizedPnlSol != null) result.dailyPnlSol = recordDailyPnl(realizedPnlSol);
    save();
    console.log(`[copytrade][DRYRUN] SELL ${fraction.toFixed(2)}% ${position.mint}${reason ? ` (${reason})` : ''}`);
    return result;
  }

  if (!connection) throw new Error('RPC connection is not ready.');
  const owner = trader();
  const accounts = await connection.getParsedTokenAccountsByOwner(
    owner.publicKey, { mint: new PublicKey(position.mint) }, 'confirmed',
  );
  const walletBalance = accounts.value.reduce(
    (sum, account) => sum + BigInt(account.account.data.parsed.info.tokenAmount.amount), 0n,
  );
  if (walletBalance <= 0n) {
    closePosition(position);
    console.log(`[copytrade][LIVE] SELL ${position.mint}: token balance is already zero`);
    return { status: 'empty_balance', tokenAmountIn: '0', exitReason: reason, notify: true };
  }

  const expected = fraction >= 100 ? tracked : scaleAmount(tracked, fraction);
  const amount = fraction >= 100 ? walletBalance : (expected > walletBalance ? walletBalance : expected);
  if (amount <= 0n) return { status: 'skipped', reason: 'sell amount is zero', exitReason: reason };

  const result = await executeSwap(position.mint, SOL, amount.toString(), {
    slippageBps: cfg.sellSlippageBps,
    priorityFeeLamports: cfg.priorityFeeLamports,
    jitoTipLamports: cfg.jitoTipLamports,
  });

  const solReceived = rawToUi(result.outAmount, 9);
  const sellGasLamports = await txFeeLamports(result.signature);

  let ataRentLamports = 0;
  const remaining = tracked > amount ? tracked - amount : 0n;
  if (fraction >= 100 || remaining <= 0n) {
    closePosition(position);
    const closed = await closeTokenAccounts(position.mint);
    ataRentLamports = closed * ATA_RENT_LAMPORTS;
  } else {
    position.tokenAmountRaw = remaining.toString();
    position.costSol = Math.max(0, position.costSol - position.costSol * (fraction / 100));
    position.gasLamports = Math.round((position.gasLamports ?? 0) * (1 - fraction / 100));
    save();
  }

  const feeSol = (Number(sellGasLamports) || 0) / LAMPORTS;
  const rentSol = ataRentLamports / LAMPORTS;
  const realizedPnlSol = solReceived - costBasis - feeSol + rentSol;
  const realizedPnlPct = costBasis > 0 ? (realizedPnlSol / costBasis) * 100 : null;
  const dailyPnlSol = recordDailyPnl(realizedPnlSol);
  save();
  console.log(`[copytrade][LIVE] SELL ${fraction.toFixed(2)}% ${position.mint}${reason ? ` (${reason})` : ''} tx=${result.signature}`);
  return {
    status: 'executed',
    tokenAmountIn: amount.toString(),
    solAmountOut: result.outAmount,
    botSignature: result.signature,
    costBasisSol: costBasis,
    realizedPnlSol,
    realizedPnlPct,
    gasLamports: sellGasLamports,
    ataRentLamports,
    exitReason: reason,
    dailyPnlSol,
    notify: true,
  };
}

async function mirrorSell(event) {
  const positions = openPositions().filter(position => position.mint === event.tokenMint);
  if (!positions.length) {
    return { status: 'skipped', reason: 'no bot position exists', action: 'SELL', notify: false };
  }
  const percent = event.soldPercent == null ? 100 : (event.soldAll ? 100 : Math.max(0, Math.min(100, event.soldPercent)));
  if (!(percent > 0)) return { status: 'skipped', reason: 'target sold percent is zero', action: 'SELL' };

  let lastFailure = null;
  for (const position of [...positions]) {
    try {
      const result = await sellPosition(position, percent, 'target_sell');
      if (['executed', 'dryrun_simulated', 'empty_balance'].includes(result.status)) return result;
      lastFailure = result;
    } catch (error) {
      lastFailure = { status: 'failed', reason: error.message, exitReason: 'target_sell' };
    }
  }
  return lastFailure || { status: 'failed', reason: 'sell did not execute', action: 'SELL' };
}

async function copytradeHistory(base, result, token, tokenDecimals) {
  const recordedAt = new Date().toISOString();
  const solReceived = result.solAmountOut != null ? rawToUi(result.solAmountOut, 9) : null;
  const valueSol = result.solAmountIn ?? solReceived;
  const [metadata, market, solUsd] = await Promise.all([
    token ? Promise.resolve(token) : tokenInfo(base.tokenMint, { timeoutMs: 2_000, retries: 0 }).catch(() => null),
    tokenMarketData(base.tokenMint, { timeoutMs: 2_500, retries: 0 }).catch(() => null),
    valueSol != null ? solPriceUsd() : Promise.resolve(0),
  ]);
  const decimals = tokenDecimals ?? metadata?.decimals ?? null;
  const rawAmount = result.tokenAmountOut ?? result.tokenAmountIn ?? null;
  const tokenAmount = rawAmount != null && decimals != null ? rawToUi(rawAmount, decimals) : null;
  const entryPriceSol = tokenAmount > 0 && result.solAmountIn != null ? result.solAmountIn / tokenAmount : null;
  return {
    ...base,
    mode: base.mode,
    action: base.action,
    status: result.status,
    exitReason: result.exitReason ?? base.exitReason ?? null,
    trigger: base.trigger ?? null,
    botSignature: result.botSignature ?? null,
    recordedAt,
    tokenMint: base.tokenMint,
    tokenSymbol: metadata?.symbol ?? base.tokenSymbol ?? null,
    tokenName: metadata?.name ?? base.tokenName ?? null,
    tokenDecimals: decimals,
    tokenAmount: tokenAmount,
    tokenAmountRaw: rawAmount,
    tokenAmountIn: result.tokenAmountIn ?? null,
    tokenAmountOut: result.tokenAmountOut ?? null,
    solSpent: result.solAmountIn ?? null,
    solAmountIn: result.solAmountIn ?? null,
    solReceived,
    solAmountOut: result.solAmountOut ?? null,
    costBasisSol: result.costBasisSol ?? null,
    realizedPnlSol: result.realizedPnlSol ?? null,
    realizedPnlPct: result.realizedPnlPct ?? null,
    gasLamports: result.gasLamports ?? null,
    ataRentLamports: result.ataRentLamports ?? null,
    valueUsd: Number.isFinite(solUsd) && solUsd > 0 ? valueSol * solUsd : null,
    entryPriceSol,
    marketPriceUsd: market?.priceUsd ?? metadata?.usdPrice ?? null,
    marketCapUsd: market?.marketCapUsd ?? metadata?.mcap ?? null,
    liquidityUsd: market?.liquidityUsd ?? metadata?.liquidity ?? null,
    tvlUsd: market?.liquidityUsd ?? null,
    tvlPoolAddress: market?.pairAddress ?? null,
    tvlDex: market?.dexId ?? null,
    firstPoolCreatedAt: metadata?.firstPool?.createdAt ?? null,
  };
}

export async function handleCopytrade(event) {
  if (!cfg.monitorWallet || event.wallet !== cfg.monitorWallet) return null;
  const base = {
    mode: cfg.mode,
    targetWallet: event.wallet,
    targetSignature: event.signature,
    action: event.type,
    tokenMint: event.tokenMint,
    tokenSymbol: event.tokenSymbol,
    tokenName: event.tokenName,
    targetTokenAmount: event.tokenAmount,
    targetQuoteAmount: event.quoteAmount,
    targetQuoteSymbol: event.quoteSymbol,
    targetSoldPercent: event.soldPercent,
    tradeTime: new Date(event.timestamp).toISOString(),
  };
  if (event.copytradeEligible === false) {
    try { appendJournal({ ...base, status: 'ignored_backfill' }); }
    catch (error) { console.error(`[journal] Could not write backfill ${event.tokenMint}: ${error.message}`); }
    return null;
  }

  if (event.type === 'BUY') {
    const buys = state.copytrade.smartwalletBuys[event.tokenMint] ||= [];
    buys.push(Date.now());
    save();
  }

  let rawResult;
  if (event.type === 'BUY') {
    try { rawResult = await buy(event); }
    catch (error) { rawResult = { status: 'failed', reason: error.message, action: 'BUY' }; }
  } else if (event.type === 'SELL') {
    try { rawResult = await mirrorSell(event); }
    catch (error) { rawResult = { status: 'failed', reason: error.message, action: 'SELL' }; }
  } else {
    return null;
  }

  const { token, notify = true, ...outcome } = rawResult;
  try { appendJournal({ ...base, ...outcome }); }
  catch (error) { console.error(`[journal] Could not write ${event.type} ${event.tokenMint}: ${error.message}`); }

  const okStatuses = ['executed', 'dryrun_quoted', 'dryrun_simulated'];
  let history = null;
  if (okStatuses.includes(outcome.status)) {
    history = await copytradeHistory(base, { ...outcome, notify }, token, event.tokenDecimals);
    try { appendHistory(history); }
    catch (error) { console.error(`[history] Could not write ${event.type} ${event.tokenMint}: ${error.message}`); }
  }

  const response = history ? { ...history, notify } : { ...base, ...outcome, notify };
  console.log(`[copytrade] ${event.type} ${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ''}`);
  return response;
}

/**
 * Independent exit monitor: stop loss, trailing stop, time stop, liquidity exit.
 * Runs regardless of what the target wallet does.
 */
export async function runExitChecks(now = Date.now()) {
  if (exitInFlight) return { checked: 0, actions: [], failures: [] };
  exitInFlight = true;
  try {
    const positions = openPositions();
    if (!positions.length) return { checked: 0, actions: [], failures: [] };

    const markets = await tokenMarketDataBatch(positions.map(position => position.mint));
    const actions = [];
    const failures = [];

    for (const snapshot of positions) {
      const position = state.copytrade.positions[snapshot.id];
      if (!position) continue; // closed by a concurrent target sell
      const market = markets.get(position.mint) || null;

      if (!(Number(position.entryPriceUsd) > 0) && Number.isFinite(market?.priceUsd) && market.priceUsd > 0) {
        position.entryPriceUsd = market.priceUsd;
        position.peakPriceUsd = market.priceUsd;
        save();
        console.warn(`[exit] entry price was missing for ${position.mint}; baseline set at ${market.priceUsd} USD`);
      }

      const decision = evaluateExit(position, market, cfg.exit, now);
      if (decision.peakPriceUsd != null && decision.peakPriceUsd !== position.peakPriceUsd) {
        position.peakPriceUsd = decision.peakPriceUsd;
        save();
      }
      if (decision.action !== 'sell') continue;

      const base = {
        mode: cfg.mode,
        targetWallet: cfg.monitorWallet,
        targetSignature: position.targetSignature,
        action: 'SELL',
        tokenMint: position.mint,
        tokenSymbol: position.symbol,
        targetSoldPercent: null,
        tradeTime: new Date(now).toISOString(),
        trigger: 'exit_monitor',
        exitReason: decision.reason,
        pnlPctAtTrigger: decision.pnlPct ?? null,
      };

      let result;
      try { result = await sellPosition(position, decision.percent, decision.reason); }
      catch (error) { result = { status: 'failed', reason: error.message, exitReason: decision.reason }; }

      const { token, notify = true, ...outcome } = result;
      try { appendJournal({ ...base, ...outcome }); }
      catch (error) { console.error(`[journal] Could not write exit ${position.mint}: ${error.message}`); }

      if (['executed', 'dryrun_simulated'].includes(outcome.status)) {
        const history = await copytradeHistory(base, outcome, token, position.decimals);
        try { appendHistory(history); }
        catch (error) { console.error(`[history] Could not write exit ${position.mint}: ${error.message}`); }
        console.log(`[exit] ${decision.reason} closed ${position.mint} status=${outcome.status}`);
        actions.push({ ...history, notify });
      } else {
        console.warn(`[exit] ${decision.reason} failed for ${position.mint}: ${outcome.reason || outcome.status}`);
        failures.push({ ...base, ...outcome, notify });
      }
    }

    return { checked: positions.length, actions, failures };
  } finally {
    exitInFlight = false;
  }
}

/**
 * Startup reconciliation: sync open positions with actual wallet balances
 * and report untracked token balances.
 */
export async function reconcilePositions() {
  if (!connection) return { checked: 0, closed: 0, untracked: [] };
  if (cfg.mode !== 'live') return { checked: 0, closed: 0, untracked: [] };

  const owner = trader();
  let closed = 0;
  let checked = 0;

  for (const position of openPositions()) {
    if (position.dryrun) continue;
    checked++;
    try {
      const accounts = await connection.getParsedTokenAccountsByOwner(
        owner.publicKey, { mint: new PublicKey(position.mint) }, 'confirmed',
      );
      const balance = accounts.value.reduce(
        (sum, account) => sum + BigInt(account.account.data.parsed.info.tokenAmount.amount), 0n,
      );
      if (balance <= 0n) {
        delete state.copytrade.positions[position.id];
        save();
        closed++;
        appendJournal({
          mode: cfg.mode,
          targetWallet: cfg.monitorWallet,
          targetSignature: position.targetSignature,
          action: 'SELL',
          tokenMint: position.mint,
          tokenSymbol: position.symbol,
          status: 'reconciled_zero_balance',
          reason: 'wallet token balance is zero on startup',
          notify: false,
        });
        console.warn(`[reconcile] closed ghost position ${position.mint} (zero balance)`);
      } else if (position.tokenAmountRaw !== balance.toString()) {
        position.tokenAmountRaw = balance.toString();
        save();
      }
    } catch (error) {
      console.warn(`[reconcile] could not check ${position.mint}: ${error.message}`);
    }
  }

  const untracked = [];
  const trackedMints = new Set(openPositions().map(position => position.mint));
  const quoteMints = new Set([config.solMint, config.usdcMint, config.usdtMint]);
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    try {
      const accounts = await connection.getParsedTokenAccountsByOwner(owner.publicKey, { programId }, 'confirmed');
      for (const account of accounts.value) {
        const info = account.account.data.parsed.info;
        const mint = info.mint;
        const amount = BigInt(info.tokenAmount.amount);
        if (amount <= 0n || quoteMints.has(mint) || trackedMints.has(mint)) continue;
        if (untracked.some(item => item.mint === mint)) continue;
        const item = { mint, rawAmount: amount.toString(), uiAmount: info.tokenAmount.uiAmountString, decimals: info.tokenAmount.decimals };
        untracked.push(item);
        appendJournal({
          id: `${cfg.mode}:reconcile:untracked:${mint}:${wibDate()}`,
          mode: cfg.mode,
          targetWallet: cfg.monitorWallet,
          targetSignature: null,
          action: 'WARN',
          tokenMint: mint,
          status: 'untracked_balance',
          reason: 'token balance found on startup without an open position',
          tokenAmountRaw: item.rawAmount,
          tokenDecimals: item.decimals,
          notify: false,
        });
        console.warn(`[reconcile] untracked balance ${mint} amount=${item.rawAmount}`);
      }
    } catch (error) {
      console.warn(`[reconcile] could not scan token accounts: ${error.message}`);
    }
  }

  return { checked, closed, untracked };
}

export function copytradeStatus() {
  const positions = openPositions();
  return {
    mode: cfg.mode,
    monitorWallet: cfg.monitorWallet,
    positions: positions.length,
    maxPositions: cfg.maxPositions,
    exposureSol: Math.round(positions.reduce((sum, position) => sum + positionCostSol(position), 0) * 1e9) / 1e9,
    maxTotalExposureSol: maxTotalExposureSol(),
    dailyPnlSol: dailyPnl().realizedSol,
    open: positions.map(position => ({
      id: position.id,
      mint: position.mint,
      symbol: position.symbol,
      tokenAmountRaw: position.tokenAmountRaw,
      costSol: position.costSol,
      entryPriceUsd: position.entryPriceUsd,
      peakPriceUsd: position.peakPriceUsd,
      openedAt: position.openedAt,
      dryrun: Boolean(position.dryrun),
    })),
  };
}
