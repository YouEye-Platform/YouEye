/**
 * NotificationSurfaceEmbed.
 *
 * A notification's app-rendered card via the ONE <UnifiedEmbed kind="notification">
 * (lazy mount, origin-validated `youeye:ready/resize/action`, 3s timeout → fallback).
 * Only rendered when the app actually declares a notification surface; otherwise the
 * parent renders the standard row directly. On timeout/error the `fallback` (the
 * standard row) is shown — never silent.
 */

"use client";
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { type ReactNode } from "react";
import { UnifiedEmbed } from "@/components/embeds/unified-embed";
import { surfaceEmbedUrl } from "@/lib/surfaces/embed-url";

interface NotificationSurface {
  surface_id: string;
  embed_path: string;
  name: string | null;
  description: string | null;
  /** The app's public address, built by the server (`GET /api/v1/notifications`). */
  app_url?: string | null;
}

interface NotificationSurfaceEmbedProps {
  notificationId: string;
  /** The notification's own title and message: the app wrote them, and cannot read the inbox to find them. */
  title: string;
  message: string | null;
  appId: string | null;
  surface?: NotificationSurface | null;
  /** Standard row shown on embed timeout/error (and when there is no surface). */
  fallback: ReactNode;
  mode?: "light" | "dark";
  /** The height cap: 220 px in the menu (the default), 260 on the Notifications page. */
  maxHeight?: number;
}

const MIN_HEIGHT = 56;
const MAX_HEIGHT = 220;

// What the embed's address carries of the message (an address has to stay short).
const MAX_MESSAGE = 1000;

export function NotificationSurfaceEmbed({
  notificationId,
  title,
  message,
  appId,
  surface,
  fallback,
  mode,
  maxHeight = MAX_HEIGHT,
}: NotificationSurfaceEmbedProps) {
  const translateInterface = useInterfaceTranslations("interface");

  // The app's page on the address the server gave (never one guessed from the page's host), with the notification's
  // own title and message: an app may send notifications but not read the inbox, so its page has no other way to them.
  const url = surface
    ? surfaceEmbedUrl(surface.app_url, surface.embed_path, {
      notification_id: notificationId,
      surface_id: surface.surface_id,
      title: title.slice(0, MAX_MESSAGE),
      ...(message ? { message: message.slice(0, MAX_MESSAGE) } : {}),
    })
    : null;
  // No app / no surface or address / no DOM (SSR) → the standard row carries the notification.
  if (!appId || !surface || !url || typeof window === "undefined") {
    return <>{fallback}</>;
  }

  return (
    <UnifiedEmbed
      url={url}
      kind="notification"
      size={{ default: MIN_HEIGHT, min: MIN_HEIGHT, max: maxHeight }}
      timeout={3000}
      mode={mode}
      title={surface.name ?? translateInterface("m7d31b8331399")}
      fallback={fallback}
      // The app's page declares no color-scheme: an iframe whose own scheme differs (the dark dashboard's) gets an
      // opaque light backdrop, which showed at the card's rounded corners.
      className="overflow-hidden rounded-[10px] [color-scheme:normal]"
    />
  );
}
