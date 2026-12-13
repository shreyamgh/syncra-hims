-- =============================================================================
--  Upgrade: IPD nursing station (MAR, structured discharge summary, ward indents)
--
--  Brings a database created from an earlier database/init-schema.sql up to date.
--  New databases get all of this from init-schema.sql itself. Run once, as the schema
--  owner, inside one transaction:
--    docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" \
--      -d "$POSTGRES_DB" -f /syncra/database/upgrades/2026-12-ipd-nursing-station.sql'
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

-- Structured discharge summary on clinical notes (immutable once signed, like the text)
ALTER TABLE clinical.clinical_note ADD COLUMN sections jsonb;
ALTER TABLE clinical.clinical_note ADD CONSTRAINT note_sections_discharge_only CHECK (
    sections IS NULL OR (note_type = 'DISCHARGE_SUMMARY' AND jsonb_typeof(sections) = 'object'));
COMMENT ON COLUMN clinical.clinical_note.sections IS
    'DISCHARGE_SUMMARY only: {finalDiagnoses[], hospitalCourse, procedures[], conditionAtDischarge, dischargeMedications[], followUp}';
-- One structured discharge summary is drafted at a time per stay (amendments included)
CREATE UNIQUE INDEX clinical_note_one_summary_draft ON clinical.clinical_note (encounter_id)
    WHERE note_type = 'DISCHARGE_SUMMARY' AND sections IS NOT NULL AND signed_at IS NULL AND NOT is_entered_in_error;

CREATE OR REPLACE FUNCTION clinical.guard_signed_note() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.signed_at IS NOT NULL THEN
            RAISE EXCEPTION 'Signed clinical note % cannot be deleted', OLD.id USING ERRCODE = 'SYN01';
        END IF;
        RETURN OLD;
    END IF;
    -- Signed notes: only the entered-in-error flag may change
    IF OLD.signed_at IS NOT NULL
       AND (NEW.encounter_id, NEW.note_type, NEW.content, NEW.author_id, NEW.source,
            NEW.dictation_session_id, NEW.signed_at, NEW.amends_note_id, NEW.sections)
           IS DISTINCT FROM
           (OLD.encounter_id, OLD.note_type, OLD.content, OLD.author_id, OLD.source,
            OLD.dictation_session_id, OLD.signed_at, OLD.amends_note_id, OLD.sections) THEN
        RAISE EXCEPTION 'Signed clinical note % is immutable; record an amendment instead', OLD.id
            USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;

-- Medication Administration Record (MAR): every dose of an inpatient medicine given, or not
-- given with the reason, charted at the bedside against the prescription line. Rows are never
-- changed or deleted: a wrong entry is marked entered in error (with a reason) and charted again.
CREATE TABLE clinical.medication_administration (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    prescription_item_id uuid         NOT NULL REFERENCES clinical.prescription_item (id),
    encounter_id         uuid         NOT NULL,
    patient_id           uuid         NOT NULL,
    status               varchar(14)  NOT NULL CHECK (status IN ('GIVEN', 'HELD', 'REFUSED', 'MISSED', 'NOT_AVAILABLE')),
    administered_at      timestamptz  NOT NULL,
    dose_given           varchar(40),
    route                varchar(12)  CHECK (route IN (
                             'ORAL', 'IV', 'IM', 'SC', 'TOPICAL', 'INHALATION', 'NASAL', 'OPHTHALMIC',
                             'OTIC', 'RECTAL', 'VAGINAL', 'SUBLINGUAL', 'TRANSDERMAL', 'OTHER')),
    reason               varchar(300),
    administered_by      uuid         NOT NULL REFERENCES core.staff (id),
    recorded_by          varchar(64)  NOT NULL,
    recorded_at          timestamptz  NOT NULL DEFAULT now(),
    is_entered_in_error  boolean      NOT NULL DEFAULT false,
    error_reason         varchar(300),
    marked_in_error_by   varchar(64),
    CONSTRAINT mar_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT mar_reason_unless_given CHECK (status = 'GIVEN' OR reason IS NOT NULL),
    CONSTRAINT mar_not_in_future CHECK (administered_at <= recorded_at + interval '10 minutes'),
    CONSTRAINT mar_error_explained CHECK (
        is_entered_in_error = (error_reason IS NOT NULL AND marked_in_error_by IS NOT NULL))
);
COMMENT ON COLUMN clinical.medication_administration.administered_at IS
    'When the dose was given, or (not given) when it was due and the decision was made';
