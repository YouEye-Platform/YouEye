"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { useTranslations } from "next-intl";

/** One address people type into their program, with a button that copies it. */
export function CopyAddress({ value, label }: { value: string; label: string }) {
  const t = useTranslations("connect");
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied("yes");
    } catch {
      // The browser refused (no secure context or no permission): the address stays selectable.
      setCopied("no");
    }
    setTimeout(() => setCopied(null), 2000);
  }

  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 select-all truncate rounded-md bg-muted px-2.5 py-1.5 font-mono text-sm" title={value}>
        {value}
      </code>
      <button
        type="button"
        onClick={copy}
        aria-label={t("copyLabel", { what: label })}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied === "yes" ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
        <span aria-live="polite">{copied === "yes" ? t("copied") : copied === "no" ? t("copyFailed") : t("copy")}</span>
      </button>
    </div>
  );
}
