'use strict';

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const EXTENSION_ID = 'GorkemOzlu.ytt-language-support';
const REDHAT_ID = 'redhat.vscode-yaml';
const WITH_REDHAT = Boolean(process.env.YTT_TEST_WITH_REDHAT);
const VSIX = process.env.YTT_TEST_VSIX || '';
const REPO_ROOT = process.env.YTT_TEST_REPO_ROOT || path.resolve(__dirname, '..', '..');
const FIXTURES = path.join(REPO_ROOT, 'test', 'fixtures');
const SETTLE_MS = WITH_REDHAT ? 2500 : 700;

let api;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fixturePath(name) {
    return path.join(FIXTURES, name);
}

async function openFixture(name, { show = true } = {}) {
    const document = await vscode.workspace.openTextDocument(fixturePath(name));
    if (show) {
        await vscode.window.showTextDocument(document, { preview: false });
        await sleep(SETTLE_MS);
    }
    return document;
}

function lineOf(document, text, occurrence = 1) {
    let seen = 0;
    for (let line = 0; line < document.lineCount; line++) {
        if (document.lineAt(line).text.trim() === text) {
            seen++;
            if (seen === occurrence) {
                return line;
            }
        }
    }
    throw new Error(`"${text}" (#${occurrence}) not found in ${path.basename(document.fileName)}`);
}

function rangesOf(document) {
    const ranges = api.provideFoldingRanges(document);
    return ranges ? ranges.map((range) => [range.start, range.end]) : ranges;
}

function hasRange(ranges, start, end) {
    return ranges.some(([rangeStart, rangeEnd]) => rangeStart === start && rangeEnd === end);
}

function assertProperlyNested(ranges, label) {
    const problems = [];
    const starts = new Set();
    for (const [start, end] of ranges) {
        if (end <= start) {
            problems.push(`empty range ${start}-${end}`);
        }
        if (starts.has(start)) {
            problems.push(`two ranges start on line ${start}`);
        }
        starts.add(start);
    }

    for (const left of ranges) {
        for (const right of ranges) {
            if (left[0] < right[0] && right[0] <= left[1] && right[1] > left[1]) {
                problems.push(`ranges ${left.join('-')} and ${right.join('-')} cross`);
            }
        }
    }

    if (problems.length) {
        throw new Error(`${label}: ${problems.join('; ')} (all: ${ranges.map((range) => range.join('-')).join(' ')})`);
    }
}

async function mergedRanges(document) {
    const ranges = await vscode.commands.executeCommand('vscode.executeFoldingRangeProvider', document.uri);
    return ranges.map((range) => [range.start, range.end]);
}

function visibleLines(editor) {
    const lines = new Set();
    for (const range of editor.visibleRanges) {
        for (let line = range.start.line; line <= range.end.line; line++) {
            lines.add(line);
        }
    }
    return lines;
}

function hiddenLines(editor) {
    const visible = visibleLines(editor);
    const hidden = [];
    for (let line = 0; line < editor.document.lineCount; line++) {
        if (!visible.has(line)) {
            hidden.push(line);
        }
    }
    return hidden;
}

async function showForFolding(name) {
    const document = await openFixture(name);
    const editor = vscode.window.activeTextEditor;
    assert.strictEqual(editor.document.uri.toString(), document.uri.toString());
    await vscode.commands.executeCommand('editor.unfoldAll');
    await sleep(200);
    assert.strictEqual(
        hiddenLines(editor).length,
        0,
        `${name} must fit in the test window to check folding (visible: ${editor.visibleRanges.map((r) => `${r.start.line}-${r.end.line}`)})`
    );
    return { document, editor };
}

async function foldAt(editor, line) {
    await vscode.commands.executeCommand('editor.unfoldAll');
    await sleep(100);
    await vscode.commands.executeCommand('editor.fold', { levels: 1, direction: 'down', selectionLines: [line] });
    await sleep(250);
    return hiddenLines(editor);
}

