import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '@/env.mjs';
import type { PaymentStatus } from './nyole';

// SasPay live (https://docs.saspay.me): hosted checkout for donations, payouts
// for withdrawals. The secret key stays on the server. Amounts are decimal
// strings. A webhook is only a hint — the status is always read back.

export const SASPAY_PROVIDER = 'saspay';
// providerReference while the checkout session is being created.
export const SASPAY_PENDING_PREFIX = 'saspay_pending_';

const LIVE_BASE_URL = 'https://api.saspay.me/api/v1';
const TRAILING_SLASH_RE = /\/$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNATURE_TOLERANCE_S = 5 * 60;
const REQUEST_TIMEOUT_MS = 15_000;

// Congo operators, same codes as the Pretty X payout map. SasPay's static
// catalogue lags behind; these are the method codes the live account routes.
const PAYOUT_METHODS: Record<string, Record<string, string>> = {
  CG: { mtn_momo: 'mtn_cg', airtel_money: 'airtel_cg' },
};

const NAME_SPLIT_RE = /\s+/;

export class SaspayError extends Error {
  readonly uncertain: boolean;

  // True when the call may have reached SasPay (timeout, 409, 429). The
  // withdrawal stays pending so a retry reuses the same Idempotency-Key.
  constructor(message: string, uncertain = false) {
    super(message);
    this.uncertain = uncertain;
  }
}

export function saspayEnabled() {
  return Boolean(env.SASPAY_SECRET_KEY);
}

function baseUrl() {
  return (env.SASPAY_BASE_URL ?? LIVE_BASE_URL).replace(TRAILING_SLASH_RE, '');
}

function secretKey() {
  const key = env.SASPAY_SECRET_KEY;
  if (!key) {
    throw new SaspayError('SasPay n’est pas configuré');
  }
  return key;
}

export function decimalAmount(amount: number) {
  if (!Number.isInteger(amount) || amount < 0) {
    throw new SaspayError('Montant invalide');
  }
  return `${amount}.00`;
}

export function splitCustomerName(name: string) {
  const parts = name.trim().split(NAME_SPLIT_RE).filter(Boolean);
  const first = parts[0] ?? 'Créateur';
  const last = parts.slice(1).join(' ') || 'AuraSpot';
  return { first_name: first, last_name: last };
}

export function saspayPayoutMethod(operator: string, iso: string) {
  return PAYOUT_METHODS[iso]?.[operator] ?? null;
}

export function unwrapSaspay<T extends Record<string, unknown>>(raw: unknown) {
  if (raw && typeof raw === 'object' && 'data' in raw) {
    const data = (raw as { data: unknown }).data;
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data as T;
    }
  }
  return (raw ?? {}) as T;
}

const KNOWN_ERRORS: Record<string, string> = {
  ip_not_whitelisted:
    'SasPay refuse le versement : l’adresse IP du serveur n’est pas autorisée. Ajoutez-la dans le tableau de bord SasPay.',
  insufficient_balance: 'Le solde SasPay est insuffisant pour ce versement.',
  currency_country_mismatch: 'La devise ne correspond pas au pays du numéro.',
  invalid_method: 'Cet opérateur n’est pas disponible pour ce pays.',
  invalid_country: 'Ce pays n’est pas disponible pour un versement.',
  payout_not_enabled:
    'Les versements SasPay ne sont pas activés sur le compte.',
  api_key_scope_forbidden: 'La clé SasPay n’autorise pas cette opération.',
};

function firstFieldError(error: Record<string, unknown>) {
  for (const value of Object.values(error)) {
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
    if (Array.isArray(value)) {
      const first = value.find(
        (item): item is string => typeof item === 'string' && item.length > 0
      );
      if (first) {
        return first;
      }
    }
  }
  return null;
}

