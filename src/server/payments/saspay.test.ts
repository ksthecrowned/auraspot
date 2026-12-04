import { afterEach, describe, expect, mock, test } from 'bun:test';
import { createHmac } from 'node:crypto';

const testEnv: {
  SASPAY_SECRET_KEY?: string;
  SASPAY_WEBHOOK_SECRET?: string;
  SASPAY_BASE_URL?: string;
} = {};
mock.module('@/env.mjs', () => ({ env: testEnv }));

const {
  checkoutToPaymentStatus,
  createSaspayCheckout,
  decimalAmount,
  initializeSaspayPayout,
  payoutToPaymentStatus,
  saspayErrorMessage,
  saspayPayoutMethod,
  saspayWebhookRequiresSignature,
  saspayWebhookTarget,
  splitCustomerName,
  unwrapSaspay,
  verifySaspaySignature,
} = await import('./saspay');

const SECRET = 'whsec_unit';
const BODY =
  '{"event":"transaction.success","data":{"metadata":{"payment_id":"6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b"}}}';
const NOW = 1_790_000_000;

function sign(timestamp: number, body: string, secret = SECRET) {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
}

describe('verifySaspaySignature', () => {
  test('accepts a valid signature', () => {
    expect(
      verifySaspaySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: sign(NOW, BODY),
        timestamp: String(NOW),
        nowSeconds: NOW + 10,
      })
    ).toBe(true);
  });

  test('rejects a missing signature', () => {
    expect(
      verifySaspaySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: null,
        timestamp: String(NOW),
        nowSeconds: NOW,
      })
    ).toBe(false);
  });

  test('rejects another secret', () => {
    expect(
      verifySaspaySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: sign(NOW, BODY, 'whsec_other'),
        timestamp: String(NOW),
        nowSeconds: NOW,
      })
    ).toBe(false);
  });

  test('rejects a modified body', () => {
    expect(
      verifySaspaySignature({
        secret: SECRET,
        rawBody: BODY.replace('6a7b', '6a7c'),
        signature: sign(NOW, BODY),
        timestamp: String(NOW),
        nowSeconds: NOW,
      })
    ).toBe(false);
  });

  test('rejects a timestamp older than 5 minutes', () => {
    expect(
      verifySaspaySignature({
        secret: SECRET,
        rawBody: BODY,
        signature: sign(NOW, BODY),
        timestamp: String(NOW),
        nowSeconds: NOW + 301,
      })
    ).toBe(false);
  });
});

describe('saspayWebhookRequiresSignature', () => {
  test('asks for a signature only on events that move money', () => {
    expect(saspayWebhookRequiresSignature('transaction.success')).toBe(true);
    expect(saspayWebhookRequiresSignature('transaction.failed')).toBe(true);
    expect(saspayWebhookRequiresSignature('transaction.cancelled')).toBe(true);
  });

  test('accepts the dashboard reachability ping without a signature', () => {
    expect(saspayWebhookRequiresSignature('webhook.test')).toBe(false);
    expect(saspayWebhookRequiresSignature(null)).toBe(false);
  });
});

