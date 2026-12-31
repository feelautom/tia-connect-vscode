import * as vscode from 'vscode';
import { collectSupportDiagnostic, formatSupportDiagnostic } from '../diagnostics/supportDiagnostic';

/** Registers the diagnostic command, available even in a restricted workspace because its report is redacted. */
export function registerDiagnosticCommands(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('tiaConnect.diagnostic', () => runDiagnosticCommand()),
    );
}

/** Shows the redacted report in an editor and offers to copy it; a failure is reported without its details. */
export async function runDiagnosticCommand(): Promise<void> {
    let report: string;
    try {
        report = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: vscode.l10n.t('Collecting T-IA Connect diagnostic...'),
                cancellable: false,
            },
            async () => formatSupportDiagnostic(await collectSupportDiagnostic()),
        );
    } catch {
        vscode.window.showErrorMessage(vscode.l10n.t('T-IA Connect diagnostic could not be generated.'));
        return;
    }

    const document = await vscode.workspace.openTextDocument({
        content: report,
        language: 'markdown',
    });
    await vscode.window.showTextDocument(document, { preview: true });

    void offerReportCopy(report);
}

export async function offerReportCopy(report: string): Promise<void> {
    try {
        const copy = vscode.l10n.t('Copy Report');
        const choice = await vscode.window.showInformationMessage(
            vscode.l10n.t('T-IA Connect diagnostic report generated.'),
            copy,
        );
        if (choice === copy) {
            await vscode.env.clipboard.writeText(report);
            vscode.window.showInformationMessage(vscode.l10n.t('Diagnostic report copied.'));
        }
    } catch {
        vscode.window.showErrorMessage(vscode.l10n.t('Diagnostic report could not be copied.'));
    }
}
