import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';

const seenIds = new Map();

function ensureDir(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function loadSeen(pathname) {
  if (seenIds.has(pathname)) return seenIds.get(pathname);
  const ids = new Set();
  for (const entry of readEntries(pathname)) {
    if (entry?.id) ids.add(entry.id);
  }
  seenIds.set(pathname, ids);
  return ids;
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(line => line.trim().length > 0);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function readEntries(pathname) {
  const entries = [];
  const ids = new Set();
  for (const line of readLines(pathname)) {
    try {
      const entry = JSON.parse(line);
      if (!entry || typeof entry !== 'object') continue;
      if (entry.id && ids.has(entry.id)) continue;
      if (entry.id) ids.add(entry.id);
      entries.push(entry);
    } catch { /* skip corrupt line */ }
  }
  return entries;
}

function readLegacy(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.entries)) return parsed.entries;
    return [];
  } catch { return []; }
}

function entryId(entry) {
  if (entry.id) return entry.id;
  const parts = [entry.mode, entry.targetSignature, entry.action, entry.tokenMint];
  if (entry.trigger) parts.push(entry.trigger);
  if (entry.exitReason) parts.push(entry.exitReason);
  if (entry.status) parts.push(entry.status);
  if (entry.tokenAmountIn != null) parts.push(entry.tokenAmountIn);
  if (entry.tokenAmountOut != null) parts.push(entry.tokenAmountOut);
  return parts.join(':');
}

function appendEntry(pathname, entry) {
  const id = entryId(entry);
  const ids = loadSeen(pathname);
  if (ids.has(id)) return false;
  ensureDir(pathname);
  const record = { id, recordedAt: new Date().toISOString(), ...entry };
  fs.appendFileSync(pathname, `${JSON.stringify(record)}\n`, 'utf8');
  ids.add(id);
  return true;
}

export function appendJournal(entry) {
  return appendEntry(paths.journal, entry);
}

export function appendHistory(entry) {
  return appendEntry(paths.history, entry);
}

export function readJournal() {
  const entries = readEntries(paths.journal);
  if (!entries.length) return readLegacy(paths.legacyJournal);
  return entries;
}

export function readHistory() {
  const entries = readEntries(paths.history);
  if (!entries.length) return readLegacy(paths.legacyHistory);
  return entries;
}

export function resetJournalCache() {
  seenIds.clear();
}
