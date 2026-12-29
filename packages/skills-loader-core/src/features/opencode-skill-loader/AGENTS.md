# opencode-skill-loader/ - Multi-Source Skill Discovery

Discovers, parses, merges and resolves SKILL.md files. A higher scope number wins when names collide (`merger/scope-priority.ts`):

| Scope | Priority | Source |
|-------|----------|--------|
| `opencode-project` | 6 | `.opencode/skills`, `.opencode/skill` up to the worktree root |
| `project` | 5 | `.claude/skills`, then `.agents/skills`, up to the worktree root |
| `opencode` | 4 | OpenCode config directories |
| `user` | 3 | Claude config `skills/`, then `~/.agents/skills` |
| `config` | 2 | Skill sources and entries from the plugin config |
| `builtin`, `shared` | 1 | Built-in skills; `packages/shared-skills/skills` |

`loader.ts` (`discoverSkills`, `discoverAllSkills`) lists sources in priority order and keeps the first of each name. `merger.ts` (`mergeSkills`) also applies built-ins, config entries and `disable`.

## Where to look

| Task | File |
|------|------|
| Read one SKILL.md into a `LoadedSkill` | `loaded-skill-from-path.ts` |
| Walk a skills directory (nested up to two levels, names prefixed by the folder) | `skill-directory-loader.ts` |
| Resolve a requested name to its text | `skill-template-resolver.ts` |
| Skill sources declared in config | `config-source-discovery.ts` |
| `git_master` settings applied to the git skill | `git-master-template-injection.ts` |
| Retired names | `skill-name-aliases.ts`, the only such table; every name surface consults it |
| Trust and containment | `skill-provenance.ts`, `checked-skill-read.ts` |
| Loading for synchronous callers | `blocking.ts` with `discover-worker.ts` |

## Security: project skills must stay inside the project (#10693)

- A project skill has provenance `project-auto`. Read its files only through `readSkillFileChecked`, which rejects links that leave the allowed roots and files swapped during the read.
- `SkillLinkBlockedError` means a path resolved outside the boundary. Ordinary read errors keep their own errno and are reported as `skill-load-error`; do not merge the two.
- A source named only by project config never gains user trust. A source named by the user's global OpenCode config does.

## SKILL.md frontmatter

Fields are `name` (default: the directory name), `description`, `model`, `agent`, `subtask`, `argument-hint`, `license`, `compatibility`, `metadata`, `allowed-tools` (a space-separated string or a list) and `mcp`:

```yaml
mcp:
  my-mcp:
    command: npx
    args: [-y, my-mcp-server]
```

An `mcp.json` beside SKILL.md replaces the frontmatter `mcp` block.
