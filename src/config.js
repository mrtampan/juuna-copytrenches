import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CONFIG_DIR = process.env.CONFIG_DIR || ROOT;
dotenv.config({ path: path.join(CONFIG_DIR, '.env') });

// null / undefined / '' must fall back to the default instead of becoming 0.
export function num(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const fileConfig = loadJson(path.join(CONFIG_DIR, 'config.json'), {});
const userConfig = loadJson(path.join(CONFIG_DIR, 'user-config.json'), {});
const morningReportTime = process.env.MORNING_BRIEFING_TIME || '08:00';
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(morningReportTime)) {
  throw new Error('MORNING_BRIEFING_TIME must use HH:MM format.');
}

const DATA_DIR = process.env.DATA_DIR || ROOT;

export const paths = {
  state: process.env.STATE_PATH || path.join(DATA_DIR, 'state.json'),
  journal: process.env.JOURNAL_PATH || path.join(DATA_DIR, 'journal.jsonl'),
  history: process.env.HISTORY_PATH || path.join(DATA_DIR, 'history.jsonl'),
  legacyJournal: path.join(DATA_DIR, 'journal.json'),
  legacyHistory: path.join(DATA_DIR, 'history.json'),
};

const screeningConfig = userConfig.screening || {};
const exitConfig = userConfig.exit || {};

export const config = {
  rpcUrl: process.env.RPC_URL || fileConfig.rpcUrl || 'https://solana-rpc.publicnode.com',
  fallbackRpcUrl: process.env.FALLBACK_RPC_URL || fileConfig.fallbackRpcUrl || 'https://api.mainnet-beta.solana.com',
  wsUrl: process.env.WS_URL || fileConfig.wsUrl || 'wss://solana-rpc.publicnode.com',
  fallbackWsUrl: process.env.FALLBACK_WS_URL || fileConfig.fallbackWsUrl || 'wss://api.mainnet-beta.solana.com',
  jupiterBaseUrl: process.env.JUPITER_BASE_URL || fileConfig.jupiterBaseUrl || 'https://api.jup.ag',
  dexscreenerBaseUrl: process.env.DEXSCREENER_BASE_URL || fileConfig.dexscreenerBaseUrl || 'https://api.dexscreener.com',
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || fileConfig.telegramBotToken || '',
    chatId: Number(process.env.TELEGRAM_CHAT_ID || fileConfig.telegramChatId) || 0,
    morningReportTime,
  },
  // How far back to backfill on startup (minutes)
  backfillMinutes: num(process.env.BACKFILL_MINUTES ?? fileConfig.backfillMinutes, 10),
  jupiterApiKey: process.env.JUPITER_API_KEY || fileConfig.jupiterApiKey || '',
  copytrade: {
    ...userConfig,
    mode: userConfig.mode === 'live' ? 'live' : 'dryrun',
    monitorWallet: userConfig.monitorWallet || '',
    minSolDeployPerToken: num(userConfig.minSolDeployPerToken, 0.01),
    minSolOpen: num(userConfig.minSolOpen, 0.05),
    gasReserve: num(userConfig.gasReserve, 0.02),
    cooldownHours: num(userConfig.cooldownHours, 24),
    maxPositions: Math.max(1, Math.floor(num(userConfig.maxPositions, 3))),
    // 0 = auto: maxPositions * minSolDeployPerToken
    maxTotalExposureSol: Math.max(0, num(userConfig.maxTotalExposureSol, 0)),
    // 0 = disabled
    dailyLossLimitSol: Math.max(0, num(userConfig.dailyLossLimitSol, 0.1)),
    slippageBps: clamp(Math.round(num(userConfig.slippageBps, 500)), 0, 10_000),
    sellSlippageBps: clamp(Math.round(num(userConfig.sellSlippageBps, 1000)), 0, 10_000),
    priorityFeeLamports: Math.max(0, Math.floor(num(userConfig.priorityFeeLamports, 200_000))),
    jitoTipLamports: Math.max(0, Math.floor(num(userConfig.jitoTipLamports, 0))),
    screening: {
      minTokenAgeMinutes: num(screeningConfig.minTokenAgeMinutes, 5),
      maxTokenAgeHours: num(screeningConfig.maxTokenAgeHours, 24),
      minSmartwalletBuys: Math.max(1, Math.floor(num(screeningConfig.minSmartwalletBuys, 2))),
      smartwalletBuyWindowMinutes: num(screeningConfig.smartwalletBuyWindowMinutes, 60),
      minLiquidityUsd: Math.max(0, num(screeningConfig.minLiquidityUsd, 15_000)),
      minMarketCapUsd: Math.max(0, num(screeningConfig.minMarketCapUsd, 0)),
      maxMarketCapUsd: Math.max(0, num(screeningConfig.maxMarketCapUsd, 0)),
      minTargetBuySol: Math.max(0, num(screeningConfig.minTargetBuySol, 0)),
      maxTargetBuySol: Math.max(0, num(screeningConfig.maxTargetBuySol, 0)),
      requireMintAuthorityRevoked: screeningConfig.requireMintAuthorityRevoked !== false,
      requireFreezeAuthorityRevoked: screeningConfig.requireFreezeAuthorityRevoked !== false,
      // 0 = disabled
      maxTopHolderPercent: Math.max(0, num(screeningConfig.maxTopHolderPercent, 0)),
    },
    exit: {
      pollSeconds: Math.max(1, num(exitConfig.pollSeconds, 10)),
      stopLossPercent: Math.max(0, num(exitConfig.stopLossPercent, 30)),
      trailingStopPercent: Math.max(0, num(exitConfig.trailingStopPercent, 25)),
      trailingActivatePercent: Math.max(0, num(exitConfig.trailingActivatePercent, 20)),
      timeStopMinutes: Math.max(0, num(exitConfig.timeStopMinutes, 30)),
      minLiquidityUsd: Math.max(0, num(exitConfig.minLiquidityUsd, 0)),
    },
  },
  privateSecretKey: process.env.PRIVATE_SECRET_KEY || '',
  solMint: 'So11111111111111111111111111111111111111112',
  usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  usdtMint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
};

// Effective total exposure cap in SOL.
export function maxTotalExposureSol() {
  const configured = config.copytrade.maxTotalExposureSol;
  if (configured > 0) return configured;
  return config.copytrade.maxPositions * config.copytrade.minSolDeployPerToken;
}
