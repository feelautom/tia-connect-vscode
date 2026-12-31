import * as vscode from 'vscode';
import { l10n } from 'vscode';
import { registerWorkspaceCommand, isWorkspaceTrusted } from '../security/workspaceTrust';
import { listTests, getTest, runTest } from '../api/testHarness';
import { getLicenseFeatures, getPlcSimStatus } from '../api/project';
import { isJobPollingCancellationError, pollJob } from '../api/jobs';
import { TestRunResult } from '../api/types';
import { errorMessage, isApiFailure } from '../api/errors';
import { getApiKey } from '../utils/config';
import { log, logError } from '../views/outputChannel';

type TestItemMetadata =
    | { kind: 'test'; testName: string }
    | { kind: 'step'; testName: string; parent: vscode.TestItem; stepIndex: number }
    | { kind: 'status' };

type Availability =
    | { ready: true }
    /** `expected` marks a normal state of the onboarding: shown as plain guidance, never as a red error. */
    | { ready: false; id: string; message: string; logMessage: string; expected?: boolean };

export type PlcTestState = 'running' | 'passed' | 'failed' | 'errored';

/** Last known outcome of a test or of a step, with the reason of a failure. */
export interface PlcTestOutcome { state: PlcTestState; durationMs?: number; detail?: string }

/** The part of a VS Code test run used here; see TiaTestProvider.record. */
type RecordedRun = Pick<vscode.TestRun, 'enqueued' | 'started' | 'skipped' | 'passed' | 'failed' | 'errored' | 'end'>;

const STATUS_PREFIX = 'plc-status:';
const NO_TESTS_STATUS = 'no-tests';
/** Identifier of the line shown when the project holds no test, which invites the user to ask T-IA Copilot for one. */
export const NO_TESTS_ID = STATUS_PREFIX + NO_TESTS_STATUS;

export function createPlcTestItemId(testName: string): string {
    return `plc-test:${encodeURIComponent(testName)}`;
}

export function createPlcTestStepItemId(testId: string, stepIndex: number): string {
    return `${testId}:step:${stepIndex}`;
}

/** Neutral state shown until VS Code is connected: guidance, never a red error. */
function notConnected(): Availability {
    return {
        ready: false,
        id: 'not-connected',
        message: l10n.t('Connect to T-IA Connect to see your PLC tests.'),
        logMessage: 'PLC tests are listed once T-IA Connect is connected.',
        expected: true,
    };
}

/**
 * Single owner of the PLC tests: it lists and runs them for the Test view of VS Code, and keeps their last outcome for
 * the list of the T-IA Connect panel, because VS Code does not let an extension read a result back.
 */
export class TiaTestProvider implements vscode.Disposable {
    private readonly controller: vscode.TestController;
    private readonly metadata = new WeakMap<vscode.TestItem, TestItemMetadata>();
    private readonly disposables: vscode.Disposable[] = [];
    private readonly outcomes = new Map<string, PlcTestOutcome>();
    private readonly results = new Map<string, TestRunResult>();
    private project: string | undefined;
    /** End of the last run asked for. Runs share one simulator and write in it, so each one waits for the previous. */
    private lastRun: Promise<void> = Promise.resolve();
    /**
     * End, in T-IA Connect, of a test no longer followed here: stopping a test, or giving up after the longest wait, ends
     * only the wait. Never rejects, and gives up by itself after the longest wait of a job.
     */
    private abandonedJob: Promise<unknown> = Promise.resolve();
    private readonly changed = new vscode.EventEmitter<void>();
    /** Fires when the tests or one of their outcomes changed. */
    readonly onDidChange = this.changed.event;

    constructor() {
        this.controller = vscode.tests.createTestController('tiaPlcTests', l10n.t('PLC Tests'));
        this.disposables.push(this.controller.createRunProfile(
            l10n.t('Run PLC Tests'),
            vscode.TestRunProfileKind.Run,
            (request, token) => this.runHandler(request, token),
            true,
        ));

        this.controller.resolveHandler = async (item) => {
            if (item) {
                await this.resolveTestChildren(item);
            } else {
                await this.discoverTests();
            }
        };
        this.controller.refreshHandler = () => this.discoverTests();
    }

