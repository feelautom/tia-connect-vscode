import { setDisconnectedByUser } from './security/licenseGate';
import * as vscode from 'vscode';
import { ProjectTreeProvider } from './providers/projectTreeProvider';
import { TiaSourceControl } from './providers/scmProvider';
import { TiaTestProvider } from './providers/testProvider';
import { TestTreeProvider } from './providers/testTreeProvider';
import { VcsTreeProvider } from './providers/vcsTreeProvider';
import { projectKey } from './api/project';
import { BlockEditor } from './editors/blockEditor';
import { connect, markDisconnected, registerProjectCommands, showNoProject } from './commands/projectCommands';
import { registerBlockCommands } from './commands/blockCommands';
import { registerPipelineCommands } from './commands/pipelineCommands';
import { registerExportImportCommands } from './commands/exportImportCommands';
import { createStatusBar, setConnected, setDisconnected, disposeStatusBar } from './views/statusBar';
import { createDiagnostics, disposeDiagnostics } from './views/diagnostics';
import { getOutputChannel, log, logError } from './views/outputChannel';
import { COMMANDS, CONTEXT_KEYS, ORIGINAL_SCHEME } from './utils/constants';
import { VcsContentProvider, VCS_SCHEME } from './providers/vcsContentProvider';
import { registerLanguageProviders } from './language';
import { getSignalRClient, disposeSignalR } from './api/signalr';
import { detectServer } from './install/serverDetector';
import { openTiaConnectPage } from './onboarding/links';
import { publish, SetupMonitor } from './onboarding/setupMonitor';
import { showProjectDashboard, updateProjectDashboard } from './views/projectDashboard';
import { CopilotViewProvider } from './providers/copilotViewProvider';
import { ensureMcpConfig } from './utils/mcpConfig';
import { registerLanguageModelTools } from './chat/languageModelTools';
import { registerOrphanCleanupCommands } from './commands/orphanCleanup';
import { registerHwConfigCommands } from './commands/hwConfigCommands';
import { registerWorkspaceCommands } from './commands/workspaceCommands';
import { initializeApiKeyStorage } from './utils/config';
import { trackTelemetry } from './telemetry/telemetry';
import { registerDiagnosticCommands } from './commands/diagnosticCommands';
import { registerWorkspaceCommand } from './security/workspaceTrust';

/** Remembers that the Copilot panel was opened once on this computer, whatever the user did with it since. */
const COPILOT_SHOWN_KEY = 'copilotShownOnTheRight';

let blockEditor: BlockEditor;
let scmProvider: TiaSourceControl;
let testProvider: TiaTestProvider;

