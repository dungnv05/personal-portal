/**
 * Cloudflare Rate Limiting binding adapter (`env.RL_AUTH` / `env.RL_API`).
 * Returns { configured: boolean, allowed: boolean }.
 */
export async function checkCloudflareRateLimit(binding, key) {
  if (!binding || typeof binding.limit !== 'function') {
    return { configured: false, allowed: true };
  }
  try {
    const outcome = await binding.limit({ key: String(key || 'unknown') });
    return { configured: true, allowed: Boolean(outcome?.success) };
  } catch {
    // Fail-open on binding error, consistent with existing rateLimit contract.
    return { configured: true, allowed: true };
  }
}
