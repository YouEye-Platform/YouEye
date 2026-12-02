/**
 * The server name a dashboard branding body sets (the body of `PUT /api/ui-bridge/branding` on the dashboard, and of
 * the Control Panel's `PUT /api/ui/branding`): its Title Studio design's name, since the dashboard draws the title
 * from the design and keeps the two equal, else `site_name`; undefined when the body sets no name.
 */
export function brandingBodyName(body: Record<string, unknown>): string | undefined {
  const style = body.site_name_style;
  if (isRecord(style) && isRecord(style.mytitle) && typeof style.mytitle.name === "string") return style.mytitle.name;
  return typeof body.site_name === "string" ? body.site_name : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The dashboard's refusal of a rename it cannot make alone: where the server is renamed instead. */
export const RENAME_IN_SETTINGS =
  "Rename the server in Settings → General → Server name and title: YouEye ID and the apps take the new name from there too.";
