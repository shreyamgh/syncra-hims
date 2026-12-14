-- =============================================================================
--  Upgrade: m-Consultation (teleconsultation), HIU record validation, health-worker role
--
--  For databases created before this change. Run once, after
--  2026-12-ot-emergency-mis.sql, as the schema owner:
--
--    docker compose exec -T postgres sh -c \
--      'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f /syncra/database/upgrades/2026-12-teleconsult-hiu-validation.sql'
--
--  A new database gets all of this from init-schema.sql.
-- =============================================================================

SET client_min_messages = warning;

BEGIN;

CREATE SCHEMA teleconsult;

-- Health workers (ASHA, ANM, CHO at outreach centres) raise m-Consultation requests
ALTER TABLE core.staff DROP CONSTRAINT staff_staff_role_check;
ALTER TABLE core.staff ADD CONSTRAINT staff_staff_role_check CHECK (staff_role IN (
    'DOCTOR', 'NURSE', 'RECEPTIONIST', 'BILLING_CLERK', 'PHARMACIST', 'LAB_TECHNICIAN', 'RADIOGRAPHER', 'RADIOLOGIST',
    'MRD_OFFICER', 'ADMINISTRATOR', 'HEALTH_WORKER'));
ALTER TABLE iam.user_account DROP CONSTRAINT user_account_roles_check;
ALTER TABLE iam.user_account ADD CONSTRAINT user_account_roles_check CHECK (cardinality(roles) BETWEEN 1 AND 4 AND roles <@ ARRAY[
    'DOCTOR', 'NURSE', 'RECEPTIONIST', 'BILLING_CLERK', 'PHARMACIST', 'LAB_TECHNICIAN',
    'RADIOGRAPHER', 'RADIOLOGIST', 'MRD_OFFICER', 'ADMINISTRATOR', 'HEALTH_WORKER']::text[]);

-- Teleconsultation encounters
ALTER TABLE clinical.encounter DROP CONSTRAINT encounter_encounter_type_check;
ALTER TABLE clinical.encounter ADD CONSTRAINT encounter_encounter_type_check
    CHECK (encounter_type IN ('OPD', 'IPD', 'EMERGENCY', 'DAYCARE', 'TELE'));
COMMENT ON TABLE clinical.encounter IS 'One OPD visit, IPD stay, emergency, day-care or teleconsultation episode; FHIR Encounter; ABDM care context';

-- Provisional registration (m-Consultation intake); the front office completes the record
ALTER TABLE patient.patient ADD COLUMN is_provisional boolean NOT NULL DEFAULT false;

-- HAPI FHIR R4 validation of records received from other hospitals
ALTER TABLE abdm.hiu_health_record
    ADD COLUMN validation_errors   integer CHECK (validation_errors >= 0),
    ADD COLUMN validation_warnings integer CHECK (validation_warnings >= 0),
    ADD COLUMN validation_issues   jsonb   CHECK (validation_issues IS NULL OR jsonb_typeof(validation_issues) = 'array');

