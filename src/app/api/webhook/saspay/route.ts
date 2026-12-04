import { env } from '@/env.mjs';
import { syncPayment, syncWithdrawal } from '@/server/db/utils/support';
import {
  saspayWebhookTarget,
  verifySaspaySignature,
} from '@/server/payments/saspay';

const HANDLED = new Set([
  'transaction.success',
  'transaction.failed',
  'transaction.cancelled',
]);

// SasPay signs every event. The body only says which donation or withdrawal
// to re-check: the status always comes from the SasPay API. A failed status
// read gets 503 so SasPay retries instead of dropping a payment.
export async function POST(request: Request) {
  const rawBody = await request.text();
  const secret = env.SASPAY_WEBHOOK_SECRET;
  const valid =
    !!secret &&
    verifySaspaySignature({
      secret,
      rawBody,
      signature: request.headers.get('x-webhook-signature'),
      timestamp: request.headers.get('x-webhook-timestamp'),
      nowSeconds: Math.floor(Date.now() / 1000),
    });
  if (!valid) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }

  const event = request.headers.get('x-webhook-event');
  if (!(event && HANDLED.has(event))) {
    return Response.json({ ok: true });
  }

  const target = saspayWebhookTarget(rawBody);
  if (!target) {
    return Response.json({ ok: true });
  }

  try {
    if ('withdrawalId' in target) {
      await syncWithdrawal(target.withdrawalId);
    } else {
      await syncPayment(target);
    }
  } catch {
    return Response.json({ error: 'retry' }, { status: 503 });
  }
  return Response.json({ ok: true });
}