    activate(context: vscode.ExtensionContext): void {
        context.subscriptions.push(
            registerWorkspaceCommand('tiaConnect.testRefresh', () => this.discoverTests()),
            registerWorkspaceCommand('tiaConnect.testRunAll', () => this.runAll()),
        );
    }

    /** Forgets the outcomes of another project: a test with the same name there says nothing about this one. */
    setProject(project: string): void {
        if (project === this.project) { return; }
        this.project = project;
        this.outcomes.clear();
        this.results.clear();
        this.changed.fire();
    }

    topLevelItems(): vscode.TestItem[] {
        const items: vscode.TestItem[] = [];
        this.controller.items.forEach(item => items.push(item));
        return items;
    }

    /** Steps of a test, read from T-IA Connect when they are not known yet. Empty for a step or a line of guidance. */
    async stepsOf(item: vscode.TestItem): Promise<vscode.TestItem[]> {
        if (item.children.size === 0) { await this.resolveTestChildren(item); }
        const steps: vscode.TestItem[] = [];
        item.children.forEach(step => steps.push(step));
        return steps;
    }

    kindOf(item: vscode.TestItem): TestItemMetadata['kind'] | undefined { return this.metadata.get(item)?.kind; }
    outcomeOf(item: vscode.TestItem): PlcTestOutcome | undefined { return this.outcomes.get(item.id); }
    resultOf(item: vscode.TestItem): TestRunResult | undefined { return this.results.get(item.id); }

    /** Runs these tests, or all of them, exactly as the Test view does. */
    async runTests(items?: vscode.TestItem[]): Promise<void> {
        await this.runHandler(new vscode.TestRunRequest(items));
    }

    /**
     * Forwards each event of a run to VS Code and remembers it, so both lists tell the same outcome. Once `isCurrent`
     * says that another project is open, nothing more is remembered: it may hold a test with the same name.
     */
    private record(run: vscode.TestRun, isCurrent: () => boolean): RecordedRun {
        const note = (item: vscode.TestItem, outcome?: PlcTestOutcome): void => {
            if (!isCurrent()) { return; }
            if (outcome) { this.outcomes.set(item.id, outcome); } else { this.outcomes.delete(item.id); }
            this.changed.fire();
        };
        const text = (message: vscode.TestMessage | readonly vscode.TestMessage[]): string =>
            [message].flat().map(({ message: value }: vscode.TestMessage) => typeof value === 'string' ? value : value.value).join('\n');
        return {
            enqueued: item => run.enqueued(item),
            started: item => { if (isCurrent()) { this.results.delete(item.id); } run.started(item); note(item, { state: 'running' }); },
            skipped: item => { run.skipped(item); note(item); },
            passed: (item, durationMs) => { run.passed(item, durationMs); note(item, { state: 'passed', durationMs }); },
            failed: (item, message, durationMs) => {
                run.failed(item, message, durationMs);
                note(item, { state: 'failed', durationMs, detail: text(message) });
            },
            errored: (item, message, durationMs) => {
                run.errored(item, message, durationMs);
                note(item, { state: 'errored', durationMs, detail: text(message) });
            },
            end: () => run.end(),
        };
    }

    /** Lists the tests again, or shows one line saying why they cannot be listed. Never throws. */
    async discoverTests(): Promise<void> {
        await this.listAll();
        this.changed.fire();
    }

    private async listAll(): Promise<void> {
        const availability = await this.checkAvailability();
        if (!availability.ready) {
            this.showStatus(availability.id, availability.message, !availability.expected);
            log(availability.logMessage);
            return;
        }

        try {
            const testNames = await listTests();
            this.controller.items.replace([]);

            if (testNames.length === 0) {
                this.showStatus(
                    NO_TESTS_STATUS,
                    l10n.t('No test. Ask T-IA Copilot.'),
                    false,
                );
                return;
            }

            for (const testName of testNames) {
                const item = this.controller.createTestItem(createPlcTestItemId(testName), testName);
                item.canResolveChildren = true;
                this.metadata.set(item, { kind: 'test', testName });
                this.controller.items.add(item);
            }

            log(`Discovered ${testNames.length} PLC test(s).`);
        } catch (error) {
            this.showStatus('discovery-error', l10n.t('PLC test discovery failed. See T-IA Connect output for details.'), true);
            logError('Test discovery failed', error);
        }
    }

