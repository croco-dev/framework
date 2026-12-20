export const executionsSchema = `
  create table if not exists executions (
    id varchar(26) primary key,
    type text not null,
    status text not null,
    payload json,
    result json,
    error json,
    attempts integer not null default 0,
    max_attempts integer not null default 1,
    created_at timestamp not null default now(),
    started_at timestamp,
    completed_at timestamp,
    scheduled_for timestamp,
    timeout bigint,
    idempotency_key varchar(255),
    request_fingerprint varchar(64),
    replay_of varchar(26),
    logs jsonb,
    parent_id varchar(26),
    metadata json,
    checkpoints json,
    progress json,
    continuation jsonb
  );
  create unique index if not exists executions_idempotency_key_idx on executions (idempotency_key);
`;
