import type { AppManifest, ContainerSpec, GpuSpec, InstallMetadata } from './types';

/**
 * The box's GPU for apps (AMD and Intel): video transcoding (VA-API, Quick Sync) and compute (OpenVINO).
 *
 * - The Control Panel reads the box's graphics cards from Incus (`GET /1.0/resources`, `gpu.cards[]`): vendor,
 *   kernel driver, PCI address and the card's render node. Apps use one GPU: an Intel one first (its media engine and
 *   OpenVINO serve both uses), else an AMD one; between two of a kind, the lower PCI address. The render node is
 *   read again from the chosen card every time: `renderD128` is not always the same card after a reboot.
 * - A container whose manifest says `gpu:` gets the render node as `gpu0` (`unix-char`, `required: false`) at the
 *   same path every time, `/dev/dri/renderD128`, when the box has a GPU and the owner's switch is on (install.json
 *   `gpu.on`; on by default). The app's own image brings the VA drivers; the box adds nothing else.
 * - A sidecar may name another image per vendor (`gpu.images`): the image it runs on a box with that vendor's GPU
 *   and the switch on (Immich's machine learning on OpenVINO).
 * - A container may say how much memory the box needs before it uses the GPU (`gpu.memory`, MiB): on a box with
 *   less, that container runs as if the box had no GPU (its own image, no render node) while the app's other
 *   containers still use it. Compiling machine-learning models for a GPU takes more memory than running them on the
 *   processor. The box's memory is read with its GPUs (`memory.total`).
 */

export type GpuVendor = 'amd' | 'intel';

export interface HostGpu {
  vendor: GpuVendor | 'nvidia' | 'other';
  /** The kernel driver (`i915`, `xe`, `amdgpu`), or '' when none is bound. */
  driver: string;
  /** PCI address, `0000:00:02.0`. */
  pci: string;
  /** The render node's name under /dev/dri (`renderD128`), or null when the card has none. */
  render: string | null;
  /** The card's name as the host knows it, when it knows one. */
  product?: string;
  /** Apps can use it: an AMD or Intel GPU with its driver and a render node. */
  supported: boolean;
}

/** The Incus device name of the GPU in an app container. */
export const GPU_DEVICE = 'gpu0';
/** Where the render node is in the container, whatever its name on the host. */
export const GPU_PATH = '/dev/dri/renderD128';

const VENDORS: Record<string, HostGpu['vendor']> = { '8086': 'intel', '1002': 'amd', '10de': 'nvidia' };
const DRIVERS: Record<GpuVendor, string[]> = { intel: ['i915', 'xe'], amd: ['amdgpu', 'radeon'] };
const PCI = /^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/;
const RENDER = /^renderD\d{1,4}$/;

function text(value: unknown, max = 128): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return clean ? clean.slice(0, max) : undefined;
}

/** The cards of `GET /1.0/resources` (its metadata), checked: only what is safe to put in an Incus device. */
export function parseHostGpus(resources: unknown): HostGpu[] {
  const gpu = resources && typeof resources === 'object' ? (resources as { gpu?: { cards?: unknown } }).gpu : undefined;
  const cards = Array.isArray(gpu?.cards) ? gpu.cards : [];
  const gpus: HostGpu[] = [];
  for (const item of cards.slice(0, 16)) {
    if (!item || typeof item !== 'object') continue;
    const card = item as Record<string, unknown>;
    const pci = String(card.pci_address ?? '').toLowerCase();
    if (!PCI.test(pci)) continue;
    const vendor = VENDORS[String(card.vendor_id ?? '').toLowerCase()] ?? 'other';
    const driver = /^[a-z0-9_-]{1,32}$/.test(String(card.driver ?? '')) ? String(card.driver) : '';
    const drm = card.drm && typeof card.drm === 'object' ? card.drm as Record<string, unknown> : {};
    const render = typeof drm.render_name === 'string' && RENDER.test(drm.render_name) ? drm.render_name : null;
    const product = text(card.product) ?? text(card.vendor);
    const supported = (vendor === 'intel' || vendor === 'amd') && DRIVERS[vendor].includes(driver) && render !== null;
    gpus.push({ vendor, driver, pci, render, ...(product ? { product } : {}), supported });
  }
  return gpus.sort((a, b) => a.pci.localeCompare(b.pci));
}

