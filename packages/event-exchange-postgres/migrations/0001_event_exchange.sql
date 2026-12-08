-- @code-sherpas/event-exchange-postgres — migration 0001.
--
-- Copy it, unchanged, into the application's own migrations, after the last one.
-- The library's tables live in a schema of their own, `event_exchange`, which the
-- application's ORM does not manage.
--
-- Why it starts by dropping the schema: Prisma Migrate empties only the schemas it
-- manages when it resets a database or its shadow database, and leaves this one in
-- place, so replaying the migrations would fail on `create schema`. Measured with
-- Prisma 7.8 and 7.10 on 2026-12-08. In production this migration runs once, before the
-- schema exists, and the drop does nothing.
drop schema if exists event_exchange cascade;
create schema event_exchange;

-- The publisher's log. Positions come from the sequence; a transaction that rolls back
-- leaves a gap, which is harmless.
create sequence event_exchange.published_event_position;

create table event_exchange.published_event (
  position bigint primary key,
  id uuid not null unique,
  type text not null,
  subject text not null,
  subject_version bigint not null,
  time timestamptz(3) not null,
  traceparent text not null,
  data jsonb not null
);
create index published_event_type_position on event_exchange.published_event (type, position);
create index published_event_time on event_exchange.published_event (time);

-- Each subscription, as its publisher keeps it.
create table event_exchange.publisher_subscription (
  id uuid primary key,
  subscriber text not null unique,
  types text[] not null,
  delivery_url text not null,
  registered_at_position bigint not null,
  accepted_up_to bigint not null,
  created_at timestamptz(3) not null,
  revision integer not null,
  state text not null check (state in ('initial-copy', 'active', 'stopped')),
  stale_reported boolean not null,
  failing_since timestamptz(3),
  next_attempt_at timestamptz(3),
  transient_failures integer not null,
  permanent_failures integer not null,
  long_failure_reported boolean not null,
  last_error text,
  stopped_at timestamptz(3)
);

-- Each subscription, as its subscriber keeps it. The receiving mark is never deleted
-- while the subscription exists, so a repeat is recognised.
create table event_exchange.subscriber_subscription (
  id uuid primary key,
  publisher text not null unique,
  types text[] not null,
  last_received_position bigint not null,
  revision integer not null,
  state text not null check (state in ('running', 'stopped')),
  failing_since timestamptz(3),
  next_attempt_at timestamptz(3),
  transient_failures integer not null,
  permanent_failures integer not null,
  long_failure_reported boolean not null,
  last_error text,
  stopped_at timestamptz(3)
);

-- The subscriber's inbox: what was received and is not processed yet. Processing an
-- event deletes it; unsubscribing deletes the inbox with the subscription.
create table event_exchange.received_event (
  subscription_id uuid not null references event_exchange.subscriber_subscription (id) on delete cascade,
  position bigint not null,
  id uuid not null,
  source text not null,
  type text not null,
  subject text not null,
  subject_version bigint not null,
  time timestamptz(3) not null,
  traceparent text not null,
  data jsonb not null,
  primary key (subscription_id, position)
);

-- The runner's lease, so one instance at a time delivers or processes.
create table event_exchange.lease (
  name text primary key,
  holder text not null,
  expires_at timestamptz(3) not null
);

-- When each periodic job last ran, such as the daily deletion of delivered events.
create table event_exchange.periodic_job (
  name text primary key,
  last_run_at timestamptz(3) not null
);

-- The machine-to-machine access token, encrypted, shared by every instance and deploy.
create table event_exchange.access_token (
  audience text primary key,
  ciphertext text not null,
  expires_at timestamptz(3) not null
);