-- =============================================================================
--  TELECONSULT: m-Consultation, as in e-Sushrut. A health worker at an outreach centre
--  (or the hospital's tele-desk, for a patient who phoned in) registers or finds the patient,
--  answers the pre-consultation screening and raises a request with a severity; doctors take
--  requests from their queue on the Doctor Desk, consult by video, and sign the prescription,
--  which is archived in the encounter as a PDF.
-- =============================================================================

-- Pre-consultation screening. A "yes" to a red-flag question makes a ROUTINE request impossible.
CREATE TABLE teleconsult.screening_question (
    code       varchar(20)  PRIMARY KEY CHECK (code ~ '^[A-Z][A-Z_]{1,19}$'),
    question   varchar(200) NOT NULL CHECK (btrim(question) <> ''),
    red_flag   boolean      NOT NULL DEFAULT false,
    sort_order smallint     NOT NULL,
    is_active  boolean      NOT NULL DEFAULT true
);
COMMENT ON TABLE teleconsult.screening_question IS
    'Pre-consultation symptom screening asked at intake; red flags force URGENT or EMERGENCY severity';

CREATE TABLE teleconsult.request (
    id                  uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    request_number      varchar(16)  NOT NULL UNIQUE DEFAULT core.next_document_number('TCR'),
    patient_id          uuid         NOT NULL,
    encounter_id        uuid         NOT NULL UNIQUE,
    department_id       uuid         NOT NULL REFERENCES core.department (id),
    -- PATIENT: the patient asked (by phone, at the tele-desk); HEALTH_WORKER: raised from an outreach centre
    source              varchar(14)  NOT NULL CHECK (source IN ('PATIENT', 'HEALTH_WORKER')),
    centre_name         varchar(150),
    requested_by        uuid         NOT NULL REFERENCES core.staff (id),
    contact_mobile      varchar(10)  NOT NULL CHECK (contact_mobile ~ '^[6-9][0-9]{9}$'),
    chief_complaint     varchar(500) NOT NULL CHECK (btrim(chief_complaint) <> ''),
    symptom_days        smallint     CHECK (symptom_days BETWEEN 0 AND 3650),
    severity            varchar(10)  NOT NULL CHECK (severity IN ('ROUTINE', 'URGENT', 'EMERGENCY')),
    -- Red-flag answers, counted by the database as the screening is recorded
    red_flags           smallint     NOT NULL DEFAULT 0 CHECK (red_flags >= 0),
    preferred_doctor_id uuid         REFERENCES core.staff (id),
    status              varchar(10)  NOT NULL DEFAULT 'WAITING' CHECK (status IN ('WAITING', 'IN_CALL', 'COMPLETED', 'CANCELLED')),
    doctor_id           uuid         REFERENCES core.staff (id),
    -- Video room of this consultation (WebRTC signalling key and external meeting room name)
    video_room          char(32)     NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '')
                                     CHECK (video_room ~ '^[0-9a-f]{32}$'),
    requested_at        timestamptz  NOT NULL DEFAULT now(),
    started_at          timestamptz,
    ended_at            timestamptz,
    outcome             varchar(16)  CHECK (outcome IN ('PRESCRIBED', 'ADVICE_ONLY', 'VISIT_HOSPITAL', 'REFER_EMERGENCY')),
    outcome_note        varchar(500),
    cancel_reason       varchar(300),
    version             bigint       NOT NULL DEFAULT 0,
    created_at          timestamptz  NOT NULL DEFAULT now(),
    created_by          varchar(64)  NOT NULL DEFAULT 'system',
    updated_at          timestamptz  NOT NULL DEFAULT now(),
    updated_by          varchar(64),
    CONSTRAINT tc_request_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT tc_request_centre CHECK (source <> 'HEALTH_WORKER' OR btrim(COALESCE(centre_name, '')) <> ''),
    CONSTRAINT tc_request_doctor CHECK (status NOT IN ('IN_CALL', 'COMPLETED') OR (doctor_id IS NOT NULL AND started_at IS NOT NULL)),
    CONSTRAINT tc_request_completed CHECK ((status = 'COMPLETED') = (outcome IS NOT NULL)
                                           AND (status <> 'COMPLETED' OR ended_at IS NOT NULL)),
    CONSTRAINT tc_request_cancelled CHECK ((status = 'CANCELLED') = (cancel_reason IS NOT NULL)
                                           AND (status <> 'CANCELLED' OR ended_at IS NOT NULL)),
    CONSTRAINT tc_request_outcome_note CHECK (outcome NOT IN ('VISIT_HOSPITAL', 'REFER_EMERGENCY')
                                              OR btrim(COALESCE(outcome_note, '')) <> ''),
    CONSTRAINT tc_request_timeline CHECK ((started_at IS NULL OR started_at >= requested_at)
                                          AND (ended_at IS NULL OR ended_at >= COALESCE(started_at, requested_at)))
);
COMMENT ON TABLE teleconsult.request IS 'm-Consultation request: intake, queue, video consultation and outcome (TCR number)';
-- One open request per patient
CREATE UNIQUE INDEX tc_request_one_open ON teleconsult.request (patient_id) WHERE status IN ('WAITING', 'IN_CALL');
CREATE INDEX tc_request_queue_idx ON teleconsult.request (department_id, status, requested_at);
CREATE INDEX tc_request_requester_idx ON teleconsult.request (requested_by, requested_at DESC);
CREATE INDEX tc_request_day_idx ON teleconsult.request (requested_at);

