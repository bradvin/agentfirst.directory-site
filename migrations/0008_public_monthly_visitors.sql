CREATE TABLE public_monthly_visitors (
  month TEXT NOT NULL PRIMARY KEY,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  unique_visitors INTEGER NOT NULL CHECK (unique_visitors BETWEEN 0 AND 9007199254740991),
  captured_at TEXT NOT NULL,
  CHECK (substr(period_start, 1, 7) = month AND period_start < period_end)
) STRICT;
