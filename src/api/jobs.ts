import { client } from './client';
import { JobStatus } from './types';
import { getSignalRClient } from './signalr';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const POLL_FALLBACK_INTERVAL_MS = 1000;
/** Re-read period while push messages are expected, in case one is lost or comes from another process. */
const PUSH_SAFETY_INTERVAL_MS = 3000;

interface JobCancellationToken {
    readonly isCancellationRequested: boolean;
    onCancellationRequested?: (listener: () => void) => { dispose(): unknown };
}

export class JobPollingCancelledError extends Error {
    constructor() {
        super('Job polling cancelled.');
        this.name = 'JobPollingCancelledError';
    }
}

export function isJobPollingCancellationError(error: unknown): error is JobPollingCancelledError {
    return error instanceof JobPollingCancelledError
        || (error instanceof Error && error.name === 'JobPollingCancelledError');
}

/** Raw job of T-IA Connect 3.x once its keys are capitalized; 2.x sent the texts in `Message` and `Error` directly. */
type RawJob = Partial<Omit<JobStatus, 'Status' | 'Error'>> & {
    Status: string;
    Id?: string;
    Description?: string;
    ProgressMessage?: string | null;
    ErrorMessage?: string | null;
    Error?: string | { Code?: string; Message?: string } | null;
};

/**
 * Reads one job. T-IA Connect 3.x describes a failure by an object (stable code and text) next to `errorMessage`; both
 * are reduced here to a text to show and a reason code, so no caller ever shows an object. The code repeated in
 * brackets at the head of the text is dropped. A job cancelled inside T-IA Connect ends without a result, so it is
 * reported as failed.
 */
export async function getJobStatus(jobId: string): Promise<JobStatus> {
    const res = await client.get<RawJob>(`/api/jobs/${encodeURIComponent(jobId)}`);
    const raw = res.Data;
    const detail = raw.Error && typeof raw.Error === 'object' ? raw.Error : undefined;
    const text = raw.ErrorMessage || detail?.Message || (typeof raw.Error === 'string' ? raw.Error : '');
    const message = raw.Message || raw.ProgressMessage || '';
    const cancelled = raw.Status === 'Cancelled';
    const failed = cancelled || raw.Status === 'Failed';
    return {
        ...raw,
        JobId: raw.JobId ?? raw.Id ?? jobId,
        Status: (cancelled ? 'Failed' : raw.Status) as JobStatus['Status'],
        Progress: raw.Progress ?? 0,
        CreatedAt: raw.CreatedAt ?? '',
        Message: message,
        Error: text.replace(/^\[[a-z0-9_]+\]\s*/, '')
            || (failed ? message || (cancelled ? 'The job was cancelled in T-IA Connect.' : 'The job failed in T-IA Connect.') : undefined),
        ReasonCode: detail?.Code,
    };
}

/** Wait for a job to complete using SignalR push notifications, with HTTP polling fallback */
export async function pollJob(
    jobId: string,
    onProgress?: (status: JobStatus) => void,
    intervalMs = POLL_FALLBACK_INTERVAL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cancellationToken?: JobCancellationToken,
): Promise<JobStatus> {
    const signalr = getSignalRClient();

    if (signalr.connected) {
        return waitJobViaSignalR(jobId, onProgress, timeoutMs, cancellationToken);
    }

    // Fallback: HTTP polling
    return pollJobHttp(jobId, onProgress, intervalMs, timeoutMs, cancellationToken);
}

