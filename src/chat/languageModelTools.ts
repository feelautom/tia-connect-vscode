import * as vscode from 'vscode';
import { l10n } from 'vscode';
import { client } from '../api/client';
import { compileDevice } from '../api/blocks';
import { TiaApiError } from '../api/errors';
import { pollJob } from '../api/jobs';
import { normalizeExecution, pipelineFailure } from '../api/pipelines';
import { checkAiAccess } from '../security/licenseGate';
import { log } from '../views/outputChannel';

// ── Helpers ──────────────────────────────────────────────────────

function jsonResult(payload: unknown): vscode.LanguageModelToolResult {
    const text = JSON.stringify(payload, null, 2);
    return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

/** Refusal readable by the model; `details` is what T-IA Connect sent with it, such as the TIA messages. */
function errorResult(message: string, details?: unknown): vscode.LanguageModelToolResult {
    return jsonResult({ success: false, error: message, ...(details ? { details } : {}) });
}

function enc(s: string): string {
    return encodeURIComponent(s);
}

/** Question VS Code asks the user before a tool that changes something runs; both texts are already translated. */
function confirmation(title: string, message: string): vscode.PreparedToolInvocation {
    return {
        confirmationMessages: { title, message },
    };
}

/**
 * Runs one tool only when T-IA Connect grants its AI capability, and turns every failure into an answer the model can
 * read. The refusal carries the product's own reason; the tool's address is not called in that case.
 */
async function safeCall<T>(fn: () => Promise<T>): Promise<vscode.LanguageModelToolResult> {
    try {
        const access = await checkAiAccess();
        if (!access.allowed) {
            return errorResult(`T-IA Connect does not allow AI tools: ${access.reason || 'the current license does not include AI.'}`);
        }
        const result = await fn();
        return jsonResult({ success: true, data: result });
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return errorResult(msg, err instanceof TiaApiError ? err.data : undefined);
    }
}

/**
 * Waits for the background job started by a call, so the model learns the outcome and not only that work was submitted.
 * Answers without a job identifier are returned as they are. Throws with the job's own reason when it fails, after
 * 5 minutes, or when the user cancels the request; the job itself then goes on inside T-IA Connect.
 */
async function finished(started: { Data: unknown; Message?: string }, token?: vscode.CancellationToken): Promise<unknown> {
    const jobId = (started.Data as { JobId?: string } | null)?.JobId;
    if (!jobId) { return started.Data ?? { message: started.Message }; }
    const job = await pollJob(jobId, undefined, undefined, undefined, token);
    // The error text of a refused download only says to read the messages in the job result: the result goes along.
    if (job.Status === 'Failed') { throw new TiaApiError(job.Error || job.Message || `Job ${jobId} failed.`, 'rejected', undefined, job.Result ?? undefined); }
    return { status: job.Status, message: job.Message, result: job.Result };
}

// ── Tool implementations ─────────────────────────────────────────

class GetProjectOverviewTool implements vscode.LanguageModelTool<Record<string, never>> {
    async invoke(): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>('/api/projects/overview');
            return res.Data;
        });
    }
}

class ListDevicesTool implements vscode.LanguageModelTool<Record<string, never>> {
    async invoke(): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>('/api/projects/devices');
            return res.Data;
        });
    }
}

class ListBlocksTool implements vscode.LanguageModelTool<{ device: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/devices/${enc(options.input.device)}/blocks/tree`);
            return res.Data;
        });
    }
}

class GetBlockContentTool implements vscode.LanguageModelTool<{ device: string; block: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; block: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/devices/${enc(options.input.device)}/blocks/${enc(options.input.block)}/content`);
            return res.Data;
        });
    }
}

