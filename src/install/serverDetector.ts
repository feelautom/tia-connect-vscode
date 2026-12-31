import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getServerUrl } from '../utils/config';
import { log } from '../views/outputChannel';
import { getClientIdentityHeaders } from '../api/clientIdentity';
import { trackTelemetry } from '../telemetry/telemetry';

/** Entry of the instance registry, as T-IA Connect writes it. */
export interface InstanceInfo {
    Pid: number;
    Port: number;
    Url: string;
    InstanceId?: string;
    ProjectName?: string;
    /** "Broker" for the address clients must use; project processes have another role. Absent before 3.x. */
    Role?: string;
    Timestamp?: string;
}

/**
 * Reads the instance registry file written by T-IA Connect on startup.
 * Located at %APPDATA%\FeelAutomCorp\T-IA-Connect\instances.json
 * Processes that ended without cleaning the file are ignored and the broker is preferred, because project
 * processes serve only their own project. The registry address is a listening pattern such as "http://+:9000/",
 * which no client can open: the returned Url is always the local address of that port.
 * Returns null when nothing usable is listed.
 */
export function discoverRunningInstance(): InstanceInfo | null {
    try {
        const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
        const filePath = path.join(appData, 'FeelAutomCorp', 'T-IA-Connect', 'instances.json');
        if (!fs.existsSync(filePath)) return null;
        const raw = fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
        const instances = JSON.parse(raw) as InstanceInfo[];
        if (!Array.isArray(instances)) return null;
        const instance = instances
            .filter(item => Number.isInteger(item?.Port) && item.Port > 0 && item.Port < 65536 && isProcessAlive(item.Pid))
            .sort((a, b) => Number(b.Role === 'Broker') - Number(a.Role === 'Broker')
                || String(b.Timestamp ?? '').localeCompare(String(a.Timestamp ?? '')))[0];
        if (!instance) return null;
        return { ...instance, Url: `http://localhost:${instance.Port}` };
    } catch {
        return null;
    }
}

/** Tells whether a process exists, without touching it. EPERM means that it exists under another account. */
function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) { return false; }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

const DEFAULT_INSTALL_PATHS = [
    'C:\\Program Files\\FeelAutomCorp\\TiaConnect\\TiaPortalApi.App.exe',
    'C:\\Program Files\\FEELAUTOM\\TIA Connect\\TiaConnect.exe',
    'C:\\Program Files (x86)\\FEELAUTOM\\TIA Connect\\TiaConnect.exe',
];

export interface ServerStatus {
    /** Server is responding to health check */
    running: boolean;
    /** Server executable found on disk */
    installed: boolean;
    /** Path to the executable (if found) */
    exePath?: string;
}

/**
 * Silent detection used by the first-run path every few seconds: no log, no telemetry, no key sent. The server also
 * counts as running when it answers on another local port, which the connect command then offers to use.
 */
export async function probeServer(): Promise<ServerStatus> {
    let running = await isServerRunning();
    if (!running) {
        const instance = discoverRunningInstance();
        running = instance !== null && await isServerRunning(instance.Url);
    }
    return { running, ...isServerInstalled() };
}

/** Detect whether T-IA Connect server is running and/or installed, and record the result once at start-up. */
export async function detectServer(): Promise<ServerStatus> {
    const { running, installed, exePath } = await probeServer();

    log(`Server detection: running=${running}, installed=${installed}${exePath ? ` (${exePath})` : ''}`);

    void trackTelemetry('VSCode_DesktopDetected', { success: installed, mode: 'REST' });
    if (running) {
        void trackTelemetry('VSCode_DesktopConnected', { success: true, mode: 'REST' });
    } else if (installed) {
        void trackTelemetry('VSCode_DesktopConnectionFailed', { success: false, mode: 'REST', errorCode: 'offline' });
    }

    return { running, installed, exePath };
}

/**
 * Asks the public ping address of T-IA Connect. /api/health is not used: it needs a key and a project.
 * No key is sent. Any error, timeout (3 s) or redirect means "not running".
 */
export async function isServerRunning(serverUrl = getServerUrl()): Promise<boolean> {
    const url = serverUrl.replace(/\/+$/, '');
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3000);

        const resp = await fetch(`${url}/api/health/ping`, {
            headers: getClientIdentityHeaders(),
            redirect: 'error',
            signal: controller.signal,
        });
        clearTimeout(timeout);
        return resp.ok;
    } catch {
        return false;
    }
}

/** Check if the server executable exists on disk */
export function isServerInstalled(): { installed: boolean; exePath?: string } {
    for (const p of DEFAULT_INSTALL_PATHS) {
        if (fs.existsSync(p)) {
            return { installed: true, exePath: p };
        }
    }

    // Also check if there's a custom path in a known location
    const appDataPath = process.env.LOCALAPPDATA;
    if (appDataPath) {
        const candidates = [
            path.join(appDataPath, 'FeelAutomCorp', 'TiaConnect', 'TiaPortalApi.App.exe'),
            path.join(appDataPath, 'FEELAUTOM', 'TIA Connect', 'TiaConnect.exe'),
        ];
        for (const localPath of candidates) {
            if (fs.existsSync(localPath)) {
                return { installed: true, exePath: localPath };
            }
        }
    }

    // Check the user-configured path from settings
    try {
        const vscode = require('vscode');
        const configPath: string = vscode.workspace.getConfiguration('tiaConnect').get('executablePath', '');
        if (configPath && fs.existsSync(configPath)) {
            return { installed: true, exePath: configPath };
        }
    } catch {
        // Not in VS Code context
    }

    return { installed: false };
}
