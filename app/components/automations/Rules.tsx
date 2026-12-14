import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import AutomationWorkspace, { RuleRowsSkeleton } from "~/components/automations/AutomationWorkspace";
import { ErrorState } from "~/components/ui/ErrorState";
import {
	exitRevokedMailbox,
	resolveMailboxChangeFeedStorage,
} from "~/queries/mailbox-change-feed";
import { useMailbox } from "~/queries/mailboxes";
import { ApiError } from "~/services/api-request";

function isSupportingAccessRevoked(error: unknown): boolean {
	return error instanceof ApiError && error.status === 403;
}

export default function Rules({ mailboxId }: { mailboxId: string }) {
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
	if (revoked || supportingAccessRevoked) return <p className="grid h-full place-items-center px-4 text-sm text-kumo-subtle" role="status" aria-live="assertive">Mailbox access changed. Returning to your Inbox.</p>;
	if (mailboxQuery.isLoading) return <RuleRowsSkeleton label="Loading rules" />;
	if (mailboxQuery.isError) return <ErrorState title="Rules Could Not Load" onRetry={() => void mailboxQuery.refetch()} retrying={mailboxQuery.isRefetching} />;
	return <AutomationWorkspace mailboxId={mailboxId} mailbox={mailboxQuery.data} onAccessRevoked={onAccessRevoked} />;
}
