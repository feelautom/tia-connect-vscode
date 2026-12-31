import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { l10n } from 'vscode';
import { client } from '../api/client';
import { getProjectOverview, listProjectFiles, getProjectHistory, openProject, closeProject, ensureProjectInstance, retrieveProject } from '../api/project';
import { pollJob } from '../api/jobs';
import { ProjectTreeProvider } from '../providers/projectTreeProvider';
import { TiaSourceControl } from '../providers/scmProvider';
import { TiaTestProvider } from '../providers/testProvider';
import { setConnected, setDisconnected, setError } from '../views/statusBar';
import { disposeProjectDashboard } from '../views/projectDashboard';
import { log, logError, showOutput } from '../views/outputChannel';
import { CONTEXT_KEYS } from '../utils/constants';
import { getApiKey, setApiKey, getServerUrl } from '../utils/config';
import { getSignalRClient } from '../api/signalr';
import { CopilotViewProvider } from '../providers/copilotViewProvider';
import { discoverRunningInstance, isServerInstalled, isServerRunning, probeServer } from '../install/serverDetector';
import { registerWorkspaceCommand } from '../security/workspaceTrust';
import { AccessCheck, checkAccess, resetLicenseCache, setDisconnectedByUser } from '../security/licenseGate';
import { errorMessage, isApiFailure, isNoProjectMessage } from '../api/errors';
import { ProjectOverview } from '../api/types';
import { publish, SetupMonitor } from '../onboarding/setupMonitor';

let copilotProviderRef: CopilotViewProvider | undefined;
let setupMonitorRef: SetupMonitor | undefined;

/** Registers connection and project commands. Every one of them needs a trusted workspace. */
export function registerProjectCommands(
    context: vscode.ExtensionContext,
    treeProvider: ProjectTreeProvider,
    scmProvider: TiaSourceControl,
    testProvider: TiaTestProvider,
    copilotProvider?: CopilotViewProvider,
    setupMonitor?: SetupMonitor,
): void {
    copilotProviderRef = copilotProvider;
    setupMonitorRef = setupMonitor;
    context.subscriptions.push(
        registerWorkspaceCommand('tiaConnect.connect', () => connect(treeProvider, scmProvider, testProvider)),
        registerWorkspaceCommand('tiaConnect.enterApiKey', () => connect(treeProvider, scmProvider, testProvider, { newKey: true })),
        registerWorkspaceCommand('tiaConnect.disconnect', () => disconnect(treeProvider, scmProvider)),
        registerWorkspaceCommand('tiaConnect.refreshProject', () => treeProvider.refresh()),
        registerWorkspaceCommand('tiaConnect.switchProject', () => switchProject(treeProvider)),
        registerWorkspaceCommand('tiaConnect.openSettings', () =>
            vscode.commands.executeCommand('workbench.action.openSettings', 'tiaConnect'), { allowUntrusted: true },
        ),
        registerWorkspaceCommand('tiaConnect.launchHeadless', () => launchAndConnect(true, treeProvider, scmProvider, testProvider)),
        registerWorkspaceCommand('tiaConnect.launchGui', () => launchAndConnect(false, treeProvider, scmProvider, testProvider)),
    );
}

/**
 * Asks for the key in a masked field. The value goes only to T-IA Connect for checking, then to VS Code SecretStorage:
 * never to settings, logs or the diagnostic. Characters that no HTTP header can carry are refused while typing,
 * because sending them would look like an unreachable server. Resolves to undefined when the user cancels.
 */
async function promptApiKey(): Promise<string | undefined> {
    return vscode.window.showInputBox({
        title: l10n.t('Link VS Code to T-IA Connect'),
        prompt: l10n.t('In T-IA Connect, right-click its icon near the Windows clock and choose "Copy API key" (just above Settings), then paste the key here.'),
        password: true,
        ignoreFocusOut: true,
        validateInput: value => /^[\x20-\x7e]*$/.test(value) ? undefined : l10n.t('This text is not a T-IA Connect API key.'),
    });
}

/** Publishes what T-IA Connect answered, so that the panel shows the matching next action. */
function publishAccess(state: AccessCheck['state']): void {
    publish(CONTEXT_KEYS.accessAccepted, state === 'accepted');
    publish(CONTEXT_KEYS.needsKey, state === 'keyRefused');
    publish(CONTEXT_KEYS.licenseRefused, state === 'licenseRefused');
}

