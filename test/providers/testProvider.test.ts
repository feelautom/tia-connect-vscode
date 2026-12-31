import * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    listTests: vi.fn(),
    getTest: vi.fn(),
    runTest: vi.fn(),
    pollJob: vi.fn(),
    getLicenseFeatures: vi.fn(),
    getPlcSimStatus: vi.fn(),
    getApiKey: vi.fn(),
}));

vi.mock('../../src/utils/config', () => ({ getApiKey: mocks.getApiKey }));

vi.mock('../../src/api/testHarness', () => ({
    listTests: mocks.listTests,
    getTest: mocks.getTest,
    runTest: mocks.runTest,
}));
vi.mock('../../src/api/project', () => ({
    getLicenseFeatures: mocks.getLicenseFeatures,
    getPlcSimStatus: mocks.getPlcSimStatus,
}));
vi.mock('../../src/api/jobs', () => ({
    pollJob: mocks.pollJob,
    isJobPollingCancellationError: (error: unknown) => error instanceof Error && error.name === 'JobPollingCancelledError',
}));
vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn() }));

import { TiaApiError } from '../../src/api/errors';
import { createPlcTestItemId, TiaTestProvider } from '../../src/providers/testProvider';
import { TestTreeProvider } from '../../src/providers/testTreeProvider';

function controller(): any {
    return (vscode.tests as any).createdControllers[0];
}

function items(collection: any): any[] {
    return [...collection.entries()].map(([, item]) => item);
}

function token(cancelled = false): any {
    return { isCancellationRequested: cancelled, onCancellationRequested: () => ({ dispose: () => {} }) };
}

async function discover(names = ['Motor test']): Promise<TiaTestProvider> {
    mocks.listTests.mockResolvedValue(names);
    const provider = new TiaTestProvider();
    await provider.discoverTests();
    return provider;
}

async function run(request: any, cancellationToken = token()): Promise<any> {
    await controller().profiles[0].handler(request, cancellationToken);
    return controller().runs.at(-1);
}

