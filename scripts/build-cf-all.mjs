import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = {
  ...process.env,
  VITE_AUTH_BACKEND: process.env.VITE_AUTH_BACKEND || 'cloudflare',
  VITE_TURNSTILE_SITE_KEY: process.env.VITE_TURNSTILE_SITE_KEY || '0x4AAAAAAGQWzpuAEiig4dss',
};

const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
execFileSync(process.execPath, [viteBin, 'build'], { cwd: ROOT, env, stdio: 'inherit' });
await import('./build-cf.mjs');
