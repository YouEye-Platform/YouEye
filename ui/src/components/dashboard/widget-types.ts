export interface AppWidgetDef {
  id: string;
  widget_id: string;
  name: string;
  description: string;
  app_url: string | null;
  embed_path: string;
  default_size: { width: number; height: number };
  min_size?: { width: number; height: number };
  max_size?: { width: number; height: number };
  app_id: string;
  app_name: string;
  /** The app's icon, as the shared app icon takes it. */
  icon: string | null;
  icon_dark?: string | null;
  category?: string | null;
  /** The person's own name and icon for the app. */
  custom_name?: string | null;
  custom_icon_url?: string | null;
}
