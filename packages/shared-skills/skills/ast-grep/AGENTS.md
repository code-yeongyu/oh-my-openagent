# ast-grep - Vendored Structural-Search Skill

Teaches agents ast-grep (`sg`) search and rewrite, with a stdlib-Python helper CLI around the `sg` binary. It is a vendored copy of `code-yeongyu/ast-grep-skill` at the commit pinned in `SOURCE`.

## STRUCTURE

```
ast-grep/
├── SKILL.md / README.md          # agent workflow / user overview
├── SOURCE                        # upstream pin
├── scripts/ast_grep_helper.py    # stdlib CLI (argparse; no deps)
├── install.sh / install.ps1      # macOS/Linux + Windows installers
├── references/                   # cli, install, patterns, pitfalls, recipes, yaml-rules, sgconfig
└── tests/smoke.{sh,ps1}          # POSIX + PowerShell smoke (also shell syntax + content checks)
```

## HELPER CLI (`scripts/ast_grep_helper.py`)

Subcommands: `search`, `replace` (dry-run; `--apply` to write), `scan`, `test`, `new`, `langs`, `doctor`, `install`, `validate`. Resolves the `sg`/`ast-grep` binary across PATH, Homebrew, npm, and OMO caches, validates patterns before executing, and shells out. Nothing in-repo imports it; docs and skills invoke it by path. `omo-opencode/src/cli/install-ast-grep-sg.ts` locates this skill dir to install the binary.

## CONVENTIONS

- AST patterns, never regex, for syntax-shaped queries; `$VAR` singles, `$$$` multis; patterns must parse as complete code in the target language.
- Two-pass rewrites: preview with `--json=compact`, apply separately with `--update-all`. With both flags `sg` only previews.
- `sgconfig.yml` discovered upward; `ruleDirs`, optional `testConfigs`/`utilDirs`, language globs, custom languages, injections.
- Upstream syncs land as whole vendored refreshes matching `SOURCE`; local edits ride along until the next sync absorbs or reverts them.

## ANTI-PATTERNS

- NO regex constructs (`.*`, `.+`, `\w`, `\d`, literal `|`) inside AST patterns; this is the most common mistake.
- No incomplete patterns (e.g. Python `def $F($$$):` without a body).
- NEVER `--apply` a rewrite without the dry-run preview first.
- Text/comment/byte queries go to `rg`, not structural matching.
- Do not fork-drift from the `SOURCE` pin; a sync is a vendored refresh, not a merge.

## COMMANDS

```bash
# from packages/shared-skills/skills/ast-grep/
python3 scripts/ast_grep_helper.py search '<PATTERN>' [path] --lang <LANG>
python3 scripts/ast_grep_helper.py replace '<PATTERN>' '<REWRITE>' --lang ts   # dry-run; add --apply
python3 scripts/ast_grep_helper.py doctor
bash tests/smoke.sh          # or: pwsh tests/smoke.ps1
# direct:  sg run -p '<PATTERN>' --lang ts path
```

- Parent (source checkout only, not shipped with the installed skill): `packages/shared-skills/AGENTS.md`.
