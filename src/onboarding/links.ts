import * as vscode from 'vscode';

/**
 * Page that leads a user to T-IA Connect. A new visitor creates an account there and picks a plan; a customer already
 * signed in to the website is redirected to the dashboard that holds the download. The download API address itself is
 * never used: a browser without a session only gets a raw "Authentication required" answer from it.
 * The utm values are read by the website at registration and contain nothing about the user.
 * @param language VS Code display language; French gets the French page, anything else the English one.
 */
export function getTiaConnectUrl(language: string): string {
    const locale = language.toLowerCase().split('-')[0] === 'fr' ? 'fr' : 'en';
    return `https://t-ia-connect.com/${locale}/register?utm_source=vscode-extension&utm_medium=extension&utm_campaign=onboarding`;
}

/** Opens that page in the user's browser. */
export async function openTiaConnectPage(): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(getTiaConnectUrl(vscode.env.language), true));
}
