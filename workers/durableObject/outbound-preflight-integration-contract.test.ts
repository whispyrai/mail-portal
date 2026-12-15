import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
	classMethodText,
	parseTypescriptSource,
	mailboxDOSource,
} from "../testing/typescript-source.ts";

test("outbound preflight finishes before an immediately dispatched provider attempt", async () => {
	const source = mailboxDOSource();
	const method = classMethodText(
		parseTypescriptSource(source, "index.ts"),
		"dispatchNextOutbound",
	);
	const authorization = method.indexOf(
		"await this._outboundActorStillAuthorized",
	);
	const attachments = method.indexOf("await this._loadOutboundAttachments");
	const preparation = method.indexOf("await prepareSesSend");
	const begin = method.indexOf("service.beginProviderAttempt");
	const beginEnd = method.indexOf(");", begin) + 2;
	const dispatch = method.indexOf(
		"const observed = await dispatchPreparedSesSend(preparation.prepared);",
	);

	assert.ok(authorization >= 0);
	assert.ok(attachments > authorization);
	assert.ok(preparation > attachments);
	assert.ok(begin > preparation);
	assert.ok(beginEnd > begin);
	assert.ok(dispatch > beginEnd);
	assert.equal(method.slice(beginEnd, dispatch).trim(), "");
	assert.doesNotMatch(
		method.slice(begin, dispatch),
		/await|console\.|_recordActivity|#scheduleAlarm/,
	);
	assert.doesNotMatch(method, /message:\s*observed\.detail/);
});

test("the isolated outbound lane runs first and owns its final rearm", async () => {
	const source = mailboxDOSource();
	const parsed = parseTypescriptSource(source, "index.ts");
	const alarm = classMethodText(parsed, "alarm");
	const outbound = alarm.indexOf("runOutboundAlarmLane(");
	const importPromotion = alarm.indexOf("this._processImportPromotionIntents(");
	assert.ok(outbound >= 0);
	assert.ok(importPromotion > outbound);
	assert.equal(alarm.match(/_processOutboundAlarm/g)?.length, 1);

	const processOutbound = classMethodText(parsed, "processOutboundAlarm");
	const dispatchOutbound = classMethodText(parsed, "dispatchNextOutbound");
	assert.match(processOutbound, /_dispatchNextOutbound\(service\)/);
	assert.doesNotMatch(processOutbound + dispatchOutbound, /_ensureOutboundAlarm/);
	assert.match(
		dispatchOutbound,
		/_scheduleAlarmAt\(Date\.parse\(preflight\.delivery\.leaseExpiresAt!\)\)/,
	);
});
