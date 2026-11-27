'use strict';

// Region features built on the folding analysis:
//   - unfold flash: briefly marks the lines a fold just revealed, with an end label
//   - active scope bar: marks the extent of the block that contains the cursor
//   - region summaries: ghost text on `#@` block headers (size, end, next branch)
//   - hover on `#@` block lines, with links to the commands below
//   - commands: select region, unfold and select, go to region start/end,
//     next/previous branch
//   - a selection range provider so Expand Selection follows the same structure
//
// VS Code has no fold/unfold event. Unfolds are inferred from
// onDidChangeTextEditorVisibleRanges: a fold shows up as a gap between two
// visible ranges, and a gap that disappears while its header line stays on
// screen is an unfold. Scrolling only moves the edges of the viewport.

const vscode = require('vscode');

const MAX_FLASH_REGIONS = 8;
const SCOPE_REFRESH_DELAY_MS = 30;
const EDIT_REFRESH_DELAY_MS = 300;
// After an edit, fold changes for this long are not read as unfolds.
const EDIT_SETTLE_MS = 1000;
const LABEL_MAX_LENGTH = 48;
const LANGUAGES = new Set(['yaml', 'ytt']);

const COMMANDS = {
    selectRegion: 'yttLanguageSupport.selectFoldRegion',
    unfoldAndSelect: 'yttLanguageSupport.unfoldAndSelect',
    goToRegionStart: 'yttLanguageSupport.goToRegionStart',
    goToRegionEnd: 'yttLanguageSupport.goToRegionEnd',
    nextBranch: 'yttLanguageSupport.goToNextBranch',
    previousBranch: 'yttLanguageSupport.goToPreviousBranch',
    foldBranches: 'yttLanguageSupport.foldBranches',
    selectLines: 'yttLanguageSupport.selectLines',
    revealLine: 'yttLanguageSupport.revealLine'
};

// ---------------------------------------------------------------------------
// Pure helpers (line numbers are 0-based; ranges are { start, end } inclusive)
// ---------------------------------------------------------------------------

/** Folded regions in the viewport: the lines hidden between two visible ranges. */
function hiddenGaps(visible) {
    const gaps = [];
    for (let index = 1; index < visible.length; index++) {
        const header = visible[index - 1].end;
        const end = visible[index].start - 1;
        if (end > header) {
            gaps.push({ header, end });
        }
    }
    return gaps;
}

function isLineVisible(visible, line) {
    return visible.some((range) => range.start <= line && line <= range.end);
}

const gapKey = (gap) => `${gap.header}:${gap.end}`;

/**
 * Compares the folded regions before and after a visible-ranges change.
 * `unfolded` gaps disappeared while their header and first line are on screen
 * (so they were not just scrolled away). `folded` gaps are new and not simply
 * the still-folded children of a region that was unfolded.
 */
function diffGaps(previous, next, visible, previousVisible) {
    const nextKeys = new Set(next.map(gapKey));
    const previousKeys = new Set(previous.map(gapKey));
    const unfolded = previous.filter((gap) => !nextKeys.has(gapKey(gap)) &&
        isLineVisible(visible, gap.header) && isLineVisible(visible, gap.header + 1));
    // A new gap is a fold only if its lines were on screen before; otherwise
    // an already-folded region just scrolled into view.
    const wasOnScreen = (gap) => !previousVisible ||
        (isLineVisible(previousVisible, gap.header) && isLineVisible(previousVisible, gap.header + 1));
    const folded = next.filter((gap) => !previousKeys.has(gapKey(gap)) && wasOnScreen(gap) &&
        !unfolded.some((parent) => parent.header < gap.header && gap.end <= parent.end));
    return { unfolded, folded };
}

/**
 * Moves folded gaps across an edit. Gaps above the edit stay, gaps below it
 * shift by the lines it added or removed, and gaps the edit touches are
 * dropped (their fold may have changed).
 */
function shiftGaps(gaps, changes) {
    return gaps.flatMap((gap) => {
        let { header, end } = gap;
        for (const change of changes) {
            if (change.startLine > gap.end) {
                continue;
            }
            if (change.endLine < gap.header) {
                header += change.lineDelta;
                end += change.lineDelta;
                continue;
            }
            return [];
        }
        return [{ header, end }];
    });
}

/** The range starting on `line`, otherwise the innermost range containing it. */
function regionAt(ranges, line) {
    let containing;
    for (const range of ranges) {
        if (range.start > line) {
            break;
        }
        if (range.start === line) {
            return range;
        }
        if (range.end >= line) {
            containing = range;
        }
    }
    return containing;
}

