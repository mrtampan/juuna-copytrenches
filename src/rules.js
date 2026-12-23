// Pure decision functions for screening, exits, and risk caps.
// Keeping them free of I/O makes the trading rules testable.

function fmt(value) {
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 4 });
}

/**
 * Decide whether a target BUY signal passes the screening rules.
 */
export function evaluateScreening({
  token,
  market,
  mintInfo,
  topHolderPercent,
  smartwalletBuys = 0,
  screening = {},
  now = Date.now(),
  targetBuySol = null,
}) {
  if (!token) return { ok: false, reason: 'token metadata unavailable from Jupiter' };

  const createdAt = Date.parse(token?.firstPool?.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) {
    return { ok: false, reason: 'token age unavailable from Jupiter' };
  }
  const ageMinutes = Math.max(0, (now - createdAt) / 60_000);
  if (ageMinutes < screening.minTokenAgeMinutes) {
    return { ok: false, reason: `token is too young (${ageMinutes.toFixed(1)} minutes)` };
  }
  if (ageMinutes > screening.maxTokenAgeHours * 60) {
    return { ok: false, reason: `token exceeds the maximum age (${(ageMinutes / 60).toFixed(1)} hours)` };
  }

  if (screening.minSmartwalletBuys > 0 && smartwalletBuys < screening.minSmartwalletBuys) {
    return { ok: false, reason: `smartwallet buys ${smartwalletBuys}/${screening.minSmartwalletBuys} in the configured window` };
  }

  if (screening.minLiquidityUsd > 0) {
    if (!market || !Number.isFinite(market.liquidityUsd)) {
      return { ok: false, reason: 'liquidity data unavailable' };
    }
    if (market.liquidityUsd < screening.minLiquidityUsd) {
      return { ok: false, reason: `liquidity $${fmt(market.liquidityUsd)} below minimum $${fmt(screening.minLiquidityUsd)}` };
    }
  }

  if (screening.minMarketCapUsd > 0) {
    if (!Number.isFinite(market?.marketCapUsd)) return { ok: false, reason: 'market cap data unavailable' };
    if (market.marketCapUsd < screening.minMarketCapUsd) {
      return { ok: false, reason: `market cap $${fmt(market.marketCapUsd)} below minimum $${fmt(screening.minMarketCapUsd)}` };
    }
  }

  if (screening.maxMarketCapUsd > 0) {
    if (!Number.isFinite(market?.marketCapUsd)) return { ok: false, reason: 'market cap data unavailable' };
    if (market.marketCapUsd > screening.maxMarketCapUsd) {
      return { ok: false, reason: `market cap $${fmt(market.marketCapUsd)} above maximum $${fmt(screening.maxMarketCapUsd)}` };
    }
  }

  if (screening.requireMintAuthorityRevoked) {
    if (!mintInfo || mintInfo.error) return { ok: false, reason: 'mint account data unavailable' };
    if (mintInfo.mintAuthority) return { ok: false, reason: 'mint authority is still active' };
  }

  if (screening.requireFreezeAuthorityRevoked) {
    if (!mintInfo || mintInfo.error) return { ok: false, reason: 'mint account data unavailable' };
    if (mintInfo.freezeAuthority) return { ok: false, reason: 'freeze authority is still active' };
  }

  if (screening.maxTopHolderPercent > 0) {
    if (!Number.isFinite(topHolderPercent)) return { ok: false, reason: 'top holder data unavailable' };
    if (topHolderPercent > screening.maxTopHolderPercent) {
      return { ok: false, reason: `top holder owns ${topHolderPercent.toFixed(2)}% (max ${screening.maxTopHolderPercent}%)` };
    }
  }

  if (targetBuySol != null && Number.isFinite(targetBuySol)) {
    if (screening.minTargetBuySol > 0 && targetBuySol < screening.minTargetBuySol) {
      return { ok: false, reason: `target buy ${fmt(targetBuySol)} SOL below minimum ${fmt(screening.minTargetBuySol)} SOL` };
    }
    if (screening.maxTargetBuySol > 0 && targetBuySol > screening.maxTargetBuySol) {
      return { ok: false, reason: `target buy ${fmt(targetBuySol)} SOL above maximum ${fmt(screening.maxTargetBuySol)} SOL` };
    }
  }

  return { ok: true, ageMinutes };
}

