'use strict';

const { execFile } = require('child_process');
const path = require('path');
const vscode = require('vscode');
const regions = require('./regions');

const PLAIN_COMMENT_DIAGNOSTIC_CODE = 'prefer-ytt-comment';
const COMMENT_REFRESH_DELAY_MS = 300;
const VALIDATION_TIMEOUT_MS = 30000;
const VALIDATION_MAX_BUFFER = 10 * 1024 * 1024;
const MAX_EMBEDDED_DEPTH = 4;
const MANAGED_SCHEMES = new Set(['file', 'untitled']);
const RED_HAT_YAML_ID = 'redhat.vscode-yaml';
const FOLDING_REREGISTER_ECHO_MS = 2000;
const FOLDING_REREGISTER_INTERVAL_MS = 10000;
const RED_HAT_WATCH_INTERVAL_MS = 500;
const RED_HAT_WATCH_MS = 60000;
// How often the folding provider has registered, for tests.
const foldingRegistrations = { count: 0 };

// Line kinds produced by analyzeScope().
const BLANK = 0;
const COMMENT = 1; // `#` or `#!` comment line
const YTT = 2; // `#@` line (directive, annotation or Starlark statement)
const CONTENT = 3; // YAML content
const TEXT = 4; // inside a YAML block scalar (`key: |`), i.e. plain text for ytt

const YTT_MARKER_LINE = /(^|\s)#[@!]/;
const PLAIN_YAML_COMMENT_PATTERN = /^\s*#(?![!@])/;
const YTT_ANNOTATION_PATTERN = /^\s*#@(?!(?:if|for)\/end\b)[a-z][\w-]*(?:\/[\w-]+)+/;
const YTT_DIRECTIVE_PATTERN = /^\s*#@\s*(if\/end|for\/end|if|elif|else|for|def|end|load|return|pass|break|continue)\b/;
const YTT_OPEN_PATTERN = /^\s*#@\s*(if|for|def)\b(?!\/)/;
const YTT_BRANCH_PATTERN = /^\s*#@\s*(elif|else)\b/;
const YTT_END_PATTERN = /^\s*#@\s*end\b/;
const YTT_SINGLE_LINE_PATTERN = /^\s*#@\s*(?:if|for)\/end\b/;
const YTT_TEXT_TEMPLATE_PATTERN = /\(@[-=]?[\s\S]*?[-=]?@\)/;
const YAML_SEPARATOR_PATTERN = /^---(?:\s|$)/;
const DASH_PATTERN = /^\s*-(?:\s|$)/;
const EMPTY_KEY_PATTERN = /^\s*[^\s#-][^#]*:\s*(?:#.*)?$/;
const BLOCK_SCALAR_HEADER_PATTERN =
    /^(\s*)((?:-[ \t]+)*)(?:("[^"]*"|'[^']*'|[^\s#'"-][^#]*?|-[^\s#][^#]*?)[ \t]*:[ \t]+)?(?:[!&]\S*[ \t]+)*[|>][-+0-9]*[ \t]*(?:#.*)?$/;
const ONLY_CLOSERS_PATTERN = /^[)\]}][)\]}\s,]*:?$/;

// ---------------------------------------------------------------------------
// Document analysis
// ---------------------------------------------------------------------------

const analysisCache = new Map();

function getAnalysis(document) {
    const key = document.uri ? document.uri.toString() : undefined;
    if (key !== undefined && typeof document.version === 'number') {
        const cached = analysisCache.get(key);
        if (cached && cached.version === document.version && cached.languageId === document.languageId) {
            return cached.analysis;
        }

        const analysis = analyzeDocument(document);
        analysisCache.set(key, { version: document.version, languageId: document.languageId, analysis });
        return analysis;
    }

    return analyzeDocument(document);
}

function forgetAnalysis(document) {
    if (document && document.uri) {
        analysisCache.delete(document.uri.toString());
    }
}

function analyzeDocument(document) {
    const text = document.getText();
    const lines = text.split(/\r?\n/);
    let scope;
    const getScope = () => {
        if (!scope) {
            scope = analyzeScope(lines);
        }
        return scope;
    };

    let yttAware = false;
    let embeddedYtt = false;
    if (document.languageId === 'ytt') {
        yttAware = true;
    } else if (document.languageId === 'yaml' && (text.includes('#@') || text.includes('#!'))) {
        yttAware = hasYttMarkers(lines, getScope());
        embeddedYtt = !yttAware && text.includes('#@') && hasEmbeddedYttMarkers(lines, getScope());
    }

    let structure;
    const getStructure = () => {
        if (!structure) {
            structure = computeFoldingStructure(lines);
        }
        return structure;
    };

    return {
        lines,
        yttAware,
        // ytt templates carried inside block scalars (`overlay.yaml: |`) also
        // benefit from ytt folding, even though the outer file is plain YAML.
        foldingAware: yttAware || embeddedYtt,
        get scope() {
            return getScope();
        },
        get folding() {
            return getStructure().ranges;
        },
        // Whether the folding structure has been computed, for tests.
        get foldingComputed() {
            return Boolean(structure);
        },
        // `#@ if/elif/else/for/def ... #@ end` chains, used by the region
        // features (scope bar, summaries, hover, navigation).
        get chains() {
            return getStructure().chains;
        }
    };
}

function hasYttMarkers(lines, scope) {
    for (let index = 0; index < lines.length; index++) {
        const kind = scope.kinds[index];
        if (kind === BLANK || kind === TEXT) {
            continue;
        }

        if (YTT_MARKER_LINE.test(lines[index])) {
            return true;
        }
    }

    return false;
}

