function esc(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function short(value) {
  return value ? `${value.slice(0, 5)}…${value.slice(-5)}` : 'Unknown';
}

function fmtAmount(amount, maximumFractionDigits = 9) {
  if (amount == null) return 'N/A';
  const value = Number(amount);
  if (!Number.isFinite(value)) return 'N/A';
  return value.toLocaleString('en-US', { maximumFractionDigits });
}

function fmtSigned(amount, maximumFractionDigits = 9) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 'N/A';
  return value.toLocaleString('en-US', { maximumFractionDigits, signDisplay: 'exceptZero' });
}

function titleFor(trade) {
  const isBuy = trade.action === 'BUY';
  const status = String(trade.status || '');
  if (status === 'skipped') return `${isBuy ? 'BUY' : 'SELL'} SKIPPED`;
  if (status === 'failed') return `${isBuy ? 'BUY' : 'SELL'} FAILED`;
  if (status === 'empty_balance') return 'SELL (NO BALANCE)';
  return isBuy ? 'BUY' : 'SELL';
}

export function formatCopytradeEvent(trade) {
  const isBuy = trade.action === 'BUY';
  const label = esc(trade.tokenSymbol || trade.tokenName || trade.tokenMint);
  const lines = [
    `<b>${trade.mode === 'live' ? 'LIVE' : 'DRY RUN'} | ${titleFor(trade)} ${label}</b>`,
    `Token mint: <code>${esc(trade.tokenMint)}</code>`,
  ];
  if (trade.tokenName && trade.tokenName !== trade.tokenSymbol) lines.push(`Token name: ${esc(trade.tokenName)}`);
  if (trade.tokenAmount != null) lines.push(`Token amount: ${fmtAmount(trade.tokenAmount)}`);
  else if (trade.tokenAmountRaw != null) lines.push(`Token amount (raw units): ${esc(trade.tokenAmountRaw)}`);
  if (trade.solSpent != null) lines.push(`Spent: ${fmtAmount(trade.solSpent)} SOL`);
  if (trade.solReceived != null) lines.push(`Received: ${fmtAmount(trade.solReceived)} SOL`);
  if (trade.costBasisSol != null && !isBuy) lines.push(`Cost basis: ${fmtAmount(trade.costBasisSol)} SOL`);
  if (trade.realizedPnlSol != null) {
    const pct = trade.realizedPnlPct != null ? ` (${fmtSigned(trade.realizedPnlPct, 2)}%)` : '';
    lines.push(`Realized PnL (net of fees): ${fmtSigned(trade.realizedPnlSol)} SOL${pct}`);
  }
  if (trade.gasLamports != null) lines.push(`Gas fee: ${fmtAmount(Number(trade.gasLamports) / 1e9)} SOL`);
  if (trade.slippageBps != null) lines.push(`Slippage: ${trade.slippageBps} bps`);
  if (trade.priorityFeeLamports != null) lines.push(`Priority fee: ${trade.priorityFeeLamports} lamports`);
  if (trade.jitoTipLamports) lines.push(`Jito tip: ${trade.jitoTipLamports} lamports`);
  if (trade.entryPriceUsd != null) lines.push(`Entry price: $${fmtAmount(trade.entryPriceUsd, 9)}`);
  if (trade.targetSoldPercent != null) lines.push(`Target sold: ${fmtAmount(trade.targetSoldPercent, 2)}%`);
  if (trade.exitReason && trade.exitReason !== 'target_sell') lines.push(`Exit reason: ${esc(trade.exitReason)}`);
  if (trade.reason && (trade.status === 'skipped' || trade.status === 'failed')) lines.push(`Reason: ${esc(trade.reason)}`);

  const valueSol = isBuy ? trade.solSpent : trade.solReceived;
  const valueUsd = trade.valueUsd != null
    ? Number(trade.valueUsd).toLocaleString('en-US', { style: 'currency', currency: 'USD' })
    : null;
  lines.push(`Value (SOL): ${valueSol == null ? 'N/A' : `${fmtAmount(valueSol)} SOL`}`);
  lines.push(`Value (USD): ${valueUsd ?? 'N/A'}`);
  if (trade.botSignature) lines.push(`<a href="https://solscan.io/tx/${encodeURIComponent(trade.botSignature)}">View bot transaction</a>`);
  if (trade.targetSignature) lines.push(`<a href="https://solscan.io/tx/${encodeURIComponent(trade.targetSignature)}">View target transaction</a>`);
  return lines.join('\n');
}

export function formatTradeEvent(event) {
  const isBuy = event.type === 'BUY';
  const amount = fmtAmount(event.tokenAmount || 0, 8);
  const quote = event.quoteAmount == null ? '' : `${fmtAmount(event.quoteAmount, 6)} ${event.quoteSymbol || ''}`;
  const percent = event.type === 'SELL' && event.soldPercent != null
    ? `Sold: ${Number(event.soldPercent).toFixed(2)}% of pre-trade balance${event.soldAll ? ' (FULL EXIT)' : ''}`
    : null;
  const lines = [
    `<b>${isBuy ? 'BUY' : 'SELL'} ${esc(event.tokenSymbol || short(event.tokenMint))}</b>`,
    `Wallet: ${esc(event.walletName)} (${esc(short(event.wallet))})`,
    `Token: ${esc(event.tokenName || event.tokenSymbol || 'Unknown')}`,
    `Amount: ${amount} ${esc(event.tokenSymbol || '')}`,
    ...(quote ? [`Value: ${esc(quote)}`] : []),
    ...(event.amountUsd != null ? [`Value (USD): $${fmtAmount(event.amountUsd, 2)}`] : []),
    ...(percent ? [percent] : []),
    `Token mint: <code>${esc(event.tokenMint)}</code>`,
    `Time: ${esc(event.datetime)}`,
    `<a href="https://solscan.io/tx/${encodeURIComponent(event.signature)}">View transaction</a>`,
  ];
  return lines.join('\n');
}
