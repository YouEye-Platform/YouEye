"use client";

/**
 * The account menu at the top right of Settings and the Market: the shared panel of `@youeye/account`,
 * the same one the dashboard and the native apps show. A popover, so Tab reaches every row, Escape and a
 * click outside close it and the focus goes back to the picture. A sign-in without a dashboard person
 * (a system account) gets only Settings (its System page) and Sign out.
 */

import { useState } from "react";
import { createPortal } from "react-dom";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import {
  ACCOUNT_PANEL_CLASS,
  ACCOUNT_PANEL_OFFSET,
  AccountLocaleProvider,
  AccountPanel,
  AccountTrigger,
  accountItems,
  type AccountUser,
  type ThemeMode,
} from "@youeye/account";

export interface ControlAccountProps {
  user: AccountUser;
  hasUserContext: boolean;
  /** The dashboard's address ("" until the header config says it). */
  uiBaseUrl: string;
  themeMode: string;
  locale: string;
  onThemeChange: (mode: ThemeMode) => void;
  onSignOut: () => void;
}

// A short window (or a big zoom): the panel keeps 12 px from the window's bottom and scrolls inside itself, so Sign out
// stays reachable.
const POPOVER_PANEL_CLASS = ACCOUNT_PANEL_CLASS.replace("overflow-hidden", "overflow-x-hidden overflow-y-auto");

/** The panel's content for this sign-in (rendered by the menu, and by the tests). */
export function ControlAccountPanel({ user, hasUserContext, uiBaseUrl, themeMode, locale, onThemeChange, onSignOut }: ControlAccountProps) {
  return (
    <AccountLocaleProvider locale={locale}>
      <AccountPanel
        user={user}
        items={accountItems({ hasUserContext, baseUrl: uiBaseUrl })}
        themeMode={themeMode}
        onThemeChange={onThemeChange}
        onSignOut={onSignOut}
      />
    </AccountLocaleProvider>
  );
}

export function ControlAccountMenu(props: ControlAccountProps) {
  const [open, setOpen] = useState(false);
  return (
    <AccountLocaleProvider locale={props.locale}>
      <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
        {/* While the menu is open the page behind takes no pointer, as on the dashboard. In a portal,
            because the header's backdrop blur would hold a fixed cover inside it. */}
        {open && createPortal(<div aria-hidden="true" className="fixed inset-0 z-40" style={{ pointerEvents: "auto" }} />, document.body)}
        <PopoverPrimitive.Trigger asChild>
          <AccountTrigger name={props.user.name} avatarUrl={props.user.avatarUrl} />
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            align="end"
            sideOffset={ACCOUNT_PANEL_OFFSET}
            collisionPadding={{ bottom: 12 }}
            className={`z-50 max-h-[var(--radix-popover-content-available-height)] outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 ${POPOVER_PANEL_CLASS}`}
          >
            <ControlAccountPanel {...props} onSignOut={() => { setOpen(false); props.onSignOut(); }} />
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </AccountLocaleProvider>
  );
}