export function saspayErrorMessage(raw: unknown, status: number) {
  if (!raw || typeof raw !== 'object') {
    return `SasPay a refusé l’opération (${status}).`;
  }
  const body = raw as Record<string, unknown>;
  const err = body.error;
  if (err && typeof err === 'object') {
    const error = err as Record<string, unknown>;
    const known =
      typeof error.code === 'string' ? KNOWN_ERRORS[error.code] : undefined;
    if (known) {
      return known;
    }
    if (typeof error.message === 'string' && error.message.length > 0) {
      return error.message.slice(0, 200);
    }
    if (typeof error.detail === 'string' && error.detail.length > 0) {
      return error.detail.slice(0, 200);
    }
    const field = firstFieldError(error);
    if (field) {
      return field.slice(0, 200);
    }
  }
  if (typeof body.code === 'string') {
    const known = KNOWN_ERRORS[body.code];
    if (known) {
      return known;
    }
  }
  if (typeof body.message === 'string' && body.message.length > 0) {
    return body.message.slice(0, 200);
  }
  return `SasPay a refusé l’opération (${status}).`;
}

async function saspayRequest(path: string, init: RequestInit = {}) {
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${secretKey()}`,
        ...init.headers,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const aborted =
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new SaspayError(
      aborted
        ? 'SasPay n’a pas répondu à temps. Réessayez dans un instant.'
        : 'SasPay est injoignable. Réessayez dans un instant.',
      true
    );
  }
  let raw: unknown = null;
  try {
    raw = await res.json();
  } catch {
    raw = null;
  }
  return { res, raw };
}

export async function createSaspayCheckout(input: {
  amount: number;
  currency: string;
  country: string;
  customerEmail: string;
  customerName: string;
  description: string;
  returnUrl?: string;
  metadata: Record<string, string>;
}) {
  const { res, raw } = await saspayRequest('/checkout-sessions/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: decimalAmount(input.amount),
      currency: input.currency,
      country: input.country,
      customer_email: input.customerEmail,
      customer_name: input.customerName,
      description: input.description,
      ...(input.returnUrl ? { return_url: input.returnUrl } : {}),
      metadata: input.metadata,
    }),
  });
  if (!res.ok) {
    throw new SaspayError(saspayErrorMessage(raw, res.status));
  }
  const data = unwrapSaspay<{ id?: unknown; checkout_url?: unknown }>(raw);
  if (typeof data.id !== 'string' || typeof data.checkout_url !== 'string') {
    throw new SaspayError('Réponse SasPay invalide');
  }
  return { id: data.id, checkoutUrl: data.checkout_url };
}

// Session status PAID, or the linked transaction SUCCESS, means the money
// arrived. Anything else stays pending until SasPay says it failed.
export function checkoutToPaymentStatus(input: {
  status?: string;
  transaction_status?: string;
}): PaymentStatus {
  const session = (input.status ?? '').toUpperCase();
  const transaction = (input.transaction_status ?? '').toUpperCase();
  if (session === 'PAID' || transaction === 'SUCCESS') {
    return 'success';
  }
  if (transaction === 'FAILED' || session === 'FAILED') {
    return 'failed';
  }
  if (
    session === 'CANCELLED' ||
    session === 'EXPIRED' ||
    transaction === 'CANCELLED'
  ) {
    return 'cancelled';
  }
  return 'pending';
}

export function payoutToPaymentStatus(
  status: string | undefined
): PaymentStatus {
  switch ((status ?? '').toUpperCase()) {
    case 'SUCCESS':
      return 'success';
    case 'FAILED':
      return 'failed';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'pending';
  }
}

export async function getSaspayCheckoutStatus(
  sessionId: string
): Promise<PaymentStatus> {
  const { res, raw } = await saspayRequest(
    `/checkout-sessions/${encodeURIComponent(sessionId)}/status/`
  );
  if (!res.ok) {
    throw new SaspayError(saspayErrorMessage(raw, res.status));
  }
  const data = unwrapSaspay<{
    status?: string;
    transaction_status?: string;
  }>(raw);
  return checkoutToPaymentStatus(data);
}

export async function getSaspayCheckoutUrl(sessionId: string) {
  const { res, raw } = await saspayRequest(
    `/checkout-sessions/${encodeURIComponent(sessionId)}/`
  );
  if (!res.ok) {
    throw new SaspayError(saspayErrorMessage(raw, res.status));
  }
  const data = unwrapSaspay<{ checkout_url?: unknown }>(raw);
  return typeof data.checkout_url === 'string' ? data.checkout_url : null;
}

export async function initializeSaspayPayout(input: {
  idempotencyKey: string;
  amount: number;
  currency: string;
  country: string;
  method: string;
  msisdn: string;
  description: string;
  customer: {
    email: string;
    first_name: string;
    last_name: string;
    phone: string;
  };
  metadata: Record<string, string>;
}) {
  const { res, raw } = await saspayRequest('/payouts/initialize/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': input.idempotencyKey,
    },
    body: JSON.stringify({
      amount: decimalAmount(input.amount),
      currency: input.currency,
      country: input.country,
      method: input.method,
      description: input.description,
      // Fees come out of the merchant wallet, so the number receives `amount`.
      fee_charge_mode: 'ADD_ON',
      customer: input.customer,
      recipient: { msisdn: input.msisdn },
      metadata: input.metadata,
    }),
  });
  if (!res.ok) {
    const uncertain = res.status === 409 || res.status === 429;
    throw new SaspayError(saspayErrorMessage(raw, res.status), uncertain);
  }
  const data = unwrapSaspay<{ id?: unknown }>(raw);
  if (typeof data.id !== 'string' || !data.id) {
    throw new SaspayError('Réponse SasPay invalide', true);
  }
  return { id: data.id };
}

export async function getSaspayPayoutStatus(
  payoutId: string
): Promise<PaymentStatus> {
  const { res, raw } = await saspayRequest(
    `/payouts/${encodeURIComponent(payoutId)}/verify/`
  );
  if (!res.ok) {
    throw new SaspayError(saspayErrorMessage(raw, res.status));
  }
  const data = unwrapSaspay<{ status?: string }>(raw);
  return payoutToPaymentStatus(data.status);
}

// X-Webhook-Signature is the hex HMAC-SHA256 of "<timestamp>.<raw body>".
const ACTIONABLE_WEBHOOK_EVENTS = new Set([
  'transaction.success',
  'transaction.failed',
  'transaction.cancelled',
]);

// The dashboard pings the URL with webhook.test, signed by a secret that is
// shown only after the webhook is saved. That ping must get a 2xx or SasPay
// refuses the URL. Only the events below can move money, so only they require
// a signature.
export function saspayWebhookRequiresSignature(event: string | null) {
  return event !== null && ACTIONABLE_WEBHOOK_EVENTS.has(event);
}

export function verifySaspaySignature(input: {
  secret: string;
  rawBody: string;
  signature: string | null;
  timestamp: string | null;
  nowSeconds: number;
}) {
  if (!(input.signature && input.timestamp)) {
    return false;
  }
  const seconds = Number(input.timestamp);
  if (
    !Number.isInteger(seconds) ||
    Math.abs(input.nowSeconds - seconds) > SIGNATURE_TOLERANCE_S
  ) {
    return false;
  }
  const expected = createHmac('sha256', input.secret)
    .update(`${input.timestamp}.${input.rawBody}`)
    .digest();
  const provided = Buffer.from(input.signature, 'hex');
  return (
    provided.length === expected.length && timingSafeEqual(provided, expected)
  );
}

export type SaspayWebhookTarget =
  | { paymentId: string }
  | { withdrawalId: string }
  | { providerReference: string };

// The payload only says which record to re-check. Prefer our ids from
// metadata; fall back to the checkout session id when SasPay echoes it.
export function saspayWebhookTarget(
  rawBody: string
): SaspayWebhookTarget | null {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const data = (body as { data?: unknown } | null)?.data;
  if (!data || typeof data !== 'object') {
    return null;
  }
  const record = data as {
    checkout_session_id?: unknown;
    metadata?: { payment_id?: unknown; withdrawal_id?: unknown };
  };
  const withdrawalId = record.metadata?.withdrawal_id;
  if (typeof withdrawalId === 'string' && UUID_RE.test(withdrawalId)) {
    return { withdrawalId };
  }
  const paymentId = record.metadata?.payment_id;
  if (typeof paymentId === 'string' && UUID_RE.test(paymentId)) {
    return { paymentId };
  }
  if (
    typeof record.checkout_session_id === 'string' &&
    UUID_RE.test(record.checkout_session_id)
  ) {
    return { providerReference: record.checkout_session_id };
  }
  return null;
}