CREATE INDEX medication_administration_item_idx ON clinical.medication_administration (prescription_item_id, administered_at);
CREATE INDEX medication_administration_encounter_idx ON clinical.medication_administration (encounter_id, administered_at);

CREATE FUNCTION clinical.guard_medication_administration() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_rx   clinical.prescription%ROWTYPE;
    v_type varchar;
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT p.* INTO v_rx
        FROM clinical.prescription_item AS i JOIN clinical.prescription AS p ON p.id = i.prescription_id
        WHERE i.id = NEW.prescription_item_id;
        IF v_rx.status IS DISTINCT FROM 'ISSUED' THEN
            RAISE EXCEPTION 'Only doses of an issued prescription can be charted (prescription is %)', v_rx.status
                USING ERRCODE = 'SYN04';
        END IF;
        IF v_rx.encounter_id <> NEW.encounter_id THEN
            RAISE EXCEPTION 'The prescription belongs to another encounter' USING ERRCODE = 'SYN04';
        END IF;
        SELECT encounter_type INTO v_type FROM clinical.encounter WHERE id = NEW.encounter_id;
        IF v_type NOT IN ('IPD', 'DAYCARE', 'EMERGENCY') THEN
            RAISE EXCEPTION 'Doses are charted for inpatient, day-care and emergency encounters only'
                USING ERRCODE = 'SYN04';
        END IF;
        IF v_type = 'IPD' AND NOT EXISTS (
               SELECT 1 FROM ipd.admission
               WHERE encounter_id = NEW.encounter_id AND status IN ('ADMITTED', 'DISCHARGE_INITIATED')) THEN
            RAISE EXCEPTION 'The inpatient stay has ended: its medication record is closed' USING ERRCODE = 'SYN04';
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE: a charted dose can only be marked entered in error, once
    IF OLD.is_entered_in_error OR NOT NEW.is_entered_in_error
       OR (NEW.prescription_item_id, NEW.encounter_id, NEW.patient_id, NEW.status, NEW.administered_at,
           NEW.dose_given, NEW.route, NEW.reason, NEW.administered_by, NEW.recorded_by, NEW.recorded_at)
          IS DISTINCT FROM
          (OLD.prescription_item_id, OLD.encounter_id, OLD.patient_id, OLD.status, OLD.administered_at,
           OLD.dose_given, OLD.route, OLD.reason, OLD.administered_by, OLD.recorded_by, OLD.recorded_at) THEN
        RAISE EXCEPTION 'Charted dose % cannot be changed: mark it entered in error and chart it again', OLD.id
            USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_medication_administration_guard
    BEFORE INSERT OR UPDATE ON clinical.medication_administration
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_medication_administration();
CREATE TRIGGER trg_medication_administration_no_delete
    BEFORE DELETE ON clinical.medication_administration
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();


-- Ward issues are a new kind of stock movement
ALTER TABLE pharmacy.stock_movement DROP CONSTRAINT stock_movement_kind_check;
ALTER TABLE pharmacy.stock_movement ADD CONSTRAINT stock_movement_kind_check CHECK (kind IN (
    'RECEIPT', 'TRANSFER_OUT', 'TRANSFER_IN', 'DISPENSE', 'RETURN', 'WRITE_OFF', 'WARD_ISSUE'));

-- Some records are audited by trigger, so every write is traced whichever path made it (the API
-- or a SQL console). The actor is the login subject the application stores on the row; the
-- service is the connection's application_name.
CREATE FUNCTION audit.source_service() RETURNS varchar
LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(left(current_setting('application_name', true), 40), ''), 'database')
$$;

