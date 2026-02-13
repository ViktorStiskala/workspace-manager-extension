/**
 * Explorer auto-collapse service
 *
 * Automatically collapses the root folder in the explorer when switching
 * to a file that belongs to a defined subfolder. Only active in multi-folder
 * workspaces where all folders are subfolders of root.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import picomatch from 'picomatch';
import { WorkspaceConfigService } from './workspaceConfig';
import { SETTINGS_KEYS, WORKSPACE_MANAGER_PREFIX } from '../types';

/** Strip the shared prefix to get the suffix used with scoped getConfiguration() */
const SETTING_SUFFIX = {
  autoCollapseRoot: SETTINGS_KEYS.explorerAutoCollapseRoot.slice(WORKSPACE_MANAGER_PREFIX.length + 1),
  preserveExpandedFolders: SETTINGS_KEYS.explorerPreserveExpandedFolders.slice(WORKSPACE_MANAGER_PREFIX.length + 1),
} as const;

/** Cached workspace eligibility result */
interface EligibilityResult {
  eligible: boolean;
  /** The VS Code WorkspaceFolder that represents the workspace root */
  rootFolder?: vscode.WorkspaceFolder;
}

export class ExplorerAutoCollapseService {
  private workspaceConfig: WorkspaceConfigService;
  private outputChannel: vscode.OutputChannel;

  private editorChangeDisposable: vscode.Disposable;
  private workspaceFoldersDisposable: vscode.Disposable;

  private debounceTimeout: NodeJS.Timeout | null = null;
  private debounceMs = 200;

  /** Cached eligibility check result */
  private eligibilityCache: EligibilityResult | null = null;

  /** Maps workspace folder URI string -> last active file URI (for preserveExpandedFolders) */
  private recentFileByFolder: Map<string, vscode.Uri> | null = null;

