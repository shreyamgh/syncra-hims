-- =============================================================================
--  Upgrade: pharmacy ledger and IPD medicines, operation theatre, emergency & MLC, MIS
--  (Sprint 5)
--
--  For a database created before this change. A fresh database gets all of it from
--  init-schema.sql. Run once, after 2026-12-lab-observations-signoff.sql, as the schema
--  owner:
--    docker compose exec -T postgres sh -c \
--      'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
--      < database/upgrades/2026-12-ot-emergency-mis.sql
--  Then rebuild the patient, pharmacy, billing and gateway services and the web app.
-- =============================================================================

BEGIN;

CREATE SCHEMA ot;
CREATE SCHEMA emergency;
CREATE SCHEMA mis;

-- ---------------------------------------------------------------- patients
ALTER TABLE patient.patient ADD COLUMN is_unidentified boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- pharmacy ledger
ALTER TABLE pharmacy.stock_movement ALTER COLUMN kind TYPE varchar(16);
ALTER TABLE pharmacy.stock_movement DROP CONSTRAINT stock_movement_kind_check,
    ADD CONSTRAINT stock_movement_kind_check CHECK (kind IN (
        'RECEIPT', 'TRANSFER_OUT', 'TRANSFER_IN', 'DISPENSE', 'RETURN', 'WRITE_OFF', 'WARD_ISSUE',
        'ADJUSTMENT', 'SUPPLIER_RETURN'));
ALTER TABLE pharmacy.stock_movement DROP CONSTRAINT movement_sign,
    ADD CONSTRAINT movement_sign CHECK (kind = 'ADJUSTMENT' OR (kind IN ('RECEIPT', 'TRANSFER_IN', 'RETURN')) = (quantity > 0));
ALTER TABLE pharmacy.stock_movement DROP CONSTRAINT movement_write_off_reason,
    ADD CONSTRAINT movement_write_off_reason CHECK (kind NOT IN ('WRITE_OFF', 'ADJUSTMENT', 'SUPPLIER_RETURN')
                                                    OR length(btrim(COALESCE(reason, ''))) > 0);

-- Expired stock never reaches a patient or a ward, never moves between stores and never comes
-- back in: it is only written off, counted down or returned to the supplier. A ward returns
-- at most what an indent issued it, batch by batch, into the store that issued it.
CREATE FUNCTION pharmacy.guard_stock_movement() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_batch    pharmacy.batch%ROWTYPE;
    v_issued   numeric;
    v_returned numeric;
BEGIN
    SELECT * INTO v_batch FROM pharmacy.batch WHERE id = NEW.batch_id;
    IF v_batch.expiry_date < core.ist_today()
       AND (NEW.kind IN ('RECEIPT', 'TRANSFER_OUT', 'TRANSFER_IN', 'DISPENSE', 'RETURN', 'WARD_ISSUE')
            OR (NEW.kind = 'ADJUSTMENT' AND NEW.quantity > 0)) THEN
        RAISE EXCEPTION 'Batch % expired on %: it can only be written off or returned to the supplier',
            v_batch.batch_number, to_char(v_batch.expiry_date, 'DD Mon YYYY') USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.kind = 'RETURN' THEN
        IF NEW.reference_id IS NULL THEN
            RAISE EXCEPTION 'A return to stock names the ward indent it comes back from' USING ERRCODE = 'SYN04';
        END IF;
        PERFORM 1 FROM pharmacy.ward_indent WHERE id = NEW.reference_id FOR UPDATE;
        SELECT COALESCE(-sum(quantity) FILTER (WHERE kind = 'WARD_ISSUE'), 0),
               COALESCE(sum(quantity) FILTER (WHERE kind = 'RETURN'), 0)
        INTO v_issued, v_returned
        FROM pharmacy.stock_movement
        WHERE reference_id = NEW.reference_id AND batch_id = NEW.batch_id AND store_id = NEW.store_id
          AND kind IN ('WARD_ISSUE', 'RETURN');
        IF v_returned + NEW.quantity > v_issued THEN
            RAISE EXCEPTION 'Only % of batch % went to the ward on this indent (% returned already)',
                trim_scale(v_issued), v_batch.batch_number, trim_scale(v_returned) USING ERRCODE = 'SYN04';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_stock_movement_guard
    BEFORE INSERT ON pharmacy.stock_movement
    FOR EACH ROW EXECUTE FUNCTION pharmacy.guard_stock_movement();


-- ---------------------------------------------------------------- medicines on the IPD bill
ALTER TABLE pharmacy.dispense ADD COLUMN admission_id uuid REFERENCES ipd.admission (id),
    ADD CONSTRAINT dispense_billed_once CHECK (bill_id IS NULL OR admission_id IS NULL);
CREATE INDEX dispense_admission_idx ON pharmacy.dispense (admission_id) WHERE admission_id IS NOT NULL;

CREATE FUNCTION pharmacy.guard_dispense() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.admission_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ipd.admission a
        WHERE a.id = NEW.admission_id AND a.patient_id = NEW.patient_id AND a.status IN ('ADMITTED', 'DISCHARGE_INITIATED')) THEN
        RAISE EXCEPTION 'Medicines are charged only to the patient''s current admission' USING ERRCODE = 'SYN04';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.admission_id IS NOT NULL AND NEW.admission_id IS DISTINCT FROM OLD.admission_id THEN
        RAISE EXCEPTION 'Dispense % is charged to the IPD bill', OLD.dispense_number USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_dispense_guard
    BEFORE INSERT OR UPDATE OF admission_id ON pharmacy.dispense
    FOR EACH ROW EXECUTE FUNCTION pharmacy.guard_dispense();


CREATE FUNCTION pharmacy.guard_dispense_line() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_batch pharmacy.batch%ROWTYPE;
BEGIN
    SELECT * INTO v_batch FROM pharmacy.batch WHERE id = NEW.batch_id;
    IF v_batch.expiry_date < core.ist_today() THEN
        RAISE EXCEPTION 'Batch % expired on %: it must not be dispensed', v_batch.batch_number,
            to_char(v_batch.expiry_date, 'DD Mon YYYY') USING ERRCODE = 'SYN04';
    END IF;
    IF v_batch.drug_id <> NEW.drug_id THEN
        RAISE EXCEPTION 'The batch is not of the dispensed medicine' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_dispense_line_guard
    BEFORE INSERT ON pharmacy.dispense_line
    FOR EACH ROW EXECUTE FUNCTION pharmacy.guard_dispense_line();
CREATE TRIGGER trg_dispense_line_final
    BEFORE UPDATE OR DELETE ON pharmacy.dispense_line
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();


-- ---------------------------------------------------------------- notes and bill sources
ALTER TABLE clinical.clinical_note DROP CONSTRAINT clinical_note_note_type_check,
    ADD CONSTRAINT clinical_note_note_type_check CHECK (note_type IN (
        'HISTORY', 'EXAMINATION', 'PROGRESS', 'PROCEDURE', 'NURSING', 'ADVICE',
        'DISCHARGE_SUMMARY', 'RADIOLOGY_REPORT', 'RESUSCITATION', 'OTHER'));
ALTER TABLE billing.bill_item DROP CONSTRAINT bill_item_source_type_check,
    ADD CONSTRAINT bill_item_source_type_check CHECK (source_type IN (
        'OPD_VISIT', 'BED_ASSIGNMENT', 'SERVICE_ORDER', 'PRESCRIPTION_ITEM',
        'DOCTOR_VISIT', 'DISPENSE_LINE', 'MANUAL', 'PACKAGE', 'OT_BOOKING', 'OT_CONSUMABLE'));

