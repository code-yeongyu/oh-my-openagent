# Keywords

A few words in your message switch OmO into a special way of working. You don't need a command or a menu: type the word anywhere in the message and send it.

## The keywords

| Type | What OmO does |
| --- | --- |
| `ulw` or `ultrawork` | Plans the job, does the work, checks the result on the real thing, and keeps going until the task is done. |
| `ulw loop` | Sets a goal with checks that prove it is done, then works step by step until every check passes. |
| `ulw plan` | Explores the code first and writes one complete plan before changing anything. |
| `ulw plan engineering` | The same planner with engineering discipline: a spec with stable ids, interface contracts, vertical slices with a test-first contract, and an engineering review checklist. See [ulw-plan-engineering](ulw-plan-engineering.md). |
| `ulw research` | Sends a team of agents across many sources and hands back one report with its sources. |
| `mass ulw` | Splits a large job into tasks and runs them side by side as a [workflow](workflows.md). |

`mass ulw` also answers to `mulw`, `ulw mass` and `meth`. Keywords combine: `mass ulw research` runs a research job as a workflow.

## How OmO spots them

- Case doesn't matter, and a space, a hyphen or no gap all count: `ulw loop`, `ulw-loop` and `ulwloop` are the same.
- Only whole words count. `ulw` inside a longer word, such as `ulwx`, does nothing.
- Words inside `inline code` or a code block are ignored, so you can write about a keyword without starting it.
- A keyword you forbid doesn't start anything either: "don't use ulw", "avoid ulw", "no ultrawork", "skip ulw-loop" and "without ultrawork" are advice, not a request. Quoted text and lines that start with `>` are ignored the same way.
- Mentioning a keyword only asks OmO to check whether you want that mode. If you are just talking about it, OmO carries on as normal.

## Turning ultrawork off

To stop `ulw` and `ultrawork` from starting the mode, add this to `.omo/omo.jsonc` in your project (or `~/.omo/omo.jsonc` for every project):

```jsonc
{
  "keyword_detector": { "disabled_keywords": ["ultrawork"] }
}
```

On OmO Native, the `--omo-senpi-ultrawork-disabled` launch flag does the same for one launch. See [`keyword_detector`](../reference/omo-json.md#keyword_detector-opencode-and-native-harnesses).

## Related

- [Agents](agents.md): the helpers these modes hand work to
- [Workflows](workflows.md): what `mass ulw` starts