class GetBlockSourceTool implements vscode.LanguageModelTool<{ device: string; block: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; block: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/devices/${enc(options.input.device)}/blocks/${enc(options.input.block)}/source`);
            return res.Data;
        });
    }
}

export class CreateBlockTool implements vscode.LanguageModelTool<{ device: string; blockType: string; name: string; language: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string; blockType: string; name: string; language: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Create a TIA Portal block?'), l10n.t('Create {0} “{1}” on device “{2}”.', options.input.blockType, options.input.name, options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; blockType: string; name: string; language: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const { device, blockType, name, language } = options.input;
            const res = await client.post<unknown>('/api/blockgeneration/generate-and-import', {
                DeviceName: device,
                BlockType: blockType,
                Name: name,
                Language: language,
            });
            return res.Data;
        });
    }
}

export class ImportSclTool implements vscode.LanguageModelTool<{ device: string; sclContent: string; sourceName?: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string; sclContent: string; sourceName?: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Import and generate PLC source?'), l10n.t('Import SCL source into device “{0}”. Existing project content may be changed.', options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; sclContent: string; sourceName?: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>(
                `/api/devices/${enc(options.input.device)}/external-sources/import-and-generate`,
                { SclContent: options.input.sclContent, SourceName: options.input.sourceName }
            );
            return { success: res.Success, message: res.Message };
        });
    }
}

class ExportBlockTool implements vscode.LanguageModelTool<{ device: string; block: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; block: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(
                `/api/devices/${enc(options.input.device)}/blocks/${enc(options.input.block)}/export-xml`
            );
            return res.Data;
        });
    }
}

export class DeleteBlockTool implements vscode.LanguageModelTool<{ device: string; block: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string; block: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Delete this TIA Portal block?'), l10n.t('Permanently delete block “{0}” from device “{1}”.', options.input.block, options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; block: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.delete<unknown>(`/api/devices/${enc(options.input.device)}/blocks/${enc(options.input.block)}`);
            return { success: res.Success, message: res.Message };
        });
    }
}

class CompileDeviceTool implements vscode.LanguageModelTool<{ device: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            return compileDevice(options.input.device);
        });
    }
}

class CompileBlockTool implements vscode.LanguageModelTool<{ device: string; block: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; block: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>(
                `/api/devices/${enc(options.input.device)}/blocks/${enc(options.input.block)}/actions/compile`,
                {}
            );
            return res.Data;
        });
    }
}

class ListTagTablesTool implements vscode.LanguageModelTool<{ device: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/devices/${enc(options.input.device)}/tag-tables`);
            return res.Data;
        });
    }
}

class ListTagsTool implements vscode.LanguageModelTool<{ device: string; tagTable: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; tagTable: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(
                `/api/devices/${enc(options.input.device)}/tag-tables/${enc(options.input.tagTable)}/tags`
            );
            return res.Data;
        });
    }
}

class CreateTagTool implements vscode.LanguageModelTool<{ device: string; tagTable: string; name: string; dataType: string; address: string; comment?: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string; tagTable: string; name: string; dataType: string; address: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Create a PLC tag?'), l10n.t('Create tag “{0}” ({1}) in table “{2}” of device “{3}”.', options.input.name, [options.input.dataType, options.input.address].filter(Boolean).join(', '), options.input.tagTable, options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; tagTable: string; name: string; dataType: string; address: string; comment?: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const { device, tagTable, ...tag } = options.input;
            const res = await client.post<unknown>(
                `/api/devices/${enc(device)}/tags`,
                { TableName: tagTable, Tag: { Name: tag.name, DataType: tag.dataType, LogicalAddress: tag.address, Comment: tag.comment } }
            );
            return res.Data;
        });
    }
}

class ListUdtsTool implements vscode.LanguageModelTool<{ device: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/devices/${enc(options.input.device)}/udts`);
            return res.Data;
        });
    }
}

class GetCrossReferencesTool implements vscode.LanguageModelTool<{ device: string; block: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; block: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(
                `/api/devices/${enc(options.input.device)}/blocks/${enc(options.input.block)}/cross-references`
            );
            return res.Data;
        });
    }
}

class SaveProjectTool implements vscode.LanguageModelTool<Record<string, never>> {
    /** Saving makes every pending change permanent, including those the user did not want to keep. */
    prepareInvocation(): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Save the TIA project?'), l10n.t('Save the open TIA Portal project. All its pending changes become permanent.'));
    }

    async invoke(_options?: unknown, token?: vscode.CancellationToken): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            return finished(await client.post<unknown>('/api/projects/actions/save'), token);
        });
    }
}

export class DownloadToPlcTool implements vscode.LanguageModelTool<{ device: string; scope?: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string; scope?: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Download to PLC?'), l10n.t('Download {0} to device “{1}”. This changes the target PLC or simulator.', options.input.scope || 'Software', options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string; scope?: string }>, token?: vscode.CancellationToken): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>(
                `/api/devices/${enc(options.input.device)}/actions/download`,
                { Scope: options.input.scope || 'Software' }
            );
            return finished(res, token);
        });
    }
}

class PlcSimStatusTool implements vscode.LanguageModelTool<Record<string, never>> {
    async invoke(): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>('/api/simulation/status');
            return res.Data;
        });
    }
}

class PlcSimReadTagTool implements vscode.LanguageModelTool<{ tagName: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ tagName: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/simulation/tags/${enc(options.input.tagName)}`);
            return res.Data;
        });
    }
}

