# skill-pointers component

Injects a hidden pointer to a bundled skill when the user's text names it. `TARGETS` in `index.ts` is the one keyword table: `mass-ulw`, `ulw-plan`, `ulw-loop`, `ulw-research` and `omo-relay`. `pointer-text.ts` owns the wording and `strip-quoted-regions.ts` owns the masking shared with `ultrawork` and telemetry.

## Matching

- Quoted, relayed, injected and negated text is blanked before any pattern runs. Decide a false positive there, not by asking the model to ignore a pointer.
- A name counts only as a word of its own, so a longer identifier, a path or a file name never matches.
- Overlapping mentions all fire. `mass ulw-loop` injects both pointers and also arms ultrawork.
- `MASS_ALIAS` (`mass ulw`, `ulw mass`, `mulw`, `meth`) also stands in for the `ulw` half of a research request, so `mulw research` loads both skills.
- A bare `fleet` does not match `omo-relay`. It needs the user's own fleet as the object of the request, or a machine noun (#13446).

## Conditional pointers and binding forms

- The default pointer is conditional: it tells the model to ignore it when the skill is only being discussed.
- `mass-ulw` and `ulw-research` also have binding forms (`bindingForms`): the slash command opening the prompt, a fixed English verb directly followed by the keyword, or the keyword followed by a fixed Korean request ending. A question never binds.
- A binding match injects an `<omo-<skill>-mode>` block that states the mode as entered. Keep the forms narrow: a missed bind costs a retyped prompt, while a false bind forces a workflow run on a session that only read the name (#10822).

## Companions

`ulw-research` brings two companions, `browser` and `ultimate-browsing`. A companion has no keyword of its own. It is sent even when the parent's own pointer is deduplicated, at most once per input.

## Structural rules

- Extension-sourced input and delegated sessions (task children, workflow children, team members) inject nothing.
- A skill already loaded by its `/skill:` command or an expanded `<skill name="...">` block gets no pointer. A binding target is the exception, because the mode block is not part of the skill body.
- A queued prompt carries every pointer appended to its own message, so the group stays together through Senpi's queue drain.
- The `omo-relay` pointer keeps the import-safety sentences from `extension/sdk-root-provisioning.ts`: import only `sdk.js`, never the node-agent entry, which exits the kernel.
- `--omo-senpi-skill-pointers-disabled` turns the component off.