CREATE TABLE teleconsult.screening_answer (
    request_id    uuid        NOT NULL REFERENCES teleconsult.request (id),
    question_code varchar(20) NOT NULL REFERENCES teleconsult.screening_question (code),
    answer        boolean     NOT NULL,
    PRIMARY KEY (request_id, question_code)
);

-- WebRTC signalling between the doctor's desk and the patient's side (offer, answer, ICE
-- candidates). Ephemeral: deleted when the consultation ends.
CREATE TABLE teleconsult.signal (
    id          bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id  uuid         NOT NULL REFERENCES teleconsult.request (id),
    sender      varchar(6)   NOT NULL CHECK (sender IN ('DOCTOR', 'SITE')),
    kind        varchar(10)  NOT NULL CHECK (kind IN ('offer', 'answer', 'candidate', 'bye')),
    payload     text         NOT NULL CHECK (octet_length(payload) <= 16384),
    created_at  timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX tc_signal_request_idx ON teleconsult.signal (request_id, id);

CREATE FUNCTION teleconsult.guard_request() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_encounter clinical.encounter%ROWTYPE;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'm-Consultation request % is never deleted; cancel it', OLD.request_number USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'WAITING' OR NEW.doctor_id IS NOT NULL OR NEW.started_at IS NOT NULL THEN
            RAISE EXCEPTION 'An m-Consultation request enters the queue as WAITING' USING ERRCODE = 'SYN04';
        END IF;
        SELECT * INTO v_encounter FROM clinical.encounter WHERE id = NEW.encounter_id;
        IF v_encounter.encounter_type <> 'TELE' OR v_encounter.status <> 'PLANNED'
           OR v_encounter.department_id <> NEW.department_id THEN
            RAISE EXCEPTION 'An m-Consultation request opens a planned teleconsultation encounter of its department'
                USING ERRCODE = 'SYN04';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM patient.patient p WHERE p.id = NEW.patient_id AND p.is_active
                                                         AND p.merged_into_id IS NULL AND NOT p.is_deceased) THEN
            RAISE EXCEPTION 'm-Consultation is requested for an active, living patient' USING ERRCODE = 'SYN04';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM core.staff s WHERE s.id = NEW.requested_by AND s.is_active) THEN
            RAISE EXCEPTION 'The requester must be active staff' USING ERRCODE = 'SYN04';
        END IF;
        IF NEW.red_flags > 0 THEN
            RAISE EXCEPTION 'Red flags are counted from the screening answers' USING ERRCODE = 'SYN04';
        END IF;
        RETURN NEW;
    END IF;

    IF OLD.status IN ('COMPLETED', 'CANCELLED') THEN
        RAISE EXCEPTION 'm-Consultation % is % and can no longer change', OLD.request_number, lower(OLD.status)
            USING ERRCODE = 'SYN01';
    END IF;
    IF (NEW.request_number, NEW.patient_id, NEW.encounter_id, NEW.department_id, NEW.source, NEW.centre_name,
        NEW.requested_by, NEW.contact_mobile, NEW.chief_complaint, NEW.symptom_days, NEW.requested_at, NEW.video_room)
       IS DISTINCT FROM
       (OLD.request_number, OLD.patient_id, OLD.encounter_id, OLD.department_id, OLD.source, OLD.centre_name,
        OLD.requested_by, OLD.contact_mobile, OLD.chief_complaint, OLD.symptom_days, OLD.requested_at, OLD.video_room) THEN
        RAISE EXCEPTION 'The intake of m-Consultation % is a record of what was reported and does not change',
            OLD.request_number USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
           (OLD.status = 'WAITING' AND NEW.status IN ('IN_CALL', 'CANCELLED'))
        OR (OLD.status = 'IN_CALL' AND NEW.status IN ('WAITING', 'COMPLETED', 'CANCELLED'))) THEN
        RAISE EXCEPTION 'm-Consultation % cannot go from % to %', OLD.request_number, OLD.status, NEW.status
            USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.status = 'WAITING' AND (NEW.doctor_id IS NOT NULL OR NEW.started_at IS NOT NULL) THEN
        RAISE EXCEPTION 'A request back in the queue has no doctor' USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.status = 'IN_CALL' AND OLD.status = 'WAITING'
       AND NOT EXISTS (SELECT 1 FROM core.staff s WHERE s.id = NEW.doctor_id AND s.staff_role = 'DOCTOR' AND s.is_active) THEN
        RAISE EXCEPTION 'Only an active doctor takes an m-Consultation' USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.status = 'IN_CALL' AND OLD.status = 'IN_CALL' AND NEW.doctor_id IS DISTINCT FROM OLD.doctor_id THEN
        RAISE EXCEPTION 'm-Consultation % is with another doctor', OLD.request_number USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.red_flags > 0 AND NEW.severity = 'ROUTINE' THEN
        RAISE EXCEPTION 'm-Consultation % has % red-flag symptom(s): it is URGENT or EMERGENCY, never ROUTINE',
            OLD.request_number, NEW.red_flags USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.status = 'COMPLETED' AND NEW.outcome = 'PRESCRIBED'
       AND NOT EXISTS (SELECT 1 FROM clinical.prescription rx WHERE rx.encounter_id = NEW.encounter_id
                                                                AND rx.status = 'ISSUED') THEN
        RAISE EXCEPTION 'm-Consultation % has no signed prescription: sign it first, or choose another outcome',
            OLD.request_number USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_tc_request_guard
    BEFORE INSERT OR UPDATE OR DELETE ON teleconsult.request
    FOR EACH ROW EXECUTE FUNCTION teleconsult.guard_request();

