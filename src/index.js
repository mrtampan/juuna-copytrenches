import { TradeTracker } from './tracker.js';
import { config } from './config.js';
import { PublicKey } from '@solana/web3.js';
import { listenCommands, stopCommandListener, telegramEnabled } from './telegram.js';
import { copytradeStatus } from './copytrade.js';

async function main() {
  console.log('=== Juuna Copytrenches ===');
  if (!config.copytrade.monitorWallet) {
    console.error('ERROR: Set monitorWallet in user-config.json.');
    process.exit(1);
  }
  try { new PublicKey(config.copytrade.monitorWallet); }
  catch { console.error('ERROR: monitorWallet is not a valid Solana address.'); process.exit(1); }
  if (config.copytrade.mode === 'live' && !config.privateSecretKey) {
    console.error('ERROR: PRIVATE_SECRET_KEY is required in .env for live mode.');
    process.exit(1);
  }

  const tracker = new TradeTracker();
  await tracker.start();

  console.log(`Copytrade: ${JSON.stringify(copytradeStatus())} | backfill=${config.backfillMinutes}m`);
  console.log(`Telegram: ${telegramEnabled() ? 'ready' : 'disabled'}; waiting for target wallet trades...`);

  const shutdown = async (sig) => {
    console.log(`\n[${sig}] shutting down...`);
    stopCommandListener();
    await tracker.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  if (telegramEnabled()) {
    listenCommands(
      () => tracker.sendMorningReport(true),
      () => tracker.statusText(),
    ).catch(error => {
      console.error(`[telegram] command listener stopped: ${error.message}`);
    });
  }

  setInterval(() => {
    const s = tracker.stats;
    console.log(`[stats] txs=${s.txs} buys=${s.buys} sells=${s.sells} exits=${s.exits} errors=${s.errors} queue=${tracker.queue.length} active=${tracker.active}`);
  }, 120_000);
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});