/**
 * Decide whether an open position should be closed by the independent exit rules.
 * Always returns the updated peak price so the caller can persist it.
 */
export function evaluateExit(position, market, exit = {}, now = Date.now()) {
  const entry = Number(position?.entryPriceUsd);
  const price = Number(market?.priceUsd);
  const previousPeak = Number(position?.peakPriceUsd);

  let peak = Number.isFinite(previousPeak) && previousPeak > 0 ? previousPeak : null;
  if (Number.isFinite(entry) && entry > 0) peak = peak == null ? entry : Math.max(peak, entry);
  if (Number.isFinite(price) && price > 0) peak = peak == null ? price : Math.max(peak, price);

  const result = { action: 'hold', peakPriceUsd: peak };

  const liquidityExit = exit.minLiquidityUsd > 0
    && Number.isFinite(market?.liquidityUsd)
    && market.liquidityUsd < exit.minLiquidityUsd;

  if (!(Number.isFinite(entry) && entry > 0) || !(Number.isFinite(price) && price > 0)) {
    if (liquidityExit) {
      return { ...result, action: 'sell', percent: 100, reason: 'liquidity_exit', liquidityUsd: market.liquidityUsd };
    }
    return { ...result, reason: 'price unavailable' };
  }

  const pnlPct = (price / entry - 1) * 100;
  result.pnlPct = pnlPct;

  if (exit.stopLossPercent > 0 && pnlPct <= -exit.stopLossPercent) {
    return { ...result, action: 'sell', percent: 100, reason: 'stop_loss', thresholdPercent: -exit.stopLossPercent };
  }

  if (exit.trailingStopPercent > 0 && peak > 0) {
    const peakGainPct = (peak / entry - 1) * 100;
    const drawdownPct = (1 - price / peak) * 100;
    if (peakGainPct >= (exit.trailingActivatePercent || 0) && drawdownPct >= exit.trailingStopPercent) {
      return {
        ...result,
        action: 'sell',
        percent: 100,
        reason: 'trailing_stop',
        peakGainPct,
        drawdownPct,
      };
    }
  }

  if (exit.timeStopMinutes > 0 && Number.isFinite(position?.openedAt)
    && (now - position.openedAt) / 60_000 >= exit.timeStopMinutes) {
    return { ...result, action: 'sell', percent: 100, reason: 'time_stop' };
  }

  if (liquidityExit) {
    return { ...result, action: 'sell', percent: 100, reason: 'liquidity_exit', liquidityUsd: market.liquidityUsd };
  }

  return result;
}

/**
 * Daily loss limit and exposure caps before opening a new position.
 */
export function evaluateRisk({
  openPositions = [],
  maxPositions = 1,
  maxTotalExposureSol = 0,
  dailyLossSol = 0,
  dailyLossLimitSol = 0,
  spendSol = 0,
  pendingPositions = 0,
} = {}) {
  if (openPositions.length + pendingPositions >= maxPositions) {
    return { ok: false, reason: `max positions reached (${maxPositions})` };
  }
  if (maxTotalExposureSol > 0) {
    const exposure = openPositions.reduce((sum, position) => sum + (Number(position.costSol) || 0), 0)
      + pendingPositions * spendSol;
    if (exposure + spendSol > maxTotalExposureSol + 1e-12) {
      return { ok: false, reason: `max total exposure reached (${maxTotalExposureSol} SOL)` };
    }
  }
  if (dailyLossLimitSol > 0 && -dailyLossSol >= dailyLossLimitSol - 1e-12) {
    return { ok: false, reason: `daily loss limit reached (${(-dailyLossSol).toFixed(4)} SOL)` };
  }
  return { ok: true };
}

/**
 * Scale a raw token amount by a percentage (0-100), rounded down.
 */
export function scaleAmount(raw, percent) {
  const amount = BigInt(raw);
  if (percent >= 100) return amount;
  if (percent <= 0) return 0n;
  const bps = BigInt(Math.round(percent * 100));
  return (amount * bps) / 10_000n;
}
