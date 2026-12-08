'use client';


import { useTranslations as useInterfaceTranslations } from "next-intl";
import { useState } from 'react';
import { AlertTriangle, Trash2, Package, Database, Globe, Shield, HardDrive } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useTranslations } from 'next-intl';
import type { MarketApp } from '@/lib/market/types';
import { uninstallRemovals, type UninstallRemoval } from '@/lib/market/uninstall-removals';

interface UninstallDialogProps {
  app: MarketApp;
  onUninstall: (appId: string, keepData: boolean) => void;
  onClose: () => void;
}

export function UninstallDialog({ app, onUninstall, onClose }: UninstallDialogProps) {
  const translateInterface = useInterfaceTranslations("interface");

  const [mode, setMode] = useState<'keep' | 'delete'>('keep');
  const t = useTranslations('market');

  const rows: Record<UninstallRemoval, { icon: typeof Package; label: string }> = {
    services: { icon: Package, label: mode === 'keep' ? translateInterface("m22df42e0c8a3") : translateInterface("m983390c9d223") },
    link: { icon: Globe, label: translateInterface("m795d51237a74") },
    signIn: { icon: Shield, label: translateInterface("mdc45185ff011") },
    homeName: { icon: Globe, label: translateInterface("ma81c046916ce") },
    database: { icon: Database, label: translateInterface("made94da6a308") },
    files: { icon: HardDrive, label: translateInterface("m509b78d20e91") },
  };
  const items = uninstallRemovals(app, mode).map((key) => rows[key]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="uninstall-title"
        className="mx-4 w-full max-w-md overflow-hidden rounded-2xl bg-background text-foreground shadow-xl">
        {/* Header */}
        <div className="p-6 pb-4">
          <div className="mb-4 flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden />
            <div>
              <h3 id="uninstall-title" className="font-semibold">
                {t('uninstallTitle') ?? translateInterface("mfe199528850a")} {app.name}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t('uninstallDescription') ?? translateInterface("m046a6e1c4b48")}
              </p>
            </div>
          </div>

          {/* Mode selection */}
          <div className="space-y-2 mb-4">
            <button
              type="button"
              onClick={() => setMode('keep')}
              aria-pressed={mode === 'keep'}
              className={`w-full rounded-lg border-2 p-3 text-left transition-colors ${
                mode === 'keep'
                  ? 'border-primary bg-primary/10'
                  : 'border-border hover:border-foreground/30'
              }`}
            >
              <div className="font-medium text-sm">
                {t('uninstallKeepData') ?? translateInterface("m064e59ee696a")}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {t('uninstallKeepDataDescription') ?? translateInterface("md284109c15f6")}
              </div>
            </button>
            <button
              type="button"
              onClick={() => setMode('delete')}
              aria-pressed={mode === 'delete'}
              className={`w-full rounded-lg border-2 p-3 text-left transition-colors ${
                mode === 'delete'
                  ? 'border-destructive bg-destructive/10'
                  : 'border-border hover:border-foreground/30'
              }`}
            >
              <div className="text-sm font-medium text-destructive">
                {t('uninstallDeleteData') ?? translateInterface("mf707d89dda66")}
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {t('uninstallDeleteDataDescription') ?? translateInterface("me6320685618e")}
              </div>
            </button>
          </div>

          {/* What will be removed */}
          <div className="rounded-lg bg-muted/50 p-3">
            <p className="mb-2 text-sm font-medium">
              {t('willBeRemoved') ?? translateInterface("mce1e53a20aca")}
            </p>
            <ul className="space-y-1.5">
              {items.map((item) => (
                <li key={item.label} className="flex items-center gap-2 text-sm">
                  <item.icon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                  {item.label}
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Actions */}
        <div className="flex items-center justify-end gap-2 border-t px-6 py-4">
          <Button variant="outline" size="sm" onClick={onClose}>
            {translateInterface("m19766ed6ccb2")}</Button>
          <Button
            size="sm"
            variant={mode === 'delete' ? 'destructive' : 'default'}
            onClick={() => onUninstall(app.id, mode === 'keep')}
          >
            <Trash2 className="h-4 w-4 mr-1" />
            {mode === 'delete'
              ? (t('uninstallDeleteButton') ?? translateInterface("m71eb8a08ffd7"))
              : (t('uninstallKeepButton') ?? 'Uninstall')}
          </Button>
        </div>
      </div>
    </div>
  );
}