export class PlcSimWriteTagTool implements vscode.LanguageModelTool<{ tagName: string; value: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ tagName: string; value: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Write a PLCSIM tag?'), l10n.t('Write the requested value to tag “{0}”. This changes simulator state.', options.input.tagName));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ tagName: string; value: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.put<unknown>(
                `/api/simulation/tags/${enc(options.input.tagName)}`,
                { Value: options.input.value }
            );
            return res.Data;
        });
    }
}

/** Starts every test case of the project; T-IA Connect selects tests by name, not by device. */
class RunTestsTool implements vscode.LanguageModelTool<Record<string, never>> {
    /** The tests write values into the simulated PLC. */
    prepareInvocation(): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Run the PLC tests?'), l10n.t('Run all the PLC tests of the project. They write values into the simulator.'));
    }

    async invoke(_options?: unknown, token?: vscode.CancellationToken): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            return finished(await client.post<unknown>('/api/testharness/run?testName=*'), token);
        });
    }
}

class VcsStatusTool implements vscode.LanguageModelTool<Record<string, never>> {
    async invoke(): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>('/api/source-control/status');
            return res.Data;
        });
    }
}

export class VcsCommitTool implements vscode.LanguageModelTool<{ message: string }> {
    prepareInvocation(): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Commit project changes?'), l10n.t('Create a source-control commit from the current TIA project changes.'));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ message: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>('/api/source-control/commit', { Message: options.input.message });
            return res.Data;
        });
    }
}

class VcsDiffTool implements vscode.LanguageModelTool<{ from: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ from: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>(`/api/source-control/diff?from=${enc(options.input.from)}&to=HEAD`);
            return res.Data;
        });
    }
}

export class PipelineRunTool implements vscode.LanguageModelTool<{ pipeline: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ pipeline: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Run this pipeline?'), l10n.t('Run pipeline “{0}”. The pipeline may change external systems.', options.input.pipeline));
    }

    /** Runs the pipeline to its end; one that did not complete is reported as a failure with the detail of its steps. */
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ pipeline: string }>, token?: vscode.CancellationToken): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const outcome = await finished(await client.post<unknown>(`/api/pipelines/${enc(options.input.pipeline)}/run`), token) as { result?: unknown };
            const execution = normalizeExecution(outcome.result);
            const failure = pipelineFailure(execution);
            if (failure) { throw new TiaApiError(failure, 'rejected', undefined, execution); }
            return execution ? { ...outcome, result: execution } : outcome;
        });
    }
}

class PipelineListTool implements vscode.LanguageModelTool<Record<string, never>> {
    async invoke(): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.get<unknown>('/api/pipelines');
            return res.Data;
        });
    }
}

class SearchCatalogTool implements vscode.LanguageModelTool<{ query: string }> {
    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ query: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>('/api/catalog/actions/search-sync', { query: options.input.query });
            return res.Data;
        });
    }
}

export class AddDeviceTool implements vscode.LanguageModelTool<{ orderNumber: string; name?: string }> {
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ orderNumber: string; name?: string }>): vscode.PreparedToolInvocation {
        const displayName = options.input.name ? ` (${options.input.name})` : '';
        return confirmation(l10n.t('Add a device to the TIA project?'), l10n.t('Add hardware “{0}”{1}.', options.input.orderNumber, displayName));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ orderNumber: string; name?: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>('/api/projects/devices/actions/add-sync', {
                OrderNumber: options.input.orderNumber,
                DeviceName: options.input.name,
            });
            return res.Data;
        });
    }
}

