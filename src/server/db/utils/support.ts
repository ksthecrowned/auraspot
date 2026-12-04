import { env } from '@/env.mjs';
import { isAdminEmail } from '@/lib/admin';
import { clampDedicationLines, dedicationForCreate } from '@/lib/dedication';
import {
  MAX_SUPPORT_AMOUNT,
  MAX_WITHDRAWAL_AMOUNT,
  MIN_SUPPORT_AMOUNT,
  NYOLE_HOLD_DAYS,
  SUPPORT_CURRENCY,
  blendedCommissionBps,
  commissionBpsFor,
  founderOfferEndsAt,
  splitWithdrawal,
  supportCommissionBps,
  withdrawableBalance,
} from '@/lib/money';
import { redis } from '@/lib/redis';
import {
  MobileMoneyError,
  type MobileMoneyOperator,
  getProviderStatus,
  isMobileMoneyOperator,
  operatorServes,
  requestToPay,
} from '@/server/payments/mobile-money';
import {
  NYOLE_PENDING_PREFIX,
  NYOLE_PROVIDER,
  NyoleError,
  type PaymentStatus,
  createNyoleSession,
  getNyoleSessionStatus,
  nyoleCheckoutAction,
  nyoleCheckoutUrl,
  nyoleEnabled,
} from '@/server/payments/nyole';
import { getCheckoutProvider } from '@/server/payments/provider';
import {
  SASPAY_PENDING_PREFIX,
  SASPAY_PROVIDER,
  SaspayError,
  createSaspayCheckout,
  getSaspayCheckoutStatus,
  getSaspayCheckoutUrl,
  getSaspayPayoutStatus,
  initializeSaspayPayout,
  saspayEnabled,
  saspayPayoutMethod,
  splitCustomerName,
} from '@/server/payments/saspay';
import { canTransition } from '@/server/payments/transitions';
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  sql,
} from 'drizzle-orm';
import { db } from '../db';
import {
  ledgerEntry,
  link,
  payment,
  paymentEvent,
  recurringSupport,
  support,
  withdrawal,
} from '../schema';
import { isProfileLinkEditor } from './link';
import { notifyGoalReached, notifySupportThanked } from './support-emails';
import { activeGoalId } from './support-goal';

const TRAILING_SLASH_RE = /\/$/;
import { fromStoredPhone, phoneCountry, toMsisdn } from '@/lib/phone-countries';
import { canReceiveSupport } from '@/lib/support-eligibility';
import { notifyPlanPaused } from './recurring-emails';
import { notifyWithdrawalReviewed } from './withdrawal-emails';

type Tx = Pick<typeof db, 'insert' | 'update'>;

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  if ('code' in error && error.code === '23505') {
    return true;
  }
  if ('cause' in error) {
    return isUniqueViolation(error.cause);
  }
  return false;
}

async function insertLedgerOnce(
  tx: Tx,
  values: typeof ledgerEntry.$inferInsert
) {
  await tx.insert(ledgerEntry).values(values).onConflictDoNothing();
}

export const getSupportPage = async (slug: string) => {
  const row = await db.query.link.findFirst({
    where: (table, { and: also, eq: equals }) =>
      also(
        equals(table.link, slug),
        equals(table.status, 'active'),
        equals(table.isPublic, true)
      ),
    columns: {
      id: true,
      link: true,
      name: true,
      image: true,
      theme: true,
      accentColor: true,
      darkMode: true,
      claimStatus: true,
      verificationStatus: true,
    },
  });
  if (!row) {
    return null;
  }
  const { link: rowSlug, ...rest } = row;
  return { ...rest, slug: rowSlug, canReceive: canReceiveSupport(row) };
};

export const DEDICATION_PAGE_SIZE = 20;

export type DedicationItem = {
  id: string;
  displayName: string;
  message: string;
  createdAt: Date;
  isMonthly: boolean;
  thankedAt: Date | null;
  thankYouReply: string | null;
};

function visibleDedicationFilters(personalityId: string) {
  return and(
    eq(support.personalityId, personalityId),
    eq(support.isPublic, true),
    isNotNull(support.message),
    isNull(support.messageHiddenAt),
    eq(payment.status, 'success'),
    eq(link.status, 'active')
  );
}