/**
 * Obtains the agreement of T-IA Connect, which alone decides: it accepts or refuses the key and the licence, and its
 * own reason is shown. A typed key is stored only once T-IA Connect recognized it, so a wrong entry never replaces a
 * working key. When T-IA Connect is set to require no key, none is asked for.
 * @param options.newKey ask for a key first, even when one is stored.
 * @param options.silent background connection: no dialog, the panel shows the next action instead.
 * @returns 'accepted' only after an explicit acceptance; 'unchanged' when the entry of a new key was given up or that
 * key was not recognized: the stored key was not judged, so a connection that works must be left alone; 'refused' for
 * every other outcome.
 */
async function ensureAccess(options: ConnectOptions): Promise<'accepted' | 'refused' | 'unchanged'> {
    const notAccepted = options.newKey ? 'unchanged' : 'refused';
    let candidate = options.newKey ? await promptApiKey() : undefined;
    if (options.newKey && !candidate) { return notAccepted; }

    for (;;) {
        const access = await checkAccess(candidate);
        // The panel follows the stored key; a new key that is not recognized says nothing about it.
        if (!options.newKey || access.state === 'accepted' || access.state === 'licenseRefused') { publishAccess(access.state); }
        // An invalid licence still proves the key: keep it, so that activating the licence is all that remains.
        if (candidate && (access.state === 'accepted' || access.state === 'licenseRefused')) { await setApiKey(candidate); }
        if (access.state === 'accepted') { return 'accepted'; }
        if (options.silent) { return 'refused'; }

        if (access.state !== 'keyRefused') {
            vscode.window.showErrorMessage(access.state === 'licenseRefused'
                ? l10n.t('T-IA Connect has no valid license: {0}', access.message)
                : l10n.t('Connection failed: {0}', access.message));
            return access.state === 'licenseRefused' ? 'refused' : notAccepted;
        }

        // A first connection has no key yet: ask for it directly instead of announcing a refusal.
        if (candidate || getApiKey()) {
            const enterNewKey = l10n.t('Enter New Key');
            const choice = await vscode.window.showWarningMessage(
                l10n.t('T-IA Connect refused the API key: {0}', access.message), enterNewKey, l10n.t('Cancel'));
            if (choice !== enterNewKey) { return notAccepted; }
        }
        candidate = await promptApiKey();
        if (!candidate) { return notAccepted; }
    }
}

/** Variants of the connection; see ensureAccess. */
interface ConnectOptions { newKey?: boolean; silent?: boolean }

let connecting = false;

/**
 * Links the extension to T-IA Connect in four checks: the server answers, the key is accepted, the licence is valid,
 * then the open project is read. Nothing is shown as connected before the third one. Having no project is a normal
 * result, not a failure. A second call while one is running is ignored, so two dialogs never overlap.
 */
export async function connect(
    treeProvider: ProjectTreeProvider,
    scmProvider: TiaSourceControl,
    testProvider: TiaTestProvider,
    options: ConnectOptions = {},
): Promise<void> {
    if (connecting) { return; }
    connecting = true;
    try {
        log('Connecting to T-IA Connect server...');
        if (!await ensureServerReachable(options)) { return; }
        publish(CONTEXT_KEYS.serverNotRunning, false);
        publish(CONTEXT_KEYS.serverRunning, true);

        log('Server reachable. Asking T-IA Connect to check the API key and the licence...');
        const access = await ensureAccess(options);
        if (access === 'unchanged') {
            log('New API key not used: nothing was changed.');
            return;
        }
        if (access === 'refused') {
            setError(l10n.t('Not connected'));
            log('Connection not established: T-IA Connect has not accepted it.');
            // A refusal ends any previous connection: its data must not stay on screen as if it were current.
            markDisconnected(treeProvider, scmProvider, false);
            return;
        }

        let overview: ProjectOverview | undefined;
        try {
            overview = await getProjectOverview();
        } catch (error) {
            if (!isApiFailure(error, 'noProject')) { throw error; }
        }

        setDisconnectedByUser(false);
        publish(CONTEXT_KEYS.connected, true);
        getSignalRClient().connect();
        setupMonitorRef?.setConnected(Boolean(overview?.Name), overview?.Path);
        if (overview?.Name) {
            setConnected(overview.Name);
            log('Connected with an open project.');
            treeProvider.preloadProjectData(overview); // Tree uses this directly, no second fetch needed
            copilotProviderRef?.setConnected(true);
            treeProvider.setConnected(true);
            scmProvider.startMonitoring();
            testProvider.discoverTests();
        } else {
            log('Connected (no project open).');
            treeProvider.setConnected(true);
            showNoProject(treeProvider, scmProvider);
        }
    } catch (err) {
        logError('Connection failed', err);
        setError(l10n.t('Connection failed'));
        if (!options.silent) { vscode.window.showErrorMessage(l10n.t('Connection failed: {0}', errorMessage(err))); }
    } finally {
        connecting = false;
    }
}

