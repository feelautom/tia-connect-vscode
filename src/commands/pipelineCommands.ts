import * as vscode from 'vscode';
import { registerWorkspaceCommand } from '../security/workspaceTrust';
import { showDeduplicatedError } from '../utils/notifications';
import { l10n } from 'vscode';
import {
    listPipelines, getPipeline, runPipeline,
    getExecutionHistory, getTemplate, listTemplates, instantiateTemplate, normalizeExecution, pipelineFailure,
} from '../api/pipelines';
import { pollJob } from '../api/jobs';
import { getProjectOverview } from '../api/project';
import { PipelineExecution, PipelineStepResult, PipelineTemplateParameter } from '../api/types';
import { log, logError } from '../views/outputChannel';

export function registerPipelineCommands(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        registerWorkspaceCommand('tiaConnect.pipelineList', () => showPipelineList()),
        registerWorkspaceCommand('tiaConnect.pipelineRun', () => runPipelineCommand()),
        registerWorkspaceCommand('tiaConnect.pipelineHistory', () => showPipelineHistory()),
        registerWorkspaceCommand('tiaConnect.pipelineFromTemplate', () => createFromTemplate()),
    );
}

async function showPipelineList(): Promise<void> {
    try {
        const names = await listPipelines();
        if (!names.length) {
            vscode.window.showInformationMessage(l10n.t('No pipelines defined. Create one from a template.'));
            return;
        }

        const selected = await vscode.window.showQuickPick(names, {
            placeHolder: l10n.t('Select a pipeline to view'),
        });

        if (!selected) { return; }

        const pipeline = await getPipeline(selected);
        const doc = await vscode.workspace.openTextDocument({
            content: JSON.stringify(pipeline, null, 2),
            language: 'json',
        });
        await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
        logError('Pipeline list failed', err);
        showDeduplicatedError(l10n.t('Pipeline failed: {0}', err instanceof Error ? err.message : String(err)));
    }
}

/** Lets the user pick a pipeline, runs it and tells how it really ended; every failure is shown, none is thrown. */
async function runPipelineCommand(): Promise<void> {
    try {
        const names = await listPipelines();
        if (!names.length) {
            vscode.window.showInformationMessage(l10n.t('No pipelines to run.'));
            return;
        }

        const selected = await vscode.window.showQuickPick(names, {
            placeHolder: l10n.t('Select a pipeline to run'),
        });

        if (!selected) { return; }

        const jobId = await runPipeline(selected);
        log(`Pipeline '${selected}' started, job: ${jobId}`);

        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: l10n.t('Pipeline: {0}', selected),
                cancellable: false,
            },
            async (progress) => {
                const result = await pollJob(jobId, (status) => {
                    progress.report({ message: status.Message });
                });

                const execution = normalizeExecution(result.Result);
                const failure = result.Status === 'Completed' ? pipelineFailure(execution) : result.Error || result.Message || result.Status;
                if (!failure) {
                    const summary = formatExecutionSummary(execution);
                    vscode.window.showInformationMessage(l10n.t("Pipeline '{0}' completed. {1}", selected, summary));
                    log(`Pipeline '${selected}' completed. ${summary}`);
                } else {
                    log(`Pipeline '${selected}' failed. ${formatExecutionSummary(execution)} ${failure}`);
                    vscode.window.showErrorMessage(l10n.t("Pipeline '{0}' failed: {1}", selected, failure));
                }
            }
        );
    } catch (err) {
        logError('Pipeline run failed', err);
        vscode.window.showErrorMessage(l10n.t('Pipeline failed: {0}', err instanceof Error ? err.message : String(err)));
    }
}

async function showPipelineHistory(): Promise<void> {
    try {
        const executions = await getExecutionHistory(undefined, 30);
        if (!executions.length) {
            vscode.window.showInformationMessage(l10n.t('No pipeline execution history.'));
            return;
        }

        const items = executions.map(e => ({
            label: `${statusIcon(e.Status)} ${e.PipelineName}`,
            description: `${e.Status} - ${formatDuration(e.DurationMs)}`,
            detail: l10n.t('Started: {0}', new Date(e.StartedAt).toLocaleString()) + (e.Error ? ' | ' + l10n.t('Error: {0}', e.Error) : ''),
            execution: e,
        }));

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: l10n.t('Pipeline execution history'),
        });

        if (!selected) { return; }

        // Show step details
        const e = selected.execution;
        const lines = [
            l10n.t('Pipeline: {0}', e.PipelineName),
            l10n.t('Status: {0}', e.Status),
            l10n.t('Duration: {0}', formatDuration(e.DurationMs)),
            l10n.t('Started: {0}', e.StartedAt),
            l10n.t('Completed: {0}', e.CompletedAt || '-'),
            e.Error ? l10n.t('Error: {0}', e.Error) : '',
            '',
            l10n.t('--- Steps ---'),
            ...e.StepResults.map((s: PipelineStepResult) =>
                `${statusIcon(s.Status)} ${l10n.t('Step {0}: {1}', s.StepIndex, s.StepName)} (${s.Action}) - ${formatDuration(s.DurationMs)}${s.Error ? ' ' + l10n.t('Error: {0}', s.Error) : ''}`
            ),
        ].filter(Boolean);

        const doc = await vscode.workspace.openTextDocument({
            content: lines.join('\n'),
            language: 'plaintext',
        });
        await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
        logError('Pipeline history failed', err);
        showDeduplicatedError(l10n.t('Pipeline failed: {0}', err instanceof Error ? err.message : String(err)));
    }
}

