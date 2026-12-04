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

function ok() {
  return Response.json({ ok: true });
}

// SasPay checks the URL with GET (and a POST that carries no signature)
// before saving it. Anything other than 2xx is reported as unreachable.
export function GET() {
  return ok();
}

export function HEAD() {
  return new Response(null, { status: 200 });
}

// SasPay signs every event. The body only says which donation or withdrawal
// to re-check: the status always comes from the SasPay API. A failed status
// read gets 503 so SasPay retries instead of dropping a payment.
export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-webhook-signature');
  const timestamp = request.headers.get('x-webhook-timestamp');
  const event = request.headers.get('x-webhook-event');
  if (!(signature || timestamp || event)) {
    return ok();
  }

  const secret = env.SASPAY_WEBHOOK_SECRET;
  const valid =
    !!secret &&
    verifySaspaySignature({
      secret,
      rawBody,
      signature,
      timestamp,
      nowSeconds: Math.floor(Date.now() / 1000),
    });
  if (!valid) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }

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
