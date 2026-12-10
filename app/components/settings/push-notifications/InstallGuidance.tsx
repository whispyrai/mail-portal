// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import { DotsThreeOutlineVerticalIcon, ShareNetworkIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import type { PwaInstallEnvironment } from "~/utils/pwa/detectPlatform";
import { Guidance } from "./Guidance";

type InstallGuidanceProps = {
	environment: PwaInstallEnvironment;
	installPromptAvailable: boolean;
	onInstall: () => void;
};

const Steps = ({ children }: { children: ReactNode }) => <ol className="mt-1 list-decimal space-y-1 ps-4">{children}</ol>;
const Glyph = ({ children }: { children: ReactNode }) => <span className="mx-0.5 inline-block align-text-bottom text-kumo-subtle">{children}</span>;

/**
 * Install has one door: here. Where the browser can install Mail itself, the button does it; everywhere else the steps
 * are the ones for the device and browser in hand, never a list of every browser's menus.
 */
export function InstallGuidance({ environment, installPromptAvailable, onInstall }: InstallGuidanceProps) {
	const { platform, browser } = environment;
	if (installPromptAvailable) {
		return <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<Button variant="primary" onClick={onInstall}>Install Mail</Button>
			<span className="text-sm text-kumo-subtle">Mail opens in its own window, like any app on this {platform === "desktop" ? "computer" : "phone"}.</span>
		</div>;
	}
	if (browser === "in-app") {
		const name = platform === "ios" ? "Safari" : "Chrome";
		return <Guidance title={`Open in ${name} to install`}>This app’s built-in browser can’t install Mail. Open this page in {name}, then add Mail to your Home Screen.</Guidance>;
	}
	if (platform === "ios") {
		return <Guidance title="Install Mail on your iPhone">
			<Steps>
				{browser !== "safari" && <li>Open this page in Safari</li>}
				<li>Tap Share<Glyph><ShareNetworkIcon size={14} aria-hidden="true" /></Glyph>at the bottom of the screen</li>
				<li>Choose “Add to Home Screen”, then Add</li>
				<li>Open Mail from your Home Screen</li>
			</Steps>
		</Guidance>;
	}
	if (platform === "android") {
		if (browser === "samsung") return <Guidance title="Install Mail on your phone">
			<Steps><li>Tap the menu at the bottom of the screen</li><li>Choose “Add page to”, then “Home screen”</li></Steps>
		</Guidance>;
		if (browser !== "chrome") return <Guidance title="Open in Chrome to install">Open this page in Chrome, then choose “Install app” from its menu.</Guidance>;
		return <Guidance title="Install Mail on your phone">
			<Steps><li>Tap<Glyph><DotsThreeOutlineVerticalIcon size={14} aria-hidden="true" /></Glyph>at the top right of Chrome</li><li>Choose “Install app” or “Add to Home screen”</li></Steps>
		</Guidance>;
	}
	if (browser === "chrome") return <Guidance title="Install Mail on this computer">
		Click the install icon at the right end of Chrome’s address bar, or open the<Glyph><DotsThreeOutlineVerticalIcon size={14} aria-hidden="true" /></Glyph>menu and choose Cast, save, and share › Install page as app.
	</Guidance>;
	if (browser === "edge") return <Guidance title="Install Mail on this computer">Open Edge’s … menu and choose Apps › Install this site as an app.</Guidance>;
	if (browser === "safari") return <Guidance title="Install Mail on this Mac">In Safari, choose File › Add to Dock.</Guidance>;
	return <Guidance title="Open in Chrome, Edge or Safari to install">This browser can’t install web apps. Open Mail in Chrome, Edge or Safari to install it.</Guidance>;
}
