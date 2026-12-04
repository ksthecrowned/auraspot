import { generalLimit, supportCreateLimit } from '@/lib/ratelimit';
import {
  createProtectedRateLimitedProcedure,
  createRateLimitedProcedure,
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from '@/server/api/trpc';
import { renewDuePlans } from '@/server/db/utils/recurring';
import {
  cancelRecurringSupport,
  createSupportCheckout,
  editSupportMessage,
  getCheckout,
  getSupportPage,
  getSupporterHistory,
  getWithdrawalPage,
  hideSupportMessage,
  listVisibleDedications,
  requestWithdrawal,
  setSupportVisibility,
  startMobileMoneyPayment,
  startNyolePayment,
  startSaspayPayment,
  syncPayment,
  thankSupport,
} from '@/server/db/utils/support';
import { TRPCError } from '@trpc/server';
import {
  CancelRecurringSupportSchema,
  CheckoutPaymentSchema,
  CreateSupportSchema,
  EditSupportMessageSchema,
  HideSupportMessageSchema,
  PayCheckoutSchema,
  RequestWithdrawalSchema,
  SetSupportVisibilitySchema,
  SupportMessagesSchema,
  SupportSlugSchema,
  ThankSupportSchema,
} from '../schemas/support';

const rateLimitedSupport = createRateLimitedProcedure(supportCreateLimit);
const PAY_ERRORS = {
  'not-payable': 'Ce paiement a déjà été lancé.',
  'not-eligible': 'Cette fiche ne peut pas encore recevoir de dons.',
  'not-configured': 'Le paiement est momentanément indisponible.',
  'invalid-phone': 'Ce numéro de téléphone n’est pas valide.',
  'operator-refused':
    'L’opérateur a refusé la demande. Vérifiez le numéro et réessayez avec un nouveau don.',
  'provider-refused':
    'Le paiement n’a pas pu s’ouvrir. Réessayez dans un instant.',
  starting: 'Le paiement est en cours d’ouverture. Réessayez.',
} as const;

const rateLimitedPolling = createRateLimitedProcedure(generalLimit);
const rateLimitedWithdrawal =
  createProtectedRateLimitedProcedure(supportCreateLimit);

export const supportRouter = createTRPCRouter({
  page: publicProcedure.input(SupportSlugSchema).query(({ input }) => {
    return getSupportPage(input.slug);
  }),

  messages: rateLimitedPolling
    .input(SupportMessagesSchema)
    .query(async ({ input }) => {
      const personality = await getSupportPage(input.slug);
      if (!personality) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Cette fiche est introuvable.',
        });
      }
      return listVisibleDedications(personality.id, { page: input.page });
    }),

  create: rateLimitedSupport
    .input(CreateSupportSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await createSupportCheckout({
        slug: input.slug,
        amount: input.amount,
        displayName: input.displayName,
        isPublic: input.isPublic,
        message: input.message,
        userId: ctx.session?.user?.id ?? null,
        interval: input.interval,
      });
      if ('error' in result) {
        if (result.error === 'invalid-amount') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Ce montant n’est pas accepté.',
          });
        }
        if (result.error === 'account-required') {
          throw new TRPCError({
            code: 'UNAUTHORIZED',
            message: 'Un compte est nécessaire pour un soutien mensuel.',
          });
        }
        if (result.error === 'not-eligible') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Cette fiche ne peut pas encore recevoir de dons.',
          });
        }
        if (result.error === 'already-active') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Un soutien mensuel est déjà actif pour cette fiche.',
          });
        }
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Cette fiche est introuvable.',
        });
      }
      return result;
    }),

  checkout: publicProcedure.input(CheckoutPaymentSchema).query(({ input }) => {
    return getCheckout(input.paymentId);
  }),

  pay: rateLimitedSupport
    .input(PayCheckoutSchema)
    .mutation(async ({ input }) => {
      const result = await startMobileMoneyPayment(input);
      if ('error' in result) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: PAY_ERRORS[result.error ?? 'operator-refused'],
        });
      }
      return result;
    }),

  // Creates the Nyole session; the client then redirects to its url.
  payWithNyole: rateLimitedSupport
    .input(CheckoutPaymentSchema)
    .mutation(async ({ input }) => {
      const result = await startNyolePayment(input);
      if ('error' in result) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: PAY_ERRORS[result.error ?? 'provider-refused'],
        });
      }
      return { url: result.url };
    }),

  payWithSaspay: rateLimitedSupport
    .input(CheckoutPaymentSchema)
    .mutation(async ({ input }) => {
      const result = await startSaspayPayment(input);
      if ('error' in result) {
        throw new TRPCError({
          code: result.error === 'starting' ? 'CONFLICT' : 'BAD_REQUEST',
          message:
            ('message' in result && result.message) || PAY_ERRORS[result.error],
        });
      }
      return { url: result.url };
    }),

  // Polled by the checkout page while the payer approves on their phone.
  syncCheckout: rateLimitedPolling
    .input(CheckoutPaymentSchema)
    .mutation(async ({ input }) => {
      const status = await syncPayment({
        paymentId: input.paymentId,
      }).catch(() => 'pending' as const);
      if (!status) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Paiement introuvable.',
        });
      }
      return { status };
    }),

  history: protectedProcedure.query(async ({ ctx }) => {
    await renewDuePlans({ userId: ctx.user.id });
    return getSupporterHistory(ctx.user.id);
  }),

  thank: protectedProcedure
    .input(ThankSupportSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await thankSupport({
        userId: ctx.user.id,
        supportId: input.supportId,
        thankYouReply: input.thankYouReply,
      });
      if ('error' in result) {
        throw new TRPCError({
          code: result.error === 'forbidden' ? 'FORBIDDEN' : 'NOT_FOUND',
          message:
            result.error === 'forbidden'
              ? 'Vous ne pouvez pas remercier ce soutien.'
              : 'Ce soutien est introuvable.',
        });
      }
      return result.support;
    }),

  hideMessage: protectedProcedure
    .input(HideSupportMessageSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await hideSupportMessage({
        userId: ctx.user.id,
        email: ctx.user.email,
        supportId: input.supportId,
      });
      if ('error' in result) {
        throw new TRPCError({
          code: result.error === 'forbidden' ? 'FORBIDDEN' : 'NOT_FOUND',
          message:
            result.error === 'forbidden'
              ? 'Vous ne pouvez pas masquer ce message.'
              : 'Ce soutien est introuvable.',
        });
      }
      return result.support;
    }),

  editMessage: protectedProcedure
    .input(EditSupportMessageSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await editSupportMessage({
        userId: ctx.user.id,
        supportId: input.supportId,
        message: input.message,
      });
      if ('error' in result) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Ce soutien est introuvable.',
        });
      }
      return result.support;
    }),

  setVisibility: protectedProcedure
    .input(SetSupportVisibilitySchema)
    .mutation(async ({ ctx, input }) => {
      const result = await setSupportVisibility({
        userId: ctx.user.id,
        supportId: input.supportId,
        isPublic: input.isPublic,
      });
      if ('error' in result) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Ce soutien est introuvable.',
        });
      }
      return result.support;
    }),

  cancelRecurring: protectedProcedure
    .input(CancelRecurringSupportSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await cancelRecurringSupport({
        userId: ctx.user.id,
        recurringSupportId: input.recurringSupportId,
      });
      if ('error' in result) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Ce soutien mensuel est introuvable.',
        });
      }
      return result.recurringSupport;
    }),

  withdrawalPage: protectedProcedure
    .input(SupportSlugSchema)
    .query(async ({ ctx, input }) => {
      const result = await getWithdrawalPage(input.slug, ctx.user.id);
      if (!result) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Cette fiche est introuvable.',
        });
      }
      if ('forbidden' in result) {
        throw new TRPCError({ code: 'FORBIDDEN' });
      }
      return result;
    }),

  requestWithdrawal: rateLimitedWithdrawal
    .input(RequestWithdrawalSchema)
    .mutation(async ({ ctx, input }) => {
      const result = await requestWithdrawal({
        slug: input.slug,
        userId: ctx.user.id,
        grossAmount: input.grossAmount,
        payoutOperator: input.payoutOperator,
        payoutCountry: input.payoutCountry,
        payoutPhone: input.payoutPhone,
      });
      if ('error' in result) {
        if (result.error === 'invalid-phone') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Ce numéro de téléphone n’est pas valide.',
          });
        }
        if (result.error === 'forbidden') {
          throw new TRPCError({ code: 'FORBIDDEN' });
        }
        if (result.error === 'invalid-amount') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Ce montant dépasse le solde disponible.',
          });
        }
        if (result.error === 'already-pending') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Un retrait est déjà en cours pour cette fiche.',
          });
        }
        if (
          result.error === 'payout-failed' ||
          result.error === 'payout-unknown' ||
          result.error === 'not-configured'
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'message' in result && result.message
                ? result.message
                : 'Le versement n’a pas pu être envoyé.',
          });
        }
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Cette fiche est introuvable.',
        });
      }
      return result.withdrawal;
    }),
});