-- =============================================================================
--  OT: operation theatres, bookings, pre-anaesthesia check-up, intra-operative records
-- =============================================================================

CREATE TABLE ot.theatre (
    id         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code       varchar(8)   NOT NULL UNIQUE CHECK (code ~ '^OT-[0-9]{1,2}$'),
    name       varchar(100) NOT NULL,
    is_active  boolean      NOT NULL DEFAULT true,
    created_at timestamptz  NOT NULL DEFAULT now(),
    updated_at timestamptz  NOT NULL DEFAULT now()
);
COMMENT ON TABLE ot.theatre IS 'Operation theatre suites (the room master)';

-- A surgery booked into a theatre slot for an admitted patient (day care included).
-- SCHEDULED -> IN_PROGRESS (wheels in; needs a valid PAC clearance) -> COMPLETED (wheels out;
-- needs the signed intra-operative record), or SCHEDULED -> CANCELLED with a reason.
CREATE TABLE ot.booking (
    id                  uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_number      varchar(16)  NOT NULL UNIQUE DEFAULT core.next_document_number('OTB'),
    theatre_id          uuid         NOT NULL REFERENCES ot.theatre (id),
    admission_id        uuid         NOT NULL REFERENCES ipd.admission (id),
    patient_id          uuid         NOT NULL REFERENCES patient.patient (id),
    encounter_id        uuid         NOT NULL,
    procedure_name      varchar(200) NOT NULL CHECK (btrim(procedure_name) <> ''),
    laterality          varchar(10)  NOT NULL DEFAULT 'NA' CHECK (laterality IN ('LEFT', 'RIGHT', 'BILATERAL', 'NA')),
    priority            varchar(10)  NOT NULL DEFAULT 'ELECTIVE' CHECK (priority IN ('ELECTIVE', 'URGENT', 'EMERGENCY')),
    surgeon_id          uuid         NOT NULL REFERENCES core.staff (id),
    assistant_id        uuid         REFERENCES core.staff (id),
    anaesthetist_id     uuid         REFERENCES core.staff (id),
    planned_anaesthesia varchar(10)  CHECK (planned_anaesthesia IN ('GA', 'SPINAL', 'EPIDURAL', 'REGIONAL', 'LOCAL', 'SEDATION')),
    scheduled_start     timestamptz  NOT NULL,
    scheduled_end       timestamptz  NOT NULL,
    status              varchar(12)  NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN (
                            'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
    wheels_in_at        timestamptz,
    incision_at         timestamptz,
    closure_at          timestamptz,
    wheels_out_at       timestamptz,
    cancelled_at        timestamptz,
    cancel_reason       varchar(300),
    remarks             varchar(300),
    version             bigint       NOT NULL DEFAULT 0,
    created_at          timestamptz  NOT NULL DEFAULT now(),
    created_by          varchar(64)  NOT NULL,
    updated_at          timestamptz  NOT NULL DEFAULT now(),
    updated_by          varchar(64),
    CONSTRAINT booking_encounter_fk FOREIGN KEY (encounter_id, patient_id) REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT booking_slot CHECK (scheduled_end > scheduled_start AND scheduled_end <= scheduled_start + interval '12 hours'),
    CONSTRAINT booking_started CHECK ((status IN ('IN_PROGRESS', 'COMPLETED')) = (wheels_in_at IS NOT NULL)),
    CONSTRAINT booking_finished CHECK ((status = 'COMPLETED') = (wheels_out_at IS NOT NULL)),
    CONSTRAINT booking_timeline CHECK (
        (incision_at IS NULL OR incision_at >= wheels_in_at)
        AND (closure_at IS NULL OR (incision_at IS NOT NULL AND closure_at >= incision_at))
        AND (wheels_out_at IS NULL OR wheels_out_at >= COALESCE(closure_at, incision_at, wheels_in_at))),
    CONSTRAINT booking_cancel_explained CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)
                                               AND (cancelled_at IS NULL OR cancel_reason IS NOT NULL)),
    -- Backstop for the trigger below (which names the clash and raises SYN03 first)
    CONSTRAINT booking_no_theatre_overlap EXCLUDE USING gist (
        theatre_id WITH =, tstzrange(scheduled_start, scheduled_end) WITH &&)
        WHERE (status IN ('SCHEDULED', 'IN_PROGRESS'))
);
COMMENT ON TABLE ot.booking IS 'OT slot bookings; overlapping slots per theatre, surgeon or patient are refused (SYN03)';
CREATE INDEX ot_booking_day_idx ON ot.booking (scheduled_start);
CREATE INDEX ot_booking_admission_idx ON ot.booking (admission_id);
CREATE INDEX ot_booking_surgeon_idx ON ot.booking (surgeon_id, scheduled_start) WHERE status IN ('SCHEDULED', 'IN_PROGRESS');

-- Pre-anaesthesia check-up by an anaesthetist (a doctor). Append-only: a new assessment
-- supersedes the earlier one; the latest decides whether surgery may start.
CREATE TABLE ot.pac (
    id                      uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id              uuid         NOT NULL REFERENCES ot.booking (id),
    patient_id              uuid         NOT NULL REFERENCES patient.patient (id),
    assessed_by             uuid         NOT NULL REFERENCES core.staff (id),
    assessed_at             timestamptz  NOT NULL DEFAULT now(),
    asa_class               smallint     NOT NULL CHECK (asa_class BETWEEN 1 AND 6),
    asa_emergency           boolean      NOT NULL DEFAULT false,
    mallampati              smallint     CHECK (mallampati BETWEEN 1 AND 4),
    comorbidities           varchar(500),
    current_medication      varchar(500),
    allergies_reviewed      boolean      NOT NULL,
    investigations_reviewed boolean      NOT NULL,
    consent_obtained        boolean      NOT NULL,
    npo_from                timestamptz,
    planned_anaesthesia     varchar(10)  NOT NULL CHECK (planned_anaesthesia IN (
                                'GA', 'SPINAL', 'EPIDURAL', 'REGIONAL', 'LOCAL', 'SEDATION')),
    outcome                 varchar(14)  NOT NULL CHECK (outcome IN ('FIT', 'FIT_WITH_RISK', 'UNFIT', 'DEFERRED')),
    risk_note               varchar(500),
    valid_until             date         NOT NULL,
    CONSTRAINT pac_clearance_complete CHECK (outcome NOT IN ('FIT', 'FIT_WITH_RISK')
                                             OR (allergies_reviewed AND investigations_reviewed AND consent_obtained)),
    CONSTRAINT pac_risk_explained CHECK (outcome = 'FIT' OR length(btrim(COALESCE(risk_note, ''))) > 0),
    CONSTRAINT pac_validity CHECK (valid_until >= (assessed_at AT TIME ZONE 'Asia/Kolkata')::date
                                   AND valid_until <= (assessed_at AT TIME ZONE 'Asia/Kolkata')::date + 30)
);
COMMENT ON TABLE ot.pac IS 'Pre-anaesthesia check-up; the latest one per booking is the clearance (append-only)';
CREATE INDEX ot_pac_booking_idx ON ot.pac (booking_id, assessed_at DESC);

