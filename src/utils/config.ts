import * as vscode from 'vscode';
import { log } from '../views/outputChannel';

const API_KEY_SECRET = 'tiaConnect.apiKey';
/** Website session of versions up to 1.0.3; the extension no longer signs in to the website. */
const OBSOLETE_SITE_TOKEN_SECRET = 'tiaConnect.authToken';
/** Copy of a settings key already taken over but still written in settings.json, so that it is not taken over twice. */
const HANDLED_SETTINGS_KEY_SECRET = 'tiaConnect.handledSettingsKey';
let apiKeyStorage: vscode.SecretStorage | undefined;
let cachedApiKey = '';

/**
 * Initializes API-key storage and migrates the legacy global setting once.
 * API keys are opaque secrets: their bytes are preserved exactly.
 * A key found in the user settings replaces the stored one: that setting is erased at every start, so its presence
 * means that the user has just written it. A workspace value never replaces a stored key, since it can come with a
 * shared folder; it is only used when no key is stored.
 * Also erases the website token left by earlier versions.
 * Erasing the legacy setting may fail, for instance while settings.json has unsaved changes. That must not stop the
 * activation: the key is already safe in SecretStorage, the user is told, and the next start retries.
 * Until it is erased, that same value is remembered in SecretStorage and ignored, otherwise it would come back over a
 * key entered later. Another value written in the settings is still taken over.
 */
export async function initializeApiKeyStorage(context: vscode.ExtensionContext): Promise<void> {
    apiKeyStorage = context.secrets;
    await apiKeyStorage.delete(OBSOLETE_SITE_TOKEN_SECRET);
    const storedKey = await apiKeyStorage.get(API_KEY_SECRET);
    const config = vscode.workspace.getConfiguration('tiaConnect');
    const legacyKey = vscode.workspace.isTrusted ? config.get<string>('apiKey', '') : '';
    const inspectedLegacy = vscode.workspace.isTrusted ? config.inspect<string>('apiKey') : undefined;

    const handledKey = await apiKeyStorage.get(HANDLED_SETTINGS_KEY_SECRET);

    const typedKey = inspectedLegacy?.globalValue;
    if (typedKey && typedKey !== handledKey) {
        await apiKeyStorage.store(API_KEY_SECRET, typedKey);
        cachedApiKey = typedKey;
    } else if (storedKey !== undefined) {
        cachedApiKey = storedKey;
    } else if (legacyKey !== '' && legacyKey !== handledKey) {
        await apiKeyStorage.store(API_KEY_SECRET, legacyKey);
        cachedApiKey = legacyKey;
    }

    const legacyTargets = [
        [inspectedLegacy?.globalValue, vscode.ConfigurationTarget.Global],
        [inspectedLegacy?.workspaceValue, vscode.ConfigurationTarget.Workspace],
        [inspectedLegacy?.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder],
    ] as const;
    let keyLeftInSettings = false;
    let userKeyLeft: string | undefined;
    for (const [value, target] of legacyTargets) {
        if (value === undefined) { continue; }
        try {
            await config.update('apiKey', undefined, target);
        } catch {
            keyLeftInSettings = true;
            if (target === vscode.ConfigurationTarget.Global) { userKeyLeft = value; }
        }
    }
    if (userKeyLeft) {
        await apiKeyStorage.store(HANDLED_SETTINGS_KEY_SECRET, userKeyLeft);
    } else if (handledKey !== undefined) {
        await apiKeyStorage.delete(HANDLED_SETTINGS_KEY_SECRET);
    }
    if (keyLeftInSettings) {
        log('The old tiaConnect.apiKey setting could not be erased; it will be retried at the next start.');
        void vscode.window.showWarningMessage(
            vscode.l10n.t('T-IA Connect: your API key is still written in the VS Code settings file. Save or close that file, then reload the window so that the key is removed from it.'),
        );
    }
}

export function getServerUrl(): string {
    return vscode.workspace.getConfiguration('tiaConnect').get<string>('serverUrl', 'http://localhost:9000');
}

export function getApiKey(): string {
    return cachedApiKey;
}

export async function setApiKey(key: string): Promise<void> {
    if (!apiKeyStorage) {
        throw new Error('API key storage has not been initialized.');
    }

    if (key === '') {
        await apiKeyStorage.delete(API_KEY_SECRET);
    } else {
        await apiKeyStorage.store(API_KEY_SECRET, key);
    }
    cachedApiKey = key;
}

export function getAutoReimport(): boolean {
    return vscode.workspace.getConfiguration('tiaConnect').get<boolean>('autoReimportOnSave', true);
}

export function getAutoCompile(): boolean {
    return vscode.workspace.getConfiguration('tiaConnect').get<boolean>('autoCompileOnReimport', false);
}

/** Auto-save interval in minutes (0 = disabled) */
export function getAutoSaveInterval(): number {
    return vscode.workspace.getConfiguration('tiaConnect').get<number>('autoSaveInterval', 5);
}

/** List of block names excluded from auto-reimport */
export function getExcludeFromReimport(): string[] {
    return vscode.workspace.getConfiguration('tiaConnect').get<string[]>('excludeFromReimport', []);
}

/** Whether to write the T-IA Connect MCP server to .vscode/mcp.json, for the AI assistants that read this file. */
export function getAutoConfigureMcp(): boolean {
    return vscode.workspace.getConfiguration('tiaConnect').get<boolean>('autoConfigureMcp', true);
}