CREATE FUNCTION audit.log_medication_administration() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service, details)
    VALUES (CASE WHEN TG_OP = 'INSERT' THEN NEW.recorded_by ELSE NEW.marked_in_error_by END,
            CASE WHEN TG_OP = 'INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
            'medication_administration', NEW.id::text, NEW.patient_id, audit.source_service(),
            CASE WHEN TG_OP = 'INSERT'
                 THEN jsonb_build_object('status', NEW.status, 'prescriptionItemId', NEW.prescription_item_id)
                 ELSE jsonb_build_object('action', 'entered_in_error') END);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_medication_administration_audit
    AFTER INSERT OR UPDATE ON clinical.medication_administration
    FOR EACH ROW EXECUTE FUNCTION audit.log_medication_administration();

CREATE FUNCTION audit.log_ward_indent() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service, details)
    VALUES (CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by ELSE COALESCE(NEW.updated_by, NEW.created_by) END,
            CASE WHEN TG_OP = 'INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
            'ward_indent', NEW.indent_number,
            (SELECT patient_id FROM ipd.admission WHERE id = NEW.admission_id),
            audit.source_service(),
            jsonb_build_object('status', NEW.status)
              || CASE WHEN TG_OP = 'UPDATE' THEN jsonb_build_object('from', OLD.status) ELSE '{}'::jsonb END);
    RETURN NULL;
END
$$;


-- Ward indent: a ward asks the pharmacy for medicines and consumables, optionally for one bed
-- and the patient in it. DRAFT -> SUBMITTED -> ISSUED, or CANCELLED from DRAFT or SUBMITTED.
-- Medicines are issued FEFO out of the issuing store (WARD_ISSUE movements); consumables are
-- not stock-tracked, so only the quantity handed over is recorded.
CREATE TABLE pharmacy.ward_indent (
    id            uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    indent_number varchar(16)  NOT NULL UNIQUE DEFAULT core.next_document_number('IND'),
    ward_id       uuid         NOT NULL REFERENCES ipd.ward (id),
    bed_id        uuid         REFERENCES ipd.bed (id),
    admission_id  uuid         REFERENCES ipd.admission (id),
    store_id      uuid         NOT NULL REFERENCES pharmacy.store (id),
    priority      varchar(8)   NOT NULL DEFAULT 'ROUTINE' CHECK (priority IN ('ROUTINE', 'URGENT', 'STAT')),
    status        varchar(10)  NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SUBMITTED', 'ISSUED', 'CANCELLED')),
    remarks       varchar(300),
    raised_by     uuid         NOT NULL REFERENCES core.staff (id),
    submitted_at  timestamptz,
    issued_at     timestamptz,
    issued_by     uuid         REFERENCES core.staff (id),
    cancelled_at  timestamptz,
    cancel_reason varchar(300),
    version       bigint       NOT NULL DEFAULT 0,
    created_at    timestamptz  NOT NULL DEFAULT now(),
    created_by    varchar(64)  NOT NULL,
    updated_at    timestamptz  NOT NULL DEFAULT now(),
    updated_by    varchar(64),
    CONSTRAINT ward_indent_patient_has_bed CHECK (admission_id IS NULL OR bed_id IS NOT NULL),
    CONSTRAINT ward_indent_draft_unsent CHECK (status <> 'DRAFT' OR submitted_at IS NULL),
    CONSTRAINT ward_indent_sent CHECK (status NOT IN ('SUBMITTED', 'ISSUED') OR submitted_at IS NOT NULL),
    CONSTRAINT ward_indent_issue_recorded CHECK ((status = 'ISSUED') = (issued_at IS NOT NULL)
                                                 AND (issued_at IS NULL OR issued_by IS NOT NULL)),
    CONSTRAINT ward_indent_cancel_explained CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)
                                                   AND (cancelled_at IS NULL OR cancel_reason IS NOT NULL))
);
CREATE INDEX ward_indent_ward_idx ON pharmacy.ward_indent (ward_id, created_at DESC);
CREATE INDEX ward_indent_open_idx ON pharmacy.ward_indent (submitted_at) WHERE status = 'SUBMITTED';