function lineSpan(start, end) {
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function rangeText(document, lines) {
    return lines.map((line) => `${line}: ${document.lineAt(line).text.trim()}`).join(' | ');
}

suiteSetup(async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, `${EXTENSION_ID} is not installed`);
    api = (await extension.activate())._internal;
    assert.ok(api, 'extension did not return its internal API');

    if (WITH_REDHAT) {
        const redhat = vscode.extensions.getExtension(REDHAT_ID);
        assert.ok(redhat, 'Red Hat YAML is not installed in this run');
        await redhat.activate();
    }
});

teardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

suite('Environment', () => {
    test('runs the expected build of the extension', () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        assert.strictEqual(extension.packageJSON.version, packageJson.version);

        if (VSIX) {
            assert.notStrictEqual(
                path.resolve(extension.extensionPath),
                path.resolve(REPO_ROOT),
                'expected the extension to be loaded from the installed .vsix'
            );
            assert.ok(!fs.existsSync(path.join(extension.extensionPath, 'test')), 'the .vsix should not contain tests');
            assert.ok(!fs.existsSync(path.join(extension.extensionPath, 'node_modules')), 'the .vsix should not contain node_modules');
        } else {
            assert.strictEqual(path.resolve(extension.extensionPath), path.resolve(REPO_ROOT));
        }
    });

    test('Red Hat YAML is present only in the Red Hat run', () => {
        assert.strictEqual(Boolean(vscode.extensions.getExtension(REDHAT_ID)), WITH_REDHAT);
    });
});

suite('Detection', () => {
    test('uses #! as the line comment token for ytt files', () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        const configuration = JSON.parse(fs.readFileSync(path.join(extension.extensionPath, 'language-configuration.json'), 'utf8'));
        assert.strictEqual(configuration.comments.lineComment, '#!');
    });

    test('keeps .ytt.yaml files in the ytt language mode', async () => {
        const document = await openFixture('comments.ytt.yaml', { show: false });
        assert.strictEqual(document.languageId, 'ytt');
        assert.strictEqual(api.isYttAwareDocument(document), true);
    });

    test('detects ytt markers without claiming plain YAML', async () => {
        const expectations = {
            'plain.yaml': false,
            'mixed.yaml': true,
            'branches.yaml': true,
            'starlark.yaml': true,
            'crd-jsonpath.yaml': false,
            'shebang-plain.yaml': false,
            'embedded-template.yaml': false
        };

        for (const [name, expected] of Object.entries(expectations)) {
            const document = await openFixture(name, { show: false });
            assert.strictEqual(document.languageId, 'yaml', name);
            assert.strictEqual(api.isYttAwareDocument(document), expected, name);
        }
    });

    test('recognises block scalar headers', () => {
        assert.strictEqual(api.blockScalarParentIndent('  script: |'), 2);
        assert.strictEqual(api.blockScalarParentIndent('  values.yaml: |-'), 2);
        assert.strictEqual(api.blockScalarParentIndent('- run: >2 # folded'), 2);
        assert.strictEqual(api.blockScalarParentIndent('    - |'), 4);
        assert.strictEqual(api.blockScalarParentIndent('key: &anchor |'), 0);
        assert.strictEqual(api.blockScalarParentIndent('cmd: echo a | grep b'), -1);
        assert.strictEqual(api.blockScalarParentIndent('name: #@ data.values.x'), -1);
    });
});