CREATE TABLE ot.anaesthesia_record (
    id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      uuid          NOT NULL UNIQUE REFERENCES ot.booking (id),
    anaesthetist_id uuid          NOT NULL REFERENCES core.staff (id),
    technique       varchar(10)   NOT NULL CHECK (technique IN ('GA', 'SPINAL', 'EPIDURAL', 'REGIONAL', 'LOCAL', 'SEDATION')),
    airway          varchar(100),
    agents          varchar(500),
    started_at      timestamptz   NOT NULL,
    ended_at        timestamptz,
    fluids          varchar(300),
    blood_loss_ml   integer       CHECK (blood_loss_ml BETWEEN 0 AND 20000),
    urine_output_ml integer       CHECK (urine_output_ml BETWEEN 0 AND 20000),
    events          varchar(2000),
    recovery_note   varchar(1000),
    aldrete_score   smallint      CHECK (aldrete_score BETWEEN 0 AND 10),
    signed_at       timestamptz,
    version         bigint        NOT NULL DEFAULT 0,
    created_at      timestamptz   NOT NULL DEFAULT now(),
    updated_at      timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT anaesthesia_period CHECK (ended_at IS NULL OR ended_at >= started_at),
    CONSTRAINT anaesthesia_signed_complete CHECK (signed_at IS NULL OR ended_at IS NOT NULL)
);

-- The surgeon's intra-operative record, with the WHO Surgical Safety Checklist and counts.
CREATE TABLE ot.intraop_record (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id           uuid          NOT NULL UNIQUE REFERENCES ot.booking (id),
    surgeon_id           uuid          NOT NULL REFERENCES core.staff (id),
    procedure_performed  varchar(300)  NOT NULL CHECK (btrim(procedure_performed) <> ''),
    findings             varchar(2000),
    implants             varchar(500),
    specimens            varchar(300),
    sign_in_done         boolean       NOT NULL DEFAULT false,
    time_out_done        boolean       NOT NULL DEFAULT false,
    sign_out_done        boolean       NOT NULL DEFAULT false,
    counts_correct       boolean       NOT NULL,
    counts_note          varchar(300),
    blood_loss_ml        integer       CHECK (blood_loss_ml BETWEEN 0 AND 20000),
    complications        varchar(1000),
    post_op_instructions varchar(1000),
    signed_at            timestamptz,
    version              bigint        NOT NULL DEFAULT 0,
    created_at           timestamptz   NOT NULL DEFAULT now(),
    updated_at           timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT intraop_count_discrepancy_explained CHECK (counts_correct OR length(btrim(COALESCE(counts_note, ''))) > 0),
    CONSTRAINT intraop_signed_after_checklist CHECK (signed_at IS NULL OR (sign_in_done AND time_out_done AND sign_out_done))
);

