import { client, toPascalCaseKeys } from './client';
import { PipelineDefinition, PipelineExecution, PipelineStatus, PipelineTemplate, PipelineTemplateSummary } from './types';

const PREFIX = '/api/pipelines';

/** Order of the PipelineStatus enumeration of T-IA Connect, which sends the status of a run as a number. */
const STATUS_NAMES: readonly PipelineStatus[] = ['Pending', 'Running', 'Completed', 'Failed', 'Cancelled', 'Skipped'];

/**
 * Names the statuses of one execution, sent as numbers or as texts, so that a failure is recognized.
 * Returns undefined when T-IA Connect sent no execution. An unknown status is kept, and so is never taken for a success.
 */
export function normalizeExecution(raw: unknown): PipelineExecution | undefined {
    if (!raw || typeof raw !== 'object') { return undefined; }
    const execution = toPascalCaseKeys(raw) as PipelineExecution;
    const named = (status: unknown) => (typeof status === 'number' ? STATUS_NAMES[status] ?? String(status) : status) as PipelineStatus;
    return {
        ...execution,
        Status: named(execution.Status),
        StepResults: (execution.StepResults ?? []).map(step => ({ ...step, Status: named(step.Status) })),
    };
}

/**
 * Reason why a pipeline did not complete; undefined when it did, or when T-IA Connect sent no execution. The job of a failed pipeline still ends as
 * "Completed", so only the execution tells. The pipeline has no error of its own when it went on after a failed step.
 */
export function pipelineFailure(execution: PipelineExecution | undefined): string | undefined {
    if (!execution || execution.Status === 'Completed') { return undefined; }
    return execution.Error || execution.StepResults.find(step => step.Status === 'Failed')?.Error || String(execution.Status);
}

export async function listPipelines(): Promise<string[]> {
    const res = await client.get<string[]>(PREFIX);
    return res.Data;
}

export async function getPipeline(name: string): Promise<PipelineDefinition> {
    const res = await client.get<PipelineDefinition>(`${PREFIX}/${enc(name)}`);
    return res.Data;
}

export async function savePipeline(pipeline: PipelineDefinition): Promise<void> {
    await client.post(PREFIX, pipeline);
}

export async function deletePipeline(name: string): Promise<void> {
    await client.delete(`${PREFIX}/${enc(name)}`);
}

/** Run a pipeline. Returns a JobId. */
export async function runPipeline(name: string, variables?: Record<string, unknown>): Promise<string> {
    const res = await client.post<{ JobId: string }>(`${PREFIX}/${enc(name)}/run`, variables ? { variables } : undefined);
    return res.Data.JobId;
}

/** Reads the latest executions, of one pipeline or of all, with their statuses named. */
export async function getExecutionHistory(name?: string, limit = 20): Promise<PipelineExecution[]> {
    const params = new URLSearchParams();
    if (name) { params.set('name', name); }
    params.set('limit', limit.toString());
    const res = await client.get<PipelineExecution[]>(`${PREFIX}/executions?${params}`);
    return (res.Data ?? []).map(normalizeExecution).filter(e => e !== undefined);
}

/** Reads one past execution; undefined when T-IA Connect sent none. */
export async function getExecution(id: string): Promise<PipelineExecution | undefined> {
    const res = await client.get<PipelineExecution>(`${PREFIX}/executions/${enc(id)}`);
    return normalizeExecution(res.Data);
}

export async function listTemplates(): Promise<PipelineTemplateSummary[]> {
    const res = await client.get<PipelineTemplateSummary[]>(`${PREFIX}/templates`);
    return res.Data;
}

/** Reads one template with the values it asks for. */
export async function getTemplate(id: string): Promise<PipelineTemplate> {
    const res = await client.get<PipelineTemplate>(`${PREFIX}/templates/${enc(id)}`, { namesUnder: 'Parameters' });
    return res.Data;
}

/**
 * Creates a pipeline from a template. T-IA Connect does not refuse a missing required parameter: it keeps `{{name}}` in
 * the pipeline, which then fails at each run. The caller must therefore give them all, under their exact names.
 */
export async function instantiateTemplate(
    templateId: string,
    pipelineName: string,
    parameters?: Record<string, string>,
): Promise<PipelineDefinition> {
    const res = await client.post<PipelineDefinition>(
        `${PREFIX}/templates/${enc(templateId)}/instantiate`,
        { pipelineName, parameters: parameters || {} }
    );
    return res.Data;
}

function enc(s: string): string {
    return encodeURIComponent(s);
}
