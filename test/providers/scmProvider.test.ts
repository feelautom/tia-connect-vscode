import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getLicenseFeatures: vi.fn(),
    vcsGetStatus: vi.fn(),
    vcsCommit: vi.fn(),
    vcsGetLog: vi.fn(),
    vcsGetDiff: vi.fn(),
    vcsListBranches: vi.fn(),
    vcsCreateBranch: vi.fn(),
    vcsCheckoutBranch: vi.fn(),
    vcsDeleteBranch: vi.fn(),
    vcsMerge: vi.fn(),
    vcsPush: vi.fn(),
    vcsPull: vi.fn(),
    vcsInit: vi.fn(),
    vcsListRemotes: vi.fn(),
    vcsAddRemote: vi.fn(),
    vcsRemoveRemote: vi.fn(),
    vcsExportPreview: vi.fn(),
    pollJob: vi.fn(),
}));

vi.mock('../../src/api/project', () => ({ getLicenseFeatures: mocks.getLicenseFeatures }));
vi.mock('../../src/api/sourceControl', () => ({
    vcsGetStatus: mocks.vcsGetStatus,
    vcsCommit: mocks.vcsCommit,
    vcsGetLog: mocks.vcsGetLog,
    vcsGetDiff: mocks.vcsGetDiff,
    vcsListBranches: mocks.vcsListBranches,
    vcsCreateBranch: mocks.vcsCreateBranch,
    vcsCheckoutBranch: mocks.vcsCheckoutBranch,
    vcsDeleteBranch: mocks.vcsDeleteBranch,
    vcsMerge: mocks.vcsMerge,
    vcsPush: mocks.vcsPush,
    vcsPull: mocks.vcsPull,
    vcsInit: mocks.vcsInit,
    vcsListRemotes: mocks.vcsListRemotes,
    vcsAddRemote: mocks.vcsAddRemote,
    vcsRemoveRemote: mocks.vcsRemoveRemote,
    vcsExportPreview: mocks.vcsExportPreview,
}));
vi.mock('../../src/api/jobs', () => ({
    pollJob: mocks.pollJob,
    isJobPollingCancellationError: (error: unknown) => error instanceof Error && error.name === 'JobPollingCancelledError',
}));
vi.mock('../../src/views/outputChannel', () => ({ debug: vi.fn(), log: vi.fn(), logError: vi.fn() }));

import { TiaApiError } from '../../src/api/errors';
import { TiaSourceControl } from '../../src/providers/scmProvider';
import { VcsTreeProvider } from '../../src/providers/vcsTreeProvider';

const initializedStatus = {
    IsInitialized: true,
    ChangedFilesCount: 1,
    Changes: [{
        FilePath: 'PLC_1/Program blocks/DB Café.xml',
        Status: 'Deleted',
        Domain: 'Blocks',
        DeviceName: 'PLC_1',
        ItemName: 'DB Café',
    }],
    LastCommitSha: '1234567890',
    LastCommitMessage: 'Initial',
};

function extensionContext(): any {
    return { subscriptions: [] };
}

async function settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

