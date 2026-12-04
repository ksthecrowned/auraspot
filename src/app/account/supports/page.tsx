import { AuraAvatar } from '@/components/aura-avatar';
import { AURA_CARD_CLASS } from '@/components/forms/aura-fields';
import {
  CancelRecurringButton,
  SupportMessageEditor,
  SupportPrivacyToggle,
} from '@/components/forms/supporter-history-actions';
import PersonalityPageShell from '@/components/personality-page-shell';
import { auth } from '@/lib/auth';
import { formatFcfa } from '@/lib/money';
import { api } from '@/trpc/server';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: 'Mes soutiens',
  robots: { index: false, follow: false },
};

const LINK_CLASS = 'font-medium text-sm underline-offset-4 hover:underline';

function formatDate(value: Date | null) {
  if (!value) {
    return null;
  }
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' }).format(
    value
  );
}

// Mobile money cannot debit automatically: each month a payment request is
// sent, so the wording says "demande", not "prélèvement".
function recurringMeta(plan: {
  status: string;
  nextChargeAt: Date | null;
  checkoutPath: string | null;
}) {
  if (plan.status === 'paused') {
    return 'En pause après plusieurs paiements non aboutis';
  }
  if (plan.checkoutPath) {
    return 'Paiement du mois en attente';
  }
  const date = formatDate(plan.nextChargeAt);
  return date ? `Prochaine demande de paiement le ${date}` : null;
}

function SupportCard({
  personality,
  amount,
  meta,
  children,
}: {
  personality: { name: string; slug: string; image: string | null };
  amount: string;
  meta?: string | null;
  children: ReactNode;
}) {
  return (
    <li className={AURA_CARD_CLASS}>
      <div className="flex items-center gap-3">
        <AuraAvatar
          name={personality.name}
          image={personality.image}
          className="size-12 p-0.5"
        />
        <div className="min-w-0 flex-1">
          <Link
            href={`/${personality.slug}`}
            className="block truncate font-brand font-semibold hover:underline"
          >
            {personality.name}
          </Link>
          {meta && <p className="text-muted-foreground text-xs">{meta}</p>}
        </div>
        <span className="shrink-0 font-bold font-brand">{amount}</span>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3">
        {children}
      </div>
    </li>
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h2 className="font-semibold text-muted-foreground text-xs uppercase tracking-wider">
      {children}
    </h2>
  );
}

export default async function SupporterHistoryPage() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    redirect('/app/sign-in?redirectUrl=/account/supports');
  }

  const history = await api.support.history();

  return (
    <PersonalityPageShell
      title="Mes soutiens"
      subtitle="Les montants ne sont visibles que par vous. Un nom public n’affiche jamais le montant."
      back={{ href: '/explore', label: 'Explorer' }}
      bare
    >
      <div className="flex flex-col gap-10">
        <section className="flex flex-col gap-3">
          <SectionTitle>Dons mensuels</SectionTitle>
          {history.recurrings.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              Aucun don mensuel en cours.
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {history.recurrings.map((plan) => (
                <SupportCard
                  key={plan.id}
                  personality={plan.personality}
                  amount={`${formatFcfa(plan.amount)} / mois`}
                  meta={recurringMeta(plan)}
                >
                  {plan.checkoutPath && (
                    <Link href={plan.checkoutPath} className={LINK_CLASS}>
                      Payer le renouvellement
                    </Link>
                  )}
                  <Link
                    href={`/support/${plan.personality.slug}?amount=${plan.amount}`}
                    className={LINK_CLASS}
                  >
                    {plan.status === 'paused' ? 'Reprendre' : 'Nouveau montant'}
                  </Link>
                  <CancelRecurringButton recurringSupportId={plan.id} />
                </SupportCard>
              ))}
            </ul>
          )}
        </section>

        {history.unfinished.length > 0 && (
          <section className="flex flex-col gap-3">
            <SectionTitle>Paiements à finaliser</SectionTitle>
            <ul className="flex flex-col gap-3">
              {history.unfinished.map((item) => (
                <SupportCard
                  key={item.id}
                  personality={item.personality}
                  amount={formatFcfa(item.amount)}
                  meta={[formatDate(item.createdAt), 'Paiement non abouti']
                    .filter(Boolean)
                    .join(' · ')}
                >
                  <Link href={item.checkoutPath} className={LINK_CLASS}>
                    Finaliser le paiement
                  </Link>
                  <Link
                    href={`/support/${item.personality.slug}?amount=${item.amount}`}
                    className={LINK_CLASS}
                  >
                    Recommencer
                  </Link>
                </SupportCard>
              ))}
            </ul>
          </section>
        )}

        <section className="flex flex-col gap-3">
          <SectionTitle>Historique</SectionTitle>
          {history.supports.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              Vous n’avez pas encore fait de don.{' '}
              <Link href="/explore" className={LINK_CLASS}>
                Découvrir des personnalités
              </Link>
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {history.supports.map((item) => (
                <SupportCard
                  key={item.id}
                  personality={item.personality}
                  amount={formatFcfa(item.amount)}
                  meta={formatDate(item.createdAt)}
                >
                  <SupportPrivacyToggle
                    supportId={item.id}
                    isPublic={item.isPublic}
                  />
                  <SupportMessageEditor
                    supportId={item.id}
                    message={item.message}
                  />
                  <Link
                    href={`/support/${item.personality.slug}?amount=${item.amount}`}
                    className={LINK_CLASS}
                  >
                    Donner à nouveau
                  </Link>
                </SupportCard>
              ))}
            </ul>
          )}
        </section>
      </div>
    </PersonalityPageShell>
  );
}
