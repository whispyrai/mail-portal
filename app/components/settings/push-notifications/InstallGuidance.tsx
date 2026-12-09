// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import { ShareNetworkIcon } from "@phosphor-icons/react";
import type { PwaInstallEnvironment } from "~/utils/pwa/detectPlatform";
import { Guidance } from "./Guidance";

type InstallGuidanceProps = {
	environment: PwaInstallEnvironment;
	installPromptAvailable: boolean;
	onInstall: () => void;
	forNotifications?: boolean;
};

export function InstallGuidance({
	environment,
	installPromptAvailable,
	onInstall,
	forNotifications = true,
}: InstallGuidanceProps) {
	if (environment.browser === "in-app") {
		const browserName = environment.platform === "ios" ? "Safari" : "Chrome";
		return (
			<Guidance title={`Open in ${browserName} to continue`}>
				This in-app browser cannot install the mail app. Open this page in {browserName},
				then add Mail to your Home Screen.
			</Guidance>
		);
	}

	if (environment.platform === "ios") {
		if (!environment.isRecommendedMobileBrowser) {
			return (
				<Guidance title="Open in Safari to continue">
					Open this page in Safari and add Mail to your Home Screen.
				</Guidance>
			);
		}
			return (
				<Guidance title={forNotifications ? "Install to enable notifications" : "Install Mail"}>
					<ol className="mt-1 list-decimal space-y-1 ps-4">
						<li>
							Tap the Share button
							<ShareNetworkIcon
								size={14}
								aria-hidden="true"
								className="ms-1 inline-block align-text-bottom text-kumo-subtle"
							/>
						</li>
					<li>Choose &quot;Add to Home Screen&quot;</li>
					<li>{forNotifications ? "Open Mail from your Home Screen, then turn on notifications" : "Open Mail from your Home Screen"}</li>
				</ol>
			</Guidance>
		);
	}

	if (environment.platform === "android" && !environment.isRecommendedMobileBrowser) {
		return (
			<Guidance title="Open in Chrome to continue">
				On Android, open this page in Chrome to install Mail.
			</Guidance>
		);
	}

	if (installPromptAvailable) {
		return (
			<Button variant="primary" size="sm" onClick={onInstall}>
				Install app
			</Button>
		);
	}

	if (environment.platform === "desktop" && environment.browser === "safari") {
		return <Guidance title="Install Mail">On your Mac, choose File, then Add to Dock in Safari.</Guidance>;
	}

	if (
		environment.platform === "android" ||
		environment.browser === "chrome" ||
		environment.browser === "edge"
	) {
		return (
			<Guidance title={forNotifications ? "Install to enable notifications" : "Install Mail"}>
				Open the browser menu and look for &quot;Install app&quot; or &quot;Add to Home Screen&quot;. Choose it to install Mail. In desktop Chrome, look under Cast, save, and share. In Edge, look under Apps.
			</Guidance>
		);
	}

	return (
		<Guidance title="Open in Chrome or Edge to continue">
			Open this page in Chrome or Edge to install Mail.
		</Guidance>
	);
}