    /**
     * Says whether tests can be listed. An unreachable T-IA Connect or a key not entered yet is the normal state of a
     * new user, so it asks to connect instead of reporting a licence problem, and nothing is sent without a key; a
     * refusal carries the reason given by T-IA Connect.
     */
    private async checkAvailability(): Promise<Availability> {
        if (!isWorkspaceTrusted()) {
            return {
                ready: false,
                id: 'workspace-untrusted',
                message: l10n.t('PLC tests are disabled in Restricted Mode. Trust this workspace to continue.'),
                logMessage: 'PLC tests unavailable: workspace is not trusted.',
            };
        }

        if (!getApiKey()) { return notConnected(); }

        try {
            const license = await getLicenseFeatures();
            const enabled = license.Features?.some(feature => feature.Key === 'hasTestHarness' && feature.Enabled) === true;
            if (!enabled) {
                return {
                    ready: false,
                    id: 'license-required',
                    message: l10n.t('PLC Test Harness is not included in the current license.'),
                    logMessage: 'Test Harness feature not available in current license.',
                };
            }
        } catch (error) {
            if (isApiFailure(error, 'unreachable')) { return notConnected(); }
            logError('Test Harness license check failed', error);
            return {
                ready: false,
                id: 'license-check-error',
                message: l10n.t('The PLC Test Harness license could not be verified: {0}', errorMessage(error)),
                logMessage: 'Test Harness license could not be verified.',
            };
        }

        try {
            const plcSim = await getPlcSimStatus();
            if (!plcSim.ApiAvailable) {
                return {
                    ready: false,
                    id: 'plcsim-required',
                    message: l10n.t('PLCSim Advanced is not installed, not running, or unavailable.'),
                    logMessage: 'PLCSim Advanced not available.',
                };
            }
        } catch (error) {
            logError('PLCSim Advanced availability check failed', error);
            return {
                ready: false,
                id: 'plcsim-check-error',
                message: l10n.t('PLCSim Advanced availability could not be verified.'),
                logMessage: 'PLCSim Advanced availability could not be verified.',
            };
        }

        return { ready: true };
    }

    /**
     * Replaces the tests by one line that explains why there are none. `isError` marks it as a failure; a normal state,
     * such as no test yet, stays neutral. The line can never be run.
     */
    private showStatus(id: string, message: string, isError: boolean): void {
        this.controller.items.replace([]);
        const item = this.controller.createTestItem(`${STATUS_PREFIX}${id}`, message);
        item.canResolveChildren = false;
        if (isError) {
            item.error = message;
        }
        this.metadata.set(item, { kind: 'status' });
        this.controller.items.add(item);
    }

    /**
     * Reads a test and shows its steps under it, under the name the user gave or its number. Any other line is ignored,
     * and a refusal of T-IA Connect is shown on the test itself.
     */
    private async resolveTestChildren(item: vscode.TestItem): Promise<void> {
        const metadata = this.metadata.get(item);
        if (metadata?.kind !== 'test') { return; }

        try {
            const testCase = await getTest(metadata.testName);
            item.children.replace([]);
            for (let index = 0; index < (testCase.Steps?.length ?? 0); index++) {
                const step = testCase.Steps[index];
                const stepItem = this.controller.createTestItem(
                    createPlcTestStepItemId(item.id, index),
                    step.Description || l10n.t('Step {0}', index + 1),
                );
                this.metadata.set(stepItem, {
                    kind: 'step',
                    testName: metadata.testName,
                    parent: item,
                    stepIndex: index,
                });
                item.children.add(stepItem);
            }
        } catch (error) {
            item.error = l10n.t('Failed to load PLC test steps.');
            logError(`Failed to resolve PLC test steps for ${metadata.testName}`, error);
        }
    }