/** The GPU apps use: Intel first, then AMD; the lower PCI address between two of a kind. Null: none apps can use. */
export function pickGpu(gpus: readonly HostGpu[]): (HostGpu & { vendor: GpuVendor; render: string }) | null {
  const usable = gpus.filter((gpu) => gpu.supported && gpu.render);
  const chosen = usable.find((gpu) => gpu.vendor === 'intel') ?? usable.find((gpu) => gpu.vendor === 'amd') ?? null;
  return chosen as (HostGpu & { vendor: GpuVendor; render: string }) | null;
}

export interface HostGpuState {
  gpus: HostGpu[];
  /** The one apps use (`pickGpu`). */
  chosen: ReturnType<typeof pickGpu>;
  /** The box's memory in MiB (`memory.total`), or null when Incus did not say. */
  memoryMiB: number | null;
  readAt: number;
}

/** The box's memory in MiB from `GET /1.0/resources` (its metadata), or null. */
export function parseHostMemoryMiB(resources: unknown): number | null {
  const memory = resources && typeof resources === 'object' ? (resources as { memory?: { total?: unknown } }).memory : undefined;
  const total = memory?.total;
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.floor(total / 1048576) : null;
}

let cached: HostGpuState | null = null;

/**
 * The box's GPUs, as last read. `refresh` reads them again (at start and every few minutes, `gpu-watch.ts`); a failed
 * read keeps the last answer, and throws only when there is none yet.
 */
export async function readHostGpus(options: { refresh?: boolean; read?: () => Promise<unknown> } = {}): Promise<HostGpuState> {
  if (cached && !options.refresh) return cached;
  try {
    const raw = await (options.read ?? readIncusResources)();
    const gpus = parseHostGpus(raw);
    cached = { gpus, chosen: pickGpu(gpus), memoryMiB: parseHostMemoryMiB(raw), readAt: Date.now() };
    return cached;
  } catch (error) {
    if (cached) return cached;
    throw error;
  }
}

/** The GPU apps use, or null: none, or the box could not tell (never a reason to take a GPU away). */
export async function hostGpu(): Promise<HostGpuState['chosen']> {
  return (await readHostGpus().catch(() => null))?.chosen ?? null;
}

/**
 * The box's memory in MiB as last read with its GPUs, or null when not read yet. Every path that sets an app's GPU
 * reads the GPUs first (`readHostGpus`), so the memory is there when it decides.
 */
export function boxMemoryMiB(): number | null {
  return cached?.memoryMiB ?? null;
}

/**
 * The container may use the GPU on a box with this much memory: it names no `gpu.memory`, the box has at least that
 * much, or the box's memory is not known (never a reason to take a GPU away).
 */
export function gpuFitsMemory(spec: Pick<GpuSpec, 'memory'> | undefined, memoryMiB: number | null = boxMemoryMiB()): boolean {
  return !spec?.memory || memoryMiB === null || memoryMiB >= spec.memory;
}

/** For tests. */
export function resetHostGpuCache(state: HostGpuState | null = null): void {
  cached = state;
}

async function readIncusResources(): Promise<unknown> {
  const { incusRequest } = await import('@/lib/incus/server');
  const response = await incusRequest<unknown>('GET', '/1.0/resources');
  if (response.type === 'error') throw new Error(`The box's hardware could not be read: ${response.error || 'Incus refused'}`);
  return response.metadata;
}

// ─── What the app asks for ────────────────────────────────

