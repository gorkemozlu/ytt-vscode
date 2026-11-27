# Changelog

## 0.0.4

### Folding

- YAML files without ytt content no longer lose folding. The extension now leaves them to VS Code or your YAML extension.
- Rebuilt folding for ytt templates:
  - `#@ if` / `#@ elif` / `#@ else` / `#@ for` / `#@ def` folds stop before the next branch or `#@ end`.
  - YAML key folds stop at their last content line.
  - All folds are properly nested, so they combine cleanly with Red Hat YAML (fixes `#@ else:` not folding, and clicking a key folding its whole branch).
- New folds for compact lists, list items, block scalars, multi-line Starlark expressions, and templates embedded inside block scalars.
- A top-level block that wraps a whole document folds through its closing `#@ end`. Folding a top-level `#@ def` never hides the `#@ def` / `#@ for` / assignment lines that follow it.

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
