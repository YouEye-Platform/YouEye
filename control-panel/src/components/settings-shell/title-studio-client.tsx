"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Loader2, RotateCcw, Save } from "lucide-react";
import type { SiteNameStyle } from "@/lib/wordart-presets";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { effectiveIdentityName, IDENTITY_NAME_MAX_LENGTH } from "@/lib/identity/name";
import { designSchema } from "@youeye/branding";
import { TitleStudio, initialDesign } from "@youeye/branding/studio";
import { notifyAppearanceSaved } from "@youeye/branding/appearance-events";
import { PageHeader } from "./page-header";
import { uiSettingsApi } from "./api-base";

const DEFAULT_STYLE: SiteNameStyle = {
  fontFamily: "Inter",
  fontSize: "1.5rem",
  fontWeight: 700,
  letterSpacing: "0.02em",
  color: "#ffffff",
  gradient: null,
  textShadow: "none",
  textTransform: "none",
};

/** The saved design; one this version can't read (a newer version saved it) starts a new title instead. */
function designOf(style: SiteNameStyle, name: string) {
  const saved = designSchema.safeParse(style.mytitle);
  return saved.success ? saved.data : initialDesign(name);
}

interface Branding {
  site_name: string;
  site_name_style: SiteNameStyle | null;
  accent_color?: string | null;
  logo_url?: string | null;
  favicon_url?: string | null;
}

/**
 * The title studio on its own page. "personal" edits the title only you see (/settings/appearance/title); "server"
 * edits the server's name and title for everyone (/settings/general/title, admins). The shell gives the way back.
 */
