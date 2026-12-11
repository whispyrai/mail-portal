// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import {
	Button,
	LinkProvider,
	TooltipProvider,
} from "@cloudflare/kumo";
import { WarningIcon } from "@phosphor-icons/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { forwardRef, useEffect, useState } from "react";
import {
	isRouteErrorResponse,
	Links,
	Meta,
	Outlet,
	Link as RouterLink,
	Scripts,
	ScrollRestoration,
	useLoaderData,
} from "react-router";
import { useBrand } from "~/hooks/useBrand";
import { ServiceWorkerRegistrar } from "~/components/pwa/ServiceWorkerRegistrar";
import PasskeySetupOffer from "~/components/PasskeySetupOffer";
import { ConfirmProvider } from "~/components/ui/Confirm";
import { ToastHost } from "~/components/ui/ToastSlot";
import { Toast } from "@cloudflare/kumo/primitives/toast";
import { EmptyState } from "~/components/ui/EmptyState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import SendOutcomeWatcher from "~/components/SendOutcomeWatcher";
import BulkSendWatcher from "~/components/BulkSendWatcher";
import { createMailQueryClient } from "~/lib/mail-query-client";
import { themeBootScript, watchTheme } from "~/lib/theme";
import { resolveBrand } from "../workers/routes/brand";
import {
	isSemanticSearchEnabled,
} from "../workers/lib/features";
import { mailboxDisplayName } from "../workers/lib/mailbox";
import { queryKeys } from "~/queries/keys";
import type { Route } from "./+types/root";
import "./index.css";

// BRAND selects the active brand (WISER-238). Resolved server-side so the
// <html data-brand> below is set before first paint — no flash of the wrong
// palette. resolveBrand fails safe to
// whispyr for an unset/unknown value.
export async function loader({ context }: Route.LoaderArgs) {
	const env = context.cloudflare.env;
	const b = resolveBrand(env.BRAND);
	const session = context.session;
	return {
		// Who is signed in arrives with the page, so their name and initials are drawn in the first frame.
		actor: session ? { email: session.email, role: session.role, mailbox: session.mailbox, name: await mailboxDisplayName(env, session.mailbox) } : null,
		brand: b.id,
		name: b.name,
		appName: b.appName,
		mark: b.mark,
		markWidth: b.markWidth,
		markHeight: b.markHeight,
		markIsWordmark: Boolean(b.markIsWordmark),
		favicon: b.favicon,
		appleTouchIcon: b.appleTouchIcon,
		legacyFavicon: b.legacyFavicon,
		legacyFaviconType: b.legacyFaviconType,
		legacyFaviconSizes: b.legacyFaviconSizes,
		semanticSearchEnabled: isSemanticSearchEnabled(env.FEATURES, b.id),
		themeColor: b.themeColor,
	};
}

/** The brand and the signed-in person do not change while the page is open. */
export const shouldRevalidate = () => false;

// Lazy singleton for the browser — avoids module-scope instantiation that
// leaks cache across SSR requests.
let browserQueryClient: QueryClient | undefined;
function getQueryClient() {
	if (typeof window === "undefined") {
		// SSR: always create a fresh client per request to prevent cross-user cache leaks
		return createMailQueryClient();
	}
	// Browser: reuse the same client across navigations
	if (!browserQueryClient) browserQueryClient = createMailQueryClient();
	return browserQueryClient;
}

const KumoLink = forwardRef<
	HTMLAnchorElement,
	React.AnchorHTMLAttributes<HTMLAnchorElement> & { href?: string }
>(function KumoLink({ href, ...props }, ref) {
	if (href && !href.startsWith("http")) {
		return (
			<RouterLink to={href} ref={ref} {...(props as Record<string, unknown>)} />
		);
	}
	return <a href={href} ref={ref} {...props} />;
});

