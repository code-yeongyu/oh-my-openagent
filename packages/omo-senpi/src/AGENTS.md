# omo-senpi src

Source root of the Senpi adapter. The barrel (`index.ts`) exports only `omoSenpiAdapterPackageName` and `./install`; everything else is consumed through `extension/` and per-component barrels. Component summaries, build and QA are in `../AGENTS.md`.

- `extension/`: composition and shared seams. Own AGENTS.md.
- `install/`: `runSenpiInstaller`, `runSenpiUninstaller`, the local launcher and the required-artifact list.
- `senpi-test-runtime.ts`: loads the real installed Senpi modules for tests.

## Audit tests

The tests at this level are package contracts. When one fails, fix the violation or change the contract deliberately; do not loosen it to unblock a build.

- `bundle-purity.test.ts`: only Senpi peers and Node builtins may stay external. Keep it aligned with `SENPI_LOADER_ALIASES` in `plugin/scripts/build-extension-settings.mjs`.
- `bundle-size.test.ts`: `omo.js` and the thread SDK must fit the limits in `bundle-budget.json`, the only source of those numbers. Split, lazy-load or trim first. Raise a limit only in its own change, with measured sizes before and after and the reason, never to the failing value.
- `bundle-lazy-barrel.test.ts`, `computer-use-lazy-runtime.test.ts`, `posthog-sidecar.test.ts`, `otlp-sidecar.test.ts`: lazy code stays out of the entry bundle and stays loadable after minification.
- `posthog-packed-install.test.ts`: a packed `omo-ai` install resolves the shipped sidecar.
- `package-shape.test.ts`, `plugin-manifest.test.ts`: manifest contracts. `LICENSE` and `NOTICE` must ship with the generated artifacts.
- `runtime-dependency-resolution.test.ts`, `runtime-package.test.ts`: a symlinked plugin resolves its dependencies, and tampered staged runtime files are rejected. A new runtime dependency must keep both green.
- `extension-node-runtime-audit.test.ts`: no `import.meta.dir` or `import.meta.file`. Senpi can load the bundle under plain Node, where both are undefined.
- `omo-native-capture-path.audit.test.ts`: native telemetry reaches the transport only through the validated path.
- `omo-sdk-reachability.audit.test.ts`: only approved local entries may import the OmO SDK or read `OMO_SDK_ROOT`. Its config calls have no principal check of their own, so another importer could expose them to a remote caller.
- `before-agent-start-preview.audit.test.ts`: every `before_agent_start` handler declares preview safety.
- `eval-only-mentions.test.ts`: model-facing text names an eval-only tool in its eval form.
- `skills-sync.test.ts`: synced skills carry no foreign harness tokens or retired persona names. No other gate sees these generated files.
- `windows-console-hide.test.ts`: every child process passes `windowsHide: true`. A foreground process that needs the user's console opts out at the call site with a `windowsHide-exempt:` comment stating why.
- `bunshin-ts-vendor.test.ts`: vendored bytes match `vendor/PIN.json`.

## Conventions

- Tests sit beside the code, run on Bun and use `#given ... #when ... #then` names. `FakeExtensionAPI` drives registration without a host.
- A component is a factory (`create*Component()`) returning `name` and `register(pi, ctx)`.
- Describe the host surface through the structural ports in `extension/types.ts`, not concrete Senpi types.
- Do not grow the package barrel. New surface goes through `extension/` or a component barrel.

## Commands

```bash
bun test packages/omo-senpi
bun check --no-script --all -p packages/omo-senpi/tsconfig.json
bun run test:senpi   # full gate: build, stage, typecheck, test
```
