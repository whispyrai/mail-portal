import { Button, Dialog } from "@cloudflare/kumo";
import { KeyboardIcon, XIcon } from "@phosphor-icons/react";

const SHORTCUT_GROUPS: ReadonlyArray<{
	label: string;
	items: ReadonlyArray<readonly [string, string]>;
}> = [
	{
		label: "Move through mail",
		items: [
			["J / K", "Next / previous conversation"],
			["Enter", "Open conversation"],
			["Esc", "Close the current surface"],
		],
	},
	{
		label: "Work with mail",
		items: [
			["C", "Compose"],
			["R", "Reply"],
			["A", "Reply all"],
			["F", "Forward"],
			["E", "Archive"],
			["#", "Move to Trash"],
			["U", "Mark read / unread"],
			["S", "Star / unstar"],
			["H", "Later"],
			["/", "Search"],
			["⌘K / Ctrl K", "Search mail"],
		],
	},
	{
		label: "Go to",
		items: [
			["G then I", "Inbox"],
			["G then S", "Sent"],
			["G then D", "Drafts"],
			["G then A", "Archive"],
			["?", "Show this guide"],
		],
	},
];

/** The keyboard shortcuts guide, opened with "?". */
export default function MailShortcutGuide({ open, onOpenChange }: { open: boolean; onOpenChange(open: boolean): void }) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog size="lg" className="min-w-0 max-h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] overflow-y-auto p-0 sm:min-w-[32rem] sm:w-auto">
				<div className="flex items-center justify-between gap-3 border-b border-kumo-line px-4 py-4 sm:px-6 sm:py-5">
					<div className="flex min-w-0 items-center gap-3">
						<div className="shrink-0 rounded-lg bg-kumo-fill p-2 text-kumo-strong">
							<KeyboardIcon size={22} />
						</div>
						<div className="min-w-0">
							<Dialog.Title className="text-base font-semibold text-kumo-default">
								Keyboard shortcuts
							</Dialog.Title>
							<p className="mt-0.5 text-sm text-kumo-subtle">
								Move through mail without leaving the keyboard.
							</p>
						</div>
					</div>
					<Dialog.Close
						render={(props) => (
							<Button
								{...props}
								variant="ghost"
								shape="square"
								icon={<XIcon size={18} />}
								aria-label="Close keyboard shortcuts"
							/>
						)}
					/>
				</div>
				<div className="grid gap-6 px-4 py-5 sm:grid-cols-3 sm:px-6">
					{SHORTCUT_GROUPS.map((group) => (
						<section key={group.label}>
							<h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-kumo-subtle">
								{group.label}
							</h2>
							<dl className="space-y-2.5">
								{group.items.map(([keys, label]) => (
									<div key={keys} className="flex items-center justify-between gap-3">
										<dt className="text-sm text-kumo-strong">{label}</dt>
										<dd>
											<kbd className="whitespace-nowrap rounded border border-kumo-line bg-kumo-recessed px-1.5 py-0.5 text-2xs font-semibold text-kumo-default shadow-sm">
												{keys}
											</kbd>
										</dd>
									</div>
								))}
							</dl>
						</section>
					))}
				</div>
				<div className="flex justify-end border-t border-kumo-line px-4 py-4 sm:px-6">
					<Button variant="secondary" onClick={() => onOpenChange(false)}>
						Close
					</Button>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