describe('TiaTestProvider', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (vscode.tests as any).reset();
        (vscode.workspace as any).isTrusted = true;
        mocks.getApiKey.mockReturnValue('test-key');
        mocks.getLicenseFeatures.mockResolvedValue({
            Features: [{ Key: 'hasTestHarness', Enabled: true }],
        });
        mocks.getPlcSimStatus.mockResolvedValue({ ApiAvailable: true });
        mocks.getTest.mockImplementation(async (name: string) => ({
            Name: name,
            Steps: [{ Description: 'Write input' }, { Description: 'Check output' }],
        }));
        mocks.runTest.mockResolvedValue('job-1');
        mocks.pollJob.mockResolvedValue({
            Status: 'Completed',
            Result: {
                Results: [{
                    TestName: 'Motor test',
                    Description: '',
                    Passed: true,
                    Steps: [
                        { StepIndex: 0, Description: 'Write input', Passed: true, Assertions: [] },
                        { StepIndex: 1, Description: 'Check output', Passed: true, Assertions: [] },
                    ],
                    StartedAt: '',
                    CompletedAt: '',
                    DurationMs: 42,
                }],
            },
        });
    });

    it('preserves exact test names while creating deterministic encoded item IDs', async () => {
        const names = ['Motor: Start', 'mOtOr é', 'I\u0307stanbul'];
        await discover(names);

        expect(items(controller().items).map(item => item.label)).toEqual(names);
        expect(items(controller().items).map(item => item.id)).toEqual(names.map(createPlcTestItemId));
    });

    describe('list of the T-IA Connect panel', () => {
        async function panel(provider: TiaTestProvider): Promise<{ tree: TestTreeProvider; command: (name: string, item?: any) => Promise<unknown> }> {
            (vscode.commands as any).reset();
            const tree = new TestTreeProvider(provider);
            tree.activate({ subscriptions: [] } as any);
            provider.activate({ subscriptions: [] } as any);
            return { tree, command: async (name, item) => vscode.commands.executeCommand(name, item) };
        }

        it('lists the items of the native view and shows there the result of a test it runs', async () => {
            const provider = await discover();
            const { tree, command } = await panel(provider);
            const page = vi.spyOn(vscode.window, 'createWebviewPanel');
            const [item] = await tree.getChildren();
            expect(item).toBe(items(controller().items)[0]);
            expect(tree.getTreeItem(item).contextValue).toBe('plcTest');

            await command('tiaConnect.testRunSingle', item);

            expect(controller().runs).toHaveLength(1);
            expect(controller().runs[0].events.some((event: any) => event.state === 'passed' && event.item === item)).toBe(true);
            expect(mocks.runTest).toHaveBeenCalledOnce();
            const shown = tree.getTreeItem(item);
            expect([(shown.iconPath as any).id, shown.description, shown.contextValue]).toEqual(['pass', '42 ms', 'plcTestWithResult']);
            expect((await tree.getChildren(item)).map(step => (tree.getTreeItem(step).iconPath as any).id)).toEqual(['pass', 'pass']);
            expect(page).toHaveBeenCalledOnce();
        });

        it('invites to ask T-IA Copilot when the project holds no test, and a click opens the chat', async () => {
            const { tree } = await panel(await discover([]));
            const [line] = await tree.getChildren();
            const shown = tree.getTreeItem(line);
            expect([shown.label, shown.command?.command]).toEqual(['No test. Ask T-IA Copilot.', 'tiaCopilotChat.focus']);
        });

        it('shows a test run from the native view, with the reason of its failure, without opening a page', async () => {
            const provider = await discover();
            const { tree } = await panel(provider);
            const page = vi.spyOn(vscode.window, 'createWebviewPanel').mockClear();
            mocks.pollJob.mockResolvedValue({ Status: 'Failed', Error: 'PLCSIM stopped' });

            await run(new (vscode as any).TestRunRequest());

            const [item] = await tree.getChildren();
            expect((tree.getTreeItem(item).iconPath as any).id).toBe('warning');
            expect(tree.getTreeItem(item).tooltip).toBe('PLCSIM stopped');
            expect(page).not.toHaveBeenCalled();
        });

        it('runs the PLC tests only, and forgets the outcomes of another project', async () => {
            const provider = await discover(['A', 'B']);
            provider.setProject('one');
            const { tree, command } = await panel(provider);

            await command('tiaConnect.testRunAll');

            expect(mocks.runTest.mock.calls.map(([name]) => name)).toEqual(['A', 'B']);
            expect((vscode.commands as any).executed.map((entry: any) => entry.command)).not.toContain('testing.runAll');
            provider.setProject('one');
            expect((tree.getTreeItem((await tree.getChildren())[0]).iconPath as any).id).toBe('pass');
            provider.setProject('two');
            expect((tree.getTreeItem((await tree.getChildren())[0]).iconPath as any).id).toBe('circle-outline');
        });

        it('runs one test at a time, whichever list asks', async () => {
            const { command, tree } = await panel(await discover(['A', 'B']));
            const [first, second] = await tree.getChildren();
            let finish: (value: any) => void = () => {};
            mocks.pollJob.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));

            const runs = [command('tiaConnect.testRunSingle', first), run(new (vscode as any).TestRunRequest([second]))];
            await vi.waitFor(() => expect(mocks.pollJob).toHaveBeenCalled());
            await new Promise(resolve => setTimeout(resolve));
            expect(mocks.runTest.mock.calls).toEqual([['A']]);

            finish({ Status: 'Failed', Error: 'stopped' });
            await Promise.all(runs);
            expect(mocks.runTest.mock.calls).toEqual([['A'], ['B']]);
        });

        it('starts nothing before T-IA Connect has finished a test stopped by the user', async () => {
            const { command, tree } = await panel(await discover(['A', 'B']));
            const [first, second] = await tree.getChildren();
            let finish: (value: any) => void = () => {};
            mocks.pollJob
                .mockRejectedValueOnce(Object.assign(new Error('stopped'), { name: 'JobPollingCancelledError' }))
                .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));

            await command('tiaConnect.testRunSingle', first);
            expect((tree.getTreeItem(first).iconPath as any).id).toBe('circle-outline');
            const next = command('tiaConnect.testRunSingle', second);
            await new Promise(resolve => setTimeout(resolve));
            expect(mocks.runTest.mock.calls).toEqual([['A']]);

            finish({ Status: 'Completed' });
            await next;
            expect(mocks.runTest.mock.calls).toEqual([['A'], ['B']]);
        });

        it('gives nothing to the project opened during a run, and starts no other test in it', async () => {
            const provider = await discover(['A', 'B']);
            provider.setProject('one');
            const { command, tree } = await panel(provider);
            mocks.pollJob.mockImplementationOnce(async () => {
                provider.setProject('two');
                return { Status: 'Failed', Error: 'stopped' };
            });

            await command('tiaConnect.testRunAll');

            expect(mocks.runTest.mock.calls).toEqual([['A']]);
            for (const item of await tree.getChildren()) { expect(provider.outcomeOf(item)).toBeUndefined(); }
        });

        it('starts no test when another project opens while its steps are read', async () => {
            const provider = await discover(['A', 'B']);
            provider.setProject('one');
            const { command } = await panel(provider);
            mocks.getTest.mockImplementationOnce(async (name: string) => {
                provider.setProject('two');
                return { Name: name, Steps: [] };
            });

            await command('tiaConnect.testRunAll');

            expect(mocks.runTest).not.toHaveBeenCalled();
        });

        it('says why nothing is listed', async () => {
            mocks.getPlcSimStatus.mockResolvedValue({ ApiAvailable: false });
            const { tree } = await panel(await discover());
            const [line] = await tree.getChildren();
            expect(tree.getTreeItem(line).label).toContain('PLCSim Advanced');
            expect(tree.getTreeItem(line).contextValue).toBeUndefined();
            expect(await tree.getChildren(line)).toEqual([]);
        });
    });

    it('connects the native Test Explorer refresh action to backend discovery', async () => {
        await discover();
        mocks.listTests.mockClear();

        await controller().refreshHandler();

        expect(mocks.listTests).toHaveBeenCalledOnce();
    });

    it('asks to connect first, without an error, when T-IA Connect is not reachable', async () => {
        mocks.getLicenseFeatures.mockRejectedValue(new TiaApiError('Server unreachable', 'unreachable'));
        await discover();

        const [status] = items(controller().items);
        expect(status.id).toBe('plc-status:not-connected');
        expect(status.label).toContain('Connect to T-IA Connect');
        expect(status.error).toBeUndefined();
    });

    it('asks to connect first, without any call, when T-IA Connect runs but no key was entered yet', async () => {
        mocks.getApiKey.mockReturnValue('');
        await discover();

        const [status] = items(controller().items);
        expect(status.id).toBe('plc-status:not-connected');
        expect(status.error).toBeUndefined();
        expect(mocks.getLicenseFeatures).not.toHaveBeenCalled();
    });

    it('shows the reason given by T-IA Connect when it refuses the key', async () => {
        mocks.getLicenseFeatures.mockRejectedValue(new TiaApiError('API key refused by the product', 'unauthorized'));
        await discover();

        const [status] = items(controller().items);
        expect(status.error).toContain('API key refused by the product');
    });

    it('shows a native non-runnable status item when the license blocks Test Harness', async () => {
        mocks.getLicenseFeatures.mockResolvedValue({ Features: [] });
        await discover();

        const [status] = items(controller().items);
        expect(status.id).toBe('plc-status:license-required');
        expect(status.error).toContain('not included');
        expect(mocks.listTests).not.toHaveBeenCalled();
    });

    it('does not call industrial APIs when the workspace is in Restricted Mode', async () => {
        (vscode.workspace as any).isTrusted = false;
        await discover();

        const [status] = items(controller().items);
        expect(status.id).toBe('plc-status:workspace-untrusted');
        expect(mocks.getLicenseFeatures).not.toHaveBeenCalled();
        expect(mocks.getPlcSimStatus).not.toHaveBeenCalled();
        expect(mocks.listTests).not.toHaveBeenCalled();
    });

    it('shows PLCSim unavailability without attempting test discovery', async () => {
        mocks.getPlcSimStatus.mockResolvedValue({ ApiAvailable: false });
        await discover();

        const [status] = items(controller().items);
        expect(status.id).toBe('plc-status:plcsim-required');
        expect(mocks.listTests).not.toHaveBeenCalled();
    });

    it('runs a selected step as its exact parent backend test and maps step results', async () => {
        await discover(['Motor: Start']);
        const [parent] = items(controller().items);
        await controller().resolveHandler(parent);
        const [, selectedStep] = items(parent.children);

        const testRun = await run(new vscode.TestRunRequest([selectedStep]));

        expect(mocks.runTest).toHaveBeenCalledWith('Motor: Start');
        expect(mocks.pollJob.mock.calls[0][4]).toEqual(expect.objectContaining({ isCancellationRequested: false }));
        expect(testRun.events).toEqual(expect.arrayContaining([
            expect.objectContaining({ state: 'passed', item: parent, duration: 42 }),
            expect.objectContaining({ state: 'passed', item: selectedStep }),
        ]));
    });

    it('excludes the complete backend test when one of its steps is excluded', async () => {
        await discover();
        const [parent] = items(controller().items);
        await controller().resolveHandler(parent);
        const [excludedStep] = items(parent.children);

        await run(new vscode.TestRunRequest([parent], [excludedStep]));

        expect(mocks.runTest).not.toHaveBeenCalled();
    });

    it('maps failed assertions to the parent and native step result', async () => {
        mocks.pollJob.mockResolvedValue({
            Status: 'Completed',
            Result: {
                Results: [{
                    Passed: false,
                    Error: 'Sequence failed',
                    DurationMs: 15,
                    Steps: [{
                        StepIndex: 0,
                        Passed: false,
                        Assertions: [{
                            TagName: 'DB1.Speed',
                            Passed: false,
                            Message: 'Outside tolerance',
                            ExpectedValue: 100,
                            ActualValue: 80,
                        }],
                    }],
                }],
            },
        });
        await discover();
        const [parent] = items(controller().items);

        const testRun = await run(new vscode.TestRunRequest([parent]));
        const failures = testRun.events.filter((event: any) => event.state === 'failed');

        expect(failures).toHaveLength(2);
        expect(JSON.stringify(failures)).toContain('DB1.Speed');
        expect(JSON.stringify(failures)).toContain('Expected: 100');
    });

    it('marks the active and queued tests skipped when polling is cancelled', async () => {
        const cancellation = token(false);
        const error = new Error('cancelled');
        error.name = 'JobPollingCancelledError';
        mocks.pollJob.mockImplementation(async () => {
            cancellation.isCancellationRequested = true;
            throw error;
        });
        await discover(['First', 'Second']);
        const [first, second] = items(controller().items);

        const testRun = await run(new vscode.TestRunRequest([first, second]), cancellation);

        expect(mocks.runTest).toHaveBeenCalledTimes(1);
        expect(testRun.events).toEqual(expect.arrayContaining([
            expect.objectContaining({ state: 'skipped', item: first }),
            expect.objectContaining({ state: 'skipped', item: second }),
        ]));
    });
});
