export function sqliteD1(database) {
	const bind = (query, args = []) => {
		const rows = () => {
			const changes = () => Number(database.prepare("SELECT total_changes() AS n").get().n);
			const before = changes();
			return { success: true, results: database.prepare(query).all(...args), meta: { changes: changes() - before } };
		};
		return {
			bind: (...values) => bind(query, values),
			async first() { return database.prepare(query).get(...args) ?? null; },
			async all() { return rows(); },
			async run() { return rows(); },
			async raw() {
				const statement = database.prepare(query);
				statement.setReturnArrays(true);
				return statement.all(...args);
			},
			rows,
		};
	};
	return {
		prepare: bind,
		async batch(items) {
			database.exec("BEGIN IMMEDIATE");
			try {
				const result = items.map((item) => item.rows());
				database.exec("COMMIT");
				return result;
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
		},
	};
}