-- Corrections to a signed anaesthesia or intra-operative record (append-only).
CREATE TABLE ot.record_amendment (
    id          uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id  uuid          NOT NULL REFERENCES ot.booking (id),
    record_kind varchar(12)   NOT NULL CHECK (record_kind IN ('ANAESTHESIA', 'INTRAOP')),
    reason      varchar(300)  NOT NULL CHECK (btrim(reason) <> ''),
    content     varchar(4000) NOT NULL CHECK (btrim(content) <> ''),
    author_id   uuid          NOT NULL REFERENCES core.staff (id),
    recorded_at timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX ot_record_amendment_booking_idx ON ot.record_amendment (booking_id, recorded_at);

-- Consumables used in theatre (billing.service items of category CONSUMABLE), billed on the
-- admission's IPD bill once the surgery is completed. Logged and removed only during surgery.
CREATE TABLE ot.consumable_use (
    id         uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id uuid          NOT NULL REFERENCES ot.booking (id),
    service_id uuid          NOT NULL REFERENCES billing.service (id),
    quantity   numeric(8,2)  NOT NULL CHECK (quantity > 0 AND quantity <= 1000),
    logged_by  uuid          NOT NULL REFERENCES core.staff (id),
    logged_at  timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX ot_consumable_booking_idx ON ot.consumable_use (booking_id);

CREATE FUNCTION ot.guard_booking() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_admission ipd.admission%ROWTYPE;
    v_theatre   ot.theatre%ROWTYPE;
    v_pac       record;
    v_clash     record;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'OT bookings are cancelled, never deleted' USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status IN ('COMPLETED', 'CANCELLED') THEN
        RAISE EXCEPTION 'OT booking % is %: it cannot change', OLD.booking_number, lower(OLD.status)
            USING ERRCODE = 'SYN01';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'SCHEDULED' THEN
            RAISE EXCEPTION 'An OT booking starts as SCHEDULED' USING ERRCODE = 'SYN04';
        END IF;
        SELECT * INTO v_admission FROM ipd.admission WHERE id = NEW.admission_id;
        IF v_admission.status NOT IN ('ADMITTED', 'DISCHARGE_INITIATED')
           OR v_admission.patient_id <> NEW.patient_id OR v_admission.encounter_id <> NEW.encounter_id THEN
            RAISE EXCEPTION 'Surgery is booked only for the patient''s current admission (%)', v_admission.admission_number
                USING ERRCODE = 'SYN04';
        END IF;
    ELSE
        IF NEW.status <> OLD.status
           AND NOT ((OLD.status = 'SCHEDULED' AND NEW.status IN ('IN_PROGRESS', 'CANCELLED'))
                    OR (OLD.status = 'IN_PROGRESS' AND NEW.status = 'COMPLETED')) THEN
            RAISE EXCEPTION 'An OT booking goes SCHEDULED -> IN_PROGRESS -> COMPLETED, or SCHEDULED -> CANCELLED'
                USING ERRCODE = 'SYN04';
        END IF;
        IF OLD.status = 'IN_PROGRESS'
           AND (NEW.theatre_id, NEW.patient_id, NEW.admission_id, NEW.encounter_id, NEW.scheduled_start, NEW.scheduled_end)
               IS DISTINCT FROM
               (OLD.theatre_id, OLD.patient_id, OLD.admission_id, OLD.encounter_id, OLD.scheduled_start, OLD.scheduled_end) THEN
            RAISE EXCEPTION 'Surgery % has started: its theatre, patient and slot cannot change', OLD.booking_number
                USING ERRCODE = 'SYN04';
        END IF;
        IF OLD.status = 'SCHEDULED' AND NEW.status = 'IN_PROGRESS' THEN
            -- The PAC gate: the latest assessment must clear the patient, and still be valid.
            SELECT outcome, valid_until INTO v_pac
            FROM ot.pac WHERE booking_id = NEW.id ORDER BY assessed_at DESC, id DESC LIMIT 1;
            IF NOT FOUND OR v_pac.outcome NOT IN ('FIT', 'FIT_WITH_RISK')
               OR v_pac.valid_until < (NEW.wheels_in_at AT TIME ZONE 'Asia/Kolkata')::date THEN
                RAISE EXCEPTION 'Surgery % cannot start without a valid pre-anaesthesia clearance (PAC)%', NEW.booking_number,
                    CASE WHEN NOT FOUND THEN '' ELSE ': the latest PAC is ' || lower(replace(v_pac.outcome, '_', ' '))
                         || CASE WHEN v_pac.outcome IN ('FIT', 'FIT_WITH_RISK') THEN ' but expired' ELSE '' END END
                    USING ERRCODE = 'SYN04';
            END IF;
        END IF;
        IF OLD.status = 'IN_PROGRESS' AND NEW.status = 'COMPLETED'
           AND NOT EXISTS (SELECT 1 FROM ot.intraop_record r WHERE r.booking_id = NEW.id AND r.signed_at IS NOT NULL) THEN
            RAISE EXCEPTION 'Surgery % is closed only after the surgeon signs the intra-operative record', NEW.booking_number
                USING ERRCODE = 'SYN04';
        END IF;
    END IF;

    -- One theatre, one surgeon, one patient: no two live bookings overlap.
    IF NEW.status IN ('SCHEDULED', 'IN_PROGRESS')
       AND (TG_OP = 'INSERT'
            OR (NEW.theatre_id, NEW.surgeon_id, NEW.patient_id, NEW.scheduled_start, NEW.scheduled_end)
               IS DISTINCT FROM (OLD.theatre_id, OLD.surgeon_id, OLD.patient_id, OLD.scheduled_start, OLD.scheduled_end)) THEN
        SELECT * INTO v_theatre FROM ot.theatre WHERE id = NEW.theatre_id FOR UPDATE;
        IF NOT v_theatre.is_active THEN
            RAISE EXCEPTION '% is not in use', v_theatre.name USING ERRCODE = 'SYN03', SCHEMA = 'ot', TABLE = 'booking';
        END IF;
        PERFORM 1 FROM core.staff WHERE id = NEW.surgeon_id FOR NO KEY UPDATE;
        SELECT b.booking_number, b.scheduled_start, b.scheduled_end,
               CASE WHEN b.theatre_id = NEW.theatre_id THEN 'THEATRE'
                    WHEN b.surgeon_id = NEW.surgeon_id THEN 'SURGEON' ELSE 'PATIENT' END AS kind
        INTO v_clash
        FROM ot.booking b
        WHERE b.id <> NEW.id AND b.status IN ('SCHEDULED', 'IN_PROGRESS')
          AND (b.theatre_id = NEW.theatre_id OR b.surgeon_id = NEW.surgeon_id OR b.patient_id = NEW.patient_id)
          AND tstzrange(b.scheduled_start, b.scheduled_end) && tstzrange(NEW.scheduled_start, NEW.scheduled_end)
        ORDER BY (b.theatre_id = NEW.theatre_id) DESC, b.scheduled_start
        LIMIT 1;
        IF FOUND THEN
            RAISE EXCEPTION '% from % to % (%)',
                CASE v_clash.kind WHEN 'THEATRE' THEN v_theatre.name || ' is booked'
                                  WHEN 'SURGEON' THEN 'The surgeon is operating'
                                  ELSE 'The patient is booked for surgery' END,
                to_char(v_clash.scheduled_start AT TIME ZONE 'Asia/Kolkata', 'DD Mon HH24:MI'),
                to_char(v_clash.scheduled_end AT TIME ZONE 'Asia/Kolkata', 'HH24:MI'), v_clash.booking_number
                USING ERRCODE = 'SYN03', SCHEMA = 'ot', TABLE = 'booking';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ot_booking_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ot.booking
    FOR EACH ROW EXECUTE FUNCTION ot.guard_booking();

CREATE FUNCTION ot.guard_pac() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_booking ot.booking%ROWTYPE;
BEGIN
    SELECT * INTO v_booking FROM ot.booking WHERE id = NEW.booking_id;
    IF v_booking.status <> 'SCHEDULED' THEN
        RAISE EXCEPTION 'The pre-anaesthesia check-up is recorded before surgery (booking % is %)',
            v_booking.booking_number, lower(v_booking.status) USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.patient_id <> v_booking.patient_id THEN
        RAISE EXCEPTION 'The PAC must be for the booked patient' USING ERRCODE = 'SYN04';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.staff s WHERE s.id = NEW.assessed_by AND s.staff_role = 'DOCTOR' AND s.is_active) THEN
        RAISE EXCEPTION 'A pre-anaesthesia check-up is recorded by a doctor (the anaesthetist)' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ot_pac_guard
    BEFORE INSERT ON ot.pac
    FOR EACH ROW EXECUTE FUNCTION ot.guard_pac();
CREATE TRIGGER trg_ot_pac_final
    BEFORE UPDATE OR DELETE ON ot.pac
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

-- Anaesthesia and intra-operative records: written during or after surgery, final once signed.
CREATE FUNCTION ot.guard_record() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_status varchar;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Theatre records are kept: % cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.signed_at IS NOT NULL THEN
        RAISE EXCEPTION 'The signed % is final; record an amendment instead', replace(TG_TABLE_NAME, '_', ' ')
            USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.booking_id <> OLD.booking_id THEN
        RAISE EXCEPTION 'A theatre record stays with its booking' USING ERRCODE = 'SYN04';
    END IF;
    SELECT status INTO v_status FROM ot.booking WHERE id = NEW.booking_id;
    IF v_status NOT IN ('IN_PROGRESS', 'COMPLETED') THEN
        RAISE EXCEPTION 'Theatre records are written once surgery has started' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ot_anaesthesia_record_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ot.anaesthesia_record
    FOR EACH ROW EXECUTE FUNCTION ot.guard_record();
CREATE TRIGGER trg_ot_intraop_record_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ot.intraop_record
    FOR EACH ROW EXECUTE FUNCTION ot.guard_record();

CREATE FUNCTION ot.guard_amendment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM ot.anaesthesia_record r WHERE NEW.record_kind = 'ANAESTHESIA' AND r.booking_id = NEW.booking_id
                                                AND r.signed_at IS NOT NULL
        UNION ALL
        SELECT 1 FROM ot.intraop_record r WHERE NEW.record_kind = 'INTRAOP' AND r.booking_id = NEW.booking_id
                                            AND r.signed_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Only a signed record is amended; an unsigned one is still edited' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_ot_record_amendment_guard
    BEFORE INSERT ON ot.record_amendment
    FOR EACH ROW EXECUTE FUNCTION ot.guard_amendment();
CREATE TRIGGER trg_ot_record_amendment_final
    BEFORE UPDATE OR DELETE ON ot.record_amendment
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

CREATE FUNCTION ot.guard_consumable() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_booking ot.booking%ROWTYPE;
    v_row     ot.consumable_use%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'A consumable line is removed and logged again, not changed' USING ERRCODE = 'SYN01';
    END IF;
    v_row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    SELECT * INTO v_booking FROM ot.booking WHERE id = v_row.booking_id;
    IF v_booking.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'Consumables are logged during surgery (booking % is %)', v_booking.booking_number,
            lower(v_booking.status) USING ERRCODE = CASE WHEN TG_OP = 'DELETE' THEN 'SYN01' ELSE 'SYN04' END;
    END IF;
    IF TG_OP = 'INSERT' AND NOT EXISTS (
        SELECT 1 FROM billing.service s WHERE s.id = NEW.service_id AND s.category = 'CONSUMABLE' AND s.is_active) THEN
        RAISE EXCEPTION 'Only consumables from the service master are logged in theatre' USING ERRCODE = 'SYN04';
    END IF;
    RETURN v_row;
END
$$;
CREATE TRIGGER trg_ot_consumable_guard
    BEFORE INSERT OR UPDATE OR DELETE ON ot.consumable_use
    FOR EACH ROW EXECUTE FUNCTION ot.guard_consumable();


-- =============================================================================
--  EMERGENCY: casualty visits, triage, medico-legal case register
-- =============================================================================

-- One casualty attendance, on an EMERGENCY encounter. WAITING -> IN_TREATMENT -> DISPOSED.
CREATE TABLE emergency.visit (
    id                      uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    er_number               varchar(16)  NOT NULL UNIQUE DEFAULT core.next_document_number('ERV'),
    encounter_id            uuid         NOT NULL UNIQUE,
    patient_id              uuid         NOT NULL,
    arrived_at              timestamptz  NOT NULL DEFAULT now(),
    arrival_mode            varchar(16)  NOT NULL CHECK (arrival_mode IN (
                                'WALK_IN', 'AMBULANCE', 'PRIVATE_VEHICLE', 'POLICE', 'REFERRED')),
    brought_by_name         varchar(150),
    brought_by_relation     varchar(40),
    brought_by_mobile       varchar(10)  CHECK (brought_by_mobile ~ '^[6-9][0-9]{9}$'),
    registered_unidentified boolean      NOT NULL DEFAULT false,
    identification_note     varchar(300),
    chief_complaint         varchar(300),
    triage_category         varchar(6)   CHECK (triage_category IN ('RED', 'YELLOW', 'GREEN')),
    triaged_at              timestamptz,
    triaged_by              uuid         REFERENCES core.staff (id),
    status                  varchar(12)  NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING', 'IN_TREATMENT', 'DISPOSED')),
    disposition             varchar(14)  CHECK (disposition IN (
                                'ADMITTED', 'SENT_TO_OT', 'DISCHARGED', 'REFERRED', 'LAMA', 'ABSCONDED', 'DIED', 'BROUGHT_DEAD')),
    disposition_at          timestamptz,
    disposition_note        varchar(500),
    disposed_by             uuid         REFERENCES core.staff (id),
    admission_id            uuid         REFERENCES ipd.admission (id),
    ot_booking_id           uuid         REFERENCES ot.booking (id),
    version                 bigint       NOT NULL DEFAULT 0,
    created_at              timestamptz  NOT NULL DEFAULT now(),
    created_by              varchar(64)  NOT NULL,
    updated_at              timestamptz  NOT NULL DEFAULT now(),
    updated_by              varchar(64),
    CONSTRAINT er_visit_encounter_fk FOREIGN KEY (encounter_id, patient_id) REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT er_unidentified_described CHECK (NOT registered_unidentified
                                                OR length(btrim(COALESCE(identification_note, ''))) > 0),
    CONSTRAINT er_triage_recorded CHECK ((triage_category IS NULL) = (triaged_at IS NULL)
                                         AND (triaged_at IS NULL OR triaged_by IS NOT NULL)),
    CONSTRAINT er_disposed CHECK ((status = 'DISPOSED') = (disposition IS NOT NULL)
                                  AND (disposition IS NULL) = (disposition_at IS NULL)
                                  AND (disposition IS NULL OR disposed_by IS NOT NULL)),
    CONSTRAINT er_disposed_after_triage CHECK (disposition IS NULL OR disposition = 'BROUGHT_DEAD' OR triage_category IS NOT NULL),
    CONSTRAINT er_admission_recorded CHECK ((disposition IN ('ADMITTED', 'SENT_TO_OT')) = (admission_id IS NOT NULL)),
    CONSTRAINT er_ot_recorded CHECK ((disposition = 'SENT_TO_OT') = (ot_booking_id IS NOT NULL)),
    CONSTRAINT er_disposition_explained CHECK (disposition NOT IN ('REFERRED', 'LAMA', 'ABSCONDED', 'DIED')
                                               OR length(btrim(COALESCE(disposition_note, ''))) > 0)
);
COMMENT ON TABLE emergency.visit IS 'Casualty attendances (EMERGENCY encounters) with triage and disposition';
CREATE INDEX er_visit_open_idx ON emergency.visit (arrived_at) WHERE status <> 'DISPOSED';
CREATE INDEX er_visit_arrived_idx ON emergency.visit (arrived_at DESC);

-- Every triage and re-triage (append-only); the visit shows the latest.
CREATE TABLE emergency.triage (
    id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    visit_id    uuid         NOT NULL REFERENCES emergency.visit (id),
    category    varchar(6)   NOT NULL CHECK (category IN ('RED', 'YELLOW', 'GREEN')),
    gcs_eye     smallint     CHECK (gcs_eye BETWEEN 1 AND 4),
    gcs_verbal  smallint     CHECK (gcs_verbal BETWEEN 1 AND 5),
    gcs_motor   smallint     CHECK (gcs_motor BETWEEN 1 AND 6),
    gcs_total   smallint     GENERATED ALWAYS AS (gcs_eye + gcs_verbal + gcs_motor) STORED,
    mechanism   varchar(200),
    reason      varchar(300) NOT NULL CHECK (btrim(reason) <> ''),
    assessed_by uuid         NOT NULL REFERENCES core.staff (id),
    assessed_at timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT triage_gcs_complete CHECK (num_nulls(gcs_eye, gcs_verbal, gcs_motor) IN (0, 3))
);
CREATE INDEX er_triage_visit_idx ON emergency.triage (visit_id, assessed_at DESC);

CREATE FUNCTION emergency.apply_triage() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_status varchar;
BEGIN
    SELECT status INTO v_status FROM emergency.visit WHERE id = NEW.visit_id FOR UPDATE;
    IF v_status = 'DISPOSED' THEN
        RAISE EXCEPTION 'The patient has left the emergency department: triage is closed' USING ERRCODE = 'SYN04';
    END IF;
    UPDATE emergency.visit
    SET triage_category = NEW.category, triaged_at = NEW.assessed_at, triaged_by = NEW.assessed_by
    WHERE id = NEW.visit_id;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_er_triage_apply
    BEFORE INSERT ON emergency.triage
    FOR EACH ROW EXECUTE FUNCTION emergency.apply_triage();
CREATE TRIGGER trg_er_triage_final
    BEFORE UPDATE OR DELETE ON emergency.triage
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

CREATE FUNCTION emergency.guard_visit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Emergency visits are never deleted' USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'DISPOSED' AND NEW.disposition IS DISTINCT FROM 'BROUGHT_DEAD' THEN
            RAISE EXCEPTION 'A visit is registered before it is disposed' USING ERRCODE = 'SYN04';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM clinical.encounter e WHERE e.id = NEW.encounter_id AND e.encounter_type = 'EMERGENCY') THEN
            RAISE EXCEPTION 'An emergency visit is an EMERGENCY encounter' USING ERRCODE = 'SYN04';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status = 'DISPOSED'
       AND (NEW.status, NEW.disposition, NEW.disposition_at, NEW.disposition_note, NEW.admission_id, NEW.ot_booking_id,
            NEW.triage_category, NEW.arrived_at, NEW.encounter_id)
           IS DISTINCT FROM
           (OLD.status, OLD.disposition, OLD.disposition_at, OLD.disposition_note, OLD.admission_id, OLD.ot_booking_id,
            OLD.triage_category, OLD.arrived_at, OLD.encounter_id) THEN
        RAISE EXCEPTION 'Emergency visit % is closed: its disposition is final', OLD.er_number USING ERRCODE = 'SYN01';
    END IF;
    IF NEW.admission_id IS NOT NULL AND NEW.admission_id IS DISTINCT FROM OLD.admission_id
       AND NOT EXISTS (SELECT 1 FROM ipd.admission a JOIN patient.patient p ON p.id = NEW.patient_id
                       WHERE a.id = NEW.admission_id AND a.patient_id IN (p.id, p.merged_into_id)) THEN
        RAISE EXCEPTION 'The admission must be for this patient' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_er_visit_guard
    BEFORE INSERT OR UPDATE OR DELETE ON emergency.visit
    FOR EACH ROW EXECUTE FUNCTION emergency.guard_visit();

