'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    downloadAndUnzipVSCode,
    resolveCliArgsFromVSCodeExecutablePath,
    runTests
} = require('@vscode/test-electron');
const { checkGrammars } = require('./grammarCheck');

const root = path.resolve(__dirname, '..');
const fixtures = path.join(__dirname, 'fixtures');

// Electron's IPC socket path must stay short on macOS/Linux (about 103 chars).
function tempDir(prefix) {
    const base = process.platform !== 'win32' && os.tmpdir().length > 40 ? '/tmp' : os.tmpdir();
    return fs.mkdtempSync(path.join(base, prefix));
}

// On Windows the VS Code CLI is a .cmd file, which Node only runs through a
// shell; the shell does not quote arguments, so paths with spaces must be.
function quoteForShell(value) {
    return process.platform === 'win32' && /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function runCli(cli, args) {
    const windows = process.platform === 'win32';
    const result = childProcess.spawnSync(windows ? quoteForShell(cli) : cli, windows ? args.map(quoteForShell) : args, {
        encoding: 'utf8',
        stdio: 'inherit',
        shell: windows
    });

    if (result.status !== 0) {
        throw new Error(`${path.basename(cli)} ${args.join(' ')} exited with ${result.status}`);
    }
}

function cliBaseArgs(cliArgs) {
    return cliArgs.filter((arg) => !arg.startsWith('--extensions-dir') && !arg.startsWith('--user-data-dir'));
}

function installExtension(cli, cliArgs, extensionsDir, userDataDir, extension) {
    runCli(cli, [
        ...cliBaseArgs(cliArgs),
        '--extensions-dir', extensionsDir,
        '--user-data-dir', userDataDir,
        '--install-extension', extension,
        '--force'
    ]);
}

function installRedHatYaml(cli, cliArgs, extensionsDir, userDataDir) {
    const localCopy = process.env.YTT_TEST_REDHAT_EXTENSION_PATH;
    if (localCopy) {
        fs.cpSync(localCopy, path.join(extensionsDir, path.basename(localCopy)), { recursive: true });
        return;
    }

    installExtension(cli, cliArgs, extensionsDir, userDataDir, 'redhat.vscode-yaml');
}

function findInstalledExtension(extensionsDir, packageJson) {
    const prefix = `${packageJson.publisher}.${packageJson.name}-`.toLowerCase();
    const folder = fs.readdirSync(extensionsDir).find((name) => name.toLowerCase().startsWith(prefix));
    if (!folder) {
        throw new Error(`${prefix}* was not installed into ${extensionsDir}`);
    }
    return path.join(extensionsDir, folder);
}

async function main() {
    const vsixMode = process.argv.includes('--vsix');
    const packageJson = require(path.join(root, 'package.json'));
    const vsix = vsixMode ? path.join(root, `${packageJson.name}-${packageJson.version}.vsix`) : '';
    if (vsix && !fs.existsSync(vsix)) {
        throw new Error(`${vsix} not found. Run "npm run package" first.`);
    }

    const vscodeExecutablePath = await downloadAndUnzipVSCode(process.env.VSCODE_TEST_VERSION || 'stable');
    const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);

    const configurations = [{ name: 'isolated', redhat: false }];
    if (!process.env.YTT_TEST_SKIP_REDHAT) {
        configurations.push({ name: 'with Red Hat YAML', redhat: true });
    }

    const failures = [];
    let grammarsChecked = false;
    for (const configuration of configurations) {
        const label = `${configuration.name}${vsix ? `, ${path.basename(vsix)}` : ', source'}`;
        const userDataDir = tempDir('ytt-ud-');
        const extensionsDir = tempDir('ytt-ext-');

        try {
            fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
            fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({
                'workbench.startupEditor': 'none',
                'window.zoomLevel': -1,
                'redhat.telemetry.enabled': false,
                'update.mode': 'none',
                'extensions.autoUpdate': false,
                'extensions.autoCheckUpdates': false
            }, null, 2));

            if (configuration.redhat) {
                installRedHatYaml(cli, cliArgs, extensionsDir, userDataDir);
            }

            if (vsix) {
                installExtension(cli, cliArgs, extensionsDir, userDataDir, vsix);
            }

            if (!grammarsChecked) {
                const extensionDir = vsix ? findInstalledExtension(extensionsDir, packageJson) : root;
                console.log(`\n=== Grammar check: ${path.relative(root, extensionDir) || 'source'}`);
                const results = await checkGrammars(extensionDir, vscodeExecutablePath);
                console.log(`=== Grammar check passed (${results.length} tokens)`);
                grammarsChecked = true;
            }

            console.log(`\n=== Running tests: ${label}`);
            await runTests({
                vscodeExecutablePath,
                // In .vsix mode the extension under test is the installed package;
                // the stub only satisfies the test runner.
                extensionDevelopmentPath: vsix ? path.join(__dirname, 'stub-extension') : root,
                extensionTestsPath: path.join(__dirname, 'suite', 'index.js'),
                launchArgs: [
                    fixtures,
                    '--user-data-dir', userDataDir,
                    '--extensions-dir', extensionsDir,
                    '--disable-workspace-trust',
                    '--skip-welcome',
                    '--skip-release-notes'
                ],
                extensionTestsEnv: {
                    YTT_TEST_GREP: process.env.YTT_TEST_GREP || '',
                    YTT_TEST_WITH_REDHAT: configuration.redhat ? '1' : '',
                    YTT_TEST_VSIX: vsix,
                    YTT_TEST_REPO_ROOT: root
                }
            });
            console.log(`=== Passed: ${label}`);
        } catch (error) {
            failures.push(label);
            console.error(`=== Failed: ${label}: ${error && error.message ? error.message : error}`);
        } finally {
            fs.rmSync(userDataDir, { recursive: true, force: true });
            fs.rmSync(extensionsDir, { recursive: true, force: true });
        }
    }

    if (failures.length) {
        console.error(`\nFailed configurations: ${failures.join('; ')}`);
        process.exit(1);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