suite('Folding (computed ranges)', () => {
    test('returns no ranges for plain YAML so VS Code keeps its own folding', async () => {
        for (const name of ['plain.yaml', 'crd-jsonpath.yaml', 'shebang-plain.yaml']) {
            const document = await openFixture(name, { show: false });
            assert.strictEqual(api.provideFoldingRanges(document), undefined, name);
        }
    });

    test('every fixture produces strictly nested ranges', async () => {
        const names = fs.readdirSync(FIXTURES).filter((name) => /\.ya?ml$/.test(name));
        for (const name of names) {
            const document = await openFixture(name, { show: false });
            const ranges = rangesOf(document);
            if (ranges) {
                assertProperlyNested(ranges, name);
            }
        }
    });

    test('if/elif/else branches stop before the next branch or #@ end', async () => {
        const document = await openFixture('branches.yaml', { show: false });
        const ranges = rangesOf(document);
        const ifLine = lineOf(document, '#@ if data.values.environment in ["dev", "test"]:');
        const elifLine = lineOf(document, '#@ elif data.values.environment in ["stage"]:');
        const elseLine = lineOf(document, '#@ else:');
        const innerEnd = lineOf(document, '#@ end', 1);
        const stringData = lineOf(document, 'stringData:');

        assert.ok(hasRange(ranges, ifLine, elifLine - 1), 'if branch');
        assert.ok(hasRange(ranges, elifLine, elseLine - 1), 'elif branch');
        assert.ok(hasRange(ranges, elseLine, innerEnd - 1), 'else branch');
        assert.ok(hasRange(ranges, stringData, innerEnd - 1), 'stringData ends on its last content line');

        // YAML keys inside a branch must not run into the next branch line.
        const firstOperator = lineOf(document, 'operator:', 1);
        assert.ok(hasRange(ranges, firstOperator, elifLine - 1), 'operator: stops before #@ elif');
        // No YAML range that starts inside a branch may hide a later branch line.
        for (const [start, end] of ranges) {
            const isControl = document.lineAt(start).text.trim().startsWith('#@');
            for (const branch of [elifLine, elseLine, innerEnd]) {
                if (!isControl && start > ifLine && start < branch && end >= branch) {
                    throw new Error(`YAML range ${start}-${end} hides "${document.lineAt(branch).text.trim()}"`);
                }
            }
        }
    });

    test('folds compact lists and the for loops over them', async () => {
        const document = await openFixture('compact-for.yaml', { show: false });
        const ranges = rangesOf(document);
        const containers = lineOf(document, 'containers:');
        const forLine = lineOf(document, '#@ for c in data.values.containers:');
        const endLine = lineOf(document, '#@ end');
        const item = lineOf(document, '- name: #@ c.name');
        const env = lineOf(document, 'env:');
        const items = lineOf(document, 'items:');
        const forEnd = lineOf(document, '#@ for/end x in data.values.items:');

        assert.ok(hasRange(ranges, containers, endLine - 1), 'containers: folds its compact list');
        assert.ok(hasRange(ranges, forLine, endLine - 1), '#@ for folds its body');
        assert.ok(hasRange(ranges, item, endLine - 1), 'list item folds');
        assert.ok(hasRange(ranges, env, endLine - 1), 'env: folds its compact list');
        assert.ok(hasRange(ranges, items, document.lineCount - 2) || hasRange(ranges, items, document.lineCount - 1), 'items: folds');
        assert.ok(ranges.some(([start]) => start === forEnd), '#@ for/end folds its node');
    });

    test('a nested apiVersion is not treated as a document start', async () => {
        const document = await openFixture('nested-apiversion.yaml', { show: false });
        const ranges = rangesOf(document);
        const nested = lineOf(document, 'apiVersion: apps/v1');
        const scaleTargetRef = lineOf(document, 'scaleTargetRef:');
        assert.ok(!ranges.some(([start]) => start === nested));
        assert.ok(hasRange(ranges, scaleTargetRef, lineOf(document, 'name: web')));
    });

    test('folds multi-line Starlark and def bodies', async () => {
        const document = await openFixture('starlark.yaml', { show: false });
        const ranges = rangesOf(document);
        assert.ok(hasRange(ranges, 0, 2), 'dict literal keeps its closing line visible');
        assert.ok(hasRange(ranges, lineOf(document, '#@ def pick(x):'), lineOf(document, '#@   return 0')), 'def body');
        assert.ok(hasRange(ranges, lineOf(document, '#@   if x > 1:'), lineOf(document, '#@     return x')), 'nested if');
        assert.ok(hasRange(ranges, lineOf(document, '#@ LIST = ['), lineOf(document, '#@   "y"]')), 'list literal');
    });

    test('treats templates inside block scalars as their own scope', async () => {
        const document = await openFixture('embedded-template.yaml', { show: false });
        const ranges = rangesOf(document);
        assert.ok(ranges, 'embedded ytt content still gets ytt folding');

        const overlay = lineOf(document, 'overlay.yaml: |');
        const script = lineOf(document, 'script.sh: |');
        const paths = lineOf(document, 'paths:');
        const embeddedIf = lineOf(document, '#@ if True:');
        const embeddedEnd = lineOf(document, '#@ end');
        const spec = lineOf(document, 'spec:', 1);

        assert.ok(hasRange(ranges, overlay, script - 1), 'overlay.yaml: | folds its whole content');
        assert.ok(hasRange(ranges, paths, lineOf(document, 'echo "done"')), 'paths: is not cut short by the embedded ---');
        assert.ok(hasRange(ranges, spec, lineOf(document, '- kapp: {}')), 'spec: covers the whole document');
        assert.ok(hasRange(ranges, embeddedIf, embeddedEnd - 1), 'embedded #@ if folds inside the scalar');
        assert.ok(hasRange(ranges, lineOf(document, '---', 1), embeddedEnd), 'embedded document folds up to its last line');
    });

    test('a top-level block never swallows the sibling blocks after it', async () => {
        const document = await openFixture('helpers.yaml', { show: false });
        const ranges = rangesOf(document);
        const labels = lineOf(document, '#@ def labels():');
        const name = lineOf(document, '#@ def name(x):');
        const forLine = lineOf(document, '#@ for i in range(2):');

        assert.ok(hasRange(ranges, labels, lineOf(document, 'app: web')), 'def labels folds only its body');
        assert.ok(hasRange(ranges, name, lineOf(document, '#@   return x + "-svc"')), 'def name folds only its body');
        for (const [start, end] of ranges) {
            const opener = document.lineAt(start).text.trim();
            if (start < name && end >= name) {
                throw new Error(`range ${start}-${end} (${opener}) hides "#@ def name(x):"`);
            }
            if (start < forLine && end >= forLine && start !== lineOf(document, '---', 1)) {
                throw new Error(`range ${start}-${end} (${opener}) hides "#@ for i in range(2):"`);
            }
        }
    });

    test('comments.ytt.yaml keeps its control-flow folds', async () => {
        const document = await openFixture('comments.ytt.yaml', { show: false });
        const ranges = rangesOf(document);
        assert.ok(hasRange(ranges, 2, 6), '#@ if branch');
        assert.ok(hasRange(ranges, 7, 10), '#@ elif branch');
        assert.ok(hasRange(ranges, 11, 12), '#@ else branch');
        assert.ok(ranges.some(([start, end]) => start === 16 && end === 18), '#@ for/end node');
    });
});