-- Medico-legal case register. DRAFT while the examining doctor writes it; once SIGNED it is
-- immutable (corrections are amendments), as for signed clinical notes. Never deleted.
CREATE TABLE emergency.mlc (
    id                    uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    mlc_number            varchar(16)   NOT NULL UNIQUE DEFAULT core.next_document_number('MLC'),
    visit_id              uuid          NOT NULL UNIQUE REFERENCES emergency.visit (id),
    encounter_id          uuid          NOT NULL,
    patient_id            uuid          NOT NULL,
    case_type             varchar(16)   NOT NULL CHECK (case_type IN (
                              'ROAD_ACCIDENT', 'ASSAULT', 'FALL', 'BURNS', 'POISONING', 'DOG_BITE', 'SNAKE_BITE',
                              'HANGING', 'DROWNING', 'ELECTROCUTION', 'FIREARM', 'OTHER')),
    incident_at           timestamptz,
    incident_place        varchar(200),
    brought_by_name       varchar(150)  NOT NULL CHECK (btrim(brought_by_name) <> ''),
    brought_by_relation   varchar(40),
    brought_by_address    varchar(250),
    brought_by_mobile     varchar(10)   CHECK (brought_by_mobile ~ '^[6-9][0-9]{9}$'),
    police_station        varchar(150)  NOT NULL CHECK (btrim(police_station) <> ''),
    police_informed_at    timestamptz,
    police_informed_to    varchar(150),
    gd_entry_number       varchar(40),
    fir_number            varchar(40),
    identification_marks  varchar(300),
    history               varchar(2000),
    examination           varchar(4000),
    opinion               varchar(1000),
    examining_doctor_id   uuid          NOT NULL REFERENCES core.staff (id),
    examined_at           timestamptz   NOT NULL,
    status                varchar(8)    NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SIGNED')),
    signed_at             timestamptz,
    version               bigint        NOT NULL DEFAULT 0,
    created_at            timestamptz   NOT NULL DEFAULT now(),
    created_by            varchar(64)   NOT NULL,
    updated_at            timestamptz   NOT NULL DEFAULT now(),
    updated_by            varchar(64),
    CONSTRAINT mlc_encounter_fk FOREIGN KEY (encounter_id, patient_id) REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT mlc_signed_recorded CHECK ((status = 'SIGNED') = (signed_at IS NOT NULL)),
    CONSTRAINT mlc_signed_complete CHECK (status <> 'SIGNED' OR (police_informed_at IS NOT NULL
                                          AND length(btrim(COALESCE(examination, ''))) > 0
                                          AND length(btrim(COALESCE(opinion, ''))) > 0))
);
COMMENT ON TABLE emergency.mlc IS 'Medico-legal case register; signed entries are immutable and every change is audited';
CREATE INDEX er_mlc_created_idx ON emergency.mlc (created_at DESC);

