-- Trips are now kept as soon as they are made, so there is nothing to mark as saved.
DROP INDEX trips_by_user;
ALTER TABLE trips DROP COLUMN saved_at;
CREATE INDEX trips_by_user ON trips (user_id, start_date);

-- A plan that failed doesn't use up one of the person's monthly plans.
ALTER TABLE plan_requests ADD COLUMN counted INTEGER NOT NULL DEFAULT 1;
