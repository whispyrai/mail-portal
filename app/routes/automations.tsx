import { Button, Loader } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import AutomationWorkspace from "~/components/automations/AutomationWorkspace";
import {
	exitRevokedMailbox,
	resolveMailboxChangeFeedStorage,
} from "~/queries/mailbox-change-feed";
import { useMailbox } from "~/queries/mailboxes";
import { ApiError } from "~/services/api-request";

function isSupportingAccessRevoked(error: unknown): boolean {
	return error instanceof ApiError && error.status === 403;
}

export default function AutomationsRoute({ mailboxId }: { mailboxId: string }) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const mailboxQuery = useMailbox(mailboxId);
	const [revoked, setRevoked] = useState(false);
	const exitStarted = useRef(false);
	useEffect(() => { exitStarted.current = false; setRevoked(false); }, [mailboxId]);
	const onAccessRevoked = useCallback((revokedMailboxId: string) => {
		if (revokedMailboxId !== mailboxId) return;
		setRevoked(true);
		if (exitStarted.current) return;
		exitStarted.current = true;
		exitRevokedMailbox({ queryClient, mailboxId, storage: resolveMailboxChangeFeedStorage(() => window.localStorage), onExit: () => navigate("/", { replace: true }) });
	}, [mailboxId, navigate, queryClient]);
	const supportingAccessRevoked = [mailboxQuery.error, mailboxQuery.failureReason].some(isSupportingAccessRevoked);
	useEffect(() => {
		if (supportingAccessRevoked) onAccessRevoked(mailboxId);
	}, [mailboxId, onAccessRevoked, supportingAccessRevoked]);
	if (revoked) return <div className="grid h-full place-items-center px-4 text-sm text-kumo-subtle" role="status" aria-live="assertive"><span className="flex items-center gap-2"><Loader size="sm" />Mailbox access changed. Returning to Mailboxes…</span></div>;
	if (supportingAccessRevoked) return <div className="grid h-full place-items-center px-4 text-sm text-kumo-subtle" role="status" aria-live="assertive"><span className="flex items-center gap-2"><Loader size="sm" />Mailbox access changed. Returning to Mailboxes…</span></div>;
	if (mailboxQuery.isLoading) return <div className="grid h-full place-items-center px-4 text-sm text-kumo-subtle" role="status"><span className="flex items-center gap-2"><Loader size="sm" />Loading Rules…</span></div>;
	if (mailboxQuery.isError) return <div className="grid h-full place-items-center px-4 text-center" role="alert"><div><h1 className="font-semibold text-kumo-default">Rules could not open</h1><Button variant="secondary" className="mt-4" onClick={() => void mailboxQuery.refetch()}>Retry</Button></div></div>;
	return <AutomationWorkspace mailboxId={mailboxId} mailbox={mailboxQuery.data} onAccessRevoked={onAccessRevoked} />;
}
