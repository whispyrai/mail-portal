// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import { DotsThreeIcon, DotsThreeOutlineVerticalIcon, ListIcon, ShareNetworkIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { PwaInstallEnvironment } from "~/utils/pwa/detectPlatform";

type InstallGuidanceProps = {
	/** Unknown until the page runs in the browser. */
	environment: Pick<PwaInstallEnvironment, "platform" | "browser"> | null;
	installPromptAvailable: boolean;
	onInstall: () => void;
};

const Glyph = ({ children }: { children: ReactNode }) => <span className="mx-0.5 inline-block align-text-bottom text-kumo-subtle">{children}</span>;

/** The steps for the browser in hand, in one short line; no device noun, so it is true on a phone and a computer alike. */
function steps({ platform, browser }: Pick<PwaInstallEnvironment, "platform" | "browser">): ReactNode {
	if (browser === "in-app") return `Open this page in ${platform === "ios" ? "Safari" : "Chrome"} to install Mail.`;
	if (platform === "ios") return <>{browser !== "safari" && "Open this page in Safari, then t"}{browser === "safari" && "T"}ap Share<Glyph><ShareNetworkIcon size={14} aria-hidden="true" /></Glyph>› Add to Home Screen.</>;
	if (platform === "android") {
		if (browser === "samsung") return <>Tap<Glyph><ListIcon size={14} aria-hidden="true" /></Glyph>› Add page to › Home screen.</>;
		return <>{browser !== "chrome" && "Open this page in Chrome, then t"}{browser === "chrome" && "T"}ap<Glyph><DotsThreeOutlineVerticalIcon size={14} aria-hidden="true" /></Glyph>› Install app.</>;
	}
	if (browser === "chrome") return <>Click<Glyph><DotsThreeOutlineVerticalIcon size={14} aria-hidden="true" /></Glyph>in Chrome › Cast, save, and share › Install page as app.</>;
	if (browser === "edge") return <>Click<Glyph><DotsThreeIcon size={14} aria-hidden="true" /></Glyph>in Edge › Apps › Install this site as an app.</>;
	if (browser === "safari") return "In Safari, choose File › Add to Dock.";
	return "Open Mail in Chrome, Edge or Safari to install it.";
}

/**
 * Install has one door: here. Where the browser can install Mail itself, the button does it; everywhere else the same
 * row says, in one line, what to tap in the browser in hand.
 */
export function InstallGuidance({ environment, installPromptAvailable, onInstall }: InstallGuidanceProps) {
	return <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1">
		{installPromptAvailable && <Button variant="primary" onClick={onInstall}>Install Mail</Button>}
		<p className="text-sm text-kumo-subtle">{installPromptAvailable ? "Mail opens in its own window, like any app." : environment && steps(environment)}</p>
	</div>;
}