function innermostContaining(ranges, line, accept = () => true) {
    let found;
    for (const range of ranges) {
        if (range.start > line) {
            break;
        }
        if (range.end >= line && accept(range)) {
            found = range;
        }
    }
    return found;
}

function parentOf(ranges, child) {
    let parent;
    for (const range of ranges) {
        if (range.start > child.start) {
            break;
        }
        if (range !== child && range.end >= child.end && (range.start < child.start || range.end > child.end)) {
            parent = range;
        }
    }
    return parent;
}

/** Maps each `#@` branch line to its chain, for the chains of a document. */
function indexChains(chains) {
    const byLine = new Map();
    for (const chain of chains) {
        chain.branches.forEach((branch, index) => byLine.set(branch.line, { chain, index }));
        if (chain.end >= 0) {
            byLine.set(chain.end, { chain, index: -1 });
        }
    }
    return byLine;
}

function chainSpan(chain, rangeByStart) {
    const first = chain.branches[0].line;
    if (chain.end >= 0) {
        return { start: first, end: chain.end };
    }
    const range = rangeByStart.get(first);
    return { start: first, end: range ? range.end : first };
}

/** The innermost chain (`#@ if` ... `#@ end`) whose lines contain `line`. */
function chainAt(chains, rangeByStart, line) {
    let found;
    for (const chain of chains) {
        const span = chainSpan(chain, rangeByStart);
        if (span.start > line) {
            break;
        }
        if (span.end >= line) {
            found = chain;
        }
    }
    return found;
}

/** Line extents of each branch: the fold range when there is one. */
function branchExtents(chain, rangeByStart, lines) {
    return chain.branches.map((branch, index) => {
        const range = rangeByStart.get(branch.line);
        if (range) {
            return { keyword: branch.keyword, start: range.start, end: range.end };
        }

        const boundary = index + 1 < chain.branches.length
            ? chain.branches[index + 1].line
            : (chain.end >= 0 ? chain.end : branch.line + 1);
        let end = boundary - 1;
        while (end > branch.line && !(lines[end] || '').trim()) {
            end--;
        }
        return { keyword: branch.keyword, start: branch.line, end: Math.max(end, branch.line) };
    });
}

/**
 * The `#@` block the scope bar marks for `line`: on an `#@ end` line, the whole
 * block it closes; otherwise the innermost branch that contains the line,
 * running to the line before the next branch, or through `#@ end` for the
 * last branch, so the bar always ends where the block visibly ends.
 */
function controlScopeAt(chains, rangeByStart, chainByLine, line) {
    const info = chainByLine.get(line);
    if (info && info.index === -1) {
        return { start: info.chain.branches[0].line, end: info.chain.end };
    }

    let found;
    for (const chain of chains) {
        if (chain.branches[0].line > line) {
            break;
        }
        chain.branches.forEach((branch, index) => {
            let end;
            if (index + 1 < chain.branches.length) {
                end = chain.branches[index + 1].line - 1;
            } else if (chain.end >= 0) {
                end = chain.end;
            } else {
                const range = rangeByStart.get(branch.line);
                end = range ? range.end : branch.line;
            }
            if (branch.line <= line && line <= end && end > branch.line && (!found || branch.line >= found.start)) {
                found = { start: branch.line, end };
            }
        });
    }
    return found;
}

/**
 * Header lines of the `#@` branches that contain no other `#@` block, skipping
 * the ones that contain `keepOpen`. Folding them leaves the outer `#@ if` /
 * `#@ for` lines readable as an outline.
 */
function innermostBranchLines(chains, rangeByStart, keepOpen) {
    const branchLines = chains.flatMap((chain) => chain.branches.map((branch) => branch.line)).sort((a, b) => a - b);
    const result = [];
    for (const line of branchLines) {
        const range = rangeByStart.get(line);
        if (!range || (range.start <= keepOpen && keepOpen <= range.end)) {
            continue;
        }
        if (!branchLines.some((other) => other > range.start && other <= range.end)) {
            result.push(line);
        }
    }
    return result;
}

