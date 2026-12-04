import { LOGO_URL } from '@/lib/site';

export default function AdminAlertEmail({
  subject,
  details,
}: {
  subject: string;
  details: string;
}) {
  return (
    <div
      style={{
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        backgroundColor: '#fef2f2',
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
          border: '1px solid #fca5a5',
        }}
      >
        <div
          style={{
            padding: '24px 28px 0 28px',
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
        <div style={{ padding: '20px 28px 28px 28px' }}>
          <h1
            style={{
              fontSize: '18px',
              fontWeight: 700,
              color: '#dc2626',
              margin: '0 0 16px 0',
            }}
          >
            ⚠ {subject}
          </h1>
          <pre
            style={{
              fontSize: '13px',
              color: '#27272a',
              backgroundColor: '#f4f4f5',
              borderRadius: '8px',
              padding: '12px 14px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              margin: 0,
            }}
          >
            {details}
          </pre>
        </div>
      </div>
    </div>
  );
}
