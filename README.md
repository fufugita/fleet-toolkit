# fleet-toolkit

Template export of the operator's Claude Code stack tooling: the skill indexer,
the finder, the routing hook and the MCP profile manager. Values that are
machine- or fleet-specific are placeholders (`<JUDGE_HOST>`, `<JUDGE_MODEL>`,
`<BACKUP_JOB>`); point them at your own before use.

## Pieces

| Path | What it is |
|---|---|
| `bin/skill-find` | CLI: search skills, MCP tools and plugins by intent. 5-8 word query, prints best matches with the `SKILL.md` to read. |
| `bin/skill-router` | Operator CLI for the routing hook: validate the table, dry-run prompts, switch mode (off/shadow/inject), toggle the judge. |
| `bin/capability-refresh` | Rebuilds the MCP tool index `skill-find` reads; labels unreachable servers DOWN. Run from cron. |
| `bin/mcp-profile` | Park idle MCP servers into named profile files and bring them back; keeps user scope written by Claude Code itself. |
| `hooks/skill-router.cjs` | The `UserPromptSubmit`/tool-turn hook: decides from the route table whether to inject a skill's text. |
| `hooks/skill-routes.json` | Route table: regex routes + a prompt-match route, judge block, limits, exclusions. |
| `lib/skill-index.cjs` | The corpus: walks skill roots, parses frontmatter, dedups by content hash, builds the searchable index. |
| `lib/skill-find.cjs` | Search logic: query normalization, scoring, output formatting. |
| `lib/skill-pool.cjs` | Root discovery for the prompt-match pool (`DEFAULT_ROOTS` — edit for your layout). |
| `lib/skill-judge.cjs` | Optional judge model call for ambiguous prompts; allow-list of hosts it may talk to. |
| `lib/capability-index.cjs` | MCP tool catalog reader. |
| `lib/capability-refresh-cli.cjs` | Implementation behind `bin/capability-refresh`. |

## Install

```bash
ln -s "$PWD/bin/skill-find" ~/.local/bin/skill-find
ln -s "$PWD/bin/skill-router" ~/.local/bin/skill-router
ln -s "$PWD/bin/capability-refresh" ~/.local/bin/capability-refresh
```

Then edit the placeholders: `lib/skill-pool.cjs` (`DEFAULT_ROOTS`),
`lib/skill-judge.cjs` (`DEFAULT_ALLOW_HOSTS`), `hooks/skill-routes.json`
(`judge.endpoint`, `judge.model`, fleet-specific route commands).

## Hook registration

`skill-router validate` after any table edit. Register the hook in Claude Code
settings as a `UserPromptSubmit` + `PostToolUse` hook running
`hooks/skill-router.cjs`. Kill switch: `skill-router mode off`.

## Verify

```bash
node --check lib/*.cjs hooks/skill-router.cjs
skill-router validate
skill-router try --prompt "why is the gateway returning 503"
```
