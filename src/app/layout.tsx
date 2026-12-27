import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Dellivery NDR Rescue',
  description: 'Ops console and customer chat for failed deliveries',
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