-- A finished consultation leaves no signalling data behind.
CREATE FUNCTION teleconsult.purge_signals() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status <> OLD.status AND NEW.status IN ('WAITING', 'COMPLETED', 'CANCELLED') THEN
        DELETE FROM teleconsult.signal WHERE request_id = NEW.id;
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_tc_request_purge_signals
    AFTER UPDATE OF status ON teleconsult.request
    FOR EACH ROW EXECUTE FUNCTION teleconsult.purge_signals();

-- Answers are recorded at intake, never changed; each red-flag "yes" is counted on the request
-- (whose guard then refuses a ROUTINE severity).
CREATE FUNCTION teleconsult.record_answer() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_status varchar;
BEGIN
    SELECT status INTO v_status FROM teleconsult.request WHERE id = NEW.request_id FOR UPDATE;
    IF v_status <> 'WAITING' THEN
        RAISE EXCEPTION 'The screening is answered at intake, while the request waits' USING ERRCODE = 'SYN04';
    END IF;
    IF NEW.answer AND EXISTS (SELECT 1 FROM teleconsult.screening_question q WHERE q.code = NEW.question_code AND q.red_flag) THEN
        UPDATE teleconsult.request SET red_flags = red_flags + 1 WHERE id = NEW.request_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_tc_answer_record
    BEFORE INSERT ON teleconsult.screening_answer
    FOR EACH ROW EXECUTE FUNCTION teleconsult.record_answer();
CREATE TRIGGER trg_tc_answer_final
    BEFORE UPDATE OR DELETE ON teleconsult.screening_answer
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

CREATE FUNCTION teleconsult.guard_signal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM teleconsult.request r WHERE r.id = NEW.request_id AND r.status = 'IN_CALL') THEN
        RAISE EXCEPTION 'Video signalling is exchanged only while the consultation is in progress' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_tc_signal_guard
    BEFORE INSERT ON teleconsult.signal
    FOR EACH ROW EXECUTE FUNCTION teleconsult.guard_signal();

-- Telemedicine Practice Guidelines 2020 (Board of Governors in supersession of the MCI): Schedule X
-- drugs (and NDPS substances) are never prescribed by teleconsultation.
CREATE FUNCTION teleconsult.guard_prescription_item() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.drug_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM clinical.prescription rx JOIN clinical.encounter e ON e.id = rx.encounter_id
                   WHERE rx.id = NEW.prescription_id AND e.encounter_type = 'TELE')
       AND EXISTS (SELECT 1 FROM pharmacy.drug d WHERE d.id = NEW.drug_id AND d.schedule = 'X') THEN
        RAISE EXCEPTION 'Schedule X drugs cannot be prescribed by teleconsultation (Telemedicine Practice Guidelines 2020): %',
            NEW.drug_text USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_prescription_item_tele_guard
    BEFORE INSERT ON clinical.prescription_item
    FOR EACH ROW EXECUTE FUNCTION teleconsult.guard_prescription_item();

