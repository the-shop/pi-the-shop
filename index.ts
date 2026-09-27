/**
 * the-shop — formerly ttft-tps, now the full counter experience.
 *
 * Features (each individually toggleable via /ts-settings):
 *   tps        Per-message TTFT & TPS metrics. Inline (transcript-only, never
 *              sent to the LLM): after each assistant message, a compact line
 *              like `ttft 412ms · 45.2 tok/s · 312 out`. The rate is the decode
 *              window: first streamed token → last streamed token (message-settle
 *              time after the last token is reported separately as `settle`).
 *              Status line shows averages for the selected model. First message
 *              per session/model is warmup and excluded.
 *   runtime    Total agent run time. Status line segment shows cumulative time
 *              the agent spent working this session (`⏱ 1m 23s`), plus an
 *              inline line after each settled run (`run 8.2s · total 41s`).
 *   timestamps A timestamp line after every single message (user, assistant,
 *              toolResult): `2026-08-24 / 14:03:22.117 · assistant`.
 *
 * Commands:
 *   /ts-stats                  show session stats (tps groups + runtime)
 *   /ts-stats reset            clear stats and re-warmup
 *   /ts-settings         interactive feature toggles (TUI)
 *   /ts-settings status  print current feature state
 *   /ts-settings <feature> <on|off|toggle>
 *
 * Settings persist globally in ~/.pi/agent/the-shop.json.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SETTINGS_FILE = join(homedir(), ".pi", "agent", "the-shop.json");
const TPS_ENTRY_TYPE = "the-shop-tps";
const TS_ENTRY_TYPE = "the-shop-ts";
const RUNTIME_ENTRY_TYPE = "the-shop-runtime";
const STATUS_KEY = "the-shop";
const DELTA_TYPES = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

type FeatureName = "tps" | "runtime" | "timestamps";

interface Settings {
	tps: boolean;
	runtime: boolean;
	timestamps: boolean;
}

const DEFAULT_SETTINGS: Settings = { tps: true, runtime: true, timestamps: true };

const FEATURE_DESCRIPTIONS: Record<FeatureName, string> = {
	tps: "per-message TTFT/tok-per-sec metrics",
	runtime: "total agent run time",
	timestamps: "timestamp after every message",
};

function loadSettings(): Settings {
	try {
		const raw = JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as Partial<Settings>;
		return {
			tps: typeof raw.tps === "boolean" ? raw.tps : DEFAULT_SETTINGS.tps,
			runtime: typeof raw.runtime === "boolean" ? raw.runtime : DEFAULT_SETTINGS.runtime,
			timestamps:
				typeof raw.timestamps === "boolean" ? raw.timestamps : DEFAULT_SETTINGS.timestamps,
		};
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}

function saveSettings(settings: Settings): void {
	try {
		mkdirSync(join(homedir(), ".pi", "agent"), { recursive: true });
		writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
	} catch {
		// persistence is best-effort; in-memory settings still apply
	}
}

interface Sample {
	ttftMs: number;
	tps: number;
	tokens: number;
	reasoning?: number;
	streamMs: number;
	/** time between the last streamed token and the finalized message */
	settleMs?: number;
	model: string;
	provider: string;
	reqProvider: string;
	reqModel: string;
	timestamp: number;
}

interface Live {
	requestStartMs: number;
	messageStartMs: number;
	firstDeltaMs?: number;
	lastDeltaMs?: number;
}

interface TimestampData {
	role: string;
	ts: number;
}

interface RuntimeData {
	runMs: number;
	totalMs: number;
}

function fmtMs(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function fmtTps(tps: number): string {
	return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}

function fmtDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const totalSec = Math.floor(ms / 1000);
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return `${h}h ${m}m ${s}s`;
	if (m > 0) return `${m}m ${s}s`;
	return `${totalSec}s`;
}

