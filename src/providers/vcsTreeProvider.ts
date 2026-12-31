import * as vscode from 'vscode';
import { l10n } from 'vscode';
import { VcsFileChange } from '../api/types';
import { TiaSourceControl, vcsStatusIcon } from './scmProvider';

/**
 * Source Control list of the T-IA Connect panel. It only draws the state held by TiaSourceControl, which also feeds the
 * Source Control view of VS Code: both always show the same thing, and this list never calls T-IA Connect itself.
 */
export class VcsTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
    readonly onDidChangeTreeData: vscode.Event<void>;
    private readonly view: vscode.TreeView<vscode.TreeItem>;

    constructor(private readonly source: TiaSourceControl) {
        this.onDidChangeTreeData = source.onDidChangeState;
        this.view = vscode.window.createTreeView('tiaVcsExplorer', { treeDataProvider: this });
    }

    getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
        return element;
    }

    /** One line saying what to do while there is no repository to show; otherwise the last commit, the preview and the changes. */
    getChildren(element?: vscode.TreeItem): vscode.TreeItem[] {
        if (element) { return []; }
        const state = this.source.state;
        if (state.kind === 'guidance') {
            return [line(state.message, state.icon, state.command)];
        }

        const items: vscode.TreeItem[] = [];
        if (state.lastCommitSha) {
            const commit = line(state.lastCommitSha.substring(0, 7), 'git-commit', 'tiaConnect.vcsLog');
            commit.description = [state.branch, state.lastCommitMessage].filter(Boolean).join(' · ');
            items.push(commit);
        }
        items.push(line(l10n.t('Export Preview (detect changes)'), 'eye', 'tiaConnect.vcsExportPreview'));
        return [...items, ...state.changes.map(changeLine)];
    }

    dispose(): void {
        this.view.dispose();
    }
}

function line(label: string, icon: string, command?: string): vscode.TreeItem {
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon(icon);
    item.tooltip = label;
    if (command) { item.command = { command, title: label }; }
    return item;
}

/**
 * One changed file; a click opens the same comparison as in the Source Control view of VS Code.
 * T-IA Connect gives a file at the root of the repository its own name as domain and no item name: it is shown once.
 */
function changeLine(change: VcsFileChange): vscode.TreeItem {
    const name = change.ItemName || change.FilePath;
    const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
    if (change.Domain !== name) { item.description = change.Domain; }
    item.tooltip = change.FilePath;
    item.iconPath = vcsStatusIcon(change.Status);
    item.command = { command: 'tiaConnect.vcsDiffFile', title: l10n.t('Show Changes'), arguments: [change] };
    return item;
}