export const listVisibleDedications = async (
  personalityId: string,
  { page, pageSize = DEDICATION_PAGE_SIZE }: { page: number; pageSize?: number }
): Promise<{ items: DedicationItem[]; total: number }> => {
  const where = visibleDedicationFilters(personalityId);
  const [countRows, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(distinct ${support.id})` })
      .from(support)
      .innerJoin(payment, eq(payment.supportId, support.id))
      .innerJoin(link, eq(link.id, support.personalityId))
      .where(where),
    db
      .selectDistinct({
        id: support.id,
        displayName: support.displayName,
        message: support.message,
        createdAt: support.createdAt,
        recurringSupportId: support.recurringSupportId,
        thankedAt: support.thankedAt,
        thankYouReply: support.thankYouReply,
      })
      .from(support)
      .innerJoin(payment, eq(payment.supportId, support.id))
      .innerJoin(link, eq(link.id, support.personalityId))
      .where(where)
      .orderBy(desc(support.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  return {
    total: Number(countRows[0]?.count ?? 0),
    items: rows.flatMap((row) => {
      if (!row.message) {
        return [];
      }
      const name = row.displayName?.trim();
      return [
        {
          id: row.id,
          displayName: name || 'Quelqu’un',
          message: clampDedicationLines(row.message),
          createdAt: row.createdAt,
          isMonthly: row.recurringSupportId !== null,
          thankedAt: row.thankedAt,
          thankYouReply: row.thankYouReply,
        },
      ];
    }),
  };
};

// The fiche a payment is for can still receive donations: it may have lost
// its verification since the donation was created.
async function paymentFicheEligible(paymentId: string) {
  const row = await db.query.payment.findFirst({
    where: (table, { eq: equals }) => equals(table.id, paymentId),
    columns: { id: true },
    with: {
      support: {
        columns: { id: true },
        with: {
          personality: {
            columns: { claimStatus: true, verificationStatus: true },
          },
        },
      },
    },
  });
  const fiche = row?.support?.personality;
  return fiche ? canReceiveSupport(fiche) : false;
}

function addOneMonth(date: Date) {
  const next = new Date(date);
  next.setMonth(next.getMonth() + 1);
  return next;
}

export async function insertPendingPayment(supportId: string, amount: number) {
  const provider = getCheckoutProvider();
  const started = provider.start();
  const insertedPayment = await db
    .insert(payment)
    .values({
      supportId,
      provider: provider.id,
      providerReference: started.providerReference,
      status: 'pending',
      amount,
      currency: SUPPORT_CURRENCY,
    })
    .returning({ id: payment.id });
  const paymentRow = insertedPayment[0];
  if (!paymentRow) {
    throw new Error('payment-insert-failed');
  }
  return {
    paymentId: paymentRow.id,
    checkoutPath: `/support/checkout/${paymentRow.id}`,
  };
}

// Retry delay and number of failed renewals before a plan is paused.
export const RENEWAL_RETRY_DAYS = 3;
export const MAX_RENEWAL_FAILURES = 3;

async function planHasSuccessfulPayment(recurringSupportId: string) {
  const rows = await db
    .select({ id: payment.id })
    .from(payment)
    .innerJoin(support, eq(payment.supportId, support.id))
    .where(
      and(
        eq(support.recurringSupportId, recurringSupportId),
        eq(payment.status, 'success')
      )
    )
    .limit(1);
  return rows.length > 0;
}

// An "active" plan whose first payment never went through (abandoned
// checkout) is cancelled so the supporter can start again.
async function cancelUnpaidActivePlan(userId: string, personalityId: string) {
  const existing = await db.query.recurringSupport.findFirst({
    where: (table, { and: also, eq: equals }) =>
      also(
        equals(table.userId, userId),
        equals(table.personalityId, personalityId),
        equals(table.status, 'active')
      ),
    columns: { id: true },
  });
  if (!existing || (await planHasSuccessfulPayment(existing.id))) {
    return false;
  }
  await db
    .update(recurringSupport)
    .set({ status: 'cancelled', nextChargeAt: null, updatedAt: new Date() })
    .where(eq(recurringSupport.id, existing.id));
  return true;
}

async function insertActivePlan(
  input: {
    personalityId: string;
    userId: string;
    amount: number;
    displayName?: string;
    isPublic: boolean;
  },
  retried = false
): Promise<
  | { ok: true; id: string }
  | { ok: false; error: 'not-found' | 'already-active' }
> {
  try {
    const insertedPlan = await db
      .insert(recurringSupport)
      .values({
        personalityId: input.personalityId,
        userId: input.userId,
        amount: input.amount,
        currency: SUPPORT_CURRENCY,
        displayName: input.displayName,
        isPublic: input.isPublic,
        status: 'active',
      })
      .returning({ id: recurringSupport.id });
    const id = insertedPlan[0]?.id;
    if (!id) {
      return { ok: false as const, error: 'not-found' as const };
    }
    return { ok: true as const, id };
  } catch (error) {
    if (isUniqueViolation(error)) {
      if (
        !retried &&
        (await cancelUnpaidActivePlan(input.userId, input.personalityId))
      ) {
        return insertActivePlan(input, true);
      }
      return { ok: false as const, error: 'already-active' as const };
    }
    throw error;
  }
}

async function removeCheckoutDraft(
  supportId: string,
  recurringSupportId: string | null
) {
  await db.delete(support).where(eq(support.id, supportId));
  if (!recurringSupportId) {
    return;
  }
  await db
    .delete(recurringSupport)
    .where(eq(recurringSupport.id, recurringSupportId));
}

type CheckoutResult =
  | {
      error:
        | 'invalid-amount'
        | 'not-found'
        | 'account-required'
        | 'already-active'
        | 'not-eligible';
    }
  | { paymentId: string; checkoutPath: string };

export const createSupportCheckout = async (input: {
  slug: string;
  amount: number;
  displayName?: string;
  isPublic: boolean;
  message?: string;
  userId?: string | null;
  interval: 'once' | 'month';
}): Promise<CheckoutResult> => {
  if (
    input.amount < MIN_SUPPORT_AMOUNT ||
    input.amount > MAX_SUPPORT_AMOUNT ||
    !Number.isInteger(input.amount)
  ) {
    return { error: 'invalid-amount' as const };
  }

  const personalityRow = await getSupportPage(input.slug);
  if (!personalityRow) {
    return { error: 'not-found' as const };
  }
  if (!personalityRow.canReceive) {
    return { error: 'not-eligible' as const };
  }
  if (input.interval === 'month' && !input.userId) {
    return { error: 'account-required' as const };
  }

  // Prevent duplicate support rows from a double-submit (60-second window,
  // authenticated one-time donations only).
  if (input.userId && input.interval === 'once') {
    const recent = await db
      .select({ paymentId: payment.id })
      .from(payment)
      .innerJoin(support, eq(payment.supportId, support.id))
      .where(
        and(
          eq(support.personalityId, personalityRow.id),
          eq(support.userId, input.userId),
          eq(support.amount, input.amount),
          eq(payment.status, 'pending'),
          gte(payment.createdAt, new Date(Date.now() - 60_000))
        )
      )
      .limit(1);
    if (recent[0]) {
      return {
        paymentId: recent[0].paymentId,
        checkoutPath: `/support/checkout/${recent[0].paymentId}`,
      };
    }
  }

  let recurringSupportId: string | null = null;
  if (input.interval === 'month' && input.userId) {
    const plan = await insertActivePlan({
      personalityId: personalityRow.id,
      userId: input.userId,
      amount: input.amount,
      displayName: input.displayName,
      isPublic: input.isPublic,
    });
    if (!plan.ok) {
      return { error: plan.error };
    }
    recurringSupportId = plan.id;
  }

  const insertedSupport = await db
    .insert(support)
    .values({
      personalityId: personalityRow.id,
      userId: input.userId ?? null,
      recurringSupportId,
      amount: input.amount,
      currency: SUPPORT_CURRENCY,
      displayName: input.displayName,
      isPublic: input.isPublic,
      message: dedicationForCreate({
        message: input.message,
        isPublic: input.isPublic,
      }),
      goalId: await activeGoalId(personalityRow.id),
    })
    .returning({ id: support.id });
  const supportRow = insertedSupport[0];
  if (!supportRow) {
    if (recurringSupportId) {
      await db
        .delete(recurringSupport)
        .where(eq(recurringSupport.id, recurringSupportId));
    }
    return { error: 'not-found' as const };
  }

  try {
    return await insertPendingPayment(supportRow.id, input.amount);
  } catch (error) {
    await removeCheckoutDraft(supportRow.id, recurringSupportId);
    throw error;
  }
};

export const getCheckout = async (paymentId: string) => {
  const row = await db.query.payment.findFirst({
    where: (table, { eq: equals }) => equals(table.id, paymentId),
    columns: {
      id: true,
      provider: true,
      providerReference: true,
      status: true,
      amount: true,
      currency: true,
    },
    with: {
      support: {
        columns: { id: true, isPublic: true, displayName: true },
        with: {
          personality: {
            columns: { name: true, link: true, image: true, status: true },
          },
        },
      },
    },
  });
  if (!row?.support?.personality) {
    return null;
  }
  return {
    id: row.id,
    provider: row.provider,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    personalityName: row.support.personality.name,
    personalitySlug: row.support.personality.link,
    personalityImage: row.support.personality.image,
    personalityStatus: row.support.personality.status,
    isPublic: row.support.isPublic,
    displayName: row.support.displayName,
    // Still "sandbox": the SasPay session has not been created yet.
    canPay: row.provider === 'sandbox' && row.status === 'pending',
    // Nyole chosen: resume the open session, or retry if none was created.
    nyoleAction: nyoleCheckoutAction(row),
    saspayAction: await saspayCheckoutAction(row),
  };
};

async function saspayCheckoutAction(row: {
  provider: string;
  status: string;
  providerReference: string;
}) {
  if (row.provider !== SASPAY_PROVIDER || row.status !== 'pending') {
    return null;
  }
  if (row.providerReference.startsWith(SASPAY_PENDING_PREFIX)) {
    return { kind: 'retry' as const };
  }
  try {
    const url = await getSaspayCheckoutUrl(row.providerReference);
    return url ? { kind: 'resume' as const, url } : { kind: 'wait' as const };
  } catch {
    return { kind: 'wait' as const };
  }
}

async function recordPaymentEvent(
  tx: Tx,
  input: { eventId: string; providerReference: string; status: PaymentStatus }
) {
  await tx.insert(paymentEvent).values(input).onConflictDoNothing();
}

async function writePaymentLedger(
  tx: Tx,
  row: {
    id: string;
    amount: number;
    currency: string;
    supportId: string;
    personalityId: string;
  },
  status: 'success' | 'refunded',
  commissionBps?: number
) {
  if (status === 'success') {
    await insertLedgerOnce(tx, {
      personalityId: row.personalityId,
      supportId: row.supportId,
      paymentId: row.id,
      entryType: 'credit',
      amount: row.amount,
      currency: row.currency,
      commissionBps,
      idempotencyKey: `payment:${row.id}:credit`,
    });
    return;
  }
  await insertLedgerOnce(tx, {
    personalityId: row.personalityId,
    supportId: row.supportId,
    paymentId: row.id,
    entryType: 'debit',
    amount: row.amount,
    currency: row.currency,
    idempotencyKey: `payment:${row.id}:refund`,
  });
}

// First payment failed: the plan never started, cancel it. Renewal failed:
// retry in a few days, pause after MAX_RENEWAL_FAILURES.
// Returns true if the plan was paused and a notification should be sent.
async function applyPlanFailureTx(tx: Tx, planId: string): Promise<boolean> {
  const plan = await db.query.recurringSupport.findFirst({
    where: (table, { eq: equals }) => equals(table.id, planId),
    columns: { status: true, failedAttempts: true },
  });
  if (plan?.status !== 'active') {
    return false;
  }
  if (!(await planHasSuccessfulPayment(planId))) {
    await tx
      .update(recurringSupport)
      .set({ status: 'cancelled', nextChargeAt: null, updatedAt: new Date() })
      .where(eq(recurringSupport.id, planId));
    return false;
  }
  const failedAttempts = plan.failedAttempts + 1;
  const paused = failedAttempts >= MAX_RENEWAL_FAILURES;
  const retryAt = new Date();
  retryAt.setDate(retryAt.getDate() + RENEWAL_RETRY_DAYS);
  await tx
    .update(recurringSupport)
    .set({
      failedAttempts,
      status: paused ? 'paused' : 'active',
      nextChargeAt: paused ? null : retryAt,
      updatedAt: new Date(),
    })
    .where(eq(recurringSupport.id, planId));
  return paused;
}

export const applyPaymentEvent = async (input: {
  eventId: string;
  providerReference: string;
  status: PaymentStatus;
}) => {
  const existingEvent = await db.query.paymentEvent.findFirst({
    where: (table, { eq: equals }) => equals(table.eventId, input.eventId),
    columns: { id: true },
  });
  if (existingEvent) {
    return { ok: true as const, duplicate: true as const };
  }

  const row = await db.query.payment.findFirst({
    where: (table, { eq: equals }) =>
      equals(table.providerReference, input.providerReference),
    columns: {
      id: true,
      status: true,
      amount: true,
      currency: true,
      supportId: true,
      provider: true,
      payerPhone: true,
    },
    with: {
      support: {
        columns: {
          personalityId: true,
          recurringSupportId: true,
          goalId: true,
        },
        with: {
          personality: { columns: { founderSince: true } },
        },
      },
    },
  });
  if (!row?.support) {
    return { error: 'not-found' as const };
  }
  const commissionBpsAtPayment =
    input.status === 'success'
      ? commissionBpsFor(
          row.support.personality?.founderSince ?? null,
          new Date(),
          supportCommissionBps()
        )
      : undefined;
  if (row.status === input.status) {
    await recordPaymentEvent(db, input);
    return { ok: true as const, duplicate: true as const };
  }
  if (!canTransition(row.provider, row.status, input.status)) {
    return { error: 'invalid-transition' as const };
  }
  // Paid after we expired it (Nyole): credit it, leave the plan alone.
  const latePayment = row.status === 'cancelled';
  const planId = latePayment ? null : row.support.recurringSupportId;

  let planPausedId: string | null = null;
  await db.transaction(async (tx) => {
    if (input.status === 'success' || input.status === 'refunded') {
      await writePaymentLedger(
        tx,
        {
          id: row.id,
          amount: row.amount,
          currency: row.currency,
          supportId: row.supportId,
          personalityId: row.support.personalityId,
        },
        input.status,
        commissionBpsAtPayment
      );
    }

    await tx
      .update(payment)
      .set({ status: input.status, updatedAt: new Date() })
      .where(eq(payment.id, row.id));

    if (planId && input.status === 'success') {
      await tx
        .update(recurringSupport)
        .set({
          nextChargeAt: addOneMonth(new Date()),
          failedAttempts: 0,
          // Renewals are requested on the number that just paid.
          ...(isMobileMoneyOperator(row.provider) && row.payerPhone
            ? { payerOperator: row.provider, payerPhone: row.payerPhone }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(recurringSupport.id, planId),
            eq(recurringSupport.status, 'active')
          )
        );
    }
    if (planId && (input.status === 'failed' || input.status === 'cancelled')) {
      const paused = await applyPlanFailureTx(tx, planId);
      if (paused) planPausedId = planId;
    }
    await recordPaymentEvent(tx, input);
  });

  if (planPausedId) {
    await notifyPlanPaused(planPausedId).catch(() => null);
  }
  if (row.support.goalId) {
    await redis.del(`support-goal:${row.support.goalId}`);
    if (input.status === 'success') {
      await notifyGoalReached(row.support.goalId).catch(() => null);
    }
  }
  return { ok: true as const, duplicate: false as const };
};

// Callbacks need a public HTTPS URL; skipped for localhost.
function mobileMoneyCallbackUrl(operator: MobileMoneyOperator) {
  const base = env.NEXT_PUBLIC_URL.replace(TRAILING_SLASH_RE, '');
  if (!base.startsWith('https://')) {
    return undefined;
  }
  return `${base}/api/webhook/${operator === 'mtn_momo' ? 'momo' : 'airtel'}`;
}

// The payer picked an operator on the checkout page: send the USSD push.
// A payment is sent to an operator only once; if it fails the supporter
// starts a new donation.
export const startMobileMoneyPayment = async (input: {
  paymentId: string;
  operator: MobileMoneyOperator;
  country: string;
  phone: string;
}) => {
  const payer = toMsisdn(input.country, input.phone);
  if (!payer) {
    return { error: 'invalid-phone' as const };
  }
  if (!operatorServes(input.operator, payer.country.iso)) {
    return { error: 'not-configured' as const };
  }
  if (!(await paymentFicheEligible(input.paymentId))) {
    return { error: 'not-eligible' as const };
  }
  const reference = crypto.randomUUID();
  const [claimed] = await db
    .update(payment)
    .set({
      provider: input.operator,
      providerReference: reference,
      payerPhone: `+${payer.msisdn}`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(payment.id, input.paymentId),
        eq(payment.provider, 'sandbox'),
        eq(payment.status, 'pending')
      )
    )
    .returning({ id: payment.id, amount: payment.amount });
  if (!claimed) {
    return { error: 'not-payable' as const };
  }

  try {
    await requestToPay(input.operator, {
      reference,
      externalId: claimed.id,
      amount: claimed.amount,
      payer: {
        iso: payer.country.iso,
        msisdn: payer.msisdn,
        national: payer.national,
      },
      callbackUrl: mobileMoneyCallbackUrl(input.operator),
    });
  } catch (error) {
    await applyPaymentEvent({
      eventId: `${input.operator}:${reference}:request-failed`,
      providerReference: reference,
      status: 'failed',
    });
    return {
      error: 'operator-refused' as const,
      message: error instanceof MobileMoneyError ? error.message : undefined,
    };
  }
  return { ok: true as const };
};

function checkoutReturnUrl(paymentId: string) {
  const base = env.NEXT_PUBLIC_URL.replace(TRAILING_SLASH_RE, '');
  return `${base}/support/checkout/${paymentId}`;
}

// SasPay rejects a non-HTTPS return URL. Without one, the payer stays on
// SasPay's success page and the webhook (or a later visit) credits the gift.
function saspayReturnUrl(paymentId: string) {
  const url = checkoutReturnUrl(paymentId);
  return url.startsWith('https://') ? url : undefined;
}

const SASPAY_OPEN_WAIT_MS = 250;
const SASPAY_OPEN_ATTEMPTS = 8;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The payer chose Nyole on the checkout page: reserve the payment, create a
// hosted session and send them there. Idempotency-Key = payment id, so a
// double click or a retry after a crash gets the same session back.
export const startNyolePayment = async (input: { paymentId: string }) => {
  if (!nyoleEnabled()) {
    return { error: 'not-configured' as const };
  }
  if (!(await paymentFicheEligible(input.paymentId))) {
    return { error: 'not-eligible' as const };
  }
  const placeholder = `${NYOLE_PENDING_PREFIX}${input.paymentId}`;
  await db
    .update(payment)
    .set({
      provider: NYOLE_PROVIDER,
      providerReference: placeholder,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(payment.id, input.paymentId),
        eq(payment.provider, 'sandbox'),
        eq(payment.status, 'pending')
      )
    );

  const row = await db.query.payment.findFirst({
    where: (table, { eq: equals }) => equals(table.id, input.paymentId),
    columns: {
      provider: true,
      providerReference: true,
      status: true,
      amount: true,
      currency: true,
    },
  });
  if (!row || row.provider !== NYOLE_PROVIDER || row.status !== 'pending') {
    return { error: 'not-payable' as const };
  }
  if (!row.providerReference.startsWith(NYOLE_PENDING_PREFIX)) {
    return { ok: true as const, url: nyoleCheckoutUrl(row.providerReference) };
  }

  try {
    const session = await createNyoleSession({
      paymentId: input.paymentId,
      amount: row.amount,
      currency: row.currency,
      returnUrl: checkoutReturnUrl(input.paymentId),
    });
    // Only a payment still pending gets the session: never hand out a
    // session for a payment another request closed meanwhile.
    const [saved] = await db
      .update(payment)
      .set({ providerReference: session.id, updatedAt: new Date() })
      .where(
        and(
          eq(payment.id, input.paymentId),
          eq(payment.providerReference, placeholder),
          eq(payment.status, 'pending')
        )
      )
      .returning({ id: payment.id });
    if (!saved) {
      const current = await db.query.payment.findFirst({
        where: (table, { eq: equals }) => equals(table.id, input.paymentId),
        columns: { providerReference: true, status: true },
      });
      // A concurrent request saved the same session (same Idempotency-Key).
      if (
        current?.status === 'pending' &&
        current.providerReference === session.id
      ) {
        return { ok: true as const, url: session.url };
      }
      return { error: 'not-payable' as const };
    }
    return { ok: true as const, url: session.url };
  } catch (error) {
    // Refused, timed out or concurrent request in flight: the payment keeps
    // its placeholder, so a retry reuses the same Idempotency-Key. Failing it
    // here could close a payment whose session another request just opened.
    return {
      error: 'provider-refused' as const,
      message: error instanceof NyoleError ? error.message : undefined,
    };
  }
};

// The payer is sent to SasPay's page, where they pick the network. A session
// does not support Idempotency-Key, so a double click waits for the request
// that already claimed this payment instead of opening a second one.
type SaspayStartResult =
  | { ok: true; url: string }
  | {
      error: 'not-configured' | 'not-eligible' | 'starting' | 'not-payable';
    }
  | { error: 'provider-refused'; message?: string };

export const startSaspayPayment = async (
  input: { paymentId: string },
  depth = 0
): Promise<SaspayStartResult> => {
  if (!saspayEnabled()) {
    return { error: 'not-configured' as const };
  }
  if (!(await paymentFicheEligible(input.paymentId))) {
    return { error: 'not-eligible' as const };
  }
  const placeholder = `${SASPAY_PENDING_PREFIX}${input.paymentId}`;
  const [claimed] = await db
    .update(payment)
    .set({
      provider: SASPAY_PROVIDER,
      providerReference: placeholder,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(payment.id, input.paymentId),
        eq(payment.provider, 'sandbox'),
        eq(payment.status, 'pending')
      )
    )
    .returning({ id: payment.id });

  if (!claimed) {
    for (let attempt = 0; attempt < SASPAY_OPEN_ATTEMPTS; attempt++) {
      const current = await db.query.payment.findFirst({
        where: (table, { eq: equals }) => equals(table.id, input.paymentId),
        columns: { provider: true, providerReference: true, status: true },
      });
      if (
        current?.provider === SASPAY_PROVIDER &&
        current.status === 'pending' &&
        !current.providerReference.startsWith(SASPAY_PENDING_PREFIX)
      ) {
        try {
          const url = await getSaspayCheckoutUrl(current.providerReference);
          if (url) {
            return { ok: true as const, url };
          }
        } catch {
          return { error: 'starting' as const };
        }
      }
      if (current?.provider === 'sandbox' && current.status === 'pending') {
        if (depth >= 2) {
          return { error: 'starting' as const };
        }
        return startSaspayPayment(input, depth + 1);
      }
      await sleep(SASPAY_OPEN_WAIT_MS);
    }
    return { error: 'starting' as const };
  }

  const row = await db.query.payment.findFirst({
    where: (table, { eq: equals }) => equals(table.id, input.paymentId),
    columns: { amount: true, currency: true },
    with: {
      support: {
        columns: { displayName: true },
        with: {
          personality: { columns: { name: true } },
          user: { columns: { name: true, email: true } },
        },
      },
    },
  });
  if (!row) {
    return { error: 'not-payable' as const };
  }

  const personalityName = row.support?.personality?.name ?? 'AuraSpot';
  const customerName =
    row.support?.displayName?.trim() ||
    row.support?.user?.name?.trim() ||
    'Donateur';
  const customerEmail =
    row.support?.user?.email ?? `don.${input.paymentId}@auraspot.me`;

  try {
    const session = await createSaspayCheckout({
      amount: row.amount,
      currency: row.currency,
      country: 'CG',
      customerEmail,
      customerName,
      description: `Don à ${personalityName}`,
      returnUrl: saspayReturnUrl(input.paymentId),
      metadata: { payment_id: input.paymentId },
    });
    const [saved] = await db
      .update(payment)
      .set({ providerReference: session.id, updatedAt: new Date() })
      .where(
        and(
          eq(payment.id, input.paymentId),
          eq(payment.providerReference, placeholder),
          eq(payment.status, 'pending')
        )
      )
      .returning({ id: payment.id });
    if (!saved) {
      return { error: 'not-payable' as const };
    }
    return { ok: true as const, url: session.checkoutUrl };
  } catch (error) {
    await db
      .update(payment)
      .set({
        provider: 'sandbox',
        providerReference: `sandbox_${crypto.randomUUID()}`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(payment.id, input.paymentId),
          eq(payment.providerReference, placeholder),
          eq(payment.status, 'pending')
        )
      );
    return {
      error: 'provider-refused' as const,
      message: error instanceof SaspayError ? error.message : undefined,
    };
  }
};

// Reads the status from the provider and applies it. Used by the checkout
// page (polling), provider webhooks (whose payload is never trusted) and the
// stale-payment cleanup.
export const syncPayment = async (
  where: { paymentId: string } | { providerReference: string }
): Promise<PaymentStatus | null> => {
  const row = await db.query.payment.findFirst({
    where: (table, { eq: equals }) =>
      'paymentId' in where
        ? equals(table.id, where.paymentId)
        : equals(table.providerReference, where.providerReference),
    columns: { provider: true, providerReference: true, status: true },
  });
  if (!row) {
    return null;
  }
  const nyole = row.provider === NYOLE_PROVIDER;
  const saspay = row.provider === SASPAY_PROVIDER;
  // An expired hosted checkout can still be paid late (see canTransition).
  const open =
    row.status === 'pending' ||
    ((nyole || saspay) && row.status === 'cancelled');
  if (!open) {
    return row.status;
  }

  let status: PaymentStatus;
  if (nyole) {
    // Session not created yet: nothing to ask Nyole.
    if (row.providerReference.startsWith(NYOLE_PENDING_PREFIX)) {
      return row.status;
    }
    status = await getNyoleSessionStatus(row.providerReference);
  } else if (saspay) {
    if (row.providerReference.startsWith(SASPAY_PENDING_PREFIX)) {
      return row.status;
    }
    status = await getSaspayCheckoutStatus(row.providerReference);
  } else if (isMobileMoneyOperator(row.provider)) {
    status = await getProviderStatus(row.provider, row.providerReference);
  } else {
    return row.status;
  }

  if (
    status === 'pending' ||
    (row.status === 'cancelled' && status !== 'success')
  ) {
    return row.status;
  }
  await applyPaymentEvent({
    eventId: `${row.provider}:${row.providerReference}:${status}`,
    providerReference: row.providerReference,
    status,
  });
  return status;
};

async function ledgerEntries(personalityId: string) {
  const entries = await db
    .select({
      entryType: ledgerEntry.entryType,
      amount: ledgerEntry.amount,
      createdAt: ledgerEntry.createdAt,
      paymentId: ledgerEntry.paymentId,
      provider: payment.provider,
      commissionBps: ledgerEntry.commissionBps,
    })
    .from(ledgerEntry)
    .leftJoin(payment, eq(ledgerEntry.paymentId, payment.id))
    .where(eq(ledgerEntry.personalityId, personalityId));
  return entries;
}

export const getWithdrawalPage = async (slug: string, userId: string) => {
  const personalityRow = await db.query.link.findFirst({
    where: (table, { and: also, eq: equals }) =>
      also(
        equals(table.link, slug),
        equals(table.status, 'active'),
        equals(table.isPublic, true)
      ),
    columns: {
      id: true,
      link: true,
      name: true,
      userId: true,
      founderSince: true,
    },
  });
  if (!personalityRow) {
    return null;
  }
  const manager = await db.query.personalityManager.findFirst({
    where: (table, { and: also, eq: equals }) =>
      also(
        equals(table.personalityId, personalityRow.id),
        equals(table.userId, userId)
      ),
    columns: { id: true },
  });
  if (!manager && personalityRow.userId !== userId) {
    return { forbidden: true as const };
  }

  const openPayouts = await db
    .select({
      id: withdrawal.id,
      payoutReference: withdrawal.payoutReference,
    })
    .from(withdrawal)
    .where(
      and(
        eq(withdrawal.personalityId, personalityRow.id),
        eq(withdrawal.status, 'pending')
      )
    );
  for (const item of openPayouts) {
    if (item.payoutReference) {
      await syncWithdrawal(item.id).catch(() => null);
    }
  }

  const pendingRows = await db
    .select({ grossAmount: withdrawal.grossAmount })
    .from(withdrawal)
    .where(
      and(
        eq(withdrawal.personalityId, personalityRow.id),
        eq(withdrawal.status, 'pending')
      )
    );
  const reserved = pendingRows.reduce((sum, row) => sum + row.grossAmount, 0);
  const now = new Date();
  const mappedEntries = (await ledgerEntries(personalityRow.id)).map(
    (entry) => ({
      entryType: entry.entryType,
      amount: entry.amount,
      createdAt: entry.createdAt,
      paymentId: entry.paymentId,
      held: entry.provider === NYOLE_PROVIDER,
      commissionBps: entry.commissionBps,
    })
  );
  const balance = withdrawableBalance(
    mappedEntries,
    reserved,
    now,
    NYOLE_HOLD_DAYS
  );
  const defaultBps = supportCommissionBps();
  const offerEndsAt = personalityRow.founderSince
    ? founderOfferEndsAt(personalityRow.founderSince)
    : null;
  const requests = await db.query.withdrawal.findMany({
    where: (table, { eq: equals }) =>
      equals(table.personalityId, personalityRow.id),
    columns: {
      id: true,
      grossAmount: true,
      commissionAmount: true,
      netAmount: true,
      status: true,
      payoutOperator: true,
      payoutPhone: true,
      payoutReference: true,
      reviewNote: true,
      createdAt: true,
    },
    orderBy: (table, { desc }) => desc(table.createdAt),
    limit: 20,
  });
  const last = requests.find((item) => item.payoutPhone);
  const lastPhone = last?.payoutPhone
    ? fromStoredPhone(last.payoutPhone)
    : null;

  return {
    personality: {
      id: personalityRow.id,
      slug: personalityRow.link,
      name: personalityRow.name,
    },
    ...balance,
    founderOfferEndsAt: offerEndsAt && now < offerEndsAt ? offerEndsAt : null,
    commissionBps: blendedCommissionBps(mappedEntries, defaultBps),
    withdrawals: requests,
    lastPayout:
      last?.payoutOperator &&
      isMobileMoneyOperator(last.payoutOperator) &&
      lastPhone
        ? { operator: last.payoutOperator, ...lastPhone }
        : null,
  };
};

async function withdrawalResult(withdrawalId: string) {
  const row = await db.query.withdrawal.findFirst({
    where: (table, { eq: equals }) => equals(table.id, withdrawalId),
    columns: {
      id: true,
      status: true,
      netAmount: true,
      commissionAmount: true,
    },
  });
  return row ? { withdrawal: row } : { error: 'not-found' as const };
}

async function failWithdrawal(withdrawalId: string, note: string) {
  await applyPayoutEvent({
    eventId: `saspay:${withdrawalId}:failed`,
    withdrawalId,
    status: 'failed',
  });
  await db
    .update(withdrawal)
    .set({ reviewNote: note.slice(0, 500), updatedAt: new Date() })
    .where(eq(withdrawal.id, withdrawalId));
}

// Re-reads a payout at SasPay. The ledger is written only on SUCCESS, so a
// refusal leaves the amount available. PENDING keeps the withdrawal reserved.
export async function syncWithdrawal(withdrawalId: string) {
  const row = await db.query.withdrawal.findFirst({
    where: (table, { eq: equals }) => equals(table.id, withdrawalId),
    columns: { id: true, status: true, payoutReference: true },
  });
  if (!row) {
    return null;
  }
  if (row.status !== 'pending' || !row.payoutReference) {
    return row.status;
  }
  const status = await getSaspayPayoutStatus(row.payoutReference);
  if (status === 'pending' || status === 'refunded') {
    return row.status;
  }
  const result = await applyPayoutEvent({
    eventId: `saspay:${row.payoutReference}:${status}`,
    withdrawalId: row.id,
    status,
  });
  if ('ok' in result && !result.duplicate && status === 'success') {
    await notifyWithdrawalReviewed(row.id).catch(() => null);
  }
  if ('ok' in result && !result.duplicate && status === 'failed') {
    await db
      .update(withdrawal)
      .set({
        reviewNote:
          'Le versement Mobile Money a échoué. Le montant est de nouveau disponible.',
        updatedAt: new Date(),
      })
      .where(eq(withdrawal.id, row.id));
  }
  return status;
}

async function sendSaspayPayout(withdrawalId: string) {
  if (!saspayEnabled()) {
    await failWithdrawal(
      withdrawalId,
      'Les retraits sont momentanément indisponibles.'
    );
    return { error: 'not-configured' as const };
  }
  const row = await db.query.withdrawal.findFirst({
    where: (table, { eq: equals }) => equals(table.id, withdrawalId),
    columns: {
      id: true,
      status: true,
      netAmount: true,
      currency: true,
      payoutOperator: true,
      payoutPhone: true,
      payoutReference: true,
      requestedByUserId: true,
      personalityId: true,
    },
  });
  if (!row || row.status !== 'pending') {
    return { error: 'not-found' as const };
  }
  if (row.payoutReference) {
    await syncWithdrawal(row.id);
    return { ok: true as const };
  }
  const phone = row.payoutPhone ? fromStoredPhone(row.payoutPhone) : null;
  const country = phone ? phoneCountry(phone.iso) : null;
  const msisdn = phone && country ? `${country.dial}${phone.national}` : null;
  const method =
    row.payoutOperator && phone
      ? saspayPayoutMethod(row.payoutOperator, phone.iso)
      : null;
  if (!(phone && country && msisdn && method)) {
    await failWithdrawal(
      withdrawalId,
      'Ce numéro ne peut pas recevoir de versement.'
    );
    return { error: 'invalid-phone' as const };
  }
  if (row.currency !== 'XAF') {
    const message = 'La devise ne correspond pas au pays du numéro.';
    await failWithdrawal(withdrawalId, message);
    return { error: 'payout-failed' as const, message };
  }
  const account = await db.query.user.findFirst({
    where: (table, { eq: equals }) => equals(table.id, row.requestedByUserId),
    columns: { email: true, name: true },
  });
  if (!account) {
    await failWithdrawal(withdrawalId, 'Compte introuvable.');
    return { error: 'not-found' as const };
  }
  const names = splitCustomerName(account.name);
  let payoutId: string;
  try {
    const payout = await initializeSaspayPayout({
      idempotencyKey: row.id,
      amount: row.netAmount,
      currency: row.currency,
      country: phone.iso,
      method,
      msisdn,
      description: 'Retrait AuraSpot',
      customer: {
        email: account.email,
        first_name: names.first_name,
        last_name: names.last_name,
        phone: `+${msisdn}`,
      },
      metadata: {
        withdrawal_id: row.id,
        personality_id: row.personalityId,
      },
    });
    payoutId = payout.id;
  } catch (error) {
    if (error instanceof SaspayError && error.uncertain) {
      return { error: 'payout-unknown' as const, message: error.message };
    }
    const message =
      error instanceof SaspayError ? error.message : 'Le versement a échoué.';
    await failWithdrawal(withdrawalId, message);
    return { error: 'payout-failed' as const, message };
  }
  await db
    .update(withdrawal)
    .set({ payoutReference: payoutId, updatedAt: new Date() })
    .where(and(eq(withdrawal.id, row.id), eq(withdrawal.status, 'pending')));
  await syncWithdrawal(row.id).catch(() => null);
  return { ok: true as const };
}

export const requestWithdrawal = async (input: {
  slug: string;
  userId: string;
  grossAmount: number;
  payoutOperator: MobileMoneyOperator;
  payoutCountry: string;
  payoutPhone: string;
}) => {
  const payout = toMsisdn(input.payoutCountry, input.payoutPhone);
  if (!payout) {
    return { error: 'invalid-phone' as const };
  }
  const page = await getWithdrawalPage(input.slug, input.userId);
  if (!page) {
    return { error: 'not-found' as const };
  }
  if ('forbidden' in page) {
    return { error: 'forbidden' as const };
  }
  const parts = splitWithdrawal(input.grossAmount, page.commissionBps);
  if (
    !Number.isInteger(input.grossAmount) ||
    input.grossAmount < MIN_SUPPORT_AMOUNT ||
    input.grossAmount > MAX_WITHDRAWAL_AMOUNT ||
    parts.netAmount <= 0 ||
    input.grossAmount > page.available
  ) {
    return { error: 'invalid-amount' as const };
  }

  const pending = await db.query.withdrawal.findFirst({
    where: (table, { and: also, eq: equals }) =>
      also(
        equals(table.personalityId, page.personality.id),
        equals(table.status, 'pending')
      ),
    columns: { id: true, grossAmount: true },
  });
  if (pending) {
    if (pending.grossAmount !== input.grossAmount) {
      return { error: 'already-pending' as const };
    }
    const sent = await sendSaspayPayout(pending.id);
    if ('error' in sent && sent.error) {
      return sent;
    }
    return withdrawalResult(pending.id);
  }

  const inserted = await db
    .insert(withdrawal)
    .values({
      personalityId: page.personality.id,
      requestedByUserId: input.userId,
      grossAmount: input.grossAmount,
      commissionBps: page.commissionBps,
      commissionAmount: parts.commissionAmount,
      netAmount: parts.netAmount,
      currency: SUPPORT_CURRENCY,
      status: 'pending',
      payoutOperator: input.payoutOperator,
      payoutPhone: `+${payout.msisdn}`,
    })
    .returning({ id: withdrawal.id });
  const row = inserted[0];
  if (!row) {
    return { error: 'invalid-amount' as const };
  }
  const sent = await sendSaspayPayout(row.id);
  if ('error' in sent && sent.error) {
    return sent;
  }
  return withdrawalResult(row.id);
};

export const applyPayoutEvent = async (input: {
  eventId: string;
  withdrawalId: string;
  status: PaymentStatus;
}) => {
  const existingEvent = await db.query.paymentEvent.findFirst({
    where: (table, { eq: equals }) => equals(table.eventId, input.eventId),
    columns: { id: true },
  });
  if (existingEvent) {
    return { ok: true as const, duplicate: true as const };
  }

  const row = await db.query.withdrawal.findFirst({
    where: (table, { eq: equals }) => equals(table.id, input.withdrawalId),
    columns: {
      id: true,
      status: true,
      personalityId: true,
      grossAmount: true,
      commissionAmount: true,
      netAmount: true,
      currency: true,
    },
  });
  if (!row) {
    return { error: 'not-found' as const };
  }
  if (row.status === input.status) {
    await recordPaymentEvent(db, {
      eventId: input.eventId,
      providerReference: row.id,
      status: input.status,
    });
    return { ok: true as const, duplicate: true as const };
  }
  // Withdrawals follow the strict rules: no late-payment exception.
  if (!canTransition('payout', row.status, input.status)) {
    return { error: 'invalid-transition' as const };
  }

  await db.transaction(async (tx) => {
    if (input.status === 'success') {
      await insertLedgerOnce(tx, {
        personalityId: row.personalityId,
        withdrawalId: row.id,
        entryType: 'fee',
        amount: row.commissionAmount,
        currency: row.currency,
        idempotencyKey: `withdrawal:${row.id}:fee`,
      });
      await insertLedgerOnce(tx, {
        personalityId: row.personalityId,
        withdrawalId: row.id,
        entryType: 'withdrawal',
        amount: row.netAmount,
        currency: row.currency,
        idempotencyKey: `withdrawal:${row.id}:net`,
      });
    }
    await tx
      .update(withdrawal)
      .set({ status: input.status, updatedAt: new Date() })
      .where(eq(withdrawal.id, row.id));
    await recordPaymentEvent(tx, {
      eventId: input.eventId,
      providerReference: row.id,
      status: input.status,
    });
  });
  return { ok: true as const, duplicate: false as const };
};

async function pendingCheckoutPath(recurringSupportId: string) {
  const rows = await db.query.support.findMany({
    where: (table, { eq: equals }) =>
      equals(table.recurringSupportId, recurringSupportId),
    columns: { id: true },
    with: {
      payments: { columns: { id: true, status: true } },
    },
  });
  for (const row of rows) {
    const pending = row.payments.find((item) => item.status === 'pending');
    if (pending) {
      return `/support/checkout/${pending.id}`;
    }
  }
  return null;
}

export const getSupporterHistory = async (userId: string) => {
  const [supports, plans] = await Promise.all([
    db.query.support.findMany({
      where: (table, { eq: equals }) => equals(table.userId, userId),
      columns: {
        id: true,
        amount: true,
        displayName: true,
        isPublic: true,
        message: true,
        createdAt: true,
        recurringSupportId: true,
      },
      with: {
        personality: { columns: { name: true, link: true, image: true } },
        payments: { columns: { id: true, status: true } },
      },
      orderBy: (table, { desc }) => desc(table.createdAt),
      limit: 50,
    }),
    db.query.recurringSupport.findMany({
      where: (table, { and: also, eq: equals, inArray: inArrayOf }) =>
        also(
          equals(table.userId, userId),
          inArrayOf(table.status, ['active', 'paused'])
        ),
      columns: {
        id: true,
        status: true,
        amount: true,
        nextChargeAt: true,
        isPublic: true,
        personalityId: true,
      },
      with: {
        personality: { columns: { name: true, link: true, image: true } },
      },
      orderBy: (table, { desc }) => desc(table.createdAt),
    }),
  ]);

  // A support row is created when checkout opens. Only a successful payment
  // is a real soutien; a pending one can still be finished.
  const paidSupports: Array<{
    id: string;
    amount: number;
    displayName: string | null;
    isPublic: boolean;
    message: string | null;
    createdAt: Date;
    recurringSupportId: string | null;
    personality: { name: string; slug: string; image: string | null };
    paymentStatus: 'success';
  }> = [];
  const unfinished: Array<{
    id: string;
    amount: number;
    createdAt: Date;
    personality: { name: string; slug: string; image: string | null };
    checkoutPath: string;
  }> = [];

  for (const item of supports) {
    const personality = {
      name: item.personality.name,
      slug: item.personality.link,
      image: item.personality.image,
    };
    if (item.payments.some((entry) => entry.status === 'success')) {
      paidSupports.push({
        id: item.id,
        amount: item.amount,
        displayName: item.displayName,
        isPublic: item.isPublic,
        message: item.message,
        createdAt: item.createdAt,
        recurringSupportId: item.recurringSupportId,
        personality,
        paymentStatus: 'success',
      });
      continue;
    }
    const pending = item.payments.find((entry) => entry.status === 'pending');
    if (pending) {
      unfinished.push({
        id: item.id,
        amount: item.amount,
        createdAt: item.createdAt,
        personality,
        checkoutPath: `/support/checkout/${pending.id}`,
      });
    }
  }

  const recurrings: Array<{
    id: string;
    status: string;
    amount: number;
    nextChargeAt: Date | null;
    isPublic: boolean;
    personality: { name: string; slug: string; image: string | null };
    checkoutPath: string | null;
  }> = [];

  for (const plan of plans) {
    const checkoutPath = await pendingCheckoutPath(plan.id);
    const paid = await planHasSuccessfulPayment(plan.id);
    // Active plan with no paid month and nothing left to pay: abandoned
    // first checkout. Cancel so it is not listed as a monthly soutien.
    if (plan.status === 'active' && !paid && !checkoutPath) {
      await db
        .update(recurringSupport)
        .set({
          status: 'cancelled',
          nextChargeAt: null,
          updatedAt: new Date(),
        })
        .where(eq(recurringSupport.id, plan.id));
      continue;
    }
    if (!(paid || checkoutPath)) {
      continue;
    }
    recurrings.push({
      id: plan.id,
      status: plan.status,
      amount: plan.amount,
      nextChargeAt: plan.nextChargeAt,
      isPublic: plan.isPublic,
      personality: {
        name: plan.personality.name,
        slug: plan.personality.link,
        image: plan.personality.image,
      },
      checkoutPath,
    });
  }

  return {
    supports: paidSupports.slice(0, 30),
    unfinished: unfinished.slice(0, 10),
    recurrings,
  };
};

async function supportIsPaid(supportId: string) {
  const rows = await db
    .select({ id: payment.id })
    .from(payment)
    .where(and(eq(payment.supportId, supportId), eq(payment.status, 'success')))
    .limit(1);
  return rows.length > 0;
}

export const setSupportVisibility = async (input: {
  userId: string;
  supportId: string;
  isPublic: boolean;
}) => {
  if (!(await supportIsPaid(input.supportId))) {
    return { error: 'not-found' as const };
  }
  const updated = await db
    .update(support)
    .set({ isPublic: input.isPublic })
    .where(
      and(eq(support.id, input.supportId), eq(support.userId, input.userId))
    )
    .returning({ id: support.id, isPublic: support.isPublic });
  if (!updated[0]) {
    return { error: 'not-found' as const };
  }
  return { support: updated[0] };
};

async function supportWithPersonality(supportId: string) {
  return db.query.support.findFirst({
    where: (table, { eq: equals }) => equals(table.id, supportId),
    columns: { id: true, personalityId: true, isPublic: true },
    with: {
      personality: { columns: { id: true, userId: true } },
    },
  });
}

export const thankSupport = async (input: {
  userId: string;
  supportId: string;
  thankYouReply?: string;
}) => {
  const row = await supportWithPersonality(input.supportId);
  if (!row?.personality) {
    return { error: 'not-found' as const };
  }
  if (!(await supportIsPaid(input.supportId))) {
    return { error: 'not-found' as const };
  }
  const allowed = await isProfileLinkEditor(input.userId, {
    id: row.personality.id,
    userId: row.personality.userId ?? '',
  });
  if (!allowed) {
    return { error: 'forbidden' as const };
  }
  const updated = await db
    .update(support)
    .set({
      thankedAt: new Date(),
      thankYouReply: input.thankYouReply ?? null,
    })
    .where(eq(support.id, row.id))
    .returning({ id: support.id, thankedAt: support.thankedAt });
  if (!updated[0]) {
    return { error: 'not-found' as const };
  }
  await notifySupportThanked(row.id).catch(() => null);
  return { support: updated[0] };
};

export const hideSupportMessage = async (input: {
  userId: string;
  email?: string | null;
  supportId: string;
}) => {
  const row = await supportWithPersonality(input.supportId);
  if (!row?.personality) {
    return { error: 'not-found' as const };
  }
  const editor = await isProfileLinkEditor(input.userId, {
    id: row.personality.id,
    userId: row.personality.userId ?? '',
  });
  if (!(editor || isAdminEmail(input.email))) {
    return { error: 'forbidden' as const };
  }
  const updated = await db
    .update(support)
    .set({ messageHiddenAt: new Date() })
    .where(eq(support.id, row.id))
    .returning({ id: support.id });
  if (!updated[0]) {
    return { error: 'not-found' as const };
  }
  return { support: updated[0] };
};

export const editSupportMessage = async (input: {
  userId: string;
  supportId: string;
  message?: string;
}) => {
  if (!(await supportIsPaid(input.supportId))) {
    return { error: 'not-found' as const };
  }
  const text = input.message?.trim() ?? '';
  const updated = await db
    .update(support)
    .set({ message: text || null })
    .where(
      and(eq(support.id, input.supportId), eq(support.userId, input.userId))
    )
    .returning({ id: support.id, message: support.message });
  if (!updated[0]) {
    return { error: 'not-found' as const };
  }
  return { support: updated[0] };
};

export const cancelRecurringSupport = async (input: {
  userId: string;
  recurringSupportId: string;
}) => {
  const updated = await db
    .update(recurringSupport)
    .set({ status: 'cancelled', updatedAt: new Date(), nextChargeAt: null })
    .where(
      and(
        eq(recurringSupport.id, input.recurringSupportId),
        eq(recurringSupport.userId, input.userId),
        inArray(recurringSupport.status, ['active', 'paused'])
      )
    )
    .returning({ id: recurringSupport.id });
  if (!updated[0]) {
    return { error: 'not-found' as const };
  }
  return { recurringSupport: updated[0] };
};

export const listPublicSupporterNames = async (personalityId: string) => {
  const rows = await db
    .select({ displayName: support.displayName })
    .from(support)
    .innerJoin(payment, eq(payment.supportId, support.id))
    .where(
      and(
        eq(support.personalityId, personalityId),
        eq(support.isPublic, true),
        eq(payment.status, 'success')
      )
    );
  return [
    ...new Set(
      rows.flatMap((row) => (row.displayName ? [row.displayName] : []))
    ),
  ];
};

export const getSupportersPreview = async (
  personalityId: string,
  limit = 5
) => {
  const succeeded = and(
    eq(support.personalityId, personalityId),
    eq(payment.status, 'success')
  );

  const [countRows, publicRows] = await Promise.all([
    db
      .select({ count: sql<number>`count(distinct ${support.id})` })
      .from(support)
      .innerJoin(payment, eq(payment.supportId, support.id))
      .where(succeeded),
    db
      .select({ displayName: support.displayName })
      .from(support)
      .innerJoin(payment, eq(payment.supportId, support.id))
      .where(
        and(
          succeeded,
          eq(support.isPublic, true),
          isNotNull(support.displayName)
        )
      )
      .orderBy(desc(support.createdAt))
      .limit(limit * 4),
  ]);

  const names = [
    ...new Set(
      publicRows.flatMap((row) =>
        row.displayName?.trim() ? [row.displayName.trim()] : []
      )
    ),
  ].slice(0, limit);

  return {
    count: Number(countRows[0]?.count ?? 0),
    recent: names.map((displayName) => ({ displayName })),
  };
};

// Successful supports per personality, for directory cards. No amounts.
export const countSupportsByPersonality = async (personalityIds: string[]) => {
  if (personalityIds.length === 0) {
    return new Map<string, number>();
  }
  const rows = await db
    .select({
      personalityId: support.personalityId,
      count: sql<number>`count(distinct ${support.id})`,
    })
    .from(support)
    .innerJoin(payment, eq(payment.supportId, support.id))
    .where(
      and(
        inArray(support.personalityId, personalityIds),
        eq(payment.status, 'success')
      )
    )
    .groupBy(support.personalityId);

  return new Map(rows.map((row) => [row.personalityId, Number(row.count)]));
};

// Personalities with the most successful supports since `since` (home page).
export const topSupportedPersonalityIds = async (
  since: Date,
  limit: number
) => {
  const rows = await db
    .select({
      personalityId: support.personalityId,
      count: sql<number>`count(distinct ${support.id})`,
    })
    .from(support)
    .innerJoin(payment, eq(payment.supportId, support.id))
    .where(and(eq(payment.status, 'success'), gte(support.createdAt, since)))
    .groupBy(support.personalityId)
    .orderBy(desc(sql`count(distinct ${support.id})`))
    .limit(limit);

  return rows.map((row) => row.personalityId);
};

// Payouts leave through SasPay as soon as they are requested. Confirming one
// here would pay twice, or write the ledger before the money moves.
export const reviewWithdrawal = (_input: {
  withdrawalId: string;
  reviewerId: string;
  decision: 'paid' | 'refused';
  reference?: string;
  note?: string;
}) => {
  return { error: 'automatic' as const };
};
