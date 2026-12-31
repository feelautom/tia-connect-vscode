# T-IA Connect for Visual Studio Code

Edit, compile and version your Siemens TIA Portal blocks without leaving VS Code.

> **This extension is free, but it does not work alone.** It needs the T-IA Connect software, with an active plan, installed on the same PC as TIA Portal.
>
> **[Get T-IA Connect](https://t-ia-connect.com/en/register?utm_source=vscode-marketplace&utm_medium=extension&utm_campaign=onboarding)** · [See the plans](https://t-ia-connect.com/en/pricing) · [Read the illustrated guide](https://t-ia-connect.com/en/t-ia-connect-vscode-extension)

## Discover T-IA Connect

The software in less than 3 minutes. This video opens on YouTube.

[![Watch the T-IA Connect presentation on YouTube](https://img.youtube.com/vi/6VuWDryTRgw/maxresdefault.jpg)](https://www.youtube.com/watch?v=6VuWDryTRgw)

## What you can do

### See your whole project

Devices, blocks, tag tables, data types and watch tables, with an overview page.

![The project overview.](https://raw.githubusercontent.com/feelautom/tia-connect-vscode/v2.0.0/docs/screenshots/13-dashboard.png)

*The project overview.*

### Edit SCL and compile

Open a block, change it and press **Ctrl+S**: it goes back into TIA Portal. Then compile it from VS Code: if it does not compile, you read the reason given by TIA Portal.

![A block that does not compile, with the reason.](https://raw.githubusercontent.com/feelautom/tia-connect-vscode/v2.0.0/docs/screenshots/30-compile-error.png)

*A block that does not compile, with the reason.*

You can also read and create STL blocks from VS Code. You edit them in TIA Portal.

### And also

- **Create blocks** and find where they are used
- **Exchange tags** as CSV or Excel, and export data types and watch tables
- **Follow your versions**: preview the changes, save them, create branches and read the history
- **Work with AI**: 31 T-IA Connect tools for the VS Code chat. Creating, importing, deleting, saving, downloading, running tests, going online or offline, or writing a value asks for your approval first.

## With the T-IA Connect software, you also have

The T-IA Connect software does this work. The extension also gives access to the Copilot and to the tests from VS Code.

- The Copilot in its own window, to work on your project by asking for it
- PLCSIM simulation: start a simulated PLC and read or write its values
- Automatic tests of your PLC program
- MCP for your own AI, so that it can work in TIA Portal through T-IA Connect

## What is free, what needs a plan

| Item | What you need |
|------|---------------|
| This VS Code extension | Free |
| The T-IA Connect software, which does the work in TIA Portal | Active plan required: [see the plans](https://t-ia-connect.com/en/pricing) |
| AI tools and source control | Available when your T-IA Connect plan includes them |
| TIA Portal, with the Openness option | Your own Siemens license |

## Get started in 4 steps

1. **Get T-IA Connect.** Create your account, choose your plan, then download and install it.
2. **Open T-IA Connect** and activate your license in its window.
3. **Enter the API Key.** Right-click the T-IA Connect icon near the Windows clock, choose **Copy API key**, then paste it in VS Code.
4. **Open your TIA Portal project.** Its devices, blocks and tags appear in the panel.

The panel always shows the next step.

![The first-run guide and its four steps.](https://raw.githubusercontent.com/feelautom/tia-connect-vscode/v2.0.0/docs/screenshots/02-first-run-guide.png)

*The first-run guide and its four steps.*

## Good to know

- Windows only, on the PC where T-IA Connect and TIA Portal are installed.
- LAD, FBD and GRAPH blocks cannot be edited in VS Code. Edit them in TIA Portal.
- The T-IA Connect Copilot panel needs T-IA Connect 3.0 or later.
- TIA Portal refuses a block with errors and keeps the previous one: fix it in the same tab, then save again.
- The extension follows the language of VS Code: English, French, German, Spanish, Italian, Polish, Brazilian Portuguese, Russian and Simplified Chinese.

## Requirements

| Software | Version |
|----------|---------|
| VS Code | 1.85 or later, 1.96 or later for the AI tools |
| T-IA Connect | 3.0 or later, with an active plan |
| TIA Portal | V17 to V21.1, with the Openness option |

## Your key and your data

- Your API key stays in the VS Code secret storage and is only sent to T-IA Connect.
- There is no website account to enter in VS Code: T-IA Connect checks your license.
- Nothing is linked in a folder you have not trusted.
- This version of the extension sends no usage statistics.

## Need help?

[Illustrated guide](https://t-ia-connect.com/en/t-ia-connect-vscode-extension) · [Support](https://t-ia-connect.com/en/support) · [What changed in each version](CHANGELOG.md)

In VS Code, the command **T-IA Connect: Diagnostic** prepares a report without your key, ready to paste in your request.

## License

[Elastic License 2.0](LICENSE), published by [FEELAUTOM](https://feelautom.fr). TIA Portal is a product of Siemens. T-IA Connect is not published by Siemens or Microsoft.
