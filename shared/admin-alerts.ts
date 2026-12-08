export const ADMIN_ALERT_KINDS = ["inbound_stuck", "inbound_failed", "alarm_lane", "ai_budget"] as const;
export type AdminAlertKind = (typeof ADMIN_ALERT_KINDS)[number];

/** Something an admin has to act on. One open alert per kind and key; repeats raise `occurrences`. */
export interface AdminAlert {
	id: string;
	kind: AdminAlertKind;
	title: string;
	key: string;
	detail: string;
	occurrences: number;
	status: "open" | "resolved";
	firstSeenAt: string;
	lastSeenAt: string;
	resolvedAt: string | null;
	resolvedBy: string | null;
}
