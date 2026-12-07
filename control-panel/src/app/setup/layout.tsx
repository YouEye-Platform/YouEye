import SetupSecureConnection from '@/components/setup/SetupSecureConnection';

export default function SetupLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="onboarding-shell first-run-page">
      {children}
      <SetupSecureConnection />
    </main>
  );
}
