import assert from "node:assert/strict";
import test from "node:test";
import { bounceDetail, explainFailedDelivery } from "./delivery-failure.ts";

test("a bounce report is read as the one plain kind of bounce it describes", () => {
	assert.equal(bounceDetail({ bounceType: "Permanent", bounceSubType: "General", statuses: ["5.1.2"], diagnostics: ["smtp; 550 5.1.2 Host or domain name not found"] }), "domain_not_found");
	assert.equal(bounceDetail({ bounceType: "Permanent", bounceSubType: "General", diagnostics: ["Host or domain name not found. Name service error"] }), "domain_not_found");
	assert.equal(bounceDetail({ bounceType: "Permanent", bounceSubType: "NoEmail" }), "mailbox_not_found");
	assert.equal(bounceDetail({ bounceType: "Permanent", statuses: ["5.1.1"], diagnostics: ["550 5.1.1 User unknown"] }), "mailbox_not_found");
	assert.equal(bounceDetail({ bounceType: "Transient", bounceSubType: "MailboxFull", statuses: ["4.2.2"] }), "mailbox_full");
	assert.equal(bounceDetail({ bounceType: "Permanent", bounceSubType: "Suppressed" }), "suppressed");
	assert.equal(bounceDetail({ bounceType: "Permanent", bounceSubType: "General", statuses: ["5.7.1"], diagnostics: ["550 5.7.1 Message rejected by policy"] }), "refused");
	assert.equal(bounceDetail({}), "refused");
});

test("a domain that does not exist and a server that refused read differently", () => {
	const domain = explainFailedDelivery({ status: "bounced", lastErrorCode: "ses_bounce", lastErrorMessage: "domain_not_found" });
	const refused = explainFailedDelivery({ status: "bounced", lastErrorCode: "ses_bounce", lastErrorMessage: "refused" });
	assert.equal(domain.reason, "The domain after the @ doesn't exist.");
	assert.equal(refused.reason, "Their mail server refused the message.");
	assert.equal(domain.fix, "edit");
	// An older bounce recorded before the report was read still gets a plain reason.
	assert.equal(explainFailedDelivery({ status: "bounced", lastErrorMessage: null }).reason, refused.reason);
});

test("a send that failed before it left never shows the provider's code", () => {
	for (const delivery of [
		{ status: "failed", lastErrorCode: "ses_http_403", lastErrorMessage: "ses_http_403" },
		{ status: "failed", lastErrorCode: "throttled" },
		{ status: "unknown", lastErrorCode: "something_new" },
	]) {
		const { reason, action } = explainFailedDelivery(delivery);
		assert.doesNotMatch(`${reason} ${action}`, /ses_|http|_/, JSON.stringify(delivery));
	}
	assert.equal(explainFailedDelivery({ status: "failed", lastErrorCode: "ses_http_403" }, false).fix, "edit");
	assert.equal(explainFailedDelivery({ status: "failed", lastErrorCode: "ses_http_403" }).fix, "resend");
});
