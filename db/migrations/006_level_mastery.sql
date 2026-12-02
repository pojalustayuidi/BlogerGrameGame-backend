ALTER TABLE level_progress ADD COLUMN best_stars SMALLINT NOT NULL DEFAULT 1
    CHECK (best_stars BETWEEN 1 AND 3);

UPDATE level_progress lp
SET best_stars = CASE
    WHEN EXISTS (SELECT 1 FROM puzzle_hint_reveals hr
                 WHERE hr.attempt_id = lp.completed_attempt_id) THEN 1
    WHEN lp.best_mistakes = 0 THEN 3
    ELSE 2
END;