  constructor(workspaceConfig: WorkspaceConfigService, outputChannel: vscode.OutputChannel) {
    this.workspaceConfig = workspaceConfig;
    this.outputChannel = outputChannel;

    // Register editor change listener (lightweight -- all checks in handler)
    this.editorChangeDisposable = vscode.window.onDidChangeActiveTextEditor((editor) => {
      this.onActiveEditorChanged(editor);
    });

    // Invalidate eligibility cache when workspace folders change
    this.workspaceFoldersDisposable = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      this.eligibilityCache = null;
      this.outputChannel.appendLine('Explorer auto-collapse: workspace folders changed, cache invalidated');
    });
  }

  /**
   * Dispose all listeners and timers
   */
  dispose(): void {
    this.editorChangeDisposable.dispose();
    this.workspaceFoldersDisposable.dispose();

    if (this.debounceTimeout) {
      clearTimeout(this.debounceTimeout);
      this.debounceTimeout = null;
    }
  }

  /**
   * Check workspace eligibility and cache the result
   *
   * Requirements:
   * - 2+ folders in the workspace file
   * - Exactly one folder resolves to the workspace root
   * - All other folders are subdirectories of root
   *
   * Also maps the root folder to its matching vscode.WorkspaceFolder for fast comparisons.
   */
  private async checkWorkspaceEligibility(): Promise<EligibilityResult> {
    if (this.eligibilityCache) {
      return this.eligibilityCache;
    }

    try {
      const workspace = await this.workspaceConfig.load();
      const folders = workspace.folders;

      // Need at least 2 folders (root + at least one subfolder)
      if (folders.length < 2) {
        this.eligibilityCache = { eligible: false };
        return this.eligibilityCache;
      }

      // Find the root folder and verify all others are subfolders
      const rootDir = await this.workspaceConfig.getResolvedWorkspaceDir();
      let rootFolderPath: string | null = null;

      for (const folder of folders) {
        const isRoot = await this.workspaceConfig.isWorkspaceRoot(folder.path);
        if (isRoot) {
          if (rootFolderPath !== null) {
            // Multiple root folders - not eligible
            this.eligibilityCache = { eligible: false };
            return this.eligibilityCache;
          }
          rootFolderPath = folder.path;
        } else {
          // Verify this folder is a subdirectory of root
          const resolved = await this.workspaceConfig.resolveFolderPath(folder.path);
          if (!resolved.startsWith(rootDir + path.sep)) {
            this.eligibilityCache = { eligible: false };
            return this.eligibilityCache;
          }
        }
      }

      if (rootFolderPath === null) {
        // No root folder found
        this.eligibilityCache = { eligible: false };
        return this.eligibilityCache;
      }

      // Map root folder path to a vscode.WorkspaceFolder
      const vsCodeFolders = vscode.workspace.workspaceFolders;
      if (!vsCodeFolders) {
        this.eligibilityCache = { eligible: false };
        return this.eligibilityCache;
      }

      let rootWorkspaceFolder: vscode.WorkspaceFolder | undefined;
      for (const vsFolder of vsCodeFolders) {
        try {
          const resolvedVsPath = await fs.realpath(vsFolder.uri.fsPath);
          if (resolvedVsPath === rootDir) {
            rootWorkspaceFolder = vsFolder;
            break;
          }
        } catch {
          // Skip folders whose paths can't be resolved
        }
      }

      if (!rootWorkspaceFolder) {
        this.eligibilityCache = { eligible: false };
        return this.eligibilityCache;
      }

      this.eligibilityCache = { eligible: true, rootFolder: rootWorkspaceFolder };
      return this.eligibilityCache;
    } catch (error) {
      this.outputChannel.appendLine(
        `Explorer auto-collapse eligibility error: ${error instanceof Error ? error.message : String(error)}`
      );
      this.eligibilityCache = { eligible: false };
      return this.eligibilityCache;
    }
  }

  /**
   * Handle active editor changes
   */
  private async onActiveEditorChanged(editor: vscode.TextEditor | undefined): Promise<void> {
    if (!editor) return;

    const fileUri = editor.document.uri;

    // Guard: only handle file:// URIs
    if (fileUri.scheme !== 'file') return;

    // Guard: feature must be enabled
    const wmConfig = vscode.workspace.getConfiguration('workspaceManager');
    if (!wmConfig.get<boolean>(SETTING_SUFFIX.autoCollapseRoot, false)) return;

    // Guard: explorer.autoReveal must be true
    const explorerConfig = vscode.workspace.getConfiguration('explorer');
    if (explorerConfig.get('autoReveal') !== true) return;

    // Guard: workspace must be eligible
    const eligibility = await this.checkWorkspaceEligibility();
    if (!eligibility.eligible || !eligibility.rootFolder) return;

    // Determine which workspace folder the file belongs to
    const wsFolder = vscode.workspace.getWorkspaceFolder(fileUri);
    if (!wsFolder) return;

    // Skip if the file is in the root folder (nothing to collapse)
    if (wsFolder === eligibility.rootFolder) return;

    // Update recent file map if preserveExpandedFolders is enabled
    const preserveExpanded = wmConfig.get<boolean>(SETTING_SUFFIX.preserveExpandedFolders, false);
    if (preserveExpanded) {
      if (!this.recentFileByFolder) {
        this.recentFileByFolder = new Map();
      }
      this.recentFileByFolder.set(wsFolder.uri.toString(), fileUri);
    } else if (this.recentFileByFolder) {
      // Setting was disabled, clear the map
      this.recentFileByFolder = null;
    }

    // Check files.exclude for the subfolder -- skip if file is hidden there
    if (this.isFileExcludedFromFolder(fileUri, wsFolder)) return;

    // Schedule debounced collapse action
    this.scheduleCollapse(fileUri, wsFolder, eligibility.rootFolder, preserveExpanded);
  }

  /**
   * Schedule a debounced collapse + reveal action
   */
  private scheduleCollapse(
    fileUri: vscode.Uri,
    activeFolder: vscode.WorkspaceFolder,
    rootFolder: vscode.WorkspaceFolder,
    preserveExpanded: boolean
  ): void {
    if (this.debounceTimeout) {
      clearTimeout(this.debounceTimeout);
    }

    this.debounceTimeout = setTimeout(async () => {
      try {
        // Step 1: Collapse subfolders within each top-level entry
        await vscode.commands.executeCommand('workbench.files.action.collapseExplorerFolders');
        // Step 2: Collapse top-level workspace folder entries (including root)
        await vscode.commands.executeCommand('workbench.files.action.collapseExplorerFolders');

        // Step 3: If preserveExpandedFolders, re-reveal recent files from other subfolders
        if (preserveExpanded && this.recentFileByFolder) {
          for (const [folderUriStr, recentUri] of this.recentFileByFolder) {
            // Skip the root folder and the currently active folder
            if (folderUriStr === rootFolder.uri.toString()) continue;
            if (folderUriStr === activeFolder.uri.toString()) continue;
            await vscode.commands.executeCommand('revealInExplorer', recentUri);
          }
        }

        // Step 4: Reveal active file LAST (so explorer scrolls to show it)
        await vscode.commands.executeCommand('revealInExplorer', fileUri);

        // Step 5: Restore focus to the editor
        await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
      } catch (error) {
        this.outputChannel.appendLine(
          `Explorer auto-collapse error: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }, this.debounceMs);
  }

  /**
   * Check if a file is hidden from a workspace folder's explorer tree via files.exclude
   *
   * Reads the active files.exclude configuration scoped to the folder and checks
   * the file's relative path and each parent directory against enabled patterns.
   *
   * @returns true if the file would be hidden in the subfolder's explorer tree
   */
  private isFileExcludedFromFolder(fileUri: vscode.Uri, wsFolder: vscode.WorkspaceFolder): boolean {
    const filesConfig = vscode.workspace.getConfiguration('files', wsFolder.uri);
    const excludeObj = filesConfig.get<Record<string, unknown>>('exclude');

    if (!excludeObj || typeof excludeObj !== 'object') {
      return false;
    }

    // Extract enabled patterns (only entries where value is exactly true)
    const patterns = Object.entries(excludeObj)
      .filter(([, value]) => value === true)
      .map(([pattern]) => pattern);

    if (patterns.length === 0) {
      return false;
    }

    // Get the file's path relative to the workspace folder
    const relativePath = path.relative(wsFolder.uri.fsPath, fileUri.fsPath);
    if (!relativePath || relativePath.startsWith('..')) {
      return false;
    }

    // Normalize to forward slashes for picomatch
    const normalizedPath = relativePath.split(path.sep).join('/');

    // Precompile patterns once and check the file itself and each parent directory
    const isMatch = picomatch(patterns);
    const segments = normalizedPath.split('/');
    for (let i = 1; i <= segments.length; i++) {
      const subPath = segments.slice(0, i).join('/');
      if (isMatch(subPath)) {
        return true;
      }
    }

    return false;
  }
}
