import { Connection, PublicKey } from '@solana/web3.js';
import { config, paths } from './config.js';
import { identifyTrades } from './trade.js';
import { cachedSolPrice, solPriceUsd, tokenLabel } from './price.js';
import { notifyCopytrade, sendHtml, telegramEnabled } from './telegram.js';
import { readHistory, appendJournal } from './journal.js';
import {
  handleCopytrade, runExitChecks, reconcilePositions, copytradeStatus,
  setCopytradeConnection,
} from './copytrade.js';
import { loadState, saveState } from './monitoring.js';

const wibClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function wibDateAndTime(timestamp = Date.now()) {
  const parts = Object.fromEntries(wibClock.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function previousDate(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

function realizedPnl(mode, sells) {
  let pnl = 0;
  let cost = 0;
  let closed = 0;
  for (const trade of sells) {
    if (trade.mode !== mode) continue;
    if (Number.isFinite(trade.realizedPnlSol) && Number.isFinite(trade.costBasisSol)) {
      pnl += trade.realizedPnlSol;
      cost += trade.costBasisSol;
      closed++;
    }
  }
  return { pnl, cost, closed };
}

export class TradeTracker {
  constructor() {
    this.state = loadState(paths.state);
    this.seen = new Set(this.state.seen);
    this.subs = new Map();
    this.queue = [];
    this.inFlight = new Set();
    this.active = 0;
    this.maxConcurrency = 4;
    this.running = false;
    this.wallet = config.copytrade.monitorWallet;
    this.rpcUrls = [...new Set([config.rpcUrl, config.fallbackRpcUrl].filter(Boolean))];
    this.wsUrls = [config.wsUrl, config.fallbackWsUrl];
    this.rpcIndex = 0;
    this.lastFailoverAt = 0;
    this.conn = this.createConnection();
    setCopytradeConnection(this.conn);
    this.stats = { txs: 0, buys: 0, sells: 0, errors: 0, exits: 0 };
  }

  createConnection() {
    const rpcUrl = this.rpcUrls[this.rpcIndex] || this.rpcUrls[0];
    const wsUrl = this.rpcIndex === 0 ? this.wsUrls[0] : (this.wsUrls[1] || this.wsUrls[0]);
    const conn = new Connection(rpcUrl, {
      commitment: 'confirmed',
      wsEndpoint: wsUrl,
      disableRetryOnRateLimit: false,
      confirmTransactionInitialTimeout: 30_000,
    });
    try {
      const ws = conn._rpcWebSocket;
      if (ws && typeof ws.on === 'function') {
        ws.on('error', error => console.warn(`[ws] ${error.message}`));
        ws.on('close', () => console.warn('[ws] connection closed'));
      }
    } catch { /* private web3 field unavailable on this version */ }
    return conn;
  }

  async switchConnection(index) {
    for (const id of this.subs.values()) await this.conn.removeOnLogsListener(id).catch(() => {});
    this.subs.clear();
    this.rpcIndex = index;
    this.conn = this.createConnection();
    setCopytradeConnection(this.conn);
    this.subscribe();
  }

  async failover(error) {
    if (this.rpcUrls.length < 2) return false;
    if (Date.now() - this.lastFailoverAt < 15_000) return false;
    this.lastFailoverAt = Date.now();
    const next = (this.rpcIndex + 1) % this.rpcUrls.length;
    console.warn(`[rpc] ${this.rpcUrls[this.rpcIndex]} failed: ${error.message}. Switching to ${this.rpcUrls[next]}`);
    await this.switchConnection(next);
    return true;
  }

  async tryRecoverPrimary() {
    if (!this.running || this.rpcIndex === 0) return;
    if (Date.now() - this.lastFailoverAt < 300_000) return;
    try {
      const probe = new Connection(this.rpcUrls[0], { commitment: 'confirmed', disableRetryOnRateLimit: true });
      await probe.getSlot('confirmed');
      console.log(`[rpc] primary ${this.rpcUrls[0]} recovered, switching back`);
      this.lastFailoverAt = Date.now();
      await this.switchConnection(0);
    } catch { /* primary still unavailable */ }
  }

  async watchdog() {
    if (!this.running) return;
    try {
      const ws = this.conn?._rpcWebSocket;
      if (ws && typeof ws.readyState === 'number' && ws.readyState >= 2) {
        console.warn('[ws] websocket closed; reconnecting');
        await this.switchConnection(this.rpcIndex);
      }
    } catch (error) {
      console.warn(`[ws] watchdog error: ${error.message}`);
    }
  }

  key(signature) { return `${this.wallet}:${signature}`; }

  enqueue(signature, backfill = false) {
    if (!this.running) return;
    const key = this.key(signature);
    if (this.seen.has(key) || this.inFlight.has(key) || this.queue.some(item => item.key === key)) return;
    this.queue.push({ key, signature, retryAt: 0, backfill });
    setImmediate(() => void this.drain());
  }

  commitTransaction(key) {
    const seen = [...this.state.seen, key].slice(-5000);
    const latest = loadState(paths.state);
    this.state = { ...latest, seen, lastUpdate: new Date().toISOString() };
    saveState(paths.state, this.state);
    this.seen.add(key);
    if (this.seen.size > seen.length) this.seen.delete(this.seen.values().next().value);
  }

  async start() {
    this.running = true;
    console.log(`[tracker] monitoring ${this.wallet} via ${this.rpcUrls[this.rpcIndex]}`);
    this.subscribe();
    // Fallback retry tick; normal processing is event-driven on each new log.
    this.timer = setInterval(() => void this.drain(), 500);
    this.reportTimer = setInterval(() => void this.sendMorningReport(), 60_000);
    const pollMs = Math.max(1000, config.copytrade.exit.pollSeconds * 1000);
    this.exitTimer = setInterval(() => void this.runExits(), pollMs);
    this.recoveryTimer = setInterval(() => void this.tryRecoverPrimary(), 60_000);
    this.watchdogTimer = setInterval(() => void this.watchdog(), 30_000);

    try {
      const reconciled = await reconcilePositions();
      if (reconciled.closed || reconciled.untracked.length) {
        console.log(`[reconcile] closed=${reconciled.closed} untracked=${reconciled.untracked.length}`);
      }
    } catch (error) {
      console.warn(`[reconcile] ${error.message}`);
    }

    await this.backfill();
    void solPriceUsd();
    void this.runExits();
    void this.sendMorningReport();
  }

  subscribe() {
    if (this.subs.has(this.wallet)) return;
    try {
      const id = this.conn.onLogs(new PublicKey(this.wallet), event => {
        if (!event.err) this.enqueue(event.signature);
      }, 'confirmed');
      this.subs.set(this.wallet, id);
    } catch (error) {
      console.warn(`[ws] could not subscribe: ${error.message}`);
    }
  }

  async backfill() {
    const since = Date.now() - config.backfillMinutes * 60_000;
    try {
      const signatures = await this.conn.getSignaturesForAddress(new PublicKey(this.wallet), { limit: 30 }, 'confirmed');
      for (const item of signatures.reverse()) {
        if (item.err || !item.blockTime || item.blockTime * 1000 < since) continue;
        this.enqueue(item.signature, true);
      }
    } catch (error) {
      console.warn(`[backfill] ${error.message}`);
    }
  }

  drain() {
    if (!this.running) return;
    while (this.active < this.maxConcurrency) {
      const now = Date.now();
      const index = this.queue.findIndex(item => !item.retryAt || item.retryAt <= now);
      if (index < 0) break;
      const [item] = this.queue.splice(index, 1);
      if (this.seen.has(item.key)) continue;
      this.active++;
      void this.processItem(item)
        .catch(error => console.error(`[tracker] ${error.message}`))
        .finally(() => {
          this.active--;
          void this.drain();
        });
    }
  }

  async processItem(item) {
    this.inFlight.add(item.key);
    try {
      if (this.seen.has(item.key)) return;
      let events;
      try {
        events = await this.readTrades(item);
      } catch (error) {
        this.stats.errors++;
        const switched = await this.failover(error);
        item.attempts = (item.attempts ?? 0) + 1;
        if (item.attempts < 3) {
          item.retryAt = Date.now() + (switched ? 100 : 300 * 2 ** (item.attempts - 1));
          this.queue.push(item);
        } else {
          console.warn(`[tx] ${item.signature.slice(0, 10)} dropped after 3 attempts: ${error.message}`);
          try {
            appendJournal({
              mode: config.copytrade.mode,
              action: 'UNKNOWN',
              targetWallet: this.wallet,
              targetSignature: item.signature,
              status: 'failed_read',
              error: error.message,
              attempts: item.attempts,
            });
          } catch { /* journal unavailable */ }
        }
        return;
      }

      try {
        this.commitTransaction(item.key);
      } catch (error) {
        this.stats.errors++;
        item.attempts = (item.attempts ?? 0) + 1;
        if (item.attempts < 3) {
          item.retryAt = Date.now() + 300;
          this.queue.push(item);
        }
        console.error(`[state] ${error.message}`);
        return;
      }

      for (const event of events) await this.reportTrade(event);
    } finally {
      this.inFlight.delete(item.key);
    }
  }

  async readTrades({ signature, backfill = false }) {
    const tx = await this.conn.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    });
    if (!tx) throw new Error('Transaction unavailable');
    this.stats.txs++;
    if (!tx.meta || tx.meta.err || !tx.meta.preTokenBalances || !tx.meta.postTokenBalances) return [];

    // Metadata is no longer awaited here: screening enriches symbol/name/decimals in parallel.
    const solPrice = cachedSolPrice();
    const trades = identifyTrades(tx, this.wallet, solPrice);
    const timestamp = tx.blockTime == null ? Date.now() : tx.blockTime * 1000;
    return trades.map(trade => ({
      ...trade,
      wallet: this.wallet,
      walletName: 'Copytrade Target',
      tokenSymbol: null,
      tokenName: tokenLabel(null, trade.tokenMint),
      signature,
      copytradeEligible: !backfill,
      slot: tx.slot,
      timestamp,
      datetime: new Date(timestamp).toLocaleString('en-US', { timeZone: 'UTC', timeZoneName: 'short' }),
    }));
  }

  async reportTrade(event) {
    const result = await handleCopytrade(event);
    if (event.type === 'BUY') this.stats.buys++;
    else this.stats.sells++;
    const symbol = result?.tokenSymbol || event.tokenSymbol || event.tokenMint;
    console.log(`[${event.type}] ${symbol} | ${event.tokenAmount}${result?.status ? ` | ${result.status}${result.reason ? `: ${result.reason}` : ''}` : ''}`);
    if (result && result.notify !== false) {
      const { notify, ...payload } = result;
      await notifyCopytrade(payload);
    }
  }

  async runExits() {
    if (!this.running) return;
    try {
      const { actions = [], failures = [] } = await runExitChecks();
      for (const trade of actions) {
        this.stats.exits++;
        await notifyCopytrade(trade);
      }
      for (const failure of failures) {
        await notifyCopytrade(failure);
      }
    } catch (error) {
      console.error(`[exit] ${error.message}`);
    }
  }

  statusText() {
    const s = copytradeStatus();
    const lines = [
      `<b>Copytrade status (${s.mode})</b>`,
      `Open positions: ${s.positions}/${s.maxPositions}`,
      `Exposure: ${s.exposureSol} SOL / ${s.maxTotalExposureSol} SOL`,
      `Daily PnL: ${s.dailyPnlSol} SOL`,
      `Queue: ${this.queue.length} | active: ${this.active} | errors: ${this.stats.errors}`,
      `Target: <code>${s.monitorWallet}</code>`,
    ];
    for (const p of s.open) {
      lines.push(`- ${p.symbol || p.mint.slice(0, 8)}: ${p.tokenAmountRaw} raw | cost ${p.costSol} SOL | entry $${p.entryPriceUsd ?? 'N/A'}`);
    }
    return lines.join('\n');
  }

  async sendMorningReport(force = false) {
    if (!this.running || !telegramEnabled() || this.active > 0 || this.queue.length) return false;
    const now = wibDateAndTime();
    if (!force && now.time < config.telegram.morningReportTime) return false;
    const date = previousDate(now.date);
    if (!force && this.state.morningReport?.sentForDate === date) return false;

    let history, trades;
    try {
      history = readHistory();
      trades = history.filter(trade => wibDateAndTime(Date.parse(trade.recordedAt)).date === date);
    } catch (error) {
      console.error(`[history] Could not read the morning report: ${error.message}`);
      return false;
    }
    if (!trades.length && !force) return false;

    const lines = [`<b>Copytrade Morning Report | ${date} WIB</b>`];
    const format = amount => amount.toLocaleString('en-US', { maximumFractionDigits: 9 });
    for (const [mode, label] of [['dryrun', 'DRY RUN'], ['live', 'LIVE']]) {
      const buys = trades.filter(trade => trade.mode === mode && trade.action === 'BUY');
      const sells = trades.filter(trade => trade.mode === mode && trade.action === 'SELL');
      if (!buys.length && !sells.length) continue;
      lines.push(`<b>${label}</b>`, `BUY: ${buys.length} | SELL: ${sells.length}`);
      const buysWithCost = buys.filter(trade => Number.isFinite(trade.solSpent));
      const exitsWithProceeds = sells.filter(trade => Number.isFinite(trade.solReceived));
      const spent = buysWithCost.reduce((total, trade) => total + trade.solSpent, 0);
      const received = exitsWithProceeds.reduce((total, trade) => total + trade.solReceived, 0);
      const boughtCoverage = buysWithCost.length < buys.length ? ` (${buysWithCost.length}/${buys.length} buys recorded)` : '';
      const soldCoverage = exitsWithProceeds.length < sells.length ? ` (${exitsWithProceeds.length}/${sells.length} sells recorded)` : '';
      lines.push(`Total SOL spent: ${buys.length && !buysWithCost.length ? 'N/A' : `${format(spent)} SOL`}${boughtCoverage}`);
      lines.push(`Total SOL received: ${sells.length && !exitsWithProceeds.length ? 'N/A' : `${format(received)} SOL`}${soldCoverage}`);

      const reasonCounts = {};
      for (const trade of sells) {
        if (!trade.exitReason) continue;
        reasonCounts[trade.exitReason] = (reasonCounts[trade.exitReason] || 0) + 1;
      }
      const reasonText = Object.entries(reasonCounts).map(([reason, count]) => `${reason}: ${count}`).join(', ');
      if (reasonText) lines.push(`Exit reasons: ${reasonText}`);

      const { pnl, cost, closed } = realizedPnl(mode, sells);
      let pnlText = sells.length ? 'N/A' : '0 SOL';
      if (closed) {
        const signed = (amount, maximumFractionDigits) => amount.toLocaleString('en-US', {
          maximumFractionDigits, signDisplay: 'exceptZero',
        });
        pnlText = `${signed(pnl, 9)} SOL`;
        if (cost > 0) pnlText += ` (${signed((pnl / cost) * 100, 2)}%)`;
      }
      const pnlCoverage = closed < sells.length ? ` [${closed}/${sells.length} sells with PnL]` : '';
      lines.push(`Realized PnL (net of fees): ${pnlText}${pnlCoverage}`);
    }
    if (!trades.length) lines.push('No copied trades recorded.');

    if (!await sendHtml(lines.join('\n'))) return false;
    const latest = loadState(paths.state);
    this.state = { ...latest, morningReport: { sentForDate: date }, lastUpdate: new Date().toISOString() };
    saveState(paths.state, this.state);
    return true;
  }

  async stop() {
    this.running = false;
    clearInterval(this.timer);
    clearInterval(this.reportTimer);
    clearInterval(this.exitTimer);
    clearInterval(this.recoveryTimer);
    clearInterval(this.watchdogTimer);
    for (const id of this.subs.values()) await this.conn.removeOnLogsListener(id).catch(() => {});
    this.subs.clear();
  }
}