/** The app's containers that use the GPU, its own first. */
export function gpuContainers(manifest: Pick<AppManifest, 'containers'>): Array<{ name: string; gpu: GpuSpec }> {
  const containers = [...(manifest.containers ?? [])].sort((a, b) => Number(b.primary) - Number(a.primary));
  return containers.filter((container) => container.gpu).map((container) => ({ name: container.name, gpu: container.gpu! }));
}

export function appUsesGpu(manifest: Pick<AppManifest, 'containers'>): boolean {
  return gpuContainers(manifest).length > 0;
}

/** Some container says `need: required`: the app does not work without a GPU. */
export function appNeedsGpu(manifest: Pick<AppManifest, 'containers'>): boolean {
  return gpuContainers(manifest).some((container) => container.gpu.need === 'required');
}

/** What the app uses the GPU for (`video`, `compute`), for the install dialog and the app's settings. */
export function gpuUses(manifest: Pick<AppManifest, 'containers'>): Array<'video' | 'compute'> {
  return [...new Set(gpuContainers(manifest).flatMap((container) => container.gpu.use))].sort() as Array<'video' | 'compute'>;
}

/**
 * Whether the app uses the GPU now: its manifest asks, its record's switch is on and the box has one. A record
 * without `gpu` is off (an app installed before it asked).
 */
export function gpuActive(
  manifest: Pick<AppManifest, 'containers'>, record: Pick<InstallMetadata, 'gpu'> | null | undefined, gpu: HostGpuState['chosen'],
): gpu is NonNullable<HostGpuState['chosen']> {
  return appUsesGpu(manifest) && record?.gpu?.on === true && gpu !== null;
}

/**
 * Where an app's containers stand with the GPU: `vendor`, the GPU the app uses (null: none), and `held`, the
 * containers that stay on the processor all the same because the box has less memory than they need for it
 * (`gpu.memory`). The record keeps both (`gpu.applied`, `gpu.held`), so the images and devices the app was set up
 * with are known when the box's memory or GPU changes.
 */
export interface GpuPlacement {
  vendor: GpuVendor | null;
  held: readonly string[];
}

/**
 * The placement for the GPU `vendor` on a box with this much memory. When the box's memory is not known, `recorded`
 * (the app's record) keeps its containers where they are, and without one every container uses the GPU (an unknown
 * memory is never a reason to take a GPU away).
 */
export function gpuPlacement(
  manifest: Pick<AppManifest, 'containers'>, vendor: GpuVendor | null, memoryMiB: number | null = boxMemoryMiB(),
  recorded?: GpuPlacement,
): GpuPlacement {
  if (!vendor) return { vendor: null, held: [] };
  const asking = gpuContainers(manifest);
  const held = memoryMiB === null
    ? asking.filter((container) => recorded?.held.includes(container.name))
    : asking.filter((container) => !gpuFitsMemory(container.gpu, memoryMiB));
  return { vendor, held: held.map((container) => container.name).sort() };
}

/** What the record says the app was last set up for (`gpu.applied`, `gpu.held`). */
export function recordedGpuPlacement(record: GpuRecordOf | null | undefined): GpuPlacement {
  const vendor = appliedGpu(record);
  const recorded = record?.gpu?.held;
  const held = vendor && Array.isArray(recorded)
    ? recorded.filter((name): name is string => typeof name === 'string').sort() : [];
  return { vendor, held };
}

/** The record's `applied` and `held` for a placement (`held` only when some container stays on the processor). */
export function gpuPlacementRecord(placement: GpuPlacement): { applied: GpuVendor | 'none'; held?: string[] } {
  return { applied: placement.vendor ?? 'none', ...(placement.vendor && placement.held.length ? { held: [...placement.held] } : {}) };
}

export function samePlacement(a: GpuPlacement, b: GpuPlacement): boolean {
  return a.vendor === b.vendor && a.held.length === b.held.length && a.held.every((name) => b.held.includes(name));
}

