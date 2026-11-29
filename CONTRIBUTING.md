# Contribute to Stelz

Before you change what Stelz does, read [Stelz as a product](docs/product.md) and [Architecture](docs/development/architecture.md).
New code: TypeScript and Bun. Preserve other contributors' edits and client approval protections.

## Prepare and submit a change

1. Install the runtimes and dependencies. See [Choose a check](docs/development/testing.md#choose-a-check). Then, from the repository root:

   ```sh
   bunx lefthook install   # once per clone
   ```

   - Pre-commit checks staged formatting, runs Oxlint, checks types, and runs tests that import changed files. Pre-push also covers CLI subprocess tests.
   - Pre-push: `bun run check`.
2. Make the change. Run `bun run check`. See [Choose a check](docs/development/testing.md#choose-a-check).
3. Run more tests from [Testing](docs/development/testing.md) and [Acceptance](docs/development/acceptance.md).
   - Browser behavior: `bun run test:browser`. See [Browser suite](docs/development/testing.md#browser-suite).
   - Proxy, UI, and package changes: the matching acceptance checks.
   - Keep credentials and private browser data outside Git.
4. Package change: add a Changeset. See [Add a Changeset](docs/development/releasing.md#add-a-changeset).
5. Open a pull request: problem, new behavior, checks, acceptance results, and remaining limits.
   Conventional commit messages. Split large changes into logical commits.

Dependency patches: [Camofox integration](docs/development/camofox-integration.md).

## Develop the UI

Run `bun run dev` and open the printed URL. Vite reloads the UI when you edit its source files.
The server uses a temporary Stelz home by default. Set `STELZ_HOME` to reuse a development home.
Set `STELZ_DEV_PORT` to change the default loopback port, 5173.
Run `bun run dev:smoke` to check startup, the API session, and shutdown.

## Run Stelz from a checkout

```sh
bun run build
bun link       # adds `stelz` to ~/.bun/bin, which runs this checkout's src/
stelz setup
```

- The CLI and service run from `src/`. After a plugin or UI change, run `bun run build` and `stelz setup`.
- Then run `stelz restart all` to move running profiles to the new code.
- Running profiles load dependencies from the checkout's `node_modules`. Restart them after `bun install` or a switch to a branch with other dependencies.
- Remove the command: `bun unlink`.
- Release acceptance uses the packed archive instead. See [Installed-package acceptance](docs/development/acceptance.md#installed-package-acceptance).

## Documentation

Start at the [documentation index](docs/index.md). Contributor documents: [Development](docs/development/index.md).
Apply the ASD-STE100 writing rules. Keep each fact in one document, and link to it from other documents.