suite('Folding in the editor', () => {
    test('plain YAML keeps VS Code (or Red Hat YAML) folding', async () => {
        for (const name of ['plain.yaml', 'crd-jsonpath.yaml']) {
            const document = await openFixture(name);
            const ranges = await mergedRanges(document);
            assert.ok(ranges.length > 0, `${name} has no folding ranges`);
        }
    });

    test('merged ranges for ytt files stay nested (with any YAML extension)', async () => {
        for (const name of ['branches.yaml', 'compact-for.yaml', 'embedded-template.yaml', 'nested-apiversion.yaml']) {
            const document = await openFixture(name);
            const ranges = await mergedRanges(document);
            const unique = [];
            const seenStarts = new Set();
            for (const range of ranges) {
                if (!seenStarts.has(range[0])) {
                    seenStarts.add(range[0]);
                    unique.push(range);
                }
            }
            assertProperlyNested(unique, `${name} (merged)`);
        }
    });

    test('folding #@ else: hides exactly its branch', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        const innerEnd = lineOf(document, '#@ end', 1);
        const hidden = await foldAt(editor, elseLine);
        assert.deepStrictEqual(hidden, lineSpan(elseLine + 1, innerEnd - 1), rangeText(document, hidden));
    });

    test('folding a key inside a branch folds only that key', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const operator = lineOf(document, 'operator:', 1);
        const elifLine = lineOf(document, '#@ elif data.values.environment in ["stage"]:');
        const hidden = await foldAt(editor, operator);
        assert.deepStrictEqual(hidden, lineSpan(operator + 1, elifLine - 1), rangeText(document, hidden));
    });

    test('fold level that collapses #@ if also collapses #@ elif and #@ else', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const branches = [
            lineOf(document, '#@ if data.values.environment in ["dev", "test"]:'),
            lineOf(document, '#@ elif data.values.environment in ["stage"]:'),
            lineOf(document, '#@ else:')
        ];

        let matchedLevel = 0;
        for (let level = 1; level <= 7; level++) {
            await vscode.commands.executeCommand('editor.unfoldAll');
            await sleep(100);
            await vscode.commands.executeCommand(`editor.foldLevel${level}`);
            await sleep(250);
            const visible = visibleLines(editor);
            if (visible.has(branches[0]) && !visible.has(branches[0] + 1)) {
                matchedLevel = level;
                for (const branch of branches) {
                    const text = document.lineAt(branch).text.trim();
                    assert.ok(visible.has(branch), `level ${level}: ${text} should stay visible`);
                    assert.ok(!visible.has(branch + 1), `level ${level}: ${text} should be folded`);
                }
                break;
            }
        }

        assert.ok(matchedLevel > 0, 'no fold level collapsed the #@ if branch');
    });

    test('folding #@ for over a compact list hides the loop body', async () => {
        const { document, editor } = await showForFolding('compact-for.yaml');
        const forLine = lineOf(document, '#@ for c in data.values.containers:');
        const endLine = lineOf(document, '#@ end');
        const hidden = await foldAt(editor, forLine);
        assert.deepStrictEqual(hidden, lineSpan(forLine + 1, endLine - 1), rangeText(document, hidden));
    });

    test('folding a top-level def hides only its own body', async () => {
        const { document, editor } = await showForFolding('helpers.yaml');
        const labels = lineOf(document, '#@ def labels():');
        const hidden = await foldAt(editor, labels);
        assert.deepStrictEqual(hidden, [lineOf(document, 'app: web')], rangeText(document, hidden));
    });

    test('fold all and unfold all round-trip', async () => {
        const { editor } = await showForFolding('branches.yaml');
        await vscode.commands.executeCommand('editor.foldAll');
        await sleep(250);
        assert.ok(hiddenLines(editor).length > 0, 'fold all hid nothing');
        await vscode.commands.executeCommand('editor.unfoldAll');
        await sleep(250);
        assert.strictEqual(hiddenLines(editor).length, 0);
    });
});

