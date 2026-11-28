# Contribute to Stelz

Before you change what Stelz does, read [Stelz as a product](docs/product.md) and [Architecture](docs/development/architecture.md).
New code: TypeScript and Bun. Preserve other contributors' edits and client approval protections.

## Prepare and submit a change

1. Install the runtimes and dependencies. See [Choose a check](docs/development/testing.md#choose-a-check). Then, from the repository root:

   ```sh
   bun run hooks:install   # once per clone
   ```

   - Pre-commit: check the format and lint of staged files, check types, and run tests that import changed files. Hooks do not modify or stage files. Import selection misses changes reached only through a CLI subprocess.
   - Pre-push: `bun run check`. Turbo reuses successful checks; unit tests always run.

2. Make the change. Run `bun run check`. See [Choose a check](docs/development/testing.md#choose-a-check).
3. Run more tests from [Testing](docs/development/testing.md) and [Acceptance](docs/development/acceptance.md).
   - Browser behavior: `bun run test:browser`. See [Browser suite](docs/development/testing.md#browser-suite).
   - Proxy, UI, and package changes: the matching acceptance checks.
   - Keep credentials and private browser data outside Git.
4. Package change: add a Changeset. See [Add a Changeset](docs/development/releasing.md#add-a-changeset).
5. Open a pull request: problem, new behavior, checks, acceptance results, and remaining limits.
   Conventional commit messages. Split large changes into logical commits.

Dependency patches: [Camofox integration](docs/development/camofox-integration.md).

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

## Develop the UI

```sh
bun run dev
```

Open the private URL that the command prints. Vite serves the React source and updates CSS without a rebuild. Other source changes reload the page. Restart the command after API changes.

The API uses a new temporary service home by default. Set `STELZ_HOME` explicitly to use an existing development home. Run setup in that home before starting browsers. The command does not stop running profiles or delete their data.

Both listeners bind to loopback. Set `STELZ_DEV_PORT` to change the Vite port. Keep the launch URL private.

Run `bun run dev:smoke` to check the development server and API session without launching a browser.

## Documentation

Start at the [documentation index](docs/index.md). Contributor documents: [Development](docs/development/index.md).
Apply the ASD-STE100 writing rules. Keep each fact in one document, and link to it from other documents.
