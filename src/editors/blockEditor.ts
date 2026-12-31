import * as path from 'path';
import * as vscode from 'vscode';
import { getBlockContent, importAndGenerate, compileBlock, exportBlockSource } from '../api/blocks';
import { errorMessage } from '../api/errors';
import { getOpenProjectPath, isSameProject, projectKey, readOpenProject } from '../api/project';
import { openLadWebview } from './ladWebview';
import { BlockFileManager } from './blockFileManager';
import { BlockMetadata, ProjectOverview } from '../api/types';
import { OriginalContentProvider } from '../providers/originalContentProvider';
import { TiaTreeItem } from '../providers/projectTreeProvider';
import { getAutoReimport, getAutoCompile, getAutoSaveInterval, getExcludeFromReimport } from '../utils/config';
import { EDITABLE_LANGUAGES } from '../utils/constants';
import { parseCompilerRefusal } from '../utils/diagnosticMapper';
import { log, logError, showOutput } from '../views/outputChannel';
import { updateDiagnostics, clearDiagnostics } from '../views/diagnostics';
import { l10n } from 'vscode';
import { showBackgroundStatus } from '../utils/notifications';
import { setTabProject } from '../utils/singleOpening';

export class BlockEditor {
    private fileManager = new BlockFileManager();
    private saveListener: vscode.Disposable | undefined;
    private willSaveListener: vscode.Disposable | undefined;
    private configListener: vscode.Disposable | undefined;
    private reimportInProgress = new Set<string>();
    private manualSavePaths = new Set<string>();
    /** Files being written by the safety save, which VS Code announces with the same reason as Ctrl+S. */
    private safetySavePaths = new Set<string>();
    /** Last text saved with Ctrl+S while the same file was being imported: it is sent when that import ends. */
    private savedDuringImport = new Map<string, string>();
    private autoSaveTimer: NodeJS.Timeout | undefined;

    private _onBlockReimported = new vscode.EventEmitter<void>();
    /** Fires after a successful block reimport (signals tree to refresh) */
    readonly onBlockReimported = this._onBlockReimported.event;

    private originalProvider: OriginalContentProvider | undefined;

    /** Project shown in the explorer, as `projectKey` gives it. */
    private project: string | undefined;

    /** Sets the project the next blocks and tabs belong to. Files of the previous one stay, since their tabs may hold unsaved text. */
    setProject(project: string): void {
        this.project = project;
        setTabProject(project);
    }

    /** True when `project` is the one open in T-IA Connect now, which the explorer may not know yet. Throws when it cannot be read. */
    private async isStillOpen(project: string | undefined): Promise<boolean> {
        return isSameProject(project, await readOpenProject());
    }

    /** Set the original content provider for QuickDiff gutter decorations */
    setOriginalContentProvider(provider: OriginalContentProvider): void {
        this.originalProvider = provider;
    }

