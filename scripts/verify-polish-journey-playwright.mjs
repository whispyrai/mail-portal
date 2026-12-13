// Throwaway verification harness for the polish/comprehensive-pass live journey.
// Modeled on scripts/verify-email-body-playwright.mjs: same isolated D1 state,
// same local Wiser runtime, same bootstrap login, same script-logs artifacts.
// Read-only with respect to product code; it observes and screenshots only.

import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { root, artifactDirectory, runStamp, logFilePath, resultsPath, wranglerLogPath, configPath, findings, progress, detail, record, formatFailure, localEnvironment, freePort, runSetupCommand, waitForServer, stopServer, authenticate } from "./polish-journey/harness.mjs";
import { installFixture } from "./polish-journey/fixture.mjs";
import { observe } from "./polish-journey/page.mjs";
import { verifyList, verifyThreadOrder } from "./polish-journey/list-and-thread.mjs";
import { verifyInlineReply, verifyQuotedBlocks, verifyInlineReplySendAttempt } from "./polish-journey/reply.mjs";
import { verifySendFeedback, verifyUndo } from "./polish-journey/send.mjs";
import { verifyImages } from "./polish-journey/images.mjs";
import { verifyRowActivation, verifyKeyboard, verifyDialogShortcutGuard, verifyMenuCrashes, verifyAccountMenu } from "./polish-journey/keyboard.mjs";