function shorten(text, max = LABEL_MAX_LENGTH) {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A short name for the block that starts on `line`. */
function headerLabel(lines, line, controlInfo) {
    if (controlInfo && controlInfo.index >= 0) {
        return `#@ ${controlInfo.chain.branches[controlInfo.index].keyword}`;
    }
    const text = stripComment((lines[line] || '').trim());
    return shorten(text || `line ${line + 1}`);
}

/** Drops a trailing ` # comment`, leaving a `#` inside quotes alone. */
function stripComment(text) {
    let quote = '';
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (quote) {
            if (char === '\\' && quote === '"') {
                index++;
            } else if (char === quote) {
                quote = '';
            }
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '#' && index > 0 && /\s/.test(text[index - 1])) {
            return text.slice(0, index).trimEnd();
        }
    }
    return text;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function flashLabel(gap, label) {
    const count = gap.end - gap.header;
    return `◀ end of ${label} · ${plural(count, 'line')}, L${gap.header + 2}–L${gap.end + 1}`;
}

/** Ghost text for a branch header. */
function summaryText(extent, chain, branchIndex, folded) {
    const count = extent.end - extent.start;
    if (folded) {
        return `⋯ ${plural(count, 'hidden line')} · L${extent.start + 2}–L${extent.end + 1}`;
    }
    let text = `▾ ${plural(count, 'line')} → L${extent.end + 1}`;
    const next = chain.branches[branchIndex + 1];
    if (next) {
        text += ` · ${next.keyword} L${next.line + 1}`;
    } else if (chain.end > extent.end) {
        text += ` · end L${chain.end + 1}`;
    }
    return text;
}

/** Ghost text for the first line of a whole block, shown from its `#@ end`. */
function blockSummaryText(chain) {
    const count = chain.branches.length;
    const branches = count > 1 ? ` · ${count} branches` : '';
    return `▾ block L${chain.branches[0].line + 1}–L${chain.end + 1}${branches}`;
}

/**
 * Nested line ranges for Expand Selection at `line`: fold ranges plus whole
 * `#@ if ... #@ end` chains, from innermost to outermost.
 */
function selectionSpans(ranges, chains, rangeByStart, line) {
    const spans = chains.map((chain) => chainSpan(chain, rangeByStart));
    const candidates = [];
    for (const range of ranges) {
        if (range.start > line || range.end < line) {
            continue;
        }
        // A YAML key ends on its last content line, so a `#@ if ... #@ end`
        // block inside it can end one line later. For selection, the key
        // includes that closing line, so the two stay nested.
        let end = range.end;
        for (const span of spans) {
            if (span.start > range.start && span.start <= end && span.end > end) {
                end = span.end;
            }
        }
        candidates.push({ start: range.start, end });
    }
    for (const span of spans) {
        if (span.start <= line && line <= span.end) {
            candidates.push(span);
        }
    }

    candidates.sort((left, right) => (right.end - right.start) - (left.end - left.start) || left.start - right.start);
    const kept = [];
    for (const candidate of candidates) {
        const outer = kept[kept.length - 1];
        if (outer && (candidate.start < outer.start || candidate.end > outer.end ||
            (candidate.start === outer.start && candidate.end === outer.end))) {
            continue;
        }
        kept.push(candidate);
    }
    return kept.reverse();
}

// ---------------------------------------------------------------------------
// Editor integration
// ---------------------------------------------------------------------------

function createRegionFeatures({ getAnalysis, getConfiguration }) {
    const flashType = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new vscode.ThemeColor('ytt.unfoldedRegionBackground'),
        borderColor: new vscode.ThemeColor('ytt.unfoldedRegionBorder'),
        borderStyle: 'solid',
        borderWidth: '0 0 0 2px',
        overviewRulerColor: new vscode.ThemeColor('ytt.unfoldedRegionBorder'),
        overviewRulerLane: vscode.OverviewRulerLane.Left
    });
    const flashLabelType = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('ytt.regionSummaryForeground'),
            fontStyle: 'italic',
            margin: '0 0 0 2em'
        }
    });
    const scopeType = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        borderColor: new vscode.ThemeColor('ytt.activeScopeBorder'),
        borderStyle: 'solid',
        borderWidth: '0 0 0 2px'
    });
    const summaryType = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('ytt.regionSummaryForeground'),
            // Italic, so the summary never reads as text in the file (High
            // Contrast themes give it the same color as code).
            fontStyle: 'italic',
            margin: '0 0 0 2em'
        }
    });

    const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    let statusVisible = false;
    const states = new Map();
    const indexCache = new WeakMap();

    const settings = (document) => {
        const configuration = getConfiguration(document);
        return {
            flash: configuration.get('folding.highlightOnUnfold', 'flash') !== 'off',
            flashDuration: Math.max(100, Number(configuration.get('folding.flashDuration', 1500)) || 1500),
            activeScope: configuration.get('folding.activeScope', 'control'),
            regionSummary: configuration.get('folding.regionSummary', 'cursor'),
            hover: configuration.get('folding.hover', true) !== false
        };
    };

    const isManaged = (editor) => Boolean(editor) && LANGUAGES.has(editor.document.languageId);

    /** Analysis plus lookup tables, cached per analysis object. */
    const structureOf = (document) => {
        const analysis = getAnalysis(document);
        let index = indexCache.get(analysis);
        if (!index) {
            const ranges = analysis.folding;
            const chains = analysis.chains;
            const rangeByStart = new Map(ranges.map((range) => [range.start, range]));
            index = { analysis, ranges, chains, rangeByStart, chainByLine: indexChains(chains) };
            indexCache.set(analysis, index);
        }
        return index;
    };

    const stateOf = (editor) => {
        let state = states.get(editor);
        if (!state) {
            state = {
                // Folded gaps and visible ranges at the last snapshot. `gaps` is
                // null when they are unknown (after an edit we could not follow).
                gaps: [],
                visible: undefined,
                version: editor.document.version,
                editedAt: 0,
                flashes: [],
                flashTimer: undefined,
                // The region whose end the status bar points at; it outlives the
                // highlight, until the end is seen or the region is left.
                status: undefined,
                scope: null,
                summaries: [],
                summaryKey: '',
                bulkUnfold: 0,
                refreshTimer: undefined,
                editPending: false,
                refreshes: 0
            };
            states.set(editor, state);
        }
        return state;
    };

    const visibleOf = (editor) => editor.visibleRanges.map((range) => ({ start: range.start.line, end: range.end.line }));

    /**
     * Folded regions on screen. A fold that runs to the last line of the file
     * has no visible line after it, so it cannot be told apart from the
     * bottom of the viewport and is not tracked.
     */
    const snapshot = (visible) => hiddenGaps(visible);

    // --- unfold flash ------------------------------------------------------

    const updateStatus = () => {
        const editor = vscode.window.activeTextEditor;
        const state = editor && states.get(editor);
        const target = state && state.status;
        const visible = target ? visibleOf(editor) : [];
        // Once the end has been on screen, the pointer has done its job. The
        // last line can sit in a child fold, so the line after it counts too.
        if (target && (isLineVisible(visible, target.end) || isLineVisible(visible, target.end + 1))) {
            state.status = undefined;
        }
        if (state && state.status) {
            statusItem.text = `$(fold-down) ${target.label} ends at L${target.end + 1}`;
            statusItem.tooltip = 'Go to the end of the region that was just unfolded';
            statusItem.command = { command: COMMANDS.revealLine, title: 'Go to region end', arguments: [{ line: target.end }] };
            statusItem.show();
            statusVisible = true;
        } else {
            statusItem.hide();
            statusVisible = false;
        }
    };

    /** Clears the highlight; unless it only faded, also drops the status entry. */
    const clearFlash = (editor, { faded = false } = {}) => {
        const state = states.get(editor);
        if (!state) {
            return;
        }
        if (!faded) {
            state.status = undefined;
        }
        if (state.flashes.length || state.flashTimer) {
            clearTimeout(state.flashTimer);
            state.flashTimer = undefined;
            state.flashes = [];
            editor.setDecorations(flashType, []);
            editor.setDecorations(flashLabelType, []);
        }
        updateStatus();
    };

    /**
     * A new fold that hides a highlighted region: it starts on the region's
     * header (or a parent's) or on its first line, and hides its last line.
     */
    const coversFlash = (flashes, previous, gaps) => {
        const previousKeys = new Set(previous.map(gapKey));
        return gaps.some((gap) => !previousKeys.has(gapKey(gap)) &&
            flashes.some((flash) => gap.header <= flash.header + 1 && gap.end >= flash.end));
    };

    const showFlash = (editor, gaps, duration) => {
        const state = stateOf(editor);
        const { document } = editor;
        const analysis = getAnalysis(document);
        // Plain YAML has no `#@` blocks; skip computing the ytt structure.
        const chainByLine = analysis.foldingAware ? structureOf(document).chainByLine : new Map();
        const visible = visibleOf(editor);
        clearTimeout(state.flashTimer);

        state.flashes = gaps.map((gap) => {
            const controlInfo = chainByLine.get(gap.header);
            const label = headerLabel(analysis.lines, gap.header, controlInfo);
            // The label goes on the last revealed line that is not inside a
            // child fold that stayed folded.
            let labelLine = gap.end;
            while (labelLine > gap.header + 1 && !isLineVisible(visible, labelLine) &&
                labelLine >= visible[0].start && labelLine <= visible[visible.length - 1].end) {
                labelLine--;
            }
            return { header: gap.header, end: gap.end, label, labelLine, text: flashLabel(gap, label) };
        });
        state.status = state.flashes.length === 1
            ? { header: state.flashes[0].header, end: state.flashes[0].end, label: state.flashes[0].label }
            : undefined;

        editor.setDecorations(flashType, state.flashes.map((flash) =>
            new vscode.Range(flash.header + 1, 0, flash.end, 0)));
        editor.setDecorations(flashLabelType, state.flashes.map((flash) => ({
            range: new vscode.Range(flash.labelLine, Number.MAX_SAFE_INTEGER, flash.labelLine, Number.MAX_SAFE_INTEGER),
            renderOptions: { after: { contentText: flash.text } }
        })));
        state.flashTimer = setTimeout(() => {
            state.flashTimer = undefined;
            clearFlash(editor, { faded: true });
        }, duration);
        updateStatus();
    };

    const onVisibleRangesChanged = (editor) => {
        if (!isManaged(editor)) {
            return;
        }

        const state = stateOf(editor);
        const visible = visibleOf(editor);
        const gaps = snapshot(visible);
        // Right after an edit, folds move or disappear because the text
        // changed, not because the user unfolded them.
        const comparable = state.gaps && state.version === editor.document.version &&
            Date.now() - state.editedAt >= EDIT_SETTLE_MS;
        const previous = state.gaps;
        const previousVisible = state.visible;
        state.gaps = gaps;
        state.visible = visible;
        state.version = editor.document.version;

        if (comparable) {
            const { unfolded, folded } = diffGaps(previous, gaps, visible, previousVisible);
            const options = settings(editor.document);
            if (unfolded.length && options.flash) {
                if (unfolded.length > MAX_FLASH_REGIONS) {
                    state.bulkUnfold = unfolded.length;
                    clearFlash(editor);
                    vscode.window.setStatusBarMessage(`Unfolded ${plural(unfolded.length, 'region')}`, 3000);
                } else {
                    state.bulkUnfold = 0;
                    showFlash(editor, unfolded, options.flashDuration);
                }
            } else if (folded.length || coversFlash(state.flashes, previous, gaps)) {
                clearFlash(editor);
            }
        }

        updateStatus();
        scheduleRefresh(editor, 0);
    };

    /** Keeps the snapshot valid across an edit, so the next unfold is still seen. */
    const onDocumentChanged = (editor, event) => {
        const state = states.get(editor);
        const { version } = event.document;
        if (!state || state.version === version) {
            // Already snapshotted the new text.
        } else if (state.version === version - 1 && state.gaps) {
            state.gaps = shiftGaps(state.gaps, event.contentChanges.map((change) => ({
                startLine: change.range.start.line,
                endLine: change.range.end.line,
                lineDelta: (change.text.match(/\n/g) || []).length - (change.range.end.line - change.range.start.line)
            })));
            state.visible = undefined;
            state.version = version;
        } else {
            state.gaps = null;
            state.visible = undefined;
            state.version = version;
        }
        if (state) {
            state.editedAt = Date.now();
        }
    };

    // --- scope bar and summaries ---------------------------------------------

    const refreshDecorations = (editor) => {
        if (!isManaged(editor) || editor.document.isClosed) {
            return;
        }

        const state = stateOf(editor);
        state.editPending = false;
        state.refreshes++;
        const options = settings(editor.document);
        const aware = getAnalysis(editor.document).foldingAware;
        // The ytt structure is only computed for ytt templates.
        const structure = aware ? structureOf(editor.document) : undefined;
        const line = editor.selection.active.line;

        let scope = null;
        if (aware && options.activeScope !== 'off') {
            const found = options.activeScope === 'control'
                ? controlScopeAt(structure.chains, structure.rangeByStart, structure.chainByLine, line)
                : innermostContaining(structure.ranges, line);
            scope = found ? { start: found.start, end: found.end } : null;
        }

        const scopeKey = scope ? `${scope.start}:${scope.end}` : '';
        const previousKey = state.scope ? `${state.scope.start}:${state.scope.end}` : '';
        if (scopeKey !== previousKey || state.scopeVersion !== editor.document.version) {
            state.scope = scope;
            state.scopeVersion = editor.document.version;
            editor.setDecorations(scopeType, scope ? [new vscode.Range(scope.start, 0, scope.end, 0)] : []);
        }

        const summaries = [];
        if (aware && options.regionSummary !== 'off') {
            const foldedHeaders = new Set(hiddenGaps(visibleOf(editor)).map((gap) => gap.header));
            const add = (chain, index, folded) => {
                const extents = branchExtents(chain, structure.rangeByStart, structure.analysis.lines);
                const extent = extents[index];
                if (extent.end > extent.start) {
                    summaries.push({ line: extent.start, text: summaryText(extent, chain, index, folded) });
                }
            };

            if (options.regionSummary === 'always') {
                for (const chain of structure.chains) {
                    chain.branches.forEach((branch, index) => add(chain, index, foldedHeaders.has(branch.line)));
                }
            } else {
                for (const header of foldedHeaders) {
                    const info = structure.chainByLine.get(header);
                    if (info && info.index >= 0) {
                        add(info.chain, info.index, true);
                    }
                }
                const endInfo = structure.chainByLine.get(line);
                if (scope && endInfo && endInfo.index === -1) {
                    // On an `#@ end` line the bar marks the whole block, so the
                    // summary describes the whole block too.
                    if (!foldedHeaders.has(scope.start)) {
                        summaries.push({ line: scope.start, text: blockSummaryText(endInfo.chain) });
                    }
                } else if (scope) {
                    const info = structure.chainByLine.get(scope.start);
                    if (info && info.index >= 0 && !foldedHeaders.has(scope.start)) {
                        add(info.chain, info.index, false);
                    }
                }
            }
            summaries.sort((left, right) => left.line - right.line);
        }

        const summaryKey = `${editor.document.version}|${summaries.map((summary) => `${summary.line}=${summary.text}`).join('|')}`;
        if (summaryKey !== state.summaryKey) {
            state.summaryKey = summaryKey;
            state.summaries = summaries;
            editor.setDecorations(summaryType, summaries.map((summary) => ({
                range: new vscode.Range(summary.line, Number.MAX_SAFE_INTEGER, summary.line, Number.MAX_SAFE_INTEGER),
                renderOptions: { after: { contentText: summary.text } }
            })));
        }
    };

    function scheduleRefresh(editor, delay) {
        const state = stateOf(editor);
        // While the user types, every keystroke also moves the cursor (and may
        // scroll); keep waiting for the pause instead of refreshing each time.
        if (state.editPending) {
            delay = Math.max(delay, EDIT_REFRESH_DELAY_MS);
        }
        clearTimeout(state.refreshTimer);
        state.refreshTimer = setTimeout(() => {
            state.refreshTimer = undefined;
            refreshDecorations(editor);
        }, delay);
    }

    const trackEditor = (editor) => {
        if (!isManaged(editor)) {
            return;
        }
        const state = stateOf(editor);
        const visible = visibleOf(editor);
        state.gaps = snapshot(visible);
        state.visible = visible;
        state.version = editor.document.version;
        scheduleRefresh(editor, 0);
    };

    // --- commands ------------------------------------------------------------

    const activeEditor = () => {
        const editor = vscode.window.activeTextEditor;
        return isManaged(editor) ? editor : undefined;
    };

    const lineRange = (document, start, end) =>
        new vscode.Range(start, 0, end, document.lineAt(Math.min(end, document.lineCount - 1)).text.length);

    const selectLines = (editor, start, end) => {
        const range = lineRange(editor.document, start, end);
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.Default);
        return { start, end };
    };

    const moveTo = (editor, line) => {
        const text = editor.document.lineAt(line).text;
        const position = new vscode.Position(line, text.length - text.trimStart().length);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        return line;
    };

    const lineFrom = (editor, args) => (args && Number.isInteger(args.line) ? args.line : editor.selection.active.line);

    const noRegion = () => {
        vscode.window.setStatusBarMessage('No foldable region at the cursor', 2000);
        return undefined;
    };

    const selectedLines = (editor) => {
        const { selection, document } = editor;
        if (selection.isEmpty || selection.start.character !== 0) {
            return undefined;
        }
        const end = selection.end.line;
        if (selection.end.character !== document.lineAt(end).text.length) {
            return undefined;
        }
        return { start: selection.start.line, end };
    };

    const selectRegion = (args) => {
        const editor = activeEditor();
        if (!editor) {
            return undefined;
        }
        if (args && Number.isInteger(args.start) && Number.isInteger(args.end)) {
            return selectLines(editor, args.start, args.end);
        }

        const { ranges } = structureOf(editor.document);
        let region = regionAt(ranges, lineFrom(editor, args));
        const current = selectedLines(editor);
        // Running the command again grows the selection to the parent region.
        while (region && current && region.start >= current.start && region.end <= current.end) {
            region = parentOf(ranges, region);
        }
        return region ? selectLines(editor, region.start, region.end) : noRegion();
    };

    const unfoldAndSelect = async (args) => {
        const editor = activeEditor();
        if (!editor) {
            return undefined;
        }
        const region = regionAt(structureOf(editor.document).ranges, lineFrom(editor, args));
        if (!region) {
            return noRegion();
        }
        await vscode.commands.executeCommand('editor.unfold', { levels: 1, selectionLines: [region.start] });
        return selectLines(editor, region.start, region.end);
    };

    const goToRegionEdge = (edge) => (args) => {
        const editor = activeEditor();
        if (!editor) {
            return undefined;
        }
        const { ranges } = structureOf(editor.document);
        const line = lineFrom(editor, args);
        let region = edge === 'end' ? innermostContaining(ranges, line) : regionAt(ranges, line);
        while (region && (edge === 'end' ? region.end === line : region.start === line)) {
            region = parentOf(ranges, region);
        }
        return region ? moveTo(editor, edge === 'end' ? region.end : region.start) : noRegion();
    };

    const goToBranch = (direction) => (args) => {
        const editor = activeEditor();
        if (!editor) {
            return undefined;
        }
        const structure = structureOf(editor.document);
        const line = lineFrom(editor, args);
        const chain = chainAt(structure.chains, structure.rangeByStart, line);
        if (!chain) {
            vscode.window.setStatusBarMessage('The cursor is not inside a #@ block', 2000);
            return undefined;
        }

        const targets = chain.branches.map((branch) => branch.line);
        if (chain.end >= 0) {
            targets.push(chain.end);
        }
        const target = direction > 0
            ? (targets.find((candidate) => candidate > line) ?? targets[0])
            : ([...targets].reverse().find((candidate) => candidate < line) ?? targets[targets.length - 1]);
        return moveTo(editor, target);
    };

    const foldBranches = async () => {
        const editor = activeEditor();
        if (!editor) {
            return undefined;
        }
        const structure = structureOf(editor.document);
        const lines = innermostBranchLines(structure.chains, structure.rangeByStart, editor.selection.active.line);
        if (!lines.length) {
            vscode.window.setStatusBarMessage('No #@ blocks to fold', 2000);
            return [];
        }
        await vscode.commands.executeCommand('editor.fold', { levels: 1, direction: 'down', selectionLines: lines });
        return lines;
    };

    const revealLine = (args) => {
        const editor = activeEditor();
        return editor && args && Number.isInteger(args.line) ? moveTo(editor, args.line) : undefined;
    };

    // --- hover -----------------------------------------------------------------

    const commandLink = (title, command, args) =>
        `[${title}](command:${command}?${encodeURIComponent(JSON.stringify([args]))})`;

    const provideHover = (document, position) => {
        if (!settings(document).hover || !getAnalysis(document).foldingAware) {
            return undefined;
        }
        const structure = structureOf(document);
        const info = structure.chainByLine.get(position.line);
        if (!info) {
            return undefined;
        }

        const { chain } = info;
        const { lines } = structure.analysis;
        const extents = branchExtents(chain, structure.rangeByStart, lines);
        const span = chainSpan(chain, structure.rangeByStart);
        const kind = chain.kind;
        const markdown = new vscode.MarkdownString(undefined, true);
        markdown.isTrusted = { enabledCommands: [COMMANDS.selectLines, COMMANDS.revealLine] };

        // No line count here: the rows count body lines, and a block total that
        // includes the `#@` lines would not add up.
        markdown.appendMarkdown(`**\`#@ ${kind}\`** block · L${span.start + 1}–L${span.end + 1}\n\n`);
        markdown.appendMarkdown('| | Lines | Body |\n|---|---|---|\n');
        extents.forEach((extent, index) => {
            const marker = index === info.index ? '▶ ' : '';
            const code = shorten(lines[extent.start].trim(), 60).replace(/\|/g, '\\|').replace(/`/g, "'");
            markdown.appendMarkdown(`| ${marker}\`${code}\` | L${extent.start + 1}–L${extent.end + 1} | ${plural(extent.end - extent.start, 'line')} |\n`);
        });
        if (chain.end >= 0) {
            const marker = info.index === -1 ? '▶ ' : '';
            markdown.appendMarkdown(`| ${marker}\`#@ end\` | L${chain.end + 1} | |\n`);
        }

        const links = [];
        if (info.index >= 0) {
            const extent = extents[info.index];
            links.push(commandLink('Select branch', COMMANDS.selectLines, { start: extent.start, end: extent.end }));
        }
        links.push(commandLink('Select whole block', COMMANDS.selectLines, { start: span.start, end: span.end }));
        if (chain.end >= 0 && position.line !== chain.end) {
            links.push(commandLink('Go to #@ end', COMMANDS.revealLine, { line: chain.end }));
        } else {
            links.push(commandLink(`Go to #@ ${kind}`, COMMANDS.revealLine, { line: span.start }));
        }
        markdown.appendMarkdown(`\n${links.join(' · ')}`);

        const text = document.lineAt(position.line).text;
        return new vscode.Hover(markdown, new vscode.Range(position.line, text.length - text.trimStart().length, position.line, text.length));
    };

    // --- selection ranges --------------------------------------------------------

    const provideSelectionRanges = (document, positions) => {
        if (!getAnalysis(document).foldingAware) {
            return undefined;
        }
        const structure = structureOf(document);
        return positions.map((position) => {
            const spans = selectionSpans(structure.ranges, structure.chains, structure.rangeByStart, position.line);
            let parent;
            for (const span of spans.slice().reverse()) {
                parent = new vscode.SelectionRange(lineRange(document, span.start, span.end), parent);
            }
            return parent || new vscode.SelectionRange(document.lineAt(position.line).range);
        });
    };

    // --- wiring --------------------------------------------------------------------

    const selector = [{ language: 'ytt' }, { language: 'yaml' }];
    const disposables = [
        flashType,
        flashLabelType,
        scopeType,
        summaryType,
        statusItem,
        vscode.commands.registerCommand(COMMANDS.selectRegion, selectRegion),
        vscode.commands.registerCommand(COMMANDS.unfoldAndSelect, unfoldAndSelect),
        vscode.commands.registerCommand(COMMANDS.goToRegionStart, goToRegionEdge('start')),
        vscode.commands.registerCommand(COMMANDS.goToRegionEnd, goToRegionEdge('end')),
        vscode.commands.registerCommand(COMMANDS.nextBranch, goToBranch(1)),
        vscode.commands.registerCommand(COMMANDS.previousBranch, goToBranch(-1)),
        vscode.commands.registerCommand(COMMANDS.foldBranches, foldBranches),
        vscode.commands.registerCommand(COMMANDS.selectLines, (args) => selectRegion(args)),
        vscode.commands.registerCommand(COMMANDS.revealLine, revealLine),
        vscode.languages.registerHoverProvider(selector, { provideHover }),
        vscode.languages.registerSelectionRangeProvider(selector, { provideSelectionRanges }),
        vscode.window.onDidChangeTextEditorVisibleRanges((event) => onVisibleRangesChanged(event.textEditor)),
        vscode.window.onDidChangeTextEditorSelection((event) => {
            const editor = event.textEditor;
            if (!isManaged(editor)) {
                return;
            }
            const state = states.get(editor);
            const line = event.selections[0].active.line;
            const inside = (region) => region.header <= line && line <= region.end;
            if (state && event.kind !== undefined &&
                ((state.flashes.length && !state.flashes.some(inside)) || (state.status && !inside(state.status)))) {
                clearFlash(editor);
            }
            scheduleRefresh(editor, SCOPE_REFRESH_DELAY_MS);
        }),
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (!event.contentChanges.length) {
                return;
            }
            for (const editor of vscode.window.visibleTextEditors) {
                if (editor.document === event.document && states.has(editor)) {
                    onDocumentChanged(editor, event);
                    clearFlash(editor);
                    states.get(editor).editPending = true;
                    scheduleRefresh(editor, EDIT_REFRESH_DELAY_MS);
                }
            }
        }),
        vscode.window.onDidChangeVisibleTextEditors((editors) => {
            for (const editor of [...states.keys()]) {
                if (!editors.includes(editor)) {
                    const state = states.get(editor);
                    clearTimeout(state.flashTimer);
                    clearTimeout(state.refreshTimer);
                    states.delete(editor);
                }
            }
            editors.forEach(trackEditor);
        }),
        vscode.window.onDidChangeActiveTextEditor(() => updateStatus()),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('yttLanguageSupport.folding')) {
                for (const editor of vscode.window.visibleTextEditors) {
                    if (states.has(editor)) {
                        const state = states.get(editor);
                        state.summaryKey = '';
                        state.scopeVersion = undefined;
                        scheduleRefresh(editor, 0);
                    }
                }
            }
        }),
        {
            dispose: () => {
                for (const state of states.values()) {
                    clearTimeout(state.flashTimer);
                    clearTimeout(state.refreshTimer);
                }
                states.clear();
            }
        }
    ];

    vscode.window.visibleTextEditors.forEach(trackEditor);

    /** What the features currently show in `editor`, for tests. */
    const inspect = (editor) => {
        const state = states.get(editor);
        if (!state) {
            return { flashes: [], scope: null, summaries: [], bulkUnfold: 0, status: undefined, refreshes: 0 };
        }
        return {
            flashes: state.flashes.map(({ header, end, labelLine, text }) => ({ header, end, labelLine, text })),
            scope: state.scope,
            summaries: state.summaries.slice(),
            bulkUnfold: state.bulkUnfold,
            refreshes: state.refreshes,
            status: statusVisible && editor === vscode.window.activeTextEditor ? statusItem.text : undefined
        };
    };

    return { disposables, inspect, refresh: refreshDecorations };
}

module.exports = {
    COMMANDS,
    createRegionFeatures,
    pure: {
        blockSummaryText,
        headerLabel,
        branchExtents,
        chainAt,
        controlScopeAt,
        diffGaps,
        hiddenGaps,
        indexChains,
        innermostBranchLines,
        innermostContaining,
        parentOf,
        regionAt,
        selectionSpans,
        shiftGaps,
        summaryText
    }
};
