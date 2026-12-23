import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateExit, evaluateRisk, evaluateScreening, scaleAmount } from '../src/rules.js';
import { num } from '../src/config.js';
import { buildOrderParams } from '../src/copytrade.js';
import { formatCopytradeEvent } from '../src/trade-format.js';

const NOW = Date.parse('2026-12-23T08:00:00Z');
const token = createdAt => ({ firstPool: { createdAt: new Date(createdAt).toISOString() } });
const fullScreening = (overrides = {}) => ({
  minTokenAgeMinutes: 5,
  maxTokenAgeHours: 24,
  minSmartwalletBuys: 2,
  smartwalletBuyWindowMinutes: 60,
  minLiquidityUsd: 15_000,
  minMarketCapUsd: 0,
  maxMarketCapUsd: 0,
  minTargetBuySol: 0,
  maxTargetBuySol: 0,
  requireMintAuthorityRevoked: true,
  requireFreezeAuthorityRevoked: true,
  maxTopHolderPercent: 0,
  ...overrides,
});
const goodInput = (overrides = {}) => ({
  token: token(NOW - 30 * 60_000),
  market: { priceUsd: 0.001, liquidityUsd: 50_000, marketCapUsd: 1_000_000 },
  mintInfo: { decimals: 6, supply: '1000000000000', mintAuthority: null, freezeAuthority: null },
  topHolderPercent: 10,
  smartwalletBuys: 2,
  screening: fullScreening(),
  now: NOW,
  targetBuySol: 1,
  ...overrides,
});

test('num falls back on null, undefined, and empty string', () => {
  assert.equal(num(null, 0.01), 0.01);
  assert.equal(num(undefined, 0.01), 0.01);
  assert.equal(num('', 0.01), 0.01);
  assert.equal(num('0.5', 0.01), 0.5);
  assert.equal(num('abc', 0.01), 0.01);
  assert.equal(num(0, 0.01), 0);
});

test('screening accepts a healthy token', () => {
  const result = evaluateScreening(goodInput());
  assert.equal(result.ok, true);
});

test('screening rejects missing metadata, missing age, and too-young/too-old tokens', () => {
  assert.equal(evaluateScreening(goodInput({ token: null })).reason, 'token metadata unavailable from Jupiter');
  assert.equal(evaluateScreening(goodInput({ token: { firstPool: {} } })).reason, 'token age unavailable from Jupiter');
  assert.match(evaluateScreening(goodInput({ token: token(NOW - 2 * 60_000) })).reason, /too young/);
  assert.match(evaluateScreening(goodInput({ token: token(NOW - 25 * 3_600_000) })).reason, /maximum age/);
});

test('screening enforces smart wallet buys, liquidity, market cap, and target buy size', () => {
  assert.match(evaluateScreening(goodInput({ smartwalletBuys: 1 })).reason, /smartwallet buys 1\/2/);
  assert.match(evaluateScreening(goodInput({ market: { liquidityUsd: 10_000 } })).reason, /liquidity/);
  assert.equal(evaluateScreening(goodInput({ market: null })).reason, 'liquidity data unavailable');
  assert.match(evaluateScreening(goodInput({ screening: fullScreening({ minMarketCapUsd: 2_000_000 }) })).reason, /market cap/);
  assert.match(evaluateScreening(goodInput({ screening: fullScreening({ maxMarketCapUsd: 500_000 }) })).reason, /market cap/);
  assert.match(evaluateScreening(goodInput({ screening: fullScreening({ minTargetBuySol: 2 }) })).reason, /target buy/);
  assert.match(evaluateScreening(goodInput({ screening: fullScreening({ maxTargetBuySol: 0.5 }) })).reason, /target buy/);
});

test('screening enforces mint authority, freeze authority, and top holder limits', () => {
  const activeMint = { decimals: 6, supply: '1', mintAuthority: 'abc', freezeAuthority: null };
  const activeFreeze = { decimals: 6, supply: '1', mintAuthority: null, freezeAuthority: 'abc' };
  assert.equal(evaluateScreening(goodInput({ mintInfo: activeMint })).reason, 'mint authority is still active');
  assert.equal(evaluateScreening(goodInput({ mintInfo: activeFreeze })).reason, 'freeze authority is still active');
  assert.equal(evaluateScreening(goodInput({ mintInfo: { error: 'rpc down' } })).reason, 'mint account data unavailable');
  assert.match(evaluateScreening(goodInput({ screening: fullScreening({ maxTopHolderPercent: 5 }), topHolderPercent: 20 })).reason, /top holder/);
  assert.equal(evaluateScreening(goodInput({ screening: fullScreening({ maxTopHolderPercent: 5 }), topHolderPercent: null })).reason, 'top holder data unavailable');
});

