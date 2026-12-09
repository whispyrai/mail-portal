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
	return <form className="grid min-w-0 gap-4" onSubmit={onSubmit}>
		<fieldset disabled={change.isPending} className="grid min-w-0 gap-3">{children}</fieldset>
		{change.error && <p role="alert" className="text-sm text-kumo-danger">{change.error.message}</p>}
		<div className={`flex flex-col-reverse gap-2 sm:flex-row ${stickyActions ? "sticky bottom-0 bg-kumo-base py-2" : ""}`}>
			{cancel && <Button variant="secondary" className="w-full sm:w-auto" type="button" disabled={change.isPending} onClick={cancel}>Cancel</Button>}
			<Button variant="primary" className="w-full sm:w-auto" type="submit" loading={change.isPending} disabled={change.isPending}>{label}</Button>
		</div>
	</form>;
}

export function TextFields<T extends Record<string, string>>({ fields, values, onEdit }: { fields: ReadonlyArray<readonly [keyof T & string, string, number]>; values: T; onEdit?: (name: keyof T & string, value: string) => void }) {
	return <>{fields.map(([name, label, maxLength]) =>
		<Textarea key={name} name={name} label={label} aria-label={label} defaultValue={values[name]} maxLength={maxLength} dir="auto" rows={2} className="min-h-16 [field-sizing:content]" onValueChange={onEdit && ((value) => onEdit(name, value))} />)}</>;
}

export function fieldsFrom<T extends string>(data: FormData, fields: readonly (readonly [T, string, number])[]) {
	return Object.fromEntries(fields.map(([name]) => [name, String(data.get(name) ?? "")])) as Record<T, string>;
}