/**
 * Shows the state "linked, no project open" everywhere: the panel proposes to open one, and nothing of a project closed
 * in T-IA Connect stays on screen. The connection itself is kept.
 */
export function showNoProject(treeProvider: ProjectTreeProvider, scmProvider: TiaSourceControl): void {
    setConnected();
    disposeProjectDashboard();
    copilotProviderRef?.setNoProject();
    treeProvider.refresh();
    void scmProvider.refresh();
}

/**
 * Makes sure that T-IA Connect answers at the configured address. When it runs on another local port, the user is
 * asked before the address changes, because the key is sent to that address. A refused settings write is reported
 * and stops the connection. In silent mode nothing is asked and false is returned.
 */
async function ensureServerReachable(options: ConnectOptions): Promise<boolean> {
    if (await client.ping()) { return true; }
    if (options.silent) { return false; }

    const instance = discoverRunningInstance();
    if (instance && await isServerRunning(instance.Url)) {
        const update = l10n.t('Update URL');
        const action = await vscode.window.showWarningMessage(
            l10n.t(
                'T-IA Connect is running on port {0}, but the extension is configured for {1}. Update the server URL?',
                String(instance.Port),
                getServerUrl(),
            ),
            update,
            l10n.t('Cancel'),
        );
        if (action !== update) { return false; }
        await vscode.workspace.getConfiguration('tiaConnect').update('serverUrl', instance.Url, vscode.ConfigurationTarget.Global);
        if (await client.ping()) { return true; }
    }

    setError(l10n.t('Server not running'));
    publish(CONTEXT_KEYS.serverNotRunning, true);
    publish(CONTEXT_KEYS.serverRunning, false);
    if (!isServerInstalled().installed) {
        const getProduct = l10n.t('Get T-IA Connect');
        vscode.window.showErrorMessage(
            l10n.t('This extension needs the T-IA Connect software, which is not installed on this PC.'), getProduct,
        ).then(action => { if (action === getProduct) { vscode.commands.executeCommand('tiaConnect.getTiaConnect'); } });
        return false;
    }
    vscode.window.showErrorMessage(
        l10n.t('Cannot reach T-IA Connect server at {0}. Launch the server first or check the URL in settings.', getServerUrl()),
        l10n.t('Launch Server'),
        l10n.t('Open Settings'),
    ).then(action => {
        if (action === l10n.t('Launch Server')) {
            vscode.commands.executeCommand('tiaConnect.launchGui');
        } else if (action === l10n.t('Open Settings')) {
            vscode.commands.executeCommand('workbench.action.openSettings', 'tiaConnect.serverUrl');
        }
    });
    return false;
}

/** Puts every view back to the disconnected state, whether the user asked for it or T-IA Connect went away. */
export function markDisconnected(treeProvider: ProjectTreeProvider, scmProvider: TiaSourceControl, byUser: boolean): void {
    client.cancelAll();
    getSignalRClient().disconnect();
    resetLicenseCache();
    setDisconnectedByUser(byUser);
    publish(CONTEXT_KEYS.connected, false);
    scmProvider.stopMonitoring();
    treeProvider.setConnected(false);
    copilotProviderRef?.setConnected(false);
    setupMonitorRef?.setDisconnected(byUser);
}

/**
 * Closes the project open in T-IA Connect before another one is opened. T-IA Connect refuses to close a project with
 * unsaved changes; the user then chooses to save them, to lose them, or to stay. Resolves to false when the user
 * stays, true when no project is open any more. Throws with the reason when the project cannot be closed: opening
 * another one would fail or, worse, look successful.
 */
async function closeCurrentProject(): Promise<boolean> {
    const close = async (unsaved?: 'save' | 'discard') => pollJob(await closeProject(unsaved), s => {
        log(`Close: ${s.Status}${s.Message ? ' - ' + s.Message : ''}`);
    });
    let result;
    try {
        result = await close();
    } catch (err) {
        if (!isNoProjectMessage(errorMessage(err))) { throw err; }
        log('No project to close.');
        return true;
    }
    if (result.Status === 'Failed' && result.ReasonCode === 'open_project_modified') {
        const save = l10n.t('Save');
        const discard = l10n.t("Don't Save");
        const choice = await vscode.window.showWarningMessage(
            l10n.t('The open TIA Portal project has unsaved changes. Save them before closing it?'),
            { modal: true, detail: l10n.t('Your changes will be lost if you do not save them.') }, save, discard);
        if (choice !== save && choice !== discard) {
            log('Switch cancelled: the open project was kept.');
            return false;
        }
        result = await close(choice === save ? 'save' : 'discard');
    }
    if (result.Status === 'Failed') { throw new Error(result.Error || result.Message); }
    return true;
}