/** The GPU vendor one container uses in a placement, or null. */
function containerVendor(spec: Pick<ContainerSpec, 'name' | 'gpu'>, placement: GpuPlacement): GpuVendor | null {
  return placement.vendor && spec.gpu && !placement.held.includes(spec.name) ? placement.vendor : null;
}

/**
 * The GPU device of one container (`gpu0`), or none: the container does not ask, the app does not use it now, or the
 * container stays on the processor for lack of memory (`held`).
 */
export function gpuDevicesFor(
  spec: Pick<ContainerSpec, 'name' | 'gpu'> | undefined, gpu: HostGpuState['chosen'] | null, held: readonly string[],
): Record<string, Record<string, string>> {
  if (!spec?.gpu || !gpu || held.includes(spec.name)) return {};
  return { [GPU_DEVICE]: gpuIncusDevice(spec.gpu, gpu) };
}

export function gpuIncusDevice(spec: Pick<GpuSpec, 'gid' | 'mode'>, gpu: Pick<HostGpu, 'render'>): Record<string, string> {
  if (!gpu.render || !RENDER.test(gpu.render)) throw new Error('The GPU has no render node');
  return {
    type: 'unix-char',
    source: `/dev/dri/${gpu.render}`,
    path: GPU_PATH,
    required: 'false',
    gid: String(spec.gid ?? 0),
    mode: spec.mode ?? '0660',
  };
}

/** True for the Incus device YouEye made for the GPU. */
export function isGpuDevice(deviceName: string, device: Record<string, string> | undefined): boolean {
  return deviceName === GPU_DEVICE && device?.type === 'unix-char';
}

/**
 * The image a container runs: the one its manifest names for the GPU's vendor (`gpu.images`) while it uses that GPU
 * (not `held` for lack of memory), else its own.
 */
export function containerImage(spec: Pick<ContainerSpec, 'name' | 'image' | 'gpu'>, placement: GpuPlacement): string {
  const vendor = containerVendor(spec, placement);
  return (vendor && spec.gpu?.images?.[vendor]) || spec.image;
}

/** True when the app's images differ between two placements. */
export function gpuImagesDiffer(manifest: Pick<AppManifest, 'containers'>, a: GpuPlacement, b: GpuPlacement): boolean {
  return (manifest.containers ?? []).some((spec) => containerImage(spec, a) !== containerImage(spec, b));
}

/**
 * What the app's containers that stay on the processor for lack of memory use the GPU for, and the most memory one
 * of them needs (MiB); null when every container that asks can use it (or the box's memory is not known).
 */
export function gpuHeldByMemory(
  manifest: Pick<AppManifest, 'containers'>, memoryMiB: number | null = boxMemoryMiB(),
): { use: Array<'video' | 'compute'>; neededMiB: number } | null {
  const held = gpuContainers(manifest).filter((container) => !gpuFitsMemory(container.gpu, memoryMiB));
  if (!held.length) return null;
  return {
    use: [...new Set(held.flatMap((container) => container.gpu.use))].sort() as Array<'video' | 'compute'>,
    neededMiB: Math.max(...held.map((container) => container.gpu.memory ?? 0)),
  };
}

/**
 * The values the app's setup files read (`${gpu.vendor}`, `${gpu.render}`, `${gpu.on}`): `vendor` is the GPU the app
 * uses now, `none` while it uses none.
 */
export function gpuVariables(active: GpuVendor | null): { vendor: GpuVendor | 'none'; render: string; on: 'true' | 'false' } {
  return { vendor: active ?? 'none', render: GPU_PATH, on: active ? 'true' : 'false' };
}

/** An install record, or a backed-up one not checked yet: only its `gpu` is read. */
type GpuRecordOf = { gpu?: { applied?: unknown; held?: unknown } | null };

/** What the record says the app was last set up for (`gpu.applied`), null for none. */
export function appliedGpu(record: GpuRecordOf | null | undefined): GpuVendor | null {
  const applied = record?.gpu?.applied;
  return applied === 'amd' || applied === 'intel' ? applied : null;
}
