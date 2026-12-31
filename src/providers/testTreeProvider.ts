import * as vscode from 'vscode';
import { l10n } from 'vscode';
import { registerWorkspaceCommand } from '../security/workspaceTrust';
import { openTestResultPage } from '../views/testResultPage';
import { NO_TESTS_ID, PlcTestState, TiaTestProvider } from './testProvider';

const ICONS: Record<PlcTestState, [icon: string, color?: string]> = {
    running: ['sync~spin'],
    passed: ['pass', 'testing.iconPassed'],
    failed: ['error', 'testing.iconFailed'],
    errored: ['warning', 'testing.iconErrored'],
};

/**
 * PLC Tests list of the T-IA Connect panel. Its lines are the very items of the Test view of VS Code, and a test is run
 * by the same code: a test started from either place shows its result in both, and waits for the one already running.
 */
export class TestTreeProvider implements vscode.TreeDataProvider<vscode.TestItem>, vscode.Disposable {
    readonly onDidChangeTreeData: vscode.Event<void>;
    private readonly view: vscode.TreeView<vscode.TestItem>;

    constructor(private readonly tests: TiaTestProvider) {
        this.onDidChangeTreeData = tests.onDidChange;
        this.view = vscode.window.createTreeView('tiaTestExplorer', { treeDataProvider: this, showCollapseAll: true });
    }

    /** Registers the two commands offered on a test of the list. */
    activate(context: vscode.ExtensionContext): void {
        context.subscriptions.push(
            registerWorkspaceCommand('tiaConnect.testRunSingle', (item: vscode.TestItem) => this.runOne(item)),
            registerWorkspaceCommand('tiaConnect.testShowResult', (item: vscode.TestItem) => this.showResult(item)),
        );
    }

    getTreeItem(element: vscode.TestItem): vscode.TreeItem {
        const item = new vscode.TreeItem(
            element.label,
            element.canResolveChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
        );
        item.id = element.id;
        const kind = this.tests.kindOf(element);
        const outcome = this.tests.outcomeOf(element);
        item.tooltip = outcome?.detail || element.label;
        if (kind === 'status') {
            item.iconPath = new vscode.ThemeIcon(element.error ? 'warning' : 'info');
            if (element.id === NO_TESTS_ID) {
                // The line says to ask T-IA Copilot, so a click on it opens the chat.
                item.command = { command: 'tiaCopilotChat.focus', title: element.label };
            }
            return item;
        }

        const [icon, color] = outcome ? ICONS[outcome.state] : ['circle-outline'];
        item.iconPath = new vscode.ThemeIcon(icon, color ? new vscode.ThemeColor(color) : undefined);
        if (kind === 'test') {
            const hasResult = this.tests.resultOf(element) !== undefined;
            item.contextValue = hasResult ? 'plcTestWithResult' : 'plcTest';
            item.description = outcome?.durationMs === undefined ? undefined : `${outcome.durationMs} ms`;
            if (hasResult) {
                item.command = { command: 'tiaConnect.testShowResult', title: l10n.t('Show Results'), arguments: [element] };
            }
        }
        return item;
    }

    /** Lists the tests, then the steps of a test, read from T-IA Connect the first time it is unfolded. */
    async getChildren(element?: vscode.TestItem): Promise<vscode.TestItem[]> {
        if (!element) { return this.tests.topLevelItems(); }
        return this.tests.stepsOf(element);
    }

    /** Runs one test, then opens its result: the user is looking at this test. */
    private async runOne(item: vscode.TestItem | undefined): Promise<void> {
        if (!item) { return; }
        await this.tests.runTests([item]);
        this.showResult(item);
    }

    private showResult(item: vscode.TestItem | undefined): void {
        const result = item && this.tests.resultOf(item);
        if (result) { openTestResultPage(result); }
    }

    dispose(): void {
        this.view.dispose();
    }
}
