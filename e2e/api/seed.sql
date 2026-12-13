insert into app_users (id, name, initials) values ('vyacheslav', 'Test', 'T');
insert into user_profiles (user_id, workouts_per_week) values ('vyacheslav', 1);
insert into exercise_library (id, name, muscle_group, equipment)
  values ('bench-press', 'Жим лёжа', 'Грудь', 'barbell');
insert into programs (id, user_id, name) values ('sample', 'vyacheslav', 'Test');
insert into program_days (id, program_id, day_key, name, label, sort_order)
  values ('base', 'sample', 'A', 'A', 'A', 1);
insert into program_exercises (id, program_day_id, exercise_id, sort_order, sets_count, rep_min, rep_max, target_weight)
  values ('base-press', 'base', 'bench-press', 1, 3, 8, 10, 50);
insert into planned_workouts (id, user_id, scheduled_date, status, workout_day_id, workout_day_name)
  values ('e2e-day', 'vyacheslav', current_date, 'generated', 'base', 'Test A');
insert into planned_workout_exercises (id, planned_workout_id, exercise_id, sort_order, sets_count, rep_min, rep_max, target_weight)
  values ('planned-press', 'e2e-day', 'bench-press', 1, 3, 8, 10, 47.5);
