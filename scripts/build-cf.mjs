import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const OUTPUT_ROOT = path.join(ROOT, '.cloudflare', 'output');
const V1_DIR = path.join(OUTPUT_ROOT, 'v1');
const WORKER_DIR = path.join(V1_DIR, 'workers', 'default');
const BUNDLE_DIR = path.join(WORKER_DIR, 'bundle');
const ASSETS_DIR = path.join(WORKER_DIR, 'assets');

export const D1_DATABASE_ID = '9979dac0-442e-45b6-805d-4cc90416ce16';
export const D1_DATABASE_NAME = 'yundev-db';
export const R2_AVATARS_BUCKET = 'yundev-avatars';

function collectJsFiles(dirRel) {
  const results = [];
  const rootDir = path.join(ROOT, dirRel);
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = `${dirRel}/${entry.name}`;
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(rel));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(rel);
    }
  }
  return results.sort();
}

const COPIED_FILES = [
  ...collectJsFiles('worker'),
  'shared/allowed-origins.js',
  ...collectJsFiles('api'),
];

const WORKER_MODULES = {
  'index.js': { type: 'esm' },
  ...Object.fromEntries(COPIED_FILES.map((rel) => [rel, { type: 'esm' }])),
};

const HEADERS_CONTENT = `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  X-XSS-Protection: 0
  Strict-Transport-Security: max-age=31536000; includeSubDomains; preload
  Referrer-Policy: strict-origin-when-cross-origin
  Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https://*.googleusercontent.com https://*.supabase.co https://avatars.yundev.space; connect-src 'self' https://*.supabase.co https://yundev.space https://www.yundev.space https://tinh-luong.yundev.space https://brse.yundev.space https://vang-vong-su-viet.yundev.space https://ivf-journey.yundev.space https://baby-journey.yundev.space https://challenges.cloudflare.com https://cloudflareinsights.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'; upgrade-insecure-requests
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
`;

if (!fs.existsSync(DIST_DIR)) {
  throw new Error('dist/ directory not found. Run vite build first.');
}

fs.rmSync(OUTPUT_ROOT, { recursive: true, force: true });
fs.mkdirSync(BUNDLE_DIR, { recursive: true });
fs.mkdirSync(ASSETS_DIR, { recursive: true });

fs.writeFileSync(
  path.join(V1_DIR, 'config.json'),
  JSON.stringify({
    producer: { name: 'personal-portal-build', version: '1.0.0' },
    buildContext: { isPreview: false },
  }) + '\n',
  'utf8',
);

fs.writeFileSync(
  path.join(WORKER_DIR, 'worker.config.json'),
  JSON.stringify({
    name: 'yundev-portal',
    compatibilityDate: '2026-12-04',
    compatibilityFlags: ['nodejs_compat'],
    assets: {
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*'],
    },
    env: {
      ASSETS: { type: 'assets' },
      DB: { type: 'd1', id: D1_DATABASE_ID, name: D1_DATABASE_NAME },
      AVATARS_BUCKET: { type: 'r2', name: R2_AVATARS_BUCKET },
      RL_AUTH: { type: 'rate-limit', namespace: '1001', simple: { limit: 30, period: 60 } },
      RL_API: { type: 'rate-limit', namespace: '1002', simple: { limit: 120, period: 60 } },
      EMAIL: { type: 'send-email' },
      AVATARS_PUBLIC_URL: { type: 'text', value: 'https://avatars.yundev.space' },
      AUTH_BACKEND: { type: 'text', value: 'cloudflare' },
      CLOUD_SAVE_ENABLED: { type: 'text', value: 'true' },
      IVF_DUE_DATE_SYNC_ENABLED: { type: 'text', value: 'true' },
      EMAIL_FROM: { type: 'text', value: 'no-reply@mail.yundev.space' },
      CF_WORKERS: { type: 'text', value: '1' },
      NODE_ENV: { type: 'text', value: 'production' },
    },
    manifest: {
      type: 'complete',
      mainModule: 'index.js',
      modules: WORKER_MODULES,
    },
  }) + '\n',
  'utf8',
);

fs.writeFileSync(path.join(BUNDLE_DIR, 'index.js'), "export { default } from './worker/index.js';\n", 'utf8');

for (const rel of COPIED_FILES) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required Worker module: ${rel}`);
  }
  const dst = path.join(BUNDLE_DIR, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

fs.cpSync(DIST_DIR, ASSETS_DIR, { recursive: true });
fs.writeFileSync(path.join(ASSETS_DIR, '_headers'), HEADERS_CONTENT, 'utf8');

console.log(`PASS build:cf — wrote ${Object.keys(WORKER_MODULES).length} worker modules + dist/ assets to .cloudflare/output/v1`);
