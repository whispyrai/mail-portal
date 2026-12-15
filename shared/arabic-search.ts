/** Arabic letter forms people type interchangeably, folded to one so either spelling finds the other. */
const FOLDS = [["أ", "ا"], ["إ", "ا"], ["آ", "ا"], ["ٱ", "ا"], ["ة", "ه"], ["ى", "ي"], ["ـ", ""]] as const;
/** The definite article and the particles that join it; the search index keeps it as its own word. */
const ARTICLES = ["وال", "بال", "فال", "كال", "لل", "ال"] as const;

/** The SQL twin of foldArabic, for the index triggers (a Durable Object's SQLite takes no custom functions). */
export function foldArabicSql(expr: string): string {
	let sql = `' ' || replace(replace(${expr}, char(10), ' '), '>', '> ')`;
	for (const [from, to] of FOLDS) sql = `replace(${sql}, '${from}', '${to}')`;
	for (const article of ARTICLES) sql = `replace(${sql}, ' ${article}', ' ${article} ')`;
	return sql;
}

/** Text as the search index holds it: letter forms folded, the article split off its word. */
export function foldArabic(text: string): string {
	let out = ` ${text.replaceAll("\n", " ").replaceAll(">", "> ")}`;
	for (const [from, to] of FOLDS) out = out.replaceAll(from, to);
	for (const article of ARTICLES) out = out.replaceAll(` ${article}`, ` ${article} `);
	return out.trim();
}

/** A search word as the index holds it; "القاهرة" also finds "بالقاهرة" because the article is dropped. */
export function foldArabicTerm(term: string): string {
	const folded = foldArabic(term);
	const [article, stem, ...rest] = folded.split(/\s+/);
	return !rest.length && stem && stem.length >= 2 && (ARTICLES as readonly string[]).includes(article) ? stem : folded;
}
