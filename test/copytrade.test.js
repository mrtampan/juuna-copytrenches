import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('dryrun target SELL executes only the sold portion, keeps the rest, and closes at 100%', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'juuna-copytrade-'));
  const mint = 'Mint1111111111111111111111111111111111111111';
  const wallet = 'TargetWallet111111111111111111111111111111';
  const statePath = path.join(dir, 'state.json');
  const historyPath = path.join(dir, 'history.jsonl');
  const journalPath = path.join(dir, 'journal.jsonl');

  const now = 1_700_000_000_000;
  fs.writeFileSync(path.join(dir, 'user-config.json'), JSON.stringify({
    mode: 'dryrun',
    monitorWallet: wallet,
    minSolDeployPerToken: 1,
    cooldownHours: 24,
  }));
  fs.writeFileSync(statePath, JSON.stringify({
    seen: [],
    lastUpdate: new Date(now).toISOString(),
    copytrade: {
      cooldowns: {},
      positions: {
        pos1: {
          id: 'pos1',
          mint,
          targetSignature: 'sigBuy',
          openedAt: now,
          dryrun: true,
          tokenAmountRaw: '1000000000',
          initialTokenAmountRaw: '1000000000',
          costSol: 1,
          entryPriceUsd: 1,
          peakPriceUsd: 1,
          symbol: 'TEST',
          decimals: 6,
        },
      },
      smartwalletBuys: {},
      dailyPnl: null,
    },
  }));

  const moduleUrl = pathToFileURL(path.join(process.cwd(), 'src/copytrade.js')).href;
  const script = `
    import fs from 'node:fs';
    const { handleCopytrade } = await import(${JSON.stringify(moduleUrl)});
    const SOL = 'So11111111111111111111111111111111111111112';
    const MINT = ${JSON.stringify(mint)};
    const WALLET = ${JSON.stringify(wallet)};
    const STATE = ${JSON.stringify(statePath)};
    globalThis.fetch = async (url) => {
      const u = String(url);
      const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
      if (u.includes('/swap/v2/order')) return json({ outAmount: '500000000', inAmount: '1000000000', transaction: 'x', requestId: 'r' });
      if (u.includes('/tokens/v2/search')) return json([]);
      if (u.includes('dexscreener')) return json([]);
      if (u.includes('/price/v3')) return json({ [SOL]: { usdPrice: 100 } });
      if (u.includes('coingecko')) return json({ solana: { usd: 100 } });
      throw new Error('unexpected fetch ' + u);
    };
    const base = { wallet: WALLET, signature: 'sigBuy', tokenMint: MINT, type: 'SELL', tokenAmount: 250, quoteAmount: 0.5, quoteSymbol: 'SOL', timestamp: ${now} };
    const partial = await handleCopytrade({ ...base, soldPercent: 25, soldAll: false });
    const afterPartial = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    const full = await handleCopytrade({ ...base, soldPercent: 100, soldAll: true });
    const afterFull = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    const missing = await handleCopytrade({ ...base, soldPercent: 100, soldAll: true });
    console.log('RESULT:' + JSON.stringify({
      partialStatus: partial.status,
      partialAmount: partial.tokenAmountIn,
      partialSolOut: partial.solAmountOut,
      partialPnl: partial.realizedPnlSol,
      afterPartialAmount: afterPartial.copytrade.positions.pos1?.tokenAmountRaw,
      afterPartialCost: afterPartial.copytrade.positions.pos1?.costSol,
      afterPartialDaily: afterPartial.copytrade.dailyPnl?.realizedSol,
      fullStatus: full.status,
      fullAmount: full.tokenAmountIn,
      fullPnl: full.realizedPnlSol,
      positionsAfterFull: Object.keys(afterFull.copytrade.positions).length,
      cooldownSet: Boolean(afterFull.copytrade.cooldowns[MINT]),
      dailyAfterFull: afterFull.copytrade.dailyPnl?.realizedSol,
      missingStatus: missing.status,
      missingNotify: missing.notify,
    }));
  `;

  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DATA_DIR: dir, CONFIG_DIR: dir },
    encoding: 'utf8',
  });
  const line = output.split('\n').find(entry => entry.startsWith('RESULT:'));
  assert.ok(line, `child output missing RESULT: ${output}`);
  const result = JSON.parse(line.slice('RESULT:'.length));

  assert.equal(result.partialStatus, 'dryrun_simulated');
  assert.equal(result.partialAmount, '250000000');
  assert.equal(result.partialSolOut, '500000000');
  assert.equal(result.partialPnl, 0.25);
  assert.equal(result.afterPartialAmount, '750000000');
  assert.equal(result.afterPartialCost, 0.75);
  assert.equal(result.afterPartialDaily, 0.25);

  assert.equal(result.fullStatus, 'dryrun_simulated');
  assert.equal(result.fullAmount, '750000000');
  assert.equal(result.fullPnl, -0.25);
  assert.equal(result.positionsAfterFull, 0);
  assert.equal(result.cooldownSet, true);
  assert.equal(result.dailyAfterFull, 0);

  assert.equal(result.missingStatus, 'skipped');
  assert.equal(result.missingNotify, false);

  const history = fs.readFileSync(historyPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(history.length, 2);
  assert.equal(history[0].action, 'SELL');
  assert.equal(history[0].targetSoldPercent, 25);
  assert.equal(history[1].realizedPnlSol, -0.25);

  const journal = fs.readFileSync(journalPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(journal.length, 3);
  assert.equal(journal[2].status, 'skipped');
});
