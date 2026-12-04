---
title: "Profile archive format"
description: "Contents, compatibility rules, and size limits of profile transfer archives."
tags: [configuration, reference, transfer]
sources: []
created: 2026-11-06T13:49:16Z
modified: 2026-11-11T15:01:55Z
---

# Profile archive format

- Format: ZIP (ZIP64 supported) with a UTF-8 `manifest.json`.
- Stelz does not support encrypted ZIP entries.

| Manifest field | Format |
| --- | --- |
| `format`, `version` | `"stelz-profiles"`, `1`. |
| `createdAt` | UTC ISO timestamp. |
| `source` | `stelzVersion`, `platform`, `arch`, and lowercase SHA-256 `engineSha256`. |
| `profiles` | Nonempty array of portable records: `id` and `storage: "native"`, plus optional `name`, `typingMode`, `proxy`, `expectedIp`. |
| `directories`, `files` | Relative directory paths. `{ path, size, sha256 }` records with nonnegative safe-integer sizes. |

- `proxy`:
  - Absent: direct.
  - `{ "url": "..." }`: proxy URL and credentials.
  - `{}`: proxy intent without credentials. Import assigns a secret reference without a value.
- `expectedIp`: literal address or empty string.
- Archives do not carry the scripts setting. An imported profile starts with scripts off.
- Included per profile: `fingerprint.json`, `native-profile.json`, `browser-data/` (without root locks `.parentlock`, `parent.lock`, `lock`), `cookies/`, `uploads/`.
- Excluded: runtime records, keys, logs, add-ons, traces, temporary files, the executable, global settings, client configuration.
- Linux stores launcher and browser cache files in `<profile>/cache/`. Transfer excludes this directory. The cache can grow with use. Clear it only when the profile is stopped. Start recreates it.
- Import rejects unsafe paths, links, special files, duplicate paths, undeclared entries, invalid sizes, and failed hashes.
- Import needs the same operating system, CPU architecture, and exact local executable SHA-256. It does not migrate storage or browser versions.

| Limit | Default | Override (process environment) |
| --- | --- | --- |
| Compressed archive | 10 GiB | `STELZ_TRANSFER_ARCHIVE_BYTES` (bytes) |
| Expanded data, including the manifest | 10 GiB | `STELZ_TRANSFER_EXPANDED_BYTES` (bytes) |
| Entries, including `manifest.json` | 100,000 | `STELZ_TRANSFER_ENTRIES` |
| Manifest | 64 MiB | `STELZ_TRANSFER_MANIFEST_BYTES` (bytes) |
| Each `native-profile.json`, each `fingerprint.json` | 64 KiB, 16 MiB | None |
| Service secrets file after import | 1 MiB | None |

- Override: decimal integer from `1` through `9007199254740991`, no leading zeros. Set it before a CLI transfer or UI start.
- Inactive UI transfers expire after 30 minutes. An active import does not expire during commit.