class GoOnlineTool implements vscode.LanguageModelTool<{ device: string }> {
    /** The target may be a real PLC in service: the user decides when TIA Portal connects to it. */
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Go online with the PLC?'), l10n.t('Open an online connection between TIA Portal and device “{0}”.', options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.post<unknown>(`/api/devices/${enc(options.input.device)}/online`, {});
            return { success: res.Success, message: res.Message };
        });
    }
}

class GoOfflineTool implements vscode.LanguageModelTool<{ device: string }> {
    /** Ends the online view the user may be watching in TIA Portal. */
    prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<{ device: string }>): vscode.PreparedToolInvocation {
        return confirmation(l10n.t('Go offline?'), l10n.t('Close the online connection between TIA Portal and device “{0}”.', options.input.device));
    }

    async invoke(options: vscode.LanguageModelToolInvocationOptions<{ device: string }>): Promise<vscode.LanguageModelToolResult> {
        return safeCall(async () => {
            const res = await client.delete<unknown>(`/api/devices/${enc(options.input.device)}/online`);
            return { success: res.Success, message: res.Message };
        });
    }
}

// ── Registration ─────────────────────────────────────────────────

export function registerLanguageModelTools(context: vscode.ExtensionContext): void {
    // Check if vscode.lm.registerTool is available (VS Code 1.96+)
    if (!vscode.lm?.registerTool) {
        log('[LM Tools] vscode.lm.registerTool not available, skipping Language Model Tools registration');
        return;
    }

    const tools: [string, vscode.LanguageModelTool<any>][] = [
        // Project
        ['tia_get_project_overview', new GetProjectOverviewTool()],
        ['tia_list_devices', new ListDevicesTool()],
        ['tia_save_project', new SaveProjectTool()],
        // Blocks
        ['tia_list_blocks', new ListBlocksTool()],
        ['tia_get_block_content', new GetBlockContentTool()],
        ['tia_get_block_source', new GetBlockSourceTool()],
        ['tia_create_block', new CreateBlockTool()],
        ['tia_import_scl', new ImportSclTool()],
        ['tia_export_block', new ExportBlockTool()],
        ['tia_delete_block', new DeleteBlockTool()],
        // Compilation
        ['tia_compile_device', new CompileDeviceTool()],
        ['tia_compile_block', new CompileBlockTool()],
        // Tags
        ['tia_list_tag_tables', new ListTagTablesTool()],
        ['tia_list_tags', new ListTagsTool()],
        ['tia_create_tag', new CreateTagTool()],
        // UDTs
        ['tia_list_udts', new ListUdtsTool()],
        // Cross-references
        ['tia_get_cross_references', new GetCrossReferencesTool()],
        // Online / Download
        ['tia_download_to_plc', new DownloadToPlcTool()],
        ['tia_go_online', new GoOnlineTool()],
        ['tia_go_offline', new GoOfflineTool()],
        // PLCSim
        ['tia_plcsim_status', new PlcSimStatusTool()],
        ['tia_plcsim_read_tag', new PlcSimReadTagTool()],
        ['tia_plcsim_write_tag', new PlcSimWriteTagTool()],
        // Tests
        ['tia_run_tests', new RunTestsTool()],
        // VCS
        ['tia_vcs_status', new VcsStatusTool()],
        ['tia_vcs_commit', new VcsCommitTool()],
        ['tia_vcs_diff', new VcsDiffTool()],
        // Pipelines
        ['tia_pipeline_list', new PipelineListTool()],
        ['tia_pipeline_run', new PipelineRunTool()],
        // Hardware
        ['tia_search_catalog', new SearchCatalogTool()],
        ['tia_add_device', new AddDeviceTool()],
    ];

    for (const [name, tool] of tools) {
        context.subscriptions.push(vscode.lm.registerTool(name, tool));
    }

    log(`[LM Tools] Registered ${tools.length} Language Model Tools`);
}
