/**
 * YouEye ID in its own container (`youeye-id`): its env file sets IDENTITY_SERVICE=true and IDENTITY_STANDALONE=true.
 * There it has no Incus client, no data folder and not Spine's control socket: SPINE_SOCKET is Spine's narrow door
 * (spine/internal/api/identity_door.go), which answers the settings, the database credentials and the reads below,
 * and nothing else. The Control Panel owns the schema and delivers the sign-out notices.
 */
export function identityStandalone(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.IDENTITY_SERVICE === 'true' && env.IDENTITY_STANDALONE === 'true';
}
