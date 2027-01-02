import { OPEN_STATES } from "./constants"

export const OPEN_INTAKE_SQL = `SELECT target_durable_id, json_extract(envelope, '$.provenance.device') AS device, state, admitted_by, ledger_id FROM deliveries
     WHERE state IN ${OPEN_STATES}`
