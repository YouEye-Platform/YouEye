// A made-up box for the tests of Settings → System → Usage: 4 cores, 16 GB of memory, a disk of 931 GB, an Intel GPU, six apps.
// All numbers come from the same shares, so containers add up to their app and everything on the disk to its size.
import type { ContainerApp, ContainerEntry, ContainerInventory } from "../../src/lib/containers/inventory";
import type { ContainerDetails } from "../../src/lib/containers/details";
import type { UsageContainer, UsageGroup, UsageLines, UsageRange, UsageReport } from "../../src/lib/usage/types";

const GB = 1024 ** 3;
export type Situation = "usual" | "filling" | "fresh" | "nogpu" | "off" | "problem" | "unknown" | "old-spine";

interface Part { name: string; part?: string; role?: ContainerEntry["role"]; youeye?: ContainerEntry["youeye"]; cpu: number; memory: number; storage: number; gpu?: number; restart?: ContainerEntry["restart"]; image?: string; path?: string }
interface App { id: string; name: string; category: string; cpu: number; memory: number; parts: Part[]; shared?: number; folder?: string; grew: number }

const APPS: App[] = [
  { id: "immich", name: "Immich", category: "photos", cpu: 9.2, memory: 3.1, folder: "photos", grew: 0.6, parts: [
    { name: "app-immich-main", role: "main", cpu: 0.35, memory: 0.34, storage: 22.9, image: "ghcr.io/immich-app/immich-server", path: "/data" },
    { name: "app-immich-machine-learning", part: "machine-learning", role: "other", cpu: 0.55, memory: 0.42, storage: 6.1, gpu: 14, image: "ghcr.io/immich-app/immich-machine-learning", path: "/cache" },
    { name: "app-immich-database", part: "database", role: "database", cpu: 0.09, memory: 0.2, storage: 17, image: "ghcr.io/immich-app/postgres", path: "/var/lib/postgresql/data" },
    { name: "app-immich-cache", part: "cache", role: "cache", cpu: 0.01, memory: 0.04, storage: 0.2, image: "docker.io/valkey/valkey", path: "/data" }] },
  { id: "nextcloud", name: "Nextcloud", category: "files", cpu: 3.4, memory: 1.2, shared: 1.1, grew: 0.2, parts: [
    { name: "app-nextcloud-main", role: "main", cpu: 0.82, memory: 0.78, storage: 37.2, image: "docker.io/library/nextcloud", path: "/var/www/html" },
    { name: "app-nextcloud-cache", part: "cache", role: "cache", cpu: 0.18, memory: 0.22, storage: 0.1, image: "docker.io/valkey/valkey", path: "/data" }] },
  { id: "jellyfin", name: "Jellyfin", category: "media", cpu: 2.1, memory: 0.9, folder: "movies", grew: 0, parts: [
    { name: "app-jellyfin", role: "main", cpu: 1, memory: 1, storage: 12.1, gpu: 6, image: "docker.io/jellyfin/jellyfin", path: "/config" }] },
  { id: "paperless-ngx", name: "Paperless-ngx", category: "documents", cpu: 1.4, memory: 0.8, shared: 0.1, grew: 0, parts: [
    { name: "app-paperless-ngx-main", role: "main", cpu: 0.9, memory: 0.7, storage: 4.1, image: "ghcr.io/paperless-ngx/paperless-ngx", path: "/usr/src/paperless/media" },
    { name: "app-paperless-ngx-cache", part: "cache", role: "cache", cpu: 0.1, memory: 0.3, storage: 0.1, image: "docker.io/valkey/valkey", path: "/data" }] },
  { id: "home-assistant", name: "Home Assistant", category: "home", cpu: 1.1, memory: 0.6, grew: 0, parts: [
    { name: "app-home-assistant", role: "main", cpu: 1, memory: 1, storage: 2.8, image: "ghcr.io/home-assistant/home-assistant", path: "/config" }] },
  { id: "vaultwarden", name: "Vaultwarden", category: "security", cpu: 0.2, memory: 0.08, grew: 0, parts: [
    { name: "app-vaultwarden", role: "main", cpu: 1, memory: 1, storage: 0.2, image: "docker.io/vaultwarden/server", path: "/data" }] },
];
const YOUEYE: Part[] = [
  { name: "youeye-ui", youeye: "dashboard", cpu: 0.11, memory: 0.13, storage: 0.7 }, { name: "youeye-control", youeye: "control-panel", cpu: 0.23, memory: 0.17, storage: 1.1 },
  { name: "youeye-id", youeye: "id", cpu: 0.04, memory: 0.08, storage: 0.5 }, { name: "youeye-drive", youeye: "drive", cpu: 0.03, memory: 0.05, storage: 0.4, restart: "self" },
  { name: "youeye-pointer", youeye: "ai", cpu: 0.16, memory: 0.26, storage: 1.6 }, { name: "youeye-api", youeye: "agents", cpu: 0.01, memory: 0.03, storage: 0.1, restart: "self" },
  { name: "youeye-postgres", youeye: "database", cpu: 0.22, memory: 0.14, storage: 0 }, { name: "youeye-caddy", youeye: "caddy", cpu: 0.04, memory: 0.02, storage: 0.1 },
  { name: "youeye-pihole", youeye: "pihole", cpu: 0.06, memory: 0.04, storage: 0.3 }];
