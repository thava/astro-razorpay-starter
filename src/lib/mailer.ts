// Magic-link delivery. The starter only logs the link to the server console
// (and /api/auth/request-link returns it to the page in dev).
//
// Production: replace the body with your provider (Resend, SES, Postmark, SMTP...):
//   await fetch('https://api.provider.com/send', { method: 'POST', body: JSON.stringify({ to, subject, html }) })
export async function sendMagicLink(to: string, url: string): Promise<void> {
  console.info(`[mailer] magic link for ${to}: ${url}`);
}