CREATE TABLE pharmacy.ward_indent_line (
    id                 uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    indent_id          uuid          NOT NULL REFERENCES pharmacy.ward_indent (id),
    line_no            smallint      NOT NULL CHECK (line_no BETWEEN 1 AND 100),
    item_type          varchar(10)   NOT NULL CHECK (item_type IN ('DRUG', 'CONSUMABLE')),
    drug_id            uuid          REFERENCES pharmacy.drug (id),
    item_text          varchar(200)  NOT NULL CHECK (length(btrim(item_text)) > 0),
    unit               varchar(20),
    quantity_requested numeric(10,2) NOT NULL CHECK (quantity_requested > 0 AND quantity_requested <= 10000),
    quantity_issued    numeric(10,2) CHECK (quantity_issued >= 0 AND quantity_issued <= quantity_requested),
    remarks            varchar(200),
    CONSTRAINT ward_indent_line_uq UNIQUE (indent_id, line_no),
    CONSTRAINT ward_indent_line_drug CHECK ((item_type = 'DRUG') = (drug_id IS NOT NULL))
);
CREATE UNIQUE INDEX ward_indent_drug_once ON pharmacy.ward_indent_line (indent_id, drug_id) WHERE drug_id IS NOT NULL;

CREATE FUNCTION pharmacy.guard_ward_indent() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_ward  uuid;
    v_kind  varchar;
    v_lines integer;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (NEW.id, NEW.indent_number, NEW.created_at, NEW.created_by, NEW.raised_by)
           IS DISTINCT FROM (OLD.id, OLD.indent_number, OLD.created_at, OLD.created_by, OLD.raised_by) THEN
            RAISE EXCEPTION 'Indent % cannot be renumbered or reassigned', OLD.indent_number USING ERRCODE = 'SYN01';
        END IF;
        IF OLD.status IN ('ISSUED', 'CANCELLED') THEN
            RAISE EXCEPTION 'Indent % is %: it can no longer change', OLD.indent_number, OLD.status
                USING ERRCODE = 'SYN01';
        END IF;
        IF OLD.status = 'SUBMITTED' THEN
            IF (NEW.ward_id, NEW.bed_id, NEW.admission_id, NEW.store_id, NEW.priority, NEW.remarks, NEW.submitted_at)
               IS DISTINCT FROM
               (OLD.ward_id, OLD.bed_id, OLD.admission_id, OLD.store_id, OLD.priority, OLD.remarks, OLD.submitted_at)
               OR NEW.status NOT IN ('SUBMITTED', 'ISSUED', 'CANCELLED') THEN
                RAISE EXCEPTION 'Indent % has been sent to the pharmacy: it can only be issued or cancelled',
                    OLD.indent_number USING ERRCODE = 'SYN01';
            END IF;
        ELSIF NEW.status = 'ISSUED' THEN
            RAISE EXCEPTION 'Indent % must be submitted before it is issued', OLD.indent_number USING ERRCODE = 'SYN04';
        END IF;
    ELSIF NEW.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'Indents start as DRAFT' USING ERRCODE = 'SYN04';
    END IF;

    -- Where it goes and who it is for are checked while it is written and when it is sent
    IF NEW.status IN ('DRAFT', 'SUBMITTED') AND (TG_OP = 'INSERT' OR OLD.status = 'DRAFT') THEN
        SELECT kind INTO v_kind FROM pharmacy.store WHERE id = NEW.store_id;
        IF v_kind NOT IN ('MAIN', 'DISPENSARY') THEN
            RAISE EXCEPTION 'Indents are issued by the main store or the pharmacy, not a % store', v_kind
                USING ERRCODE = 'SYN04';
        END IF;
        IF NEW.bed_id IS NOT NULL THEN
            SELECT ward_id INTO v_ward FROM ipd.bed WHERE id = NEW.bed_id;
            IF v_ward <> NEW.ward_id THEN
                RAISE EXCEPTION 'The bed is not in this ward' USING ERRCODE = 'SYN04';
            END IF;
        END IF;
        IF NEW.admission_id IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM ipd.admission AS a
               JOIN ipd.bed_assignment AS ba ON ba.admission_id = a.id AND ba.released_at IS NULL
               WHERE a.id = NEW.admission_id AND a.status IN ('ADMITTED', 'DISCHARGE_INITIATED')
                 AND ba.bed_id = NEW.bed_id) THEN
            RAISE EXCEPTION 'The patient is not in this bed any more' USING ERRCODE = 'SYN04';
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        SELECT count(*) INTO v_lines FROM pharmacy.ward_indent_line WHERE indent_id = NEW.id;
        IF NEW.status = 'SUBMITTED' AND v_lines = 0 THEN
            RAISE EXCEPTION 'Indent % has no lines to send', NEW.indent_number USING ERRCODE = 'SYN04';
        END IF;
        IF NEW.status = 'ISSUED' THEN
            IF EXISTS (SELECT 1 FROM pharmacy.ward_indent_line WHERE indent_id = NEW.id AND quantity_issued IS NULL) THEN
                RAISE EXCEPTION 'Every line of indent % needs the quantity issued', NEW.indent_number
                    USING ERRCODE = 'SYN04';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pharmacy.ward_indent_line WHERE indent_id = NEW.id AND quantity_issued > 0) THEN
                RAISE EXCEPTION 'Nothing was issued against indent %: cancel it instead', NEW.indent_number
                    USING ERRCODE = 'SYN04';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ward_indent_guard
    BEFORE INSERT OR UPDATE ON pharmacy.ward_indent
    FOR EACH ROW EXECUTE FUNCTION pharmacy.guard_ward_indent();