const YOUEYE_CPU = 3.8, YOUEYE_MEMORY = 2.4, UNDERNEATH = 9.4, DISK = 931;

const wave = (at: number, seed: number) => 0.62 + 0.3 * Math.sin(at * 9 + seed) + 0.14 * Math.sin(at * 31 + seed * 2.7) + (Math.abs(at - 0.3 - (seed % 5) / 11) < 0.03 ? 1.1 : 0);
const STEPS: Record<UsageRange, [hours: number, steps: number]> = { day: [24, 288], month: [720, 360], year: [8760, 365] };

export function usageBox(situation: Situation = "usual", now = Date.now()) {
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const gpu = situation !== "nogpu";
  const stopped = new Set(situation === "off" ? ["app-paperless-ngx-main", "app-paperless-ngx-cache"] : situation === "problem" ? ["app-immich-machine-learning"] : []);
  const entry = (more: Partial<ContainerEntry> & Pick<ContainerEntry, "name" | "kind">): ContainerEntry => ({ project: "default", state: "running", since: ago(80), image: null, trouble: null, restart: "yes", ...more });

  const containers: ContainerEntry[] = [];
  const apps: ContainerApp[] = APPS.map(({ id, name, category, shared }) => ({ id, name, icon: null, category, enabled: true, offSince: null, ...(shared ? { database: true as const } : {}) }));
  for (const app of APPS) {
    for (const part of app.parts) {
      containers.push(entry({ name: part.name, kind: "app", appId: app.id, role: part.role, ...(part.part ? { part: part.part } : {}), image: { name: part.image!, version: "2.4.1" } }));
    }
  }
  for (const part of YOUEYE) containers.push(entry({ name: part.name, kind: "youeye", youeye: part.youeye, restart: part.restart ?? "yes", image: { name: "YouEye", version: "0.13.0" } }));
  const find = (name: string) => containers.find((container) => container.name === name)!;
  if (situation === "off") {
    Object.assign(apps.find((app) => app.id === "paperless-ngx")!, { enabled: false, offSince: ago(12) });
    for (const name of stopped) Object.assign(find(name), { state: "stopped", since: ago(12), restart: "off" });
  }
  if (situation === "problem") {
    Object.assign(find("app-immich-machine-learning"), { state: "stopped", since: null, restart: "not-running", trouble: { code: "keeps-stopping", since: ago(0.5) } });
    Object.assign(find("youeye-pihole"), { trouble: { code: "not-answering", since: ago(0.2) } });
  }
  const others: Array<{ entry: ContainerEntry; cpu: number; memory: number; storage: number }> = situation !== "unknown" ? [] : [
    { entry: entry({ name: "test-debian", kind: "unknown", restart: "none", holdsUpdates: true, image: { name: "Debian trixie amd64", version: null } }), cpu: 0.4, memory: 0.2, storage: 1.3 },
    { entry: entry({ name: "app-paperless-ngx-main-before-update", kind: "kept", kept: "app-update", appId: "paperless-ngx", state: "stopped", since: null, restart: "none" }), cpu: 0, memory: 0, storage: 1.9 }];
  containers.push(...others.map((other) => other.entry));
  const inventory: ContainerInventory = { schema: "youeye.containers.v1", containers, apps, damaged: [] };

  function report(range?: UsageRange, group?: string): UsageReport {
    const counted = situation !== "fresh";
    const [hours, all] = range ? STEPS[range] : [0, 0];
    const steps = group === undefined ? 48 : all;
    let seed = 0;
    const lines = (cpu: number, memory: number, storage: number, grew: number, gpuNow?: number): UsageLines => {
      seed += 1.7;
      const own = seed;
      const over = (value: number, calm = 1) => Array.from({ length: steps }, (_, index) => (counted && value ? value * (1 - calm + calm * wave(index / steps, own)) : null));
      return { cpu: over(cpu), memory: over(memory, 0.12), storage: Array.from({ length: steps + 1 }, (_, index) => (counted ? storage - grew * (1 - index / steps) : null)), ...(gpuNow === undefined ? {} : { gpu: over(gpuNow) }) };
    };
    const numbers = (cpu: number, memory: number, storage: number, grew: number, more: { still?: boolean; gpu?: number } = {}) => ({
      cpu: more.still ? null : cpu, memory: more.still ? null : memory * GB, storage: storage * GB, ...(more.gpu !== undefined && gpu && !more.still ? { gpu: more.gpu } : {}),
      ...(range ? { grew: counted ? grew * GB : null, lines: lines(more.still ? 0 : cpu, more.still ? 0 : memory * GB, storage * GB, grew * GB, gpu ? more.gpu : undefined) } : {}) });
    const factor = range === "year" ? 40 : range === "month" ? 12 : 1;
    const groups: UsageGroup[] = APPS.map((app) => {
      const filling = situation === "filling" && app.id === "nextcloud" ? 114 : 0;
      const parts = app.parts.map((part): UsageContainer => ({ project: "default", name: part.name, ...numbers(app.cpu * part.cpu, app.memory * part.memory, part.storage + (part.role === "main" ? filling : 0), (part.role === "main" ? app.grew + filling * 0.74 / factor : 0) * factor, { still: stopped.has(part.name), gpu: part.gpu }) }));
      const running = app.parts.filter((part) => !stopped.has(part.name));
      const sum = (key: "cpu" | "memory") => running.reduce((total, part) => total + part[key], 0) * app[key];
      const storage = app.parts.reduce((total, part) => total + part.storage, app.shared ?? 0) + filling;
      const used = running.map((part) => part.gpu).filter((value) => value !== undefined);
      return { id: app.id, kind: "app", containers: parts, ...numbers(sum("cpu"), sum("memory"), storage, app.grew * factor + filling * 0.74, { still: !running.length, ...(used.length ? { gpu: used[0] } : {}) }),
        ...(app.shared ? { database: { storage: app.shared * GB, ...(range ? { lines: { storage: lines(0, 0, app.shared * GB, 0).storage } } : {}) } } : {}) };
    });
    const under = numbers(YOUEYE_CPU * 0.1, YOUEYE_MEMORY * 0.08, UNDERNEATH, 0);
    groups.push({ id: "_youeye", kind: "youeye", ...numbers(YOUEYE_CPU, YOUEYE_MEMORY, UNDERNEATH + YOUEYE.reduce((total, part) => total + part.storage, 0), 0.1 * factor),
      containers: YOUEYE.map((part) => ({ project: "default", name: part.name, ...numbers(YOUEYE_CPU * part.cpu, YOUEYE_MEMORY * part.memory, part.storage, 0), ...(part.youeye === "database" ? { storage: null } : {}) })),
      underneath: { ...under, reserved: 2 * GB } });
    for (const other of others) {
      const still = other.entry.kind === "kept";
      const own = numbers(other.cpu, other.memory, other.storage, 0, { still });
      groups.push({ id: `_other/default/${other.entry.name}`, kind: other.entry.kind as "kept" | "unknown", ...own, containers: [{ project: "default", name: other.entry.name, ...own }] });
    }
    const storageOf = (kind: UsageGroup["kind"]) => groups.filter((one) => one.kind === kind).reduce((total, one) => total + (one.storage ?? 0), 0);
    const people = [{ kind: "folder" as const, folder: "photos", names: { en: "Photos", de: "Fotos" }, apps: ["immich"], bytes: 212 * GB }, { kind: "folder" as const, folder: "movies", names: { en: "Movies", de: "Filme" }, apps: ["jellyfin"], bytes: 148 * GB }, { kind: "homes" as const, bytes: 64 * GB }];
    const kept = [{ kind: "versions" as const, bytes: 31 * GB }, { kind: "removed-app" as const, app: "plants", bytes: 18 * GB }, ...(storageOf("kept") ? [{ kind: "update-copies" as const, apps: ["paperless-ngx"], bytes: storageOf("kept") }] : [])];
    const used = [...people, ...kept].reduce((total, one) => total + one.bytes, 0) + storageOf("app") + storageOf("youeye") + storageOf("unknown");
    const live = { cpu: groups.reduce((total, one) => total + (one.cpu ?? 0), 0), memory: groups.reduce((total, one) => total + (one.memory ?? 0), 0) };
    const box = { ...numbers(live.cpu, live.memory / GB, used / GB, 0.9 * factor, gpu ? { gpu: 20 } : {}), memoryTotal: 15.5 * GB, fileCache: 3.8 * GB, swapped: 0 };
    if (situation === "old-spine") {
      return { schema: "youeye.usage-by-app.v1", available: false, readAt: null, countingSince: null, countedAt: null, cores: null, groups: [], disks: [], problems: [],
        box: { cpu: null, memory: null, storage: null, memoryTotal: null, fileCache: null, swapped: null } };
    }
    return {
      schema: "youeye.usage-by-app.v1", available: true, readAt: new Date(now).toISOString(), countingSince: situation === "fresh" ? ago(0.2) : ago(9000), countedAt: ago(0.3), cores: 4, box,
      groups: group === undefined ? groups : groups.filter((one) => one.id === group),
      disks: [{ name: "youeye", locations: ["default"], main: true, total: DISK * GB, used, free: DISK * GB - used, people, apps: storageOf("app"), kept, youeye: storageOf("youeye"), unknown: storageOf("unknown") }],
      ...(range === "day" ? { filling: situation === "filling" ? [{ pool: "default", disk: "youeye", main: true, days: 4.2, grew: 85 * GB, most: { kind: "app" as const, app: "nextcloud", grew: 84 * GB } }] : [] } : {}),
      ...(range ? { range: { range, from: ago(hours), to: new Date(now).toISOString(), stepSeconds: hours * 3600 / steps, storageStepSeconds: hours * 3600 / steps } } : {}),
      problems: [],
    };
  }

  function details(name: string): ContainerDetails | undefined {
    const container = containers.find((one) => one.name === name);
    if (!container) return undefined;
    const app = APPS.find((one) => one.id === container.appId);
    const part = app?.parts.find((one) => one.name === name);
    const runs = container.state === "running";
    return {
      schema: "youeye.container.v1", container, addresses: runs ? [{ address: "192.0.2.98", family: 4, network: "box" }] : [],
      ports: container.youeye === "caddy" ? [{ protocol: "tcp", port: 80 }, { protocol: "tcp", port: 443 }] : container.youeye === "pihole" ? [{ protocol: "udp", port: 53 }] : [],
      reach: container.kind === "unknown" || container.kind === "kept" ? { by: "nobody" } : container.youeye === "dashboard" ? { by: "address", addresses: ["https://box.example"] } : container.youeye === "caddy" ? { by: "every-page" }
        : container.youeye === "pihole" ? { by: "names" } : container.youeye ? { by: "youeye" } : part?.role === "main" ? { by: "address", addresses: [`https://${app!.id}.box.example`] } : { by: "own-app" },
      disks: part ? [{ kind: "root", bytes: 0.2 * GB }, { kind: "volume", name: `${container.name}-data`, path: part.path!, readOnly: false, bytes: (part.storage - 0.2) * GB },
        ...(app!.folder && part.role === "main" ? [{ kind: "folder" as const, folder: app!.folder, names: app!.folder === "photos" ? { en: "Photos", de: "Fotos" } : { en: "Movies", de: "Filme" }, path: `/mnt/${app!.folder}`, readOnly: false }] : [])] : [{ kind: "root", bytes: GB }],
      snapshots: part?.role === "main" ? [{ name: "update-1", at: ago(50), why: "before-update" }] : [], limits: part?.role === "database" ? { memoryBytes: 2 * GB } : {},
    };
  }
  return { now, inventory, report, details, find };
}
