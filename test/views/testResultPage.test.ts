import * as vscode from 'vscode';
import { describe, expect, it, vi } from 'vitest';
import { buildTestResultHtml, openTestResultPage } from '../../src/views/testResultPage';

describe('page of a PLC test result', () => {
    it('puts the results of several tests in one column', () => {
        const create = vi.spyOn(vscode.window as any, 'createWebviewPanel').mockImplementation(() => ({ webview: {}, viewColumn: 2, reveal: vi.fn(), onDidDispose: vi.fn() }));
        for (const TestName of ['A', 'B']) { openTestResultPage({ TestName, Passed: true, Steps: [] } as never); }
        expect(create.mock.calls.map((call: any) => call[2].viewColumn)).toEqual([vscode.ViewColumn.Beside, 2]);
    });

    it('shows expected and read values, and escapes every text of the project', () => {
        const html = buildTestResultHtml({
            TestName: '<b>Motor</b>', Description: 'a & b', Passed: false, Error: '<script>x</script>', StartedAt: '', CompletedAt: '', DurationMs: 0,
            Steps: [{
                StepIndex: 0, Description: '', Passed: false,
                Assertions: [{ TagName: '"Run"', Passed: false, Message: '<i>', ExpectedValue: true, ActualValue: null }],
            }],
        });

        expect(html).toContain('&lt;b&gt;Motor&lt;/b&gt;');
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<i>');
        expect(html).toContain('0 ms');
        expect(html).toContain('Step 1');
        expect(html).toMatch(/true<\/td>\s*<td class="value failed">null/);
    });
});
