"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { BoxCertificate } from "@/lib/agents/box-certificate";
import { CopyLine } from "./agent-access-shared";
import { DialogTabs } from "./dialog-tabs";

/**
 * How the computer an agent runs on comes to trust a box that signs its own certificate: the certificate to download,
 * its fingerprint, the command per system, how to check it (and find the box's address), and the one setting programs
 * on Node.js need. Nothing here, and nothing an agent is told, switches certificate checking off.
 *
 * Tried with the agents themselves: Claude Code and Codex read the computer's certificate list; Gemini CLI and
 * mcp-remote (Claude's desktop app) run on Node.js, which reads it only with `NODE_USE_SYSTEM_CA=1`.
 */

export const NODE_SYSTEM_CERTIFICATES = { name: "NODE_USE_SYSTEM_CA", value: "1", line: "NODE_USE_SYSTEM_CA=1" };

/** Settings' own path: the box's domain sends the setup page's /api/setup/ca-cert elsewhere. */
export const CERTIFICATE_DOWNLOAD = "/settings/api/setup/ca-cert";
const FILE = "youeye-ca.crt";

type System = "windows" | "mac" | "linux";

/**
 * The command that adds the downloaded certificate to a system's list of trusted ones. On Linux it is run in the file's
 * folder: the name of the downloads folder follows the desktop's language there.
 */
export const TRUST_COMMANDS: Record<System, string> = {
  windows: `certutil -user -addstore Root "$env:USERPROFILE\\Downloads\\${FILE}"`,
  mac: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/Downloads/${FILE}`,
  linux: `sudo cp ${FILE} /usr/local/share/ca-certificates/ && sudo update-ca-certificates`,
};

/**
 * The command that shows the downloaded file's SHA-256 fingerprint, to compare before the file is trusted. Windows has
 * no openssl, and its certificate window shows only the SHA-1 one: PowerShell works it out, written the same way.
 */
export const FINGERPRINT_COMMANDS: Record<System, string> = {
  windows: `[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash((New-Object Security.Cryptography.X509Certificates.X509Certificate2 "$env:USERPROFILE\\Downloads\\${FILE}").RawData)).Replace("-", ":")`,
  mac: `openssl x509 -noout -fingerprint -sha256 -in ~/Downloads/${FILE}`,
  linux: `openssl x509 -noout -fingerprint -sha256 -in ${FILE}`,
};

/** The system this page is open on: most often the agent runs there too (never on a phone: Windows first there). */
export function systemOf(userAgent: string): System {
  if (/Macintosh/.test(userAgent)) return "mac";
  return /Linux|X11|CrOS/.test(userAgent) && !/Android/.test(userAgent) ? "linux" : "windows";
}

/** The step before the prompt (and beside a new personal key), folded unless `startOpen`. */
export function TrustBox({ certificate, siteName: site, address, startOpen }: {
  certificate: Extract<BoxCertificate, { kind: "own" }>;
  siteName: string;
  address: string;
  startOpen: boolean;
}) {
  const t = useTranslations("agentAccess");
  const [system, setSystem] = useState<System>(() => systemOf(typeof navigator === "undefined" ? "" : navigator.userAgent));
  // Kept as it was when the step appeared: an agent that connects meanwhile does not fold it away.
  const [open] = useState(startOpen);
  // Two of these can be on the page: in the dialog and beside a new key.
  const id = useId();
  const home = new URL("/", address).href;
  const page = new URL("/agents.md", address).href;
  // The systems' own names, the same in every language.
  const tabs: { id: System; name: string }[] = [{ id: "windows", name: "Windows" }, { id: "mac", name: "Mac" }, { id: "linux", name: "Linux" }];
  return (
    <details className="group/trust" open={open}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-[13px] font-semibold [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 [overflow-wrap:anywhere]">{t("trustTitle", { site })}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open/trust:rotate-180" aria-hidden="true" />
      </summary>
      <div className="pb-3 text-sm text-muted-foreground">
        <p>{t("trustBody", { site })}</p>
        <Button asChild size="sm" variant="outline" className="mt-3 [@media(pointer:coarse)]:min-h-11">
          <a href={CERTIFICATE_DOWNLOAD} download={FILE}><Download className="size-4" aria-hidden="true" />{t("trustDownload")}</a>
        </Button>
        {certificate.sha256 && (
          <div className="mt-3">
            <p>{t("trustFingerprint")}</p>
            <code className="mt-1 block break-all font-mono text-xs text-foreground">{certificate.sha256}</code>
          </div>
        )}
        <DialogTabs id={id} label={t("trustSystems")} tabs={tabs} chosen={system} onChoose={setSystem}>
          {certificate.sha256 && (
            <>
              <p>{t(system === "windows" ? "trustCompareWindows" : system === "mac" ? "trustCompareMac" : "trustCompareLinux")}</p>
              <CopyLine value={FINGERPRINT_COMMANDS[system]} label={t("command")} multiline />
            </>
          )}
          <p>{t(system === "windows" ? "trustWindows" : system === "mac" ? "trustMac" : "trustLinux")}</p>
          <CopyLine value={TRUST_COMMANDS[system]} label={t("command")} multiline />
          {system === "linux" && <p>{t("trustLinuxOther", { command: `sudo trust anchor ${FILE}` })}</p>}
          <p className="[overflow-wrap:anywhere]">{system === "linux" ? t("trustCheckLinux", { command: `curl ${page}` }) : t("trustCheck", { address: home })}</p>
        </DialogTabs>
        {certificate.address && <p className="mt-2">{t("trustNotFound", { ip: certificate.address })}</p>}
        <p className="mt-2">{t("trustNode", { setting: NODE_SYSTEM_CERTIFICATES.line })}</p>
      </div>
    </details>
  );
}

/** With a certificate an admin uploaded, only they know which computers trust it: what a certificate error means. */
export function CertificateHint({ certificate, siteName: site }: { certificate: BoxCertificate; siteName: string }) {
  const t = useTranslations("agentAccess");
  return certificate.kind === "uploaded" ? <p className="mt-2 text-sm text-muted-foreground">{t("certificateUploaded", { site, setting: NODE_SYSTEM_CERTIFICATES.line })}</p> : null;
}