-- Documents filed in the encounter record, such as the PDF of a signed teleconsultation
-- prescription. Written once: the database checks the SHA-256 and never lets the bytes change.
CREATE TABLE clinical.encounter_document (
    id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id   uuid         NOT NULL,
    patient_id     uuid         NOT NULL,
    document_type  varchar(16)  NOT NULL CHECK (document_type IN ('PRESCRIPTION')),
    source_id      uuid         NOT NULL,
    title          varchar(150) NOT NULL CHECK (btrim(title) <> ''),
    media_type     varchar(40)  NOT NULL CHECK (media_type = 'application/pdf'),
    content        bytea        NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 5242880),
    sha256         char(64)     NOT NULL,
    created_at     timestamptz  NOT NULL DEFAULT now(),
    created_by     varchar(64)  NOT NULL,
    CONSTRAINT encounter_document_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT encounter_document_once UNIQUE (document_type, source_id),
    CONSTRAINT encounter_document_checksum CHECK (sha256 = encode(sha256(content), 'hex')),
    CONSTRAINT encounter_document_pdf CHECK (substring(content FROM 1 FOR 5) = '\x255044462d'::bytea)
);
COMMENT ON TABLE clinical.encounter_document IS 'Documents archived in the encounter record (signed prescription PDFs); write-once';
CREATE INDEX encounter_document_encounter_idx ON clinical.encounter_document (encounter_id);

CREATE FUNCTION clinical.guard_encounter_document() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.document_type = 'PRESCRIPTION'
       AND NOT EXISTS (SELECT 1 FROM clinical.prescription rx WHERE rx.id = NEW.source_id AND rx.status = 'ISSUED'
                                                              AND rx.encounter_id = NEW.encounter_id) THEN
        RAISE EXCEPTION 'Only a signed prescription of this encounter is archived' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_encounter_document_guard
    BEFORE INSERT ON clinical.encounter_document
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_encounter_document();
CREATE TRIGGER trg_encounter_document_final
    BEFORE UPDATE OR DELETE ON clinical.encounter_document
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

CREATE TRIGGER trg_request_updated_at BEFORE UPDATE ON teleconsult.request
    FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();

-- m-Consultations: department, source, severity, outcome and waiting time (no patient identifiers)
CREATE VIEW mis.v_teleconsult AS
SELECT (r.requested_at AT TIME ZONE 'Asia/Kolkata')::date AS day, d.code AS department_code, d.name AS department_name,
       r.source, r.severity, r.status, r.outcome, (r.red_flags > 0) AS has_red_flag,
       CASE WHEN r.started_at IS NOT NULL THEN extract(epoch FROM (r.started_at - r.requested_at)) / 60 END AS wait_minutes
FROM teleconsult.request AS r
JOIN core.department AS d ON d.id = r.department_id;

-- Pre-consultation screening for m-Consultation (red flags force URGENT or EMERGENCY)
INSERT INTO teleconsult.screening_question (code, question, red_flag, sort_order) VALUES
    ('BREATHLESS', 'Difficulty in breathing, or breathless at rest?', true, 10),
    ('CHEST_PAIN', 'Chest pain, pressure or tightness?', true, 20),
    ('UNCONSCIOUS', 'Fainting, unusual drowsiness, confusion or unconsciousness?', true, 30),
    ('STROKE_SIGNS', 'Sudden weakness of the face, an arm or a leg, or slurred speech?', true, 40),
    ('SEIZURE', 'A fit (seizure) today?', true, 50),
    ('BLEEDING', 'Heavy bleeding: vomiting blood, black stools, bleeding in pregnancy or from an injury?', true, 60),
    ('SEVERE_PAIN', 'Severe pain (abdomen, head) that started suddenly?', true, 70),
    ('FEVER', 'Fever in the last three days?', false, 80),
    ('COUGH', 'Cough, cold or sore throat?', false, 90),
    ('DIARRHOEA', 'Loose stools or vomiting?', false, 100),
    ('PREGNANT', 'Pregnant, or could be pregnant?', false, 110),
    ('CHRONIC', 'Known diabetes, high blood pressure, or heart, kidney or lung disease?', false, 120);

COMMIT;
