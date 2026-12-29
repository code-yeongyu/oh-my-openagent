// These are the original v1 statements, in their original order.
export const RECEIPT_DDL = [
  `CREATE TABLE receipts (
      principal TEXT NOT NULL,
      operation TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      args_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('prepared', 'completed', 'uncertain')),
      delivery_id TEXT,
      owner_instance TEXT NOT NULL,
      result TEXT,
      error_note TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (principal, operation, idempotency_key)
    )`,
  "CREATE INDEX receipts_expiry ON receipts (expires_at)",
] as const

// v19: a worker predating digest keys cannot claim a second slot for a caller-supplied key. Its unkeyed
// deliveries remain compatible: the gateway independently generated the UUID that names the row and its key.
export const RECEIPT_KEY_FORMAT = [
  `CREATE TRIGGER IF NOT EXISTS receipt_key_format BEFORE INSERT ON receipts
      WHEN NOT ((typeof(NEW.idempotency_key)='blob' AND length(NEW.idempotency_key)=32) OR
        (NEW.operation='deliver' AND NEW.delivery_id IS NOT NULL AND length(NEW.delivery_id)=36 AND
         NEW.delivery_id GLOB '????????-????-4???-[89ab]???-????????????' AND
         replace(NEW.delivery_id,'-','') NOT GLOB '*[^0-9a-f]*' AND
         NEW.idempotency_key='auto:'||NEW.delivery_id))
      BEGIN SELECT RAISE(ABORT,'explicit receipt keys require an upgraded writer'); END`,
] as const
