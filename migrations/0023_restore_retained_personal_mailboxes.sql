UPDATE mailboxes
SET is_active = 1
WHERE type = 'PERSONAL'
  AND is_active = 0
  AND EXISTS (
    SELECT 1
    FROM users
    WHERE users.id = mailboxes.owner_user_id
      AND users.is_active = 0
      AND users.mailbox_address = mailboxes.id
      AND users.mailbox_address = mailboxes.address
  );
