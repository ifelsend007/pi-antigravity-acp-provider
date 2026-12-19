const UNIT_MS: Record<string, number> = { day: 86_400_000, hour: 3_600_000, minute: 60_000, second: 1_000 };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// agy replies with this fixed notice, without usage, when the account's quota is exhausted.
const NOTICE = new RegExp(
	"(?:^|\\n)Usage Limit Reached\\n\\nYou have reached your current quota for this period\\." +
		"(?: Your limit will reset (?:in ((?:\\d+ (?:day|hour|minute|second)s?(?:, )?)+)" +
		`|on (${MONTHS.join("|")}) (\\d{1,2}), (\\d{4}) (\\d{2}):(\\d{2}) UTC)\\.)?$`,
	"u",
);

const QUOTA_DURATION = /\bresets?\s+(?:in|after)\s+((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\b/iu;
const GO_DURATION = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+$/u;

export function quotaExhaustion(text: string, now = Date.now()): { resetAt?: string } | undefined {
	const match = NOTICE.exec(text.trim());
	if (match) {
		const [, relative, month, day, year, hours, minutes] = match;
		if (relative) return { resetAt: new Date(now + parseEnglishDuration(relative)).toISOString() };
		if (month) return { resetAt: new Date(Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), Number(hours), Number(minutes))).toISOString() };
		return {};
	}
	const entries = embeddedQuotaEntries(text);
	if (entries.length === 0) return undefined;
	for (const entry of entries) {
		const timestamp = entry.quotaResetTimeStamp;
		if (typeof timestamp !== "string") continue;
		const parsed = Date.parse(timestamp);
		if (Number.isFinite(parsed)) return { resetAt: new Date(parsed).toISOString() };
	}
	for (const key of ["quotaResetDelay", "retryDelay"] as const) {
		for (const entry of entries) {
			const value = entry[key];
			const ms = typeof value === "string" ? parseGoDuration(value) : undefined;
			if (ms !== undefined) return { resetAt: new Date(now + ms).toISOString() };
		}
	}
	const duration = QUOTA_DURATION.exec(text)?.[1];
	const ms = duration ? parseGoDuration(duration) : undefined;
	return ms === undefined ? {} : { resetAt: new Date(now + ms).toISOString() };
}

// agy replies with this fixed notice, as ordinary text, when the input exceeds the model's context.
const OVERFLOW = /^The input token count exceeds the maximum number of tokens allowed \(\d+\)(?:; input token count: \d+)?\.?$/u;

/** The overflow notice reworded for Pi, whose overflow check matches "input token count ... exceeds the maximum". */
export function contextOverflow(text: string): string | undefined {
	const notice = text.trim();
	return OVERFLOW.test(notice) ? `Antigravity context overflow: ${notice}` : undefined;
}

function embeddedQuotaEntries(text: string): Array<Record<string, unknown>> {
	const entries: Array<Record<string, unknown>> = [];
	const seen = new Set<object>();
	for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
		const end = matchingBrace(text, start);
		if (end === -1) continue;
		try {
			collectQuotaEntries(JSON.parse(text.slice(start, end + 1)), entries, seen);
		} catch {
			// Plain prose around a JSON quota payload is not itself JSON.
		}
	}
	return entries;
}

function matchingBrace(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index++) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return index;
	}
	return -1;
}

function collectQuotaEntries(value: unknown, entries: Array<Record<string, unknown>>, seen: Set<object>): void {
	if (!value || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) collectQuotaEntries(item, entries, seen);
		return;
	}
	const record = value as Record<string, unknown>;
	if (record.reason === "QUOTA_EXHAUSTED") {
		const metadata = record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
			? record.metadata as Record<string, unknown>
			: {};
		entries.push({ ...metadata, ...record });
	}
	for (const item of Object.values(record)) collectQuotaEntries(item, entries, seen);
}

function parseEnglishDuration(text: string): number {
	return [...text.matchAll(/(\d+) (day|hour|minute|second)/gu)]
		.reduce((total, [, count, unit]) => total + Number(count) * UNIT_MS[unit!]!, 0);
}

