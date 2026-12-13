/**
 * What a finished bundle install left undone, from the stream's final event (`BundleInstallResult` in its `detail`):
 * the Market page keeps these beside the bundle instead of "Done — wired and ready." (before, a connection whose
 * setup failed was reported as wired).
 */

export type BundleProblem =
  | { kind: "member"; app: string; error: string }
  | { kind: "setup-failed"; from: string; to: string; reason: string }
  | { kind: "connection"; from: string; to: string };

/** The problems of a bundle install's result (the final event's `detail`); empty when it parses to none. */
export function bundleProblems(detail: unknown): BundleProblem[] {
  let result: unknown = detail;
  if (typeof detail === "string") {
    try {
      result = JSON.parse(detail);
    } catch {
      return [];
    }
  }
  if (!result || typeof result !== "object") return [];
  const { members, connections } = result as { members?: unknown; connections?: unknown };
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const problems: BundleProblem[] = [];
  for (const member of Array.isArray(members) ? members : []) {
    if (member?.status === "failed") problems.push({ kind: "member", app: text(member.appId), error: text(member.error) });
  }
  for (const connection of Array.isArray(connections) ? connections : []) {
    const from = text(connection?.from);
    const to = text(connection?.to);
    if (connection?.status === "setup-failed") problems.push({ kind: "setup-failed", from, to, reason: text(connection.error) });
    else if (connection?.status === "failed") problems.push({ kind: "connection", from, to });
  }
  return problems;
}

/** The members this bundle install installed (the final event's `detail`), in order; empty when it parses to none. */
export function bundleInstalledMembers(detail: unknown): string[] {
  let result: unknown = detail;
  if (typeof detail === "string") {
    try {
      result = JSON.parse(detail);
    } catch {
      return [];
    }
  }
  if (!result || typeof result !== "object") return [];
  const { members } = result as { members?: unknown };
  return (Array.isArray(members) ? members : [])
    .filter((member) => member?.status === "installed" && typeof member.appId === "string" && member.appId)
    .map((member) => member.appId as string);
}