/**
 * Wires every view, command and provider. The extension links directly to the local T-IA Connect, which checks the key
 * and the licence; no website sign-in is involved. In an untrusted workspace nothing is detected or connected.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
    log('T-IA Connect for VS Code activating...');

    await initializeApiKeyStorage(context);
    void trackTelemetry('VSCode_ExtensionActivated', { success: true, mode: 'REST' });

    // Status bar
    const statusBar = createStatusBar();
    context.subscriptions.push(statusBar);

    // Diagnostics (compilation errors in editor)
    const diagnostics = createDiagnostics();
    context.subscriptions.push(diagnostics);

    // Tree view provider
    const treeProvider = new ProjectTreeProvider();
    treeProvider.setExtensionPath(context.extensionPath);

    const treeView = vscode.window.createTreeView('tiaProjectExplorer', {
        treeDataProvider: treeProvider,
        showCollapseAll: true,
    });
    treeProvider.setTreeView(treeView);
    context.subscriptions.push(treeView);

    // Block editor (handles open/save/reimport)
    blockEditor = new BlockEditor();
    blockEditor.activate(context);
    // QuickDiff will be connected after scmProvider is created (below)

    // Source Control (VCS)
    scmProvider = new TiaSourceControl();
    scmProvider.activate(context);
    context.subscriptions.push(scmProvider);

    // Register QuickDiff content provider for original block content
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(
            ORIGINAL_SCHEME,
            scmProvider.originalContentProvider
        )
    );

    // Register VCS content provider for SCM diff (file content at commit)
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(
            VCS_SCHEME,
            new VcsContentProvider()
        )
    );

    // Connect block editor to QuickDiff provider
    blockEditor.setOriginalContentProvider(scmProvider.originalContentProvider);

    // PLC tests in the native VS Code Test Explorer
    testProvider = new TiaTestProvider();
    testProvider.activate(context);
    context.subscriptions.push(testProvider);

    // The same versions and the same tests, under the project in the T-IA Connect panel
    const testTree = new TestTreeProvider(testProvider);
    testTree.activate(context);
    context.subscriptions.push(new VcsTreeProvider(scmProvider), testTree);

    // Copilot Chat (sidebar webview)
    const copilotProvider = new CopilotViewProvider(context.extensionUri);
    copilotProvider.setTreeProvider(treeProvider);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(CopilotViewProvider.viewType, copilotProvider, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
        registerWorkspaceCommand(COMMANDS.copilotClear, () => copilotProvider.clearHistory()),
        registerWorkspaceCommand(COMMANDS.copilotStop, () => copilotProvider.stop()),
        registerWorkspaceCommand('tiaConnect.refreshOpenBlocks', () => blockEditor.refreshOpenBlocks()),
    );

    openCopilotOnce(context);

    // Refresh tree after successful reimport
    blockEditor.onBlockReimported(() => {
        treeProvider.refresh();
        scmProvider.scheduleExport();
    });

    // When the tree loads a project, activate VCS + tests + status bar
    treeProvider.onProjectLoaded((overview) => {
        setDisconnectedByUser(false);
        publish(CONTEXT_KEYS.connected, true);
        setupMonitor.setProjectOpen(true, overview.Path);
        setConnected(overview.Name);
        scmProvider.startMonitoring();
        testProvider.setProject(projectKey(overview));
        testProvider.discoverTests();
        // Connect SignalR for real-time job notifications
        getSignalRClient().connect();
        // Set project path for copilot history filtering
        copilotProvider.setProjectPath(overview.Path);
        copilotProvider.setConnected(true);
        // Also runs after every saved block: must not take the front from the editor
        updateProjectDashboard(overview);
        // Write .vscode/mcp.json for the AI assistants that read it. The GitHub Copilot agent of VS Code
        // received none of its tools (VS Code 1.151.1): it uses the language model tools instead.
        ensureMcpConfig().catch(error => logError('MCP configuration not updated', error));
        // Preload SCL/STL blocks in background (non-blocking)
        blockEditor.setProject(projectKey(overview));
        blockEditor.preloadBlocks(overview);
    });

    // First-run path: watches the installation, connects by itself once T-IA Connect is up and a key is stored
    const setupMonitor = new SetupMonitor({
        connectSilently: () => connect(treeProvider, scmProvider, testProvider, { silent: true }),
        connectionLost: () => {
            markDisconnected(treeProvider, scmProvider, false);
            setDisconnected();
        },
        projectOpened: () => treeProvider.refresh(),
        projectClosed: () => showNoProject(treeProvider, scmProvider),
    });
    context.subscriptions.push(
        setupMonitor,
        // Only opens a web page, so it stays available in a restricted workspace.
        registerWorkspaceCommand('tiaConnect.getTiaConnect', () => openTiaConnectPage(), { allowUntrusted: true }),
        registerWorkspaceCommand('tiaConnect.showGuide', () => vscode.commands.executeCommand(
            'workbench.action.openWalkthrough', 'FEELAUTOM.tia-connect-vscode#tiaConnect.start', false,
        ), { allowUntrusted: true }),
    );

    // Register commands
    registerProjectCommands(context, treeProvider, scmProvider, testProvider, copilotProvider, setupMonitor);
    registerBlockCommands(context, blockEditor);
    registerPipelineCommands(context);
    registerExportImportCommands(context);
    registerOrphanCleanupCommands(context);
    registerHwConfigCommands(context);
    registerWorkspaceCommands(context);
    registerDiagnosticCommands(context);

    // Dashboard command (click on project name in tree)
    context.subscriptions.push(
        registerWorkspaceCommand('tiaConnect.showDashboard', () => {
            const overview = treeProvider.getProjectOverview();
            if (overview) { showProjectDashboard(overview); }
        }),
    );

    // Language features (SCL/STL: completion, symbols, go-to-def, hover)
    registerLanguageProviders(context);

    // Tools offered to GitHub Copilot (VS Code 1.96+)
    registerLanguageModelTools(context);

    // Output channel
    context.subscriptions.push(getOutputChannel());

    // Last, so that a connection made at once finds every command and view registered
    if (vscode.workspace.isTrusted) { void detectServer(); }
    setupMonitor.start();
    context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => setupMonitor.start()));

    log('T-IA Connect for VS Code activated.');
}

/**
 * Shows the Copilot panel on the right the first time, without taking the focus; VS Code then remembers whether the
 * user keeps it open, closes it or moves it. Before VS Code 1.106 an extension has no place there: the panel is listed in
 * the Explorer, which must not be brought to the front.
 */
function openCopilotOnce(context: vscode.ExtensionContext): void {
    const [major, minor] = vscode.version.split('.').map(Number);
    if (major === 1 && minor < 106) { return; }
    if (context.globalState.get(COPILOT_SHOWN_KEY)) { return; }
    vscode.commands.executeCommand('tiaCopilotChat.focus', { preserveFocus: true })
        .then(() => context.globalState.update(COPILOT_SHOWN_KEY, true))
        .then(undefined, error => logError('Copilot panel not opened', error));
}

export async function deactivate(): Promise<void> {
    await trackTelemetry('VSCode_ExtensionDeactivated', { success: true, mode: 'REST' });
    disposeSignalR();
    blockEditor?.dispose();
    scmProvider?.dispose();
    testProvider?.dispose();
    disposeDiagnostics();
    disposeStatusBar();
}