    private collectTests(request: vscode.TestRunRequest): vscode.TestItem[] {
        const selected = new Map<string, vscode.TestItem>();
        const addItem = (item: vscode.TestItem): void => {
            const metadata = this.metadata.get(item);
            if (metadata?.kind === 'test') {
                selected.set(item.id, item);
            } else if (metadata?.kind === 'step') {
                selected.set(metadata.parent.id, metadata.parent);
            }
        };

        if (request.include) {
            request.include.forEach(addItem);
        } else {
            this.controller.items.forEach(addItem);
        }

        request.exclude?.forEach(item => {
            const metadata = this.metadata.get(item);
            if (metadata?.kind === 'test') {
                selected.delete(item.id);
            } else if (metadata?.kind === 'step') {
                // The backend runs complete PLC tests, so excluding one step excludes its parent.
                selected.delete(metadata.parent.id);
            }
        });

        return [...selected.values()];
    }

    /**
     * Queues a run behind those already asked for, from either list. A run started from the T-IA Connect panel has no
     * token of its own: VS Code then cancels it through the token of the run. Tests still waiting when another project
     * opens are skipped, because T-IA Connect finds a test by its name in the project open at that time.
     */
    private runHandler(request: vscode.TestRunRequest, requested?: vscode.CancellationToken): Promise<void> {
        const nativeRun = this.controller.createTestRun(request);
        const project = this.project;
        const isCurrent = () => project === this.project;
        const run = this.record(nativeRun, isCurrent);
        const tests = this.collectTests(request);
        tests.forEach(item => run.enqueued(item));

        const execution = this.lastRun.then(() => this.execute(run, tests, requested ?? nativeRun.token, isCurrent));
        // A run that fails unexpectedly must not block the next ones; its caller still receives the error.
        this.lastRun = execution.catch(() => undefined).then(async () => { await this.abandonedJob; });
        return execution;
    }

    /** Runs these tests one after the other and always ends the run, except when T-IA Connect answers something unforeseen. */
    private async execute(run: RecordedRun, tests: vscode.TestItem[], token: vscode.CancellationToken, isCurrent: () => boolean): Promise<void> {
        const availability = await this.checkAvailability();
        if (!availability.ready) {
            const message = new vscode.TestMessage(availability.message);
            tests.forEach(item => run.errored(item, message));
            log(availability.logMessage);
            run.end();
            return;
        }

        for (let index = 0; index < tests.length; index++) {
            const item = tests[index];
            await this.abandonedJob;
            if (token.isCancellationRequested || !isCurrent()) {
                tests.slice(index).forEach(pending => run.skipped(pending));
                break;
            }

            const metadata = this.metadata.get(item);
            if (metadata?.kind !== 'test') { continue; }

            await this.resolveTestChildren(item);
            // Reading the steps takes time: another project opened meanwhile may hold a test of the same name.
            if (token.isCancellationRequested || !isCurrent()) {
                tests.slice(index).forEach(pending => run.skipped(pending));
                break;
            }
            run.started(item);
            item.children.forEach(step => run.started(step));

            let jobId: string | undefined;
            try {
                jobId = await runTest(metadata.testName);
                const job = await pollJob(jobId, undefined, undefined, undefined, token);

                if (job.Status === 'Failed') {
                    const message = new vscode.TestMessage(job.Error || l10n.t('PLC test execution failed.'));
                    run.errored(item, message);
                    item.children.forEach(step => run.errored(step, message));
                    continue;
                }

                const testResult = this.latestResult(job.Result);
                if (!testResult) {
                    const message = new vscode.TestMessage(l10n.t('No PLC test results were returned.'));
                    run.errored(item, message);
                    item.children.forEach(step => run.errored(step, message));
                    continue;
                }

                if (isCurrent()) { this.results.set(item.id, testResult); }
                this.updateStepResults(run, item, testResult);
                if (testResult.Passed) {
                    run.passed(item, testResult.DurationMs);
                } else {
                    run.failed(item, this.failureMessages(testResult), testResult.DurationMs);
                }
            } catch (error) {
                if (jobId) { this.abandonedJob = pollJob(jobId).catch(() => undefined); }
                if (isJobPollingCancellationError(error) || token.isCancellationRequested) {
                    run.skipped(item);
                    item.children.forEach(step => run.skipped(step));
                    tests.slice(index + 1).forEach(pending => run.skipped(pending));
                    break;
                }

                const message = new vscode.TestMessage(
                    error instanceof Error ? error.message : l10n.t('Unexpected PLC test execution error.'),
                );
                run.errored(item, message);
                item.children.forEach(step => run.errored(step, message));
                logError(`PLC test execution error for ${metadata.testName}`, error);
            }
        }

        run.end();
    }