CREATE TABLE emergency.mlc_injury (
    id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    mlc_id      uuid         NOT NULL REFERENCES emergency.mlc (id),
    injury_no   smallint     NOT NULL CHECK (injury_no BETWEEN 1 AND 50),
    injury_type varchar(12)  NOT NULL CHECK (injury_type IN (
                    'ABRASION', 'CONTUSION', 'LACERATION', 'INCISED', 'STAB', 'FRACTURE', 'BURN', 'FIREARM', 'BITE', 'OTHER')),
    body_site   varchar(150) NOT NULL CHECK (btrim(body_site) <> ''),
    size        varchar(60),
    description varchar(300),
    weapon      varchar(10)  NOT NULL DEFAULT 'UNKNOWN' CHECK (weapon IN (
                    'BLUNT', 'SHARP', 'FIREARM', 'THERMAL', 'CHEMICAL', 'ANIMAL', 'UNKNOWN')),
    nature      varchar(10)  NOT NULL DEFAULT 'PENDING' CHECK (nature IN ('SIMPLE', 'GRIEVOUS', 'DANGEROUS', 'PENDING')),
    CONSTRAINT mlc_injury_no_uq UNIQUE (mlc_id, injury_no)
);

CREATE TABLE emergency.mlc_amendment (
    id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    mlc_id       uuid          NOT NULL REFERENCES emergency.mlc (id),
    reason       varchar(300)  NOT NULL CHECK (btrim(reason) <> ''),
    content      varchar(4000) NOT NULL CHECK (btrim(content) <> ''),
    author_id    uuid          NOT NULL REFERENCES core.staff (id),
    recorded_by  varchar(64)   NOT NULL,
    recorded_at  timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX er_mlc_amendment_idx ON emergency.mlc_amendment (mlc_id, recorded_at);

CREATE FUNCTION emergency.guard_mlc() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Medico-legal case % is never deleted', OLD.mlc_number USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'A medico-legal case is opened as a draft, then signed' USING ERRCODE = 'SYN04';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM emergency.visit v WHERE v.id = NEW.visit_id AND v.encounter_id = NEW.encounter_id
                                                          AND v.patient_id = NEW.patient_id) THEN
            RAISE EXCEPTION 'The medico-legal case belongs to its emergency visit' USING ERRCODE = 'SYN04';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status = 'SIGNED' THEN
        RAISE EXCEPTION 'Signed medico-legal case % is immutable; record an amendment instead', OLD.mlc_number
            USING ERRCODE = 'SYN01';
    END IF;
    IF (NEW.mlc_number, NEW.visit_id, NEW.encounter_id, NEW.patient_id)
       IS DISTINCT FROM (OLD.mlc_number, OLD.visit_id, OLD.encounter_id, OLD.patient_id) THEN
        RAISE EXCEPTION 'A medico-legal case keeps its number, visit and patient' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_er_mlc_guard
    BEFORE INSERT OR UPDATE OR DELETE ON emergency.mlc
    FOR EACH ROW EXECUTE FUNCTION emergency.guard_mlc();

-- Opening an MLC marks the encounter medico-legal (FHIR/ABDM and every desk see the flag).
CREATE FUNCTION emergency.flag_mlc_encounter() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE clinical.encounter SET is_mlc = true, mlc_number = NEW.mlc_number WHERE id = NEW.encounter_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_er_mlc_flag_encounter
    AFTER INSERT ON emergency.mlc
    FOR EACH ROW EXECUTE FUNCTION emergency.flag_mlc_encounter();

CREATE FUNCTION emergency.guard_mlc_injury() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_status varchar;
BEGIN
    SELECT status INTO v_status FROM emergency.mlc WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.mlc_id ELSE NEW.mlc_id END;
    IF v_status = 'SIGNED' THEN
        RAISE EXCEPTION 'The injuries of a signed medico-legal case are final; record an amendment' USING ERRCODE = 'SYN01';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER trg_er_mlc_injury_guard
    BEFORE INSERT OR UPDATE OR DELETE ON emergency.mlc_injury
    FOR EACH ROW EXECUTE FUNCTION emergency.guard_mlc_injury();

CREATE FUNCTION emergency.guard_mlc_amendment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM emergency.mlc WHERE id = NEW.mlc_id AND status = 'SIGNED') THEN
        RAISE EXCEPTION 'Only a signed medico-legal case is amended; a draft is still edited' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_er_mlc_amendment_guard
    BEFORE INSERT ON emergency.mlc_amendment
    FOR EACH ROW EXECUTE FUNCTION emergency.guard_mlc_amendment();
