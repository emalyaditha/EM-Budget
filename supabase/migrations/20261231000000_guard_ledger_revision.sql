-- The existing sync_complete_ledger upsert takes a row lock before this
-- trigger runs. Reject stale parents inside that same transaction so the
-- relational mirrors also roll back. Introduce after deploying new clients.
create or replace function public.guard_ledger_revision()
returns trigger language plpgsql set search_path = pg_catalog as $$
declare
  parent text := new.state ->> 'syncParent';
  previous text := old.state ->> 'syncRevision';
begin
  if previous is not null then
    if parent is distinct from previous or new.state ->> 'syncRevision' is null then
      raise exception 'Ledger changed on another device. Refresh before saving.';
    end if;
  elsif parent is not null then
    if parent not like 'legacy:%' then
      raise exception 'Ledger already exists. Refresh before saving.';
    end if;
    if substring(parent from 8)::timestamptz is distinct from old.updated_at then
      raise exception 'Ledger changed on another device. Refresh before saving.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists guard_ledger_revision on public.ledger_states;
create trigger guard_ledger_revision before update of state on public.ledger_states
for each row execute function public.guard_ledger_revision();