    private latestResult(value: unknown): TestRunResult | undefined {
        if (!value || typeof value !== 'object') { return undefined; }
        const results = (value as { Results?: unknown }).Results;
        if (!Array.isArray(results) || results.length === 0) { return undefined; }
        const latest = results[results.length - 1];
        if (!latest || typeof latest !== 'object' || typeof (latest as TestRunResult).Passed !== 'boolean') {
            return undefined;
        }
        return latest as TestRunResult;
    }

    private failureMessages(result: TestRunResult): vscode.TestMessage[] {
        const messages: vscode.TestMessage[] = [];
        if (result.Error) { messages.push(new vscode.TestMessage(result.Error)); }

        for (const step of result.Steps ?? []) {
            for (const assertion of step.Assertions ?? []) {
                if (!assertion.Passed) {
                    messages.push(new vscode.TestMessage(l10n.t(
                        '{0}: {1}\nExpected: {2}\nActual: {3}',
                        assertion.TagName,
                        assertion.Message,
                        this.displayValue(assertion.ExpectedValue),
                        this.displayValue(assertion.ActualValue),
                    )));
                }
            }
        }

        return messages.length > 0
            ? messages
            : [new vscode.TestMessage(l10n.t('PLC test failed without additional details.'))];
    }

    private updateStepResults(run: RecordedRun, parent: vscode.TestItem, result: TestRunResult): void {
        const reported = new Set<number>();
        for (const step of result.Steps ?? []) {
            reported.add(step.StepIndex);
            const item = parent.children.get(createPlcTestStepItemId(parent.id, step.StepIndex));
            if (!item) { continue; }

            if (step.Passed) {
                run.passed(item);
            } else {
                const messages = (step.Assertions ?? [])
                    .filter(assertion => !assertion.Passed)
                    .map(assertion => new vscode.TestMessage(l10n.t(
                        '{0}: {1}\nExpected: {2}\nActual: {3}',
                        assertion.TagName,
                        assertion.Message,
                        this.displayValue(assertion.ExpectedValue),
                        this.displayValue(assertion.ActualValue),
                    )));
                run.failed(item, messages.length > 0
                    ? messages
                    : [new vscode.TestMessage(l10n.t('PLC test step failed.'))]);
            }
        }

        parent.children.forEach(item => {
            const metadata = this.metadata.get(item);
            if (metadata?.kind === 'step' && !reported.has(metadata.stepIndex)) {
                run.skipped(item);
            }
        });
    }

    private displayValue(value: unknown): string {
        if (typeof value === 'string') { return value; }
        try {
            const serialized = JSON.stringify(value);
            return serialized === undefined ? String(value) : serialized;
        } catch {
            return l10n.t('[Value cannot be displayed]');
        }
    }

    /** Runs the PLC tests only: the VS Code command would also run the tests of every other extension. */
    private async runAll(): Promise<void> {
        const items = this.topLevelItems();
        if (items.some(item => this.kindOf(item) === 'test')) {
            await this.runTests();
        } else if (items.length > 0) {
            void vscode.window.showInformationMessage(items[0].label);
        }
    }

    dispose(): void {
        this.disposables.forEach(disposable => disposable.dispose());
        this.controller.dispose();
        this.changed.dispose();
    }
}
