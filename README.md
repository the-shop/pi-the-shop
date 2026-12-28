# pi-the-shop

Performance counters for the [pi coding agent](https://pi.dev) — formerly `ttft-tps`, now the full counter experience.

![the-shop in action](./screenshot.png)

Part of [The Shop open-source workspace](https://github.com/the-shop/ts-open-source),
pinned as the `pi-the-shop` submodule. The package is maintained in
[the-shop/pi-the-shop](https://github.com/the-shop/pi-the-shop).

## Features

Each feature is individually toggleable via `/ts-settings`:

| Feature | What you get |
|---|---|
| **tps** | Per-message latency metrics. After each assistant message, a compact inline line: `ttft 412ms · 45.2 tok/s · 312 out`. The status line shows running averages (TTFT + tok/s, sample count) for the currently selected model. First message per session/model is treated as cold-start warmup and excluded from averages. Errored/aborted streams are skipped. |
| **runtime** | Total agent run time. A `⏱` segment in the status line ticks live while the agent works and shows cumulative working time for the session; after each settled run an inline line shows `run 8.2s · total 41s`. |
| **timestamps** | A timestamp line after every single message (user, assistant, tool results): `2026-08-24 / 14:03:22.117 · assistant`. |

All decorations are transcript-only custom entries — they are never sent to the LLM and don't touch your context.

## Install

```bash
pi install npm:pi-the-shop
```

Or try it without installing:

```bash
pi -e npm:pi-the-shop
```

## Usage

```
/ts-stats                  show session stats (per-model tps groups + total runtime)
/ts-stats reset            clear stats and re-warmup
/ts-settings               interactive feature toggles (TUI)
/ts-settings status        print current feature state
/ts-settings <feature> <on|off|toggle>
                           feature: tps | runtime | timestamps
```

Examples:

```bash
/ts-settings timestamps off     # stop the per-message timestamp lines
/ts-settings runtime toggle     # flip the runtime counter on/off
```

Settings persist globally in `<agent-config-dir>/the-shop.json`.

## How it's measured

- **TTFT** — outgoing provider request → first streamed token delta.
- **TPS** — final output tokens ÷ decode window (first streamed token → last streamed token). Time spent finalizing the message after the last token is reported separately as `settle` in the expanded line, so a slow finish can't deflate the rate.
- **Runtime** — wall-clock time accumulated across low-level agent runs, committed when the agent settles.

## Status line

While pi is idle:

```
⚡ttft 6.76s · 42.1 tok/s · n=2  |  ⏱ 43s
```

The `⏱` segment turns accent-colored while the agent is running.

## License

[MIT + No Capture License (MITNC-1.1)](LICENSE) ([the-shop/mitnc](https://github.com/the-shop/mitnc)).
