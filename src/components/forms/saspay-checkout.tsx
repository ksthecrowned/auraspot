'use client';

import {
  AURA_ERROR,
  AURA_PRIMARY_BUTTON,
} from '@/components/forms/aura-fields';
import { usePaymentPolling } from '@/hooks/use-payment-polling';
import { api } from '@/trpc/react';
import { Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

type Action =
  | { kind: 'resume'; url: string }
  | { kind: 'retry' }
  | { kind: 'wait' }
  | null;

// Opens the SasPay hosted page. `null` means the session is not created yet
// and this screen starts it. `resume` is a return visit. `wait` means SasPay
// already has the session but its page address could not be read.
export default function SaspayCheckout({
  paymentId,
  action,
}: {
  paymentId: string;
  action: Action;
}) {
  const payWithSaspay = api.support.payWithSaspay.useMutation();
  const payRef = useRef(payWithSaspay);
  payRef.current = payWithSaspay;
  const [error, setError] = useState<string | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const busy = payWithSaspay.isPending || redirecting;
  usePaymentPolling(
    paymentId,
    action?.kind === 'resume' || action?.kind === 'wait'
  );

  const open = async () => {
    setError(null);
    const result = await payRef.current
      .mutateAsync({ paymentId })
      .catch((submitError: unknown) => {
        setError(
          submitError instanceof Error
            ? submitError.message
            : 'La page de paiement n’a pas pu s’ouvrir.'
        );
        return null;
      });
    if (result?.url) {
      setRedirecting(true);
      window.location.assign(result.url);
    }
  };

  useEffect(() => {
    if (action !== null) {
      return;
    }
    let cancelled = false;
    payRef.current
      .mutateAsync({ paymentId })
      .then((result) => {
        if (!cancelled) {
          setRedirecting(true);
          window.location.assign(result.url);
        }
      })
      .catch((submitError: unknown) => {
        if (!cancelled) {
          setError(
            submitError instanceof Error
              ? submitError.message
              : 'La page de paiement n’a pas pu s’ouvrir.'
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [action, paymentId]);

  if (action?.kind === 'resume') {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-center text-muted-foreground text-sm">
          Si vous avez déjà payé, cette page se met à jour toute seule.
        </p>
        <a href={action.url} className={AURA_PRIMARY_BUTTON}>
          Reprendre le paiement
        </a>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-3 text-center">
      {error ? (
        <>
          <p className={AURA_ERROR}>{error}</p>
          <button
            type="button"
            className={AURA_PRIMARY_BUTTON}
            disabled={busy}
            onClick={() => {
              open().catch(() => undefined);
            }}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              'Réessayer le paiement'
            )}
          </button>
        </>
      ) : (
        <>
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
          <p className="text-muted-foreground text-sm">
            {action?.kind === 'wait'
              ? 'Confirmation du paiement en cours.'
              : 'Ouverture de la page de paiement sécurisée.'}
          </p>
        </>
      )}
    </div>
  );
}
