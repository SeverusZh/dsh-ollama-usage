# Contributing · dsh-ollama-usage

Thank you for your interest in contributing to this project!

> Ollama Cloud quota visualisation for DeepSeek Harness: the 5-hour session usage and the weekly usage.

---

## Before you start

- **Environment**: Node.js **>= 20**
- **Package manager**: **npm** (the repo ships a `package-lock.json`) — do not mix in another package manager (it changes dependency resolution and the lockfile).
- **Clone and install**:

  ```bash
  git clone https://github.com/SeverusZh/dsh-ollama-usage.git
  cd dsh-ollama-usage
  npm ci
  ```

## Local development

### Common commands

| Command | Purpose |
| --- | --- |
| `npm test` | Tests (`bridge-smoke` → `balance-parse` → `rpc-envelope-alpha4` → `client-contract` → `cordis-lifecycle` → `package-contents` → `isolation`; each script creates its own isolated environment) |

### Layout

- `lib/index.js` — host half (data plane / balance reads)
- `lib/client.js` — client half (UI)
- `test/` — `bridge-smoke.mjs`, `balance-parse.mjs`, `rpc-envelope-alpha4.mjs`, `client-contract.mjs`, `cordis-lifecycle.mjs`, `package-contents.mjs`, `isolation.mjs`, `host-smoke.mjs` and `sandbox.mjs`
- `mcp-github.example.yml` — example configuration

## Testing expectations

Parsing and data-plane changes must ship with tests plus a reproducible input sample.

- Run everything locally before opening a PR, and paste the real output in the description.

## Notes for this repo

- Every test entrypoint (including running `node test/<script>.mjs` directly) must create and validate its own exclusive `HOME` / `DSH_HOME` / XDG / temp directories before loading code under test, clean only its own directory on normal or abnormal exit, and never rewrite the caller's home; network calls must go through a local offline stub that rejects and records unexpected requests.
- For changes to upstream response parsing (balance / usage), include a **real response sample** (redacted) as evidence.

---

## DSH version compatibility

This plugin runs on top of DeepSeek Harness (DSH). **Compatibility is decided by the
peer declarations in `package.json`** — not by promises in documentation.

### How the gate works

At startup DSH inspects the plugin's `peerDependencies`: entries under the
`@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` prefixes are checked with
**`semver.satisfies(..., { includePrerelease: true })`**. If any entry does not
match the running host, DSH **skips the entire plugin** (the log line tells the
operator they may grant an exact-version exemption with `dsh plugin allow-version`).

> Note: `@deepseek-ai/cordis` is **not** part of this check (the prefix does not
> match), so do not use it to express DSH compatibility.

### How to write the range

Use an **open-ended `>=<lowest verified version>`** (currently `>=0.1.7-rc.1`)
rather than `^0.x`:

- `^0.1.7-rc.1` only covers `0.1.x` in semver, so every host minor bump (e.g.
  0.2.0) re-opens the gate;
- `>=0.1.7-rc.1` covers later versions **provided they were actually verified**,
  so the range does not need editing on every host release.

Widening this range is a **public commitment** and must be backed by real testing.

### The `dsh.compatibility.dshReleases` matrix

`dsh.compatibility.dshReleases` in `package.json` declares compatibility
**per version** (marketplaces/registries read it). Rules:

- **List only versions you actually tested**, marked `compatible`;
- Do **not** list untested versions, and never mark them `compatible` — leave
  them out rather than overstate;
- After upgrading the host, run the commands above first, then add the entry.

## Commits and branches

- **Write commit messages in Chinese**, stating what changed and why; one commit, one purpose.
- **Branches**: use `dev-<DSH version>` for migration/development work (e.g.
  `dev-0.2.1.alpha.2`); **releases go through `main`**.
- Do not force-sync `main` and `dev-*` into each other — they carry different
  responsibilities, and one trailing the other is a normal state.

## Release process for maintainers

1. **Verify on the `dev-<DSH version>` branch**, then publish an **npm beta**:
   ```bash
   npm publish --tag beta   # never touches latest
   ```
2. **`latest` follows DSH's rc releases only**:
   - adaptations for DSH's **alpha / next** lines ship as **beta only** and do
     not go to `latest`;
   - once the corresponding DSH release reaches **rc**, publish formally.
   > Rationale: the alpha/next interfaces are still moving; binding `latest` to
   > them would leave ordinary users stuck behind the compatibility gate.
3. A **formal release** (to `latest`) requires: a `package.json` version bump, a
   matching `CHANGELOG.md` section, a git tag, a GitHub Release, and
   `npm publish` (default `latest`).
4. **A beta commit only bumps `package.json` and adds no CHANGELOG section**
   (those are written for formal releases).
   > `release.yml` is triggered only by `v*` tags for formal releases (default `latest`)
   > and rejects prerelease version suffixes. Do not tag an alpha/beta adaptation with `v*`;
   > after verification on the `dev-<DSH version>` branch, publish manually with
   > `npm publish --tag beta` and keep `latest` unchanged.

## Opening a PR

- One PR, one purpose. Keep the scope small.
- Explain the **why** in the description (motive / symptom / root cause); let the
  diff speak for the implementation.
- **Attach reproducible evidence**: which commands you ran and what they actually
  printed. "Tests pass" alone is not evidence.
- PRs that touch `peerDependencies` or the compatibility matrix must include the
  host-version test results.
- CI must be green (where CI exists).

## License

This project is released under the **MIT** license. By contributing you agree to
publish your changes under the same license.

