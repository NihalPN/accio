import type { Metadata } from 'next';
import './console.css';

export const metadata: Metadata = {
  title: 'Ops Console · Dellivery NDR Rescue',
  description: 'Monitor NDR conversations, event timelines, takeover, and rescue metrics.',
};

export default function ConsoleLayout({ children }: { children: React.ReactNode }) {
  return <div className="ops-root">{children}</div>;
}