function parseGoDuration(text: string): number | undefined {
	if (!GO_DURATION.test(text)) return undefined;
	let total = 0;
	for (const [, count, unit] of text.matchAll(/(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/gu)) {
		total += Number(count) * DURATION_MS[unit!]!;
	}
	return total;
}

/** agy retries a model-path 429 forever, logging only to stderr: no update and no reply.
 * Tolerate this many retries per inference before failing the prompt. */
export const RESOURCE_EXHAUSTED_MAX_RETRIES = 2;
/** Total retry delay agy may announce per inference before failing. */
export const RESOURCE_EXHAUSTED_GRACE_MS = 15_000;
/** After a retry, agy logs nothing more if the call succeeds, so silence alone cannot tell recovery from a hang.
 * Each retry therefore allows its announced delay plus this margin for the model to start streaming. */
export const RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS = 30_000;
/** Delay assumed for a retry whose announced delay cannot be parsed. */
export const RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS = 10_000;
const API_ERROR = /\bError \d{3}, Message: /u;
const EXHAUSTED = /\bError 429, Message: .*, Status: RESOURCE_EXHAUSTED\b/u;
// The delay is Go's time.Duration.String(), e.g. "4s", "7.262817364s", "1m2.5s"; it stays optional so a
// format change still counts the retry.
const RETRY = /\bEncountered retryable api error\. retrying in\b(?: ((?:\d+(?:\.\d+)?(?:h|ms|m|s|us|µs|ns))+))?/u;
const DURATION_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1, us: 1e-3, "µs": 1e-3, "μs": 1e-3, ns: 1e-6 };

/** Counts 429 RESOURCE_EXHAUSTED retries from agy's stderr; only a retry that follows the
 * exact 429 error counts, so prompt text, model names and other retryable errors do not. */
export class ResourceExhaustionTracker {
	private exhausted = false;
	private retries = 0;
	private nextDelayMs: number | undefined;
	private waitedMs = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private done = false;

	constructor(private readonly onExhausted: (message: string) => void) {}

	noteStderrLine(line: string): void {
		if (this.done) return;
		// Each retry follows its own error line; another API error supersedes a 429.
		if (API_ERROR.test(line)) this.exhausted = EXHAUSTED.test(line);
		const retry = RETRY.exec(line);
		if (!retry || !this.exhausted) return;
		this.exhausted = false;
		this.retries += 1;
		this.nextDelayMs = undefined;
		if (retry[1]) {
			this.nextDelayMs = 0;
			for (const [, count, unit] of retry[1].matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s|us|µs|ns)/gu)) {
				this.nextDelayMs += Number(count) * DURATION_MS[unit!]!;
			}
		}
		const delayMs = this.nextDelayMs ?? RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS;
		this.waitedMs += delayMs;
		if (this.retries > RESOURCE_EXHAUSTED_MAX_RETRIES || this.waitedMs > RESOURCE_EXHAUSTED_GRACE_MS) {
			this.fire();
			return;
		}
		this.clearTimer();
		this.timer = setTimeout(() => this.fire(), delayMs + RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS);
		this.timer.unref?.();
	}

	/** The model answered: earlier retries recovered. */
	noteProgress(): void {
		if (this.done) return;
		this.exhausted = false;
		this.retries = 0;
		this.waitedMs = 0;
		this.clearTimer();
	}

	dispose(): void {
		this.done = true;
		this.clearTimer();
	}

	private fire(): void {
		this.dispose();
		const times = this.retries === 1 ? "time" : "times";
		const next = this.nextDelayMs === undefined ? "next retry delay unknown"
			: `next retry in ${Number((this.nextDelayMs / 1_000).toFixed(2))}s`;
		// "quota exceeded" makes Pi's isRetryableAssistantError return false despite "429" and "rate limit".
		this.onExhausted(
			"Antigravity quota exceeded: the model path refused requests with HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); " +
				`agy retried ${this.retries} ${times}, ${next}, without a reply. ` +
				"Retry later or switch to another provider.",
		);
	}

	private clearTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}
