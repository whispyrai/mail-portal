import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";
import { root, logDirectory, runStamp, logFilePath, playwrightConfigPath, progress, detail, formatFailure, localEnvironment, freePort, waitForServer, runSetupCommand, within, stopServer, authenticate } from "./attachment-retry/runtime.mjs";
import { productFindings, verifyCompose, verifyComposeTerminalLock, verifyBulk, verifyBulkInFlightRemoval, verifyOutboundDeliveryActions } from "./attachment-retry/scenarios.mjs";

let interruptedSignal;

mkdirSync(logDirectory, { recursive: true });

async function verifyViewport({ browser, baseUrl, storageState, name, viewport }) {
	const context = await browser.newContext({ viewport, storageState });
	// Each check opens its own page; a composer left open by the previous check would otherwise come back as the
	// "Your unsent message is here" offer (G4 local copy) and sit over the phone's Send button.
	await context.addInitScript(() => localStorage.removeItem("mail-portal.compose-recovery"));
	try {
		await verifyOutboundDeliveryActions({ context, baseUrl, name, viewport });
		await verifyCompose({ context, baseUrl, name, viewport });
		await verifyComposeTerminalLock({ context, baseUrl, name, mode: "send" });
		await verifyComposeTerminalLock({ context, baseUrl, name, mode: "save-and-close" });
		await verifyBulk({ context, baseUrl, name });
		await verifyBulkInFlightRemoval({ context, baseUrl, name });
	} finally {
		await context.close();
	}
}