export function Layout({ children }: { children: React.ReactNode }) {
	const {
		brand,
		appName,
		favicon,
		appleTouchIcon,
		legacyFavicon,
		legacyFaviconType,
		legacyFaviconSizes,
		themeColor,
	} = useBrand();
	return (
		<html lang="en" data-theme="kumo" data-brand={brand} suppressHydrationWarning>
			<head>
				<meta charSet="UTF-8" />
				<script dangerouslySetInnerHTML={{ __html: themeBootScript }} />
				{/* The browser offers to install only once, often before the app starts: it is held for Settings › Notifications. */}
				<script dangerouslySetInnerHTML={{ __html: "addEventListener('beforeinstallprompt',function(e){e.preventDefault();window.__mailInstallPrompt=e})" }} />
				{/* PWA: installable + home-screen behaviour (WISER-240). */}
				<link rel="manifest" href="/manifest.webmanifest" />
				<meta name="theme-color" content={themeColor} />
				{/* No legacy apple-mobile-web-app-capable tag: it routes the install
				    down iOS's pre-manifest web-clip path, whose push identity is
				    empty — webpushd then reports permission "denied" without ever
				    prompting. The manifest's display:standalone covers iOS 16.4+. */}
				<meta name="mobile-web-app-capable" content="yes" />
				<meta name="apple-mobile-web-app-status-bar-style" content="default" />
				<meta name="apple-mobile-web-app-title" content={appName} />
				<link rel="apple-touch-icon" href={appleTouchIcon} />
				<link
					rel="icon"
					type="image/svg+xml"
					href={favicon}
				/>
				<link
					rel="icon"
					type={legacyFaviconType}
					href={legacyFavicon}
					sizes={legacyFaviconSizes}
				/>
				<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
				<title>{appName}</title>
				<Meta />
				<Links />
			</head>
			<body className="bg-kumo-recessed text-kumo-default antialiased">
				{children}
				<ScrollRestoration />
				<Scripts />
			</body>
		</html>
	);
}

export function HydrateFallback() {
	return (
		<main className="mx-auto max-w-3xl py-8"><SkeletonRows /></main>
	);
}

export default function App() {
	// Use useState to ensure each SSR request gets a fresh client while the
	// browser reuses the same singleton across navigations.
	const { actor } = useLoaderData<typeof loader>();
	const [queryClient] = useState(() => {
		const client = getQueryClient();
		if (actor && !client.getQueryData(queryKeys.currentActor)) client.setQueryData(queryKeys.currentActor, actor);
		return client;
	});
	useEffect(watchTheme, []);
	return (
		<QueryClientProvider client={queryClient}>
			<LinkProvider component={KumoLink}>
				<TooltipProvider>
					<Toast.Provider>
						<ConfirmProvider>
							<ServiceWorkerRegistrar />
							{/* Above the Outlet so no in-app navigation can unmount a send
							    watch: it needs only the toast manager, the query client and
							    the store, all of which live here. */}
							<SendOutcomeWatcher />
							<BulkSendWatcher />
							<PasskeySetupOffer />
							<Outlet />
						</ConfirmProvider>
						<ToastHost />
					</Toast.Provider>
				</TooltipProvider>
			</LinkProvider>
		</QueryClientProvider>
	);
}

export function ErrorBoundary({ error }: { error: unknown }) {
	let title = "Something Went Wrong";
	let description = "Please try again.";

	if (isRouteErrorResponse(error)) {
		if (error.status === 404) {
			title = "Page Not Found";
			description = "This page has moved. Start again from your inbox.";
		} else {
			title = `Error ${error.status}`;
			description = error.statusText || description;
		}
	} else if (error instanceof Error && import.meta.env.DEV) {
		description = error.message;
	}

	return (
		<div className="flex items-center justify-center min-h-screen p-8">
			<EmptyState
				icon={<WarningIcon size={20} />}
				title={title}
				description={description}
				action={
					<Button
						variant="primary"
						onClick={() => {
							window.location.href = "/";
						}}
					>
						Go to Inbox
					</Button>
				}
			/>
		</div>
	);
}
