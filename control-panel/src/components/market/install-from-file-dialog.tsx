"use client";

/**
 * Install from a file: the owner picks a `.youeye-app` file, it is uploaded (with progress) and checked on the box,
 * and the owner sees what it holds before anything of it is used: the app, its version, its image and its setup
 * files, and that YouEye cannot tell who made it. Adding it loads its image and opens the app's page, where it is
 * installed (or updated) like any app.
 */
import { useCallback, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations as useInterfaceTranslations } from 'next-intl';
import { AlertCircle, FileUp, Loader2, Package, ShieldOff, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/api-client';
import { displayAppVersion } from '@/lib/version';

interface FilePreview {
  token: string;
  fileName: string;
  mode: 'install' | 'update';
  installedVersion: string | null;
  app: { id: string; name: string; description?: string; iconUrl?: string; version: string; integration: string; developer?: string; images: string[] };
  setups: Array<{ name: string; for: string }>;
}

type Phase = 'pick' | 'uploading' | 'review' | 'adding';

function csrfToken(): string | null {
  const match = document.cookie.match(/ye-csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/** POST the file as it is, reporting progress (fetch cannot report an upload's progress). */
function uploadFile(file: File, onProgress: (fraction: number) => void): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', `/api/market/app-file/upload?name=${encodeURIComponent(file.name)}`);
    const token = csrfToken();
    if (token) request.setRequestHeader('X-CSRF-Token', token);
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    request.onload = () => {
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(request.responseText); } catch { /* not JSON */ }
      resolve({ status: request.status, body });
    };
    request.onerror = () => reject(new Error('network'));
    request.send(file);
  });
}