function hasEmbeddedYttMarkers(lines, scope) {
    for (let index = 0; index < lines.length; index++) {
        if (scope.kinds[index] === TEXT && lines[index].trimStart().startsWith('#@')) {
            return true;
        }
    }

    return false;
}

function leadingWhitespace(line) {
    let count = 0;
    while (count < line.length && (line[count] === ' ' || line[count] === '\t')) {
        count++;
    }
    return count;
}

/**
 * Returns the indentation that block scalar content must exceed, or -1 when
 * the line is not a block scalar header (`key: |`, `- |`, `key: >-`, ...).
 */
function blockScalarParentIndent(line) {
    const match = BLOCK_SCALAR_HEADER_PATTERN.exec(line);
    if (!match) {
        return -1;
    }

    const indent = match[1].length;
    const dashes = match[2];
    const key = match[3];
    if (!dashes && key === undefined) {
        return -1;
    }

    if (key !== undefined) {
        return indent + dashes.length;
    }

    return indent + dashes.lastIndexOf('-');
}

/**
 * Classifies every line of one scope (a document, or the dedented content of a
 * block scalar) and finds the block scalars that live directly in it.
 */
function analyzeScope(lines) {
    const count = lines.length;
    const kinds = new Uint8Array(count);
    const indents = new Int32Array(count);
    const scalarEnds = new Int32Array(count).fill(-1);
    const scalars = [];

    let index = 0;
    while (index < count) {
        const line = lines[index];
        const trimmed = line.trim();
        indents[index] = leadingWhitespace(line);

        if (!trimmed) {
            kinds[index] = BLANK;
            index++;
            continue;
        }

        if (trimmed.startsWith('#@')) {
            kinds[index] = YTT;
            index++;
            continue;
        }

        if (trimmed.startsWith('#')) {
            kinds[index] = COMMENT;
            index++;
            continue;
        }

        kinds[index] = CONTENT;
        const parentIndent = blockScalarParentIndent(line);
        if (parentIndent >= 0) {
            let contentIndent = -1;
            let last = -1;
            for (let next = index + 1; next < count; next++) {
                const candidate = lines[next];
                if (!candidate.trim()) {
                    continue;
                }

                const candidateIndent = leadingWhitespace(candidate);
                if (contentIndent === -1) {
                    if (candidateIndent <= parentIndent) {
                        break;
                    }
                    contentIndent = candidateIndent;
                } else if (candidateIndent < contentIndent) {
                    break;
                }

                last = next;
            }

            if (last !== -1) {
                for (let inner = index + 1; inner <= last; inner++) {
                    kinds[inner] = TEXT;
                    indents[inner] = leadingWhitespace(lines[inner]);
                }

                scalarEnds[index] = last;
                scalars.push({ header: index, start: index + 1, end: last, contentIndent });
                index = last + 1;
                continue;
            }
        }

        index++;
    }

    return { kinds, indents, scalarEnds, scalars };
}

function isTextLine(analysis, line) {
    return analysis.scope.kinds[line] === TEXT;
}

// ---------------------------------------------------------------------------
// Folding
// ---------------------------------------------------------------------------

function computeFoldingRanges(lines) {
    return computeFoldingStructure(lines).ranges;
}

function computeFoldingStructure(lines) {
    const out = [];
    const chains = [];
    foldScope(lines, 0, 0, out, chains);
    return {
        ranges: out.sort((left, right) => left.start - right.start || right.end - left.end),
        chains: chains.sort((left, right) => left.branches[0].line - right.branches[0].line)
    };
}

function foldScope(lines, offset, depth, out, chains) {
    const scope = analyzeScope(lines);
    const localChains = collectControlChains(lines, scope);
    for (const chain of localChains) {
        chains.push({
            kind: chain.kind,
            branches: chain.branches.map((branch) => ({ keyword: branch.keyword, line: branch.line + offset })),
            end: chain.end >= 0 ? chain.end + offset : -1
        });
    }

    const ends = computeStructureEnds(lines, scope);
    const yaml = [];

    for (let index = 0; index < lines.length; index++) {
        if (scope.kinds[index] === CONTENT && ends[index] > index && !YAML_SEPARATOR_PATTERN.test(lines[index])) {
            yaml.push({ start: index, end: ends[index], region: false });
        }
    }

    appendDocumentRanges(lines, scope, yaml);

    const controls = collectControlRanges(lines, scope, ends);
    collectStarlarkRanges(lines, scope, controls);
    const clipped = clipToParents(controls, yaml, lines, scope);

    const extended = extendThroughClosers(yaml, localChains, scope);
    for (const range of mergeRanges(clipped, dropBranchDuplicates(clipped, extended, scope))) {
        out.push({ start: range.start + offset, end: range.end + offset, region: range.region });
    }

    if (depth >= MAX_EMBEDDED_DEPTH) {
        return;
    }

    // Block scalars often carry embedded YAML / ytt templates (for example
    // `overlay.yaml: |`). Fold their content as an independent scope.
    for (const scalar of scope.scalars) {
        const inner = lines
            .slice(scalar.start, scalar.end + 1)
            .map((line) => line.slice(Math.min(scalar.contentIndent, leadingWhitespace(line))));
        foldScope(inner, offset + scalar.start, depth + 1, out, chains);
    }
}

/**
 * A YAML node can end with a `#@` block whose `#@ end` comes after the node's
 * last content line. Folding the node hides the block's `#@ if` line, so the
 * fold also takes the `#@ end`; otherwise it would show up alone. Only `#@ end`
 * lines whose block opened inside the node are taken.
 */
