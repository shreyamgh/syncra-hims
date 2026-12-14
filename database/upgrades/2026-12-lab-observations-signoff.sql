-- =============================================================================
--  Upgrade: structured lab observations and the go-live sign-off of lab reference ranges
--
--  Brings a database created from an earlier database/init-schema.sql up to date. Moves the
--  per-parameter lab values from clinical.service_order.result_values (JSON) into
--  clinical.lab_observation (one row each), then drops the JSON column. Run once, as the schema
--  owner, after the earlier upgrade scripts:
--    docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" \
--      -d "$POSTGRES_DB" -f /syncra/database/upgrades/2026-12-lab-observations-signoff.sql'
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Each reported value of a laboratory test, one row per parameter: the structured result kept
-- alongside the order's summary. It records the value (numeric, or text such as a smear finding),
-- its unit, the reference interval applied to this patient, and the flag with how it was set:
--   RANGE   computed by the Patient Service from the parameter's interval / critical limits
--   RAISED  the technician chose a more severe flag than the computed one
--   MANUAL  no interval applied (a child, a value in another unit, a text value), flag set by hand
-- Values are recorded once, when the order is reported, and are never edited or deleted.
CREATE TABLE clinical.lab_observation (
    id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    service_order_id uuid          NOT NULL REFERENCES clinical.service_order (id),
    patient_id       uuid          NOT NULL REFERENCES patient.patient (id),
    seq              smallint      NOT NULL CHECK (seq BETWEEN 1 AND 200),
    analyte_id       uuid          REFERENCES clinical.lab_analyte (id),
    code             varchar(16)   CHECK (code ~ '^[A-Za-z0-9_.-]{1,16}$'),
    name             varchar(100)  NOT NULL,
    value_numeric    numeric(14,4),
    value_text       varchar(500),
    unit             varchar(20),
    ref_low          numeric(12,4),
    ref_high         numeric(12,4),
    reference_range  varchar(60),
    flag             char(1)       CHECK (flag IN ('N', 'L', 'H', 'A', 'C')),
    flag_source      varchar(8)    CHECK (flag_source IN ('RANGE', 'RAISED', 'MANUAL')),
    observed_at      timestamptz,
    reported_by      uuid          NOT NULL REFERENCES core.staff (id),
    reported_at      timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT lab_observation_seq_uq UNIQUE (service_order_id, seq),
    CONSTRAINT lab_observation_has_value CHECK (value_numeric IS NOT NULL OR coalesce(btrim(value_text), '') <> ''),
    CONSTRAINT lab_observation_flag_source CHECK ((flag IS NULL) = (flag_source IS NULL)),
    CONSTRAINT lab_observation_ref_order CHECK (ref_low IS NULL OR ref_high IS NULL OR ref_low <= ref_high)
);
COMMENT ON TABLE clinical.lab_observation IS
    'Structured lab results, one row per parameter (code, value, unit, interval applied, flag). Final once reported';
COMMENT ON COLUMN clinical.lab_observation.observed_at IS 'When the sample was collected (the time the value describes)';
CREATE INDEX lab_observation_order_idx ON clinical.lab_observation (service_order_id);
CREATE INDEX lab_observation_patient_code_idx ON clinical.lab_observation (patient_id, code, reported_at DESC);


-- Values already reported (before the guard exists: these orders are REPORTED).
INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, analyte_id, code, name, value_numeric,
                                      value_text, unit, ref_low, ref_high, reference_range, flag, flag_source,
                                      observed_at, reported_by, reported_at)
SELECT o.id, o.patient_id, v.ord::smallint, a.id, NULLIF(v.val->>'code', ''),
       COALESCE(NULLIF(v.val->>'name', ''), NULLIF(v.val->>'code', ''), 'Value'),
       CASE WHEN jsonb_typeof(v.val->'value') = 'number' THEN (v.val->>'value')::numeric END,
       NULLIF(btrim(v.val->>'text'), ''),
       NULLIF(v.val->>'unit', ''),
       (regexp_match(v.val->>'referenceRange', '^\s*(-?\d+(?:\.\d+)?)\s*[-–]\s*-?\d+(?:\.\d+)?\s*$'))[1]::numeric,
       (regexp_match(v.val->>'referenceRange', '^\s*-?\d+(?:\.\d+)?\s*[-–]\s*(-?\d+(?:\.\d+)?)\s*$'))[1]::numeric,
       left(NULLIF(v.val->>'referenceRange', ''), 60),
       NULLIF(v.val->>'flag', ''),
       CASE WHEN NULLIF(v.val->>'flag', '') IS NULL THEN NULL
            WHEN NULLIF(v.val->>'referenceRange', '') IS NOT NULL THEN 'RANGE' ELSE 'MANUAL' END,
       o.sample_collected_at, COALESCE(o.reported_by, o.ordered_by), COALESCE(o.completed_at, o.updated_at)
