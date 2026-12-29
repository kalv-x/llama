-- One row per person, made before their first Checkout. Stripe is the source of everything about the subscription.
CREATE TABLE billing (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  stripe_customer_id TEXT NOT NULL UNIQUE,
  stripe_subscription_id TEXT,
  status TEXT,
  plan TEXT,
  amount INTEGER,
  currency TEXT,
  current_period_end INTEGER,
  cancel_at INTEGER,
  next_plan TEXT,
  next_amount INTEGER,
  next_change_at INTEGER,
  country TEXT NOT NULL,
  started_email_for TEXT,
  trial_email_for TEXT,
  renewal_email_for TEXT,
  trial_used_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX billing_by_period ON billing (status, current_period_end);
