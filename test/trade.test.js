import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from '../src/config.js';
import { identifyTrades } from '../src/trade.js';
import { formatTradeEvent } from '../src/trade-format.js';

const wallet = 'Wallet1111111111111111111111111111111111111';
const token = 'Token1111111111111111111111111111111111111';
const makeTransaction = ({ tokenBefore, tokenAfter, solBefore, solAfter }) => ({
  transaction: { message: { accountKeys: [wallet] } },
  meta: {
    fee: 5000,
    preBalances: [solBefore],
    postBalances: [solAfter],
    preTokenBalances: tokenBefore == null ? [] : [{ owner: wallet, mint: token, uiTokenAmount: { amount: String(tokenBefore), decimals: 2 } }],
    postTokenBalances: tokenAfter == null ? [] : [{ owner: wallet, mint: token, uiTokenAmount: { amount: String(tokenAfter), decimals: 2 } }],
  },
});

test('detects a token buy from balance deltas', () => {
  const trades = identifyTrades(makeTransaction({ tokenBefore: null, tokenAfter: 2500, solBefore: 5_000_000_000, solAfter: 4_000_000_000 }), wallet, 100);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].type, 'BUY');
  assert.equal(trades[0].tokenAmount, 25);
  assert.equal(trades[0].quoteSymbol, 'SOL');
});

test('detects partial and full sells with percentage of pre-trade balance', () => {
  const partial = identifyTrades(makeTransaction({ tokenBefore: 10_000, tokenAfter: 2_500, solBefore: 1_000_000_000, solAfter: 1_100_000_000 }), wallet, 100)[0];
  assert.equal(partial.type, 'SELL');
  assert.equal(partial.soldPercent, 75);
  assert.equal(partial.soldAll, false);
  const full = identifyTrades(makeTransaction({ tokenBefore: 10_000, tokenAfter: null, solBefore: 1_000_000_000, solAfter: 1_100_000_000 }), wallet, 100)[0];
  assert.equal(full.soldPercent, 100);
  assert.equal(full.soldAll, true);
});

test('formats an English trade alert and reports full exit status', () => {
  const message = formatTradeEvent({ type: 'SELL', tokenMint: token, tokenSymbol: 'TEST', tokenAmount: 25, quoteAmount: 1, quoteSymbol: 'SOL', soldPercent: 100, soldAll: true, wallet, walletName: 'Test Wallet', signature: 'signature', datetime: 'Dec 1, 2026, 12:00 PM UTC' });
  assert.match(message, /SELL TEST/);
  assert.match(message, /100\.00% of pre-trade balance \(FULL EXIT\)/);
  assert.match(message, /Wallet: Test Wallet/);
  assert.equal(config.rpcUrl, process.env.RPC_URL || 'https://solana-rpc.publicnode.com');
});
