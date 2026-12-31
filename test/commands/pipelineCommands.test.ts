import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logged: string[] = [];
vi.mock('../../src/views/outputChannel', () => ({ log: (l: string) => { logged.push(l); }, logError: (l: string) => { logged.push(l); }, showOutput: vi.fn(), debug: vi.fn() }));
vi.mock('../../src/api/signalr', () => ({ getSignalRClient: () => ({ connected: false }) }));

import { PipelineRunTool } from '../../src/chat/languageModelTools';
import { registerPipelineCommands } from '../../src/commands/pipelineCommands';
import { resetLicenseCache } from '../../src/security/licenseGate';
import { licenseBody, stubServer } from '../connection/helpers';

const commands = (vscode as any).commands;
const ERROR = "Step 'Compile Device' failed: Error: No software found for device '{{device}}' (searched PLC and HMI).";

/** One execution as T-IA Connect 3.0.314 puts it in the job: the statuses are the numbers of its enumeration (3 = failed). */
const execution = (status: number | string, stepStatus: number | string = status, error: string | null = ERROR) => ({
    id: 'e1', pipelineName: 'Quick', status, durationMs: 347, startedAt: '2026-12-29T16:28:05Z', completedAt: null, error,
    stepResults: [{ stepIndex: 0, stepName: 'Compile Device', action: 'compile_device', status: stepStatus, durationMs: 300, error, attempts: 1 }],
});

