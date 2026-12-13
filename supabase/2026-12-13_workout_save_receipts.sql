-- #503. Храним подтверждение каждой принятой версии до удаления тренировки.
-- Запоздалый повтор старой версии не должен отменять последующее исправление.
create table if not exists public.workout_save_receipts (
  session_id text not null references public.workout_sessions(id) on delete cascade,
  fingerprint bytea not null,
  debrief jsonb not null,
  primary key (session_id, fingerprint)
);

-- Доступ нужен только серверу, браузер получает итог в ответе POST.
alter table public.workout_save_receipts enable row level security;