suite('Comments and markers', () => {
    test('hints at plain comments, but not inside block scalars', async () => {
        const document = await openFixture('script-in-template.yaml', { show: false });
        const diagnostics = api.collectCommentDiagnostics(document);
        assert.deepStrictEqual(diagnostics.map((diagnostic) => diagnostic.range.start.line), [lineOf(document, '# plain top-level comment')]);
    });

    test('shows comment hints in the editor and offers the quick fix', async () => {
        const document = await openFixture('comments.ytt.yaml');
        let diagnostics = [];
        for (let attempt = 0; attempt < 20; attempt++) {
            diagnostics = vscode.languages.getDiagnostics(document.uri).filter((diagnostic) => diagnostic.code === 'prefer-ytt-comment');
            if (diagnostics.length) {
                break;
            }
            await sleep(100);
        }

        assert.strictEqual(diagnostics.length, 1);
        const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', document.uri, diagnostics[0].range);
        assert.ok(actions.some((action) => action.title === 'Convert comment to #!'));
    });

    test('no comment hints for plain YAML or embedded-only files', async () => {
        for (const name of ['plain.yaml', 'embedded-template.yaml', 'shebang-plain.yaml']) {
            const document = await openFixture(name, { show: false });
            assert.strictEqual(api.collectCommentDiagnostics(document).length, 0, name);
        }
    });

    test('collects markers but skips block scalar content', async () => {
        const mixed = await openFixture('mixed.yaml', { show: false });
        const labels = api.collectMarkers(mixed).map((marker) => marker.label);
        assert.ok(labels.includes('#! comment'));
        assert.ok(labels.includes('#@ load'));
        assert.ok(labels.some((label) => label.startsWith('#@overlay/')));
        assert.ok(labels.includes('(@ template @)'));

        const script = await openFixture('script-in-template.yaml', { show: false });
        const lines = api.collectMarkers(script).map((marker) => marker.line);
        assert.ok(!lines.includes(lineOf(script, '#!/bin/bash')));
        assert.ok(!lines.includes(lineOf(script, '# this comment is part of the script')));
    });

    test('derives marker labels for generic statements', () => {
        assert.strictEqual(api.deriveStatementMarkerLabel('#@ FEATURE_VERSIONS = {'), '#@ FEATURE_VERSIONS =');
        assert.strictEqual(api.deriveStatementMarkerLabel('#@ ntp = data.values.settings.ntp'), '#@ ntp =');
        assert.strictEqual(api.deriveStatementMarkerLabel('#@ [1, 2, 3]'), '#@ statement');
    });
});

