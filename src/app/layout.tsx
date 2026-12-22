import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Dellivery NDR Rescue',
  description: 'Foundation for NDR rescue agent, TMS client, and ops console',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