CREATE TRIGGER trg_er_mlc_amendment_final
    BEFORE UPDATE OR DELETE ON emergency.mlc_amendment
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

-- The MLC trail in audit.event_log, written by the database so no path can skip it. Details
-- carry the number, status and what changed, never the history, findings or police details.
CREATE FUNCTION audit.log_mlc() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service, details)
    VALUES (CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by ELSE COALESCE(NEW.updated_by, NEW.created_by) END,
            CASE WHEN TG_OP = 'INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
            'mlc', NEW.id::text, NEW.patient_id, audit.source_service(),
            jsonb_build_object('number', NEW.mlc_number, 'status', NEW.status,
                               'action', CASE WHEN TG_OP = 'INSERT' THEN 'opened'
                                              WHEN NEW.status = 'SIGNED' AND OLD.status = 'DRAFT' THEN 'signed'
                                              ELSE 'edited' END));
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_er_mlc_audit
    AFTER INSERT OR UPDATE ON emergency.mlc
    FOR EACH ROW EXECUTE FUNCTION audit.log_mlc();

CREATE FUNCTION audit.log_mlc_amendment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service, details)
    SELECT NEW.recorded_by, 'UPDATE', 'mlc', m.id::text, m.patient_id, audit.source_service(),
           jsonb_build_object('number', m.mlc_number, 'action', 'amended', 'amendment', NEW.id)
    FROM emergency.mlc m WHERE m.id = NEW.mlc_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_er_mlc_amendment_audit
    AFTER INSERT ON emergency.mlc_amendment
    FOR EACH ROW EXECUTE FUNCTION audit.log_mlc_amendment();

-- An unidentified patient found to be already registered is merged into that record: the
-- emergency episode stays filed where it was written, and the old UHID points to the survivor.
CREATE FUNCTION patient.guard_merge() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.merged_into_id IS NOT DISTINCT FROM OLD.merged_into_id THEN
        RETURN NEW;
    END IF;
    IF OLD.merged_into_id IS NOT NULL THEN
        RAISE EXCEPTION 'UHID % is already merged; a merge is not undone or redirected', OLD.uhid USING ERRCODE = 'SYN01';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM patient.patient t WHERE t.id = NEW.merged_into_id AND t.is_active AND t.merged_into_id IS NULL) THEN
        RAISE EXCEPTION 'A record is merged into an active, unmerged patient' USING ERRCODE = 'SYN04';
    END IF;
    IF EXISTS (SELECT 1 FROM ipd.admission a WHERE a.patient_id = NEW.id AND a.status IN ('ADMITTED', 'DISCHARGE_INITIATED')) THEN
        RAISE EXCEPTION 'UHID % has an open admission: discharge or transfer it before merging', OLD.uhid USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_patient_merge_guard
    BEFORE UPDATE OF merged_into_id ON patient.patient
    FOR EACH ROW EXECUTE FUNCTION patient.guard_merge();


DO $$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT c.table_schema, c.table_name
        FROM information_schema.columns AS c
        JOIN information_schema.tables AS t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.column_name = 'updated_at' AND t.table_type = 'BASE TABLE' AND c.table_schema IN ('ot', 'emergency')
    LOOP
        EXECUTE format('CREATE TRIGGER trg_%s_updated_at BEFORE UPDATE ON %I.%I '
                       'FOR EACH ROW EXECUTE FUNCTION core.set_updated_at()', r.table_name, r.table_schema, r.table_name);
    END LOOP;
END
$$;

-- =============================================================================
--  MIS: read-only aggregates for the operational and epidemiology dashboards. The views
--  expose dates, departments, wards, codes and amounts only: no names, UHIDs or contacts.
-- =============================================================================

-- Conditions notifiable under IDSP / IHIP, matched by ICD-10 prefix. Starter list for the
-- hospital's district surveillance officer to review.
CREATE TABLE mis.notifiable_condition (
    icd10_prefix varchar(5)   PRIMARY KEY CHECK (icd10_prefix ~ '^[A-Z][0-9]{2}(\.[0-9])?$'),
    condition    varchar(100) NOT NULL
);

CREATE VIEW mis.v_opd_visit AS
SELECT v.visit_date,
       d.code AS department_code,
       d.name AS department_name,
       v.visit_type,
       v.queue_status,
       extract(epoch FROM (v.consultation_started_at - v.registered_at)) / 60 AS wait_minutes,
       extract(epoch FROM (v.completed_at - v.consultation_started_at)) / 60 AS consultation_minutes
FROM opd.visit AS v
JOIN core.department AS d ON d.id = v.department_id;
COMMENT ON VIEW mis.v_opd_visit IS 'One row per OPD token: department, type, status and waiting/consultation minutes';

CREATE VIEW mis.v_ward_beds AS
SELECT w.code AS ward_code,
       w.name AS ward_name,
       count(*) FILTER (WHERE b.is_active)                               AS beds,
       count(*) FILTER (WHERE b.is_active AND b.status = 'OCCUPIED')     AS occupied,
       count(*) FILTER (WHERE b.is_active AND b.status = 'AVAILABLE')    AS available,
       count(*) FILTER (WHERE b.is_active AND b.status = 'CLEANING')     AS cleaning,
       count(*) FILTER (WHERE b.is_active AND b.status IN ('RESERVED', 'MAINTENANCE', 'BLOCKED')) AS unavailable
FROM ipd.ward AS w
JOIN ipd.bed AS b ON b.ward_id = w.id
GROUP BY w.code, w.name;

CREATE VIEW mis.v_bed_stay AS
SELECT w.code AS ward_code, ba.assigned_at, ba.released_at
FROM ipd.bed_assignment AS ba
JOIN ipd.bed AS b ON b.id = ba.bed_id
JOIN ipd.ward AS w ON w.id = b.ward_id;
COMMENT ON VIEW mis.v_bed_stay IS 'Bed occupancy intervals by ward (for occupancy and bed-days)';

CREATE VIEW mis.v_admission AS
SELECT a.admitted_at, a.discharged_at, a.status, a.admission_type, d.code AS department_code
FROM ipd.admission AS a
JOIN core.department AS d ON d.id = a.department_id
WHERE a.status <> 'CANCELLED';

