import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspace } from 'vscode';
import { getTest } from '../../src/api/testHarness';

/** Answer of T-IA Connect 3.0.314 for a real test, shortened to one step; its keys start in lower case. */
const RAW_ANSWER = {
    status: { status: 'Connected', projectName: 'Bottling_Line' },
    response: {
        success: true,
        message: "Test 'Conveyor starts and stops' loaded.",
        data: {
            name: 'Conveyor starts and stops',
            description: 'The conveyor follows the push buttons',
            instanceName: 'Bottling_PLC',
            steps: [{
                description: 'Press start',
                write: { Start_Button: true },
                waitMs: 300,
                assert: { Conveyor_Run: { expected: true } },
            }],
        },
    },
};

describe('getTest', () => {
    beforeEach(() => { (workspace as any).isTrusted = true; });
    afterEach(() => { vi.unstubAllGlobals(); });

    it('gives the steps of a real answer under the names the test lists read', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(RAW_ANSWER), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })));

        const test = await getTest('Conveyor starts and stops');

        expect(test.Name).toBe('Conveyor starts and stops');
        expect(test.Steps).toHaveLength(1);
        expect(test.Steps[0].Description).toBe('Press start');
        expect(test.Steps[0].WaitMs).toBe(300);
    });
});