/** Lets the user pick a recent, known or browsed project or archive, closes the open one and opens the choice. */
async function switchProject(treeProvider: ProjectTreeProvider): Promise<void> {
    try {
        // Fetch available projects and history in parallel
        const [files, history] = await Promise.all([
            listProjectFiles().catch(() => []),
            getProjectHistory().catch(() => []),
        ]);

        // Build QuickPick items: browse option + history + files
        interface ProjectQuickPickItem extends vscode.QuickPickItem {
            projectPath: string;
        }

        const items: ProjectQuickPickItem[] = [];

        // Always show browse option first
        items.push({
            label: `$(folder-opened) ${l10n.t('Browse...')}`,
            description: l10n.t('Select a TIA Portal project file'),
            projectPath: '__browse__',
        });

        const historyPaths = new Set(history.map(h => h.Path));

        if (history.length > 0) {
            items.push({ label: l10n.t('Recent Projects'), kind: vscode.QuickPickItemKind.Separator, projectPath: '' } as ProjectQuickPickItem);
            for (const h of history) {
                const name = h.Path.replace(/\\/g, '/').split('/').pop()?.replace(/\.ap\d+$/, '') || h.Path;
                items.push({
                    label: `$(history) ${name}`,
                    description: new Date(h.LastOpened).toLocaleDateString(),
                    detail: h.Path,
                    projectPath: h.Path,
                });
            }
        }

        // Add available files not in history
        const nonHistoryFiles = files.filter(f => !historyPaths.has(f.Path));
        if (nonHistoryFiles.length > 0) {
            items.push({ label: l10n.t('Available Projects'), kind: vscode.QuickPickItemKind.Separator, projectPath: '' } as ProjectQuickPickItem);
            for (const f of nonHistoryFiles) {
                items.push({
                    label: `$(file) ${f.Name}`,
                    description: f.Extension,
                    detail: f.Path,
                    projectPath: f.Path,
                });
            }
        }

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: l10n.t('Select a project to open'),
            matchOnDetail: true,
        });

        if (!selected || !selected.projectPath) { return; }

        // Handle browse option
        if (selected.projectPath === '__browse__') {
            const defaultPath = process.env.USERPROFILE
                ? vscode.Uri.file(require('path').join(process.env.USERPROFILE, 'Documents', 'Automation'))
                : undefined;
            const fileUri = await vscode.window.showOpenDialog({
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                defaultUri: defaultPath,
                filters: {
                    'TIA Portal Projects': ['ap17', 'ap18', 'ap19', 'ap20', 'ap21'],
                    'TIA Portal Archives': ['zap17', 'zap18', 'zap19', 'zap20', 'zap21'],
                },
                title: l10n.t('Select a TIA Portal project'),
            });
            if (!fileUri || fileUri.length === 0) { return; }
            selected.projectPath = fileUri[0].fsPath;
            selected.detail = selected.projectPath;
        }

        // Every question comes before the open project is closed, so that cancelling changes nothing.
        const isArchive = /\.zap\d+$/i.test(selected.projectPath);
        let extractTo: string | undefined;
        if (isArchive) {
            const folder = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                title: l10n.t('Select folder to extract the project into'),
                defaultUri: process.env.USERPROFILE
                    ? vscode.Uri.file(require('path').join(process.env.USERPROFILE, 'Documents', 'Automation'))
                    : undefined,
            });
            if (!folder || folder.length === 0) { return; }
            extractTo = folder[0].fsPath;
        }

        showOutput();
        log(`Switching to project: ${selected.projectPath}`);

        const projectName = selected.projectPath.split(/[\\/]/).pop()!.replace(/\.z?ap\d+$/i, '');
        treeProvider.setBusy(l10n.t('Opening {0}...', projectName));
        let previousClosed = false;

        try {
            if (!await closeCurrentProject()) { return; }
            previousClosed = true;

            // Open or retrieve project
            treeProvider.setBusy(isArchive ? l10n.t('Extracting project...') : l10n.t('Connecting to TIA Portal...'));

            await ensureProjectInstance();
            let openJobId: string;
            if (isArchive) {
                openJobId = await retrieveProject(selected.projectPath, extractTo!);
            } else {
                openJobId = await openProject(selected.projectPath);
            }

            const opened = await pollJob(openJobId, (s) => {
                log(`Open: ${s.Status}${s.Message ? ' - ' + s.Message : ''}`);
                if (s.Message) { treeProvider.setBusy(s.Message); }
            });
            if (opened.Status === 'Failed') { throw new Error(opened.Error || opened.Message); }
        } finally {
            // The single redraw loads the project that is open now, and that load activates everything (onProjectLoaded).
            treeProvider.clearBusy(previousClosed);
        }

        log('Project switched successfully.');
        vscode.window.showInformationMessage(l10n.t('Project opened: {0}', selected.detail!));

    } catch (err) {
        logError('Switch project failed', err);
        vscode.window.showErrorMessage(l10n.t('Failed to switch project: {0}', err instanceof Error ? err.message : String(err)));
    }
}

