ALTER TABLE puzzle_attempts
    ADD COLUMN awaiting_continue BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN paid_round BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE economy_ledger DROP CONSTRAINT economy_ledger_event_type_check;
ALTER TABLE economy_ledger ADD CONSTRAINT economy_ledger_event_type_check
    CHECK (event_type IN ('level_reward','flawless_reward','bonus_reward',
                         'wrong_check','wrong_letter','shop_purchase','hint_reveal',
                         'level_replay','round_continue','star_reward'));
