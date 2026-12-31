import { client } from './client';
import { TiaApiError } from './errors';
import { ProjectOverview, DeviceInfo, LicenseFeatures, PlcSimStatus } from './types';

export async function getProjectOverview(): Promise<ProjectOverview> {
    const res = await client.get<ProjectOverview>('/api/projects/overview');
    const data = res.Data;
    // Normalize: API returns ProjectName/ProjectPath, we also expose as Name/Path
    if (data && !data.Name && data.ProjectName) {
        data.Name = data.ProjectName;
    }
    if (data && !data.Path && data.ProjectPath) {
        data.Path = data.ProjectPath;
    }
    return data;
}

/**
 * Path of the project selected in T-IA Connect, '' when none is open, or undefined when it cannot be told: a project
 * being opened or closed, or a version without this address. Answered by T-IA Connect alone, without asking TIA Portal,
 * so it can be read regularly.
 */
export async function getOpenProjectPath(): Promise<string | undefined> {
    const res = await client.get<Array<{ IsActive?: boolean; ProjectPath?: string | null; ProjectTransition?: string | null }>>('/api/instances');
    const active = Array.isArray(res.Data) ? res.Data.find(instance => instance.IsActive) : undefined;
    if (!active || (active.ProjectTransition && active.ProjectTransition !== 'none')) { return undefined; }
    return active.ProjectPath ?? '';
}

/**
 * What identifies a project for the files kept on this PC: its path, or its name when the path is hidden from the key.
 * Two projects can hold the same device and block names, so these names never identify a block alone.
 */
export function projectKey(overview: Pick<ProjectOverview, 'Path' | 'Name'>): string {
    return overview.Path || overview.Name || '';
}

/** Same project: Windows paths ignore case and accept both separators. An unknown project ('') equals nothing. */
export function isSameProject(a: string | undefined, b: string | undefined): boolean {
    const canonical = (value: string) => value.replace(/\//g, '\\').toLowerCase();
    return !!a && !!b && canonical(a) === canonical(b);
}

/**
 * Reads the project open now, as {@link projectKey} gives it, or '' when none is open. The quick answer of T-IA Connect
 * is used first; the full overview is read only when it says nothing. Throws when neither can be read, so a caller
 * that is about to write in the project must stop.
 */
export async function readOpenProject(): Promise<string> {
    const path = await getOpenProjectPath().catch(() => undefined);
    if (path) { return path; }
    const overview = await getProjectOverview();
    return overview ? projectKey(overview) : '';
}

/** One entry of GET /api/instances. Its identifier and port are opaque: they are sent back exactly as received. */
interface InstanceInfo {
    InstanceId: string;
    Port: number;
    IsBroker?: boolean;
    IsActive?: boolean;
    Selectable?: boolean;
    HealthStatus?: string | null;
    ProjectName?: string | null;
    ProjectPath?: string | null;
    ProjectTransition?: string | null;
}

/** Reads the instances; undefined from a T-IA Connect that does not know this address. Other failures are thrown. */
async function listInstances(): Promise<InstanceInfo[] | undefined> {
    try {
        const { Data } = await client.get<InstanceInfo[]>('/api/instances');
        return Array.isArray(Data) ? Data : [];
    } catch (error) {
        if (error instanceof TiaApiError && error.status === 404) { return undefined; }
        throw error;
    }
}

/**
 * Makes sure T-IA Connect has a project instance selected, which its broker requires before it opens a project or
 * extracts an archive. Keeps the selected instance unless it holds a project; otherwise takes a free one,
 * and starts one only when there is none, because the licence limits their number. "ready" tells that an instance holds
 * a project even when its path is hidden from this key. Call it after the open project was closed. Throws with the
 * reason given by T-IA Connect, such as the limit of open projects.
 */
export async function ensureProjectInstance(): Promise<void> {
    const instances = await listInstances();
    if (!instances) { return; }
    // The selected instance may still be "closing": T-IA Connect accepts an opening then. Waiting would lose the
    // instance, since one started by the window of T-IA Connect stays so about 30 s and is then stopped.
    if (instances.some(i => i.IsActive && !i.IsBroker && i.HealthStatus !== 'ready')) { return; }

    // Without a transition state, the instance belongs to another T-IA Connect process, which cannot be selected here.
    const free = instances.find(i => !i.IsBroker && i.Selectable && i.ProjectTransition === 'none'
        && !i.ProjectName && !i.ProjectPath && i.HealthStatus !== 'ready');
    const target = free ?? (await client.post<InstanceInfo>('/api/project-instances/actions/start')).Data;
    await client.post('/api/project-instances/actions/select', { InstanceId: target.InstanceId, Port: target.Port });
}

export async function listDevices(): Promise<DeviceInfo[]> {
    const res = await client.get<DeviceInfo[]>('/api/projects/devices');
    return res.Data;
}

export async function getLicenseFeatures(): Promise<LicenseFeatures> {
    const res = await client.get<LicenseFeatures>('/api/license/features');
    return res.Data;
}

export async function getPlcSimStatus(): Promise<PlcSimStatus> {
    const res = await client.get<PlcSimStatus>('/api/simulation/status');
    return res.Data;
}

export interface ProjectFile {
    Name: string;
    Path: string;
    Extension: string;
    Size: number;
    LastModified: string;
}

export interface ProjectHistoryEntry {
    Path: string;
    LastOpened: string;
}

export async function listProjectFiles(): Promise<ProjectFile[]> {
    const res = await client.get<ProjectFile[]>('/api/projects/files');
    return res.Data ?? [];
}

export async function getProjectHistory(): Promise<ProjectHistoryEntry[]> {
    const res = await client.get<ProjectHistoryEntry[]>('/api/projects/history');
    return res.Data ?? [];
}

export async function openProject(path: string): Promise<string> {
    const res = await client.post<{ JobId: string }>('/api/projects/actions/open', { Path: path });
    return res.Data.JobId;
}

/**
 * Asks T-IA Connect to close the open project and returns the job to follow. Without a choice, a project with unsaved
 * changes stays open and the job fails with the reason `open_project_modified`; `discard` loses these changes, so it
 * needs an explicit answer of the user.
 */
export async function closeProject(unsaved?: 'save' | 'discard'): Promise<string> {
    const option = unsaved === 'save' ? '?saveModifiedProject=true' : unsaved === 'discard' ? '?discardModifiedProject=true' : '';
    const res = await client.post<{ JobId: string }>(`/api/projects/actions/close${option}`);
    return res.Data.JobId;
}

export async function retrieveProject(archivePath: string, targetDirectory: string): Promise<string> {
    const res = await client.post<{ JobId: string }>('/api/projects/actions/create-from-archive', {
        ArchivePath: archivePath,
        TargetDirectory: targetDirectory,
    });
    return res.Data.JobId;
}
