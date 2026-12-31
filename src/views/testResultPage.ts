import * as vscode from 'vscode';
import { env, l10n } from 'vscode';
import { TestRunResult, TestStepResult } from '../api/types';

const openPanels = new Map<string, vscode.WebviewPanel>();

/**
 * Opens the detailed result of one PLC test beside the editor, or refreshes the page already open for this test. The
 * results share one column: a new one for each test would leave no room to read any of them.
 */
export function openTestResultPage(result: TestRunResult): void {
    const existing = openPanels.get(result.TestName);
    if (existing) {
        existing.webview.html = buildTestResultHtml(result);
        existing.reveal(undefined, true);
        return;
    }
    const column = [...openPanels.values()].map(open => open.viewColumn).find(open => open !== undefined);
    const panel = vscode.window.createWebviewPanel(
        'tiaTestResult',
        l10n.t('Test: {0}', result.TestName),
        { viewColumn: column ?? vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: false },
    );
    panel.webview.html = buildTestResultHtml(result);
    openPanels.set(result.TestName, panel);
    panel.onDidDispose(() => openPanels.delete(result.TestName));
}

/**
 * Static page of one test result: each step with the expected and the read values. Every text coming from the project
 * is escaped, and no script can run.
 * @internal Exported for testing
 */
export function buildTestResultHtml(result: TestRunResult): string {
    const steps = result.Steps ?? [];
    const meta = [
        result.DurationMs === undefined || result.DurationMs === null ? '' : `${result.DurationMs} ms`,
        result.StartedAt ? new Date(result.StartedAt).toLocaleString(env.language) : '',
        l10n.t('{0} step(s)', steps.length),
    ].filter(Boolean).map(esc).join(' · ');

    return `<!DOCTYPE html>
<html lang="${esc(env.language)}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px 24px; line-height: 1.5; }
    h1 { font-size: 1.4em; font-weight: 600; margin: 0 0 4px; }
    .meta, .none { color: var(--vscode-descriptionForeground); }
    .passed { color: var(--vscode-testing-iconPassed); }
    .failed { color: var(--vscode-testing-iconFailed); }
    .error { margin-top: 10px; padding: 8px 12px; border: 1px solid var(--vscode-inputValidation-errorBorder); background: var(--vscode-inputValidation-errorBackground); }
    section { margin-top: 16px; border: 1px solid var(--vscode-widget-border, var(--vscode-contrastBorder, rgba(128,128,128,0.35))); border-radius: 4px; padding: 10px 14px; }
    h2 { font-size: 1em; font-weight: 600; margin: 0 0 6px; }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; font-weight: 600; color: var(--vscode-descriptionForeground); }
    th, td { padding: 4px 10px 4px 0; vertical-align: top; }
    .value { font-family: var(--vscode-editor-font-family); }
</style>
</head>
<body>
    <h1>${verdict(result.Passed)} ${esc(result.TestName)}</h1>
    <div class="meta">${meta}</div>
    ${result.Description ? `<p>${esc(result.Description)}</p>` : ''}
    ${result.Error ? `<div class="error">${esc(result.Error)}</div>` : ''}
    ${steps.map(stepHtml).join('')}
</body>
</html>`;
}

function stepHtml(step: TestStepResult): string {
    const assertions = step.Assertions ?? [];
    const rows = assertions.map(assertion => `<tr>
            <td>${verdict(assertion.Passed)}</td>
            <td class="value">${esc(assertion.TagName ?? '')}</td>
            <td class="value">${esc(display(assertion.ExpectedValue))}</td>
            <td class="value ${assertion.Passed ? '' : 'failed'}">${esc(display(assertion.ActualValue))}</td>
            <td>${esc(assertion.Message ?? '')}</td>
        </tr>`).join('');
    return `<section>
        <h2>${verdict(step.Passed)} ${step.StepIndex + 1}. ${esc(step.Description || l10n.t('Step {0}', step.StepIndex + 1))}</h2>
        ${assertions.length === 0 ? `<div class="none">${esc(l10n.t('No check in this step.'))}</div>` : `<table>
        <thead><tr><th></th><th>${esc(l10n.t('Tag'))}</th><th>${esc(l10n.t('Expected'))}</th><th>${esc(l10n.t('Read'))}</th><th>${esc(l10n.t('Message'))}</th></tr></thead>
        <tbody>${rows}</tbody></table>`}
    </section>`;
}

/** Mark and word together, so the verdict never depends on the color alone. */
function verdict(passed: boolean): string {
    return passed
        ? `<span class="passed" title="${esc(l10n.t('Passed'))}">✔</span>`
        : `<span class="failed" title="${esc(l10n.t('Failed'))}">✘</span>`;
}

function display(value: unknown): string {
    if (value === null || value === undefined) { return 'null'; }
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function esc(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
