-- Star and Labels are gone. A view that filtered on either no longer means what its name says, so it goes
-- (its create operation turns unavailable, as a user delete would). A view sorted by Star sorts by date.
UPDATE saved_view_create_operations
SET state = 'unavailable', updated_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
WHERE state IN ('active', 'superseded')
  AND view_id IN (
    SELECT id FROM saved_views
    WHERE json_type(filter_json, '$.isStarred') IS NOT NULL
       OR json_type(filter_json, '$.labelId') IS NOT NULL
       OR json_extract(filter_json, '$.searchQuery') LIKE '%is:starred%'
       OR json_extract(filter_json, '$.searchQuery') LIKE '%is:unstarred%'
  );

DELETE FROM saved_views
WHERE json_type(filter_json, '$.isStarred') IS NOT NULL
   OR json_type(filter_json, '$.labelId') IS NOT NULL
   OR json_extract(filter_json, '$.searchQuery') LIKE '%is:starred%'
   OR json_extract(filter_json, '$.searchQuery') LIKE '%is:unstarred%';

UPDATE saved_views SET sort_column = 'date' WHERE sort_column = 'starred';
