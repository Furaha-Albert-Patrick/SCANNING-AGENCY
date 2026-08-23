-- Meridian Pivot: async check-in kiosk schema
-- Two tables, deliberately kept normalized so the "is this attendee already
-- checked in / already has a job in flight" question is always answered by
-- a single row lock on `attendees`, never by racing against `print_jobs`.

DROP TABLE IF EXISTS print_jobs;
DROP TABLE IF EXISTS attendees;

CREATE TABLE attendees (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name             TEXT NOT NULL,
  qr_code          TEXT NOT NULL UNIQUE,
  status           TEXT NOT NULL DEFAULT 'NOT_CHECKED_IN'
                     CHECK (status IN ('NOT_CHECKED_IN', 'PRINT_PENDING', 'CHECKED_IN')),
  -- points at the print job currently authorized to flip this attendee to
  -- CHECKED_IN. A webhook callback that doesn't match this id is stale/
  -- out-of-order and is ignored.
  active_print_job_id UUID,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE print_jobs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attendee_id    UUID NOT NULL REFERENCES attendees(id),
  status         TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED')),
  requested_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ
);

-- Only one job may be in flight per attendee at a time. This is a belt-
-- and-suspenders guard on top of the application-level row lock in
-- checkIn(): the DB itself will refuse a second concurrent PENDING job
-- for the same attendee.
CREATE UNIQUE INDEX one_pending_job_per_attendee
  ON print_jobs (attendee_id)
  WHERE status = 'PENDING';

CREATE INDEX idx_print_jobs_attendee ON print_jobs (attendee_id);



