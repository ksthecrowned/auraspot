import { LOGO_URL } from '@/lib/site';

export default function PaymentReminderEmail({
  personalityName,
  amount,
  checkoutUrl,
}: {
  personalityName: string;
  amount: string;
  checkoutUrl: string;
}) {
  const text = { fontSize: '14px', color: '#52525b', lineHeight: 1.6 };

  return (
    <div
      style={{
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        backgroundColor: '#f4f4f5',
        padding: '40px 16px',
      }}
    >
      <div
        style={{
          maxWidth: '480px',
          margin: '0 auto',
          backgroundColor: '#ffffff',
          borderRadius: '16px',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            padding: '28px 28px 0 28px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          {/* biome-ignore lint/nursery/noImgElement: email template */}
          <img
            src={LOGO_URL}
            alt="AuraSpot"
            width="32"
            height="32"
            style={{ borderRadius: '8px' }}
          />
          <span style={{ fontSize: '15px', fontWeight: 700, color: '#09090b' }}>
            AuraSpot
          </span>
        </div>

        <div style={{ padding: '24px 28px 28px 28px' }}>
          <h1
            style={{
              fontSize: '22px',
              fontWeight: 700,
              color: '#09090b',
              margin: '0 0 16px 0',
            }}
          >
            Votre don n'est pas finalisé
          </h1>

          <p style={{ ...text, margin: '0 0 20px 0' }}>
            Votre don de <strong>{amount}</strong> à{' '}
            <strong>{personalityName}</strong> est en attente de paiement.
            Cliquez ci-dessous pour le finaliser.
          </p>

          <div style={{ textAlign: 'center', marginBottom: '20px' }}>
            <a
              href={checkoutUrl}
              style={{
                display: 'inline-block',
                padding: '12px 32px',
                backgroundColor: '#09090b',
                color: '#ffffff',
                borderRadius: '10px',
                textDecoration: 'none',
                fontWeight: 600,
                fontSize: '14px',
              }}
            >
              Finaliser mon don
            </a>
          </div>

          <p
            style={{
              ...text,
              margin: 0,
              fontSize: '12px',
              color: '#a1a1aa',
              textAlign: 'center',
            }}
          >
            Ce lien expirera dans les prochains jours. Si vous ne souhaitez
            plus faire ce don, vous pouvez ignorer cet email.
          </p>
        </div>
      </div>
    </div>
  );
}
