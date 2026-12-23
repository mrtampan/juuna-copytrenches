import fs from 'node:fs';
import path from 'node:path';

export function loadState(pathname) {
  try {
    const state = JSON.parse(fs.readFileSync(pathname, 'utf8'));
    return { ...state, seen: Array.isArray(state.seen) ? state.seen : [] };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { seen: [] };
  }
}

export function saveState(pathname, state) {
  fs.mkdirSync(path.dirname(pathname), { recursive: true });
  const tmp = `${pathname}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, pathname);
}
