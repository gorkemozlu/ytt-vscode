# Carvel YTT Language Support

VS Code language support for [Carvel ytt](https://carvel.dev/ytt/): highlighting, folding, comment hints, snippets and optional `ytt` CLI validation, designed to sit next to a regular YAML extension (such as Red Hat YAML) without taking over plain YAML files.

## Highlights

- Dedicated `ytt` language mode for `.ytt.yaml` and `.ytt.yml`.
- ytt highlighting inside regular `.yaml` files (injection grammar):
  - `#@` directives: `if`, `elif`, `else`, `for`, `def`, `end`, `load`, `return`, `pass`, `break`, `continue`, and the one-line `#@ if/end` / `#@ for/end` forms
  - annotations such as `#@overlay/match`, `#@data/values`, `#@schema/desc`, `#@yaml/text-templated-strings`, `#@template/replace`, `#@library/ref` and `#@assert/validate`
  - inline expressions (`name: #@ data.values.name`, `- #@ item`), text templates (`(@= value @)`), and `#!` comments
- Folding that understands both ytt and YAML (see below).
- A hint, with a quick fix, for plain `#` comments in ytt templates.
- Snippets for common ytt patterns.
- Optional validation with the `ytt` CLI.

## Folding

For ytt templates the extension provides folds that combine YAML structure with ytt control flow:

- `#@ if` / `#@ elif` / `#@ else` branches, `#@ for` and `#@ def` blocks fold separately. Each fold stops before the next branch or `#@ end`, so the closing line stays visible. The exception is a top-level block that wraps a whole document: its fold also covers its closing `#@ end`, so it lines up with how YAML extensions fold the document.
- YAML keys fold up to their last content line, including compact lists (`key:` followed by `- item` at the same indentation), list items, and block scalars (`key: |`).
- Multi-line Starlark expressions (`#@ x = {` … `#@ }`) fold.
- `---` documents fold.
- Templates embedded inside block scalars (for example an `overlay.yaml: |` inside a kapp-controller `App`) fold as their own scope. Their `---` and `#@` lines don't affect the outer file.
- Folds are always properly nested, so they combine cleanly with folds from Red Hat YAML.

For YAML files without ytt content, the extension provides no folds, and VS Code (or your YAML extension) folds them as usual.

## Which files are treated as ytt

- Files using the `ytt` language (`.ytt.yaml`, `.ytt.yml`) always are.
- A `.yaml` file is treated as a ytt template when it has a `#@` or `#!` marker outside block scalars.
- Kubernetes JSONPath filters such as `[?(@.type=="Ready")]`, and shebangs or comments inside `key: |` scripts, don't count as markers.
- A `.yaml` file whose only ytt content sits inside block scalars gets ytt folding but no comment hints.

Highlighting is a TextMate grammar that is injected into every YAML file; a grammar cannot check file contents. It only colours ytt syntax (`#@`, `#!`, `(@ … @)`), so plain YAML files look the same as before.

## Comment syntax

- `#@` runs ytt directives and annotations.
- `#!` is the ytt comment syntax.
- `#` is a plain YAML comment. ytt accepts it, but `#!` makes intent clear in templates, so the extension shows a hint with a "Convert comment to #!" quick fix. Comments inside block scalars are left alone.

In the `ytt` language mode, Toggle Line Comment uses `#!`.

```yaml
#! this is a ytt comment
#@ load("@ytt:data", "data")

#@ if data.values.enabled:
apiVersion: v1
kind: ConfigMap
metadata:
  name: demo
data:
  owner: #@ data.values.owner
#@ else:
#! fallback branch for disabled config
data: {}
#@ end
```

## Commands

- **YTT: Preview Markers**: lists the ytt directives, annotations, comments and text templates in the active file and jumps to the selected one.
- **YTT: Validate Current File**: runs `ytt` and shows errors as diagnostics on the matching lines. It reports whether validation passed, found problems, or could not run (for example, `ytt` not installed or the file not saved).

## Validation settings

Most templates need their data values to render, so configure what else ytt should load:

| Setting | Default | Description |
| --- | --- | --- |
| `yttLanguageSupport.validation.mode` | `manual` | `off`, `manual` (command only) or `onSave`. |
| `yttLanguageSupport.validation.target` | `file` | Pass the current `file`, or its whole `directory`, to `ytt -f`. |
| `yttLanguageSupport.validation.additionalFiles` | `[]` | Extra `-f` paths such as values or schema files. Relative paths resolve against the workspace folder. Supports `${workspaceFolder}`, `${fileDirname}` and `${file}`. |
| `yttLanguageSupport.validation.extraArgs` | `[]` | Extra arguments, for example `["--data-value", "env=dev"]`. |
| `yttLanguageSupport.validation.binaryPath` | `ytt` | Path to the `ytt` binary. User settings only. |

Example workspace settings:

```json
{
  "yttLanguageSupport.validation.target": "directory",
  "yttLanguageSupport.validation.additionalFiles": ["${workspaceFolder}/values/default-values.yaml"]
}
```

Validation results stay until the next validation run. If `ytt` can't run (not installed, or it times out), the file shows a warning instead, and with `onSave` a notification appears once per problem. Validation is disabled in untrusted workspaces, and `binaryPath` can't be set from workspace settings, so opening a repository can't make the extension run a different program.

## Other settings

- `yttLanguageSupport.comments.warnOnPlainYamlComments`: show the hint for plain `#` comments (default `true`).

## Snippets

`ytt-if`, `ytt-if-else`, `ytt-for`, `ytt-def`, `ytt-load`, `ytt-overlay-match`, `ytt-data-values`, `ytt-data-values-schema`, `ytt-comment`.

## Development

Requires Node.js 22 or later.

```bash
npm ci
npm test            # VS Code with no other extensions, then with Red Hat YAML
npm run package     # builds ytt-language-support-<version>.vsix
npm run test:vsix   # installs that .vsix into a clean VS Code and runs the suite
```

Test options (environment variables):

- `YTT_TEST_SKIP_REDHAT=1`: skip the run with Red Hat YAML.
- `YTT_TEST_REDHAT_EXTENSION_PATH=<folder>`: use an already-installed Red Hat YAML folder instead of downloading it from the Marketplace.
- `VSCODE_TEST_VERSION=<version>`: VS Code version to test against (default `stable`).
