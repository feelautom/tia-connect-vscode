import * as vscode from 'vscode';
import { client } from '../api/client';
import { getOpenProjectPath, getProjectOverview } from '../api/project';
import { probeServer } from '../install/serverDetector';
import { isWorkspaceTrusted } from '../security/workspaceTrust';
import { CONTEXT_KEYS } from '../utils/constants';
import { getApiKey } from '../utils/config';
import { log } from '../views/outputChannel';

const CHECK_INTERVAL_MS = 5000;
/** Reading the project goes through the licensed API, so it is asked for less often than the free ping. */
const PROJECT_CHECK_INTERVAL_MS = 30000;
/** Asking which project is open is answered by T-IA Connect alone, without TIA Portal. */
const OPEN_PROJECT_CHECK_INTERVAL_MS = 10000;
/** One missed answer is common while TIA Portal is busy; two in a row mean that T-IA Connect was closed. */
const LOST_AFTER_FAILURES = 2;

/** Actions the monitor may trigger; it never prompts and never decides about the key or the licence. */
export interface SetupActions {
    /** T-IA Connect has just become reachable and a key is stored: connect without any dialog. */
    connectSilently(): Promise<void>;
    /** T-IA Connect stopped answering while connected. */
    connectionLost(): void;
    /** A project, or another project, was opened in T-IA Connect. */
    projectOpened(): void;
    /** The project shown by the extension is no longer open in T-IA Connect. */
    projectClosed(): void;
}

/**
 * Drives the first-run path: it watches whether T-IA Connect is installed and running, publishes the
 * context keys that tick the walkthrough and pick the panel's next action, and needs no VS Code restart. It only reads
 * well-known installation paths and the public ping address, sends no key to detect the server, and works only while
 * VS Code has the focus and the workspace is trusted.
 */
export class SetupMonitor implements vscode.Disposable {
    private timer: ReturnType<typeof setInterval> | undefined;
    private checking = false;
    private wasRunning = false;
    private failures = 0;
    private connected = false;
    private projectOpen = false;
    private autoConnect = true;
    private lastProjectCheck = 0;
    /** Path answered by T-IA Connect for the project on screen; undefined until the first reading. */
    private openPath: string | undefined;

    constructor(private readonly actions: SetupActions) {
        // Any refused call tells at once that the project was closed, without waiting for the next reading.
        client.onNoProject = () => this.noteProjectClosed();
    }

    /** Starts watching; the first check runs at once. Safe to call again after the workspace becomes trusted. */
    start(): void {
        this.timer ??= setInterval(() => void this.check(), CHECK_INTERVAL_MS);
        void this.check(true);
    }

    dispose(): void {
        if (this.timer) { clearInterval(this.timer); }
        this.timer = undefined;
        client.onNoProject = undefined;
    }

    /** Records an accepted connection, with or without an open project. */
    setConnected(projectOpen: boolean, path?: string): void {
        this.connected = true;
        this.autoConnect = true;
        this.failures = 0;
        this.wasRunning = true;
        this.lastProjectCheck = Date.now();
        this.setProjectOpen(projectOpen, path);
    }

    /**
     * Records the open project so that the last step ticks.
     * @param path its path when known, so that another project opened later is recognized.
     */
    setProjectOpen(open: boolean, path?: string): void {
        this.projectOpen = open;
        this.openPath = open ? path : undefined;
        publish(CONTEXT_KEYS.projectOpen, open);
    }

    /**
     * Records a disconnection. After a disconnection asked by the user the monitor must not reconnect by itself:
     * the user decides when to come back.
     */
    setDisconnected(byUser: boolean): void {
        this.connected = false;
        this.autoConnect = !byUser;
        this.setProjectOpen(false);
    }

    /** One detection pass. Overlapping passes are skipped; `force` ignores the window focus (start-up). */
    async check(force = false): Promise<void> {
        if (this.checking || !isWorkspaceTrusted() || (!force && !vscode.window.state.focused)) { return; }
        this.checking = true;
        try {
            const server = await probeServer();
            this.failures = server.running ? 0 : this.failures + 1;
            if (this.connected) {
                if (this.failures >= LOST_AFTER_FAILURES) {
                    log('T-IA Connect stopped answering.');
                    this.wasRunning = false;
                    this.setDisconnected(false);
                    this.actions.connectionLost();
                    publishServer(server.installed, false);
                } else if (server.running && !this.projectOpen && Date.now() - this.lastProjectCheck >= PROJECT_CHECK_INTERVAL_MS) {
                    this.lastProjectCheck = Date.now();
                    await this.checkProject();
                } else if (server.running && this.projectOpen && Date.now() - this.lastProjectCheck >= OPEN_PROJECT_CHECK_INTERVAL_MS) {
                    this.lastProjectCheck = Date.now();
                    await this.checkOpenProject();
                }
                return;
            }

            publishServer(server.installed, server.running);
            const justStarted = server.running && !this.wasRunning;
            this.wasRunning = server.running;
            if (justStarted && this.autoConnect && getApiKey()) { await this.actions.connectSilently(); }
        } finally {
            this.checking = false;
        }
    }

    /**
     * Notices that the project on screen was closed or replaced in T-IA Connect. A difference is confirmed by reading
     * the project itself, whose refusal reports the closing through the client; the new path is then remembered, so a
     * difference in writing alone is confirmed only once. An unreadable answer changes nothing.
     */
    private async checkOpenProject(): Promise<void> {
        try {
            const path = await getOpenProjectPath();
            // Windows paths: letter case never distinguishes two projects.
            if (path === undefined || path.toLowerCase() === this.openPath?.toLowerCase()) { return; }
            const overview = await getProjectOverview();
            const changed = overview?.Path?.toLowerCase() !== this.openPath?.toLowerCase();
            this.openPath = path;
            if (overview?.Name && changed) { this.actions.projectOpened(); }
        } catch {
            // No project any more (already reported), or a failure that the next user action will show.
        }
    }

    /** Reports the closing once; without a known open project a refusal is the normal state. */
    private noteProjectClosed(): void {
        if (!this.connected || !this.projectOpen) { return; }
        log('The project is no longer open in T-IA Connect.');
        this.setProjectOpen(false);
        this.actions.projectClosed();
    }

    /** Looks for a project opened from TIA Portal or T-IA Connect; no project is a normal answer and stays silent. */
    private async checkProject(): Promise<void> {
        try {
            if ((await getProjectOverview())?.Name) { this.actions.projectOpened(); }
        } catch {
            // Still no project, or a refusal that the next user action will report.
        }
    }
}

/** Publishes the two server states; an installed server can be found running without its files being readable. */
export function publishServer(installed: boolean, running: boolean): void {
    const present = installed || running;
    publish(CONTEXT_KEYS.serverInstalled, present);
    publish(CONTEXT_KEYS.serverNotInstalled, !present);
    publish(CONTEXT_KEYS.serverRunning, running);
    publish(CONTEXT_KEYS.serverNotRunning, !running);
    publish(CONTEXT_KEYS.setupChecked, true);
}

/** Sets one VS Code context key. */
export function publish(key: string, value: boolean): void {
    void vscode.commands.executeCommand('setContext', key, value);
}
