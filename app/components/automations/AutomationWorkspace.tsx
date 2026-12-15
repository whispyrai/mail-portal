import { Button, Checkbox, Input, Switch, useKumoToastManager } from "@cloudflare/kumo";
import {
	ArrowDownIcon,
	ArrowUpIcon,
	ArrowsClockwiseIcon,
	CheckCircleIcon,
	ClockCounterClockwiseIcon,
	FlaskIcon,
	LightningIcon,
	PlusIcon,
	XIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import {
	AUTOMATION_RUN_STATES,
	canonicalAutomationRuleDefinition,
	parseAutomationRuleDefinition,
	type AutomationRuleCondition,
	type AutomationRuleDefinition,
} from "../../../shared/automation-rules.ts";
import type { Mailbox } from "~/types";
import { useNotice } from "~/components/ui/notice";
import { useConfirm } from "~/components/ui/Confirm";
import { Select, type SelectOption } from "~/components/ui/Select";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { Moment } from "~/components/ui/Moment";
import { PageTabs } from "~/components/global/MailPage";
import { NO_SUBJECT } from "~/lib/concepts";
import {
	automationRuleStateLabel,
	automationRunFailure,
	automationRunOutcomeLabel,
	automationRunStateLabel,
	automationTabFromParams,
	describeAutomationDefinition,
	paramsWithAutomationRule,
	paramsWithAutomationTab,
} from "~/lib/automation-rules-view";
import {
	useArchiveAutomationRule,
	useAutomationRuleTests,
	useAutomationRuleVersions,
	useAutomationRules,
	useAutomationRun,
	useAutomationRuns,
	useCreateAutomationRule,
	useDryRunAutomationRule,
	useReorderAutomationRules,
	useRestoreAutomationRuleVersion,
	useSetAutomationRuleEnabled,
	useUpdateAutomationRule,
} from "~/queries/automation-rules";

import { automationDryRunIntent } from "~/lib/automation-dry-run-identity";
import type { RuleSelection } from "~/lib/rule-selection";
import { CreateOperationIdentity } from "~/lib/create-operation-identity";
import {
	AutomationRulesApiError,
	type AutomationRule,
	type AutomationRuleTest,
	type AutomationRuleVersion,
	type AutomationRun,
} from "~/services/automation-rules";
import { BidiText } from "~/components/ui/BidiText";

const DEFAULT_DEFINITION: AutomationRuleDefinition = {
	schemaVersion: 1,
	name: "",
	match: "all",
	conditions: [{ kind: "sender_address", operator: "is_any_of", values: [""] }],
	actions: [{ kind: "move_to_folder", folderId: "done" }],
	stopProcessing: false,
};

const CONDITION_KINDS: SelectOption<AutomationRuleCondition["kind"]>[] = [
	{ value: "sender_address", label: "Sender address" },
	{ value: "sender_domain", label: "Sender domain" },
	{ value: "subject", label: "Subject" },
	{ value: "attachment_presence", label: "Attachment" },
	{ value: "attachment_filename", label: "Attachment filename" },
	{ value: "every_incoming", label: "Every incoming message" },
];
const RUN_STATES: SelectOption<string>[] = [
	{ value: "", label: "All runs" },
	...AUTOMATION_RUN_STATES.map((state) => ({ value: state, label: automationRunStateLabel(state) })),
];
const MATCH_OPTIONS: SelectOption<AutomationRuleDefinition["match"]>[] = [
	{ value: "all", label: "All conditions" },
	{ value: "any", label: "Any condition" },
];
const MODE_TABS = [{ value: "rules", label: "Rules" }, { value: "runs", label: "Run History" }];
function operatorOptions(kind: AutomationRuleCondition["kind"]): SelectOption<string>[] {
	if (kind === "sender_address" || kind === "sender_domain") return [{ value: "is_any_of", label: "Is any of" }, { value: "is_not_any_of", label: "Is not any of" }];
	if (kind === "subject") return [{ value: "contains", label: "Contains" }, { value: "equals", label: "Equals" }, { value: "starts_with", label: "Starts with" }, { value: "does_not_contain", label: "Does not contain" }];
	return [{ value: "contains", label: "Contains" }, { value: "ends_with_any", label: "Ends with any" }];
}
const BAR = "animate-pulse rounded bg-kumo-fill";

/** Loading in the shape of a rule or run row (law 8.1): its name, its sentence and its facts line. */
export function RuleRowsSkeleton({ count = 3, label }: { count?: number; label: string }) {
	return (
		<div role="status" aria-label={label} className="divide-y divide-kumo-line">
			{Array.from({ length: count }, (_, index) => (
				<div key={index} className="grid gap-2 px-4 py-4 sm:px-6" aria-hidden="true">
					<span className={`${BAR} h-3 w-40`} />
					<span className={`${BAR} h-2.5 w-4/5`} />
					<span className={`${BAR} h-2 w-56`} />
				</div>
			))}
		</div>
	);
}

function AutomationRunDetails({ run }: { run: AutomationRun }) {
	const results = run.results ?? [];
	if (!results.length) return run.state === "pending" || run.state === "processing" ? <p className="mt-4 text-sm text-kumo-subtle">Still running.</p> : null;
	return (
		<ol className="mt-4 divide-y divide-kumo-line rounded-md bg-kumo-tint px-4" aria-label="Run details">
			{results.map((result) => (
				<li key={`${result.ordinal}-${result.ruleId}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-3">
					<p className="min-w-0 text-sm font-medium text-kumo-default"><BidiText text={result.ruleName} /> · Version {result.ruleVersion}</p>
					<span className="text-xs text-kumo-subtle">{automationRunOutcomeLabel(result.outcome)}</span>
				</li>
			))}
		</ol>
	);
}

function conditionDefaults(kind: AutomationRuleCondition["kind"]): AutomationRuleCondition {
	switch (kind) {
		case "sender_address": return { kind, operator: "is_any_of", values: [""] };
		case "sender_domain": return { kind, operator: "is_any_of", values: [""] };
		case "subject": return { kind, operator: "contains", value: "" };
		case "attachment_presence": return { kind, operator: "has" };
		case "attachment_filename": return { kind, operator: "contains", value: "" };
		case "every_incoming": return { kind };
	}
}

function AutomationRuleHistory({
	versions,
	tests,
	onRestore,
	restoringVersion,
}: {
	versions: AutomationRuleVersion[];
	tests: AutomationRuleTest[];
	onRestore(version: AutomationRuleVersion): void;
	restoringVersion: number | null;
}) {
	return (
		<div className="mt-3 space-y-5">
			{versions.length > 0 && <section aria-labelledby="version-history-title">
				<h4 id="version-history-title" className="text-sm font-semibold text-kumo-default">Versions</h4>
				<ol className="mt-1 max-h-80 divide-y divide-kumo-line overflow-y-auto pe-1">
					{versions.map((version) => (
						<li key={version.version} className="flex items-start justify-between gap-3 py-3">
							<div className="min-w-0">
								<div className="flex flex-wrap items-center gap-2 text-xs">
									<span className="font-medium text-kumo-default">Version {version.version}</span>
									{version.isActive && <span className="rounded-full bg-kumo-success-tint px-2 py-0.5 text-kumo-default">Active</span>}
									{version.isDraft && <span className="rounded-full bg-kumo-base px-2 py-0.5 text-kumo-default">Current draft</span>}
								</div>
								<p className="mt-1.5 text-xs leading-5 text-kumo-subtle">{describeAutomationDefinition(version.definition)}</p>
								<p className="mt-1 text-xs text-kumo-subtle">Saved <Moment date={new Date(version.createdAt)} /></p>
							</div>
							{!version.isDraft && <Button variant="ghost" onClick={() => onRestore(version)} loading={restoringVersion === version.version} disabled={restoringVersion !== null} className="shrink-0">Restore as draft</Button>}
						</li>
					))}
				</ol>
			</section>}
			{tests.length > 0 && <section aria-labelledby="test-history-title">
				<h4 id="test-history-title" className="text-sm font-semibold text-kumo-default">Recent Tests</h4>
				<ol className="mt-1 max-h-80 divide-y divide-kumo-line overflow-y-auto pe-1">
					{tests.map((record) => (
						<li key={record.id} className="py-3 text-xs">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="font-medium text-kumo-default">{record.ruleVersion ? `Version ${record.ruleVersion}` : "Unsaved changes"}</span>
								<Moment className="text-kumo-subtle" date={new Date(record.createdAt)} />
							</div>
							<p className="mt-1.5 text-kumo-subtle">{testFacts(record)}</p>
						</li>
					))}
				</ol>
			</section>}
		</div>
	);
}

function testFacts(test: AutomationRuleTest): string {
	return [
		`${test.matchedCount} of ${test.evaluatedCount} matched`,
		test.actionCounts.wouldChange > 0 && `${test.actionCounts.wouldChange} would be marked Done`,
		test.actionCounts.alreadySatisfied > 0 && `${test.actionCounts.alreadySatisfied} already Done`,
	].filter(Boolean).join(" · ");
}

function AutomationRuleEditor({
	mailboxId,
	orderRevision,
	from,
	preview,
	onSaved,
	rule,
	onClose,
	onPendingChange,
	onAccessRevoked,
}: {
	mailboxId: string;
	orderRevision: number;
	from: string | null;
	preview?: RuleSelection;
	onSaved(id: string): void;
	rule: AutomationRule | null;
	onClose(): void;
	onPendingChange(pending: boolean): void;
	onAccessRevoked(mailboxId: string): void;
}) {
	const ask = useConfirm();
	const senders = from?.split(",").map((sender) => sender.trim()).filter(Boolean) ?? [];
	const seed = rule?.draftDefinition ?? rule?.activeDefinition ?? (from ? {
		...DEFAULT_DEFINITION,
		name: senders.length > 1 ? `Mail from ${senders.length} senders` : `Mail from ${from}`.slice(0, 80),
		conditions: [{ kind: "sender_address", operator: "is_any_of", values: senders }],
	} satisfies AutomationRuleDefinition : DEFAULT_DEFINITION);
	const [saved, setSaved] = useState(false);
	const [definition, setDefinition] = useState<AutomationRuleDefinition>(() => structuredClone(seed));
	const [error, setError] = useState<string | null>(null);
	const [testError, setTestError] = useState<string | null>(null);
	const [test, setTest] = useState<AutomationRuleTest | null>(null);
	const [acknowledgedZero, setAcknowledgedZero] = useState(false);
	const [restoreTestFocus, setRestoreTestFocus] = useState(false);
	const dryRunIdentity = useRef(new CreateOperationIdentity());
	const testControl = useRef<HTMLButtonElement>(null);
	const testResult = useRef<HTMLDivElement>(null);
	const create = useCreateAutomationRule(mailboxId, onAccessRevoked);
	const update = useUpdateAutomationRule(mailboxId, onAccessRevoked);
	const dryRun = useDryRunAutomationRule(mailboxId, onAccessRevoked);
	const versionsQuery = useAutomationRuleVersions(mailboxId, rule?.id ?? null, onAccessRevoked);
	const testsQuery = useAutomationRuleTests(mailboxId, rule?.id ?? null, onAccessRevoked);
	const restore = useRestoreAutomationRuleVersion(mailboxId, onAccessRevoked);
	const enable = useSetAutomationRuleEnabled(mailboxId, onAccessRevoked);
	const toast = useKumoToastManager();
	const notice = useNotice();
	const [enabling, setEnabling] = useState(false);
	const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
	const pending = create.isPending || update.isPending || dryRun.isPending || restore.isPending || enabling;
	useEffect(() => {
		onPendingChange(pending);
	}, [onPendingChange, pending]);
	useEffect(() => () => onPendingChange(false), [onPendingChange]);
	const savedDraftCanonical = useMemo(() => rule?.draftDefinition
		? canonicalAutomationRuleDefinition(rule.draftDefinition)
		: null, [rule?.draftDefinition]);
	const editedCanonical = useMemo(() => {
		try {
			return canonicalAutomationRuleDefinition(definition);
		} catch {
			return null;
		}
	}, [definition]);
	const testReady = Boolean(
		rule &&
		rule.draftVersion !== null &&
		rule.draftDefinition &&
		savedDraftCanonical === editedCanonical,
	);
	useEffect(() => {
		if (!restoreTestFocus || pending) return;
		if (testResult.current) {
			testResult.current.focus({ preventScroll: true });
			testResult.current.scrollIntoView({ block: "nearest" });
		} else testControl.current?.focus();
		setRestoreTestFocus(false);
	}, [pending, restoreTestFocus]);

	const setCondition = (index: number, next: AutomationRuleCondition) => {
		setDefinition((current) => ({
			...current,
			conditions: next.kind === "every_incoming"
				? [next]
				: current.conditions.map((condition, at) => at === index ? next : condition),
		}));
		setTest(null);
	};
	useEffect(() => {
		dryRunIdentity.current.invalidate();
		setTest(null);
		setTestError(null);
		setAcknowledgedZero(false);
	}, [editedCanonical]);

	const validate = () => {
		try {
			const parsed = parseAutomationRuleDefinition(definition);
			setError(null);
			return parsed;
		} catch {
			setError("Complete every condition and action before saving or testing.");
			return null;
		}
	};

	const save = async () => {
		const parsed = validate();
		if (!parsed) return;
		try {
			const response = rule
				? await update.mutateAsync({ ruleId: rule.id, definition: parsed, expectedRevision: rule.revision })
				: await create.mutateAsync({ definition: parsed, expectedOrderRevision: orderRevision });
			setSaved(true);
			onSaved(response.rule.id);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "Rule could not be saved.");
		}
	};

	const runTest = async (acknowledgement = acknowledgedZero) => {
		const parsed = validate();
		if (!parsed) return;
		const command = {
			ruleId: rule?.id,
			ruleVersion: testReady ? rule?.draftVersion ?? undefined : undefined,
			definition: parsed,
			acknowledgedZero: acknowledgement,
			emailIds: preview?.ids,
		};
		const intent = automationDryRunIntent({ mailboxId, ...command });
		dryRunIdentity.current.invalidateIfIntentChanged(intent);
		const recovering = dryRunIdentity.current.hasActiveOperation();
		const operationId = dryRunIdentity.current.operationIdFor(intent);
		if (!recovering) setTest(null);
		setTestError(null);
		try {
			const response = await dryRun.mutateAsync({
				...command, operationId,
			});
			setTest(response.test);
			dryRunIdentity.current.invalidate();
			setTestError(null);
		} catch (caught) {
			const definitive =
				caught instanceof AutomationRulesApiError &&
				caught.status < 500 &&
				caught.code !== "UNAVAILABLE";
			const conflict = definitive && caught.code === "DRY_RUN_IDEMPOTENCY_CONFLICT";
			if (conflict) dryRunIdentity.current.invalidate();
			setTestError(definitive && !conflict ? caught.message : "The test could not finish. Test again.");
		} finally {
			setRestoreTestFocus(true);
		}
	};

	const selectionPreview = preview && definition.conditions.length === 1 &&
		definition.conditions[0].kind === "sender_address" &&
		definition.conditions[0].operator === "is_any_of" &&
		definition.conditions[0].values.length === senders.length &&
		definition.conditions[0].values.every((value) => senders.includes(value));

	const zeroUnconfirmed = Boolean(test && !test.matchedCount && !test.acknowledgedZero);
	const offerEnable = !zeroUnconfirmed && Boolean(selectionPreview || test);

	const enableRule = async () => {
		const parsed = validate();
		if (!parsed || enabling) return;
		setEnabling(true);
		try {
			const draft = testReady && rule ? rule : (rule
				? await update.mutateAsync({ ruleId: rule.id, definition: parsed, expectedRevision: rule.revision })
				: await create.mutateAsync({ definition: parsed, expectedOrderRevision: orderRevision })).rule;
			if (!testReady) onSaved(draft.id);
			if (draft.draftVersion === null) throw new Error("Save a draft before enabling this rule.");
			if (testReady && test && !test.matchedCount && !test.acknowledgedZero) return;
			if (!testReady || !test) {
				const operationId = dryRunIdentity.current.operationIdFor(automationDryRunIntent({
					mailboxId, ruleId: draft.id, ruleVersion: draft.draftVersion, definition: parsed, acknowledgedZero, emailIds: preview?.ids,
				}));
				const result = await dryRun.mutateAsync({ definition: parsed, ruleId: draft.id, ruleVersion: draft.draftVersion, acknowledgedZero, emailIds: preview?.ids, operationId });
				dryRunIdentity.current.invalidate();
				setTest(result.test);
				if (!result.test.matchedCount && !result.test.acknowledgedZero) return;
			}
			const { rule: activated } = await enable.mutateAsync({ ruleId: draft.id, expectedRevision: draft.revision, enabled: true });
			if (draft.state === "enabled" || preview) toast.add({ title: draft.state === "enabled" ? "Rule updated" : "Rule enabled" });
			else notice.done("Rule enabled", () => {
				void enable.mutateAsync({ ruleId: activated.id, expectedRevision: activated.revision, enabled: false }).then(
					() => toast.add({ title: "Rule disabled" }),
					() => toast.add({ title: "Couldn’t undo the rule", variant: "error" }),
				);
			});
			onClose();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "Rule could not be enabled.");
		} finally {
			setEnabling(false);
		}
	};

	const restoreVersion = (version: AutomationRuleVersion) => {
		if (!rule) return;
		ask({
			title: "Restore as Draft?",
			description: `This copy of “${rule.name}” becomes a new draft. The live rule stays as it is.`,
			confirmLabel: "Restore",
			action: () => restoreAsDraft(rule, version),
		});
	};
	const restoreAsDraft = async (rule: AutomationRule, version: AutomationRuleVersion) => {
		setError(null);
		setRestoringVersion(version.version);
		try {
			await restore.mutateAsync({
				ruleId: rule.id,
				version: version.version,
				expectedRevision: rule.revision,
			});
			onClose();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "Version could not be restored.");
		} finally {
			setRestoringVersion(null);
		}
	};

	return (
		<aside className="flex h-full min-h-0 w-full flex-col border-s border-kumo-line bg-kumo-base @5xl:w-[560px]" aria-label={rule ? `Edit ${rule.name}` : "Create rule"}>
			<header className="flex items-start justify-between gap-3 border-b border-kumo-line px-5 py-4">
				<div>
					<h2 className="font-semibold text-kumo-default">{rule ? "Edit Rule" : "New Rule"}</h2>
					<p className="mt-1 text-xs text-kumo-subtle">Changes stay in a draft until you test and enable them.</p>
				</div>
				<Button variant="ghost" shape="square" icon={<XIcon size={18} />} aria-label="Close rule editor" onClick={onClose} disabled={pending} />
			</header>
			<div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
				<fieldset disabled={pending} className="min-w-0 space-y-6 border-0 p-0">
					<Input label="Rule name" dir="auto" className="text-base sm:text-sm" maxLength={80} value={definition.name} onChange={(event) => { setDefinition({ ...definition, name: event.target.value }); setTest(null); }} placeholder="e.g. Vendor invoices" autoFocus />

					{preview && selectionPreview && <section aria-label="Rule preview" className="grid gap-1 border-b border-kumo-line pb-3 text-sm">
						<h3 className="font-medium">Preview From Your Selection</h3>
						<p className="text-kumo-subtle">{preview.ids.length} selected {preview.ids.length === 1 ? "conversation" : "conversations"} from {preview.senders.length === 1 ? "one sender" : `${preview.senders.length} senders`}.</p>
						<ul className="grid gap-2">{preview.senders.map((sender) => <li key={sender.address} className="min-w-0">
							<p className="flex gap-2"><span className="min-w-0 break-all font-medium">{sender.address}</span><span className="ms-auto shrink-0 text-kumo-subtle tabular-nums">{sender.count}</span></p>
							<BidiText as="p" text={sender.subject} className="truncate text-kumo-subtle" />
						</li>)}</ul>
					</section>}

					<fieldset className="min-w-0">
						<legend className="text-sm font-medium text-kumo-default">When incoming mail matches</legend>
						{definition.conditions.length > 1 && <Select className="mt-2 w-48" aria-label="Match" value={definition.match} onChange={(match) => setDefinition({ ...definition, match })} options={MATCH_OPTIONS} />}
						<div className="mt-3 space-y-3">
							{definition.conditions.map((condition, index) => (
								<div key={`${condition.kind}-${index}`} className="min-w-0 border-b border-kumo-line pb-3">
									<div className="flex gap-2">
										<Select className="flex-1" aria-label={`Condition ${index + 1} type`} value={condition.kind} onChange={(kind) => setCondition(index, conditionDefaults(kind))} options={CONDITION_KINDS} />
										{definition.conditions.length > 1 && <Button variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label={`Remove condition ${index + 1}`} onClick={() => setDefinition({ ...definition, conditions: definition.conditions.filter((_, at) => at !== index) })} />}
									</div>
									{condition.kind === "every_incoming" ? <p className="mt-2 rounded-md bg-kumo-warning-tint px-3 py-2 text-xs text-kumo-default"><strong>High impact:</strong> this rule will match every future incoming message.</p> : <ConditionFields condition={condition} onChange={(next) => setCondition(index, next)} />}
								</div>
							))}
							{definition.conditions.length < 10 && definition.conditions[0]?.kind !== "every_incoming" && <Button variant="secondary" icon={<PlusIcon size={16} />} onClick={() => setDefinition({ ...definition, conditions: [...definition.conditions, conditionDefaults("subject")] })}>Add condition</Button>}
						</div>
					</fieldset>

					<fieldset>
						<legend className="text-sm font-medium text-kumo-default">Then</legend>
						<p className="mt-2 text-sm text-kumo-default">Mark the Inbox conversation Done</p>
					</fieldset>

					<details className="rounded-md border border-kumo-line px-3 py-3">
						<summary className="cursor-pointer text-sm font-medium text-kumo-default">Advanced</summary>
						<div className="mt-3"><Switch label="Stop later rules when this one matches" checked={definition.stopProcessing} onCheckedChange={(stopProcessing) => setDefinition({ ...definition, stopProcessing })} /></div>
					</details>

					<section className="border-t border-kumo-line pt-5" aria-labelledby="dry-run-title">
						<div className="flex items-start justify-between gap-3">
							<div><h3 id="dry-run-title" className="text-sm font-medium text-kumo-default">Test This Rule</h3><p className="mt-1 text-xs leading-5 text-kumo-subtle">{preview ? `See which of the ${preview.ids.length} selected conversations match.` : "See which recent messages match."} Nothing will change.</p></div>
							<div className="shrink-0"><Button ref={testControl} variant="secondary" icon={<FlaskIcon size={16} />} onClick={() => void runTest()} loading={dryRun.isPending} disabled={pending}>Test</Button></div>
						</div>
						{saved && testReady && <p className="mt-2 text-xs font-medium text-kumo-success" role="status">Rule saved.</p>}
						{testError && <p className="mt-3 rounded-md bg-kumo-danger-tint px-3 py-2 text-sm text-kumo-danger" role="alert">{testError}</p>}
						{test && <div ref={testResult} tabIndex={-1} className="mt-3 rounded-md bg-kumo-tint p-3" role="status">
							<p className="flex items-center gap-2 text-sm font-medium text-kumo-default"><CheckCircleIcon size={18} aria-hidden="true" /> {testFacts(test)}</p>
							{test.samples.length > 0 && <ul aria-label="Example matches" className="mt-2 grid gap-1">
								{test.samples.slice(0, 5).map((sample) => <BidiText key={sample.messageId} as="li" text={sample.subject || sample.sender} className="truncate text-sm" />)}
							</ul>}
							{(test.evaluatedCount === 0 || test.matchedCount === 0) && (test.acknowledgedZero
								? <p className="mt-3 flex items-center gap-1.5 text-xs font-medium text-kumo-default"><CheckCircleIcon size={15} aria-hidden="true" /> {preview ? "None of the selected conversations matched." : "No recent messages matched."} You can enable the rule anyway.</p>
								: <div className="mt-3"><Checkbox label={`Enable even if ${preview ? "none of them match" : "no recent messages match"}`} checked={acknowledgedZero} disabled={dryRun.isPending} onCheckedChange={(checked) => { if (rule?.draftDefinition && rule.draftVersion !== null) dryRunIdentity.current.invalidateIfIntentChanged(automationDryRunIntent({ mailboxId, ruleId: rule.id, ruleVersion: rule.draftVersion, definition: rule.draftDefinition, acknowledgedZero: checked, emailIds: preview?.ids })); setAcknowledgedZero(checked); if (checked) void runTest(true); }} /></div>)}
						</div>}
					</section>
					{rule && <details className="rounded-md border border-kumo-line bg-kumo-tint px-3 py-3">
						<summary className="cursor-pointer text-sm font-medium text-kumo-default">Version and Test History</summary>
						<p className="mt-2 text-xs leading-5 text-kumo-subtle">Restoring a version makes it a new draft. The live rule stays as it is until you enable the draft.</p>
						{versionsQuery.isLoading || testsQuery.isLoading ? <RuleRowsSkeleton count={2} label="Loading history" /> : versionsQuery.isError || testsQuery.isError ? <ErrorState title="History Could Not Load" onRetry={() => { void versionsQuery.refetch(); void testsQuery.refetch(); }} retrying={versionsQuery.isRefetching || testsQuery.isRefetching} /> : <AutomationRuleHistory versions={versionsQuery.data?.versions ?? []} tests={testsQuery.data?.tests ?? []} onRestore={(version) => void restoreVersion(version)} restoringVersion={restoringVersion} />}
					</details>}
					{error && <p className="rounded-md bg-kumo-danger-tint px-3 py-2 text-sm text-kumo-danger" role="alert">{error}</p>}
				</fieldset>
			</div>
			<footer className="flex justify-end gap-2 border-t border-kumo-line px-5 py-4"><Button variant="secondary" onClick={onClose} disabled={pending}>Cancel</Button>{offerEnable
				? <Button onClick={() => void enableRule()} loading={enabling} disabled={pending}>Enable rule</Button>
				: <Button onClick={save} loading={create.isPending || update.isPending} disabled={pending}>Save draft</Button>}</footer>
		</aside>
	);
}

function ConditionFields({ condition, onChange }: { condition: Exclude<AutomationRuleCondition, { kind: "every_incoming" }>; onChange(next: AutomationRuleCondition): void }) {
	if (condition.kind === "attachment_presence") return <Select className="mt-2" aria-label="Attachment" value={condition.operator} onChange={(operator) => onChange({ ...condition, operator })} options={[{ value: "has", label: "Has an attachment" }, { value: "does_not_have", label: "Has no attachment" }]} />;
	const values = "values" in condition ? condition.values.join(", ") : condition.value;
	return <div className="mt-2 grid gap-2 sm:grid-cols-[180px_1fr]"><Select aria-label="Match" value={condition.operator} options={operatorOptions(condition.kind)} onChange={(operator) => { if (condition.kind === "sender_address") onChange({ ...condition, operator: operator as "is_any_of" | "is_not_any_of" }); else if (condition.kind === "sender_domain") onChange({ ...condition, operator: operator as "is_any_of" | "is_not_any_of" }); else if (condition.kind === "subject") onChange({ ...condition, operator: operator as typeof condition.operator }); else if (operator === "contains") onChange({ kind: "attachment_filename", operator, value: "" }); else onChange({ kind: "attachment_filename", operator: "ends_with_any", values: [""] }); }} /><Input aria-label={"values" in condition ? "Values" : "Value"} dir="auto" className="text-base sm:text-sm" value={values} onChange={(event) => { const value = event.target.value; if ("values" in condition) onChange({ ...condition, values: value.split(",").map((item) => item.trim()) } as AutomationRuleCondition); else onChange({ ...condition, value } as AutomationRuleCondition); }} placeholder={"values" in condition ? "Comma-separated values" : "Value"} /></div>;
}

export default function AutomationWorkspace({ mailboxId, mailbox, onAccessRevoked }: { mailboxId: string; mailbox?: Mailbox; onAccessRevoked(mailboxId: string): void }) {
	const [searchParams, setSearchParams] = useSearchParams();
	const navigate = useNavigate();
	const { state } = useLocation();
	const preview = (state as { ruleSelection?: RuleSelection } | null)?.ruleSelection;
	const ask = useConfirm();
	const tab = automationTabFromParams(searchParams);
	const selectedRuleId = searchParams.get("rule");
	const from = searchParams.get("from");
	const composing = searchParams.get("compose") === "new" || Boolean(from);
	const [runState, setRunState] = useState("");
	const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
	const [editorPending, setEditorPending] = useState(false);
	const rulesQuery = useAutomationRules(mailboxId, onAccessRevoked);
	const runsQuery = useAutomationRuns(mailboxId, runState, onAccessRevoked, tab === "runs");
	const selectedRunQuery = useAutomationRun(mailboxId, selectedRunId, onAccessRevoked);
	const reorder = useReorderAutomationRules(mailboxId, onAccessRevoked);
	const toggle = useSetAutomationRuleEnabled(mailboxId, onAccessRevoked);
	const archive = useArchiveAutomationRule(mailboxId, onAccessRevoked);
	const rules = rulesQuery.data?.rules ?? [];
	const orderedRules = rules.filter((rule) => rule.state !== "archived");
	const runs = runsQuery.data?.pages.flatMap((page) => page.runs) ?? [];
	const canManage = rulesQuery.data?.canManage ?? runsQuery.data?.pages[0]?.canManage ?? false;
	const selectedRule = rules.find((rule) => rule.id === selectedRuleId) ?? null;
	const editorOpen = canManage && Boolean(selectedRule || composing);
	const notice = useNotice();
	const closeEditor = () => { if (preview) { navigate(-1); return; } const next = paramsWithAutomationRule(searchParams, null); next.delete("from"); setSearchParams(next, { replace: true }); };
	useEffect(() => {
		if (rulesQuery.isSuccess && selectedRuleId && !selectedRule) {
			setSearchParams(paramsWithAutomationRule(searchParams, null), { replace: true });
		}
	}, [rulesQuery.isSuccess, searchParams, selectedRule, selectedRuleId, setSearchParams]);
	const failed = (error: unknown) => notice.failed("Couldn’t change the rule", error);
	const moveRule = (index: number, delta: number) => { const next = [...orderedRules]; const target = index + delta; if (target < 0 || target >= next.length || !rulesQuery.data) return; [next[index], next[target]] = [next[target]!, next[index]!]; reorder.mutate({ orderedRuleIds: next.map((rule) => rule.id), expectedOrderRevision: rulesQuery.data.orderRevision }, { onError: failed }); };
	const runStateLabel = RUN_STATES.find((option) => option.value === runState)?.label;

	return <div className="@container flex h-full min-h-0 bg-kumo-base"><main className={`flex min-w-0 flex-1 flex-col ${editorOpen ? "hidden @5xl:flex" : "flex"}`}><fieldset disabled={editorPending} className="contents">
		<header className="border-b border-kumo-line px-4 pt-3 sm:px-6">
			<p className="max-w-2xl text-sm text-kumo-subtle">Choose what happens to incoming mail that matches a rule. Sending stays with you.</p>
			{mailbox?.type === "SHARED" && <p className="mt-2 text-xs leading-5 text-kumo-subtle">These rules are shared by everyone with access to this mailbox. Changes affect future incoming messages for the whole mailbox.{!canManage && <strong className="ms-1 text-kumo-default">You have read-only access.</strong>}</p>}
			<div className="mt-2 flex min-h-11 items-end justify-between gap-3">
				<PageTabs tabs={MODE_TABS} active={tab} onTab={(value) => setSearchParams(paramsWithAutomationTab(searchParams, value === "runs" ? "runs" : "rules"))} />
				{tab === "rules" && canManage && orderedRules.length > 0 && <Button icon={<PlusIcon size={16} />} onClick={() => setSearchParams(paramsWithAutomationRule(searchParams, null, true))} className="mb-1.5 shrink-0">New rule</Button>}
			</div>
		</header>
		{tab === "rules" ? <section className="min-h-0 flex-1 overflow-y-auto" aria-label="Ordered rules">
			{rulesQuery.isLoading ? <RuleRowsSkeleton label="Loading rules" />
				: rulesQuery.isError ? <ErrorState title="Rules Could Not Load" onRetry={() => void rulesQuery.refetch()} retrying={rulesQuery.isRefetching} />
				: orderedRules.length === 0 ? <EmptyState icon={<LightningIcon size={20} />} title="Rules" description="Rules you make show here." action={canManage && <Button icon={<PlusIcon size={16} />} onClick={() => setSearchParams(paramsWithAutomationRule(searchParams, null, true))}>New rule</Button>} />
				: <ol>{orderedRules.map((rule, index) => {
					const definition = rule.draftDefinition ?? rule.activeDefinition;
					return <li key={rule.id} className="border-b border-kumo-line px-4 py-4 sm:px-6"><div className="flex flex-wrap items-start gap-3">
						<div className="min-w-0 flex-1">
							<div className="flex flex-wrap items-center gap-x-2 gap-y-1"><BidiText as="h2" text={rule.name} className="font-medium text-kumo-default" /><span className="text-xs text-kumo-subtle">{automationRuleStateLabel(rule.state)}</span></div>
							{definition && <p className="mt-1.5 text-sm leading-6 text-kumo-subtle">{describeAutomationDefinition(definition)}</p>}
							<div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-kumo-subtle">
								{definition?.stopProcessing && <span>Stops later rules</span>}
								{rule.lastRunAt && <span>Last run <Moment date={new Date(rule.lastRunAt)} /></span>}
								{rule.lastMatchedAt && <span>Last match <Moment date={new Date(rule.lastMatchedAt)} /></span>}
								<span>Updated <Moment date={new Date(rule.updatedAt)} /></span>
							</div>
						</div>
						{canManage && <div className="flex flex-wrap items-center gap-1">
							<Switch label="On" aria-label={`${rule.name} on`} checked={rule.state === "enabled"} disabled={toggle.isPending && toggle.variables?.ruleId === rule.id} onCheckedChange={(enabled) => toggle.mutate({ ruleId: rule.id, expectedRevision: rule.revision, enabled }, { onError: failed })} />
							<Button variant="ghost" shape="square" icon={<ArrowUpIcon size={16} />} aria-label={`Move ${rule.name} earlier`} className={index === 0 ? "invisible" : undefined} disabled={reorder.isPending} onClick={() => moveRule(index, -1)} />
							<Button variant="ghost" shape="square" icon={<ArrowDownIcon size={16} />} aria-label={`Move ${rule.name} later`} className={index === orderedRules.length - 1 ? "invisible" : undefined} disabled={reorder.isPending} onClick={() => moveRule(index, 1)} />
							<Button variant="secondary" onClick={() => setSearchParams(paramsWithAutomationRule(searchParams, rule.id))}>Edit</Button>
							<Button variant="ghost" onClick={() => ask({ title: "Remove Rule?", description: `“${rule.name}” stops running. Its history stays.`, confirmLabel: "Remove", action: () => archive.mutateAsync({ ruleId: rule.id, expectedRevision: rule.revision }) })}>Remove rule</Button>
						</div>}
					</div></li>;
				})}</ol>}
		</section> : <section className="min-h-0 flex-1 overflow-y-auto">
			<div className="flex items-center justify-between gap-3 border-b border-kumo-line px-4 py-3 sm:px-6">
				<Select className="w-56" aria-label="Status" value={runState} onChange={(next) => { setRunState(next); setSelectedRunId(null); }} options={RUN_STATES} />
				<Button variant="secondary" icon={<ArrowsClockwiseIcon size={16} />} loading={runsQuery.isRefetching && !runsQuery.isFetchingNextPage} onClick={() => void runsQuery.refetch().then((result) => { if (result.isError) notice.failed("Couldn’t refresh run history", result.error); })}>Refresh</Button>
			</div>
			{runsQuery.isLoading ? <RuleRowsSkeleton label="Loading run history" />
				: runsQuery.isError && !runsQuery.data ? <ErrorState title="Run History Could Not Load" onRetry={() => void runsQuery.refetch()} retrying={runsQuery.isRefetching} />
				: runs.length === 0 ? (runState ? <EmptyState icon={<ClockCounterClockwiseIcon size={20} />} title="No Matching Runs" description={`Showing ${runStateLabel} only.`} onClear={() => setRunState("")} /> : <EmptyState icon={<ClockCounterClockwiseIcon size={20} />} title="Run History" description="Matching incoming mail appears here." />)
				: <><ol>{runs.map((run) => {
					const facts = [
						run.matchedCount > 0 && `${run.matchedCount} ${run.matchedCount === 1 ? "rule" : "rules"} matched`,
						run.attemptCount > 1 && `${run.attemptCount} attempts`,
					].filter(Boolean).join(" · ");
					return <li key={run.id} className="border-b border-kumo-line px-4 py-4 sm:px-6">
						<div className="flex items-start justify-between gap-4">
							<div className="min-w-0">
								<div className="flex flex-wrap items-baseline gap-x-2"><span className="font-medium text-kumo-default">{automationRunStateLabel(run.state)}</span>{run.failureCategory && <span className="text-xs text-kumo-danger">{automationRunFailure(run.failureCategory)}</span>}</div>
								{run.message.state === "available" ? <Link to={run.message.href} className="mt-1 block truncate text-sm text-kumo-default hover:underline"><BidiText text={run.message.subject || NO_SUBJECT} /> · {run.message.sender}</Link> : <p className="mt-1 text-sm text-kumo-subtle">{run.message.label}</p>}
								{facts && <p className="mt-1 text-xs text-kumo-subtle">{facts}</p>}
							</div>
							<div className="flex shrink-0 flex-col items-end gap-2"><Moment className="text-xs text-kumo-subtle" date={new Date(run.completedAt ?? run.createdAt)} /><Button variant="ghost" onClick={() => setSelectedRunId((current) => current === run.id ? null : run.id)} aria-expanded={selectedRunId === run.id}>{selectedRunId === run.id ? "Hide details" : "View details"}</Button></div>
						</div>
						{selectedRunId === run.id && (selectedRunQuery.isLoading ? <div className="mt-4"><RuleRowsSkeleton count={1} label="Loading run details" /></div>
							: selectedRunQuery.isError ? <ErrorState title="Run Details Could Not Load" onRetry={() => void selectedRunQuery.refetch()} retrying={selectedRunQuery.isRefetching} />
							: selectedRunQuery.data ? <AutomationRunDetails run={selectedRunQuery.data.run} /> : null)}
					</li>;
				})}</ol>
				{runsQuery.isFetchNextPageError ? <ErrorState title="Older Runs Could Not Load" onRetry={() => void runsQuery.fetchNextPage({ cancelRefetch: false })} retrying={runsQuery.isFetchingNextPage} />
					: runsQuery.hasNextPage && <div className="flex justify-center px-4 py-4"><Button variant="secondary" onClick={() => void runsQuery.fetchNextPage({ cancelRefetch: false })} loading={runsQuery.isFetchingNextPage} disabled={runsQuery.isFetchingNextPage}>Load older runs</Button></div>}</>}
		</section>}
	</fieldset></main>{editorOpen && <AutomationRuleEditor key={preview ? "selection" : selectedRule?.id ?? "new"} mailboxId={mailboxId} orderRevision={rulesQuery.data?.orderRevision ?? 0} from={from} preview={preview} onSaved={(id) => {
		const next = paramsWithAutomationRule(searchParams, id);
		if (!preview) next.delete("from");
		setSearchParams(next, { replace: true, state });
	}} rule={selectedRule} onClose={closeEditor} onPendingChange={setEditorPending} onAccessRevoked={onAccessRevoked} />}</div>;
}