/** Follows a job through push notifications, and re-reads it regularly so a missed message never blocks the user. */
function waitJobViaSignalR(
    jobId: string,
    onProgress: ((status: JobStatus) => void) | undefined,
    timeoutMs: number,
    cancellationToken?: JobCancellationToken,
): Promise<JobStatus> {
    return new Promise((resolve, reject) => {
        const signalr = getSignalRClient();
        let settled = false;
        let unsubscribe: (() => void) | null = null;
        const cancellationState: { subscription?: { dispose(): unknown } } = {};
        const cleanup = () => {
            unsubscribe?.();
            clearInterval(safetyTimer);
            cancellationState.subscription?.dispose();
        };

        const timer = setTimeout(() => {
            if (settled) { return; }
            settled = true;
            cleanup();
            reject(new Error(`Job ${jobId} timed out after ${timeoutMs / 1000}s.`));
        }, timeoutMs);

        cancellationState.subscription = cancellationToken?.onCancellationRequested?.(() => {
            if (settled) { return; }
            settled = true;
            clearTimeout(timer);
            cleanup();
            reject(new JobPollingCancelledError());
        });

        // The job may already be finished, and a push message may never arrive.
        const check = () => getJobStatus(jobId).then(status => {
            if (settled) { return; }
            onProgress?.(status);
            if (status.Status === 'Completed' || status.Status === 'Failed') {
                settled = true;
                clearTimeout(timer);
                cleanup();
                resolve(status);
            }
        }).catch(() => {});
        const safetyTimer = setInterval(check, PUSH_SAFETY_INTERVAL_MS);
        void check();

        const handler = (_hub: string, method: string, args: unknown[]) => {
            if (settled) { return; }
            if (cancellationToken?.isCancellationRequested) {
                settled = true;
                clearTimeout(timer);
                cleanup();
                reject(new JobPollingCancelledError());
                return;
            }

            const msgJobId = args[0] as string;
            if (msgJobId !== jobId) { return; }

            if (method === 'jobStatusChanged') {
                const statusStr = args[1] as string;
                if (!isJobStatusValue(statusStr)) { return; }
                const result = args[2];
                const description = args[3] as string | undefined;

                const status: JobStatus = {
                    JobId: jobId,
                    Status: statusStr,
                    Result: result,
                    Message: description || '',
                    Error: statusStr === 'Failed' ? (description || '') : undefined,
                    Progress: statusStr === 'Completed' ? 100 : 0,
                    CreatedAt: new Date().toISOString(),
                };
                onProgress?.(status);

                if (statusStr === 'Completed' || statusStr === 'Failed') {
                    settled = true;
                    clearTimeout(timer);
                    cleanup();
                    // Fetch final status via HTTP for complete data
                    getJobStatus(jobId).then(resolve).catch(() => resolve(status));
                }
            } else if (method === 'jobProgressChanged') {
                const percent = args[1] as number;
                const message = args[2] as string;
                onProgress?.({
                    JobId: jobId,
                    Status: 'Running',
                    Message: message || `${percent}%`,
                    Result: null,
                    Progress: Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0,
                    CreatedAt: new Date().toISOString(),
                });
            }
        };

        unsubscribe = signalr.onMessage(handler);
    });
}

function isJobStatusValue(value: string): value is JobStatus['Status'] {
    return value === 'Pending' || value === 'Running' || value === 'Completed' || value === 'Failed';
}

/** Fallback: poll job status via HTTP */
async function pollJobHttp(
    jobId: string,
    onProgress: ((status: JobStatus) => void) | undefined,
    intervalMs: number,
    timeoutMs: number,
    cancellationToken?: JobCancellationToken,
): Promise<JobStatus> {
    const deadline = Date.now() + timeoutMs;

    while (true) {
        if (cancellationToken?.isCancellationRequested) {
            throw new JobPollingCancelledError();
        }

        const status = await getJobStatus(jobId);
        onProgress?.(status);

        if (status.Status === 'Completed' || status.Status === 'Failed') {
            return status;
        }

        if (Date.now() > deadline) {
            throw new Error(`Job ${jobId} timed out after ${timeoutMs / 1000}s (last status: ${status.Status}).`);
        }

        await cancellableDelay(intervalMs, cancellationToken);
    }
}

function cancellableDelay(delayMs: number, cancellationToken?: JobCancellationToken): Promise<void> {
    if (cancellationToken?.isCancellationRequested) {
        return Promise.reject(new JobPollingCancelledError());
    }

    return new Promise((resolve, reject) => {
        const cancellationState: { subscription?: { dispose(): unknown } } = {};
        const timer = setTimeout(() => {
            cancellationState.subscription?.dispose();
            resolve();
        }, delayMs);
        cancellationState.subscription = cancellationToken?.onCancellationRequested?.(() => {
            clearTimeout(timer);
            cancellationState.subscription?.dispose();
            reject(new JobPollingCancelledError());
        });
    });
}