suite('Validation', () => {
    const configuration = () => vscode.workspace.getConfiguration('yttLanguageSupport');
    const reset = async () => {
        for (const key of ['validation.mode', 'validation.binaryPath', 'validation.additionalFiles', 'validation.target', 'validation.extraArgs']) {
            await configuration().update(key, undefined, vscode.ConfigurationTarget.Global);
        }
    };

    suiteTeardown(reset);

    test('maps ytt template errors to the right line', async () => {
        const document = await openFixture('validation/template.yaml', { show: false });
        const output = [
            'ytt: Error: ',
            '- struct has no .missing field or method',
            '    in <toplevel>',
            '      template.yaml:3 | name: #@ data.values.missing'
        ].join('\n');
        const diagnostics = api.parseYttErrors(document, output);
        assert.strictEqual(diagnostics.length, 1);
        assert.strictEqual(diagnostics[0].range.start.line, 2);
        assert.strictEqual(diagnostics[0].message, 'struct has no .missing field or method');
    });

    test('maps YAML parse errors and reports errors from other files', async () => {
        const document = await openFixture('validation/template.yaml', { show: false });
        const yamlError = api.parseYttErrors(
            document,
            `ytt: Error: Unmarshaling YAML template 'file ${document.uri.fsPath}': yaml: line 2: did not find expected node content`
        );
        assert.strictEqual(yamlError[0].range.start.line, 1);
        assert.ok(yamlError[0].message.startsWith('yaml: did not find'));

        const otherFile = api.parseYttErrors(document, [
            'ytt: Error: ',
            '- struct has no .x field or method',
            '    in <toplevel>',
            '      other.yaml:7 | a: #@ data.values.x'
        ].join('\n'));
        assert.strictEqual(otherFile.length, 1);
        assert.strictEqual(otherFile[0].range.start.line, 0);
        assert.ok(otherFile[0].message.includes('another file'));
    });

    test('builds the ytt command from the settings', async () => {
        const document = await openFixture('validation/template.yaml', { show: false });
        await configuration().update('validation.additionalFiles', ['${fileDirname}/values.yaml'], vscode.ConfigurationTarget.Global);
        await configuration().update('validation.extraArgs', ['--data-value', 'name=x'], vscode.ConfigurationTarget.Global);
        const command = api.buildValidationCommand(document, vscode.workspace.getConfiguration('yttLanguageSupport', document.uri));
        assert.deepStrictEqual(command.args, [
            '-f', document.uri.fsPath,
            '-f', path.join(path.dirname(document.uri.fsPath), 'values.yaml'),
            '--data-value', 'name=x'
        ]);
        await reset();
    });

    test('does not attach errors from a same-named file to this document', async () => {
        const document = await openFixture('validation/template.yaml', { show: false });
        const output = [
            'ytt: Error: ',
            '- struct has no .x field or method',
            '    in <toplevel>',
            '      template.yaml:2 | a: #@ data.values.x'
        ].join('\n');

        const own = api.parseYttErrors(document, output, [document.uri.fsPath]);
        assert.strictEqual(own[0].range.start.line, 1, 'unique basename maps to the line');

        const otherCopy = path.join(FIXTURES, 'other', 'template.yaml');
        const ambiguous = api.parseYttErrors(document, output, [document.uri.fsPath, otherCopy]);
        assert.strictEqual(ambiguous.length, 1);
        assert.strictEqual(ambiguous[0].range.start.line, 0);
        assert.ok(ambiguous[0].message.includes('another file'));
    });

    test('builds a directory validation without passing the folder twice', async () => {
        const document = await openFixture('validation/template.yaml', { show: false });
        await configuration().update('validation.target', 'directory', vscode.ConfigurationTarget.Global);
        await configuration().update('validation.additionalFiles', ['${fileDirname}'], vscode.ConfigurationTarget.Global);
        const command = api.buildValidationCommand(document, vscode.workspace.getConfiguration('yttLanguageSupport', document.uri));
        assert.deepStrictEqual(command.args, ['-f', path.dirname(document.uri.fsPath)]);
        await reset();
    });

    test('skips validation in untrusted workspaces', async () => {
        const document = await openFixture('validation/template.yaml', { show: false });
        const result = await api.runValidation(document, configuration(), { isTrusted: false });
        assert.strictEqual(result.status, 'skipped');
        assert.ok(result.message.includes('untrusted'));
    });

    test('on-save validation reports a ytt binary that cannot run', async () => {
        const file = path.join(FIXTURES, 'validation', 'save-check.yaml');
        fs.copyFileSync(fixturePath('validation/template.yaml'), file);
        try {
            await configuration().update('validation.mode', 'onSave', vscode.ConfigurationTarget.Global);
            await configuration().update('validation.binaryPath', path.join(FIXTURES, 'no-such-ytt'), vscode.ConfigurationTarget.Global);
            const document = await vscode.workspace.openTextDocument(file);
            const editor = await vscode.window.showTextDocument(document);
            await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), '#! saved\n'));
            await document.save();

            let warnings = [];
            for (let attempt = 0; attempt < 30 && !warnings.length; attempt++) {
                await sleep(100);
                warnings = vscode.languages.getDiagnostics(document.uri)
                    .filter((d) => d.source === 'ytt' && d.severity === vscode.DiagnosticSeverity.Warning);
            }

            assert.strictEqual(warnings.length, 1, 'expected one warning diagnostic after saving');
            assert.ok(warnings[0].message.includes('was not found'));
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            fs.rmSync(file, { force: true });
            await reset();
        }
    });

    (process.platform === 'win32' ? test.skip : test)('a slower, older validation run never overwrites a newer one', async () => {
        const state = path.join(require('os').tmpdir(), `ytt-stub-${process.pid}-${Date.now()}`);
        process.env.YTT_STUB_STATE = state;
        try {
            await configuration().update('validation.binaryPath', path.join(FIXTURES, 'validation', 'slow-ytt.sh'), vscode.ConfigurationTarget.Global);
            const document = await openFixture('validation/template.yaml');

            const first = vscode.commands.executeCommand('yttLanguageSupport.validateCurrentFile');
            await sleep(500);
            const second = vscode.commands.executeCommand('yttLanguageSupport.validateCurrentFile');
            const [firstResult, secondResult] = await Promise.all([first, second]);

            assert.strictEqual(secondResult.status, 'ok');
            assert.strictEqual(firstResult.status, 'superseded');
            assert.strictEqual(vscode.languages.getDiagnostics(document.uri).filter((d) => d.source === 'ytt').length, 0);
        } finally {
            delete process.env.YTT_STUB_STATE;
            fs.rmSync(state, { force: true });
            await reset();
        }
    });

    test('respects validation.mode off', async () => {
        await openFixture('validation/template.yaml');
        await configuration().update('validation.mode', 'off', vscode.ConfigurationTarget.Global);
        const result = await vscode.commands.executeCommand('yttLanguageSupport.validateCurrentFile');
        assert.strictEqual(result.status, 'off');
        await reset();
    });

    test('reports a missing ytt binary instead of success', async () => {
        const document = await openFixture('validation/template.yaml');
        await configuration().update('validation.binaryPath', path.join(FIXTURES, 'no-such-ytt'), vscode.ConfigurationTarget.Global);
        const result = await vscode.commands.executeCommand('yttLanguageSupport.validateCurrentFile');
        assert.strictEqual(result.status, 'failed');
        assert.ok(result.message.includes('was not found'));
        const diagnostics = vscode.languages.getDiagnostics(document.uri).filter((d) => d.source === 'ytt');
        assert.strictEqual(diagnostics.length, 1, 'the failure is also shown as a warning on the file');
        assert.strictEqual(diagnostics[0].severity, vscode.DiagnosticSeverity.Warning);
        await reset();
    });

    const yttAvailable = childProcess.spawnSync('ytt', ['version'], { shell: process.platform === 'win32' }).status === 0;
    (yttAvailable ? test : test.skip)('validates with the real ytt CLI (values from settings)', async () => {
        await configuration().update('validation.additionalFiles', ['${fileDirname}/values.yaml'], vscode.ConfigurationTarget.Global);

        const template = await openFixture('validation/template.yaml');
        const ok = await vscode.commands.executeCommand('yttLanguageSupport.validateCurrentFile');
        assert.strictEqual(ok.status, 'ok', JSON.stringify(ok));
        assert.strictEqual(vscode.languages.getDiagnostics(template.uri).filter((d) => d.source === 'ytt').length, 0);

        const broken = await openFixture('validation/broken.yaml');
        const failed = await vscode.commands.executeCommand('yttLanguageSupport.validateCurrentFile');
        assert.strictEqual(failed.status, 'errors');
        const diagnostics = vscode.languages.getDiagnostics(broken.uri).filter((d) => d.source === 'ytt');
        assert.strictEqual(diagnostics.length, 1);
        assert.strictEqual(diagnostics[0].range.start.line, 2);
        assert.ok(diagnostics[0].message.includes('missing'));

        // Typing must not wipe validation results.
        const editor = vscode.window.activeTextEditor;
        await editor.edit((builder) => builder.insert(new vscode.Position(broken.lineCount - 1, 0), ''));
        await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), '#! edited\n'));
        await sleep(600);
        assert.strictEqual(vscode.languages.getDiagnostics(broken.uri).filter((d) => d.source === 'ytt').length, 1);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await reset();
    });
});

