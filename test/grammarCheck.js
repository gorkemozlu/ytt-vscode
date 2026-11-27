'use strict';

// Tokenizes sample lines with the same TextMate engine VS Code uses, loading
// the YAML grammar from the VS Code build under test and the ytt grammars from
// the extension under test (the repository or the installed .vsix).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const oniguruma = require('vscode-oniguruma');
const textmate = require('vscode-textmate');

function findYamlSyntaxes(vscodeExecutablePath) {
    const candidates = [
        path.resolve(vscodeExecutablePath, '..', '..', 'Resources', 'app', 'extensions', 'yaml', 'syntaxes'),
        path.resolve(path.dirname(vscodeExecutablePath), 'resources', 'app', 'extensions', 'yaml', 'syntaxes')
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) {
        throw new Error(`YAML grammar not found next to ${vscodeExecutablePath}`);
    }
    return found;
}

async function createRegistry(extensionDir, yamlSyntaxes) {
    const wasm = fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'));
    await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));

    const grammars = {};
    for (const file of fs.readdirSync(yamlSyntaxes)) {
        if (file.endsWith('.json')) {
            const grammar = JSON.parse(fs.readFileSync(path.join(yamlSyntaxes, file), 'utf8'));
            grammars[grammar.scopeName] = grammar;
        }
    }
    for (const file of ['ytt.tmLanguage.json', 'ytt.injection.tmLanguage.json']) {
        const grammar = JSON.parse(fs.readFileSync(path.join(extensionDir, 'syntaxes', file), 'utf8'));
        grammars[grammar.scopeName] = grammar;
    }

    // Mirror VS Code: injections come from `injectTo` in the extension manifest.
    const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8'));
    const injections = {};
    for (const contribution of manifest.contributes.grammars) {
        for (const target of contribution.injectTo || []) {
            (injections[target] = injections[target] || []).push(contribution.scopeName);
        }
    }

    return new textmate.Registry({
        onigLib: Promise.resolve({
            createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
            createOnigString: (text) => new oniguruma.OnigString(text)
        }),
        loadGrammar: async (scopeName) => grammars[scopeName] || null,
        getInjections: (scopeName) => injections[scopeName]
    });
}

function scopeOf(grammar, line, text) {
    const { tokens } = grammar.tokenizeLine(line, textmate.INITIAL);
    const token = tokens.find((candidate) => line.slice(candidate.startIndex, candidate.endIndex).trim() === text);
    assert.ok(token, `no token "${text}" in: ${line}`);
    return token.scopes[token.scopes.length - 1];
}

async function checkGrammars(extensionDir, vscodeExecutablePath) {
    const registry = await createRegistry(extensionDir, findYamlSyntaxes(vscodeExecutablePath));
    const results = [];

    for (const scopeName of ['source.yaml', 'source.ytt']) {
        const grammar = await registry.loadGrammar(scopeName);
        const expect = (line, text, scope) => {
            assert.strictEqual(scopeOf(grammar, line, text), scope, `${scopeName}: "${text}" in ${line}`);
            results.push(`${scopeName}: ${text} -> ${scope}`);
        };

        expect('#@ if data.values.enabled:', 'if', 'keyword.control.ytt');
        expect('#@ else:', 'else', 'keyword.control.ytt');
        expect('#@   pass', 'pass', 'keyword.control.ytt');
        expect('#@if/end data.values.on:', 'if/end', 'keyword.control.ytt');
        expect('#@ def labels(app):', 'labels', 'entity.name.function.ytt');
        expect('#@template/replace()', 'template', 'support.type.annotation-root.ytt');
        expect('#@assert/validate("x")', 'assert', 'support.type.annotation-root.ytt');
        expect('#@overlay/match by=overlay.subset({"kind": "X"})', 'overlay', 'support.type.annotation-root.ytt');
        expect('#@ yaml.encode(data.values)', 'yaml.encode', 'support.function.ytt');
        expect('name: #@ data.values.name', 'data', 'support.variable.module.ytt');
        expect('- #@ item.name', 'item.name', 'variable.other.ytt');
        expect('kind: ConfigMap #! trailing note', '#!', 'punctuation.definition.comment.ytt');
        expect('name: #@ "a" if True else "b"', 'else', 'keyword.control.inline.ytt');
        expect('#! a ytt comment', '#!', 'punctuation.definition.comment.ytt');
        expect('value: "(@= data.values.owner @)"', '(@=', 'punctuation.definition.template.begin.ytt');
    }

    const ytt = await registry.loadGrammar('source.ytt');
    assert.ok(
        ytt.tokenizeLine('# plain comment', textmate.INITIAL).tokens.every((token) => token.scopes.includes('comment.line.number-sign.yaml')),
        'a plain # comment in a .ytt.yaml file is a YAML comment'
    );
    results.push('source.ytt: # plain comment -> comment.line.number-sign.yaml');
    return results;
}

module.exports = { checkGrammars };