async function verifyPwaHead(baseUrl) {
	const item = "08-pwa-head";
	try {
		const response = await fetch(`${baseUrl}/login`);
		const html = await response.text();
		writeFileSync(join(artifactDirectory, `polish-journey-${runStamp}-login.html`), html);
		const checks = {
			manifestLink: /<link[^>]+rel=["']manifest["'][^>]*>/i.exec(html)?.[0] ?? null,
			appleCapable: /<meta[^>]+name=["']apple-mobile-web-app-capable["'][^>]*>/i.exec(html)?.[0] ?? null,
			appleStatusBar: /<meta[^>]+name=["']apple-mobile-web-app-status-bar-style["'][^>]*>/i.exec(html)?.[0] ?? null,
			appleTitle: /<meta[^>]+name=["']apple-mobile-web-app-title["'][^>]*>/i.exec(html)?.[0] ?? null,
			mobileWebAppCapable: /<meta[^>]+name=["']mobile-web-app-capable["'][^>]*>/i.exec(html)?.[0] ?? null,
			themeColor: /<meta[^>]+name=["']theme-color["'][^>]*>/i.exec(html)?.[0] ?? null,
			appleTouchIcon: /<link[^>]+rel=["']apple-touch-icon["'][^>]*>/i.exec(html)?.[0] ?? null,
		};
		detail(`login head checks ${JSON.stringify(checks, null, 1)}`);
		const missing = Object.entries(checks)
			.filter(([key, value]) => value === null && ["manifestLink", "mobileWebAppCapable"].includes(key))
			.map(([key]) => key);
		const optionalMissing = Object.entries(checks)
			.filter(([, value]) => value === null)
			.map(([key]) => key);
		// The legacy apple-mobile-web-app-capable tag routes iOS installs down the
		// pre-manifest web-clip path whose push identity is empty (webpushd answers
		// "denied" without prompting), so its PRESENCE is the failure.
		const problems = [...missing.map((key) => `missing required head tag: ${key}`)];
		if (checks.appleCapable !== null) {
			problems.push(`legacy web-clip tag present: ${checks.appleCapable}`);
		}
		record(item, "server", problems.length === 0 ? "PASS" : "FAIL",
			problems.length === 0
				? `server-rendered /login carries ${checks.manifestLink} and ${checks.mobileWebAppCapable} with no legacy apple-mobile-web-app-capable tag; absent: ${optionalMissing.length ? optionalMissing.join(", ") : "none"}`
				: problems.join(" | "),
			[]);
		return checks;
	} catch (error) {
		record(item, "server", "FAIL", `threw: ${formatFailure(error)}`, []);
		return null;
	}
}

// ---------------------------------------------------------------------------

async function runViewport({ browser, baseUrl, storageState, name, viewport }) {
	progress(`--- ${name} ${viewport.width}x${viewport.height} ---`);
	const onlyArg = process.argv.find((arg) => arg.startsWith("--only="));
	const only = onlyArg ? new Set(onlyArg.slice("--only=".length).split(",")) : null;
	const scenarios = [
		["list", verifyList], ["thread", verifyThreadOrder], ["reply", verifyInlineReply],
		["quoted", verifyQuotedBlocks], ["images", verifyImages], ["keyboard", verifyKeyboard],
		["rowactivation", verifyRowActivation], ["replysend", verifyInlineReplySendAttempt],
		["undo", verifyUndo], ["send", verifySendFeedback], ["dialogguard", verifyDialogShortcutGuard],
		["menus", verifyMenuCrashes], ["accountmenu", verifyAccountMenu],
	];
	for (const [key, verify] of scenarios) {
		if (only && !only.has(key)) continue;
		const context = await browser.newContext({ storageState, viewport });
		const page = await context.newPage();
		page.setDefaultTimeout(20_000);
		observe(page, `${name} ${key}`);
		const counters = { hero: 0, tracker: 0, mixed: 0, picture: 0, ineligible: 0, direct: 0 };
		try {
			await installFixture(page, counters);
			await verify(page, baseUrl, name, counters);
		} finally {
			await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
			await context.close();
		}
	}
}

async function main() {
	progress(`Polish journey verification started. Log: ${logFilePath}`);
	let stateDirectory;
	let serverProcess;
	let browser;
	try {
		stateDirectory = mkdtempSync(join(tmpdir(), "mail-portal-polish-journey-"));
		const port = Number(process.env.VERIFY_PORT) || (await freePort());
		const baseUrl = `http://127.0.0.1:${port}`;
		progress("[1/5] Preparing an isolated local database");
		await runSetupCommand(
			["wrangler", "d1", "migrations", "apply", "DB", "--local", "--config", configPath, "--persist-to", stateDirectory],
			localEnvironment({ CI: "1", WRANGLER_LOG_PATH: wranglerLogPath }),
		);
		progress("[2/5] Starting an isolated Wiser runtime");
		serverProcess = spawn(
			"npm",
			["exec", "--", "react-router", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{
				cwd: root,
				env: localEnvironment({
					MAIL_PORTAL_PLAYWRIGHT_STATE: stateDirectory,
					MAIL_PORTAL_PLAYWRIGHT_CONFIG: configPath,
					WRANGLER_LOG_PATH: wranglerLogPath,
				}),
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			},
		);
		serverProcess.stdout.on("data", (c) => detail(`server stdout ${c}`));
		serverProcess.stderr.on("data", (c) => detail(`server stderr ${c}`));
		await waitForServer(baseUrl, serverProcess);
		progress(`[3/5] Server ready at ${baseUrl}`);
		await verifyPwaHead(baseUrl);
		browser = await chromium.launch({ headless: true, timeout: 30_000 });
		const storageState = await authenticate(browser, baseUrl);
		if (!process.argv.includes("--desktop-only")) {
			progress("[4/5] Mobile journey");
			await runViewport({ browser, baseUrl, storageState, name: "mobile", viewport: { width: 390, height: 844 } });
		}
		if (!process.argv.includes("--mobile-only")) {
			progress("[5/5] Desktop journey");
			await runViewport({ browser, baseUrl, storageState, name: "desktop", viewport: { width: 1440, height: 900 } });
		}
	} finally {
		await browser?.close().catch(() => {});
		await stopServer(serverProcess);
		if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
		writeFileSync(resultsPath, JSON.stringify(findings, null, 2));
		progress(`Results written to ${resultsPath}`);
		const failed = findings.filter((f) => f.status === "FAIL");
		progress(`SUMMARY ${findings.length} checks, ${failed.length} FAIL`);
		for (const finding of findings) progress(`  ${finding.status} ${finding.item} @${finding.viewport}`);
		if (failed.length > 0) process.exitCode = 1;
	}
}

main().catch((error) => {
	detail(formatFailure(error));
	console.error(`HARNESS ERROR: ${formatFailure(error)}`);
	process.exitCode = 1;
});
