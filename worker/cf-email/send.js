function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Send a transactional password reset email via Cloudflare Email Service binding (`env.EMAIL`).
 * Includes both HTML and plain text versions per Cloudflare Email Service guidelines.
 */
export async function sendPasswordResetEmail(
  emailBinding,
  { to, resetUrl, fromEmail = 'no-reply@mail.yundev.space', fromName = 'YunDev.space' },
) {
  if (!emailBinding || typeof emailBinding.send !== 'function') {
    return { ok: false, error: 'email_unconfigured' };
  }
  if (typeof to !== 'string' || !to.includes('@') || typeof resetUrl !== 'string' || !resetUrl.startsWith('https://')) {
    return { ok: false, error: 'invalid_email_payload' };
  }

  const safeUrl = escapeHtml(resetUrl);
  const html = [
    '<div style="font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1f2937">',
    '<h2 style="margin:0 0 12px">Đặt lại mật khẩu YunDev.space</h2>',
    '<p>Nhấn nút bên dưới để đặt mật khẩu mới cho tài khoản của bạn. Liên kết có hiệu lực trong 30 phút.</p>',
    `<p style="margin:24px 0"><a href="${safeUrl}" style="background:#0f766e;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block;font-weight:600">Đặt lại mật khẩu</a></p>`,
    '<p style="font-size:13px;color:#6b7280">Nếu bạn không yêu cầu đặt lại mật khẩu, hãy bỏ qua email này.</p>',
    '</div>',
  ].join('');

  const text = [
    'Đặt lại mật khẩu YunDev.space',
    '',
    'Mở liên kết sau để đặt mật khẩu mới (hiệu lực 30 phút):',
    resetUrl,
    '',
    'Nếu bạn không yêu cầu đặt lại mật khẩu, hãy bỏ qua email này.',
  ].join('\n');

  try {
    const result = await emailBinding.send({
      from: { email: fromEmail, name: fromName },
      to,
      subject: 'Đặt lại mật khẩu YunDev.space',
      html,
      text,
    });
    return { ok: true, messageId: result?.messageId ?? null };
  } catch {
    return { ok: false, error: 'email_send_failed' };
  }
}