export function TitleStudioClient({ mode }: { mode: "personal" | "server" }) {
  const translateInterface = useTranslations("interface");
  const t = useTranslations("settingsYou.title");

  const [branding, setBranding] = useState<Branding | null>(null);
  const [style, setStyle] = useState<SiteNameStyle>(DEFAULT_STYLE);
  const [siteName, setSiteName] = useState("YouEye");
  const [hasPersonalTitle, setHasPersonalTitle] = useState(false);
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);
  // YouEye ID's name (server mode): the saved one, the field, and the server name it is offered from.
  const [identityName, setIdentityName] = useState("");
  const [identityDraft, setIdentityDraft] = useState("");
  const [savedServerName, setSavedServerName] = useState("");
  const [identitySaving, setIdentitySaving] = useState(false);
  const [identityStatus, setIdentityStatus] = useState("");

  const load = useCallback(async () => {
    const brandingRes = await fetch("/api/ui/branding", { cache: "no-store" });
    if (!brandingRes.ok) throw new Error(translateInterface("m73e43c9933f5"));
    const nextBranding: Branding | null = await brandingRes.json();
    if (!nextBranding) throw new Error(translateInterface("m73e43c9933f5"));
    const serverStyle = nextBranding.site_name_style || DEFAULT_STYLE;
    if (mode === "personal") {
      const wordartRes = await fetch(uiSettingsApi("wordart"), { cache: "no-store" });
      if (!wordartRes.ok) throw new Error(translateInterface("m73e43c9933f5"));
      const wordart = await wordartRes.json();
      setStyle(wordart?.wordart || serverStyle);
      setHasPersonalTitle(wordart?.wordart != null);
    } else {
      setStyle(serverStyle);
      const settingsRes = await fetch("/settings/api/settings", { cache: "no-store" });
      if (!settingsRes.ok) throw new Error(translateInterface("m73e43c9933f5"));
      const settings: { siteName?: string; identity?: { name?: unknown } } = await settingsRes.json();
      const name = effectiveIdentityName(settings.identity?.name, settings.siteName);
      setIdentityName(name);
      setIdentityDraft(name);
      setSavedServerName(settings.siteName || nextBranding.site_name || "YouEye");
    }
    setBranding(nextBranding);
    setSiteName(nextBranding.site_name || "YouEye");
    setReady(true);
  }, [mode, translateInterface]);

  const loadOrReport = useCallback(() => {
    setFailed(false);
    setStatus("");
    load().catch(() => { setFailed(true); setStatus(translateInterface("mfbc0355a01b6")); });
  }, [load, translateInterface]);

  useEffect(() => { loadOrReport(); }, [loadOrReport]);

  async function savePersonal() {
    if (!ready || saving) return;
    setSaving(true);
    setStatus("");
    try {
      const res = await fetch(uiSettingsApi("wordart"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wordart: { ...style, mytitle: designOf(style, branding?.site_name || "YouEye") } }),
      });
      if (res.ok) {
        const saved = await res.json();
        setStyle(saved.wordart);
        setHasPersonalTitle(true);
        notifyAppearanceSaved();
      }
      setStatus(res.ok ? translateInterface("mb5c120b316c2") : translateInterface("m53ad6f999b1f"));
    } catch {
      setStatus(translateInterface("mdeef0ac7e1a7"));
    } finally {
      setSaving(false);
    }
  }

  async function followServerTitle() {
    if (saving) return;
    setSaving(true);
    setStatus("");
    try {
      const res = await fetch(uiSettingsApi("wordart"), { method: "DELETE" });
      if (res.ok) {
        // Read the saved server appearance, never an unsaved draft.
        notifyAppearanceSaved();
        await load();
      }
      setStatus(res.ok ? translateInterface("mdaee7606b339") : translateInterface("m089cb45b70a0"));
    } catch {
      setStatus(translateInterface("mee741ad8f51f"));
    } finally {
      setSaving(false);
    }
  }

  async function saveServer() {
    if (!ready || saving) return;
    setSaving(true);
    setStatus("");
    try {
      const res = await fetch("/api/ui/branding", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          site_name: siteName,
          site_name_style: { ...style, mytitle: designOf(style, siteName) },
          expected_revision: branding?.site_name_style?.mytitleRevision ?? null,
          accent_color: branding?.accent_color || "#8B5CF6",
          logo_url: branding?.logo_url ?? null,
          favicon_url: branding?.favicon_url ?? null,
        }),
      });
      setStatus(res.ok ? translateInterface("mb5c120b316c2") : res.status === 409 ? translateInterface("m17101f149928") : translateInterface("m53ad6f999b1f"));
      if (res.ok) {
        notifyAppearanceSaved();
        await load();
      }
    } catch {
      setStatus(translateInterface("m123b50166680"));
    } finally {
      setSaving(false);
    }
  }

  /** Save YouEye ID's name through the reconfigure path (it streams its steps; the last one says how it ended). */
  async function saveIdentityName(name: string) {
    const next = name.trim();
    if (!ready || identitySaving || !next || [...next].length > IDENTITY_NAME_MAX_LENGTH) return;
    setIdentitySaving(true);
    setIdentityStatus("");
    try {
      const token = await fetch("/settings/api/auth/csrf", { cache: "no-store" }).then((r) => r.json()).then((b) => b.csrfToken as string);
      const res = await fetch("/api/setup/reconfigure", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: JSON.stringify({ identity_name: next }),
      });
      const events = res.ok ? (await res.text()).split("\n").filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(6)) as { complete?: boolean; error?: string }) : [];
      if (events.some((event) => event.complete)) {
        setIdentityName(next);
        setIdentityDraft(next);
        setIdentityStatus(t("idNameSaved"));
      } else {
        setIdentityStatus(t("idNameFailed"));
      }
    } catch {
      setIdentityStatus(t("idNameFailed"));
    } finally {
      setIdentitySaving(false);
    }
  }

  const suggestedIdentityName = `${savedServerName} ID`;
  // Counted as the server counts it (code points, trimmed), so a name it would refuse is never sent.
  const identityTooLong = [...identityDraft.trim()].length > IDENTITY_NAME_MAX_LENGTH;

  const header = mode === "personal"
    ? <PageHeader title={t("personalTitle")} description={hasPersonalTitle ? t("personalOwn") : t("personalFollowing")} />
    : <PageHeader title={t("serverTitle")} description={t("serverDescription")} />;

  if (!ready) {
    return (
      <div>
        {header}
        <div className="space-y-3" aria-busy={!failed}>
          {failed ? <p role="alert">{status}</p> : <p role="status" className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden="true" />{translateInterface("m4d6ed05cad3d")}</p>}
          {failed && <Button variant="outline" onClick={loadOrReport}>{translateInterface("md8b8392e2c54")}</Button>}
        </div>
      </div>
    );
  }

  return (
    <div>
      {header}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
        {mode === "personal" ? (
          <TitleStudio
            subject="you"
            design={designOf(style, branding?.site_name || "YouEye")}
            onChange={(mytitle) => setStyle((current) => ({ ...current, mytitle }))}
          />
        ) : (
          <>
            <TitleStudio
              subject="server"
              design={designOf(style, siteName)}
              onChange={(design) => {
                setSiteName(design.name);
                setStyle((current) => ({ ...current, mytitle: design }));
              }}
            />
            <div className="settings-group max-w-[46rem]">
              <label className="settings-item">
                <span className="settings-item-text">
                  <span className="settings-item-label">{translateInterface("ma607f90a3d24")}</span>
                  <span className="settings-item-hint">{translateInterface("m3a165ba8b440")}</span>
                </span>
                <Switch checked={style.showHeaderLogo === true} onCheckedChange={(showHeaderLogo) => setStyle((current) => ({ ...current, showHeaderLogo }))} />
              </label>
            </div>
            <div className="settings-group max-w-[46rem]">
              <div className="settings-item">
                <label htmlFor="youeye-id-name" className="settings-item-text">
                  <span className="settings-item-label">{t("idName")}</span>
                  <span className="settings-item-hint">{t("idNameHint")}</span>
                </label>
                <form
                  className="settings-item-actions w-full sm:w-auto"
                  onSubmit={(event) => { event.preventDefault(); void saveIdentityName(identityDraft); }}
                >
                  <Input
                    id="youeye-id-name"
                    className="min-w-0 sm:w-64"
                    value={identityDraft}
                    // The limit is in characters (code points); the browser's maxLength counts UTF-16 units.
                    maxLength={IDENTITY_NAME_MAX_LENGTH * 2}
                    autoComplete="off"
                    disabled={identitySaving}
                    aria-invalid={identityTooLong || undefined}
                    aria-describedby={identityTooLong ? "youeye-id-name-length" : undefined}
                    onChange={(event) => setIdentityDraft(event.target.value)}
                  />
                  <Button type="submit" variant="outline" disabled={identitySaving || !identityDraft.trim() || identityTooLong || identityDraft.trim() === identityName}>
                    {identitySaving && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
                    {t("idNameSave")}
                  </Button>
                </form>
              </div>
              {identityTooLong && (
                <p id="youeye-id-name-length" role="alert" className="settings-item text-sm text-destructive">
                  {t("idNameTooLong", { max: IDENTITY_NAME_MAX_LENGTH })}
                </p>
              )}
              {identityName !== suggestedIdentityName && (
                <div className="settings-item">
                  <span className="settings-item-text">
                    <span className="settings-item-hint">{t("idNameDiffers")}</span>
                  </span>
                  <Button variant="outline" disabled={identitySaving} onClick={() => void saveIdentityName(suggestedIdentityName)}>
                    {t("idNameUse", { name: suggestedIdentityName })}
                  </Button>
                </div>
              )}
              {identityStatus && <p role="status" className="settings-item text-sm text-muted-foreground">{identityStatus}</p>}
            </div>
          </>
        )}

        <div className="studio-save-bar flex-wrap">
          <Button onClick={mode === "personal" ? savePersonal : saveServer} disabled={saving}>
            {saving ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Save className="size-4" aria-hidden="true" />}
            {mode === "personal" ? t("savePersonal") : t("saveServer")}
          </Button>
          {mode === "server" && branding && siteName !== branding.site_name && (
            <span className="min-w-0 text-sm text-muted-foreground">{t("renameRestartsApps")}</span>
          )}
          {mode === "personal" && hasPersonalTitle && (
            <Button onClick={followServerTitle} disabled={saving} variant="outline">
              <RotateCcw className="size-4" aria-hidden="true" />{t("useServerTitle")}
            </Button>
          )}
          <span role="status" className="min-w-0 text-sm text-muted-foreground">{status}</span>
        </div>
      </div>
    </div>
  );
}
