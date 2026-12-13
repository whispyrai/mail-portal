// 5. Images.
import { mailboxId, detail, record, formatFailure, delay, pollValue } from "./harness.mjs";
import { MARKETING_TAIL } from "./fixture.mjs";
import { shot, overflowGeometry, openInbox } from "./page.mjs";

// ---------------------------------------------------------------------------
// 5. IMAGES
// ---------------------------------------------------------------------------

export async function verifyImages(page, baseUrl, name, counters) {
	const item = "05-images";
	const shots = [];
	const problems = [];
	try {
		await openInbox(page, baseUrl);
		await page.locator("[data-row-open]", { hasText: "Your July product update" }).first().click();
		await page.getByRole("heading", { name: "Your July product update is here" }).waitFor({ timeout: 20_000 });

		const frame = page.locator('iframe[aria-label="Email content"]').first();
		await frame.waitFor({ timeout: 15_000 });
		const content = await (await frame.elementHandle()).contentFrame();
		await content.getByText(MARKETING_TAIL).waitFor({ timeout: 15_000 });
		if (await page.getByRole("button", { name: "Load images" }).count()) problems.push("a Load images control is still offered");

		// Pictures show with nothing to click, and the frame follows the late hero down.
		const grown = await pollValue(
			() =>
				Promise.all([
					frame.evaluate((el) => el.getBoundingClientRect().height),
					content.evaluate(() => {
						const hero = document.querySelector("img[alt='Marketing hero']");
						const tail = Array.from(document.querySelectorAll("p")).find((p) => p.textContent?.includes("TAIL LINE"));
						return {
							heroHeight: hero?.getBoundingClientRect().height ?? 0,
							bottom: document.getElementById("mail-root")?.getBoundingClientRect().bottom ?? 0,
							tailBottom: tail?.getBoundingClientRect().bottom ?? Infinity,
						};
					}),
				]).then(([frameHeight, doc]) => ({ frameHeight, ...doc })),
			(v) => v.heroHeight > 100 && v.frameHeight >= v.bottom - 1 && v.tailBottom <= v.frameHeight,
			"hero shows by default and the frame fits it",
			25_000,
		).catch((error) => {
			problems.push(String(error.message));
			return null;
		});
		await delay(400);
		const loadedShot = shot(name, item, "loaded");
		await page.screenshot({ path: loadedShot });
		shots.push(loadedShot);
		detail(`${name} image geometry ${JSON.stringify(grown)}`);

		const images = await content.evaluate(() =>
			Object.fromEntries(Array.from(document.images).map((img) => [img.alt, { display: getComputedStyle(img).display, naturalWidth: img.naturalWidth, source: img.currentSrc }])),
		);
		detail(`${name} images ${JSON.stringify(images)} fetches ${JSON.stringify(counters)}`);
		for (const alt of ["Marketing hero", "Marketing mixed", "Marketing picture"]) {
			const image = images[alt];
			if (!image || image.display === "none" || !image.naturalWidth) problems.push(`"${alt}" did not show: ${JSON.stringify(image)}`);
			else if (!decodeURIComponent(new URL(image.source).pathname).endsWith(`/mailboxes/${mailboxId}/images`)) problems.push(`"${alt}" did not come through the image route: ${image.source}`);
		}
		// Nothing in this picture can draw, so it stays out of the way rather than an empty alt box.
		if (images["Marketing ineligible"]?.display !== "none" && images["Marketing ineligible"]?.naturalWidth !== 1) problems.push(`an image with nothing to draw shows: ${JSON.stringify(images["Marketing ineligible"])}`);
		if (counters.direct) problems.push(`the browser fetched a sender's host directly ${counters.direct} times`);
		if (counters.tracker) problems.push(`a 1px tracker was asked for ${counters.tracker} times`);
		if (counters.hero !== 1) problems.push(`the hero was fetched ${counters.hero} times`);

		const geo = await overflowGeometry(page);
		if (geo.document > geo.viewport) problems.push(`page overflows horizontally ${JSON.stringify(geo)}`);

		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? `remote pictures show by default through the image route (no direct sender fetch, no tracker), the frame grows to the late hero ${Math.round(grown.frameHeight)}px with the tail line unclipped`
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		shots.push(failShot);
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, shots);
	}
}
