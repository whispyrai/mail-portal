import { Pagination, Table } from "@cloudflare/kumo";
import { useState, type ReactNode } from "react";

type Column<T> = { label: string; width?: string; render(row: T): ReactNode };

export function RecordTable<T>({ rows, rowKey, columns, label, pageSize = 25, renderMobile }: { rows: T[]; rowKey(row: T): string; columns: Column<T>[]; label: string; pageSize?: number; renderMobile?: (row: T) => ReactNode }) {
	const [selectedPage, setPage] = useState(1);
	const page = Math.min(selectedPage, Math.max(1, Math.ceil(rows.length / pageSize)));
	const shown = rows.slice((page - 1) * pageSize, page * pageSize);
	if (!rows.length) return null;
	return <>
		<div className="hidden sm:block">
			<Table aria-label={label} layout="fixed">
				<Table.Header><Table.Row>{columns.map(({ label, width }) => <Table.Head key={label} className={width}>{label}</Table.Head>)}</Table.Row></Table.Header>
				<Table.Body>{shown.map((row) => <Table.Row key={rowKey(row)}>{columns.map((column) => <Table.Cell key={column.label} className="whitespace-normal break-words">{column.render(row)}</Table.Cell>)}</Table.Row>)}</Table.Body>
			</Table>
		</div>
		<ul aria-label={label} className="grid gap-2 sm:hidden">
			{shown.map((row) => <li key={rowKey(row)} className="rounded-lg border border-kumo-line p-3">
				{renderMobile ? renderMobile(row) : <dl className="grid min-w-0 gap-2">{columns.map((column) => <div key={column.label} className="min-w-0">
					<dt className="text-xs font-medium text-kumo-subtle">{column.label}</dt>
					<dd className="break-words text-sm">{column.render(row)}</dd>
				</div>)}</dl>}
			</li>)}
		</ul>
		{rows.length > pageSize && <Pagination className="mt-4 flex flex-wrap gap-2" page={page} setPage={setPage} perPage={pageSize} totalCount={rows.length}>
			<Pagination.Info /><Pagination.Controls controls="simple" />
		</Pagination>}
	</>;
}
