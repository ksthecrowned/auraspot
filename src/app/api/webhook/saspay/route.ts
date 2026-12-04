import { env } from '@/env.mjs';
import { alertAdmin } from '@/lib/alert-admin';
import {
  saspayWebhookRequiresSignature,
  saspayWebhookTarget,
  verifySaspaySignature,
} from '@/server/payments/saspay';

function ok() {
  return Response.json({ ok: true });
}

// SasPay checks the URL with GET, HEAD, and a signed webhook.test before
// saving it. Anything other than 2xx is reported as unreachable. The test is
// signed with a secret that does not exist here yet, so it is acknowledged
// without verification. It never credits a donation.
export function GET() {
  return ok();
}

export function HEAD() {
  return new Response(null, { status: 200 });
}

// A signed transaction event only says which donation or withdrawal to
// re-check: the status always comes from the SasPay API. A failed status
// read gets 503 so SasPay retries instead of dropping a payment.
export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-webhook-signature');
  const timestamp = request.headers.get('x-webhook-timestamp');
  const event = request.headers.get('x-webhook-event');
  if (!saspayWebhookRequiresSignature(event)) {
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

  const target = saspayWebhookTarget(rawBody);
  if (!target) {
    return Response.json({ ok: true });
  }

  try {
    const { syncPayment, syncWithdrawal } = await import(
      '@/server/db/utils/support'
    );
    if ('withdrawalId' in target) {
      await syncWithdrawal(target.withdrawalId);
    } else {
      await syncPayment(target);
    }
  } catch (err) {
    alertAdmin(
      'Erreur webhook SasPay',
      `${err instanceof Error ? err.message : String(err)}`
    ).catch(() => null);
    return Response.json({ error: 'retry' }, { status: 503 });
  }
  return Response.json({ ok: true });
}
