/** Where one delivery to the provider stands. The worker's state machine and the app's labels read this one list. */
export const OUTBOUND_DELIVERY_STATUSES = [
	"queued",
	"sending",
	"retrying",
	"sent",
	"bounced",
	"failed",
	"unknown",
	"cancelled",
] as const;

export type OutboundDeliveryStatus = (typeof OUTBOUND_DELIVERY_STATUSES)[number];