function fmtClock(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number, w = 2) => String(n).padStart(w, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function fmtDate(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export default function (pi: ExtensionAPI) {
	let settings: Settings = loadSettings();

	// --- tps state ---
	let live: Live | null = null;
	let pendingSample: Sample | null = null;
	let requestStartMs: number | null = null;
	let warmup = true;
	const samples: Sample[] = [];

	// --- runtime state ---
	let runStartedMs: number | null = null; // active low-level run start
	let settleRunMs = 0; // accumulated across runs since last agent_settled
	let totalRunMs = 0;

	// --- timestamps state ---
	const pendingTimestamps: TimestampData[] = [];

	const flushPendingTimestamps = () => {
		while (pendingTimestamps.length > 0) {
			const data = pendingTimestamps.shift()!;
			try {
				pi.appendEntry(TS_ENTRY_TYPE, data);
			} catch {
				// best-effort decoration; never break the agent loop
			}
		}
	};

	const statsFor = (list: Sample[]) => {
		if (list.length === 0) return null;
		const ttft = list.reduce((a, s) => a + s.ttftMs, 0) / list.length;
		const withTps = list.filter((s) => Number.isFinite(s.tps));
		const tps =
			withTps.length === 0 ? null : withTps.reduce((a, s) => a + s.tps, 0) / withTps.length;
		let best: Sample | null = null;
		for (const s of withTps) {
			if (!best || s.tps > best.tps) best = s;
		}
		return { n: list.length, ttft, tps, best };
	};

	const statsForModel = (ctx: ExtensionContext) => {
		const m = ctx.model;
		if (!m) return statsFor(samples);
		return statsFor(samples.filter((s) => s.reqProvider === m.provider && s.reqModel === m.id));
	};

	const renderStatus = (ctx: ExtensionContext): string => {
		const theme = ctx.ui.theme;
		const parts: string[] = [];

		if (settings.tps) {
			const st = statsForModel(ctx);
			if (!st) {
				parts.push(theme.fg("dim", warmup ? "⚡ttft warming up…" : "⚡ttft —"));
			} else {
				const tpsPart = st.tps === null ? "" : ` · ${fmtTps(st.tps)} tok/s`;
				parts.push(theme.fg("dim", `⚡ttft ${fmtMs(st.ttft)}${tpsPart} · n=${st.n}`));
			}
		}

		if (settings.runtime) {
			const liveMs =
				runStartedMs !== null ? settleRunMs + (Date.now() - runStartedMs) : settleRunMs;
			const seg = `⏱ ${fmtDuration(totalRunMs + liveMs)}`;
			parts.push(theme.fg(runStartedMs !== null ? "accent" : "dim", seg));
		}

		if (parts.length === 0) return "";
		return parts.join(theme.fg("dim", "  |  "));
	};

	const setStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const text = renderStatus(ctx);
		if (text === "") ctx.ui.setStatus(STATUS_KEY, undefined);
		else ctx.ui.setStatus(STATUS_KEY, text);
	};

	// Entries are appended at safe points, not mid-message: pi persists the
	// assistant message into the session only after the message_end handlers
	// run, so appending there would render the line above the message.
	const flushPendingSample = (ctx: ExtensionContext) => {
		if (!pendingSample) return;
		const sample = pendingSample;
		pendingSample = null;
		try {
			pi.appendEntry(TPS_ENTRY_TYPE, sample);
		} catch {
			// metrics are best-effort; never break the agent loop
		}
		setStatus(ctx);
	};

	// --- renderers ---

	pi.registerEntryRenderer<TimestampData>(TS_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const d = entry.data;
		if (!d || typeof d !== "object") return undefined;
		let text = `${theme.fg("muted", `${fmtDate(d.ts)} / ${fmtClock(d.ts)}`)} ${theme.fg("dim", `· ${d.role}`)}`;
		// icon lives in the summary/expanded line only
		if (expanded) text += `\n${theme.fg("dim", `  🕐 ${new Date(d.ts).toISOString()} · ${d.role}`)}`;
		return new Text(text, 0, 0);
	});

	pi.registerEntryRenderer<Sample>(TPS_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const s = entry.data;
		if (!s || typeof s !== "object") return undefined;

		const parts: string[] = [];
		parts.push(`${theme.fg("dim", "ttft")} ${fmtMs(s.ttftMs)}`);
		if (Number.isFinite(s.tps) && s.tps > 0) {
			parts.push(`${fmtTps(s.tps)} ${theme.fg("dim", "tok/s")}`);
		}
		parts.push(`${s.tokens} ${theme.fg("dim", "out")}`);
		let text = parts.join(` ${theme.fg("dim", "·")} `);
		if (expanded) {
			const settle = (s.settleMs ?? 0) > 50 ? ` · settle ${fmtMs(s.settleMs ?? 0)}` : "";
			text += `\n${theme.fg(
				"dim",
				`  ${s.provider}/${s.model} · decode window ${fmtMs(s.streamMs)}${settle}` +
					(s.reasoning ? ` · ${s.reasoning} thinking` : "") +
					` · ${new Date(s.timestamp).toLocaleTimeString()}`,
			)}`;
		}
		return new Text(text, 0, 0);
	});

	pi.registerEntryRenderer<RuntimeData>(RUNTIME_ENTRY_TYPE, (_entry, { expanded }, theme) => {
		const d = _entry.data as RuntimeData | undefined;
		if (!d || typeof d !== "object") return undefined;
		let text = `${theme.fg("dim", "run")} ${fmtDuration(d.runMs)} ${theme.fg("dim", "·")} ${theme.fg("dim", "total")} ${fmtDuration(d.totalMs)}`;
		if (expanded) text += theme.fg("dim", "\n  the-shop: cumulative agent run time for this session");
		return new Text(text, 0, 0);
	});

	// --- lifecycle ---

	pi.on("session_start", (_event, ctx) => {
		live = null;
		pendingSample = null;
		requestStartMs = null;
		warmup = true;
		samples.length = 0;
		pendingTimestamps.length = 0;
		runStartedMs = null;
		settleRunMs = 0;
		totalRunMs = 0;
		settings = loadSettings(); // pick up edits made between sessions
		setStatus(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		// A different endpoint/model is a cold start again.
		warmup = true;
		setStatus(ctx);
	});

	pi.on("before_provider_request", () => {
		requestStartMs = Date.now();
	});

	pi.on("agent_start", () => {
		if (runStartedMs === null) runStartedMs = Date.now();
	});

	pi.on("agent_end", () => {
		if (runStartedMs !== null) {
			settleRunMs += Math.max(0, Date.now() - runStartedMs);
			runStartedMs = null;
		}
		totalRunMs += 0; // total is committed at agent_settled below
	});

	pi.on("message_start", (event, ctx) => {
		// Previous messages are persisted by now — safe to drop queued decorations.
		flushPendingTimestamps();
		flushPendingSample(ctx);
		if (event.message.role !== "assistant") return;
		const now = Date.now();
		live = { requestStartMs: requestStartMs ?? now, messageStartMs: now };
		requestStartMs = null;
	});

	pi.on("message_update", (event, _ctx) => {
		if (!live || !DELTA_TYPES.has(event.assistantMessageEvent.type)) return;
		const now = Date.now();
		if (live.firstDeltaMs === undefined) live.firstDeltaMs = now;
		live.lastDeltaMs = now;
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;

		// timestamp after every single message
		if (settings.timestamps) {
			pendingTimestamps.push({ role: message.role, ts: message.timestamp ?? Date.now() });
		}

		if (message.role !== "assistant") {
			setStatus(ctx);
			return;
		}

		const done = live;
		live = null;
		if (!done || !settings.tps) {
			setStatus(ctx);
			return;
		}
		const isWarmup = warmup;
		warmup = false;

		if (isWarmup || message.stopReason === "error" || message.stopReason === "aborted") {
			setStatus(ctx);
			return;
		}

		const now = Date.now();
		const first = done.firstDeltaMs ?? done.messageStartMs;
		const last = done.lastDeltaMs ?? now;
		const ttftMs = Math.max(0, first - done.requestStartMs);
		const tokens = message.usage?.output ?? 0;
		// The decode window ends when the last token arrived, not when the message
		// was finalized; settle time is reported separately so a slow finish does
		// not deflate the rate.
		const streamMs = Math.max(1, last - first);
		const settleMs = Math.max(0, now - last);
		const tps = tokens > 0 ? tokens / (streamMs / 1000) : Number.NaN;

		const m = ctx.model;
		const sample: Sample = {
			ttftMs,
			tps,
			tokens,
			reasoning: message.usage?.reasoning,
			streamMs,
			settleMs,
			model: message.responseModel ?? message.model,
			provider: message.provider,
			// Key on the requested model: `model` may differ (provider aliasing),
			// and the status line must follow the user's /model selection.
			reqProvider: m?.provider ?? message.provider,
			reqModel: m?.id ?? (message.responseModel ?? message.model),
			timestamp: message.timestamp,
		};

		samples.push(sample);
		pendingSample = sample;
		setStatus(ctx);
	});

	pi.on("turn_end", (_event, ctx) => {
		flushPendingTimestamps();
		flushPendingSample(ctx);
		setStatus(ctx); // refresh live runtime clock once per turn
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (runStartedMs !== null) {
			settleRunMs += Math.max(0, Date.now() - runStartedMs);
			runStartedMs = null;
		}
		if (settings.runtime && settleRunMs > 0) {
			try {
				pi.appendEntry(RUNTIME_ENTRY_TYPE, { runMs: settleRunMs, totalMs: totalRunMs + settleRunMs });
			} catch {
				// best-effort
			}
		}
		totalRunMs += settleRunMs;
		settleRunMs = 0;
		flushPendingTimestamps();
		setStatus(ctx);
	});

	// --- commands ---

	const setFeature = (name: FeatureName, value: boolean) => {
		settings[name] = value;
		saveSettings(settings);
	};

	const describeFeatures = (): string =>
		(["tps", "runtime", "timestamps"] as FeatureName[])
			.map((f) => `${f}: ${settings[f] ? "on" : "off"} (${FEATURE_DESCRIPTIONS[f]})`)
			.join(" · ");

	pi.registerCommand("ts-stats", {
		description: "Show session stats (the-shop). Args: reset",
		handler: async (args, ctx) => {
			if (args.trim().toLowerCase() === "reset") {
				samples.length = 0;
				pendingSample = null;
				warmup = true;
				totalRunMs = 0;
				settleRunMs = 0;
				setStatus(ctx);
				ctx.ui.notify("the-shop: stats reset", "info");
				return;
			}
			const bits: string[] = [];
			if (settings.tps) {
				if (samples.length === 0) {
					bits.push("⚡ no samples yet (first message per session/model is warmup)");
				} else {
					const groups = new Map<string, Sample[]>();
					for (const s of samples) {
						const key = `${s.reqProvider}/${s.reqModel}`;
						const list = groups.get(key);
						if (list) list.push(s);
						else groups.set(key, [s]);
					}
					for (const [key, list] of groups.entries()) {
						const st = statsFor(list)!;
						bits.push(
							`⚡ ${key}: n=${st.n} · ${fmtMs(st.ttft)} · ${
								st.tps === null ? "—" : `${fmtTps(st.tps)} tok/s`
							}${st.best ? ` · best ${fmtTps(st.best.tps)} tok/s` : ""}`,
						);
					}
				}
			} else {
				bits.push("⚡ tps off (/ts-settings tps on)");
			}
			if (settings.runtime) {
				bits.push(`⏱ total agent run time ${fmtDuration(totalRunMs)}`);
			} else {
				bits.push("⏱ runtime off (/ts-settings runtime on)");
			}
			ctx.ui.notify(`${bits.join(" | ")}`, "info");
		},
	});

	pi.registerCommand("ts-settings", {
		description:
			"ts-shop features: /ts-settings [<tps|runtime|timestamps> <on|off|toggle>|status]",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const items: AutocompleteItem[] = [
				{ value: "status", label: "status", description: "Show current feature state" },
				{ value: "tps ", label: "tps", description: FEATURE_DESCRIPTIONS.tps },
				{ value: "runtime ", label: "runtime", description: FEATURE_DESCRIPTIONS.runtime },
				{
					value: "timestamps ",
					label: "timestamps",
					description: FEATURE_DESCRIPTIONS.timestamps,
				},
			];
			const filtered = items.filter((i) => i.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			// Interactive toggler when invoked bare in the TUI.
			if (arg === "") {
				if (ctx.mode === "tui") {
					for (;;) {
						const options = (["tps", "runtime", "timestamps"] as FeatureName[]).map((f) => ({
							name: f,
							label: `${settings[f] ? "[on]" : "[off]"} ${f} — ${FEATURE_DESCRIPTIONS[f]}`,
						}));
						const picked = await ctx.ui.select("the-shop settings (Esc to finish)", [
							...options.map((o) => o.label),
							"done",
						]);
						if (!picked || picked === "done") break;
						const f = options.find((o) => o.label === picked)?.name;
						if (f) {
							setFeature(f, !settings[f]);
							setStatus(ctx);
						}
					}
					ctx.ui.notify(`the-shop: ${describeFeatures()}`, "info");
				} else {
					ctx.ui.notify(`the-shop: ${describeFeatures()}`, "info");
				}
				setStatus(ctx);
				return;
			}

			if (arg === "status") {
				ctx.ui.notify(`the-shop: ${describeFeatures()}`, "info");
				return;
			}

			const [featureArg, valueArg] = arg.split(/\s+/);
			const feature = featureArg as FeatureName;
			if (!(feature in FEATURE_DESCRIPTIONS)) {
				ctx.ui.notify(
					`the-shop: unknown '${featureArg}' — features: ${Object.keys(FEATURE_DESCRIPTIONS).join(", ")}`,
					"error",
				);
				return;
			}

			let next: boolean;
			if (valueArg === "on" || valueArg === "enable") next = true;
			else if (valueArg === "off" || valueArg === "disable") next = false;
			else if (valueArg === "toggle" || valueArg === "") next = !settings[feature];
			else {
				ctx.ui.notify(`the-shop: invalid '${valueArg}' — use on | off | toggle`, "error");
				return;
			}

			setFeature(feature, next);
			setStatus(ctx);
			ctx.ui.notify(
				`the-shop: ${feature} turned ${next ? "on" : "off"} · ${describeFeatures()}`,
				"info",
			);
		},
	});
}
