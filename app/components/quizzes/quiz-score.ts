const points = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, useGrouping: false });
const totals = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false });

export const scorePoints = (value: number) => points.format(value);
export const scoreSummary = (score: number, total: number) =>
	`${totals.format(score)} / ${scorePoints(total)}${total > 0 ? ` · ${Math.round(score / total * 100)}%` : ""}`;