function extendThroughClosers(yaml, chains, scope) {
    const openerByEnd = new Map();
    for (const chain of chains) {
        if (chain.end >= 0) {
            openerByEnd.set(chain.end, chain.branches[0].line);
        }
    }

    return yaml.map((range) => {
        if (range.document) {
            return range;
        }
        let end = range.end;
        for (;;) {
            // Blank and `#!` comment lines may sit between the content and the
            // `#@ end`; they are only taken when an `#@ end` follows.
            let next = end + 1;
            while (next < scope.kinds.length && (scope.kinds[next] === BLANK || scope.kinds[next] === COMMENT)) {
                next++;
            }
            const opener = openerByEnd.get(next);
            if (opener === undefined || opener <= range.start || opener > end) {
                break;
            }
            end = next;
        }
        return end === range.end ? range : { ...range, end };
    });
}

/**
 * A `#@` branch that holds a single YAML node folds the same lines as that
 * node. Two fold arrows for one block are noise, and the YAML one would let
 * the `#@` header stand alone, so the branch keeps the fold.
 */
function dropBranchDuplicates(controls, yaml, scope) {
    return yaml.filter((range) => range.document || !controls.some((control) =>
        control.end === range.end && control.start < range.start && onlyDirectivesBetween(scope, control.start, range.start)));
}

function onlyDirectivesBetween(scope, start, end) {
    for (let index = start + 1; index < end; index++) {
        if (scope.kinds[index] === CONTENT || scope.kinds[index] === TEXT) {
            return false;
        }
    }
    return true;
}

function nextContentLine(kinds, fromIndex) {
    for (let index = fromIndex; index < kinds.length; index++) {
        if (kinds[index] === CONTENT) {
            return index;
        }
    }

    return -1;
}

/**
 * For each YAML content line, the last line of the node it starts. Comment and
 * `#@` lines are transparent: they neither end a block nor extend it, so a
 * block always ends on its last real content line.
 */
function computeStructureEnds(lines, scope) {
    const { kinds, indents, scalarEnds } = scope;
    const count = lines.length;
    const ends = new Int32Array(count).fill(-1);

    for (let index = 0; index < count; index++) {
        if (kinds[index] !== CONTENT) {
            continue;
        }

        if (scalarEnds[index] >= 0) {
            ends[index] = scalarEnds[index];
            continue;
        }

        ends[index] = index;
        if (YAML_SEPARATOR_PATTERN.test(lines[index])) {
            continue;
        }

        const first = nextContentLine(kinds, index + 1);
        if (first === -1) {
            continue;
        }

        const indent = indents[index];
        // `key:` followed by a sequence at the same indentation (compact list).
        const compact = indents[first] === indent &&
            DASH_PATTERN.test(lines[first]) &&
            !DASH_PATTERN.test(lines[index]) &&
            EMPTY_KEY_PATTERN.test(lines[index]);

        if (!(indents[first] > indent || compact)) {
            continue;
        }

        let end = index;
        for (let next = first; next < count; next++) {
            if (kinds[next] !== CONTENT) {
                continue;
            }

            if (YAML_SEPARATOR_PATTERN.test(lines[next])) {
                break;
            }

            const child = indents[next] > indent ||
                (compact && indents[next] === indent && DASH_PATTERN.test(lines[next]));
            if (!child) {
                break;
            }

            end = scalarEnds[next] >= 0 ? scalarEnds[next] : next;
        }

        ends[index] = end;
    }

    return ends;
}

function appendDocumentRanges(lines, scope, ranges) {
    const separators = [];
    for (let index = 0; index < lines.length; index++) {
        if (scope.kinds[index] === CONTENT && YAML_SEPARATOR_PATTERN.test(lines[index])) {
            separators.push(index);
        }
    }

    for (let position = 0; position < separators.length; position++) {
        const start = separators[position];
        const limit = position + 1 < separators.length ? separators[position + 1] : lines.length;
        // Like YAML language servers, a document runs to its last non-blank
        // line, trailing comments and `#@ end` lines included.
        let end = limit - 1;
        while (end > start && scope.kinds[end] === BLANK) {
            end--;
        }

        if (end > start) {
            ranges.push({ start, end, region: false, document: true });
        }
    }
}

/** For each line, the index of the next `---` separator (or the line count). */
function nextSeparators(lines, scope) {
    const next = new Int32Array(lines.length);
    let boundary = lines.length;
    for (let index = lines.length - 1; index >= 0; index--) {
        next[index] = boundary;
        if (scope.kinds[index] === CONTENT && YAML_SEPARATOR_PATTERN.test(lines[index])) {
            boundary = index;
        }
    }
    return next;
}

function collectControlRanges(lines, scope, ends) {
    const { kinds } = scope;
    const ranges = [];
    const stack = [];

    const pushSegment = (start, boundary) => {
        let end = boundary - 1;
        while (end > start && kinds[end] === BLANK) {
            end--;
        }

        if (end > start) {
            ranges.push({ start, end, region: true, outermost: stack.length === 0 });
        }
    };

    for (let index = 0; index < lines.length; index++) {
        if (kinds[index] !== YTT) {
            continue;
        }

        const line = lines[index];
        if (YTT_SINGLE_LINE_PATTERN.test(line)) {
            const target = nextContentLine(kinds, index + 1);
            if (target !== -1) {
                const end = Math.max(target, ends[target]);
                ranges.push({ start: index, end, region: true });
            }
            continue;
        }

        const open = YTT_OPEN_PATTERN.exec(line);
        if (open) {
            stack.push({ kind: open[1], segmentStart: index });
            continue;
        }

        if (YTT_BRANCH_PATTERN.test(line)) {
            const current = stack[stack.length - 1];
            if (current && current.kind === 'if') {
                stack.pop();
                pushSegment(current.segmentStart, index);
                stack.push(current);
                current.segmentStart = index;
            }
            continue;
        }

        if (YTT_END_PATTERN.test(line)) {
            const current = stack.pop();
            if (current) {
                pushSegment(current.segmentStart, index);
            }
        }
    }

    return ranges;
}

