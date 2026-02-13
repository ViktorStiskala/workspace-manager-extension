/**
 * TypeScript interfaces for Workspace Manager extension
 */

/**
 * Raw settings object from workspace file or .vscode/settings.json
 */
export type Settings = Record<string, unknown>;

/**
 * Folder definition from .code-workspace file
 */
export interface FolderConfig {
  name?: string;
  path: string;
  settings?: Settings;
}

/**
 * Parsed workspace file structure
 */
export interface WorkspaceFile {
  folders: FolderConfig[];
  settings: Settings;
}

/**
 * Settings keys for the extension configuration
 */
export const SETTINGS_KEYS = {
  autoSyncEnabled: 'workspaceManager.autoSync.enabled',
  syncEnabled: 'workspaceManager.sync.enabled',
  syncRootSettingsExclude: 'workspaceManager.sync.rootSettings.exclude',
  syncSubFolderSettingsDefaults: 'workspaceManager.sync.subFolderSettings.defaults',
  reverseSyncEnabled: 'workspaceManager.reverseSync.enabled',
  reverseSyncFolderSettingsExclude: 'workspaceManager.reverseSync.folderSettings.exclude',
  explorerAutoCollapseRoot: 'workspaceManager.explorer.autoCollapseRoot',
  explorerPreserveExpandedFolders: 'workspaceManager.explorer.preserveExpandedFolders',
} as const;

/**
 * Prefix for all workspaceManager settings - used to filter them from output
 */
export const WORKSPACE_MANAGER_PREFIX = 'workspaceManager';

/**
 * Normalize exclude patterns setting value
 *
 * The `syncRootSettingsExclude` setting accepts either:
 * - `true` — shorthand for `["**"]` (exclude all root settings)
 * - `string[]` — picomatch patterns to exclude
 * - anything else (including `false`) — treated as empty (no exclusions)
 *
 * @param value - Raw setting value from workspace file
 * @returns Normalized string array of exclude patterns
 */
export function normalizeExcludePatterns(value: unknown): string[] {
  if (value === true) return ['**'];
  if (Array.isArray(value)) return value;
  return [];
}
