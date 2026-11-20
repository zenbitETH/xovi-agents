-- A wallet's own free reads, per UTC day.
--
-- Every wallet's first read of the day is free, whoever stands behind it. It is
-- counted here and not in `human_usage` because it is counted against the wallet,
-- and that table counts against the person: two tables because they answer two
-- questions, and a row in one never stands for a row in the other.
--
-- The column holds a keyed derivation of the address and never the address, under
-- the same key as the person's digest and over a separate input, so a copy of this
-- table on its own cannot be matched against addresses. Nothing else about the read
-- is stored: not the window, and not the time within the day. Rows past thirty days
-- are deleted on the request path, as the person's are.
--
-- The primary key is what makes the take one statement: the insert's
-- `ON CONFLICT (wallet_digest, window_day)` lands on it. Without it the statement does
-- not run at all, since Postgres refuses an ON CONFLICT that names no unique
-- constraint, and every wallet read would be refused; with it, forty sessions taking
-- one wallet's read at once were handed exactly one.
CREATE TABLE IF NOT EXISTS wallet_usage (
  wallet_digest  text    NOT NULL,
  window_day     date    NOT NULL,
  used           integer NOT NULL,
  PRIMARY KEY (wallet_digest, window_day)
);

-- The retention deletes by day on every free read, and the primary key leads with
-- the digest, so without this the delete reads the whole table each time, and this
-- table grows by one row a day for every keypair that takes a free read. On a scratch
-- Postgres 16 holding forty days of five thousand digests the delete planned a
-- sequential scan without it and an index scan with it. The nonce table carries the
-- same index for the same delete.
CREATE INDEX IF NOT EXISTS wallet_usage_window_day ON wallet_usage (window_day);
