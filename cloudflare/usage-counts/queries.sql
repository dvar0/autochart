-- Questions worth asking the counts. Run one with
--   npx wrangler d1 execute autochart-usage --remote --command "<query>"
-- or paste it into the D1 console in the Cloudflare dashboard.

-- Browsers that had the browser version open, per day (DNT and opted-out browsers aren't in it).
SELECT day, SUM(n) AS browsers FROM counts
WHERE event = 'active' AND day >= date('now', '-30 days')
GROUP BY day ORDER BY day;

-- Desktop installs that used the app, per day (the notice answered, counts on).
SELECT day, SUM(n) AS installs FROM counts
WHERE event = 'active' AND json_extract(fields, '$.app') = 'desktop'
  AND day >= date('now', '-30 days')
GROUP BY day ORDER BY day;

-- Charts made per day, last two weeks (web and desktop together).
SELECT day, SUM(n) AS charts FROM counts
WHERE event = 'generate_finished' AND day >= date('now', '-14 days')
GROUP BY day ORDER BY day;

-- Desktop vs web, per day.
SELECT day, COALESCE(json_extract(fields, '$.app'), 'web') AS app, SUM(n) AS charts
FROM counts WHERE event = 'generate_finished'
GROUP BY day, app ORDER BY day;

-- How often runs finish, fail, or get cut short.
SELECT event, SUM(n) AS n FROM counts
WHERE event IN ('generate_started', 'generate_finished', 'generate_failed', 'run_interrupted')
GROUP BY event;

-- Charts by part, difficulty and model: what to train next. Missing part is
-- guitar, missing app is web (old rows).
SELECT COALESCE(json_extract(fields, '$.app'), 'web') AS app,
  COALESCE(json_extract(fields, '$.part'), 'guitar') AS part,
  COALESCE(json_extract(fields, '$.difficulty'), 'expert') AS difficulty,
  json_extract(fields, '$.model') AS model, SUM(n) AS n
FROM counts WHERE event = 'generate_finished'
GROUP BY app, part, difficulty, model ORDER BY n DESC;

-- Failures by part, stage and reason.
SELECT COALESCE(json_extract(fields, '$.part'), 'guitar') AS part,
  json_extract(fields, '$.stage') AS stage, json_extract(fields, '$.reason') AS reason,
  SUM(n) AS n
FROM counts WHERE event IN ('generate_failed', 'inpaint_failed')
GROUP BY part, stage, reason ORDER BY n DESC;

-- Failures by reason and stage.
SELECT json_extract(fields, '$.reason') AS reason, json_extract(fields, '$.stage') AS stage, SUM(n) AS n
FROM counts WHERE event IN ('generate_failed', 'inpaint_failed')
GROUP BY reason, stage ORDER BY n DESC;

-- Runs cut short: stopped, the tab closed, or the tab crashed (likely out of memory).
SELECT json_extract(fields, '$.how') AS how, json_extract(fields, '$.stage') AS stage,
  json_extract(fields, '$.device') AS device, json_extract(fields, '$.engine') AS engine,
  json_extract(fields, '$.length') AS length, SUM(n) AS n
FROM counts WHERE event = 'run_interrupted'
GROUP BY how, stage, device, engine, length ORDER BY n DESC;

-- WebGPU or CPU, phone or desktop, by browser, for finished runs.
SELECT json_extract(fields, '$.browser') AS browser, json_extract(fields, '$.device') AS device,
  json_extract(fields, '$.engine') AS engine, SUM(n) AS n
FROM counts WHERE event = 'generate_finished'
GROUP BY browser, device, engine ORDER BY n DESC;

-- How long runs take, by engine.
SELECT json_extract(fields, '$.engine') AS engine, json_extract(fields, '$.minutes') AS minutes, SUM(n) AS n
FROM counts WHERE event = 'generate_finished'
GROUP BY engine, minutes ORDER BY engine, minutes;

-- What gets exported, per part, difficulty and where the take came from:
-- the share edited or inpainted per part and difficulty is the key training
-- signal.
SELECT COALESCE(json_extract(fields, '$.app'), 'web') AS app,
  COALESCE(json_extract(fields, '$.part'), 'guitar') AS part,
  COALESCE(json_extract(fields, '$.difficulty'), 'expert') AS difficulty,
  json_extract(fields, '$.source') AS source, SUM(n) AS n
FROM counts WHERE event = 'take_exported'
GROUP BY app, part, difficulty, source ORDER BY n DESC;

-- How much people edit, per part and difficulty.
SELECT COALESCE(json_extract(fields, '$.part'), 'guitar') AS part,
  COALESCE(json_extract(fields, '$.difficulty'), 'expert') AS difficulty,
  json_extract(fields, '$.changes') AS changes, SUM(n) AS n
FROM counts WHERE event = 'edit_saved'
GROUP BY part, difficulty, changes ORDER BY n DESC;

-- Vocals lyrics: the language and where the words came from.
SELECT json_extract(fields, '$.kind') AS kind, json_extract(fields, '$.language') AS language,
  json_extract(fields, '$.lyrics') AS lyrics, SUM(n) AS n
FROM counts WHERE event = 'vocals_lyrics'
GROUP BY kind, language, lyrics ORDER BY n DESC;

-- Share of finished charts that get exported.
SELECT
  (SELECT SUM(n) FROM counts WHERE event = 'exported') * 1.0 /
  (SELECT SUM(n) FROM counts WHERE event = 'generate_finished') AS exported_share;

-- The Lite offer: shown, taken, declined.
SELECT event, SUM(n) AS n FROM counts WHERE event LIKE 'lite_%' GROUP BY event;

-- Recent feedback, newest first.
SELECT created, kind, client, version, os, lang, contact, text FROM feedback
ORDER BY created DESC LIMIT 200;

-- Feedback per day and kind, last 30 days.
SELECT substr(created, 1, 10) AS day, kind, COUNT(*) AS n FROM feedback
WHERE created >= strftime('%Y-%m-%dT%H:%MZ', 'now', '-30 days')
GROUP BY day, kind ORDER BY day;

-- Feedback by client and kind, all time.
SELECT client, kind, COUNT(*) AS n FROM feedback
GROUP BY client, kind ORDER BY n DESC;

-- Messages that left a reply contact, newest first.
SELECT created, contact, kind, client, text FROM feedback
WHERE contact != '' ORDER BY created DESC LIMIT 100;