FROM clinical.service_order AS o
CROSS JOIN LATERAL jsonb_array_elements(o.result_values) WITH ORDINALITY AS v (val, ord)
LEFT JOIN clinical.lab_analyte AS a ON a.service_id = o.service_id AND a.code = v.val->>'code'
WHERE o.result_values IS NOT NULL AND o.order_type = 'LABORATORY'
  AND (jsonb_typeof(v.val->'value') = 'number' OR btrim(COALESCE(v.val->>'text', '')) <> '');

ALTER TABLE clinical.service_order DROP COLUMN result_values;
COMMENT ON COLUMN clinical.service_order.result_summary IS
    'Free-text result (the structured per-parameter values are rows of clinical.lab_observation)';

CREATE FUNCTION clinical.guard_lab_observation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_order clinical.service_order%ROWTYPE;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Reported lab values are final and cannot be changed or removed' USING ERRCODE = 'SYN01';
    END IF;
    SELECT * INTO v_order FROM clinical.service_order WHERE id = NEW.service_order_id;
    IF v_order.order_type <> 'LABORATORY' THEN
        RAISE EXCEPTION 'Only laboratory orders have per-parameter values' USING ERRCODE = 'SYN04';
    END IF;
    IF v_order.patient_id <> NEW.patient_id THEN
        RAISE EXCEPTION 'The value belongs to the order''s patient' USING ERRCODE = 'SYN04';
    END IF;
    IF v_order.status NOT IN ('SAMPLE_COLLECTED', 'IN_PROGRESS') THEN
        RAISE EXCEPTION 'Order is %: values are recorded once, when its collected sample is reported',
            lower(v_order.status) USING ERRCODE = 'SYN01';
    END IF;
    IF NEW.analyte_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM clinical.lab_analyte AS a WHERE a.id = NEW.analyte_id AND a.service_id = v_order.service_id) THEN
        RAISE EXCEPTION 'Parameter % is not part of this test', NEW.code USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_lab_observation_guard
    BEFORE INSERT OR UPDATE OR DELETE ON clinical.lab_observation
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_lab_observation();

-- Go-live sign-off of the laboratory's reference intervals and critical limits (NABL / ISO 15189).
-- The seeded intervals are starter values: before the hospital goes live, the laboratory's
-- director or quality manager reviews them against the lab's own validated, method-specific
-- intervals and signs off. A sign-off records who signed, on what authority, and a fingerprint of
-- every interval and limit at that moment; any later change leaves it on record but no longer
-- current, so the ranges must be signed off again. Nothing is ever marked reviewed automatically.
CREATE FUNCTION clinical.lab_range_fingerprint() RETURNS varchar
LANGUAGE sql STABLE AS $$
    SELECT md5(COALESCE(string_agg(concat_ws('|', s.code, a.code, a.unit, a.ref_low, a.ref_high, a.ref_low_female,
                                             a.ref_high_female, a.critical_low, a.critical_high, a.is_active),
                                   ';' ORDER BY s.code, a.code), ''))
    FROM clinical.lab_analyte AS a JOIN billing.service AS s ON s.id = a.service_id
$$;
COMMENT ON FUNCTION clinical.lab_range_fingerprint() IS
    'md5 of every lab parameter''s unit, intervals, critical limits and active flag (what a go-live sign-off covers)';

CREATE TABLE clinical.lab_range_signoff (
    id                    uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    fingerprint           varchar(32)  NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{32}$'),
    parameters            smallint     NOT NULL CHECK (parameters >= 0),
    signatory_name        varchar(150) NOT NULL CHECK (btrim(signatory_name) <> ''),
    signatory_designation varchar(100) NOT NULL CHECK (btrim(signatory_designation) <> ''),
    authority_reference   varchar(200) NOT NULL CHECK (btrim(authority_reference) <> ''),
    note                  varchar(500),
    recorded_by           varchar(64)  NOT NULL,
    recorded_at           timestamptz  NOT NULL DEFAULT now()
);
COMMENT ON TABLE clinical.lab_range_signoff IS
    'Go-live sign-offs of the lab reference intervals: signatory, authority (e.g. SOP / validation report), fingerprint of what was signed';

CREATE FUNCTION clinical.stamp_lab_range_signoff() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    -- A sign-off always describes the intervals in the database at the moment it is recorded.
    NEW.fingerprint := clinical.lab_range_fingerprint();
    NEW.parameters := (SELECT count(*) FROM clinical.lab_analyte WHERE is_active);
    NEW.recorded_at := now();
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_lab_range_signoff_stamp
    BEFORE INSERT ON clinical.lab_range_signoff
    FOR EACH ROW EXECUTE FUNCTION clinical.stamp_lab_range_signoff();
CREATE TRIGGER trg_lab_range_signoff_final
    BEFORE UPDATE OR DELETE ON clinical.lab_range_signoff
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

CREATE FUNCTION audit.log_lab_range_signoff() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, service, details)
    VALUES (NEW.recorded_by, 'CREATE', 'lab_range_signoff', NEW.id::text, audit.source_service(),
            jsonb_build_object('parameters', NEW.parameters, 'fingerprint', NEW.fingerprint));
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_lab_range_signoff_audit
    AFTER INSERT ON clinical.lab_range_signoff
    FOR EACH ROW EXECUTE FUNCTION audit.log_lab_range_signoff();

COMMIT;