test('exit monitor triggers stop loss, trailing stop, time stop, and liquidity exit', () => {
  const base = { openedAt: NOW - 10 * 60_000, entryPriceUsd: 1, peakPriceUsd: 1 };
  const exit = { stopLossPercent: 30, trailingStopPercent: 25, trailingActivatePercent: 20, timeStopMinutes: 30, minLiquidityUsd: 0 };

  const sl = evaluateExit(base, { priceUsd: 0.69, liquidityUsd: 100_000 }, exit, NOW);
  assert.equal(sl.action, 'sell');
  assert.equal(sl.reason, 'stop_loss');

  // Peak at 1.5 (+50%) then drops 25% from peak -> trailing stop
  const trailing = evaluateExit({ ...base, peakPriceUsd: 1.5 }, { priceUsd: 1.1, liquidityUsd: 100_000 }, exit, NOW);
  assert.equal(trailing.action, 'sell');
  assert.equal(trailing.reason, 'trailing_stop');

  // Peak gain below activation -> no trailing stop
  const noTrailing = evaluateExit({ ...base, peakPriceUsd: 1.1 }, { priceUsd: 0.85, liquidityUsd: 100_000 }, { ...exit, stopLossPercent: 0 }, NOW);
  assert.equal(noTrailing.action, 'hold');

  const timed = evaluateExit({ ...base, openedAt: NOW - 31 * 60_000 }, { priceUsd: 1.01, liquidityUsd: 100_000 }, exit, NOW);
  assert.equal(timed.action, 'sell');
  assert.equal(timed.reason, 'time_stop');

  const liquidity = evaluateExit(base, { priceUsd: 1.0, liquidityUsd: 1_000 }, { ...exit, timeStopMinutes: 0, minLiquidityUsd: 5_000 }, NOW);
  assert.equal(liquidity.action, 'sell');
  assert.equal(liquidity.reason, 'liquidity_exit');

  // Missing price still triggers liquidity exit, otherwise holds
  const missingPrice = evaluateExit(base, { priceUsd: null, liquidityUsd: 100_000 }, exit, NOW);
  assert.equal(missingPrice.action, 'hold');
  const missingPriceLowLiq = evaluateExit(base, { priceUsd: null, liquidityUsd: 1_000 }, { ...exit, minLiquidityUsd: 5_000 }, NOW);
  assert.equal(missingPriceLowLiq.action, 'sell');
});

test('exit monitor tracks a new peak and never sells for a positive move', () => {
  const result = evaluateExit(
    { openedAt: NOW, entryPriceUsd: 1, peakPriceUsd: 1 },
    { priceUsd: 1.4, liquidityUsd: 100_000 },
    { stopLossPercent: 30, trailingStopPercent: 25, trailingActivatePercent: 20, timeStopMinutes: 30, minLiquidityUsd: 0 },
    NOW,
  );
  assert.equal(result.action, 'hold');
  assert.equal(result.peakPriceUsd, 1.4);
});

test('risk caps enforce max positions, total exposure, and daily loss limit', () => {
  assert.equal(evaluateRisk({ openPositions: [], maxPositions: 2, spendSol: 1, pendingPositions: 0 }).ok, true);
  assert.match(evaluateRisk({ openPositions: [{}, {}], maxPositions: 2, spendSol: 1 }).reason, /max positions/);
  assert.match(evaluateRisk({ openPositions: [{ costSol: 1.5 }], maxPositions: 3, maxTotalExposureSol: 2, spendSol: 1 }).reason, /total exposure/);
  assert.match(evaluateRisk({ openPositions: [], maxPositions: 3, dailyLossSol: -0.11, dailyLossLimitSol: 0.1, spendSol: 1 }).reason, /daily loss limit/);
  assert.equal(evaluateRisk({ openPositions: [], maxPositions: 3, dailyLossSol: 0.5, dailyLossLimitSol: 0.1, spendSol: 1 }).ok, true);
});

test('scaleAmount rounds down and handles bounds', () => {
  assert.equal(scaleAmount('1000000000', 25), 250000000n);
  assert.equal(scaleAmount('999999999', 33.33), 333299999n);
  assert.equal(scaleAmount('1000', 100), 1000n);
  assert.equal(scaleAmount('1000', 0), 0n);
});

test('buildOrderParams sends explicit Jupiter swap v2 params', () => {
  const params = buildOrderParams({
    inputMint: 'So11111111111111111111111111111111111111112',
    outputMint: 'Token1111111111111111111111111111111111111',
    amount: 1000000,
    taker: 'Wallet1111111111111111111111111111111111111',
    slippageBps: 500,
    priorityFeeLamports: 200000,
    jitoTipLamports: 0,
  });
  assert.equal(params.slippageBps, '500');
  assert.equal(params.priorityFeeLamports, '200000');
  assert.equal(params.jitoTipLamports, undefined);
  assert.equal(params.amount, '1000000');
  assert.equal(params.taker, 'Wallet1111111111111111111111111111111111111');
});

test('copytrade notification shows dynamic SELL title, reason, exit reason, and PnL', () => {
  const skipped = formatCopytradeEvent({
    mode: 'dryrun', action: 'BUY', status: 'skipped', reason: 'liquidity $1,000 below minimum $15,000',
    tokenMint: 'Mint1111111111111111111111111111111111111111', tokenSymbol: 'TEST',
  });
  assert.match(skipped, /BUY SKIPPED TEST/);
  assert.match(skipped, /Reason: liquidity/);

  const exit = formatCopytradeEvent({
    mode: 'live', action: 'SELL', status: 'executed', tokenMint: 'Mint1111111111111111111111111111111111111111',
    tokenSymbol: 'TEST', targetSoldPercent: null, exitReason: 'trailing_stop', trigger: 'exit_monitor',
    solReceived: 1.2, costBasisSol: 1, realizedPnlSol: 0.19, realizedPnlPct: 19, gasLamports: 5000,
  });
  assert.match(exit, /LIVE \| SELL TEST/);
  assert.match(exit, /Exit reason: trailing_stop/);
  assert.match(exit, /Realized PnL \(net of fees\): \+0\.19 SOL \(\+19%\)/);
  assert.doesNotMatch(exit, /SELL ALL/);
});