    /** Starts listening to saves and settings, and starts the safety save. Only a save asked by the user may reach TIA Portal. */
    activate(context: vscode.ExtensionContext): void {
        // Track manual saves (Ctrl+S) vs auto-saves
        this.willSaveListener = vscode.workspace.onWillSaveTextDocument((e) => {
            const file = e.document.uri.fsPath;
            // Each save states its own origin: a mark left by an older Ctrl+S that sent nothing must not send this one.
            this.manualSavePaths.delete(file);
            // An automatic save of VS Code can fall between the request of a safety save and its announcement: it must
            // leave the mark in place, otherwise the safety save would pass for a Ctrl+S.
            if (e.reason !== vscode.TextDocumentSaveReason.Manual) { return; }
            // Taken out at the first announcement: a Ctrl+S that follows at once still counts.
            if (this.safetySavePaths.delete(file)) { return; }
            this.manualSavePaths.add(file);
        });
        this.saveListener = vscode.workspace.onDidSaveTextDocument(
            (doc) => this.onDocumentSaved(doc)
        );
        // React to setting changes
        this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('tiaConnect.autoSaveInterval')) {
                this.startAutoSaveTimer();
            }
        });
        context.subscriptions.push(this.willSaveListener, this.saveListener, this.configListener);
        this.startAutoSaveTimer();
    }

    /** Start/restart the auto-save timer based on settings */
    private startAutoSaveTimer(): void {
        if (this.autoSaveTimer) {
            clearInterval(this.autoSaveTimer);
            this.autoSaveTimer = undefined;
        }

        const minutes = getAutoSaveInterval();
        if (minutes <= 0) {
            log('Auto-save disabled.');
            return;
        }

        log(`Auto-save enabled: every ${minutes} minute(s).`);
        this.autoSaveTimer = setInterval(() => {
            this.autoSaveAllDirtyBlocks();
        }, minutes * 60 * 1000);
    }

    /**
     * Saves the open block files that were changed, as a safety copy: nothing is sent to TIA Portal. VS Code gives the
     * reason Manual to a save asked by an extension, so each file is marked first.
     */
    private autoSaveAllDirtyBlocks(): void {
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.isDirty && this.fileManager.isManagedFile(doc.uri.fsPath)) {
                const file = doc.uri.fsPath;
                this.safetySavePaths.add(file);
                // The mark must not outlive a save that VS Code never announced: it would swallow the next Ctrl+S.
                void Promise.resolve(doc.save())
                    .then(saved => log(saved ? `Auto-saved ${doc.fileName}` : `Auto-save refused by VS Code: ${doc.fileName}`), err => logError(`Auto-save failed for ${doc.fileName}`, err))
                    .finally(() => this.safetySavePaths.delete(file));
            }
        }
    }

    /** Throws the reason to show when `project` is not the open one: the explorer is late, and so is the block it offers. */
    private async requireOpen(project: string | undefined): Promise<void> {
        if (!await this.isStillOpen(project)) {
            throw new Error(l10n.t('The project shown here is not the one open in T-IA Connect. Refresh the project explorer, then open the block again.'));
        }
    }

    /** Reads again the open blocks of the open project. Tabs of another project, and text not in TIA Portal, stay as they are. */
    async refreshOpenBlocks(): Promise<void> {
        for (const doc of vscode.workspace.textDocuments) {
            if (!this.fileManager.isManagedFile(doc.uri.fsPath)) { continue; }
            if (this.reimportInProgress.has(doc.uri.fsPath)) { continue; }

            const meta = this.fileManager.readMetadata(doc.uri.fsPath);
            if (!meta || !isSameProject(meta.project, this.project)) { continue; }
            if (this.fileManager.hasUnsentText(doc.uri.fsPath)) { continue; }

            try {
                const { content } = await this.fetchBlockContent(meta.deviceName, meta.blockName, meta.language);
                if (!await this.isStillOpen(meta.project)) { return; }
                const currentContent = doc.getText();
                if (content !== currentContent && !doc.isDirty) {
                    // File not dirty — overwrite silently
                    this.fileManager.writeBlock(meta.deviceName, meta.blockName, meta.language, content, undefined, meta.project);
                    log(`[Copilot] Refreshed open block ${meta.blockName}`);
                } else if (content !== currentContent && doc.isDirty) {
                    log(`[Copilot] Block ${meta.blockName} changed on server but editor has unsaved changes, skipped`);
                }
            } catch {
                // Block may have been deleted or renamed — ignore
            }
        }
    }

    /** Open a block for editing in VS Code */
    async openBlock(item: TiaTreeItem): Promise<void> {
        if (!item.deviceName || !item.blockName || !item.language) {
            vscode.window.showErrorMessage(l10n.t('Cannot open this block: missing metadata.'));
            return;
        }

        const isEditable = EDITABLE_LANGUAGES.includes(item.language.toUpperCase() as any);

        try {
            await vscode.window.withProgress(
                { location: { viewId: 'tiaProjectExplorer' }, title: l10n.t('Loading {0}...', item.blockName) },
                async () => {
                    if (isEditable) {
                        await this.openEditableBlock(item);
                    } else {
                        await this.openReadOnlyBlock(item);
                    }
                }
            );
        } catch (err) {
            logError(`Failed to open block ${item.blockName}`, err);
            vscode.window.showErrorMessage(l10n.t('Failed to open block: {0}', err instanceof Error ? err.message : String(err)));
        }
    }

    /**
     * Shows the file kept with text that is not in TIA Portal, says so, and offers the version of TIA Portal instead. The
     * question does not block: until it is answered, and if it is dismissed, the text of the user stays.
     */
    private async showUnsentText(item: TiaTreeItem, filePath: string, project: string | undefined): Promise<void> {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(filePath));
        log(`Opened block ${item.blockName} with its text that is not in TIA Portal`);
        const replace = l10n.t('Use the TIA Portal version');
        void Promise.resolve(vscode.window.showWarningMessage(
            l10n.t('Block "{0}": this tab shows the text you saved in VS Code, which is not in TIA Portal.', item.blockName!), replace,
        )).then(choice => choice === replace ? this.useTiaVersion(item, filePath, project) : undefined);
    }

    /**
     * Replaces the kept text by the one of TIA Portal, after the user asked for it. Text typed while TIA Portal was being
     * read was not part of that choice: nothing is replaced and the question comes back. Never throws: a failure is shown
     * and the text stays.
     */
    private async useTiaVersion(item: TiaTreeItem, filePath: string, project: string | undefined): Promise<void> {
        try {
            const givenUp = (await vscode.workspace.openTextDocument(filePath)).getText();
            const { content, modifiedDate } = await this.fetchBlockContent(item.deviceName!, item.blockName!, item.language!);
            await this.requireOpen(project);
            const doc = await vscode.workspace.openTextDocument(filePath);
            await vscode.window.showTextDocument(doc);
            // Nothing may be awaited between this check and the replacement: the user could type in between.
            if (doc.getText() !== givenUp) {
                await this.showUnsentText(item, filePath, project);
                return;
            }
            this.fileManager.writeBlock(item.deviceName!, item.blockName!, item.language!, content, modifiedDate, project, true);
            this.originalProvider?.setOriginal(filePath, content);
            // A tab that was not saved would otherwise keep showing the text that was given up.
            await vscode.commands.executeCommand('workbench.action.files.revert');
        } catch (err) {
            logError(`Failed to open block ${item.blockName}`, err);
            vscode.window.showErrorMessage(l10n.t('Failed to open block: {0}', err instanceof Error ? err.message : String(err)));
        }
    }

    /**
     * Opens an SCL or STL block for editing, with the text of the user when it is not in TIA Portal. Throws when the block
     * cannot be read or when another project was opened meanwhile.
     */
    private async openEditableBlock(item: TiaTreeItem): Promise<void> {
        const project = this.project;
        const keptPath = this.fileManager.getBlockFilePath(item.deviceName!, item.blockName!, item.language!, project);
        if (this.fileManager.hasUnsentText(keptPath)) {
            await this.requireOpen(project);
            await this.showUnsentText(item, keptPath, project);
            return;
        }
        // Check cache first — if block was preloaded, open instantly
        if (this.fileManager.hasCachedBlock(item.deviceName!, item.blockName!, item.language!, project)) {
            await this.requireOpen(project);
            const filePath = this.fileManager.getBlockFilePath(item.deviceName!, item.blockName!, item.language!, project);
            const doc = await vscode.workspace.openTextDocument(filePath);
            await vscode.window.showTextDocument(doc);
            log(`Opened block ${item.blockName} from cache`);
            return;
        }

        const { content, modifiedDate } = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: l10n.t('Loading {0}...', item.blockName!) },
            () => this.fetchBlockContent(item.deviceName!, item.blockName!, item.language!),
        );
        // Checked after the reading: the text could come from a project opened in T-IA Connect in the meantime.
        await this.requireOpen(project);

        const filePath = this.fileManager.writeBlock(
            item.deviceName!,
            item.blockName!,
            item.language!,
            content,
            modifiedDate,
            project
        );
        // The file may have been saved during the reading: it was then left as it is.
        if (this.fileManager.hasUnsentText(filePath)) {
            await this.showUnsentText(item, filePath, project);
            return;
        }

        // Store original content for QuickDiff gutter decorations
        this.originalProvider?.setOriginal(filePath, content);

        const doc = await vscode.workspace.openTextDocument(filePath);
        await vscode.window.showTextDocument(doc);
        log(`Opened block ${item.blockName} from ${item.deviceName}`);
    }

    /** Fetch block source content from server */
    private async fetchBlockContent(deviceName: string, blockName: string, language: string): Promise<{ content: string; modifiedDate?: string }> {
        const dto = await getBlockContent(deviceName, blockName);

        if (dto.SourceText) {
            return { content: dto.SourceText, modifiedDate: dto.ModifiedDate };
        }

        try {
            const source = await exportBlockSource(deviceName, blockName);
            if (source) {
                log(`Got source via export-source for ${blockName}`);
                return { content: source, modifiedDate: dto.ModifiedDate };
            }
        } catch {
            log(`export-source not available for ${blockName}, trying RawXml fallback.`);
        }

        if (dto.RawXml && language.toUpperCase() !== 'STL') {
            log(`No SourceText for ${blockName}, showing RawXml as fallback.`);
            return { content: dto.RawXml, modifiedDate: dto.ModifiedDate };
        }

        throw new Error(vscode.l10n.t('No source code available for {0}. The block may need compilation first.', blockName));
    }

    /**
     * Reads the SCL and STL blocks of a project in the background, so that they open at once. Stops as soon as this
     * project is no longer the open one, or when T-IA Connect cannot tell quickly: a block is then read when opened.
     */
    async preloadBlocks(overview: ProjectOverview): Promise<void> {
        const devices = overview.Devices || [];
        const project = projectKey(overview);
        let count = 0;

        for (const dev of devices) {
            const blocks = dev.Blocks || [];
            for (const block of blocks) {
                if (!block.Language) { continue; }
                const lang = block.Language.toUpperCase();
                if (!EDITABLE_LANGUAGES.includes(lang as any)) { continue; }
                if (this.fileManager.hasCachedBlock(dev.Name, block.Name, block.Language, project)) { continue; }
                if (!isSameProject(project, this.project)) { return; }

                try {
                    const { content, modifiedDate } = await this.fetchBlockContent(dev.Name, block.Name, block.Language);
                    // The project may have changed during the reading, here or only in T-IA Connect.
                    if (!isSameProject(project, this.project) || !isSameProject(project, await getOpenProjectPath())) { return; }
                    this.fileManager.writeBlock(dev.Name, block.Name, block.Language, content, modifiedDate, project);
                    count++;
                    log(`Preloaded ${block.Name} (${count})`);
                } catch {
                    // Skip blocks that fail to preload
                }
            }
        }

        if (count > 0) {
            log(`Preloaded ${count} block(s) in background.`);
        }
    }

    /** Open LAD/FBD/GRAPH block as Webview with SVG rendering */
    private async openReadOnlyBlock(item: TiaTreeItem): Promise<void> {
        await openLadWebview(item.deviceName!, item.blockName!, item.language!);
    }

    /**
     * Handles a saved document: only a manual save (Ctrl+S) of an SCL block is sent to TIA Portal. An STL block is never
     * sent, and a message says so, as for a file whose origin is lost. A save made during the import of the same file is
     * sent after it. Skipped without a message: other files and excluded blocks.
     */
    private async onDocumentSaved(doc: vscode.TextDocument): Promise<void> {
        const key = doc.uri.fsPath;

        // Only reimport on manual save (Ctrl+S), ignore auto-save and focus-out saves. The mark is used up in every case.
        if (!this.manualSavePaths.delete(key)) { return; }
        if (!getAutoReimport()) { return; }

        if (!this.fileManager.isManagedFile(key)) { return; }

        const meta = this.fileManager.readMetadata(key);
        if (!meta) {
            vscode.window.showErrorMessage(l10n.t('Block "{0}" was not sent to TIA Portal: the project of this file is not known. Your text stays in this tab. Open the block again from the project explorer.', path.basename(key, path.extname(key))));
            return;
        }
        if (!EDITABLE_LANGUAGES.includes(meta.language.toUpperCase() as any)) { return; }

        // Skip if block is excluded from reimport
        const excluded = getExcludeFromReimport();
        if (excluded.some(name => name.toLowerCase() === meta.blockName.toLowerCase())) {
            log(`Block "${meta.blockName}" is excluded from auto-reimport (setting).`);
            return;
        }

        // Two imports of the same block must not overlap: the last text saved waits for the end of the current one.
        if (this.reimportInProgress.has(key)) {
            this.savedDuringImport.set(key, doc.getText());
            log(`Reimport already in progress for ${meta.blockName}: the text just saved will follow.`);
            return;
        }

        // T-IA Connect hands every source text to TIA Portal as SCL, so an STL one is always refused with errors that
        // mislead. Saying it beats sending a text that cannot succeed.
        if (meta.language.toUpperCase() === 'STL') {
            log(`Not sent to TIA Portal: ${meta.blockName} is an STL block.`);
            vscode.window.showWarningMessage(l10n.t('Block "{0}" was not changed in TIA Portal: T-IA Connect cannot save STL blocks yet. Edit it in TIA Portal. Your text stays in this tab.', meta.blockName));
            return;
        }

        this.doReimport(doc, meta, key);
    }

    /**
     * Extract block name from SCL source header.
     * Matches: FUNCTION "Name", FUNCTION_BLOCK "Name", DATA_BLOCK "Name", ORGANIZATION_BLOCK "Name"
     */
    private extractBlockNameFromSource(source: string): string | undefined {
        const match = source.match(/^\s*(?:FUNCTION_BLOCK|FUNCTION|DATA_BLOCK|ORGANIZATION_BLOCK)\s+"([^"]+)"/im);
        return match?.[1];
    }

    /**
     * Refuses, with a message, to send a file to a project it does not come from. Returns true when it may be sent.
     * Throws when the open project cannot be read: sending would then be a guess.
     */
    private async mayBeSent(meta: BlockMetadata): Promise<boolean> {
        if (await this.isStillOpen(meta.project)) { return true; }
        log(`Reimport refused: ${meta.blockName} comes from "${meta.project ?? 'an unknown project'}", which is not the open project.`);
        vscode.window.showErrorMessage(meta.project
            ? l10n.t('Block "{0}" was not sent to TIA Portal: this file belongs to another project. Your text stays in this tab.', meta.blockName)
            : l10n.t('Block "{0}" was not sent to TIA Portal: the project of this file is not known. Your text stays in this tab. Open the block again from the project explorer.', meta.blockName));
        return false;
    }

    /**
     * Sends a saved block to TIA Portal, only if its own project is open, after the user confirmed a changed name or a block modified meanwhile. A refused
     * source leaves the project unchanged; its compiler messages are then marked on the lines of the file.
     * Another text saved during the import is sent right after it, whatever the result of the first one.
     * Never throws: every failure is shown to the user.
     */
    private async doReimport(doc: vscode.TextDocument, meta: BlockMetadata, key: string, content = doc.getText()): Promise<void> {
        this.reimportInProgress.add(key);
        log(`Reimporting ${meta.blockName} to ${meta.deviceName}...`);

        try {
            if (!await this.mayBeSent(meta)) { return; }

            // Safety check: verify the block name in source matches the expected block
            const sourceBlockName = this.extractBlockNameFromSource(content);
            if (sourceBlockName && sourceBlockName !== meta.blockName) {
                const choice = await vscode.window.showWarningMessage(
                    l10n.t('Block name mismatch: source declares "{0}" but you are editing "{1}". Reimporting will create a NEW block "{0}" instead of updating "{1}".', sourceBlockName, meta.blockName),
                    l10n.t('Reimport Anyway'),
                    l10n.t('Cancel')
                );
                if (choice !== l10n.t('Reimport Anyway')) {
                    log(`Reimport cancelled: name mismatch (source="${sourceBlockName}", expected="${meta.blockName}")`);
                    this.reimportInProgress.delete(key);
                    return;
                }
            }

            // Check for concurrent modification in TIA Portal
            if (meta.modifiedDate) {
                try {
                    const current = await getBlockContent(meta.deviceName, meta.blockName);
                    if (current.ModifiedDate && current.ModifiedDate !== meta.modifiedDate) {
                        const choice = await vscode.window.showWarningMessage(
                            l10n.t('Block "{0}" was modified in TIA Portal since you opened it. Reimporting will overwrite those changes.', meta.blockName),
                            l10n.t('Overwrite'),
                            l10n.t('Cancel')
                        );
                        if (choice !== l10n.t('Overwrite')) {
                            log(`Reimport cancelled: block modified in TIA Portal (opened: ${meta.modifiedDate}, current: ${current.ModifiedDate})`);
                            this.reimportInProgress.delete(key);
                            return;
                        }
                    }
                } catch {
                    // If we can't check, proceed anyway
                }
            }

            // Again just before writing: a question above can stay on screen while another project is opened.
            if (!await this.mayBeSent(meta)) { return; }
            const res = await importAndGenerate(meta.deviceName, content, `${meta.blockName}_vscode`);

            if (res.Success) {
                this.fileManager.markSent(key, content);
                clearDiagnostics(doc.uri);
                showBackgroundStatus(l10n.t('Block {0} reimported successfully.', meta.blockName));
                log(`Reimport OK: ${meta.blockName}`);
                // Update QuickDiff original to current content (now synced with TIA)
                this.originalProvider?.setOriginal(key, content);
                this._onBlockReimported.fire();

                if (getAutoCompile()) {
                    await this.autoCompile(meta.deviceName, meta.blockName, doc.uri);
                }
            } else {
                vscode.window.showWarningMessage(l10n.t('Reimport warning: {0}', res.Message));
                log(`Reimport warning: ${res.Message}`);
            }
        } catch (err) {
            logError(`Reimport failed for ${meta.blockName}`, err);
            // An empty list also removes the marks of the previous attempt, which no longer match the text.
            updateDiagnostics(doc.uri, parseCompilerRefusal(errorMessage(err)), content);
            showOutput();
            vscode.window.showErrorMessage(l10n.t('Reimport failed: {0}', err instanceof Error ? err.message : String(err)));
        } finally {
            this.reimportInProgress.delete(key);
            const next = this.savedDuringImport.get(key);
            this.savedDuringImport.delete(key);
            if (next !== undefined && next !== content) {
                void this.doReimport(doc, this.fileManager.readMetadata(key) ?? meta, key, next);
            }
        }
    }

    /**
     * Compiles a block that was just imported and marks its messages in the open file, or clears the old marks when
     * there is none. Never throws: errors found and a refused compilation are both shown to the user.
     */
    private async autoCompile(deviceName: string, blockName: string, fileUri?: vscode.Uri): Promise<void> {
        try {
            log(`Auto-compiling ${blockName}...`);
            const result = await compileBlock(deviceName, blockName);

            // Update diagnostics in editor
            if (fileUri && result.Messages?.length) {
                updateDiagnostics(fileUri, result.Messages, undefined, blockName);
            } else if (fileUri) {
                clearDiagnostics(fileUri);
            }

            const msg = `${blockName}: ${result.ErrorCount} error(s), ${result.WarningCount} warning(s)`;
            log(msg);

            for (const m of result.Messages ?? []) {
                log(`  [${m.ErrorLevel}] ${m.Path}: ${m.Description}`);
            }

            if (result.ErrorCount > 0) {
                showOutput();
                vscode.window.showWarningMessage(msg);
            }
        } catch (err) {
            // The block is saved in TIA Portal but does not compile: the user must know, not only the log.
            logError('Auto-compile failed', err);
            vscode.window.showWarningMessage(l10n.t('{0} was saved in TIA Portal but did not compile: {1}', blockName, err instanceof Error ? err.message : String(err)));
        }
    }

    /**
     * Stops listening and removes the block files. VS Code also calls this on a reload, so two kinds of files stay: those
     * whose text is not in TIA Portal, and those of tabs not saved yet, which VS Code restores and which must still be
     * sendable.
     */
    dispose(): void {
        if (this.autoSaveTimer) { clearInterval(this.autoSaveTimer); }
        this.configListener?.dispose();
        this.willSaveListener?.dispose();
        this.saveListener?.dispose();
        this.fileManager.cleanup(new Set((vscode.workspace.textDocuments ?? []).filter(doc => doc.isDirty).map(doc => doc.uri.fsPath)));
    }
}