describe('pipelines', () => {
    let shown: { info: string[]; error: string[] };

    beforeEach(() => {
        logged.length = 0;
        vi.restoreAllMocks();
        commands.reset();
        resetLicenseCache();
        (vscode.workspace as any).isTrusted = true;
        shown = { info: [], error: [] };
        vi.spyOn(vscode.window as any, 'showInformationMessage').mockImplementation(async (m: any) => { shown.info.push(m); });
        vi.spyOn(vscode.window as any, 'showErrorMessage').mockImplementation(async (m: any) => { shown.error.push(m); });
        registerPipelineCommands({ subscriptions: [] } as never);
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    /** Scripts T-IA Connect for one run whose job is finished and carries `result`. */
    const serveRun = (result: unknown) => stubServer({
        '/api/license/features': { body: licenseBody({ hasAi: true }) },
        '/api/pipelines': { body: { success: true, data: ['Quick'] } },
        'POST /api/pipelines/Quick/run': { body: { success: true, data: { jobId: 'j' } } },
        '/api/jobs/j': { body: { success: true, data: { id: 'j', status: 'Completed', result } } },
    });

    describe('result of a run', () => {
        const run = async (result: unknown) => {
            serveRun(result);
            vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValue('Quick');
            await commands.executeCommand('tiaConnect.pipelineRun');
        };

        it.each([[3], ['Failed']])('announces a failed pipeline as failed, with the reason (status %s)', async status => {
            await run(execution(status));
            expect(shown.info).toEqual([]);
            expect(shown.error.join()).toContain(ERROR);
            expect(logged.join()).not.toMatch(/Quick' completed/);
        });

        it('gives the reason of the failed step when the pipeline itself has none', async () => {
            await run({ ...execution(3), error: null });
            expect(shown.error.join()).toContain('No software found');
        });

        it('does not announce a cancelled pipeline as completed', async () => {
            await run(execution(4, 4, 'Pipeline cancelled by user.'));
            expect(shown.info).toEqual([]);
            expect(shown.error.join()).toContain('Pipeline cancelled by user.');
        });

        it.each([[2], ['Completed']])('announces a completed pipeline with its steps (status %s)', async status => {
            await run(execution(status, status, null));
            expect(shown.error).toEqual([]);
            expect(shown.info.join()).toContain('1/1 steps OK');
        });

        it('tells the AI model that the pipeline failed', async () => {
            serveRun(execution(3));
            const answer = JSON.parse((await new PipelineRunTool().invoke({ input: { pipeline: 'Quick' } } as never) as any).content[0].value);
            expect(answer).toMatchObject({ success: false, error: ERROR });
        });

        it('names the statuses of the history', async () => {
            stubServer({ '/api/pipelines/executions': { body: { success: true, data: [execution(3)] } } });
            const pick = vi.spyOn(vscode.window as any, 'showQuickPick').mockResolvedValue(undefined);
            await commands.executeCommand('tiaConnect.pipelineHistory');
            const [item] = pick.mock.calls[0][0] as any[];
            expect(item.label).toBe('[FAIL] Quick');
            expect(item.description).toBe('Failed - 347ms');
        });
    });

    describe('creation from a template', () => {
        const DEVICE = { description: 'Device name to compile (e.g., PLC_1)', required: true };

        /**
         * Creates pipeline `Quick` from a template with these inputs. `answers` gives the typed text by parameter name, and
         * undefined for a cancelled question; `device` is the chosen list entry. Returns the calls and the questions asked.
         */
        async function create(parameters: Record<string, unknown>, answers: Record<string, string | undefined>, device?: string, devices = ['PLC_1', 'PLC_2']) {
            const { calls } = stubServer({
                '/api/pipelines/templates': { body: { success: true, data: [{ id: 'quick-compile', name: 'Quick', category: 'Build', description: '' }] } },
                '/api/pipelines/templates/quick-compile': { body: { success: true, data: { id: 'quick-compile', name: 'Quick', parameters, steps: [] } } },
                'POST /api/pipelines/templates/quick-compile/instantiate': { body: { success: true, data: { name: 'Quick' } } },
                '/api/projects/overview': devices.length
                    ? { body: { success: true, data: { name: 'A', devices: devices.map(name => ({ name })) } } }
                    : { status: 409, body: { success: false, message: 'Select a project instance before using project features.' } },
            });
            const questions: any[] = [];
            vi.spyOn(vscode.window as any, 'showQuickPick').mockImplementation(async (items: any) => {
                const list = await items;
                return list[0]?.id ? list[0] : list.find((i: any) => i.label === device);
            });
            vi.spyOn(vscode.window as any, 'showInputBox').mockImplementation(async (options: any) => {
                if (options.value === 'Quick') { return 'Quick'; }
                questions.push(options);
                return answers[Object.keys(answers).find(name => options.title.includes(name)) ?? ''];
            });
            await commands.executeCommand('tiaConnect.pipelineFromTemplate');
            return { created: calls.filter(call => call.method === 'POST' && call.path.includes('/instantiate')), questions };
        }

        it('asks for the device among those of the project and sends the exact name of the parameter', async () => {
            const { created } = await create({ device: DEVICE }, {}, 'PLC_2');
            expect(created.map(call => call.body)).toEqual([{ pipelineName: 'Quick', parameters: { device: 'PLC_2' } }]);
        });

        it('lets the user type a device when no project is open', async () => {
            const { created, questions } = await create({ device: DEVICE }, { device: 'PLC_9' }, undefined, []);
            expect(created[0].body.parameters).toEqual({ device: 'PLC_9' });
            expect(questions[0].prompt).toBe(DEVICE.description);
        });

        it('refuses an empty required value, offers the default of an optional one and leaves it out when empty', async () => {
            const { created, questions } = await create({
                archivePath: { description: 'Full path', required: true },
                runTests: { description: "Set to 'true' to run tests", required: false, default: 'true' },
            }, { archivePath: 'D:\\A\\b.zap20', runTests: '' });
            expect(questions[0].validateInput('  ')).toBeTruthy();
            expect(questions[0].validateInput('D:\\x')).toBeUndefined();
            expect(questions[1].validateInput('')).toBeUndefined();
            expect(questions[1].value).toBe('true');
            expect(created[0].body.parameters).toEqual({ archivePath: 'D:\\A\\b.zap20' });
        });

        it('leaves out an optional value made of spaces, and sends a typed one untouched', async () => {
            const { created } = await create({ note: { required: false }, path: { required: true } }, { note: '   ', path: ' D:\\A ' });
            expect(created[0].body.parameters).toEqual({ path: ' D:\\A ' });
        });

        it.each([['a typed value', { archivePath: { required: true } }, { archivePath: undefined }], ['the device', { device: DEVICE }, {}]])(
            'creates nothing when the user cancels %s', async (_what, parameters, answers) => {
                expect((await create(parameters, answers)).created).toEqual([]);
                expect(shown.info).toEqual([]);
            });

        it('asks nothing more for a template without parameter', async () => {
            const { created, questions } = await create({}, {});
            expect(questions).toEqual([]);
            expect(created).toHaveLength(1);
        });
    });
});