async function main() {
	progress("Attachment retry Playwright verification starting");
	progress(`Detailed log: ${logFilePath}`);
	detail(`verification process pid ${process.pid}`);
	let stateDirectory;
	let browser;
	let serverProcess;
	let setupProcess;
	let cleanupInFlight;
	let signalCleanupInFlight;
	let signalCleanupKeepAlive;
	let acquisitionInFlight;
	const unhandledRejections = [];
	const handleUnhandledRejection = (reason) => {
		if (interruptedSignal) {
			detail(`ignored interrupted route rejection: ${reason instanceof Error ? reason.stack : reason}`);
			return;
		}
		unhandledRejections.push(reason);
		detail(`unhandled verification rejection: ${reason instanceof Error ? reason.stack : reason}`);
	};

	const throwIfInterrupted = () => {
		if (interruptedSignal) {
			throw new Error(`Playwright verification interrupted by ${interruptedSignal}`);
		}
	};
	const cleanup = () => {
		if (cleanupInFlight) return cleanupInFlight;
		cleanupInFlight = (async () => {
			const browserToClose = browser;
			const serverToStop = serverProcess;
			const setupToStop = setupProcess;
			const [browserResult, serverResult, setupResult] = await Promise.allSettled([
				browserToClose
					? within(5_000, "Chromium close", browserToClose.close())
					: Promise.resolve(),
				serverToStop ? stopServer(serverToStop) : Promise.resolve(),
				setupToStop ? stopServer(setupToStop) : Promise.resolve(),
			]);
			const failures = [browserResult, serverResult, setupResult]
				.filter((result) => result.status === "rejected")
				.map((result) => result.reason);
			if (browserResult.status === "fulfilled" && browser === browserToClose) browser = undefined;
			if (serverResult.status === "fulfilled" && serverProcess === serverToStop) serverProcess = undefined;
			if (setupResult.status === "fulfilled" && setupProcess === setupToStop) setupProcess = undefined;
			if (stateDirectory && !browser && !serverProcess && !setupProcess) {
				try {
					await rm(stateDirectory, { recursive: true, force: true });
					stateDirectory = undefined;
				} catch (error) {
					failures.push(error);
				}
			}
			if (failures.length > 0) {
				throw new AggregateError(failures, "Playwright verification cleanup failed");
			}
		})().finally(() => {
			cleanupInFlight = undefined;
		});
		return cleanupInFlight;
	};
	const drainCleanup = async () => {
		let lastFailure;
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			try {
				await cleanup();
			} catch (error) {
				lastFailure = error;
			}
			if (!browser && !serverProcess && !setupProcess && !stateDirectory) return;
		}
		throw new AggregateError(
			[
				...(lastFailure ? [lastFailure] : []),
				new Error("Isolated Playwright resources remained after three cleanup attempts"),
			],
			"Playwright verification cleanup drain failed",
		);
	};
	const handleSignal = (signal) => {
		if (signalCleanupInFlight) return;
		interruptedSignal = signal;
		progress(`Interrupted by ${signal}; cleaning up isolated Playwright resources`);
		signalCleanupKeepAlive = setInterval(() => undefined, 1_000);
		signalCleanupInFlight = (async () => {
			if (acquisitionInFlight) {
				await acquisitionInFlight.catch((error) => {
					detail(`resource acquisition ended during ${signal}: ${error instanceof Error ? error.stack : error}`);
				});
			}
			await cleanup();
		})().catch((error) => {
			detail(`signal cleanup attempt failed: ${error instanceof Error ? error.stack : error}`);
		});
	};
	const handleSigint = () => handleSignal("SIGINT");
	const handleSigterm = () => handleSignal("SIGTERM");
	const handleSighup = () => handleSignal("SIGHUP");
	process.on("SIGINT", handleSigint);
	process.on("SIGTERM", handleSigterm);
	process.on("SIGHUP", handleSighup);
	process.on("unhandledRejection", handleUnhandledRejection);

	let verificationFailure;
	let cleanupFailure;
	try {
		throwIfInterrupted();
		stateDirectory = mkdtempSync(join(tmpdir(), "mail-portal-attachment-retry-"));
		throwIfInterrupted();
		const port = Number(process.env.VERIFY_PORT) || (await freePort());
		throwIfInterrupted();
		const baseUrl = `http://127.0.0.1:${port}`;
		progress("[1/5] Preparing an isolated local database");
		await runSetupCommand(
			"npx",
			[
				"wrangler",
				"d1",
				"migrations",
				"apply",
				"DB",
				"--local",
				"--config",
				playwrightConfigPath,
				"--persist-to",
				stateDirectory,
			],
			localEnvironment({
				CI: "1",
				WRANGLER_LOG_PATH: join(logDirectory, `wrangler-attachment-${runStamp}.log`),
			}),
			(process) => {
				setupProcess = process;
			},
		);
		throwIfInterrupted();
		progress("[2/5] Starting an isolated Wiser runtime");
		throwIfInterrupted();
		serverProcess = spawn(
			"npm",
			["exec", "--", "react-router", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
			{
				cwd: root,
				env: localEnvironment({
					MAIL_PORTAL_PLAYWRIGHT_STATE: stateDirectory,
					MAIL_PORTAL_PLAYWRIGHT_CONFIG: playwrightConfigPath,
					WRANGLER_LOG_PATH: join(logDirectory, `wrangler-attachment-${runStamp}.log`),
				}),
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			},
		);
		serverProcess.stdout.on("data", (chunk) => detail(`server stdout ${chunk}`));
		serverProcess.stderr.on("data", (chunk) => detail(`server stderr ${chunk}`));
		throwIfInterrupted();
		await waitForServer(baseUrl, serverProcess);
		throwIfInterrupted();
		const browserAcquisition = chromium.launch({
			headless: true,
			timeout: 15_000,
			handleSIGHUP: false,
			handleSIGINT: false,
			handleSIGTERM: false,
		})
			.then((launchedBrowser) => {
				browser = launchedBrowser;
				return launchedBrowser;
			});
		acquisitionInFlight = browserAcquisition;
		try {
			await browserAcquisition;
		} finally {
			if (acquisitionInFlight === browserAcquisition) acquisitionInFlight = undefined;
		}
		throwIfInterrupted();
		progress("[3/5] Bootstrapping the isolated local session");
		const storageState = await authenticate(browser, baseUrl);
		throwIfInterrupted();
		progress("[4/5] Verifying mobile compose and bulk recovery");
		await verifyViewport({
			browser,
			baseUrl,
			storageState,
			name: "mobile",
			viewport: { width: 390, height: 844 },
		});
		progress("[5/5] Verifying desktop compose and bulk recovery");
		await verifyViewport({
			browser,
			baseUrl,
			storageState,
			name: "desktop",
			viewport: { width: 1440, height: 900 },
		});
	} catch (error) {
		verificationFailure = error;
	} finally {
		try {
			await signalCleanupInFlight;
			await drainCleanup();
			if (interruptedSignal) {
				progress(`Cleanup completed for ${interruptedSignal}`);
			}
		} catch (error) {
			cleanupFailure = error;
		} finally {
			if (signalCleanupKeepAlive) clearInterval(signalCleanupKeepAlive);
			process.removeListener("SIGINT", handleSigint);
			process.removeListener("SIGTERM", handleSigterm);
			process.removeListener("SIGHUP", handleSighup);
			process.removeListener("unhandledRejection", handleUnhandledRejection);
		}
	}
	if (verificationFailure && cleanupFailure) {
		throw new AggregateError(
			[verificationFailure, cleanupFailure],
			"Playwright verification and cleanup both failed",
		);
	}
	if (verificationFailure) throw verificationFailure;
	if (cleanupFailure) throw cleanupFailure;
	throwIfInterrupted();
	if (unhandledRejections.length > 0) {
		throw new AggregateError(
			unhandledRejections,
			"Playwright verification had unhandled asynchronous failures",
		);
	}
	if (productFindings.length > 0) throw new Error(`Product findings:\n- ${productFindings.join("\n- ")}`);
	progress("PASS: compose and bulk attachment retries are exact at both widths");
}

main().catch((error) => {
	detail(formatFailure(error));
	if (interruptedSignal) {
		console.error(`INTERRUPTED: attachment retry Playwright verification stopped safely. See ${logFilePath}`);
		process.exitCode = 128 + constants.signals[interruptedSignal];
		return;
	}
	console.error(`FAIL: attachment retry Playwright verification failed.${productFindings.length ? ` Product findings: ${productFindings.join(" | ")}.` : ""} See ${logFilePath}`);
	process.exitCode = 1;
});