export function InstallFromFileDialog({ onClose }: { onClose: () => void }) {
  const translateInterface = useInterfaceTranslations('interface');
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>('pick');
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [preview, setPreview] = useState<FilePreview | null>(null);
  const [allowSetup, setAllowSetup] = useState(false);

  const upload = useCallback(async () => {
    if (!file) return;
    setPhase('uploading');
    setProgress(0);
    setError(null);
    setErrors([]);
    try {
      const { status, body } = await uploadFile(file, setProgress);
      if (status !== 200) {
        setError(typeof body.error === 'string' ? body.error : `${translateInterface("m305955c9cbe7")} (HTTP ${status})`);
        setErrors(Array.isArray(body.errors) ? body.errors.filter((item): item is string => typeof item === 'string') : []);
        setPhase('pick');
        return;
      }
      setPreview(body as unknown as FilePreview);
      setAllowSetup(false);
      setPhase('review');
    } catch {
      setError(translateInterface("m305955c9cbe7"));
      setPhase('pick');
    }
  }, [file, translateInterface]);

  const close = useCallback(async () => {
    // An upload the owner leaves is removed now (else after an hour).
    if (preview && phase === 'review') {
      await authenticatedFetch(`/api/market/app-file/${encodeURIComponent(preview.token)}`, { method: 'DELETE' }).catch(() => undefined);
    }
    onClose();
  }, [preview, phase, onClose]);

  const add = useCallback(async () => {
    if (!preview) return;
    setPhase('adding');
    setError(null);
    try {
      const res = await authenticatedFetch(`/api/market/app-file/${encodeURIComponent(preview.token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowSetup }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.href !== 'string' || !data.href.startsWith('/market/')) {
        setError(typeof data.error === 'string' ? data.error : translateInterface("mb48309893200"));
        setPreview(null);
        setPhase('pick');
        return;
      }
      onClose();
      router.push(data.href);
    } catch {
      setError(translateInterface("mb48309893200"));
      setPhase('review');
    }
  }, [preview, allowSetup, onClose, router, translateInterface]);

  const needsSetup = (preview?.setups.length ?? 0) > 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="install-file-title"
        className="mx-4 max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl bg-background text-foreground shadow-xl">
        <div className="flex items-center justify-between border-b p-4">
          <h2 id="install-file-title" className="flex items-center gap-2 text-lg font-semibold">
            <FileUp className="h-5 w-5 text-muted-foreground" aria-hidden />
            {translateInterface("m4377dd977e7a")}</h2>
          <button type="button" onClick={close} disabled={phase === 'uploading' || phase === 'adding'}
            aria-label={translateInterface("m7d9eb7acb13e")} className="rounded p-1 hover:bg-muted">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          {(phase === 'pick' || phase === 'uploading') && (
            <>
              <p className="text-sm text-muted-foreground">{translateInterface("m8b78db76a07d")}</p>
              <input ref={input} type="file" accept=".youeye-app" className="hidden"
                onChange={(event) => { setFile(event.target.files?.[0] ?? null); setError(null); setErrors([]); }} />
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="outline" size="sm" className="h-9" disabled={phase === 'uploading'} onClick={() => input.current?.click()}>
                  {translateInterface("m3e10c3cd6e0d")}</Button>
                <span className="min-w-0 truncate text-sm">{file?.name ?? ''}</span>
              </div>
              {phase === 'uploading' && (
                <div className="space-y-1">
                  <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
                    <div className="h-full bg-primary transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
                  </div>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {progress < 1 ? `${Math.round(progress * 100)}%` : translateInterface("m9fd57213b23b")}</p>
                </div>
              )}
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                <ShieldOff className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{translateInterface("m7ff20352913c")}</span>
              </div>
              <div className="flex justify-end">
                <Button size="sm" className="h-9" disabled={!file || phase === 'uploading'} onClick={upload}>
                  {phase === 'uploading' ? <Loader2 className="h-4 w-4 animate-spin" /> : translateInterface("m865e89de78d9")}</Button>
              </div>
            </>
          )}

          {(phase === 'review' || phase === 'adding') && preview && (
            <>
              <div className="flex items-start gap-3">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border">
                  {preview.app.iconUrl?.startsWith('data:image/')
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={preview.app.iconUrl} alt="" className="h-9 w-9 object-contain" />
                    : <Package className="h-7 w-7 text-muted-foreground" />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{preview.app.name}
                    <span className="ml-2 text-sm font-normal text-muted-foreground tabular-nums">
                      v{displayAppVersion(preview.app.version, preview.app.integration === 'native')}</span></p>
                  {preview.app.description && <p className="text-sm text-muted-foreground">{preview.app.description}</p>}
                  <p className="mt-1 truncate text-xs text-muted-foreground">{preview.fileName}</p>
                </div>
              </div>
              {preview.mode === 'update' && preview.installedVersion && (
                <p className="text-sm">{translateInterface("m3baccce760aa", {
                  version: `v${displayAppVersion(preview.installedVersion, preview.app.integration === 'native')}` })}</p>
              )}
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
                <ShieldOff className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{translateInterface("mda76c0fdb425")}</span>
              </div>
              {preview.app.images.length > 0 && (
                <div className="text-sm">
                  <p className="font-medium">{translateInterface("mbe7e2f201293")}</p>
                  <ul className="mt-1 space-y-0.5">
                    {preview.app.images.map((image) => <li key={image} className="break-all font-mono text-xs">{image}</li>)}
                  </ul>
                </div>
              )}
              {needsSetup && (
                <div className="space-y-2 rounded-lg border p-3">
                  <p className="text-sm font-medium">{translateInterface("m8977bde3d0f7")}</p>
                  <p className="text-xs text-muted-foreground">{translateInterface("m41a1b4787986")}</p>
                  <ul className="space-y-1 text-xs">
                    {preview.setups.map((setup) => (
                      <li key={setup.name} className="flex justify-between gap-3">
                        <span className="font-mono">{setup.name}</span>
                        <span className="text-muted-foreground">{setup.for}</span>
                      </li>
                    ))}
                  </ul>
                  <label className="flex cursor-pointer items-center gap-2 text-sm">
                    <input type="checkbox" checked={allowSetup} disabled={phase === 'adding'} onChange={(event) => setAllowSetup(event.target.checked)} />
                    {translateInterface("m2514aaccdb83")}</label>
                </div>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" className="h-9" disabled={phase === 'adding'} onClick={close}>{translateInterface("m19766ed6ccb2")}</Button>
                <Button size="sm" className="h-9" disabled={phase === 'adding' || (needsSetup && !allowSetup)} onClick={add}>
                  {phase === 'adding' ? <Loader2 className="h-4 w-4 animate-spin" /> : translateInterface("m31fbef162594")}</Button>
              </div>
            </>
          )}

          {error && (
            <div className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
              <p className="flex items-center gap-2"><AlertCircle className="h-4 w-4 shrink-0" /><span>{error}</span></p>
              {errors.length > 0 && (
                <ul className="list-inside list-disc space-y-1 text-xs">
                  {errors.map((item, index) => <li key={index}>{item}</li>)}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
