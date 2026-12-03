---
title: "Browser lifetime and saved state problems"
description: "Recovery after a timed-out action, an unclean lifetime, unavailable native data, or a pending save or import."
tags: [troubleshooting, recovery, profile]
sources: []
created: 2026-11-06T13:49:16Z
modified: 2026-11-11T14:55:54Z
---

# Browser lifetime and saved state problems

## Linux display or browser startup fails

If Start reports a display error, check `stelz status work` for the same message.

1. Open a terminal in the logged-in X11 or XWayland desktop session.
2. Check that `DISPLAY` names that session's X server.
3. If the session sets `XAUTHORITY`, check that it points to the session's readable authority file.
4. Run `stelz start work` again from that session.

On Ubuntu 26.04, a contributor saw `unshare(CLONE_NEWPID): EPERM` on a stacked XWayland branch. If Start fails, check the system's AppArmor logs for a user-namespace denial. Ask your administrator to review a policy for the specific Camoufox executable. Keep the system-wide restriction enabled. See [Ubuntu AppArmor documentation](https://documentation.ubuntu.com/security/security-features/privilege-restriction/apparmor/#apparmor-unprivileged-user-namespace-restrictions).

## Browser action or IP check timed out

Known issue: a click or scroll can time out when the browser window is not in front, especially when other windows cover it. A scroll in a tab that is not selected has the same risk.

A timeout blocks further browser actions for that lifetime. The operation can still run. Recheck, release, and resume cannot clear the block. Limits: [Typing](../configuration/typing.md).

1. Run `stelz status work` and `stelz logs work --lines 200`. Look for `blocked`, a time-limit error, or refusal of a replacement browser or context.
2. Run `stelz stop work`. Make sure that `phase` is `"stopped"`. If stopping fails, see [Inspect an unclean lifetime](#inspect-an-unclean-lifetime).
3. Run `stelz start work`.
4. Acquire control again from the intended client.

## Inspect an unclean lifetime

1. Run `stelz doctor work` and `stelz logs work --lines 200`. Read `phase`, `supervisorPid`, `serverPid`, and both `ownership` verdicts.
2. `orphaned` with an owned server: run `stelz stop work`, then `stelz doctor work` again.
3. Inspect browser processes for this profile that outlived the recorded service.
4. After they exit and recorded ownership is resolved, run `stelz recover work`. Make sure that `recovered` is `true`.
5. Run `stelz start work`.

- `different`: another process holds the PID. Do not signal it.
- `unverified`: stop for operator inspection.
- Keep process records and lock files while inspection is pending.
- Recovery cannot check surviving browser descendants.
- Do not signal unknown PIDs, delete native browser locks blindly, or replace the saved profile.

## Native data or fingerprint is unavailable

Run the [fingerprint check](../cli.md#check-a-saved-fingerprint). It does not start a browser.

- `fingerprint_uninitialized`: no pin exists. This is not an invalid identity.
- `fingerprint_invalid`, or an unreadable or corrupt pin: restore the matching pin and data from a trusted backup.
- `fingerprint_engine_mismatch` or `fingerprint_engine_unavailable`: restore the matching Camoufox executable path.
- Missing `browser-data/`: restore the original matching directory while the profile is stopped.
- Do not remove the native marker or fingerprint to generate a replacement identity.
- No command repairs a fingerprint or migrates an engine.

## Configuration save or import is pending

1. Run `stelz doctor work` to read the network or import recovery message.
2. Keep `profiles.json`, `secrets.env`, the named journal, and its staging directories.
3. Interrupted save: retry the save with fresh UI state, or run `stelz start work` when you intend to start that profile.
4. Pending import: an explicit start or another configuration operation attempts journal recovery first.
5. Check the catalog before you import again. The first batch can already be present.

- Conflicting edits: inspect the named files first.
- Network journal: the profile must be cleanly stopped.
- `stelz recover work` handles browser process records, not these journals.
- See [Transactions and recovery](../configuration/profiles.md#transactions-and-recovery).
