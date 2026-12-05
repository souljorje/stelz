# Upstream input settings

Stelz pairs Camoufox 158.0.1-beta.41 with launcher `camoufox@0.5.9`, Camofox Browser 1.19.0, and Playwright 1.62.1. [Browser pin](../../src/browser/release-sources.json), [Package pins](../../package.json)

- Camofox Browser sets `humanize: true` and leaves the cursor time cap unset. [Launch call](https://github.com/jo-inc/camofox-browser/blob/v1.19.0/server.js#L1387), [Launcher option](https://unpkg.com/camoufox@0.5.9/dist/utils.js)
- Stelz requests a 1 ms hold for the probe's button click. [Click guard](../../src/browser/click-guard.ts)
- Camofox Browser selects the option by its visible label and calls keyboard press with no delay. [Select call](https://github.com/jo-inc/camofox-browser/blob/v1.19.0/server.js#L5644), [Press call](https://github.com/jo-inc/camofox-browser/blob/v1.19.0/server.js#L5712)
- Playwright defaults to one mouse move step and no requested hold for a mouse click or key press. [Playwright input source](https://github.com/microsoft/playwright/blob/v1.62.1/packages/playwright-core/src/server/input.ts)
- Stelz defaults to keyboard typing. Balanced uses bulk entry above 10 seconds of planned typing. Instant uses Playwright fill. [Typing plan](../../src/browser/typing.ts), [Typing guide](../../docs/configuration/typing.md)
- Stelz moves the pointer to the viewport center before scrolling. Camofox Browser sends one wheel action in CSS pixels and waits 300 ms. [Scroll patch](../../src/browser/camofox-adapter.ts), [Wheel call](https://github.com/jo-inc/camofox-browser/blob/v1.19.0/server.js#L5783-L5784)
- The probe uses the drag defaults. Camofox Browser holds the left button and sends 12 moves with 800 ms of scheduled delay. [Drag source](https://github.com/jo-inc/camofox-browser/blob/v1.19.0/lib/trusted-drag.js)

Release notes for [Camoufox](https://github.com/daijro/camoufox/releases), [Camofox Browser](https://github.com/jo-inc/camofox-browser/releases), and [Playwright](https://playwright.dev/docs/release-notes).