CREATE TRIGGER trg_ward_indent_no_delete
    BEFORE DELETE ON pharmacy.ward_indent
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();
CREATE TRIGGER trg_ward_indent_audit
    AFTER INSERT OR UPDATE ON pharmacy.ward_indent
    FOR EACH ROW EXECUTE FUNCTION audit.log_ward_indent();

-- Lines change only while the indent is a draft; once sent, the pharmacy records what it issued.
CREATE FUNCTION pharmacy.guard_ward_indent_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_status varchar;
    v_number varchar;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.indent_id <> OLD.indent_id THEN
        RAISE EXCEPTION 'Indent lines cannot move between indents' USING ERRCODE = 'SYN01';
    END IF;
    SELECT status, indent_number INTO v_status, v_number
    FROM pharmacy.ward_indent WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.indent_id ELSE NEW.indent_id END
    FOR UPDATE;

    IF v_status = 'DRAFT' THEN
        IF TG_OP <> 'DELETE' AND NEW.quantity_issued IS NOT NULL THEN
            RAISE EXCEPTION 'Indent % has not been sent: nothing can be issued yet', v_number USING ERRCODE = 'SYN04';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF v_status = 'SUBMITTED' AND TG_OP = 'UPDATE'
       AND (NEW.line_no, NEW.item_type, NEW.drug_id, NEW.item_text, NEW.unit, NEW.quantity_requested, NEW.remarks)
           IS NOT DISTINCT FROM
           (OLD.line_no, OLD.item_type, OLD.drug_id, OLD.item_text, OLD.unit, OLD.quantity_requested, OLD.remarks) THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Indent % is %: its lines can no longer change', v_number, v_status USING ERRCODE = 'SYN01';
END
$$;
CREATE TRIGGER trg_ward_indent_line_guard
    BEFORE INSERT OR UPDATE OR DELETE ON pharmacy.ward_indent_line
    FOR EACH ROW EXECUTE FUNCTION pharmacy.guard_ward_indent_line();


CREATE TRIGGER trg_ward_indent_updated_at BEFORE UPDATE ON pharmacy.ward_indent
    FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();

COMMIT;
