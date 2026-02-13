/**
 * Forward sync service
 *
 * Generates .vscode/settings.json files from workspace root settings
 * merged with folder-specific settings.
 */

import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { WorkspaceConfigService } from './workspaceConfig';
import { SettingsMerger } from './settingsMerger';
import { PatternMatcher } from '../utils/patternMatcher';
import { SETTINGS_KEYS, WORKSPACE_MANAGER_PREFIX, normalizeExcludePatterns, type Settings } from '../types';

export class ForwardSyncService {
  private workspaceConfig: WorkspaceConfigService;
  private merger: SettingsMerger;
  private outputChannel: vscode.OutputChannel;

  constructor(workspaceConfig: WorkspaceConfigService, outputChannel: vscode.OutputChannel) {
    this.workspaceConfig = workspaceConfig;
    this.merger = new SettingsMerger();
    this.outputChannel = outputChannel;
  }

  /**
   * Perform forward sync for all folders
   *
   * Merge order: Root settings → subFolderSettings.defaults → filter rootSettings.exclude → folders[].settings → output
   */
  async sync(): Promise<number> {
    // Check if forward sync is enabled (use VS Code config API to respect user settings)
    const config = vscode.workspace.getConfiguration('workspaceManager');
    if (config.get<boolean>('sync.enabled', true) === false) {
      this.outputChannel.appendLine('Forward sync skipped: sync.enabled is false');
      return 0;
    }

    const workspace = await this.workspaceConfig.load();
    const globalSettings = workspace.settings;

    // Get subFolderSettings.defaults and exclude patterns
    const subFolderDefaults = (globalSettings[SETTINGS_KEYS.syncSubFolderSettingsDefaults] as Settings) ?? {};
    const excludePatterns = normalizeExcludePatterns(globalSettings[SETTINGS_KEYS.syncRootSettingsExclude]);
    const matcher = new PatternMatcher(excludePatterns);

    let syncedCount = 0;

    for (const folder of workspace.folders) {
      // Skip root folder (comparing resolved paths)
      const isRoot = await this.workspaceConfig.isWorkspaceRoot(folder.path);
      if (isRoot) {
        this.outputChannel.appendLine(`Skipping root folder`);
        continue;
      }

      try {
        // 1. Remove workspaceManager.* keys from root
        const rootWithoutWM = this.removeWorkspaceManagerKeys(globalSettings);

        // 2. Merge root → subFolderSettings.defaults
        const withDefaults = this.merger.merge(rootWithoutWM, subFolderDefaults);

        // 3. Apply exclude patterns (prevents inheritance, but folders can re-add)
        const filtered = this.filterByPatterns(withDefaults, matcher);

        // 4. Merge with folder settings (folder has final say)
        const merged = this.merger.merge(filtered, folder.settings ?? {});

        // 5. Remove any remaining workspaceManager.* keys and write
        const cleaned = this.removeWorkspaceManagerKeys(merged);

        // Write to .vscode/settings.json (only if changed)
        const wasChanged = await this.writeSettingsJson(folder.path, cleaned);

        if (wasChanged) {
          this.outputChannel.appendLine(`Synced settings to ${folder.name || folder.path}/.vscode/settings.json`);
          syncedCount++;
        }
      } catch (error) {
        this.outputChannel.appendLine(
          `Error syncing ${folder.name || folder.path}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    return syncedCount;
  }

  /**
   * Filter settings by exclude patterns (excludePatterns = "don't inherit")
   */
  private filterByPatterns(settings: Settings, matcher: PatternMatcher): Settings {
    const result: Settings = {};

    for (const [key, value] of Object.entries(settings)) {
      // Skip keys matching exclude patterns
      if (matcher.isExcluded(key)) {
        continue;
      }

      result[key] = value;
    }

    return result;
  }

  /**
   * Remove all workspaceManager.* keys from settings
   */
  private removeWorkspaceManagerKeys(settings: Settings): Settings {
    const result: Settings = {};

    for (const [key, value] of Object.entries(settings)) {
      if (!key.startsWith(WORKSPACE_MANAGER_PREFIX)) {
        result[key] = value;
      }
    }

    return result;
  }

  /**
   * Write settings to a folder's .vscode/settings.json
   *
   * If settings are empty, skips creation or deletes existing file.
   * Also cleans up the .vscode directory if it becomes empty.
   *
   * @returns true if the file was changed, false if content was identical
   */
  private async writeSettingsJson(folderPath: string, settings: Settings): Promise<boolean> {
    const resolvedPath = await this.workspaceConfig.resolveFolderPath(folderPath);
    const vscodeDir = path.join(resolvedPath, '.vscode');
    const settingsFile = path.join(vscodeDir, 'settings.json');

    // If settings are empty, don't create/keep the file
    if (Object.keys(settings).length === 0) {
      return this.removeSettingsJsonIfExists(settingsFile, vscodeDir);
    }

    // Write settings.json with proper formatting
    const newContent = JSON.stringify(settings, null, 4) + '\n';

    // Check if file exists and has the same content
    try {
      const existingContent = await fs.readFile(settingsFile, 'utf-8');
      if (existingContent === newContent) {
        return false; // No change needed
      }
    } catch {
      // File doesn't exist, will be created
    }

    // Create .vscode directory if it doesn't exist
    await fs.mkdir(vscodeDir, { recursive: true });

    // Write the new content
    await fs.writeFile(settingsFile, newContent, 'utf-8');
    return true;
  }

  /**
   * Remove settings.json if it exists, and clean up empty .vscode directory
   *
   * @returns true if a file was deleted, false if nothing existed
   */
  private async removeSettingsJsonIfExists(settingsFile: string, vscodeDir: string): Promise<boolean> {
    try {
      await fs.access(settingsFile);
    } catch {
      // File doesn't exist, nothing to do
      return false;
    }

    // Delete the settings.json file
    await fs.unlink(settingsFile);
    this.outputChannel.appendLine(`Removed empty ${settingsFile}`);

    // Clean up .vscode directory if it's now empty
    try {
      const remaining = await fs.readdir(vscodeDir);
      if (remaining.length === 0) {
        await fs.rmdir(vscodeDir);
        this.outputChannel.appendLine(`Removed empty ${vscodeDir}`);
      }
    } catch {
      // Directory doesn't exist or can't be read, ignore
    }

    return true;
  }
}
