export default function SetupCompleteLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="onboarding-shell first-run-page">
      {children}
    </main>
  );
}
