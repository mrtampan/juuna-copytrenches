import { config } from './config.js';
import { formatCopytradeEvent } from './trade-format.js';

let commandController;
const MAX_MESSAGE_LENGTH = 4000;

export function telegramEnabled() {
  return Boolean(config.telegram.token && config.telegram.chatId);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function chunkText(text) {
  if (text.length <= MAX_MESSAGE_LENGTH) return [text];
  const chunks = [];
  let current = '';
  for (const line of text.split('\n')) {
    if ((current + '\n' + line).length > MAX_MESSAGE_LENGTH && current) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function sendChunk(text) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.telegram.chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok !== false) return true;
      const retryAfter = Number(result?.parameters?.retry_after);
      console.error(`[telegram] sendMessage failed: ${response.status} ${result?.description || ''}`);
      if ((response.status === 429 || response.status >= 500) && attempt < 2) {
        await sleep(Number.isFinite(retryAfter) ? Math.min(retryAfter, 30) * 1000 : 1000 * (attempt + 1));
        continue;
      }
      return false;
    } catch (error) {
      console.error(`[telegram] sendMessage error: ${error.message}`);
      if (attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
      return false;
    }
  }
  return false;
}

export async function sendHtml(text) {
  if (!telegramEnabled()) return false;
  const chunks = chunkText(String(text ?? ''));
  for (const chunk of chunks) {
    const ok = await sendChunk(chunk);
    if (!ok) return false;
  }
  return true;
}

export async function notifyCopytrade(trade) {
  if (!telegramEnabled()) return;
  return sendHtml(formatCopytradeEvent(trade));
}

export function stopCommandListener() {
  commandController?.abort();
  commandController = null;
}

export async function listenCommands(onMorningReport, onStatus) {
  stopCommandListener();
  commandController = new AbortController();
  const { signal } = commandController;
  let offset;

  while (!signal.aborted && telegramEnabled()) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${config.telegram.token}/getUpdates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          offset,
          limit: 100,
          timeout: 30,
          allowed_updates: ['message'],
        }),
        signal,
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.description || `HTTP ${response.status}`);
      for (const update of result.result || []) {
        offset = update.update_id + 1;
        const message = update.message;
        if (String(message?.chat?.id) !== String(config.telegram.chatId)) continue;
        const command = (message.text || '').trim().split(/\s+/)[0].split('@')[0];
        if (command === '/morning_report') {
          const sent = await onMorningReport();
          if (!sent) await sendHtml('The report is not ready while trades are being processed. Try again shortly.');
        } else if (command === '/status' && onStatus) {
          await sendHtml(await onStatus());
        } else if (command === '/help' || command === '/start') {
          await sendHtml('<b>Copytrade commands</b>\n<code>/morning_report</code> - send yesterday\'s report.\n<code>/status</code> - open positions, exposure, daily PnL.');
        }
      }
    } catch (error) {
      if (signal.aborted) break;
      if (/409|Conflict/.test(error.message)) {
        console.warn('[telegram] getUpdates conflict (409): another process is polling with the same bot token');
        await sleep(15_000);
        continue;
      }
      console.warn(`[telegram] command polling failed: ${error.message}`);
      await sleep(5000);
    }
  }
}
