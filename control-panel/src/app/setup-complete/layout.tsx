import type { Metadata } from 'next';
import { pageTitle } from '@/lib/page-title';

/** Setup is YouEye's own: until the box has a name, its title is the product's. */
export const generateMetadata = (): Promise<Metadata> => pageTitle('YouEye');

export default function SetupCompleteLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="onboarding-shell first-run-page">
      {children}
    </main>
  );
}
