// The alert feed G8 waits for. When it answers, this gate must grow the three provocations below.
const ALERT_FEED = "/api/v1/admin/alerts";

export default {
	title: "Failure reaches a person",
	threshold: "a stuck inbound message, a DLQ backlog and AI budget at the alert threshold each reach an admin in the app or by push",
	async run(ctx) {
		const app = await ctx.app();
		const response = await fetch(`${app.baseUrl}${ALERT_FEED}`, { headers: { cookie: app.cookie } });
		if (!response.ok || !response.headers.get("content-type")?.includes("json")) {
			return {
				status: "not-measured",
				value: null,
				detail: `No admin alert surface: GET ${ALERT_FEED} answers ${response.status} ${response.headers.get("content-type")}, not a JSON feed. The AI budget threshold only sets ai_usage_months.alert_emitted_at and writes a console.warn (workers/lib/agent-context.ts); a console line does not count. Waits for an admin alert feed (or admin push) fed by stuck inbound, DLQ backlog and the AI budget threshold; then this gate stalls an inbound item, fills the DLQ and sets spend at the threshold, and expects 3 alerts.`,
			};
		}
		const alerts = await response.json();
		return { status: "not-measured", value: null, detail: `${ALERT_FEED} now answers (${JSON.stringify(alerts).slice(0, 200)}); write the three provocations into this gate.` };
	},
};
