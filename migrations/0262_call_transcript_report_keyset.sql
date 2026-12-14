-- Continue an ended call's report after an exact caption timestamp/id pair.
CREATE INDEX IF NOT EXISTS call_transcripts_report_keyset_idx
    ON call_transcripts (call_id, created_at, id);
