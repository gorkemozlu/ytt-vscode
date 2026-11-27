# Changelog

## 0.0.4

### Folding

- YAML files without ytt content no longer lose folding. The extension now leaves them to VS Code or your YAML extension.
- Rebuilt folding for ytt templates:
  - `#@ if` / `#@ elif` / `#@ else` / `#@ for` / `#@ def` folds stop before the next branch or `#@ end`.
  - YAML key folds stop at their last content line. When a key ends with a `#@` block, its fold also covers that block's `#@ end` (and any `#!` comments before it), so folding the key never leaves an `#@ end` without its `#@ if`.
  - A `#@` branch that holds a single YAML node has one fold, on the `#@` line, instead of two arrows for the same lines.
  - All folds are properly nested (fixes `#@ else:` not folding, and clicking a key folding its whole branch).
- Works next to Red Hat YAML: VS Code uses the ytt folds in ytt templates, so `#@ if` lines keep their fold arrows and folding a list item never hides the `#@ end` / `#@ if` lines after it. The extension registers its folding after Red Hat YAML starts and after its language server restarts. It never starts Red Hat YAML itself.
- New folds for compact lists, list items, block scalars, multi-line Starlark expressions, and templates embedded inside block scalars.
- A top-level block that wraps a whole document folds through its closing `#@ end`. Folding a top-level `#@ def` never hides the `#@ def` / `#@ for` / assignment lines that follow it.

### Seeing where a region ends

- Unfolding a region briefly highlights the lines it reveals and labels its last line (`◀ end of #@ else · 3 lines, L26–L28`). This works in any YAML file.
  - The highlight survives scrolling, including past child regions that stay folded. It clears when you edit, fold the region, or move the cursor out of it.
  - If the end is off-screen, the status bar shows where it is; click it to jump there. The entry stays after the highlight fades, until the end has been on screen or you leave the region.
  - Opening many folds at once (Unfold All) highlights nothing.
- A scope bar marks the `#@` branch that contains the cursor, through the `#@ end` of the last branch. On an `#@ end` line it marks the block that line closes (`folding.activeScope`).
- Ghost text after `#@` headers shows the branch size, its last line and the next branch, and after folded `#@` headers shows how many lines are hidden. On an `#@ end` line it describes the whole block (`▾ block L11–L29 · 3 branches`). Set with `folding.regionSummary`.
- Hovering a `#@ if/elif/else/for/def/end` line shows the whole block, with links to select a branch or the block, or to jump to its `#@ end`.
- New commands: Select Fold Region (repeat to grow), Unfold and Select Region, Go to Region Start/End, Go to Next/Previous #@ Branch, and Fold #@ Branches (folds the innermost `#@` blocks so the outer `#@ if` / `#@ for` lines read as an outline).
- Expand Selection follows the fold regions and whole `#@ if … #@ end` blocks in ytt templates.
- New theme colors `ytt.unfoldedRegionBackground`, `ytt.unfoldedRegionBorder`, `ytt.activeScopeBorder` and `ytt.regionSummaryForeground`.
- Plain YAML files only pay for the unfold highlight; the ytt structure is computed only for ytt templates.

### Detection and comments

- Kubernetes JSONPath filters (`?(@.type=="Ready")`) and shebangs inside block scalars no longer make a YAML file count as a ytt template.
- Comment hints, the quick fix and Preview Markers ignore lines inside block scalars.

### Validation

- New settings `validation.target`, `validation.additionalFiles` and `validation.extraArgs`.
- Errors in ytt's `file:line |` format now point at the right line, and errors from other files are reported as such. An error is not attached to the current file when another input to ytt has the same file name.
- The command says when validation was skipped or `ytt` could not run. It no longer reports success in those cases, and it respects `validation.mode: off`.
- When `ytt` cannot run (not found or timed out), the file shows a warning. With `onSave`, a notification also appears once per problem.
- `validation.binaryPath` can only be set in user settings, and validation is disabled in untrusted workspaces.
- Validation results no longer disappear while typing, and an older, slower run can't overwrite a newer one. Comment hints update after a short pause instead of on every keystroke.

### Highlighting

- Added the `template/`, `library/` and `assert/` annotations, plus `pass`, `break`, `continue` and inline `if`/`else`/`for`/`lambda`.
- `#@ yaml.encode(...)` is no longer highlighted as a directive.
- Inline expressions in `.ytt.yaml` files (`name: #@ data.values.name`, `- #@ item`) are now highlighted. Previously they showed as plain YAML comments. The ytt rules are now injected into `.ytt.yaml` files the same way as into `.yaml` files, instead of being copied.

### Packaging

- Added `.vscodeignore`, switched to `@vscode/vsce`, removed the "Formatters" category, and dropped redundant activation events.
- The test suite runs with and without Red Hat YAML, and against the packaged `.vsix`. Grammars are checked with the same TextMate engine VS Code uses.