/** The `#@ if` / `#@ elif` / `#@ else` / `#@ end` lines that belong together. */
function collectControlChains(lines, scope) {
    const chains = [];
    const stack = [];
    for (let index = 0; index < lines.length; index++) {
        if (scope.kinds[index] !== YTT) {
            continue;
        }

        const line = lines[index];
        const single = /^\s*#@\s*((?:if|for)\/end)\b/.exec(line);
        if (single) {
            chains.push({ kind: single[1], branches: [{ keyword: single[1], line: index }], end: -1 });
            continue;
        }

        const open = YTT_OPEN_PATTERN.exec(line);
        if (open) {
            const chain = { kind: open[1], branches: [{ keyword: open[1], line: index }], end: -1 };
            stack.push(chain);
            chains.push(chain);
            continue;
        }

        const branch = YTT_BRANCH_PATTERN.exec(line);
        if (branch) {
            const current = stack[stack.length - 1];
            if (current && current.kind === 'if') {
                current.branches.push({ keyword: branch[1], line: index });
            }
            continue;
        }

        if (YTT_END_PATTERN.test(line)) {
            const current = stack.pop();
            if (current) {
                current.end = index;
            }
        }
    }

    return chains;
}

function scanBrackets(code) {
    let stripped = code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
    const commentIndex = stripped.indexOf('#');
    if (commentIndex !== -1) {
        stripped = stripped.slice(0, commentIndex);
    }

    let delta = 0;
    for (const character of stripped) {
        if (character === '(' || character === '[' || character === '{') {
            delta++;
        } else if (character === ')' || character === ']' || character === '}') {
            delta--;
        }
    }

    return { delta, onlyClosers: ONLY_CLOSERS_PATTERN.test(stripped.trim()) };
}