describe('TiaSourceControl', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        (vscode.commands as any).reset();
        (vscode.scm as any).reset();
        (vscode.workspace as any).isTrusted = true;
        mocks.getLicenseFeatures.mockResolvedValue({ Features: [{ Key: 'hasVcs', Enabled: true }] });
        mocks.vcsGetStatus.mockResolvedValue(initializedStatus);
        mocks.vcsListBranches.mockResolvedValue([{ Name: 'travail', IsCurrentBranch: true }, { Name: 'master', IsCurrentBranch: false }]);
        mocks.vcsListRemotes.mockResolvedValue([{ Name: 'origin', Url: 'https://example.invalid/repo.git' }]);
        mocks.vcsCommit.mockResolvedValue('job-commit');
        mocks.vcsExportPreview.mockResolvedValue('job-export');
        mocks.pollJob.mockResolvedValue({ Status: 'Completed', Message: '' });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('uses the native SCM model and maps Deleted changes as removed resources', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());

        provider.startMonitoring(30_000);
        await settle();

        const scm = (vscode.scm as any).created[0];
        expect(scm.inputBox.enabled).toBe(true);
        expect(scm.count).toBe(1);
        expect(scm.createResourceGroup).toBeDefined();
        const group = (provider as any).changesGroup;
        expect(group.resourceStates[0].resourceUri.path).toContain('DB Café.xml');
        expect(group.resourceStates[0].decorations.strikeThrough).toBe(true);
        expect(group.resourceStates[0].decorations.iconPath.id).toBe('diff-removed');
    });

    describe('list of the T-IA Connect panel', () => {
        const lines = (tree: VcsTreeProvider) => tree.getChildren().map(item => [item.label, (item.command as any)?.command]);

        it('shows the state of the native view, opens the same comparison, and asks T-IA Connect nothing more', async () => {
            const provider = new TiaSourceControl();
            const tree = new VcsTreeProvider(provider);
            const redrawn = vi.fn();
            tree.onDidChangeTreeData(redrawn);
            provider.startMonitoring();
            await vi.advanceTimersByTimeAsync(0);

            expect(lines(tree)).toEqual([
                ['1234567', 'tiaConnect.vcsLog'],
                ['Export Preview (detect changes)', 'tiaConnect.vcsExportPreview'],
                ['DB Café', 'tiaConnect.vcsDiffFile'],
            ]);
            expect((tree.getChildren()[2].command as any).arguments).toEqual([initializedStatus.Changes[0]]);
            expect(mocks.vcsGetStatus).toHaveBeenCalledOnce();

            // The periodic reading finds the same state: the list is not drawn again.
            redrawn.mockClear();
            await vi.advanceTimersByTimeAsync(30_000);
            expect(mocks.vcsGetStatus).toHaveBeenCalledTimes(2);
            expect(redrawn).not.toHaveBeenCalled();
            expect(mocks.vcsExportPreview).not.toHaveBeenCalled();
            provider.dispose();
        });

        it('shows once the name of a file at the root of the repository', async () => {
            const change = (ItemName: string | null, Domain: string) => ({ ...initializedStatus.Changes[0], FilePath: 'README.md', ItemName, Domain });
            mocks.vcsGetStatus.mockResolvedValueOnce({ ...initializedStatus, Changes: [change(null, 'README.md'), change('Main', 'blocks')] });
            const provider = new TiaSourceControl();
            const tree = new VcsTreeProvider(provider);
            provider.startMonitoring();
            await vi.advanceTimersByTimeAsync(0);
            expect(tree.getChildren().slice(2).map(item => [item.label, item.description])).toEqual([['README.md', undefined], ['Main', 'blocks']]);
            provider.dispose();
        });

        it('offers to initialize a project without repository, and says why T-IA Connect refuses one', async () => {
            mocks.vcsGetStatus.mockResolvedValueOnce({ IsInitialized: false, ChangedFilesCount: 0, Changes: [] });
            const provider = new TiaSourceControl();
            const tree = new VcsTreeProvider(provider);
            provider.startMonitoring();
            await vi.advanceTimersByTimeAsync(0);
            expect(lines(tree)).toEqual([['Start tracking versions', 'tiaConnect.vcsInit']]);

            mocks.vcsGetStatus.mockRejectedValueOnce(new TiaApiError('Folder owned by another account', 'rejected'));
            await provider.refresh();
            expect(lines(tree)).toEqual([['Folder owned by another account', 'tiaConnect.vcsRefresh']]);

            provider.stopMonitoring();
            expect(lines(tree)).toEqual([['Connect to T-IA Connect to use Source Control.', undefined]]);
            provider.dispose();
        });
    });

    it('requires the exact hasVcs feature before calling VCS APIs', async () => {
        mocks.getLicenseFeatures.mockResolvedValue({ Features: [{ Key: 'HasVcs', Enabled: true }] });
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());

        provider.startMonitoring();
        await settle();

        expect(mocks.vcsGetStatus).not.toHaveBeenCalled();
        expect(mocks.vcsExportPreview).not.toHaveBeenCalled();
        const hasVcsContext = (vscode.commands as any).executed.find(
            (entry: any) => entry.command === 'setContext' && entry.args[0] === 'tiaConnect.hasVcs',
        );
        expect(hasVcsContext?.args[1]).toBe(false);
    });

    it('names the current branch in the status bar, not the last commit', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring(30_000);
        await vi.advanceTimersByTimeAsync(0);

        expect((vscode.scm as any).created[0].statusBarCommands[0].title).toBe('$(git-branch) travail');
        provider.stopMonitoring();
    });

    it('shows why T-IA Connect refuses the repository instead of asking to open a project', async () => {
        const reason = 'This repository folder belongs to another Windows account.';
        mocks.vcsGetStatus.mockRejectedValue(new TiaApiError(reason, 'rejected', 409, { reasonCode: 'vcs_repository_owned_by_another_account' }));
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring(30_000);
        await vi.advanceTimersByTimeAsync(0);

        const scm = (vscode.scm as any).created[0];
        expect(scm.inputBox.placeholder).toBe(reason);
        expect(scm.inputBox.enabled).toBe(false);
        expect(scm.statusBarCommands[0].tooltip).toBe(reason);
        provider.stopMonitoring();
    });

    it('stops refresh and auto-export timers when monitoring stops', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring(100);
        await settle();
        mocks.vcsGetStatus.mockClear();

        provider.stopMonitoring();
        await vi.advanceTimersByTimeAsync(1_000);

        expect(mocks.vcsGetStatus).not.toHaveBeenCalled();
        expect(mocks.vcsExportPreview).not.toHaveBeenCalled();
    });

    it('never exports the project periodically', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring();
        await settle();
        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(mocks.vcsGetStatus.mock.calls.length).toBeGreaterThan(5);
        expect(mocks.vcsExportPreview).not.toHaveBeenCalled();
        provider.stopMonitoring();
    });

    it('shares one export between close saves, and none after a disconnection', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring();
        await settle();
        provider.scheduleExport();
        provider.scheduleExport();
        await vi.advanceTimersByTimeAsync(6_000);
        expect(mocks.vcsExportPreview).toHaveBeenCalledTimes(1);

        provider.scheduleExport();
        provider.stopMonitoring();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(mocks.vcsExportPreview).toHaveBeenCalledTimes(1);
    });

    it.each([[undefined, 0], ['Delete Branch', 1]])('deletes a branch only after the user agreed (answer: %s)', async (answer, deletions) => {
        mocks.vcsListBranches.mockResolvedValue([{ Name: 'old', IsCurrentBranch: false, IsRemote: false }]);
        const ask = vi.spyOn(vscode.window as any, 'showWarningMessage').mockResolvedValue(answer);
        vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) =>
            items.find((i: any) => ['old', 'Delete Branch'].includes(i.label ?? i)));
        const scm = new TiaSourceControl();
        scm.activate(extensionContext());
        scm.startMonitoring();
        await settle();
        await (vscode.commands as any).executeCommand('tiaConnect.vcsBranch');
        expect(ask.mock.calls[0][0]).toContain('old');
        expect(mocks.vcsDeleteBranch).toHaveBeenCalledTimes(deletions);
        scm.dispose();
    });

    it('preserves the exact commit message sent to the backend', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring();
        await settle();
        const message = '  Réglage I\u0307stanbul  ';
        (vscode.scm as any).created[0].inputBox.value = message;

        await (vscode.commands as any).executeCommand('tiaConnect.vcsCommit');

        expect(mocks.vcsCommit).toHaveBeenCalledWith(message);
        expect((vscode.scm as any).created[0].inputBox.value).toBe('');
    });

    it('keeps the typed message when the commit fails', async () => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring();
        await settle();
        (vscode.scm as any).created[0].inputBox.value = 'Long message';
        mocks.pollJob.mockResolvedValue({ Status: 'Failed', Message: 'Nothing to commit' });

        await (vscode.commands as any).executeCommand('tiaConnect.vcsCommit');

        expect((vscode.scm as any).created[0].inputBox.value).toBe('Long message');
    });

    // Only a commit that succeeded empties the box; a text typed before must survive everything else.
    it.each([
        ['T-IA Connect goes away', (provider: TiaSourceControl) => { provider.stopMonitoring(); }],
        ['the project is closed', () => { mocks.vcsGetStatus.mockRejectedValue(new TiaApiError('No project is open.', 'noProject')); }],
        ['T-IA Connect refuses the repository', () => { mocks.vcsGetStatus.mockRejectedValue(new TiaApiError('Folder owned by another account', 'rejected')); }],
        ['the repository is gone', () => { mocks.vcsGetStatus.mockResolvedValue({ IsInitialized: false }); }],
        ['the licence no longer includes it', (provider: TiaSourceControl) => {
            mocks.getLicenseFeatures.mockResolvedValue({ Features: [] });
            provider.startMonitoring(30_000);
        }],
    ])('keeps the typed message when %s', async (_case, happens) => {
        const provider = new TiaSourceControl();
        provider.activate(extensionContext());
        provider.startMonitoring(30_000);
        await settle();
        const box = (vscode.scm as any).created[0].inputBox;
        box.value = 'Long message';

        happens(provider);
        await vi.advanceTimersByTimeAsync(30_000);

        expect(box.enabled).toBe(false);
        expect(box.value).toBe('Long message');
    });
});
