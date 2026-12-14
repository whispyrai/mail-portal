-- One name per list: Done, Junk and Later were stored as archive, spam and snoozed. A saved view that names a list by
-- the old id (its folder filter or an in: in its search) names it by the list's own name, so it keeps showing the same
-- mail once the old ids stop being read.
UPDATE saved_views
SET filter_json = json_set(filter_json, '$.folder', CASE json_extract(filter_json, '$.folder')
		WHEN 'archive' THEN 'done' WHEN 'spam' THEN 'junk' WHEN 'snoozed' THEN 'later' END),
	updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
WHERE json_extract(filter_json, '$.folder') IN ('archive', 'spam', 'snoozed');

UPDATE saved_views
SET filter_json = json_set(filter_json, '$.searchQuery',
		replace(replace(replace(json_extract(filter_json, '$.searchQuery'), 'in:archive', 'in:done'), 'in:spam', 'in:junk'), 'in:snoozed', 'in:later')),
	updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
WHERE json_extract(filter_json, '$.searchQuery') LIKE '%in:archive%'
   OR json_extract(filter_json, '$.searchQuery') LIKE '%in:spam%'
   OR json_extract(filter_json, '$.searchQuery') LIKE '%in:snoozed%';