CREATE VIEW mis.v_collection AS
SELECT (p.received_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
       p.payment_type,
       p.payment_mode,
       COALESCE(b.bill_type, CASE WHEN p.admission_id IS NOT NULL THEN 'IPD' END) AS bill_type,
       p.amount
FROM billing.payment AS p
LEFT JOIN billing.bill AS b ON b.id = p.bill_id
WHERE p.status = 'COMPLETED';
COMMENT ON VIEW mis.v_collection IS 'Completed receipts and refunds by day, kind, mode and bill type';

CREATE VIEW mis.v_due AS
SELECT bb.bill_type, (b.finalized_at AT TIME ZONE 'Asia/Kolkata')::date AS finalized_on, bb.balance_due
FROM billing.v_bill_balance AS bb
JOIN billing.bill AS b ON b.id = bb.bill_id
WHERE bb.status = 'FINAL' AND bb.balance_due > 0;

CREATE VIEW mis.v_claim AS
SELECT py.code AS payer_code, py.name AS payer_name, py.payer_type, c.status,
       (c.created_at AT TIME ZONE 'Asia/Kolkata')::date AS opened_on,
       c.claimed_amount, c.approved_amount, c.settled_amount
FROM billing.claim AS c
JOIN billing.patient_policy AS pp ON pp.id = c.policy_id
JOIN billing.payer AS py ON py.id = pp.payer_id;

CREATE VIEW mis.v_diagnosis AS
SELECT (dx.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
       dx.icd10_code,
       left(dx.icd10_code, 3) AS icd10_category,
       e.encounter_type,
       dep.code AS department_code,
       (SELECT n.condition FROM mis.notifiable_condition AS n
        WHERE dx.icd10_code LIKE n.icd10_prefix || '%'
        ORDER BY length(n.icd10_prefix) DESC LIMIT 1) AS notifiable_condition
FROM clinical.diagnosis AS dx
JOIN clinical.encounter AS e ON e.id = dx.encounter_id
JOIN core.department AS dep ON dep.id = e.department_id
WHERE dx.icd10_code IS NOT NULL AND NOT dx.is_entered_in_error;
COMMENT ON VIEW mis.v_diagnosis IS 'Coded diagnoses by day, ICD-10 category, setting and department; IDSP-notifiable flag';

CREATE VIEW mis.v_critical_result AS
SELECT (cr.reported_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
       s.code AS service_code,
       s.name AS service_name,
       extract(epoch FROM (cr.communicated_at - cr.reported_at)) / 60 AS minutes_to_call
FROM clinical.critical_result AS cr
JOIN clinical.service_order AS o ON o.id = cr.service_order_id
JOIN billing.service AS s ON s.id = o.service_id;

CREATE VIEW mis.v_emergency_visit AS
SELECT (v.arrived_at AT TIME ZONE 'Asia/Kolkata')::date AS day, v.triage_category, v.disposition,
       (m.id IS NOT NULL) AS is_mlc
FROM emergency.visit AS v
LEFT JOIN emergency.mlc AS m ON m.visit_id = v.id;

-- Indexes the dashboards' date filters use
CREATE INDEX payment_received_idx ON billing.payment (received_at) WHERE status = 'COMPLETED';
CREATE INDEX diagnosis_created_idx ON clinical.diagnosis (created_at) WHERE icd10_code IS NOT NULL;
CREATE INDEX critical_result_reported_idx ON clinical.critical_result (reported_at);
CREATE INDEX bed_assignment_period_idx ON ipd.bed_assignment (assigned_at, released_at);
CREATE INDEX admission_period_idx ON ipd.admission (admitted_at, discharged_at);

-- ---------------------------------------------------------------- reference data
INSERT INTO billing.service (code, name, category, department_id, sac_code, charge_unit)
SELECT s.code, s.name, s.category, d.id, '999311', s.unit
FROM (VALUES
    ('OT-HR',   'Operation Theatre Charges',      'OT',         NULL,   'PER_HOUR'),
    ('ANS-GA',  'Anaesthesia - General',          'PROCEDURE',  'ANES', 'PER_UNIT'),
    ('ANS-RA',  'Anaesthesia - Spinal / Epidural / Regional', 'PROCEDURE', 'ANES', 'PER_UNIT'),
    ('ANS-LA',  'Anaesthesia - Local / Monitored Sedation', 'PROCEDURE', 'ANES', 'PER_UNIT'),
    ('CNS-SUT', 'Suture Pack',                    'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-DRP', 'Sterile Drape Set',              'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-GLV', 'Sterile Surgical Gloves (pair)', 'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-CTH', 'Foley Catheter with Bag',        'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-IVS', 'IV Cannula and Infusion Set',    'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-ETT', 'Endotracheal Tube',              'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-CAU', 'Disposable Cautery Pencil',      'CONSUMABLE', NULL,   'PER_UNIT'),
    ('CNS-SPN', 'Spinal Needle',                  'CONSUMABLE', NULL,   'PER_UNIT')
) AS s (code, name, category, dept_code, unit)
LEFT JOIN core.department AS d ON d.code = s.dept_code;

-- Indicative rates (general tariff; CGHS 80% and PM-JAY 70% of it, as seeded at install)
INSERT INTO billing.tariff_rate (tariff_plan_id, service_id, bed_category, amount, valid_from)
SELECT tp.id, sv.id, 'ALL', round(r.amount * f.factor), DATE '2026-04-01'
FROM (VALUES ('OT-HR', 3000.00), ('ANS-GA', 4000.00), ('ANS-RA', 2500.00), ('ANS-LA', 1000.00),
             ('CNS-SUT', 450.00), ('CNS-DRP', 350.00), ('CNS-GLV', 60.00), ('CNS-CTH', 250.00),
             ('CNS-IVS', 180.00), ('CNS-ETT', 300.00), ('CNS-CAU', 600.00), ('CNS-SPN', 400.00)) AS r (code, amount)
JOIN billing.service AS sv ON sv.code = r.code
CROSS JOIN (VALUES ('GENERAL', 1.00), ('CGHS', 0.80), ('PMJAY', 0.70)) AS f (plan, factor)
JOIN billing.tariff_plan AS tp ON tp.code = f.plan;

INSERT INTO billing.package_service (package_id, service_id, max_quantity)
SELECT pk.id, sv.id, m.max_quantity
FROM (VALUES ('PKG-LAPC', 'OT-HR', NULL::int), ('PKG-LAPC', 'ANS-GA', 1)) AS m (package_code, service_code, max_quantity)
JOIN billing.service AS pk ON pk.code = m.package_code
JOIN billing.service AS sv ON sv.code = m.service_code;

-- Two operation theatre suites for the 50-bed hospital
INSERT INTO ot.theatre (code, name) VALUES
    ('OT-1', 'Operation Theatre 1 (Major)'),
    ('OT-2', 'Operation Theatre 2 (Major / Minor)');

-- IDSP / IHIP notifiable conditions by ICD-10 prefix (starter list: review with the district
-- surveillance officer)
INSERT INTO mis.notifiable_condition (icd10_prefix, condition) VALUES
    ('A00', 'Cholera'), ('A01', 'Typhoid / enteric fever'), ('A09', 'Acute diarrhoeal disease'),
    ('A15', 'Tuberculosis'), ('A16', 'Tuberculosis'), ('A17', 'Tuberculosis'), ('A18', 'Tuberculosis'), ('A19', 'Tuberculosis'),
    ('A27', 'Leptospirosis'), ('A33', 'Neonatal tetanus'), ('A35', 'Tetanus'), ('A36', 'Diphtheria'), ('A37', 'Pertussis'),
    ('A39', 'Meningococcal disease'), ('A80', 'Acute flaccid paralysis (polio)'), ('A82', 'Rabies'),
    ('A83.0', 'Japanese encephalitis'), ('A90', 'Dengue'), ('A91', 'Dengue'), ('A92.0', 'Chikungunya'),
    ('A97', 'Dengue'), ('B05', 'Measles'), ('B06', 'Rubella'), ('B15', 'Viral hepatitis A'), ('B16', 'Viral hepatitis B'),
    ('B17', 'Viral hepatitis (other)'), ('B50', 'Malaria (P. falciparum)'), ('B51', 'Malaria (P. vivax)'),
    ('B54', 'Malaria (unspecified)'), ('J09', 'Influenza'), ('J10', 'Influenza'), ('J11', 'Influenza'),
    ('U07.1', 'COVID-19');


COMMIT;
