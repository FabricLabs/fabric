# The `fabric` binary
## What it is
The **`fabric`** command is the CLI: the Node.js harness for the Fabric reference client. The CLI is interactive (`fabric setup`). The TUI is the terminal interface, and it includes the UI (the setup screen and the shell). Only `fabric run` streams; a pipe into any other command is not a script filter.

1. **Runtime** — system `node` when installed via `npm i -g` / `npm link`, or an **embedded Node-compatible runtime** when built with **`npm run make:binary`** ([pkg](https://github.com/vercel/pkg)).
2. **Harness** — `scripts/fabric.js` (Commander): subcommands (`setup`, `start`, `chat`, `run`, …). First run requires `fabric setup` before the shell (no wallet is created automatically). In a TTY, `fabric setup` opens a **lightweight TUI** (public config, backup / restore / generate, unlock / lock / idle timeout) — not the full chat shell. New wallets are password-sealed JSON (`--password` / `FABRIC_PASSWORD`). One-shot flags: `--no-tui`, `--json`, `--backup [FILE]`, `--restore <FILE>`, `--unlock`, `--lock`, `--timeout <MINUTES>`, `--force`. `fabric run <file.script>` is the streaming command: it reads stdin, runs the ARC definition, and prints the human-readable Fabric Message log. It does not load a wallet.
3. **Default TUI** — with a wallet configured, bare `fabric` defaults to **`shell`** / **`chat`** (Blessed TUI via `contracts/shell.js` → `types/cli.js`). Document exchange: `/import`, `/publish`, `/inventory`, `/offers`, `/buy`, `/confirm`, `/request`, `/pending`, `/approve`, `/deny`, `/relayfees`, `/send` (see [`L1_DOCUMENT_EXCHANGE.md`](L1_DOCUMENT_EXCHANGE.md)).

The separate **C ncurses** program in `src/cli.c` is **not** this binary; it is a native TUI example / alternate frontend.

## Optional native acceleration
The N-API addon (`fabric.node`) is **optional**. The harness does not require it to start the TUI.

A **narrow** JavaScript API wraps only whitelisted exports:

| Method | Role |
|--------|------|
| `doubleSha256` | Bitcoin-style double-SHA256 for message body hash (same as wire/C) |

Implementation: `functions/fabricNativeAccel.js`.
`Hash256.doubleDigest()` uses that helper (native if loadable, else @noble/hashes).

To load a specific `.node` file (e.g. next to a pkg binary):

```bash
export FABRIC_ADDON_PATH=/path/to/fabric.node
```

Debug probe (stderr):

```bash
FABRIC_DEBUG_NATIVE=1 fabric chat
```

**pkg note:** the compiled `fabric` executable does **not** embed `fabric.node`. Ship the addon beside the binary and set `FABRIC_ADDON_PATH`, or rely on pure-JS crypto.

## Build the standalone executable

```bash
npm ci
npm run make:binary
# output: assets/binaries/fabric (per pkg targets in package.json)
```

Targets are pinned in `package.json` under `"pkg"."@targets"`. Align them with the Node major you support when you bump `engines.node`.

## See also
- [BUILD.md](../BUILD.md) — compiling `fabric.node`
- [C-JS-PARITY.md](./C-JS-PARITY.md) — wire hash = double-SHA256