/** Multi-line Starlark expressions such as `#@ x = {` ... `#@ }`. */
function collectStarlarkRanges(lines, scope, ranges) {
    let depth = 0;
    let start = -1;

    for (let index = 0; index < lines.length; index++) {
        const kind = scope.kinds[index];
        if (kind === YTT) {
            const code = lines[index].replace(/^\s*#@/, '');
            const { delta, onlyClosers } = scanBrackets(code);
            if (depth === 0) {
                if (delta > 0) {
                    start = index;
                    depth = delta;
                }
                continue;
            }

            depth += delta;
            if (depth <= 0) {
                const end = onlyClosers ? index - 1 : index;
                if (end > start) {
                    ranges.push({ start, end, region: false });
                }
                depth = 0;
                start = -1;
            }
            continue;
        }

        if (kind === CONTENT && depth > 0) {
            depth = 0;
            start = -1;
        }
    }
}

/**
 * A ytt block that starts inside a YAML node must not end after that node;
 * otherwise VS Code (and other YAML folding providers) see crossing ranges.
 */
function clipToParents(controls, yaml, lines, scope) {
    const separators = nextSeparators(lines, scope);
    const result = [];
    for (const range of controls) {
        let parent;
        for (const candidate of yaml) {
            if (!candidate.document && candidate.start < range.start && range.start <= candidate.end &&
                (!parent || candidate.start > parent.start)) {
                parent = candidate;
            }
        }

        let end = range.end;
        if (parent) {
            end = Math.min(end, parent.end);
        } else if (range.outermost && containsYaml(scope, range.start, end)) {
            // A top-level block that wraps YAML and is followed only by its
            // closing `#@ end` (plus blank/comment lines) until the end of its
            // document runs to the end of that document. YAML language servers
            // fold the document's root mapping that far, so this keeps the two
            // folds nested. Any other `#@` line (another def, for, assignment)
            // stops the extension so sibling blocks are never swallowed.
            const limit = separators[range.start];
            let next = end + 1;
            while (next < limit && isClosingTrivia(lines, scope, next)) {
                next++;
            }

            if (next === limit) {
                let last = limit - 1;
                while (last > end && scope.kinds[last] === BLANK) {
                    last--;
                }
                end = last;
            }
        }

        if (end > range.start) {
            result.push({ start: range.start, end, region: range.region });
        }
    }

    return result;
}

function containsYaml(scope, start, end) {
    for (let index = start; index <= end; index++) {
        if (scope.kinds[index] === CONTENT || scope.kinds[index] === TEXT) {
            return true;
        }
    }

    return false;
}

function isClosingTrivia(lines, scope, index) {
    const kind = scope.kinds[index];
    return kind === BLANK || kind === COMMENT || (kind === YTT && YTT_END_PATTERN.test(lines[index]));
}

function crosses(left, right) {
    return (left.start < right.start && right.start <= left.end && right.end > left.end) ||
        (right.start < left.start && left.start <= right.end && left.end > right.end);
}

function keepNested(sorted) {
    const accepted = [];
    const stack = [];
    let lastStart = -1;

    for (const range of sorted) {
        if (range.start === lastStart) {
            continue;
        }

        while (stack.length && stack[stack.length - 1].end < range.start) {
            stack.pop();
        }

        if (stack.length && range.end > stack[stack.length - 1].end) {
            continue;
        }

        stack.push(range);
        accepted.push(range);
        lastStart = range.start;
    }

    return accepted;
}

/** ytt ranges win over YAML ranges; the result is strictly nested. */
function mergeRanges(controls, yaml) {
    const byStart = (left, right) => left.start - right.start || right.end - left.end;
    const keptControls = keepNested(controls.slice().sort(byStart));
    const keptYaml = yaml.filter((range) => !keptControls.some((control) => crosses(control, range)));

    const combined = keptControls
        .map((range) => ({ ...range, priority: 0 }))
        .concat(keptYaml.map((range) => ({ ...range, priority: 1 })))
        .sort((left, right) => left.start - right.start || left.priority - right.priority || right.end - left.end);

    return keepNested(combined);
}

function provideFoldingRanges(document) {
    const analysis = getAnalysis(document);
    if (!analysis.foldingAware) {
        // Let VS Code (or another YAML extension) fold non-ytt files.
        return undefined;
    }

    return analysis.folding.map((range) => new vscode.FoldingRange(
        range.start,
        range.end,
        range.region ? vscode.FoldingRangeKind.Region : undefined
    ));
}

/**
 * Registers the folding provider so that VS Code prefers it over Red Hat YAML.
 *
 * VS Code merges the folds of all providers. Where two start on the same line
 * it keeps the most recently registered provider's, and it drops folds that
 * cross a fold it already kept. Red Hat YAML treats `#@` lines as comments
 * and folds a list item through the `#@` lines after it, so when it wins, the
 * `#@ if` folds disappear and folding an item hides `#@ end` lines.
 *
 * So the provider registers again once Red Hat YAML has started (it is never
 * started from here: it only activates for its own languages, not for ytt),
 * and again whenever VS Code asks for a document version it already answered,
 * which is what happens when another provider registers (for example after
 * the YAML language server restarts). Tab switches also ask again, so
 * re-registering is limited to once per FOLDING_REREGISTER_INTERVAL_MS.
 */
function createFoldingRegistration() {
    const selector = [{ language: 'ytt' }, { language: 'yaml' }];
    const answered = new WeakMap();
    let registration;
    let registeredAt = 0;
    let pending;
    let watcher;
    let disposed = false;

    const competing = () => Boolean(vscode.extensions.getExtension(RED_HAT_YAML_ID));

    const register = () => {
        clearTimeout(pending);
        pending = undefined;
        if (disposed) {
            return;
        }
        if (registration) {
            registration.dispose();
        }
        registration = vscode.languages.registerFoldingRangeProvider(selector, provider);
        registeredAt = Date.now();
        foldingRegistrations.count++;
    };

    const requestRegister = () => {
        const sinceLast = Date.now() - registeredAt;
        // VS Code asks every provider again right after a registration; those
        // calls are an echo of our own registration, not a competitor.
        if (pending || sinceLast < FOLDING_REREGISTER_ECHO_MS) {
            return;
        }
        pending = setTimeout(register, Math.max(0, FOLDING_REREGISTER_INTERVAL_MS - sinceLast));
    };

    const provider = {
        provideFoldingRanges(document) {
            if (competing()) {
                if (answered.get(document) === document.version) {
                    requestRegister();
                }
                answered.set(document, document.version);
            }
            return provideFoldingRanges(document);
        }
    };

    // Red Hat YAML activates on its own when a YAML file opens. Wait for that
    // (without triggering it) and register after it.
    const watchRedHat = () => {
        clearInterval(watcher);
        watcher = undefined;
        const redHat = vscode.extensions.getExtension(RED_HAT_YAML_ID);
        if (!redHat || disposed) {
            return;
        }
        if (redHat.isActive) {
            register();
            return;
        }
        const startedAt = Date.now();
        watcher = setInterval(() => {
            if (redHat.isActive) {
                clearInterval(watcher);
                watcher = undefined;
                register();
            } else if (Date.now() - startedAt > RED_HAT_WATCH_MS) {
                clearInterval(watcher);
                watcher = undefined;
            }
        }, RED_HAT_WATCH_INTERVAL_MS);
    };

    register();
    watchRedHat();
    const extensionsListener = vscode.extensions.onDidChange(watchRedHat);
    const documentListener = vscode.workspace.onDidOpenTextDocument((document) => {
        const redHat = vscode.extensions.getExtension(RED_HAT_YAML_ID);
        if (document.languageId === 'yaml' && redHat && !redHat.isActive && !watcher) {
            watchRedHat();
        }
    });

    return {
        dispose() {
            disposed = true;
            clearTimeout(pending);
            clearInterval(watcher);
            extensionsListener.dispose();
            documentListener.dispose();
            if (registration) {
                registration.dispose();
            }
        }
    };
}

// ---------------------------------------------------------------------------
// Comments, markers and quick fixes
// ---------------------------------------------------------------------------

function isYttAwareDocument(document) {
    if (!document || (document.languageId !== 'ytt' && document.languageId !== 'yaml')) {
        return false;
    }

    return getAnalysis(document).yttAware;
}

function collectCommentDiagnostics(document) {
    const analysis = getAnalysis(document);
    if (!analysis.yttAware) {
        return [];
    }

    const { lines } = analysis;
    const { kinds } = analysis.scope;
    const diagnostics = [];
    for (let index = 0; index < lines.length; index++) {
        if (kinds[index] !== COMMENT || !PLAIN_YAML_COMMENT_PATTERN.test(lines[index])) {
            continue;
        }

        const text = lines[index];
        const hashIndex = text.indexOf('#');
        const diagnostic = new vscode.Diagnostic(
            new vscode.Range(index, hashIndex, index, text.length),
            'Prefer #! for comments in ytt templates.',
            vscode.DiagnosticSeverity.Information
        );
        diagnostic.source = 'ytt-language-support';
        diagnostic.code = PLAIN_COMMENT_DIAGNOSTIC_CODE;
        diagnostics.push(diagnostic);
    }

    return diagnostics;
}

function createCommentCodeActionProvider() {
    return {
        provideCodeActions(document, _range, context) {
            if (!isYttAwareDocument(document)) {
                return [];
            }

            const analysis = getAnalysis(document);
            const actions = [];
            for (const diagnostic of context.diagnostics) {
                if (diagnostic.code !== PLAIN_COMMENT_DIAGNOSTIC_CODE) {
                    continue;
                }

                const line = diagnostic.range.start.line;
                if (line >= analysis.lines.length || isTextLine(analysis, line)) {
                    continue;
                }

                const text = document.lineAt(line).text;
                if (!PLAIN_YAML_COMMENT_PATTERN.test(text)) {
                    continue;
                }

                const hashIndex = text.indexOf('#');
                const action = new vscode.CodeAction('Convert comment to #!', vscode.CodeActionKind.QuickFix);
                action.isPreferred = true;
                action.diagnostics = [diagnostic];

                const edit = new vscode.WorkspaceEdit();
                edit.replace(document.uri, new vscode.Range(line, hashIndex, line, hashIndex + 1), '#!');
                action.edit = edit;
                actions.push(action);
            }

            return actions;
        }
    };
}

function findInlineYttCommentIndex(line) {
    const match = line.match(/(^|\s)(#!)/);
    if (!match) {
        return -1;
    }

    return match.index + match[1].length;
}

function deriveStatementMarkerLabel(trimmed) {
    const assignmentMatch = trimmed.match(/^#@\s*([A-Za-z_][\w.]*)\s*=/);
    if (assignmentMatch) {
        return `#@ ${assignmentMatch[1]} =`;
    }

    const identifierMatch = trimmed.match(/^#@\s*([A-Za-z_][\w.]*)\b/);
    if (identifierMatch) {
        return `#@ ${identifierMatch[1]}`;
    }

    return '#@ statement';
}

function collectMarkers(document) {
    const analysis = getAnalysis(document);
    const { lines } = analysis;
    const markers = [];
    if (!analysis.yttAware) {
        return markers;
    }

    const { kinds } = analysis.scope;
    for (let index = 0; index < lines.length; index++) {
        const kind = kinds[index];
        if (kind === BLANK || kind === TEXT) {
            continue;
        }

        const text = lines[index];
        const trimmed = text.trim();

        if (kind === COMMENT) {
            if (trimmed.startsWith('#!')) {
                markers.push({ label: '#! comment', line: index, detail: trimmed });
            }
            continue;
        }

        if (kind === YTT) {
            if (YTT_ANNOTATION_PATTERN.test(trimmed)) {
                markers.push({ label: trimmed.split(/\s+/)[0], line: index, detail: trimmed });
                continue;
            }

            const directive = trimmed.match(YTT_DIRECTIVE_PATTERN);
            markers.push({
                label: directive ? `#@ ${directive[1]}` : deriveStatementMarkerLabel(trimmed),
                line: index,
                detail: trimmed
            });
            continue;
        }

        if (findInlineYttCommentIndex(text) !== -1) {
            markers.push({ label: '#! comment', line: index, detail: trimmed });
        }

        if (/(^|\s)#@/.test(text)) {
            markers.push({ label: '#@ inline expression', line: index, detail: trimmed });
        }

        if (YTT_TEXT_TEMPLATE_PATTERN.test(text)) {
            markers.push({ label: '(@ template @)', line: index, detail: trimmed });
        }
    }

    return markers;
}

async function previewMarkers() {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        vscode.window.showInformationMessage('Open a YTT or YAML document to preview YTT markers.');
        return;
    }

    const markers = collectMarkers(editor.document);
    if (!markers.length) {
        vscode.window.showInformationMessage('No YTT markers detected in the active document.');
        return;
    }

    const selected = await vscode.window.showQuickPick(
        markers.map((marker) => ({
            label: marker.label,
            description: `Line ${marker.line + 1}`,
            detail: marker.detail,
            line: marker.line
        })),
        { placeHolder: 'Select a YTT marker to reveal it in the editor' }
    );

    if (!selected) {
        return;
    }

    const position = new vscode.Position(selected.line, 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
}

// ---------------------------------------------------------------------------
// Validation with the ytt CLI
// ---------------------------------------------------------------------------

function execFileAsync(command, args, options) {
    return new Promise((resolve, reject) => {
        execFile(command, args, options, (error, stdout, stderr) => {
            if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
                return;
            }

            resolve({ stdout, stderr });
        });
    });
}

function substituteVariables(value, variables) {
    return value
        .replace(/\$\{workspaceFolder\}/g, variables.workspaceFolder)
        .replace(/\$\{fileDirname\}/g, variables.fileDirname)
        .replace(/\$\{file\}/g, variables.file);
}

function buildValidationCommand(document, configuration) {
    const filePath = document.uri.fsPath;
    const fileDirname = path.dirname(filePath);
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    const baseDirectory = workspaceFolder ? workspaceFolder.uri.fsPath : fileDirname;
    const variables = { workspaceFolder: baseDirectory, fileDirname, file: filePath };
    const resolvePath = (value) => {
        const substituted = substituteVariables(value, variables);
        return path.isAbsolute(substituted) ? substituted : path.resolve(baseDirectory, substituted);
    };

    const target = configuration.get('validation.target', 'file') === 'directory' ? fileDirname : filePath;
    const additionalFiles = (configuration.get('validation.additionalFiles', []) || [])
        .filter((value) => typeof value === 'string' && value.trim())
        .map(resolvePath)
        .filter((value) => value !== target);
    const extraArgs = (configuration.get('validation.extraArgs', []) || [])
        .filter((value) => typeof value === 'string')
        .map((value) => substituteVariables(value, variables));

    const inputs = [target, ...additionalFiles];
    const args = [];
    for (const file of inputs) {
        args.push('-f', file);
    }
    args.push(...extraArgs);

    return {
        command: configuration.get('validation.binaryPath', 'ytt') || 'ytt',
        args,
        inputs,
        cwd: baseDirectory
    };
}

/**
 * ytt prints input files by basename (or by path relative to a `-f` folder),
 * so a bare basename only identifies the document when no other input passed
 * to ytt has the same basename.
 */
function locationMatchesDocument(location, filePath, inputs = []) {
    const normalizedLocation = location.replace(/\\/g, '/');
    const normalizedPath = filePath.replace(/\\/g, '/');
    if (normalizedPath === normalizedLocation) {
        return true;
    }

    const basename = path.basename(normalizedPath);
    const ambiguous = inputs.some((input) => {
        const normalizedInput = input.replace(/\\/g, '/');
        return normalizedInput !== normalizedPath && path.basename(normalizedInput) === basename;
    });

    if (normalizedLocation.includes('/')) {
        return normalizedPath.endsWith(`/${normalizedLocation}`);
    }

    return !ambiguous && basename === normalizedLocation;
}

function lineDiagnostic(document, lineNumber, message) {
    const lineCount = Math.max(document.lineCount, 1);
    const line = document.lineAt(Math.min(Math.max(lineNumber, 0), lineCount - 1));
    const start = line.text.length - line.text.trimStart().length;
    const diagnostic = new vscode.Diagnostic(
        new vscode.Range(line.lineNumber, start, line.lineNumber, Math.max(line.text.length, start)),
        message,
        vscode.DiagnosticSeverity.Error
    );
    diagnostic.source = 'ytt';
    return diagnostic;
}

/**
 * Turns ytt error output into diagnostics for `document`. ytt reports
 * template errors as `- <message>` followed by `in <frame>` and
 * `<file>:<line> | <source>` lines, and YAML errors as
 * `Unmarshaling YAML template '<file>': yaml: line <n>: <message>`.
 */
function parseYttErrors(document, output, inputs = []) {
    const filePath = document.uri ? document.uri.fsPath : '';
    const text = String(output || '').trim();
    if (!text) {
        return [];
    }

    const diagnostics = [];
    const seen = new Set();
    const add = (lineNumber, message) => {
        const key = `${lineNumber}:${message}`;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        diagnostics.push(lineDiagnostic(document, lineNumber, message));
    };

    let currentMessage = '';
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/\s+$/, '');

        const yamlError = line.match(/Unmarshaling YAML template '(?:file )?([^']+)':\s*yaml: line (\d+):\s*(.*)$/);
        if (yamlError) {
            if (locationMatchesDocument(yamlError[1], filePath, inputs)) {
                add(Number.parseInt(yamlError[2], 10) - 1, `yaml: ${yamlError[3]}`);
            }
            continue;
        }

        const header = line.match(/^ytt: Error:\s*(.+)$/);
        if (header) {
            currentMessage = header[1];
            continue;
        }

        const location = line.match(/^\s*(\S+?):(\d+)\s*\|/);
        if (location) {
            if (locationMatchesDocument(location[1], filePath, inputs)) {
                add(Number.parseInt(location[2], 10) - 1, currentMessage || line.trim());
            }
            continue;
        }

        const bullet = line.match(/^\s*-\s+(.+)$/);
        if (bullet) {
            currentMessage = bullet[1];
        }
    }

    if (!diagnostics.length) {
        const summary = text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
        diagnostics.push(lineDiagnostic(document, 0, `ytt validation failed (the error may be in another file):\n${summary}`));
    }

    return diagnostics;
}

function failureDiagnostic(document, message) {
    const diagnostic = lineDiagnostic(document, 0, message);
    diagnostic.severity = vscode.DiagnosticSeverity.Warning;
    return diagnostic;
}

async function runValidation(document, configuration, options = {}) {
    if (document.isUntitled || document.uri.scheme !== 'file') {
        return { status: 'skipped', message: 'Save the file before validating it with ytt.' };
    }

    const trusted = options.isTrusted !== undefined ? options.isTrusted : vscode.workspace.isTrusted;
    if (trusted === false) {
        return { status: 'skipped', message: 'ytt validation is disabled in untrusted workspaces.' };
    }

    const { command, args, inputs, cwd } = buildValidationCommand(document, configuration);
    try {
        await execFileAsync(command, args, { cwd, timeout: VALIDATION_TIMEOUT_MS, maxBuffer: VALIDATION_MAX_BUFFER });
        return { status: 'ok', diagnostics: [] };
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            return {
                status: 'failed',
                message: `Could not run ytt: '${command}' was not found. Install ytt or set yttLanguageSupport.validation.binaryPath.`
            };
        }

        if (error && error.killed) {
            return { status: 'failed', message: `ytt did not finish within ${VALIDATION_TIMEOUT_MS / 1000} seconds.` };
        }

        const output = [error && error.stderr, error && error.stdout].filter(Boolean).join('\n') || (error && error.message);
        return { status: 'errors', diagnostics: parseYttErrors(document, output, inputs) };
    }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

function shouldManageDocument(document) {
    return Boolean(document) &&
        (document.languageId === 'ytt' || document.languageId === 'yaml') &&
        MANAGED_SCHEMES.has(document.uri.scheme);
}

function getConfiguration(document) {
    return vscode.workspace.getConfiguration('yttLanguageSupport', document ? document.uri : undefined);
}

function activate(context) {
    const commentDiagnostics = vscode.languages.createDiagnosticCollection('ytt-language-support');
    const validationDiagnostics = vscode.languages.createDiagnosticCollection('ytt');
    const commentTimers = new Map();
    const validationRuns = new Map();

    const refreshComments = (document) => {
        if (!shouldManageDocument(document) || !getConfiguration(document).get('comments.warnOnPlainYamlComments', true)) {
            commentDiagnostics.delete(document.uri);
            return;
        }

        commentDiagnostics.set(document.uri, collectCommentDiagnostics(document));
    };

    const scheduleComments = (document, delay) => {
        const key = document.uri.toString();
        clearTimeout(commentTimers.get(key));
        if (delay === 0) {
            commentTimers.delete(key);
            refreshComments(document);
            return;
        }

        commentTimers.set(key, setTimeout(() => {
            commentTimers.delete(key);
            if (!document.isClosed) {
                refreshComments(document);
            }
        }, delay));
    };

    const validate = async (document) => {
        const key = document.uri.toString();
        const run = (validationRuns.get(key) || 0) + 1;
        validationRuns.set(key, run);

        const result = await runValidation(document, getConfiguration(document));
        if (validationRuns.get(key) !== run || document.isClosed) {
            return { status: 'superseded' };
        }

        if (result.status === 'ok' || result.status === 'errors') {
            validationDiagnostics.set(document.uri, result.diagnostics);
        } else if (result.status === 'failed') {
            // ytt could not run at all: replace old results with one visible
            // warning instead of silently keeping stale errors.
            validationDiagnostics.set(document.uri, [failureDiagnostic(document, result.message)]);
        }

        return result;
    };

    const reportedSaveFailures = new Set();
    const validateOnSave = async (document) => {
        const result = await validate(document);
        if (result.status === 'failed' && !reportedSaveFailures.has(result.message)) {
            reportedSaveFailures.add(result.message);
            vscode.window.showWarningMessage(result.message);
        } else if (result.status === 'ok' || result.status === 'errors') {
            reportedSaveFailures.clear();
        }
        return result;
    };

    const validateCurrentFile = async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showInformationMessage('Open a YTT or YAML document to validate it with ytt.');
            return undefined;
        }

        const document = editor.document;
        if (!isYttAwareDocument(document)) {
            vscode.window.showInformationMessage('The active document does not look like a YTT template.');
            return undefined;
        }

        if (getConfiguration(document).get('validation.mode', 'manual') === 'off') {
            vscode.window.showInformationMessage('ytt validation is turned off (yttLanguageSupport.validation.mode).');
            return { status: 'off' };
        }

        const result = await validate(document);
        if (result.status === 'ok') {
            vscode.window.showInformationMessage('ytt validation passed.');
        } else if (result.status === 'errors') {
            vscode.window.showWarningMessage(`ytt validation found ${result.diagnostics.length} problem(s).`);
        } else if (result.message) {
            vscode.window.showWarningMessage(result.message);
        }

        return result;
    };

    const regionFeatures = regions.createRegionFeatures({ getAnalysis, getConfiguration });
    internal.regions = { inspect: regionFeatures.inspect, refresh: regionFeatures.refresh, ...regions.pure };

    context.subscriptions.push(
        ...regionFeatures.disposables,
        commentDiagnostics,
        validationDiagnostics,
        createFoldingRegistration(),
        vscode.languages.registerCodeActionsProvider(
            [{ language: 'ytt' }, { language: 'yaml' }],
            createCommentCodeActionProvider(),
            { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
        ),
        vscode.commands.registerCommand('yttLanguageSupport.previewMarkers', previewMarkers),
        vscode.commands.registerCommand('yttLanguageSupport.validateCurrentFile', validateCurrentFile),
        vscode.workspace.onDidOpenTextDocument((document) => scheduleComments(document, 0)),
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (event.contentChanges.length) {
                scheduleComments(event.document, COMMENT_REFRESH_DELAY_MS);
            }
        }),
        vscode.workspace.onDidSaveTextDocument((document) => {
            scheduleComments(document, 0);
            if (shouldManageDocument(document) && isYttAwareDocument(document) &&
                getConfiguration(document).get('validation.mode', 'manual') === 'onSave') {
                void validateOnSave(document);
            }
        }),
        vscode.workspace.onDidCloseTextDocument((document) => {
            const key = document.uri.toString();
            clearTimeout(commentTimers.get(key));
            commentTimers.delete(key);
            validationRuns.delete(key);
            commentDiagnostics.delete(document.uri);
            validationDiagnostics.delete(document.uri);
            forgetAnalysis(document);
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('yttLanguageSupport')) {
                for (const document of vscode.workspace.textDocuments) {
                    scheduleComments(document, 0);
                }
            }
        }),
        { dispose: () => commentTimers.forEach((timer) => clearTimeout(timer)) }
    );

    for (const document of vscode.workspace.textDocuments) {
        scheduleComments(document, 0);
    }

    return { _internal: internal };
}

function deactivate() {
    analysisCache.clear();
}

const internal = {
    analyzeScope,
    blockScalarParentIndent,
    collectCommentDiagnostics,
    collectMarkers,
    computeFoldingRanges,
    deriveStatementMarkerLabel,
    findInlineYttCommentIndex,
    getAnalysis,
    isYttAwareDocument,
    parseYttErrors,
    provideFoldingRanges,
    foldingRegistrations,
    runValidation,
    buildValidationCommand,
    kinds: { BLANK, COMMENT, YTT, CONTENT, TEXT }
};

module.exports = {
    activate,
    deactivate,
    _internal: internal
};