describe('saspayWebhookTarget', () => {
  test('reads a donation from metadata', () => {
    expect(saspayWebhookTarget(BODY)).toEqual({
      paymentId: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b',
    });
  });

  test('reads a withdrawal before a payment id', () => {
    expect(
      saspayWebhookTarget(
        JSON.stringify({
          data: {
            metadata: {
              withdrawal_id: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b',
              payment_id: '11111111-1111-1111-1111-111111111111',
            },
          },
        })
      )
    ).toEqual({ withdrawalId: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b' });
  });

  test('falls back to the checkout session id', () => {
    expect(
      saspayWebhookTarget(
        JSON.stringify({
          data: {
            checkout_session_id: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b',
          },
        })
      )
    ).toEqual({
      providerReference: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b',
    });
  });

  test('ignores a payload we cannot link', () => {
    expect(saspayWebhookTarget('not json')).toBeNull();
    expect(saspayWebhookTarget('{}')).toBeNull();
    expect(saspayWebhookTarget('{"data":{"id":"txn_1"}}')).toBeNull();
  });
});

describe('amounts and payout methods', () => {
  test('formats whole francs as a decimal string', () => {
    expect(decimalAmount(2500)).toBe('2500.00');
    expect(() => decimalAmount(10.5)).toThrow('Montant invalide');
  });

  test('splits a display name for the payout customer', () => {
    expect(splitCustomerName('Awa Sossou')).toEqual({
      first_name: 'Awa',
      last_name: 'Sossou',
    });
    expect(splitCustomerName('Solo')).toEqual({
      first_name: 'Solo',
      last_name: 'AuraSpot',
    });
  });

  test('maps Congo operators to SasPay method codes', () => {
    expect(saspayPayoutMethod('mtn_momo', 'CG')).toBe('mtn_cg');
    expect(saspayPayoutMethod('airtel_money', 'CG')).toBe('airtel_cg');
    expect(saspayPayoutMethod('mtn_momo', 'CM')).toBeNull();
  });
});

describe('status mapping', () => {
  test('credits a paid checkout', () => {
    expect(checkoutToPaymentStatus({ status: 'PAID' })).toBe('success');
    expect(
      checkoutToPaymentStatus({
        status: 'PENDING',
        transaction_status: 'SUCCESS',
      })
    ).toBe('success');
  });

  test('does not credit an unknown status', () => {
    expect(checkoutToPaymentStatus({ status: 'PENDING' })).toBe('pending');
    expect(checkoutToPaymentStatus({})).toBe('pending');
  });

  test('maps payout statuses', () => {
    expect(payoutToPaymentStatus('SUCCESS')).toBe('success');
    expect(payoutToPaymentStatus('FAILED')).toBe('failed');
    expect(payoutToPaymentStatus('PENDING')).toBe('pending');
  });
});

describe('response envelope', () => {
  test('unwraps data and keeps a flat body', () => {
    expect(
      unwrapSaspay({ success: true, data: { id: 'a' }, code: 201 })
    ).toEqual({
      id: 'a',
    });
    expect(unwrapSaspay({ id: 'b' })).toEqual({ id: 'b' });
  });

  test('translates a known payout error', () => {
    expect(
      saspayErrorMessage(
        { error: { code: 'ip_not_whitelisted', message: 'nope' } },
        403
      )
    ).toContain('adresse IP');
  });

  test('surfaces field validation errors from SasPay', () => {
    expect(
      saspayErrorMessage(
        {
          success: false,
          error: { amount: ['Le montant minimum est de 200 XAF.'] },
          code: 400,
        },
        400
      )
    ).toBe('Le montant minimum est de 200 XAF.');
  });
});

describe('SasPay requests', () => {
  const realFetch = globalThis.fetch;
  let seen: { url: string; init?: RequestInit } | undefined;

  function stubFetch(body: unknown, status = 201) {
    globalThis.fetch = ((url: unknown, init?: RequestInit) => {
      seen = { url: String(url), init };
      return Promise.resolve(new Response(JSON.stringify(body), { status }));
    }) as unknown as typeof fetch;
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
    testEnv.SASPAY_SECRET_KEY = undefined;
    testEnv.SASPAY_BASE_URL = undefined;
    seen = undefined;
  });

  test('creates a live checkout with a decimal amount', async () => {
    testEnv.SASPAY_SECRET_KEY = 'sk_live_unit';
    stubFetch({
      success: true,
      data: {
        id: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b',
        checkout_url: 'https://pay.saspay.me/checkout/slug',
      },
      code: 201,
    });
    const session = await createSaspayCheckout({
      amount: 1500,
      currency: 'XAF',
      country: 'CG',
      customerEmail: 'don@auraspot.me',
      customerName: 'Donateur',
      description: 'Don à Jane',
      returnUrl: 'https://auraspot.me/support/checkout/x',
      metadata: { payment_id: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b' },
    });
    expect(session.checkoutUrl).toBe('https://pay.saspay.me/checkout/slug');
    expect(seen?.url).toBe('https://api.saspay.me/api/v1/checkout-sessions/');
    expect(seen?.init?.signal).toBeInstanceOf(AbortSignal);
    const payload = JSON.parse(String(seen?.init?.body));
    expect(payload.amount).toBe('1500.00');
    expect(payload.currency).toBe('XAF');
    expect(
      String(
        seen?.init?.headers &&
          (seen.init.headers as Record<string, string>).Authorization
      )
    ).toBe('Bearer sk_live_unit');
  });

  test('sends a payout with an idempotency key', async () => {
    testEnv.SASPAY_SECRET_KEY = 'sk_live_unit';
    stubFetch({ id: 'payout-1' });
    const payout = await initializeSaspayPayout({
      idempotencyKey: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b',
      amount: 900,
      currency: 'XAF',
      country: 'CG',
      method: 'mtn_cg',
      msisdn: '242061234567',
      description: 'Retrait AuraSpot',
      customer: {
        email: 'a@auraspot.me',
        first_name: 'Awa',
        last_name: 'Sossou',
        phone: '+242061234567',
      },
      metadata: { withdrawal_id: '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b' },
    });
    expect(payout.id).toBe('payout-1');
    expect(seen?.url).toBe('https://api.saspay.me/api/v1/payouts/initialize/');
    const headers = seen?.init?.headers as Record<string, string>;
    expect(headers['Idempotency-Key']).toBe(
      '6f1c2b8e-4a53-4c1e-9a0b-2f3d4e5f6a7b'
    );
    const payload = JSON.parse(String(seen?.init?.body));
    expect(payload.fee_charge_mode).toBe('ADD_ON');
    expect(payload.recipient.msisdn).toBe('242061234567');
  });

  test('keeps a timed-out payout retryable', async () => {
    testEnv.SASPAY_SECRET_KEY = 'sk_live_unit';
    globalThis.fetch = (() => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      return Promise.reject(error);
    }) as unknown as typeof fetch;
    await expect(
      initializeSaspayPayout({
        idempotencyKey: 'same',
        amount: 900,
        currency: 'XAF',
        country: 'CG',
        method: 'mtn_cg',
        msisdn: '242061234567',
        description: 'Retrait AuraSpot',
        customer: {
          email: 'a@auraspot.me',
          first_name: 'Awa',
          last_name: 'Sossou',
          phone: '+242061234567',
        },
        metadata: { withdrawal_id: 'same' },
      })
    ).rejects.toMatchObject({ uncertain: true });
  });
});
