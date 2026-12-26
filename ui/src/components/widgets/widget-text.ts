"use client";

/** The built-in widgets' own words (name, description, settings), in the person's language: `widgets.catalog`. */

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { getWidgetMeta } from "./index";

export interface WidgetText {
  /** A widget type's name; an app's widget without a known name is called just that. */
  name: (widgetType: string) => string;
  description: (widgetType: string) => string;
  settingLabel: (widgetType: string, key: string) => string;
  settingDescription: (widgetType: string, key: string) => string | undefined;
}

export function useWidgetText(): WidgetText {
  const t = useTranslations("widgets");
  return useMemo(() => ({
    name: (type) => getWidgetMeta(type) ? t(`catalog.${type}.name`) : type === "app-widget" ? t("appWidget") : type,
    description: (type) => getWidgetMeta(type) ? t(`catalog.${type}.description`) : "",
    settingLabel: (type, key) => t(`catalog.${type}.settings.${key}.label`),
    settingDescription: (type, key) => {
      const id = `catalog.${type}.settings.${key}.description`;
      return t.has(id) ? t(id) : undefined;
    },
  }), [t]);
}
