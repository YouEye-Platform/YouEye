import { execCommand } from '../incus/server';
import { getContainerName } from '../market/engine-helpers';
import type { AppManifest, ContainerMeta } from '../market/types';
import { containerState, stopContainerOrForce, stopTimeoutSec } from '../incus/snapshot';
import { containerTargets, orderContainers, type ContainerRole } from './container-order';

/**
 * These stops must succeed (uninstall, restore, copy, revocation): clean first, forced after the timeout. With the
 * app's recorded `containers`, its containers stop in stop order (the database last) with their role's timeout;
 * names it does not list stop afterwards, in the given order, with the default timeout.
 */
export async function quiesceAppCredentialRuntime(names: string[], containers?: ContainerMeta[]): Promise<void> {
  const known = orderContainers(containerTargets(containers), 'stop').filter(target => names.includes(target.name));
  const ordered: Array<{ name: string; role?: ContainerRole }> = [
    ...known,
    ...names.filter(name => !known.some(target => target.name === name)).map(name => ({ name })),
  ];
  let failed = false;
  for (const { name, role } of ordered) {
    try {
      await stopContainerOrForce(name, { timeoutSec: stopTimeoutSec(role) });
      if (await containerState(name) !== 'Stopped') failed = true;
    } catch { failed = true; }
  }
  if (failed) throw new Error('App runtime quiescence requires repair');
}

/** The Node.js runtime a native app's package carries, in its system container. */
const NATIVE_PACKAGE_NODE = '/opt/app/.youeye-runtime/node';

const PROBE_SCRIPT = '(async()=>{const deadline=Date.now()+20000;while(Date.now()<deadline){try{const r=await fetch(process.env.YOUEYE_GATEWAY+"/credential-probe",{headers:{Authorization:"Bearer "+process.env.YOUEYE_APP_TOKEN,"X-YouEye-App":process.env.YOUEYE_APP_ID},signal:AbortSignal.timeout(Math.min(5000,deadline-Date.now()))});await r.body?.cancel();process.exit(r.ok?0:1)}catch{if(Date.now()>=deadline)break;await new Promise(resolve=>setTimeout(resolve,500))}}process.exit(1)})()';

/** The exit status of a command the container does not have. */
const COMMAND_NOT_FOUND = 127;

/**
 * Prove the supported native contract using protected runtime configuration. A system container (`source:`) keeps
 * its credential in `/etc/<container>.env`; an OCI container (`image:` with `platform: native`) has it in its
 * environment, which `incus exec` passes on, and finds its Node.js on the image's `PATH`. A system container runs the
 * check on the Node.js its package carries (its unit starts it; a container set up by an older YouEye may also have
 * NodeSource's `node`, which a package without its own runtime falls back to). An image without a `node`
 * cannot run the check: it is left out, the credential itself is set all the same.
 */
export async function probeNativeAppCredential(appId: string, manifest: AppManifest): Promise<void> {
  for (const spec of manifest.containers) {
    const mapping = { ...manifest.env_mapping, ...spec.environment };
    const system = spec.type === 'lxd';
    if ((!system && manifest.integration !== 'native')
      || !Object.values(mapping).some(value => value.includes('${youeye.app_token}'))) continue;
    if (mapping.YOUEYE_APP_TOKEN !== '${youeye.app_token}'
      || mapping.YOUEYE_APP_ID !== '${app.id}'
      || mapping.YOUEYE_GATEWAY !== '${youeye.gateway_url}') {
      throw new Error('Native service credential contract requires repair');
    }
    const name = getContainerName(appId, spec.name, manifest.containers.length);
    const command = system
      ? ['sh', '-c', `node=${NATIVE_PACKAGE_NODE}; [ -x "$node" ] || node=node; exec "$node" "$@"`, 'credential-probe',
        `--env-file=/etc/${name}.env`, '-e', PROBE_SCRIPT]
      : ['node', '-e', PROBE_SCRIPT];
    const result = await execCommand(name, command, { timeout: 25_000 });
    if (!system && result.exitCode === COMMAND_NOT_FOUND) {
      console.warn(`[credential] ${name} has no node on its PATH: its app credential is not checked from inside`);
      continue;
    }
    if (result.exitCode !== 0) throw new Error('Native app credential probe failed');
  }
}
