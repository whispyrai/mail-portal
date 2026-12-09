import { Button, Textarea, useKumoToastManager } from "@cloudflare/kumo";
import { useMutation } from "@tanstack/react-query";
import type { FormEvent, ReactNode } from "react";

export function Section({ heading, description, children }: { heading: string; description?: string; children: ReactNode }) {
	return <section className="grid gap-3 border-b border-kumo-line py-5 last:border-0">
		<div><h2 className="text-base font-semibold">{heading}</h2>{description && <p className="mt-1 text-sm text-kumo-subtle">{description}</p>}</div>
		{children}
	</section>;
}

export function SubmitForm({ submit, saved, label = "Save", children, cancel, stickyActions = false }: { submit(data: FormData): Promise<unknown>; saved?: string; label?: string; children: ReactNode; cancel?: () => void; stickyActions?: boolean }) {
	const toast = useKumoToastManager();
	const change = useMutation({ mutationFn: submit, onSuccess: () => { if (saved) toast.add({ title: saved, timeout: 3500 }); } });
	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		change.mutate(new FormData(event.currentTarget));
	};
	// With stickyActions (a long form in a dialog) the fields scroll in their own area that ends above the buttons,
	// so the buttons never sit over a field.
	return <form className={`min-w-0 gap-4 ${stickyActions ? "flex min-h-0 flex-col" : "grid"}`} onSubmit={onSubmit}>
		<div className={stickyActions ? "-mx-1 min-h-0 overflow-y-auto px-1 py-1" : "contents"}>
			<fieldset disabled={change.isPending} className="grid min-w-0 gap-3">{children}</fieldset>
		</div>
		{change.error && <p role="alert" className="text-sm text-kumo-danger">{change.error.message}</p>}
		<div className="flex shrink-0 flex-col-reverse gap-2 sm:flex-row">
			{cancel && <Button variant="secondary" className="w-full sm:w-auto" type="button" disabled={change.isPending} onClick={cancel}>Cancel</Button>}
			<Button variant="primary" className="w-full sm:w-auto" type="submit" loading={change.isPending} disabled={change.isPending}>{label}</Button>
		</div>
	</form>;
}

export function TextFields<T extends Record<string, string>>({ fields, values, onEdit }: { fields: ReadonlyArray<readonly [keyof T & string, string, number]>; values: T; onEdit?: (name: keyof T & string, value: string) => void }) {
	// Each box opens tall enough for what it holds and keeps that height while typing, so the field under it never
	// moves away from a click; longer text scrolls inside the box.
	return <>{fields.map(([name, label, maxLength]) =>
		<Textarea key={name} name={name} label={label} aria-label={label} defaultValue={values[name]} maxLength={maxLength} dir="auto" rows={rowsFor(values[name])} onValueChange={onEdit && ((value) => onEdit(name, value))} />)}</>;
}

/** Lines a text needs at about 40 characters a line, between 2 and 8. */
function rowsFor(text = "") {
	const lines = text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 40)), 0);
	return Math.min(8, Math.max(2, lines + 1));
}

export function fieldsFrom<T extends string>(data: FormData, fields: readonly (readonly [T, string, number])[]) {
	return Object.fromEntries(fields.map(([name]) => [name, String(data.get(name) ?? "")])) as Record<T, string>;
}
