-- SEA-HAF D1 database (binding DB). Applied by .github/workflows/cloudflare-setup.yml; safe to run again.
-- Ask SEA-HAF: questions viewers labelled in the chat (the topic they picked), for the weekly training of the topic classifier.
-- Only the question, the topic, the kind and the time: nothing about the viewer.
CREATE TABLE IF NOT EXISTS chat_feedback (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  t    TEXT NOT NULL,          -- ISO time (UTC)
  q    TEXT NOT NULL,          -- the question, 2-200 characters
  y    TEXT NOT NULL,          -- the topic the viewer picked
  kind TEXT NOT NULL           -- 'pick' / 'fix' (the viewer chose the topic), 'unsure' (the classifier's guess), 'collect' (collecting mode)
);
CREATE INDEX IF NOT EXISTS chat_feedback_t ON chat_feedback (t);
-- The admin's labels from the dev page (functions/api/label.js), one per question (qk = the question in lower case, without spaces).
-- y is a topic or 'skip'. Made on first use by the Functions as well (functions/_common.js ensure).
CREATE TABLE IF NOT EXISTS chat_label (
  qk TEXT PRIMARY KEY,
  q  TEXT NOT NULL,
  y  TEXT NOT NULL,
  t  TEXT NOT NULL
);
-- Topics suggested by the admin's local LLM (functions/api/suggest.js, scripts/chat_llm_label.mjs); shown on the labelling queue,
-- never a label by itself. Made on first use by the Functions as well.
CREATE TABLE IF NOT EXISTS chat_suggest (
  qk    TEXT PRIMARY KEY,
  y     TEXT NOT NULL,
  conf  REAL,
  model TEXT,
  t     TEXT NOT NULL
);
-- Questions written by the admin's local LLM (functions/api/generated.js, scripts/chat_llm_label.mjs --generate): training rows
-- only (exported as kind llmgen), never test questions. Made on first use by the Functions as well.
CREATE TABLE IF NOT EXISTS chat_gen (
  qk    TEXT PRIMARY KEY,
  q     TEXT NOT NULL,
  y     TEXT NOT NULL,
  model TEXT,
  t     TEXT NOT NULL
);
-- PM2.5 alerts on the phone (functions/api/push.js, scripts/push.mjs): one row a browser subscription. The push endpoint and its two
-- public keys (made by the browser for this site only), the location rounded to a 0.05° cell (about 5 km), the language, the time,
-- and whether an alert is out. Made on first use by the Function as well; a row is deleted when alerts are turned off or the
-- push service says the subscription has ended.
CREATE TABLE IF NOT EXISTS push_sub (
  endpoint TEXT PRIMARY KEY,
  p256dh   TEXT NOT NULL,
  auth     TEXT NOT NULL,
  lat      REAL NOT NULL,
  lon      REAL NOT NULL,
  lang     TEXT NOT NULL,
  t        TEXT NOT NULL,
  alerted  INTEGER NOT NULL DEFAULT 0,
  t_alert  TEXT,             -- last "ahead" alert (alerted bit 1)
  t_now    TEXT              -- last "now" alert (alerted bit 2)
);
-- Alerts for the viewer's saved places too ("My places"; owner, 3 Dec 2026): up to 10 a subscription, each a 0.05° cell with the
-- name the viewer gave it (at most 40 characters), with its own alert state as in push_sub. The page sends the whole list each
-- time it changes; rows go with their subscription.
CREATE TABLE IF NOT EXISTS push_place (
  endpoint TEXT NOT NULL,
  lat      REAL NOT NULL,
  lon      REAL NOT NULL,
  name     TEXT NOT NULL,
  alerted  INTEGER NOT NULL DEFAULT 0,
  t_alert  TEXT,
  t_now    TEXT,
  PRIMARY KEY (endpoint, lat, lon)
);
-- The viewers' feedback form (functions/api/contact.js; owner, 9 Dec 2026): the message, its kind, the name and e-mail address the
-- viewer chose to give (both optional), the page context the form showed before sending, the time, and whether it was e-mailed to
-- the owner (Resend). Rows older than a year are deleted. Made on first use by the Function as well.
CREATE TABLE IF NOT EXISTS contact (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  t      TEXT NOT NULL,
  kind   TEXT NOT NULL,    -- bug / data / idea / question / other
  msg    TEXT NOT NULL,    -- 5-2000 characters
  name   TEXT,
  email  TEXT,
  ctx    TEXT,             -- page address, area, time shown, map point, language, build
  lang   TEXT,
  mailed INTEGER NOT NULL DEFAULT 0
);
