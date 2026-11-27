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
let redHatActiveBeforeYaml;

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
        // No YAML file is open yet, so nothing but this extension could start it.
        await sleep(1500);
        redHatActiveBeforeYaml = vscode.extensions.getExtension(REDHAT_ID).isActive;
    }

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

    test('this extension does not start Red Hat YAML', function () {
        if (!WITH_REDHAT) {
            this.skip();
        }
        assert.strictEqual(redHatActiveBeforeYaml, false, 'Red Hat YAML was active before any YAML file was opened');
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
        assert.ok(hasRange(ranges, stringData, innerEnd), 'stringData ends with a #@ block, so it folds through its #@ end');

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

        assert.ok(hasRange(ranges, containers, endLine), 'containers: folds its compact list, through the #@ end of the #@ for inside it');
        assert.ok(hasRange(ranges, forLine, endLine - 1), '#@ for folds its body');
        assert.ok(!ranges.some(([start]) => start === item), 'the only item in the #@ for body leaves the fold to the #@ for');
        assert.ok(hasRange(ranges, env, endLine - 1), 'env: folds its compact list');
        assert.ok(hasRange(ranges, items, document.lineCount - 2) || hasRange(ranges, items, document.lineCount - 1), 'items: folds');
        assert.ok(ranges.some(([start]) => start === forEnd), '#@ for/end folds its node');
    });

    test('#@ blocks between list items fold, and a branch owns the fold of its only node', async () => {
        const document = await openFixture('values-from.yaml', { show: false });
        const ranges = rangesOf(document);
        assertProperlyNested(ranges, 'values-from.yaml');
        const platform = lineOf(document, '#@ if(hasattr(data.values, "platform")):');
        const a = lineOf(document, '#@ if(data.values.platform == "a"):');
        const b = lineOf(document, '#@ if(data.values.platform == "b"):');
        const extra = lineOf(document, '#@ if(hasattr(s, "extra")):');
        const elseLine = lineOf(document, '#@ else:');
        assert.ok(hasRange(ranges, platform, lineOf(document, '#@ end', 3) - 1), 'outer #@ if');
        assert.ok(hasRange(ranges, a, a + 2), '#@ if a');
        assert.ok(hasRange(ranges, b, b + 2), '#@ if b');
        assert.ok(hasRange(ranges, extra, extra + 2), '#@ if extra');
        assert.ok(hasRange(ranges, elseLine, elseLine + 3), '#@ else');
        assert.ok(hasRange(ranges, lineOf(document, '- secretRef:'), lineOf(document, '- secretRef:') + 1), 'an item outside #@ blocks keeps its fold');
        for (const line of [a + 1, b + 1, extra + 1, elseLine + 1]) {
            assert.ok(!ranges.some(([start]) => start === line), `no second fold on line ${line}: ${document.lineAt(line).text.trim()}`);
        }
    });

    test('a YAML fold that hides a #@ block also hides its #@ end', async () => {
        const document = await openFixture('values-from.yaml', { show: false });
        const ranges = rangesOf(document);
        assertProperlyNested(ranges, 'values-from.yaml');
        const extraEnd = lineOf(document, '#@ end', 4);
        for (const key of ['template:', '- helmTemplate:', 'valuesFrom:']) {
            assert.ok(hasRange(ranges, lineOf(document, key), extraEnd), `${key} folds through the #@ end on line ${extraEnd}`);
        }
        assert.ok(hasRange(ranges, lineOf(document, 'settings:'), lineOf(document, '#@ end', 5)), 'settings: folds through its #@ else block end');
        assert.ok(hasRange(ranges, lineOf(document, '- secretRef:'), lineOf(document, '- secretRef:') + 1), 'a key with no #@ block inside stays as it was');

        // Two #@ end lines in a row: only the one whose block opened inside the item.
        const nested = await vscode.workspace.openTextDocument({
            language: 'yaml',
            content: '#@ if data.values.a:\nitems:\n- name: x\n  #@ if data.values.b:\n  extra: 1\n  #@ end\n#@ end\nother: 1\n'
        });
        const nestedRanges = rangesOf(nested);
        assertProperlyNested(nestedRanges, 'two closers');
        assert.ok(hasRange(nestedRanges, 2, 5), `the item takes the inner #@ end only: ${JSON.stringify(nestedRanges)}`);
        assert.ok(!nestedRanges.some(([, end]) => end === 6), 'no fold hides the outer #@ end, whose #@ if stays visible');

        // #! comments and blank lines before the #@ end do not stop it.
        const commented = await vscode.workspace.openTextDocument({
            language: 'yaml',
            content: 'key:\n  #@ if data.values.x:\n  a: 1\n  #! note\n\n  #@ end\nother: 1\n'
        });
        assert.ok(hasRange(rangesOf(commented), 0, 5), `through comments: ${JSON.stringify(rangesOf(commented))}`);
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

suite('Folding next to other YAML folding providers', () => {
    // Red Hat YAML sees `#@` lines as comments and folds a list item through
    // the `#@` lines after it. These checks run with and without it.
    const foldHides = async (editor, line) => {
        const hidden = await foldAt(editor, line);
        return hidden.length ? [hidden[0], hidden[hidden.length - 1]] : [];
    };

    test('VS Code shows the #@ folds, and folding never hides a #@ end', async () => {
        const { document, editor } = await showForFolding('values-from.yaml');
        const a = lineOf(document, '#@ if(data.values.platform == "a"):');
        const platform = lineOf(document, '#@ if(hasattr(data.values, "platform")):');
        const template = lineOf(document, 'template:');
        const firstItem = lineOf(document, '- secretRef:');
        const elseLine = lineOf(document, '#@ else:');

        assert.deepStrictEqual(await foldHides(editor, a), [a + 1, a + 2], '#@ if a folds its branch');
        assert.deepStrictEqual(await foldHides(editor, platform), [platform + 1, lineOf(document, '#@ end', 3) - 1], 'outer #@ if');
        assert.deepStrictEqual(await foldHides(editor, a + 1), [a + 1, a + 2], 'the item folds as its #@ branch, keeping #@ if visible');
        assert.deepStrictEqual(await foldHides(editor, firstItem), [firstItem + 1, firstItem + 1], 'an item before #@ lines stops before them');
        assert.deepStrictEqual(await foldHides(editor, template), [template + 1, lineOf(document, '#@ end', 4)],
            'template: folds through the #@ end of the block its last item sits in');

        const helmTemplate = lineOf(document, '- helmTemplate:');
        assert.deepStrictEqual(await foldHides(editor, helmTemplate), [helmTemplate + 1, lineOf(document, '#@ end', 4)],
            'folding - helmTemplate: leaves no orphaned #@ end');

        const ends = [];
        for (let line = 0; line < document.lineCount; line++) {
            if (document.lineAt(line).text.trim() === '#@ end') {
                ends.push(line);
            }
        }
        for (const line of [firstItem, a + 1, elseLine + 1]) {
            await foldAt(editor, line);
            const hidden = new Set(hiddenLines(editor));
            assert.ok(!ends.some((end) => hidden.has(end)), `folding line ${line} hides a #@ end`);
            assert.ok(!hidden.has(elseLine), `folding line ${line} hides #@ else`);
        }
    });

    test('the #@ folds come back after the YAML language server restarts', async function () {
        if (!WITH_REDHAT) {
            this.skip();
        }
        this.timeout(60000);
        const { document, editor } = await showForFolding('values-from.yaml');
        const a = lineOf(document, '#@ if(data.values.platform == "a"):');
        assert.deepStrictEqual(await foldHides(editor, a), [a + 1, a + 2]);

        // Only the language server started by this test window's extension host.
        const servers = () => {
            try {
                return childProcess.execSync(`pgrep -P ${process.pid} -f languageserver`).toString().trim().split('\n').filter(Boolean).map(Number);
            } catch {
                return [];
            }
        };
        const before = servers();
        assert.ok(before.length, 'no Red Hat YAML language server found');
        const registrations = api.foldingRegistrations.count;
        before.forEach((pid) => process.kill(pid));

        let result = [];
        for (let waited = 0; waited < 30000; waited += 1000) {
            await sleep(1000);
            if (api.foldingRegistrations.count > registrations && servers().length) {
                await sleep(500);
                result = await foldHides(editor, a);
                if (result.length && result[0] === a + 1 && result[1] === a + 2) {
                    break;
                }
            }
        }
        assert.deepStrictEqual(result, [a + 1, a + 2], `registrations ${registrations} -> ${api.foldingRegistrations.count}`);
    });
});

suite('Regions (pure helpers)', () => {
    const r = (start, end) => ({ start, end });

    test('finds folded gaps between visible ranges', () => {
        assert.deepStrictEqual(api.regions.hiddenGaps([r(0, 5), r(9, 20), r(21, 30)]), [{ header: 5, end: 8 }]);
    });

    test('scrolling a fold out of view is not an unfold', () => {
        const { unfolded } = api.regions.diffGaps([{ header: 5, end: 8 }], [], [r(20, 60)]);
        assert.deepStrictEqual(unfolded, []);
    });

    test('children that stay folded are not reported as new folds', () => {
        const { unfolded, folded } = api.regions.diffGaps([{ header: 2, end: 20 }], [{ header: 5, end: 8 }], [r(0, 5), r(9, 40)]);
        assert.deepStrictEqual(unfolded, [{ header: 2, end: 20 }]);
        assert.deepStrictEqual(folded, []);
    });

    test('region lookup, parents and selection spans', () => {
        const ranges = [r(0, 20), r(2, 10), r(4, 6), r(12, 18)];
        assert.deepStrictEqual(api.regions.regionAt(ranges, 4), r(4, 6));
        assert.deepStrictEqual(api.regions.regionAt(ranges, 5), r(4, 6));
        assert.deepStrictEqual(api.regions.regionAt(ranges, 11), r(0, 20));
        assert.deepStrictEqual(api.regions.parentOf(ranges, ranges[2]), r(2, 10));
        const chains = [{ kind: 'if', branches: [{ keyword: 'if', line: 2 }, { keyword: 'else', line: 12 }], end: 19 }];
        const byStart = new Map(ranges.map((range) => [range.start, range]));
        assert.deepStrictEqual(api.regions.selectionSpans(ranges, chains, byStart, 5), [r(4, 6), r(2, 10), r(2, 19), r(0, 20)]);
    });

    test('labels keep a # inside quotes', () => {
        const { headerLabel } = api.regions;
        assert.strictEqual(headerLabel(['url: "http://x #frag" # note'], 0), 'url: "http://x #frag"');
        assert.strictEqual(headerLabel(['metadata:  # the meta'], 0), 'metadata:');
        assert.strictEqual(headerLabel(['name: #@ data.values.name'], 0), 'name:');
    });

    test('summaries do not repeat the end line', () => {
        const chain = { kind: 'if', branches: [{ keyword: 'if', line: 1 }], end: 29 };
        assert.strictEqual(api.regions.summaryText({ start: 1, end: 29 }, chain, 0, false), '▾ 28 lines → L30');
        const inner = { kind: 'if', branches: [{ keyword: 'if', line: 10 }, { keyword: 'else', line: 24 }], end: 28 };
        assert.strictEqual(api.regions.summaryText({ start: 10, end: 16 }, inner, 0, false), '▾ 6 lines → L17 · else L25');
        assert.strictEqual(api.regions.summaryText({ start: 24, end: 27 }, inner, 1, false), '▾ 3 lines → L28 · end L29');
        assert.strictEqual(api.regions.summaryText({ start: 24, end: 27 }, inner, 1, true), '⋯ 3 hidden lines · L26–L28');
    });
});

suite('Regions in the editor', () => {
    const configuration = () => vscode.workspace.getConfiguration('yttLanguageSupport');
    const KEYS = ['folding.highlightOnUnfold', 'folding.flashDuration', 'folding.activeScope', 'folding.regionSummary', 'folding.hover'];
    const reset = async () => {
        for (const key of KEYS) {
            await configuration().update(key, undefined, vscode.ConfigurationTarget.Global);
        }
    };
    const set = (key, value) => configuration().update(key, value, vscode.ConfigurationTarget.Global);
    const inspect = (editor) => api.regions.inspect(editor);
    const STEP_MS = 300;

    setup(async () => {
        await reset();
        // Long enough that flashes never expire in the middle of a check.
        await set('folding.flashDuration', 10000);
    });
    suiteTeardown(reset);
    teardown(async () => {
        while (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.isUntitled) {
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        }
    });

    const unfoldAt = async (line) => {
        await vscode.commands.executeCommand('editor.unfold', { levels: 1, selectionLines: [line] });
        await sleep(STEP_MS);
    };
    const foldOnly = async (line) => {
        await vscode.commands.executeCommand('editor.fold', { levels: 1, direction: 'down', selectionLines: [line] });
        await sleep(STEP_MS);
    };
    const putCursor = async (editor, line, character = 0) => {
        editor.selection = new vscode.Selection(line, character, line, character);
        await sleep(STEP_MS);
    };

    async function showUntitled(content) {
        const document = await vscode.workspace.openTextDocument({ language: 'yaml', content });
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        await sleep(SETTLE_MS);
        return { document, editor };
    }

    const EDIT_SETTLE_MS = 1100;
    const bigBlock = (keys) => {
        const body = Array.from({ length: keys }, (_, index) => `  key${index}: ${index}`).join('\n');
        return `#@ if data.values.big:\nbig:\n${body}\n#@ end\nafter: 1\n`;
    };

    const manyBlocks = (count) => Array.from({ length: count }, (_, index) =>
        `#@ if data.values.item${index}:\nitem${index}:\n  name: a\n  value: b\n#@ end`).join('\n') + '\n';

    test('unfolding flashes exactly the revealed lines and labels the end', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        const innerEnd = lineOf(document, '#@ end', 1);
        await foldAt(editor, elseLine);
        await sleep(STEP_MS);
        assert.deepStrictEqual(inspect(editor).flashes, [], 'folding must not flash');

        await unfoldAt(elseLine);
        const [flash, ...rest] = inspect(editor).flashes;
        assert.deepStrictEqual(rest, []);
        assert.strictEqual(flash.header, elseLine);
        assert.strictEqual(flash.end, innerEnd - 1);
        assert.strictEqual(flash.labelLine, innerEnd - 1);
        assert.strictEqual(flash.text, `◀ end of #@ else · 3 lines, L${elseLine + 2}–L${innerEnd}`);
    });

    test('the flash fades after the configured duration', async () => {
        await set('folding.flashDuration', 1200);
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        await foldAt(editor, elseLine);
        await unfoldAt(elseLine);
        assert.strictEqual(inspect(editor).flashes.length, 1);
        await sleep(1500);
        assert.deepStrictEqual(inspect(editor).flashes, []);
    });

    test('unfolding a parent keeps folded children out of the flash label', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const outerIf = lineOf(document, '#@ if data.values.version in ["1.0", "1.1"]:');
        const elseLine = lineOf(document, '#@ else:');
        const outerEnd = lineOf(document, '#@ end', 2);
        await vscode.commands.executeCommand('editor.unfoldAll');
        await sleep(100);
        await foldOnly(elseLine);
        await foldOnly(outerIf);
        await unfoldAt(outerIf);
        assert.ok(hiddenLines(editor).length > 0, 'the #@ else branch should still be folded');
        const flashes = inspect(editor).flashes;
        assert.strictEqual(flashes.length, 1, JSON.stringify(flashes));
        assert.strictEqual(flashes[0].header, outerIf);
        assert.strictEqual(flashes[0].end, outerEnd);
        assert.ok(flashes[0].text.startsWith('◀ end of #@ if'), flashes[0].text);
    });

    test('flashes in plain YAML too, labelled with the key', async () => {
        const { document, editor } = await showForFolding('plain.yaml');
        const metadata = lineOf(document, 'metadata:');
        await foldAt(editor, metadata);
        await unfoldAt(metadata);
        const flashes = inspect(editor).flashes;
        assert.strictEqual(flashes.length, 1, JSON.stringify(flashes));
        assert.ok(flashes[0].text.startsWith('◀ end of metadata:'), flashes[0].text);
    });

    test('folding something else or editing clears the flash', async () => {
        const { document, editor } = await showUntitled(manyBlocks(4));
        await foldOnly(0);
        await unfoldAt(0);
        assert.strictEqual(inspect(editor).flashes.length, 1);
        await foldOnly(5);
        assert.deepStrictEqual(inspect(editor).flashes, [], 'a new fold clears the flash');

        await unfoldAt(5);
        assert.strictEqual(inspect(editor).flashes.length, 1);
        await editor.edit((edit) => edit.insert(new vscode.Position(document.lineCount - 1, 0), 'extra: 1\n'));
        await sleep(STEP_MS);
        assert.deepStrictEqual(inspect(editor).flashes, [], 'an edit clears the flash');

        await foldOnly(5);
        await sleep(EDIT_SETTLE_MS);
        await unfoldAt(5);
        assert.strictEqual(inspect(editor).flashes.length, 1);
        await putCursor(editor, 7);
        assert.strictEqual(inspect(editor).flashes.length, 1, 'moving inside the region keeps the flash');
        await putCursor(editor, 15);
        assert.deepStrictEqual(inspect(editor).flashes, [], 'moving out of the region clears the flash');
    });

    test('scrolling does not flash, and an off-screen end shows in the status bar', async () => {
        const body = Array.from({ length: 300 }, (_, index) => `  key${index}: ${index}`).join('\n');
        const { editor } = await showUntitled(`#@ if data.values.big:\nbig:\n${body}\n#@ end\nafter: 1\n`);
        await foldOnly(0);
        editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
        await sleep(STEP_MS);
        assert.deepStrictEqual(inspect(editor).flashes, []);

        await unfoldAt(0);
        const state = inspect(editor);
        assert.strictEqual(state.flashes.length, 1);
        assert.strictEqual(state.status, '$(fold-down) #@ if ends at L302', JSON.stringify(state));

        editor.revealRange(new vscode.Range(301, 0, 301, 0), vscode.TextEditorRevealType.InCenter);
        await sleep(STEP_MS);
        assert.strictEqual(inspect(editor).status, undefined, 'the status entry goes away once the end is on screen');

        await foldOnly(1);
        editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
        await sleep(STEP_MS);
        editor.revealRange(new vscode.Range(303, 0, 303, 0), vscode.TextEditorRevealType.AtTop);
        await sleep(STEP_MS);
        assert.deepStrictEqual(inspect(editor).flashes, [], 'scrolling a fold away and back is not an unfold');
    });

    test('the first unfold after an edit still flashes', async () => {
        const { editor } = await showUntitled(manyBlocks(4));
        await foldOnly(5);
        // Same line count: VS Code reports no visible-range change for the edit.
        await editor.edit((edit) => edit.insert(new vscode.Position(2, 9), 'x'));
        await sleep(EDIT_SETTLE_MS);
        await unfoldAt(5);
        assert.deepStrictEqual(inspect(editor).flashes.map((flash) => flash.header), [5], 'after an edit within a line');

        await foldOnly(5);
        // A new line above the fold moves it down by one.
        await editor.edit((edit) => edit.insert(new vscode.Position(3, 0), '  extra: 1\n'));
        await sleep(EDIT_SETTLE_MS);
        await unfoldAt(6);
        assert.deepStrictEqual(inspect(editor).flashes.map((flash) => flash.header), [6], 'after an edit that adds a line above');
    });

    test('scrolling folded children into view keeps the flash', async () => {
        const groups = Array.from({ length: 100 }, (_, index) => `  group${index}:\n    a: 1\n    b: 2`).join('\n');
        const { document, editor } = await showUntitled(`#@ if data.values.big:\nbig:\n${groups}\n#@ end\nafter: 1\n`);
        const groupLines = Array.from({ length: 100 }, (_, index) => 2 + index * 3);
        await vscode.commands.executeCommand('editor.fold', { levels: 1, direction: 'down', selectionLines: groupLines });
        await sleep(STEP_MS);
        await foldOnly(0);
        editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
        await sleep(STEP_MS);
        await unfoldAt(0);
        assert.strictEqual(inspect(editor).flashes.length, 1, 'unfolded');
        const end = lineOf(document, '#@ end') - 1;

        editor.revealRange(new vscode.Range(end + 1, 0, end + 1, 0), vscode.TextEditorRevealType.InCenter);
        await sleep(STEP_MS);
        assert.ok(hiddenLines(editor).includes(end - 1), 'the children are still folded');
        assert.strictEqual(inspect(editor).flashes.length, 1, 'folded children scrolling into view are not new folds');
        assert.strictEqual(inspect(editor).status, undefined, 'the end is on screen');
    });

    test('the status entry outlives the flash until the end is seen or the region is left', async () => {
        await set('folding.flashDuration', 300);
        const { editor } = await showUntitled(bigBlock(300));
        await foldOnly(0);
        editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
        await sleep(STEP_MS);
        await unfoldAt(0);
        await sleep(600);
        let state = inspect(editor);
        assert.deepStrictEqual(state.flashes, [], 'the flash faded');
        assert.strictEqual(state.status, '$(fold-down) #@ if ends at L302', 'the status entry stays');

        await vscode.commands.executeCommand('yttLanguageSupport.revealLine', { line: 301 });
        await sleep(STEP_MS);
        assert.strictEqual(editor.selection.active.line, 301, 'clicking it goes to the end');
        assert.strictEqual(inspect(editor).status, undefined, 'gone once the end is on screen');

        await foldOnly(0);
        editor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
        await sleep(STEP_MS);
        await unfoldAt(0);
        await sleep(600);
        assert.ok(inspect(editor).status, 'shown again for the next unfold');
        await putCursor(editor, 303);
        state = inspect(editor);
        assert.strictEqual(state.status, undefined, 'gone once the cursor leaves the region');
    });

    test('scrolling past the last key of a file never flashes it', async () => {
        // The last key runs to the end of the file, so when it is the bottom
        // row nothing visible follows it, which looks like a fold.
        const fields = Array.from({ length: 60 }, (_, index) => `field${index}: ${index}`).join('\n');
        const spec = Array.from({ length: 200 }, (_, index) => `  key${index}: ${index}`).join('\n');
        await vscode.commands.executeCommand('workbench.action.closePanel');
        await showUntitled(`apiVersion: v1\nkind: ConfigMap\n${fields}\nspec:\n${spec}\n`);
        const seen = [];
        try {
            // A smaller editor than when the file was first shown.
            await vscode.commands.executeCommand('workbench.action.togglePanel');
            // The panel takes focus; editorScroll scrolls the focused editor.
            await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
            await sleep(STEP_MS);
            vscode.window.activeTextEditor.revealRange(new vscode.Range(0, 0, 0, 0), vscode.TextEditorRevealType.AtTop);
            await sleep(STEP_MS);
            for (let step = 0; step < 120; step++) {
                await vscode.commands.executeCommand('editorScroll', { to: 'down', by: 'line', value: 1 });
                await sleep(30);
                // Focusing the editor group can hand out a new editor object.
                seen.push(...inspect(vscode.window.activeTextEditor).flashes.map((flash) => flash.text));
            }
            const top = vscode.window.activeTextEditor.visibleRanges[0].start.line;
            assert.ok(top >= 100, `the editor scrolled (top line ${top})`);
        } finally {
            await vscode.commands.executeCommand('workbench.action.closePanel');
        }
        assert.deepStrictEqual([...new Set(seen)], [], 'scrolling is not an unfold');
    });

    test('with highlightOnUnfold off, Unfold All reports nothing', async () => {
        await set('folding.highlightOnUnfold', 'off');
        const documents = Array.from({ length: 20 }, (_, index) =>
            `---\n#@ if data.values.item${index}:\nitem${index}:\n  name: a\n  value: b\n#@ end`).join('\n') + '\n';
        const { editor } = await showUntitled(documents);
        await vscode.commands.executeCommand('editor.foldAll');
        await sleep(STEP_MS);
        await vscode.commands.executeCommand('editor.unfoldAll');
        await sleep(STEP_MS);
        const state = inspect(editor);
        assert.deepStrictEqual(state.flashes, []);
        assert.strictEqual(state.bulkUnfold, 0, 'no Unfold All report');
    });

    test('unfolding many regions at once does not flash', async () => {
        // Separate documents, so Unfold All opens many folds even when a YAML
        // extension also folds each document's root mapping.
        const documents = Array.from({ length: 20 }, (_, index) =>
            `---\n#@ if data.values.item${index}:\nitem${index}:\n  name: a\n  value: b\n#@ end`).join('\n') + '\n';
        const { editor } = await showUntitled(documents);
        await vscode.commands.executeCommand('editor.foldAll');
        await sleep(STEP_MS);
        await vscode.commands.executeCommand('editor.unfoldAll');
        await sleep(STEP_MS);
        const state = inspect(editor);
        assert.deepStrictEqual(state.flashes, []);
        assert.ok(state.bulkUnfold > 8, `bulkUnfold: ${state.bulkUnfold}`);
    });

    test('highlightOnUnfold off disables the flash', async () => {
        await set('folding.highlightOnUnfold', 'off');
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        await foldAt(editor, elseLine);
        await unfoldAt(elseLine);
        assert.deepStrictEqual(inspect(editor).flashes, []);
    });

    test('the scope bar marks the #@ branch that contains the cursor', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        const operator = lineOf(document, 'operator:', 3);
        const innerEnd = lineOf(document, '#@ end', 1);
        await putCursor(editor, operator, 4);
        assert.deepStrictEqual(inspect(editor).scope, { start: elseLine, end: innerEnd }, 'the last branch runs through its #@ end');

        await putCursor(editor, lineOf(document, 'kind: ConfigMap'));
        assert.strictEqual(inspect(editor).scope, null, 'no scope outside #@ blocks');

        await set('folding.activeScope', 'innermost');
        await putCursor(editor, operator, 4);
        assert.deepStrictEqual(inspect(editor).scope, { start: operator, end: operator + 1 });

        await set('folding.activeScope', 'off');
        await putCursor(editor, operator, 5);
        assert.strictEqual(inspect(editor).scope, null);
    });

    test('on a #@ end line the scope bar marks the block it closes', async () => {
        const { document, editor } = await showForFolding('values-from.yaml');
        const forLine = lineOf(document, '#@ for s in data.values.shards:');
        const platform = lineOf(document, '#@ if(hasattr(data.values, "platform")):');
        const a = lineOf(document, '#@ if(data.values.platform == "a"):');
        const aEnd = lineOf(document, '#@ end', 1);
        const platformEnd = lineOf(document, '#@ end', 3);
        const forEnd = lineOf(document, '#@ end', 6);

        await putCursor(editor, a + 1);
        assert.deepStrictEqual(inspect(editor).scope, { start: a, end: aEnd }, 'a branch runs through its #@ end');
        await putCursor(editor, aEnd);
        assert.deepStrictEqual(inspect(editor).scope, { start: a, end: aEnd }, '#@ end of the inner block');
        await putCursor(editor, platformEnd);
        assert.deepStrictEqual(inspect(editor).scope, { start: platform, end: platformEnd }, '#@ end of the outer block');
        assert.deepStrictEqual(inspect(editor).summaries, [{ line: platform, text: `▾ block L${platform + 1}–L${platformEnd + 1}` }],
            'the summary describes the whole block the bar marks');
        const debug = lineOf(document, '#@ if data.values.debug:');
        const debugEnd = lineOf(document, '#@ end', 5);
        await putCursor(editor, debugEnd);
        assert.deepStrictEqual(inspect(editor).summaries, [{ line: debug, text: `▾ block L${debug + 1}–L${debugEnd + 1} · 2 branches` }]);
        await putCursor(editor, forEnd);
        assert.deepStrictEqual(inspect(editor).scope, { start: forLine, end: forEnd }, '#@ end of the #@ for');
        assert.ok(inspect(editor).summaries.some((summary) => summary.line === forLine), 'the summary follows the marked block');
    });

    test('Fold #@ Branches folds the innermost blocks and keeps the outline visible', async () => {
        const { document, editor } = await showForFolding('values-from.yaml');
        const platform = lineOf(document, '#@ if(hasattr(data.values, "platform")):');
        const a = lineOf(document, '#@ if(data.values.platform == "a"):');
        const b = lineOf(document, '#@ if(data.values.platform == "b"):');
        const extra = lineOf(document, '#@ if(hasattr(s, "extra")):');
        const debug = lineOf(document, '#@ if data.values.debug:');
        const elseLine = lineOf(document, '#@ else:');

        await putCursor(editor, 0);
        const folded = await vscode.commands.executeCommand('yttLanguageSupport.foldBranches');
        await sleep(STEP_MS);
        assert.deepStrictEqual(folded, [a, b, extra, debug, elseLine]);
        const hidden = hiddenLines(editor);
        assert.deepStrictEqual(hidden, [a + 1, a + 2, b + 1, b + 2, extra + 1, extra + 2, debug + 1, elseLine + 1, elseLine + 2, elseLine + 3]);
        assert.ok(!hidden.includes(platform));

        await vscode.commands.executeCommand('editor.unfoldAll');
        await putCursor(editor, b + 1);
        assert.deepStrictEqual(await vscode.commands.executeCommand('yttLanguageSupport.foldBranches'), [a, extra, debug, elseLine],
            'the block with the cursor stays open');
    });

    test('typing waits for a pause before refreshing the cues', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const kind = lineOf(document, 'kind: Secret');
        await putCursor(editor, kind, document.lineAt(kind).text.length);
        await sleep(400);
        const before = inspect(editor).refreshes;
        for (let index = 0; index < 8; index++) {
            await editor.edit((edit) => edit.insert(editor.selection.active, 'x'));
            await sleep(60);
        }
        assert.strictEqual(inspect(editor).refreshes, before, 'no refresh while typing');
        await sleep(500);
        assert.ok(inspect(editor).refreshes > before, 'refreshes after the pause');
    });

    test('plain YAML never computes the ytt structure', async () => {
        const { document, editor } = await showForFolding('plain.yaml');
        const metadata = lineOf(document, 'metadata:');
        await putCursor(editor, metadata + 1);
        await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, new vscode.Position(metadata, 2));
        await vscode.commands.executeCommand('vscode.executeSelectionRangeProvider', document.uri, [new vscode.Position(metadata, 2)]);
        await foldAt(editor, metadata);
        await unfoldAt(metadata);
        assert.strictEqual(inspect(editor).flashes.length, 1, 'the flash still works');
        assert.strictEqual(api.getAnalysis(document).foldingComputed, false);
    });

    test('no scope bar or summaries in plain YAML', async () => {
        const { editor } = await showForFolding('plain.yaml');
        await putCursor(editor, 2);
        assert.strictEqual(inspect(editor).scope, null);
        assert.deepStrictEqual(inspect(editor).summaries, []);
    });

    test('summaries describe the active branch and folded #@ headers', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const ifLine = lineOf(document, '#@ if data.values.environment in ["dev", "test"]:');
        const elifLine = lineOf(document, '#@ elif data.values.environment in ["stage"]:');
        const elseLine = lineOf(document, '#@ else:');
        await putCursor(editor, elseLine + 2);
        assert.deepStrictEqual(inspect(editor).summaries, [
            { line: elseLine, text: `▾ 3 lines → L${elseLine + 4} · end L${elseLine + 5}` }
        ]);

        await foldAt(editor, elifLine);
        await putCursor(editor, ifLine + 2);
        assert.deepStrictEqual(inspect(editor).summaries, [
            { line: ifLine, text: `▾ 6 lines → L${ifLine + 7} · elif L${elifLine + 1}` },
            { line: elifLine, text: `⋯ 6 hidden lines · L${elifLine + 2}–L${elifLine + 7}` }
        ]);

        await set('folding.regionSummary', 'always');
        await sleep(STEP_MS);
        const lines = inspect(editor).summaries.map((summary) => summary.line);
        assert.deepStrictEqual(lines, [1, ifLine, elifLine, elseLine]);

        await set('folding.regionSummary', 'off');
        await sleep(STEP_MS);
        assert.deepStrictEqual(inspect(editor).summaries, []);
    });

    test('hover on a #@ line shows the block structure', async () => {
        const document = await openFixture('branches.yaml');
        const ifLine = lineOf(document, '#@ if data.values.environment in ["dev", "test"]:');
        const hoverText = async (line) => {
            const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', document.uri, new vscode.Position(line, 4));
            return hovers.flatMap((hover) => hover.contents.map((content) => content.value || String(content))).join('\n');
        };

        const text = await hoverText(ifLine);
        assert.ok(text.includes('**`#@ if`** block · L11–L29\n'), `the title has no line count that would not add up: ${text}`);
        assert.ok(text.includes("| ▶ `#@ if data.values.environment in [\"dev\", \"test\"]:` | L11–L17 | 6 lines |"), text);
        assert.ok(text.includes('| `#@ elif data.values.environment in [\"stage\"]:` | L18–L24 | 6 lines |'), text);
        assert.ok(text.includes('| `#@ else:` | L25–L28 | 3 lines |'), text);
        assert.ok(text.includes('| `#@ end` | L29 | |'), text);
        assert.ok(text.includes('[Select branch](command:yttLanguageSupport.selectLines'), text);

        assert.ok((await hoverText(lineOf(document, '#@ end', 1))).includes('| ▶ `#@ end` | L29 | |'));
        assert.ok(!(await hoverText(ifLine + 2)).includes('block ·'), 'no ytt hover on YAML lines');

        await set('folding.hover', false);
        assert.ok(!(await hoverText(ifLine)).includes('block ·'), 'folding.hover off');
    });

    test('Select Fold Region selects the region and grows on repeat', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        const operator = lineOf(document, 'operator:', 3);
        await putCursor(editor, operator, 2);
        const lines = () => [editor.selection.start.line, editor.selection.end.line];
        const selectRegion = () => vscode.commands.executeCommand('yttLanguageSupport.selectFoldRegion');

        await selectRegion();
        assert.deepStrictEqual(lines(), [operator, operator + 1]);
        assert.strictEqual(editor.selection.start.character, 0);
        assert.strictEqual(editor.selection.end.character, document.lineAt(operator + 1).text.length);
        // The block scalar is the only node in the #@ else branch, so the
        // branch owns that fold.
        await selectRegion();
        assert.deepStrictEqual(lines(), [elseLine, elseLine + 3], '#@ else branch');
        await selectRegion();
        const [start, end] = lines();
        assert.ok(start < elseLine && end >= elseLine + 3, `parent region ${start}-${end}`);
    });

    test('Unfold and Select reveals and selects a folded region', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const elseLine = lineOf(document, '#@ else:');
        await foldAt(editor, elseLine);
        await putCursor(editor, elseLine);
        await vscode.commands.executeCommand('yttLanguageSupport.unfoldAndSelect');
        await sleep(STEP_MS);
        assert.deepStrictEqual(hiddenLines(editor), []);
        assert.deepStrictEqual([editor.selection.start.line, editor.selection.end.line], [elseLine, elseLine + 3]);
    });

    test('region start/end and branch navigation', async () => {
        const { document, editor } = await showForFolding('branches.yaml');
        const ifLine = lineOf(document, '#@ if data.values.environment in ["dev", "test"]:');
        const elifLine = lineOf(document, '#@ elif data.values.environment in ["stage"]:');
        const elseLine = lineOf(document, '#@ else:');
        const innerEnd = lineOf(document, '#@ end', 1);
        const outerEnd = lineOf(document, '#@ end', 2);
        const operator = lineOf(document, 'operator:', 3);
        const run = async (command) => {
            await vscode.commands.executeCommand(`yttLanguageSupport.${command}`);
            return editor.selection.active.line;
        };

        await putCursor(editor, operator);
        assert.strictEqual(await run('goToRegionEnd'), operator + 1);
        assert.strictEqual(await run('goToRegionEnd'), innerEnd, 'regions ending on the same line are skipped; stringData ends on the inner #@ end');
        assert.strictEqual(await run('goToRegionEnd'), outerEnd);
        await putCursor(editor, operator);
        assert.strictEqual(await run('goToRegionStart'), elseLine, 'from a region header, go to the parent start');

        await putCursor(editor, ifLine + 2);
        assert.strictEqual(await run('goToNextBranch'), elifLine);
        assert.strictEqual(await run('goToNextBranch'), elseLine);
        assert.strictEqual(await run('goToNextBranch'), innerEnd);
        assert.strictEqual(await run('goToNextBranch'), ifLine, 'wraps around');
        assert.strictEqual(await run('goToPreviousBranch'), innerEnd, 'wraps around backwards');
        assert.strictEqual(await run('goToPreviousBranch'), elseLine);
        assert.strictEqual(editor.selection.active.character, 2, 'lands on the first non-blank character');
    });

    test('Expand Selection follows fold regions and whole #@ blocks', async () => {
        const document = await openFixture('branches.yaml');
        const ifLine = lineOf(document, '#@ if data.values.environment in ["dev", "test"]:');
        const elseLine = lineOf(document, '#@ else:');
        const innerEnd = lineOf(document, '#@ end', 1);
        const operator = lineOf(document, 'operator:', 3);
        const [result] = await vscode.commands.executeCommand('vscode.executeSelectionRangeProvider', document.uri, [new vscode.Position(operator + 1, 6)]);
        const spans = [];
        for (let current = result; current; current = current.parent) {
            spans.push(`${current.range.start.line}-${current.range.end.line}`);
        }
        for (const expected of [`${operator}-${operator + 1}`, `${elseLine}-${elseLine + 3}`, `${ifLine}-${innerEnd}`]) {
            assert.ok(spans.includes(expected), `${expected} missing from ${spans.join(' ')}`);
        }
    });

    test('the manifest contributes the commands, settings and colors', () => {
        const manifest = vscode.extensions.getExtension(EXTENSION_ID).packageJSON;
        const commands = manifest.contributes.commands.map((command) => command.command);
        for (const id of ['selectFoldRegion', 'unfoldAndSelect', 'goToRegionStart', 'goToRegionEnd', 'goToNextBranch', 'goToPreviousBranch', 'foldBranches']) {
            assert.ok(commands.includes(`yttLanguageSupport.${id}`), id);
        }
        const hidden = manifest.contributes.menus.commandPalette.filter((entry) => entry.when === 'false').map((entry) => entry.command);
        assert.deepStrictEqual(hidden.sort(), ['yttLanguageSupport.revealLine', 'yttLanguageSupport.selectLines']);
        const colors = manifest.contributes.colors.map((color) => color.id);
        assert.deepStrictEqual(colors, ['ytt.unfoldedRegionBackground', 'ytt.unfoldedRegionBorder', 'ytt.activeScopeBorder', 'ytt.regionSummaryForeground']);
        for (const key of KEYS) {
            assert.ok(manifest.contributes.configuration.properties[`yttLanguageSupport.${key}`], key);
        }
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
