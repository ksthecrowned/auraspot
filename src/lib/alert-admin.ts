import AdminAlertEmail from '@/components/emails/admin-alert';
import { env } from '@/env.mjs';
import { sendEmail } from '@/server/emails';
import { createElement } from 'react';

function adminEmails(): string[] {
  return (env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export async function alertAdmin(
  subject: string,
  details: string
): Promise<void> {
  const to = adminEmails();
  if (to.length === 0) return;
  await sendEmail({
    to,
    subject: `[AuraSpot] ${subject}`,
    react: createElement(AdminAlertEmail, { subject, details }),
  }).catch(() => null);
}
