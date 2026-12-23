/**
 * youeye-api's tools that need Manage the box (box:manage), one per action of the agent door (admin-actions.ts): Settings
 * marks their lines in an agent's activity, and the two that wait for the person's tap. Shared with the browser.
 */
export const BOX_MANAGE_TOOLS = [
  'list_market_apps', 'list_box_apps', 'app_status', 'app_logs', 'install_app', 'update_app', 'start_app', 'stop_app',
  'check_job', 'uninstall_app', 'check_youeye_update', 'start_youeye_update', 'check_request', 'list_backups', 'run_backup',
  'list_people', 'validate_app_manifest', 'try_app_manifest',
] as const;

export type BoxManageTool = typeof BOX_MANAGE_TOOLS[number];

export function isBoxManageTool(tool: string): tool is BoxManageTool {
  return (BOX_MANAGE_TOOLS as readonly string[]).includes(tool);
}

/** The tools that only ask: the action waits for the person to allow it on the box. */
export const TAP_TOOLS: readonly BoxManageTool[] = ['uninstall_app', 'start_youeye_update'];