suite('Grammars and snippets', () => {
    test('grammars parse and the ytt grammar reuses the injection rules', () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        const ytt = JSON.parse(fs.readFileSync(path.join(extension.extensionPath, 'syntaxes', 'ytt.tmLanguage.json'), 'utf8'));
        const injection = JSON.parse(fs.readFileSync(path.join(extension.extensionPath, 'syntaxes', 'ytt.injection.tmLanguage.json'), 'utf8'));
        assert.ok(ytt.patterns.some((pattern) => pattern.include === 'source.yaml'));
        const injectionContribution = extension.packageJSON.contributes.grammars.find((grammar) => grammar.scopeName === 'ytt.injection');
        assert.deepStrictEqual(injectionContribution.injectTo, ['source.yaml', 'source.ytt']);
        assert.ok(injection.injectionSelector.includes('L:source.ytt'));
        const directives = injection.repository['ytt-directives'].patterns[0].begin;
        assert.ok(directives.includes('pass|break|continue'));
        assert.ok(!/\|yaml\)/.test(directives), 'yaml must not be a directive keyword');
        const annotation = new RegExp(injection.repository['ytt-annotations'].patterns[0].begin);
        assert.ok(annotation.test('#@template/replace()'));
        assert.ok(annotation.test('#@assert/validate("x")'));
        assert.ok(!annotation.test('#@if/end x:'));
    });

    test('ships the snippets', () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        const snippets = JSON.parse(fs.readFileSync(path.join(extension.extensionPath, 'snippets', 'ytt.code-snippets'), 'utf8'));
        for (const name of ['YTT comment', 'YTT data values', 'YTT overlay match', 'YTT if/end']) {
            assert.ok(snippets[name], name);
        }
    });
});