/** Lets the user leave T-IA Connect running or shut it down; the extension then waits for the user to reconnect. */
async function disconnect(treeProvider: ProjectTreeProvider, scmProvider: TiaSourceControl): Promise<void> {
    const pick = await vscode.window.showQuickPick(
        [
            { label: `$(debug-disconnect) ${l10n.t('Disconnect')}`, description: l10n.t('Disconnect from the server (keep it running)'), action: 'disconnect' },
            { label: `$(stop) ${l10n.t('Stop Server')}`, description: l10n.t('Shut down the T-IA Connect server'), action: 'stop' },
        ],
        { placeHolder: l10n.t('Disconnect or stop the server?') }
    );

    if (!pick) { return; }

    markDisconnected(treeProvider, scmProvider, true);
    setDisconnected();

    if (pick.action === 'stop') {
        try {
            await client.post('/api/health/shutdown');
            log('Server shutdown requested.');
        } catch {
            // Server may already be stopping
        }
        publish(CONTEXT_KEYS.serverNotRunning, true);
        publish(CONTEXT_KEYS.serverRunning, false);
        log('Disconnected and server stopped.');
    } else {
        log('Disconnected.');
    }
}

/** T-IA Connect loads TIA Portal components at start-up; a cold start takes well over the 15 s allowed before. */
const START_TIMEOUT_MS = 90_000;

/**
 * Starts T-IA Connect, waits until it answers, then connects. An instance already running, even on another local port,
 * is used instead of starting a second one. When the software is not installed, the user is led to its page. The
 * program started is the one from the user's own settings, or the one found in the standard folders.
 * @param headless without the T-IA Connect window; the window is needed to activate the licence.
 */
async function launchAndConnect(
    headless: boolean,
    treeProvider: ProjectTreeProvider,
    scmProvider: TiaSourceControl,
    testProvider: TiaTestProvider,
): Promise<void> {
    if ((await probeServer()).running) {
        await connect(treeProvider, scmProvider, testProvider);
        return;
    }

    const configured = vscode.workspace.getConfiguration('tiaConnect').get<string>('executablePath');
    const exePath = configured && existsSync(configured) ? configured : isServerInstalled().exePath;
    if (!exePath) {
        await connect(treeProvider, scmProvider, testProvider); // Reports that the software is missing, with its link.
        return;
    }

    log(`Launching T-IA Connect (${headless ? 'Headless' : 'GUI'}).`);
    let launchError: Error | undefined;
    const child = spawn(exePath, headless ? ['--headless', '--quiet'] : [], { detached: true, stdio: 'ignore' });
    // spawn reports a refused start asynchronously; without this listener it would crash the extension host.
    child.on('error', error => { launchError = error; });
    child.unref();

    treeProvider.setBusy(l10n.t('Starting T-IA Connect...'));
    const deadline = Date.now() + START_TIMEOUT_MS;
    let started = false;
    while (!started && !launchError && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        started = (await probeServer()).running;
    }
    treeProvider.clearBusy();
    treeProvider.refresh();

    if (started) {
        log('T-IA Connect server is now reachable.');
        await connect(treeProvider, scmProvider, testProvider);
    } else if (launchError) {
        vscode.window.showErrorMessage(l10n.t('Failed to launch T-IA Connect: {0}', launchError.message));
    } else {
        vscode.window.showErrorMessage(l10n.t('T-IA Connect server did not start in time. Check the executable path in settings.'));
    }
}
