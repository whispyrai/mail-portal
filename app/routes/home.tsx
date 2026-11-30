// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import {
	Button,
	Dialog,
	DropdownMenu,
	Empty,
	Input,
	Loader,
	Select,
	Switch,
	Text,
	useKumoToastManager,
} from "@cloudflare/kumo";
import {
	DotsThreeIcon,
	EnvelopeIcon,
	KeyIcon,
	PlusIcon,
	TrashIcon,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link as RouterLink } from "react-router";
import api from "~/services/api";
import {
	useCreateMailbox,
	useDeleteMailbox,
	useMailboxes,
} from "~/queries/mailboxes";
import { queryKeys } from "~/queries/keys";
import type { Mailbox } from "~/types";

export default function HomeRoute() {
	const toastManager = useKumoToastManager();
	const { data: mailboxes = [], refetch: refetchMailboxes, isFetched: mailboxesFetched } = useMailboxes();
	const createMailbox = useCreateMailbox();
	const deleteMailbox = useDeleteMailbox();

	const { data: configData } = useQuery({
		queryKey: queryKeys.config,
		queryFn: () => api.getConfig(),
		staleTime: Infinity, // config rarely changes
	});

	// Identity drives who can manage mailboxes (admins only) and lets us send a
	// single-mailbox user straight to their inbox.
	const { data: me } = useQuery({
		queryKey: ["me"],
		queryFn: async () => {
			const r = await fetch("/api/v1/me", { credentials: "same-origin" });
			return r.ok
				? (r.json() as Promise<{ email: string; role: string; mailbox: string }>)
				: null;
		},
		staleTime: Infinity,
	});
	const isAdmin = me?.role === "ADMIN";

	const domains = configData?.domains ?? [];
	const emailAddresses = configData?.emailAddresses ?? [];

	const [isCreateOpen, setIsCreateOpen] = useState(false);
	const [newPrefix, setNewPrefix] = useState("");
	const [selectedDomain, setSelectedDomain] = useState("");
	const [newName, setNewName] = useState("");
	const [newPassword, setNewPassword] = useState("");
	const [newIsAdministrator, setNewIsAdministrator] = useState(false);
	const [isCreating, setIsCreating] = useState(false);
	const [createError, setCreateError] = useState<string | null>(null);
	const [isDeleteOpen, setIsDeleteOpen] = useState(false);
	const [mailboxToDelete, setMailboxToDelete] = useState<Mailbox | null>(null);
	const [isDeleting, setIsDeleting] = useState(false);
	const [isPasswordOpen, setIsPasswordOpen] = useState(false);
	const [passwordMailbox, setPasswordMailbox] = useState("");
	const [replacementPassword, setReplacementPassword] = useState("");
	const [isSettingPassword, setIsSettingPassword] = useState(false);
	const [passwordError, setPasswordError] = useState<string | null>(null);

	// Set default domain when config loads
	useEffect(() => {
		if (domains.length > 0 && !selectedDomain) {
			setSelectedDomain(domains[0]);
		}
	}, [domains, selectedDomain]);

	// Auto-create mailboxes from config (run once when both data sources are ready)
	const autoCreateDone = useRef(false);
	useEffect(() => {
		if (autoCreateDone.current) return;
		if (emailAddresses.length === 0 || !mailboxesFetched) return;
		const existingEmails = new Set(
			mailboxes.map((m) => m.email.toLowerCase()),
		);
		const toCreate = emailAddresses.filter(
			(addr) => !existingEmails.has(addr.toLowerCase()),
		);
		if (toCreate.length === 0) {
			autoCreateDone.current = true;
			return;
		}
		autoCreateDone.current = true;
		let cancelled = false;
		Promise.all(
			toCreate.map((addr) => {
				const localPart = addr.split("@")[0] || addr;
				return api.createMailbox(addr, localPart).catch(() => {});
			}),
		).then(() => { if (!cancelled) refetchMailboxes(); });
		return () => { cancelled = true; };
	}, [emailAddresses, mailboxes, refetchMailboxes]);

	const handleCreate = async (e: FormEvent) => {
		e.preventDefault();
		setCreateError(null);
		if (!newPrefix || !selectedDomain || !newPassword) {
			setCreateError("Please fill in all fields");
			return;
		}
		const email = `${newPrefix}@${selectedDomain}`;
		const name = newName || newPrefix;
		setIsCreating(true);
		try {
			await createMailbox.mutateAsync({
				email,
				name,
				password: newPassword,
				administrator: newIsAdministrator,
			});
			toastManager.add({
				title: "Mailbox created",
				description: `${email} can sign in with the password you set.`,
			});
			setIsCreateOpen(false);
			setNewPrefix("");
			setNewName("");
			setNewPassword("");
			setNewIsAdministrator(false);
		} catch (err: unknown) {
			const message = (err instanceof Error ? err.message : null) || "Failed to create mailbox";
			setCreateError(message);
		} finally {
			setIsCreating(false);
		}
	};

	const handleDelete = async () => {
		if (!mailboxToDelete) return;
		setIsDeleting(true);
		try {
			await deleteMailbox.mutateAsync(mailboxToDelete.id);
			toastManager.add({ title: "Mailbox deactivated" });
			setIsDeleteOpen(false);
			setMailboxToDelete(null);
		} catch (err: unknown) {
			toastManager.add({
				title: "Failed to deactivate mailbox",
				description: err instanceof Error ? err.message : undefined,
				variant: "error",
			});
		} finally {
			setIsDeleting(false);
		}
	};

	const handleSetPassword = async (e: FormEvent) => {
		e.preventDefault();
		setPasswordError(null);
		setIsSettingPassword(true);
		try {
			await api.setMailboxPassword(passwordMailbox, replacementPassword);
			toastManager.add({
				title: "Password set",
				description: `${passwordMailbox} is signed out everywhere and signs in with the new password.`,
			});
			setIsPasswordOpen(false);
			setReplacementPassword("");
		} catch (err: unknown) {
			setPasswordError(
				(err instanceof Error ? err.message : null) || "Failed to set password",
			);
		} finally {
			setIsSettingPassword(false);
		}
	};

	const isConfigured = emailAddresses.length > 0;
	const accounts = mailboxes;

	const isLoading = !configData;

	return (
		<div className="h-full overflow-y-auto bg-kumo-recessed">
			<div className="mx-auto max-w-2xl px-4 py-8 md:px-6 md:py-16">
				<div className="mb-8">
					<div className="flex items-center justify-between">
						<h1 className="text-2xl font-bold text-kumo-default">Mailboxes</h1>
						{isAdmin && (
							<Button
								variant="primary"
								icon={<PlusIcon size={16} />}
								onClick={() => setIsCreateOpen(true)}
							>
								New Mailbox
							</Button>
						)}
					</div>
					{domains.length > 0 && (
						<p className="text-sm text-kumo-subtle mt-1">
							{domains.join(", ")}
						</p>
					)}
				</div>

				{isLoading ? (
					<div className="flex justify-center py-20">
						<Loader size="lg" />
					</div>
				) : accounts.length > 0 ? (
					<div className="rounded-xl border border-kumo-line bg-kumo-base overflow-hidden">
						{accounts.map((account, idx) => (
							<div
								key={account.id}
								className={`flex items-center gap-2 pr-3 transition-colors hover:bg-kumo-tint ${
									idx > 0 ? "border-t border-kumo-line" : ""
								}`}
							>
								<RouterLink
									to={`/mailbox/${account.id}`}
									className="flex min-w-0 flex-1 items-center gap-4 py-4 pl-5 no-underline"
								>
									<div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-kumo-fill text-sm font-bold text-kumo-default">
										{account.name.charAt(0).toUpperCase()}
									</div>
									<div className="min-w-0 flex-1">
										<div className="text-sm font-medium text-kumo-default truncate">
											{account.name}
										</div>
										<div className="text-sm text-kumo-subtle">
											{account.email}
										</div>
									</div>
								</RouterLink>
								{isAdmin && (
									<DropdownMenu>
										<DropdownMenu.Trigger
											render={
												<Button
													variant="ghost"
													size="sm"
													shape="square"
													icon={<DotsThreeIcon size={18} weight="bold" />}
													aria-label={`Manage ${account.email}`}
												/>
											}
										/>
										<DropdownMenu.Content align="end">
											{account.type === "PERSONAL" && (
												<DropdownMenu.Item
													icon={KeyIcon}
													onClick={() => {
														setPasswordMailbox(account.email);
														setPasswordError(null);
														setIsPasswordOpen(true);
													}}
												>
													Set password
												</DropdownMenu.Item>
											)}
											{account.email !== me?.mailbox && (
												<DropdownMenu.Item
													icon={TrashIcon}
													variant="danger"
													onClick={() => {
														setMailboxToDelete(account);
														setIsDeleteOpen(true);
													}}
												>
													Deactivate
												</DropdownMenu.Item>
											)}
										</DropdownMenu.Content>
									</DropdownMenu>
								)}
							</div>
						))}
					</div>
				) : (
					<div className="rounded-xl border border-kumo-line bg-kumo-base py-16 px-6">
						<div className="flex flex-col items-center text-center">
							<div className="mb-4">
								<EnvelopeIcon
									size={48}
									weight="thin"
									className="text-kumo-subtle"
								/>
							</div>
							<h3 className="text-base font-semibold text-kumo-default mb-1.5">
								No mailboxes yet
							</h3>
							<p className="text-sm text-kumo-subtle max-w-sm mb-5">
								{isConfigured
									? "Your email routing is configured but no mailboxes have been created yet. They will appear here automatically."
									: "Create a mailbox to start sending and receiving emails with your domain."}
							</p>
							{isAdmin && (
								<Button
									variant="primary"
									icon={<PlusIcon size={16} />}
									onClick={() => setIsCreateOpen(true)}
								>
									Create Mailbox
								</Button>
							)}
						</div>
					</div>
				)}
			</div>

			{/* Create Dialog */}
			<Dialog.Root
				open={isCreateOpen}
				onOpenChange={(open) => {
					setIsCreateOpen(open);
					if (!open) {
						setNewPassword("");
						setNewIsAdministrator(false);
					}
				}}
			>
				<Dialog size="sm" className="p-6">
					<Dialog.Title className="text-base font-semibold mb-5">
						Create New Mailbox
					</Dialog.Title>
					<form onSubmit={handleCreate} className="space-y-4">
						{createError && (
							<Text variant="error" size="sm">
								{createError}
							</Text>
						)}
						<div>
							<span className="text-sm font-medium text-kumo-default mb-1.5 block">
								Email Address
							</span>
							<div className="flex items-center gap-2">
								<div className="flex-1">
									<Input
										aria-label="Address prefix"
										placeholder="kareem"
										size="sm"
										className="w-full"
										value={newPrefix}
										onChange={(e) => setNewPrefix(e.target.value)}
										required
									/>
								</div>
								<span className="text-sm text-kumo-subtle">@</span>
								{domains.length > 1 ? (
									<div className="flex-1">
							<Select
								aria-label="Domain"
								value={selectedDomain}
								onValueChange={(value) => {
									if (value) setSelectedDomain(value);
								}}
							>
											{domains.map((d) => (
												<Select.Option key={d} value={d}>
													{d}
												</Select.Option>
											))}
										</Select>
									</div>
								) : (
									<span className="text-sm text-kumo-subtle">
										{selectedDomain || "no domain"}
									</span>
								)}
							</div>
						</div>
						<Input
							label="Display Name (optional)"
							placeholder="Kareem Hatem"
							size="sm"
							value={newName}
							onChange={(e) => setNewName(e.target.value)}
						/>
						<Input
							label="Password"
							description="They sign in with this address and password. You choose it and hand it to them; they can change it later from the sign-in page."
							size="sm"
							autoComplete="off"
							value={newPassword}
							onChange={(e) => setNewPassword(e.target.value)}
							required
						/>
						<div>
							<Switch
								label="Administrator"
								size="sm"
								checked={newIsAdministrator}
								onCheckedChange={setNewIsAdministrator}
								// Kumo's off track is the page background in every brand skin.
								className={newIsAdministrator ? undefined : "bg-kumo-interact"}
							/>
							<p className="mt-1.5 text-xs text-kumo-subtle">
								{newIsAdministrator
									? "They see every mailbox and can add people, set passwords and deactivate mailboxes."
									: "They see their own mailbox and the shared ones they are added to."}
							</p>
						</div>
						<div className="flex justify-end gap-2 pt-2">
							<Dialog.Close
								render={(props) => (
									<Button {...props} variant="secondary" size="sm">
										Cancel
									</Button>
								)}
							/>
							<Button
								type="submit"
								variant="primary"
								size="sm"
								loading={isCreating}
								disabled={!selectedDomain}
							>
								Create
							</Button>
						</div>
					</form>
				</Dialog>
			</Dialog.Root>

			{/* Deactivate Dialog */}
			<Dialog.Root
				open={isDeleteOpen}
				onOpenChange={(open) => {
					setIsDeleteOpen(open);
					if (!open) setMailboxToDelete(null);
				}}
			>
				<Dialog size="sm" className="p-6">
					<Dialog.Title className="text-base font-semibold mb-2">
						Deactivate Mailbox
					</Dialog.Title>
					<Dialog.Description className="text-kumo-subtle text-sm mb-5">
						Are you sure you want to deactivate{" "}
						<strong className="text-kumo-default">
							{mailboxToDelete?.email}
						</strong>
						?{" "}
						{mailboxToDelete?.type === "PERSONAL" &&
							"They will be signed out and can no longer sign in. "}
						Mail and settings will be retained for recovery.
					</Dialog.Description>
					<div className="flex justify-end gap-2">
						<Dialog.Close
							render={(props) => (
								<Button {...props} variant="secondary" size="sm">
									Cancel
								</Button>
							)}
						/>
						<Button
							variant="destructive"
							size="sm"
							loading={isDeleting}
							onClick={handleDelete}
						>
							Deactivate
						</Button>
					</div>
				</Dialog>
			</Dialog.Root>

			{/* Set Password Dialog */}
			<Dialog.Root
				open={isPasswordOpen}
				onOpenChange={(open) => {
					setIsPasswordOpen(open);
					if (!open) setReplacementPassword("");
				}}
			>
				<Dialog size="sm" className="p-6">
					<Dialog.Title className="text-base font-semibold mb-5">
						Set Password
					</Dialog.Title>
					<form onSubmit={handleSetPassword} className="space-y-4">
						{passwordError && (
							<Text variant="error" size="sm">
								{passwordError}
							</Text>
						)}
						<Input
							label={`New password for ${passwordMailbox}`}
							description={
								passwordMailbox === me?.mailbox
									? "You are signed out everywhere and sign in again with it."
									: "You choose it and hand it to them. They are signed out everywhere until they sign in with it."
							}
							size="sm"
							autoComplete="off"
							value={replacementPassword}
							onChange={(e) => setReplacementPassword(e.target.value)}
							required
						/>
						<div className="flex justify-end gap-2 pt-2">
							<Dialog.Close
								render={(props) => (
									<Button {...props} variant="secondary" size="sm">
										Cancel
									</Button>
								)}
							/>
							<Button
								type="submit"
								variant="primary"
								size="sm"
								loading={isSettingPassword}
							>
								Set password
							</Button>
						</div>
					</form>
				</Dialog>
			</Dialog.Root>
		</div>
	);
}