/**
 * Asks for each value of a template. A device is chosen among those of the open project, or typed, because a template
 * may open another project. An optional value left empty is not sent, so that T-IA Connect applies its default.
 * Returns the values under their exact names, or undefined as soon as the user cancels.
 */
async function askTemplateParameters(parameters: Record<string, PipelineTemplateParameter>): Promise<Record<string, string> | undefined> {
    const values: Record<string, string> = {};
    for (const [name, parameter] of Object.entries(parameters)) {
        const title = l10n.t('Pipeline parameter: {0}', name);
        if (name === 'device') {
            // Without an open project there is no list, and the name is typed.
            const devices = (await getProjectOverview().catch(() => undefined))?.Devices ?? [];
            if (devices.length) {
                const other = { label: `$(edit) ${l10n.t('Enter another name...')}`, typed: true };
                const choice = await vscode.window.showQuickPick(
                    [...devices.map(device => ({ label: device.Name, typed: false })), other],
                    { title, placeHolder: parameter.Description });
                if (!choice) { return undefined; }
                if (!choice.typed) {
                    values[name] = choice.label;
                    continue;
                }
            }
        }
        const value = await vscode.window.showInputBox({
            title,
            prompt: parameter.Description,
            value: parameter.Default ?? '',
            ignoreFocusOut: true,
            validateInput: text => (parameter.Required && !text.trim() ? l10n.t('A value is required') : undefined),
        });
        if (value === undefined) { return undefined; }
        if (value.trim()) { values[name] = value; }
    }
    return values;
}

/** Creates a pipeline from a template with the values given by the user, then shows it. Cancelling creates nothing. */
async function createFromTemplate(): Promise<void> {
    try {
        const templates = await listTemplates();
        if (!templates.length) {
            vscode.window.showInformationMessage(l10n.t('No pipeline templates available.'));
            return;
        }

        const selected = await vscode.window.showQuickPick(
            templates.map(t => ({
                label: t.Name,
                description: t.Category,
                detail: t.Description,
                id: t.Id,
            })),
            { placeHolder: l10n.t('Select a pipeline template') }
        );

        if (!selected) { return; }

        const pipelineName = await vscode.window.showInputBox({
            prompt: l10n.t('Name for the new pipeline'),
            value: selected.label.replace(/\s+/g, '_'),
        });

        if (!pipelineName) { return; }

        const parameters = await askTemplateParameters((await getTemplate(selected.id)).Parameters ?? {});
        if (!parameters) { return; }

        const pipeline = await instantiateTemplate(selected.id, pipelineName, parameters);
        vscode.window.showInformationMessage(l10n.t("Pipeline '{0}' created from template.", pipelineName));
        log(`Pipeline '${pipelineName}' created from template '${selected.label}'.`);

        // Show the created pipeline
        const doc = await vscode.workspace.openTextDocument({
            content: JSON.stringify(pipeline, null, 2),
            language: 'json',
        });
        await vscode.window.showTextDocument(doc);
    } catch (err) {
        logError('Template instantiation failed', err);
        showDeduplicatedError(l10n.t('Pipeline failed: {0}', err instanceof Error ? err.message : String(err)));
    }
}

function formatExecutionSummary(execution?: PipelineExecution): string {
    if (!execution) { return ''; }
    const passed = execution.StepResults.filter(s => s.Status === 'Completed').length;
    const total = execution.StepResults.length;
    return `${passed}/${total} steps OK in ${formatDuration(execution.DurationMs)}`;
}

function formatDuration(ms: number): string {
    if (ms < 1000) { return `${ms}ms`; }
    if (ms < 60000) { return `${(ms / 1000).toFixed(1)}s`; }
    return `${(ms / 60000).toFixed(1)}min`;
}

function statusIcon(status: string): string {
    switch (status) {
        case 'Completed': return '[OK]';
        case 'Failed': return '[FAIL]';
        case 'Running': return '[RUN]';
        case 'Cancelled': return '[CANCEL]';
        case 'Skipped': return '[SKIP]';
        default: return '[...]';
    }
}
