-- =============================================================================
--  Syncra HIMS — database schema v1 (PostgreSQL 16)
--
--  Applied once, on first boot of an empty data volume, by
--  infra/postgres/initdb/10-apply-schema.sh (as the schema owner). Later changes
--  ship as Flyway migrations V2+, with this file as the V1 baseline.
--
--  Schemas (one per bounded context / owning service)
--    core      departments, staff, document numbering, shared helpers
--    patient   registration and UHID (SYNC-YYYYMMDD-XXXX)
--    clinical  encounters and the EMR: vitals, complaints, diagnoses, notes,
--              allergies, prescriptions, investigation orders, CDSS alerts
--    opd       outpatient token queue
--    ipd       wards, the 50 beds, admissions, bed assignments
--    pharmacy  drug formulary (generics, branded products)
--    billing   service catalogue, tariff plans, bills, payments
--    imaging   PACS (Orthanc) study index
--    abdm      ABHA verification, care contexts, consents, HIP data transfers
--    audit     append-only access/audit trail
--    iam       staff sign-in accounts, refresh tokens, sign-in events
--    ot        operation theatres, bookings, PAC, anaesthesia and intra-operative records
--    emergency casualty visits, triage, medico-legal case register
--    mis       identifier-free views for the MIS dashboards
--    teleconsult  m-Consultation requests, screening, video signalling
--
--  Conventions
--    * uuid primary keys (gen_random_uuid), timestamptz everywhere.
--    * Business dates use the hospital's time zone via core.ist_today().
--    * Enumerations are varchar + CHECK (JPA-friendly, evolvable).
--    * Mutable aggregates carry `version` for JPA optimistic locking.
--    * Clinical rows are never deleted: they are marked entered-in-error,
--      signed/issued/finalised records are immutable (enforced by triggers).
--    * Custom SQLSTATEs raised by this schema, for services to map:
--        SYN01  record is immutable in its current state      (HTTP 409)
--        SYN02  numbering capacity exhausted                   (HTTP 503)
--        SYN03  bed, ward or OT slot unavailable               (HTTP 409)
--        SYN04  workflow precondition not met                  (HTTP 422)
-- =============================================================================

SET client_min_messages = warning;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;    -- digest() for hashing
CREATE EXTENSION IF NOT EXISTS pg_trgm;     -- fuzzy name search
CREATE EXTENSION IF NOT EXISTS btree_gist;  -- exclusion constraints (bed double-booking, tariff overlap)

CREATE SCHEMA core;
CREATE SCHEMA patient;
CREATE SCHEMA clinical;
CREATE SCHEMA opd;
CREATE SCHEMA ipd;
CREATE SCHEMA pharmacy;
CREATE SCHEMA billing;
CREATE SCHEMA imaging;
CREATE SCHEMA abdm;
CREATE SCHEMA audit;
CREATE SCHEMA iam;
CREATE SCHEMA ot;
CREATE SCHEMA emergency;
CREATE SCHEMA mis;
CREATE SCHEMA teleconsult;

COMMENT ON SCHEMA core     IS 'Shared reference data, staff and document numbering';
COMMENT ON SCHEMA patient  IS 'Patient registration and UHID';
COMMENT ON SCHEMA clinical IS 'Encounters and the electronic medical record';
COMMENT ON SCHEMA opd      IS 'Outpatient department token queue';
COMMENT ON SCHEMA ipd      IS 'Inpatient wards, beds, admissions';
COMMENT ON SCHEMA pharmacy IS 'Drug formulary';
COMMENT ON SCHEMA billing  IS 'Tariffs, bills and payments';
COMMENT ON SCHEMA imaging  IS 'PACS study index (Orthanc)';
COMMENT ON SCHEMA abdm     IS 'Ayushman Bharat Digital Mission integration (ABHA, HIP)';
COMMENT ON SCHEMA audit    IS 'Append-only audit trail';


-- =============================================================================
--  CORE
-- =============================================================================

CREATE FUNCTION core.ist_today() RETURNS date
LANGUAGE sql STABLE PARALLEL SAFE AS $$
    SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date
$$;
COMMENT ON FUNCTION core.ist_today() IS
    'Current business date in the hospital time zone, independent of server/session TimeZone';

CREATE FUNCTION core.set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END
$$;

CREATE FUNCTION core.forbid_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '%.% is append-only: % is not permitted', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'SYN01';
END
$$;

-- Indian financial year (April-March) label, e.g. 2026-11-20 -> '26-27'
CREATE FUNCTION core.fiscal_year_label(p_day date) RETURNS varchar
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT lpad((fy % 100)::text, 2, '0') || '-' || lpad(((fy + 1) % 100)::text, 2, '0')
    FROM (SELECT CASE WHEN extract(month FROM p_day) >= 4
                      THEN extract(year FROM p_day)::int
                      ELSE extract(year FROM p_day)::int - 1 END AS fy) AS s
$$;

CREATE TABLE core.document_counter (
    doc_type    varchar(3) NOT NULL CHECK (doc_type ~ '^[A-Z]{3}$'),
    fiscal_year varchar(5) NOT NULL CHECK (fiscal_year ~ '^[0-9]{2}-[0-9]{2}$'),
    last_value  integer    NOT NULL CHECK (last_value >= 1),
    PRIMARY KEY (doc_type, fiscal_year)
);
COMMENT ON TABLE core.document_counter IS
    'Per-financial-year serials for bills, receipts, admissions, accession numbers';

-- Gap-free, concurrency-safe document numbers: '{TYPE}/{YY-YY}/{NNNNNN}' (16 chars,
-- the GST Rule 46/49 maximum). The counter row stays locked until the calling
-- transaction ends, so a rollback returns the number.
--   OPB OPD bill   IPB IPD bill   PHB pharmacy bill   ERB emergency bill
--   RCT receipt    RFD refund     ADM admission       RAD radiology accession
--   IND ward indent    CLM insurance / scheme claim
--   OTB OT booking     ERV emergency visit    MLC medico-legal case
--   TCR teleconsultation (m-Consultation) request
CREATE FUNCTION core.next_document_number(p_doc_type varchar, p_at timestamptz DEFAULT now())
RETURNS varchar
LANGUAGE plpgsql AS $$
DECLARE
    v_fy  varchar := core.fiscal_year_label((p_at AT TIME ZONE 'Asia/Kolkata')::date);
    v_seq integer;
BEGIN
    INSERT INTO core.document_counter AS c (doc_type, fiscal_year, last_value)
    VALUES (p_doc_type, v_fy, 1)
    ON CONFLICT (doc_type, fiscal_year) DO UPDATE SET last_value = c.last_value + 1
    RETURNING c.last_value INTO v_seq;

    IF v_seq > 999999 THEN
        RAISE EXCEPTION '% numbering exhausted for financial year %', p_doc_type, v_fy
            USING ERRCODE = 'SYN02';
    END IF;
    RETURN p_doc_type || '/' || v_fy || '/' || lpad(v_seq::text, 6, '0');
END
$$;

CREATE TABLE core.department (
    id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code        varchar(8)   NOT NULL UNIQUE CHECK (code ~ '^[A-Z]{2,8}$'),
    name        varchar(100) NOT NULL,
    is_clinical boolean      NOT NULL DEFAULT true,
    opd_enabled boolean      NOT NULL DEFAULT true,
    is_active   boolean      NOT NULL DEFAULT true,
    created_at  timestamptz  NOT NULL DEFAULT now(),
    updated_at  timestamptz  NOT NULL DEFAULT now()
);

CREATE TABLE core.staff (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    iam_subject          varchar(64)  UNIQUE,
    employee_code        varchar(20)  NOT NULL UNIQUE,
    title                varchar(10),
    full_name            varchar(150) NOT NULL,
    staff_role           varchar(20)  NOT NULL CHECK (staff_role IN (
                             'DOCTOR', 'NURSE', 'RECEPTIONIST', 'BILLING_CLERK', 'PHARMACIST',
                             'LAB_TECHNICIAN', 'RADIOGRAPHER', 'RADIOLOGIST', 'MRD_OFFICER',
                             'ADMINISTRATOR', 'HEALTH_WORKER')),
    department_id        uuid         REFERENCES core.department (id),
    qualification        varchar(150),
    council_registration varchar(40),
    hpr_id               varchar(32)  UNIQUE,
    mobile               varchar(10)  CHECK (mobile ~ '^[6-9][0-9]{9}$'),
    email                varchar(254),
    is_active            boolean      NOT NULL DEFAULT true,
    version              bigint       NOT NULL DEFAULT 0,
    created_at           timestamptz  NOT NULL DEFAULT now(),
    updated_at           timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT staff_doctor_registration
        CHECK (staff_role NOT IN ('DOCTOR', 'RADIOLOGIST') OR council_registration IS NOT NULL)
);
COMMENT ON COLUMN core.staff.iam_subject IS 'JWT "sub" of this person''s login';
COMMENT ON COLUMN core.staff.council_registration IS 'NMC / State Medical Council registration number (printed on prescriptions)';
COMMENT ON COLUMN core.staff.hpr_id IS 'ABDM Healthcare Professionals Registry ID';
CREATE INDEX staff_department_idx ON core.staff (department_id);


-- =============================================================================
--  PATIENT
-- =============================================================================

CREATE TABLE patient.uhid_counter (
    counter_date date    PRIMARY KEY,
    last_value   integer NOT NULL CHECK (last_value >= 1)
);

-- UHID format SYNC-YYYYMMDD-XXXX: registration date (IST) + 4-digit daily serial.
CREATE FUNCTION patient.next_uhid(p_at timestamptz DEFAULT now()) RETURNS varchar
LANGUAGE plpgsql AS $$
DECLARE
    v_day date := (p_at AT TIME ZONE 'Asia/Kolkata')::date;
    v_seq integer;
BEGIN
    INSERT INTO patient.uhid_counter AS c (counter_date, last_value)
    VALUES (v_day, 1)
    ON CONFLICT (counter_date) DO UPDATE SET last_value = c.last_value + 1
    RETURNING c.last_value INTO v_seq;

    IF v_seq > 9999 THEN
        RAISE EXCEPTION 'UHID capacity exhausted for %: SYNC-YYYYMMDD-XXXX allows 9999 registrations per day', v_day
            USING ERRCODE = 'SYN02';
    END IF;
    RETURN 'SYNC-' || to_char(v_day, 'YYYYMMDD') || '-' || lpad(v_seq::text, 4, '0');
END
$$;

CREATE TABLE patient.patient (
    id                       uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    uhid                     varchar(18)  NOT NULL UNIQUE DEFAULT patient.next_uhid()
                                          CHECK (uhid ~ '^SYNC-[0-9]{8}-[0-9]{4}$'),
    title                    varchar(10)  CHECK (title IN ('Mr', 'Mrs', 'Ms', 'Miss', 'Master', 'Baby',
                                                           'Dr', 'Shri', 'Smt', 'Kumari')),
    first_name               varchar(60)  NOT NULL CHECK (btrim(first_name) <> ''),
    middle_name              varchar(60),
    last_name                varchar(60),
    full_name                text         GENERATED ALWAYS AS (
                                              first_name
                                              || COALESCE(' ' || middle_name, '')
                                              || COALESCE(' ' || last_name, '')) STORED,
    gender                   char(1)      NOT NULL CHECK (gender IN ('M', 'F', 'O', 'U')),
    date_of_birth            date         CHECK (date_of_birth >= DATE '1900-01-01'),
    dob_is_estimated         boolean      NOT NULL DEFAULT false,
    blood_group              varchar(3)   CHECK (blood_group IN ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-')),
    marital_status           varchar(10)  CHECK (marital_status IN ('SINGLE', 'MARRIED', 'WIDOWED', 'DIVORCED', 'SEPARATED')),
    relation_type            varchar(3)   CHECK (relation_type IN ('S/O', 'D/O', 'W/O', 'H/O', 'M/O', 'F/O', 'C/O')),
    relation_name            varchar(150),
    mobile                   varchar(10)  CHECK (mobile ~ '^[6-9][0-9]{9}$'),
    alternate_mobile         varchar(10)  CHECK (alternate_mobile ~ '^[6-9][0-9]{9}$'),
    email                    varchar(254),
    address_line             varchar(250),
    city_village             varchar(100),
    district_name            varchar(100),
    district_lgd_code        integer,
    state_name               varchar(60),
    state_lgd_code           smallint,
    pincode                  char(6)      CHECK (pincode ~ '^[1-9][0-9]{5}$'),
    abha_number              char(14)     CHECK (abha_number ~ '^[0-9]{14}$'),
    abha_address             varchar(100) CHECK (abha_address ~ '^[A-Za-z0-9._-]+@[a-z]+$'),
    abha_verified_at         timestamptz,
    emergency_contact_name   varchar(150),
    emergency_contact_mobile varchar(10)  CHECK (emergency_contact_mobile ~ '^[6-9][0-9]{9}$'),
    registration_source      varchar(20)  NOT NULL DEFAULT 'WALK_IN' CHECK (registration_source IN (
                                              'WALK_IN', 'ABHA_SCAN_SHARE', 'REFERRAL', 'EMERGENCY', 'TELECONSULT')),
    is_confidential          boolean      NOT NULL DEFAULT false,
    -- Registered in casualty without an identity ("Unknown male, about 35"); cleared when identified
    is_unidentified          boolean      NOT NULL DEFAULT false,
    -- Registered with minimal details for m-Consultation; the front office completes the record
    is_provisional           boolean      NOT NULL DEFAULT false,
    is_deceased              boolean      NOT NULL DEFAULT false,
    deceased_at              timestamptz,
    merged_into_id           uuid         REFERENCES patient.patient (id),
    is_active                boolean      NOT NULL DEFAULT true,
    version                  bigint       NOT NULL DEFAULT 0,
    created_at               timestamptz  NOT NULL DEFAULT now(),
    created_by               varchar(64)  NOT NULL DEFAULT 'system',
    updated_at               timestamptz  NOT NULL DEFAULT now(),
    updated_by               varchar(64),
    CONSTRAINT patient_deceased_consistent CHECK (is_deceased OR deceased_at IS NULL),
    CONSTRAINT patient_not_merged_into_self CHECK (merged_into_id IS DISTINCT FROM id),
    CONSTRAINT patient_merged_is_inactive CHECK (merged_into_id IS NULL OR NOT is_active)
);
COMMENT ON TABLE patient.patient IS 'Master patient index. UHID is assigned by default and is permanent';
COMMENT ON COLUMN patient.patient.dob_is_estimated IS 'True when only an age was given at registration';
COMMENT ON COLUMN patient.patient.relation_type IS 'Relation printed on Indian hospital records (S/O, W/O, ...)';
COMMENT ON COLUMN patient.patient.abha_number IS '14-digit ABHA number, stored without hyphens';
COMMENT ON COLUMN patient.patient.is_confidential IS 'Restricted record (VIP, sensitive diagnosis): services must apply break-glass access';

CREATE UNIQUE INDEX patient_abha_number_uq ON patient.patient (abha_number)
    WHERE abha_number IS NOT NULL AND merged_into_id IS NULL;
CREATE UNIQUE INDEX patient_abha_address_uq ON patient.patient (lower(abha_address))
    WHERE abha_address IS NOT NULL AND merged_into_id IS NULL;
CREATE INDEX patient_full_name_trgm ON patient.patient USING gin (full_name gin_trgm_ops);
CREATE INDEX patient_mobile_idx ON patient.patient (mobile) WHERE mobile IS NOT NULL;
CREATE INDEX patient_dob_gender_idx ON patient.patient (date_of_birth, gender);

CREATE FUNCTION patient.guard_uhid() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.uhid IS DISTINCT FROM OLD.uhid THEN
        RAISE EXCEPTION 'UHID % is permanent and cannot be changed', OLD.uhid USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_patient_guard_uhid
    BEFORE UPDATE OF uhid ON patient.patient
    FOR EACH ROW EXECUTE FUNCTION patient.guard_uhid();

CREATE TABLE patient.patient_identifier (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id  uuid        NOT NULL REFERENCES patient.patient (id),
    id_type     varchar(20) NOT NULL CHECK (id_type IN (
                    'PMJAY', 'CGHS', 'ECHS', 'ESIC', 'INSURANCE_MEMBER', 'EMPLOYEE', 'PASSPORT',
                    'DRIVING_LICENCE', 'VOTER_ID', 'PAN', 'RATION_CARD', 'OTHER')),
    id_value    varchar(50) NOT NULL,
    issuer      varchar(100),
    valid_until date,
    created_at  timestamptz NOT NULL DEFAULT now(),
    created_by  varchar(64) NOT NULL DEFAULT 'system',
    CONSTRAINT patient_identifier_uq UNIQUE NULLS NOT DISTINCT (id_type, id_value, issuer)
);
COMMENT ON TABLE patient.patient_identifier IS
    'Scheme/insurance/government IDs. Aadhaar numbers are deliberately not storable (Aadhaar Act 2016 s.29); identity is established through ABHA';
CREATE INDEX patient_identifier_patient_idx ON patient.patient_identifier (patient_id);


-- =============================================================================
--  CLINICAL: encounter (anchor for EMR, billing and ABDM care contexts)
-- =============================================================================

CREATE TABLE clinical.encounter (
    id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id          uuid        NOT NULL REFERENCES patient.patient (id),
    encounter_type      varchar(10) NOT NULL CHECK (encounter_type IN ('OPD', 'IPD', 'EMERGENCY', 'DAYCARE', 'TELE')),
    department_id       uuid        NOT NULL REFERENCES core.department (id),
    attending_doctor_id uuid        REFERENCES core.staff (id),
    status              varchar(12) NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN (
                            'PLANNED', 'ARRIVED', 'IN_PROGRESS', 'FINISHED', 'CANCELLED')),
    started_at          timestamptz NOT NULL DEFAULT now(),
    ended_at            timestamptz,
    is_mlc              boolean     NOT NULL DEFAULT false,
    mlc_number          varchar(30),
    referred_by         varchar(150),
    version             bigint      NOT NULL DEFAULT 0,
    created_at          timestamptz NOT NULL DEFAULT now(),
    created_by          varchar(64) NOT NULL DEFAULT 'system',
    updated_at          timestamptz NOT NULL DEFAULT now(),
    updated_by          varchar(64),
    CONSTRAINT encounter_period CHECK (ended_at IS NULL OR ended_at >= started_at),
    CONSTRAINT encounter_finished_has_end CHECK (status <> 'FINISHED' OR ended_at IS NOT NULL),
    -- Lets child tables prove (encounter, patient) consistency with a composite FK
    CONSTRAINT encounter_id_patient_uq UNIQUE (id, patient_id)
);
COMMENT ON TABLE clinical.encounter IS 'One OPD visit, IPD stay, emergency, day-care or teleconsultation episode; FHIR Encounter; ABDM care context';
COMMENT ON COLUMN clinical.encounter.is_mlc IS 'Medico-legal case';
CREATE INDEX encounter_patient_idx ON clinical.encounter (patient_id, started_at DESC);
CREATE INDEX encounter_doctor_active_idx ON clinical.encounter (attending_doctor_id)
    WHERE status IN ('ARRIVED', 'IN_PROGRESS');


-- =============================================================================
--  BILLING catalogue: services, tariff plans, rates (needed by OPD/IPD/orders)
-- =============================================================================

CREATE TABLE billing.service (
    id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code           varchar(16)  NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,16}$'),
    name           varchar(150) NOT NULL,
    category       varchar(16)  NOT NULL CHECK (category IN (
                       'REGISTRATION', 'CONSULTATION', 'ADMISSION', 'BED', 'NURSING', 'DOCTOR_VISIT',
                       'PROCEDURE', 'LABORATORY', 'RADIOLOGY', 'PHARMACY', 'CONSUMABLE', 'OT',
                       'PACKAGE', 'MISC')),
    department_id  uuid         REFERENCES core.department (id),
    sac_code       varchar(8)   CHECK (sac_code ~ '^[0-9]{4,8}$'),
    charge_unit    varchar(10)  NOT NULL DEFAULT 'PER_UNIT' CHECK (charge_unit IN (
                       'PER_UNIT', 'PER_VISIT', 'PER_DAY', 'PER_HOUR', 'PER_TEST', 'PER_STUDY')),
    dicom_modality varchar(4)   CHECK (dicom_modality IN ('CR', 'DX', 'CT', 'MR', 'US', 'MG', 'XA', 'RF', 'NM', 'PT', 'OT')),
    -- LOINC code of a laboratory test or panel (the code of its ABDM DiagnosticReport)
    loinc_code     varchar(10)  CHECK (loinc_code ~ '^[0-9]{1,7}-[0-9]$'),
    loinc_display  varchar(150),
    is_active      boolean      NOT NULL DEFAULT true,
    created_at     timestamptz  NOT NULL DEFAULT now(),
    updated_at     timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT service_modality_is_radiology CHECK (dicom_modality IS NULL OR category = 'RADIOLOGY'),
    CONSTRAINT service_loinc_whole CHECK ((loinc_code IS NULL) = (loinc_display IS NULL))
);
COMMENT ON COLUMN billing.service.sac_code IS 'GST Services Accounting Code (9993xx for human health services)';
COMMENT ON COLUMN billing.service.dicom_modality IS 'Modality for radiology orders (drives accession numbers / worklists)';
CREATE INDEX service_name_trgm ON billing.service USING gin (name gin_trgm_ops);

CREATE TABLE billing.tariff_plan (
    id          uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code        varchar(16)  NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_]{2,16}$'),
    name        varchar(100) NOT NULL,
    payer_type  varchar(16)  NOT NULL CHECK (payer_type IN ('SELF', 'GOVT_SCHEME', 'INSURANCE', 'CORPORATE', 'STAFF')),
    description text,
    is_default  boolean      NOT NULL DEFAULT false,
    is_active   boolean      NOT NULL DEFAULT true,
    created_at  timestamptz  NOT NULL DEFAULT now(),
    updated_at  timestamptz  NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tariff_plan_single_default ON billing.tariff_plan (is_default) WHERE is_default;

CREATE TABLE billing.tariff_rate (
    id             uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    tariff_plan_id uuid          NOT NULL REFERENCES billing.tariff_plan (id),
    service_id     uuid          NOT NULL REFERENCES billing.service (id),
    bed_category   varchar(12)   NOT NULL DEFAULT 'ALL' CHECK (bed_category IN (
                                     'ALL', 'GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU')),
    amount         numeric(12,2) NOT NULL CHECK (amount >= 0),
    gst_rate       numeric(5,2)  NOT NULL DEFAULT 0 CHECK (gst_rate BETWEEN 0 AND 40),
    valid_from     date          NOT NULL,
    valid_to       date,
    created_at     timestamptz   NOT NULL DEFAULT now(),
    created_by     varchar(64)   NOT NULL DEFAULT 'system',
    CONSTRAINT tariff_rate_validity CHECK (valid_to IS NULL OR valid_to > valid_from),
    CONSTRAINT tariff_rate_no_overlap EXCLUDE USING gist (
        tariff_plan_id WITH =, service_id WITH =, bed_category WITH =,
        daterange(valid_from, valid_to, '[)') WITH &&)
);
COMMENT ON COLUMN billing.tariff_rate.bed_category IS
    'Rate applicable to a ward class; ALL = same rate everywhere. A class-specific rate overrides ALL';
COMMENT ON COLUMN billing.tariff_rate.gst_rate IS
    'Most clinical services are GST-exempt. Non-ICU room rent above Rs 5,000/day attracts 5% GST: set it on that rate row';
COMMENT ON COLUMN billing.tariff_rate.valid_to IS 'Exclusive end date; NULL = open-ended';

CREATE FUNCTION billing.resolve_rate(
    p_tariff_plan_id uuid,
    p_service_id     uuid,
    p_bed_category   varchar DEFAULT 'ALL',
    p_on             date    DEFAULT core.ist_today())
RETURNS TABLE (tariff_rate_id uuid, amount numeric, gst_rate numeric)
LANGUAGE sql STABLE AS $$
    SELECT r.id, r.amount, r.gst_rate
    FROM billing.tariff_rate AS r
    WHERE r.tariff_plan_id = p_tariff_plan_id
      AND r.service_id = p_service_id
      AND r.bed_category IN (p_bed_category, 'ALL')
      AND daterange(r.valid_from, r.valid_to, '[)') @> p_on
    ORDER BY (r.bed_category = p_bed_category) DESC
    LIMIT 1
$$;
COMMENT ON FUNCTION billing.resolve_rate(uuid, uuid, varchar, date) IS
    'Effective rate for a service under a plan on a date; ward-class-specific rate wins over ALL';

-- Fixed-price packages. A package is a billing.service of category PACKAGE, priced per tariff
-- plan and ward class in billing.tariff_rate like any other service; these tables say what it
-- covers. While a package applied to a bill is valid (bill_package.starts_on .. ends_on), the
-- mapped services on that bill are charged at nil, up to max_quantity units where one is set.
CREATE TABLE billing.package (
    service_id    uuid         PRIMARY KEY REFERENCES billing.service (id),
    validity_days smallint     NOT NULL CHECK (validity_days BETWEEN 1 AND 60),
    inclusions    text         NOT NULL CHECK (length(btrim(inclusions)) BETWEEN 1 AND 2000),
    exclusions    text         CHECK (length(exclusions) <= 2000),
    created_at    timestamptz  NOT NULL DEFAULT now(),
    created_by    varchar(64)  NOT NULL DEFAULT 'system',
    updated_at    timestamptz  NOT NULL DEFAULT now(),
    updated_by    varchar(64)
);
COMMENT ON TABLE billing.package IS
    'Fixed-price clinical/surgical packages: the PACKAGE service, how long it covers a stay, what it includes and excludes';
COMMENT ON COLUMN billing.package.validity_days IS 'Days of the stay the package covers, from the day it starts (inclusive)';

CREATE TABLE billing.package_service (
    package_id   uuid          NOT NULL REFERENCES billing.package (service_id),
    service_id   uuid          NOT NULL REFERENCES billing.service (id),
    max_quantity numeric(10,2) CHECK (max_quantity > 0),
    PRIMARY KEY (package_id, service_id)
);
COMMENT ON COLUMN billing.package_service.max_quantity IS
    'Units included (e.g. 3 consultant visits); NULL = every unit while the package is valid. Bed and nursing days are covered by the validity window';

CREATE FUNCTION billing.guard_package() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_category varchar;
BEGIN
    SELECT category INTO v_category FROM billing.service WHERE id = NEW.service_id;
    IF TG_TABLE_NAME = 'package' THEN
        IF TG_OP = 'UPDATE' AND NEW.service_id <> OLD.service_id THEN
            RAISE EXCEPTION 'A package keeps its service' USING ERRCODE = 'SYN01';
        END IF;
        IF v_category IS DISTINCT FROM 'PACKAGE' THEN
            RAISE EXCEPTION 'A package is a service of category PACKAGE' USING ERRCODE = 'SYN04';
        END IF;
    ELSIF v_category = 'PACKAGE' THEN
        RAISE EXCEPTION 'A package cannot include another package' USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_package_guard
    BEFORE INSERT OR UPDATE ON billing.package
    FOR EACH ROW EXECUTE FUNCTION billing.guard_package();
CREATE TRIGGER trg_package_service_guard
    BEFORE INSERT OR UPDATE ON billing.package_service
    FOR EACH ROW EXECUTE FUNCTION billing.guard_package();

-- Who pays besides the patient: government schemes (CGHS, PM-JAY…), insurers, TPAs and
-- corporates. The payer's tariff plan is the rate list it reimburses at.
CREATE TABLE billing.payer (
    id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    code             varchar(16)   NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_]{2,16}$'),
    name             varchar(150)  NOT NULL,
    payer_type       varchar(16)   NOT NULL CHECK (payer_type IN ('GOVT_SCHEME', 'INSURANCE', 'TPA', 'CORPORATE')),
    scheme           varchar(8)    CHECK (scheme IN ('CGHS', 'PMJAY', 'ECHS', 'ESIC', 'STATE')),
    tariff_plan_id   uuid          NOT NULL REFERENCES billing.tariff_plan (id),
    requires_preauth boolean       NOT NULL DEFAULT true,
    copay_percent    numeric(5,2)  NOT NULL DEFAULT 0 CHECK (copay_percent BETWEEN 0 AND 100),
    is_active        boolean       NOT NULL DEFAULT true,
    created_at       timestamptz   NOT NULL DEFAULT now(),
    created_by       varchar(64)   NOT NULL DEFAULT 'system',
    updated_at       timestamptz   NOT NULL DEFAULT now(),
    updated_by       varchar(64),
    CONSTRAINT payer_scheme_is_government CHECK ((scheme IS NOT NULL) = (payer_type = 'GOVT_SCHEME'))
);
COMMENT ON COLUMN billing.payer.copay_percent IS 'Share of an approved claim the patient still pays (0 for cashless schemes)';

-- A patient's insurance policy or scheme beneficiary card. Aadhaar numbers are never stored:
-- a bare 12-digit number is refused as a card or member number.
CREATE TABLE billing.patient_policy (
    id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id    uuid          NOT NULL REFERENCES patient.patient (id),
    payer_id      uuid          NOT NULL REFERENCES billing.payer (id),
    policy_number varchar(50)   NOT NULL CHECK (policy_number ~ '^[A-Za-z0-9][A-Za-z0-9/ -]{2,49}$'
                                                AND policy_number !~ '^[0-9]{12}$'),
    member_id     varchar(50)   CHECK (member_id ~ '^[A-Za-z0-9][A-Za-z0-9/ -]{0,49}$' AND member_id !~ '^[0-9]{12}$'),
    holder_name   varchar(150),
    relation      varchar(8)    NOT NULL DEFAULT 'SELF' CHECK (relation IN ('SELF', 'SPOUSE', 'CHILD', 'PARENT', 'OTHER')),
    valid_from    date,
    valid_to      date,
    sum_insured   numeric(12,2) CHECK (sum_insured >= 0),
    is_active     boolean       NOT NULL DEFAULT true,
    created_at    timestamptz   NOT NULL DEFAULT now(),
    created_by    varchar(64)   NOT NULL DEFAULT 'system',
    updated_at    timestamptz   NOT NULL DEFAULT now(),
    updated_by    varchar(64),
    CONSTRAINT patient_policy_validity CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from),
    CONSTRAINT patient_policy_holder CHECK (relation = 'SELF' OR holder_name IS NOT NULL)
);
COMMENT ON TABLE billing.patient_policy IS
    'Insurance policies and scheme cards (PM-JAY ID, CGHS beneficiary ID). Never an Aadhaar number';
CREATE INDEX patient_policy_patient_idx ON billing.patient_policy (patient_id);
CREATE UNIQUE INDEX patient_policy_card_uq ON billing.patient_policy (payer_id, policy_number, COALESCE(member_id, ''))
    WHERE is_active;

CREATE FUNCTION billing.guard_patient_policy() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.patient_id, NEW.payer_id, NEW.created_at, NEW.created_by)
       IS DISTINCT FROM (OLD.patient_id, OLD.payer_id, OLD.created_at, OLD.created_by) THEN
        RAISE EXCEPTION 'A policy stays with its patient and payer: add a new one instead' USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_patient_policy_guard
    BEFORE UPDATE ON billing.patient_policy
    FOR EACH ROW EXECUTE FUNCTION billing.guard_patient_policy();
CREATE TRIGGER trg_patient_policy_no_delete
    BEFORE DELETE ON billing.patient_policy
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();


-- =============================================================================
--  OPD: token queue
-- =============================================================================

CREATE TABLE opd.token_counter (
    queue_date    date    NOT NULL,
    department_id uuid    NOT NULL REFERENCES core.department (id),
    last_value    integer NOT NULL CHECK (last_value >= 1),
    PRIMARY KEY (queue_date, department_id)
);

CREATE FUNCTION opd.next_token(p_department_id uuid, p_queue_date date DEFAULT core.ist_today())
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
    v_token integer;
BEGIN
    INSERT INTO opd.token_counter AS c (queue_date, department_id, last_value)
    VALUES (p_queue_date, p_department_id, 1)
    ON CONFLICT (queue_date, department_id) DO UPDATE SET last_value = c.last_value + 1
    RETURNING c.last_value INTO v_token;
    RETURN v_token;
END
$$;

CREATE TABLE opd.visit (
    id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id            uuid        NOT NULL UNIQUE,
    patient_id              uuid        NOT NULL,
    department_id           uuid        NOT NULL REFERENCES core.department (id),
    doctor_id               uuid        REFERENCES core.staff (id),
    visit_date              date        NOT NULL DEFAULT core.ist_today(),
    token_number            integer     NOT NULL CHECK (token_number > 0),
    visit_type              varchar(10) NOT NULL DEFAULT 'NEW' CHECK (visit_type IN ('NEW', 'FOLLOW_UP', 'REFERRAL', 'EMERGENCY')),
    priority                varchar(20) NOT NULL DEFAULT 'NORMAL' CHECK (priority IN (
                                'NORMAL', 'SENIOR_CITIZEN', 'PREGNANT', 'DIFFERENTLY_ABLED', 'CHILD_UNDER_5', 'EMERGENCY')),
    queue_status            varchar(16) NOT NULL DEFAULT 'WAITING' CHECK (queue_status IN (
                                'WAITING', 'CALLED', 'IN_CONSULTATION', 'ON_HOLD', 'COMPLETED', 'NO_SHOW', 'CANCELLED')),
    registered_at           timestamptz NOT NULL DEFAULT now(),
    called_at               timestamptz,
    consultation_started_at timestamptz,
    completed_at            timestamptz,
    follow_up_of_visit_id   uuid        REFERENCES opd.visit (id),
    version                 bigint      NOT NULL DEFAULT 0,
    created_at              timestamptz NOT NULL DEFAULT now(),
    created_by              varchar(64) NOT NULL DEFAULT 'system',
    updated_at              timestamptz NOT NULL DEFAULT now(),
    updated_by              varchar(64),
    CONSTRAINT visit_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT visit_token_uq UNIQUE (visit_date, department_id, token_number),
    CONSTRAINT visit_timeline CHECK (
        (consultation_started_at IS NULL OR consultation_started_at >= registered_at)
        AND (completed_at IS NULL OR completed_at >= registered_at))
);
COMMENT ON TABLE opd.visit IS 'OPD registration with a per-department daily token; token is auto-assigned when omitted';
CREATE INDEX visit_queue_idx ON opd.visit (visit_date, department_id, queue_status, token_number);
CREATE INDEX visit_doctor_queue_idx ON opd.visit (visit_date, doctor_id, queue_status) WHERE doctor_id IS NOT NULL;
CREATE INDEX visit_patient_idx ON opd.visit (patient_id, visit_date DESC);
-- A patient cannot hold two live tokens in the same department on the same day
CREATE UNIQUE INDEX visit_one_live_token ON opd.visit (patient_id, department_id, visit_date)
    WHERE queue_status IN ('WAITING', 'CALLED', 'IN_CONSULTATION', 'ON_HOLD');

CREATE FUNCTION opd.assign_token() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.token_number IS NULL THEN
        NEW.token_number := opd.next_token(NEW.department_id, NEW.visit_date);
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_visit_assign_token
    BEFORE INSERT ON opd.visit
    FOR EACH ROW EXECUTE FUNCTION opd.assign_token();


-- =============================================================================
--  IPD: wards, beds, admissions, bed assignments
-- =============================================================================

CREATE TABLE ipd.ward (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code                 varchar(8)   NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{2,8}$'),
    name                 varchar(100) NOT NULL,
    ward_type            varchar(16)  NOT NULL CHECK (ward_type IN (
                             'GENERAL', 'PAEDIATRIC', 'MATERNITY', 'ICU', 'NICU', 'HDU',
                             'SEMI_PRIVATE', 'PRIVATE', 'ISOLATION', 'DAYCARE')),
    gender_restriction   varchar(3)   NOT NULL DEFAULT 'ANY' CHECK (gender_restriction IN ('M', 'F', 'ANY')),
    default_bed_category varchar(12)  NOT NULL CHECK (default_bed_category IN ('GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU')),
    department_id        uuid         REFERENCES core.department (id),
    floor_label          varchar(20),
    is_active            boolean      NOT NULL DEFAULT true,
    created_at           timestamptz  NOT NULL DEFAULT now(),
    updated_at           timestamptz  NOT NULL DEFAULT now()
);

CREATE TABLE ipd.bed (
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    ward_id        uuid        NOT NULL REFERENCES ipd.ward (id),
    bed_code       varchar(12) NOT NULL UNIQUE,
    bed_category   varchar(12) NOT NULL CHECK (bed_category IN ('GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU')),
    status         varchar(12) NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN (
                       'AVAILABLE', 'RESERVED', 'OCCUPIED', 'CLEANING', 'MAINTENANCE', 'BLOCKED')),
    has_oxygen     boolean     NOT NULL DEFAULT false,
    has_monitor    boolean     NOT NULL DEFAULT false,
    has_ventilator boolean     NOT NULL DEFAULT false,
    is_active      boolean     NOT NULL DEFAULT true,
    version        bigint      NOT NULL DEFAULT 0,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);
COMMENT ON COLUMN ipd.bed.status IS
    'Operational state. OCCUPIED/CLEANING are maintained by bed_assignment triggers; housekeeping sets AVAILABLE';
CREATE INDEX bed_ward_status_idx ON ipd.bed (ward_id, status);

CREATE TABLE ipd.admission (
    id                      uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    admission_number        varchar(16)   NOT NULL UNIQUE DEFAULT core.next_document_number('ADM'),
    encounter_id            uuid          NOT NULL UNIQUE,
    patient_id              uuid          NOT NULL,
    department_id           uuid          NOT NULL REFERENCES core.department (id),
    admitting_doctor_id     uuid          NOT NULL REFERENCES core.staff (id),
    admission_type          varchar(12)   NOT NULL CHECK (admission_type IN (
                                'ELECTIVE', 'EMERGENCY', 'MATERNITY', 'TRANSFER_IN', 'DAYCARE')),
    admitted_at             timestamptz   NOT NULL DEFAULT now(),
    provisional_diagnosis   varchar(500),
    expected_discharge_date date,
    tariff_plan_id          uuid          NOT NULL REFERENCES billing.tariff_plan (id),
    insurer_or_scheme       varchar(150),
    policy_number           varchar(50),
    preauth_number          varchar(50),
    preauth_amount          numeric(12,2) CHECK (preauth_amount >= 0),
    attendant_name          varchar(150),
    attendant_relation      varchar(30),
    attendant_mobile        varchar(10)   CHECK (attendant_mobile ~ '^[6-9][0-9]{9}$'),
    status                  varchar(20)   NOT NULL DEFAULT 'ADMITTED' CHECK (status IN (
                                'ADMITTED', 'DISCHARGE_INITIATED', 'DISCHARGED', 'LAMA', 'ABSCONDED',
                                'EXPIRED', 'TRANSFERRED_OUT', 'CANCELLED')),
    discharge_initiated_at  timestamptz,
    discharged_at           timestamptz,
    version                 bigint        NOT NULL DEFAULT 0,
    created_at              timestamptz   NOT NULL DEFAULT now(),
    created_by              varchar(64)   NOT NULL DEFAULT 'system',
    updated_at              timestamptz   NOT NULL DEFAULT now(),
    updated_by              varchar(64),
    CONSTRAINT admission_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT admission_discharge_after_admit CHECK (discharged_at IS NULL OR discharged_at >= admitted_at),
    CONSTRAINT admission_terminal_has_discharge_time CHECK (
        (status IN ('ADMITTED', 'DISCHARGE_INITIATED', 'CANCELLED')) = (discharged_at IS NULL))
);
COMMENT ON COLUMN ipd.admission.status IS 'LAMA = left against medical advice';
CREATE UNIQUE INDEX admission_one_active_per_patient ON ipd.admission (patient_id)
    WHERE status IN ('ADMITTED', 'DISCHARGE_INITIATED');
CREATE INDEX admission_admitted_at_idx ON ipd.admission (admitted_at DESC);

CREATE TABLE ipd.bed_assignment (
    id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    admission_id uuid        NOT NULL REFERENCES ipd.admission (id),
    bed_id       uuid        NOT NULL REFERENCES ipd.bed (id),
    bed_category varchar(12) NOT NULL CHECK (bed_category IN ('GENERAL', 'SEMI_PRIVATE', 'PRIVATE', 'ICU')),
    assigned_at  timestamptz NOT NULL DEFAULT now(),
    released_at  timestamptz,
    reason       varchar(12) NOT NULL DEFAULT 'ADMISSION' CHECK (reason IN ('ADMISSION', 'TRANSFER', 'UPGRADE', 'DOWNGRADE')),
    assigned_by  varchar(64) NOT NULL DEFAULT 'system',
    released_by  varchar(64),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT bed_assignment_period CHECK (released_at IS NULL OR released_at > assigned_at),
    -- The core guarantees: no bed is ever double-booked, no patient holds two beds
    CONSTRAINT bed_no_double_booking EXCLUDE USING gist (
        bed_id WITH =, tstzrange(assigned_at, released_at, '[)') WITH &&),
    CONSTRAINT admission_one_bed_at_a_time EXCLUDE USING gist (
        admission_id WITH =, tstzrange(assigned_at, released_at, '[)') WITH &&)
);
COMMENT ON TABLE ipd.bed_assignment IS
    'Bed occupancy history. A transfer releases the current row and inserts a new one at the same instant';
COMMENT ON COLUMN ipd.bed_assignment.bed_category IS 'Ward class at assignment time (bed-charge billing); filled from the bed when omitted';
CREATE INDEX bed_assignment_admission_idx ON ipd.bed_assignment (admission_id, assigned_at);
CREATE UNIQUE INDEX bed_assignment_open_per_bed ON ipd.bed_assignment (bed_id) WHERE released_at IS NULL;

CREATE FUNCTION ipd.on_bed_assignment() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_bed    ipd.bed%ROWTYPE;
    v_ward   ipd.ward%ROWTYPE;
    v_gender char(1);
BEGIN
    IF TG_OP = 'INSERT' THEN
        SELECT * INTO v_bed FROM ipd.bed WHERE id = NEW.bed_id FOR UPDATE;
        NEW.bed_category := COALESCE(NEW.bed_category, v_bed.bed_category);

        IF NEW.released_at IS NULL THEN
            IF NOT v_bed.is_active OR v_bed.status NOT IN ('AVAILABLE', 'RESERVED') THEN
                RAISE EXCEPTION 'Bed % is not available (status %)', v_bed.bed_code, v_bed.status
                    USING ERRCODE = 'SYN03';
            END IF;

            SELECT * INTO v_ward FROM ipd.ward WHERE id = v_bed.ward_id;
            SELECT p.gender INTO v_gender
            FROM ipd.admission AS a JOIN patient.patient AS p ON p.id = a.patient_id
            WHERE a.id = NEW.admission_id;
            IF v_ward.gender_restriction <> 'ANY' AND v_gender IS DISTINCT FROM v_ward.gender_restriction THEN
                RAISE EXCEPTION 'Ward % is restricted to gender %', v_ward.name, v_ward.gender_restriction
                    USING ERRCODE = 'SYN03';
            END IF;

            UPDATE ipd.bed SET status = 'OCCUPIED' WHERE id = NEW.bed_id;
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE: only the release of an open assignment is allowed
    IF (NEW.bed_id, NEW.admission_id, NEW.assigned_at, NEW.bed_category)
       IS DISTINCT FROM (OLD.bed_id, OLD.admission_id, OLD.assigned_at, OLD.bed_category) THEN
        RAISE EXCEPTION 'Bed assignments are history: record a transfer as a new assignment'
            USING ERRCODE = 'SYN01';
    END IF;
    IF OLD.released_at IS NOT NULL AND NEW.released_at IS DISTINCT FROM OLD.released_at THEN
        RAISE EXCEPTION 'Released bed assignment % cannot be changed', OLD.id USING ERRCODE = 'SYN01';
    END IF;
    IF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL THEN
        UPDATE ipd.bed SET status = 'CLEANING' WHERE id = NEW.bed_id;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_bed_assignment
    BEFORE INSERT OR UPDATE ON ipd.bed_assignment
    FOR EACH ROW EXECUTE FUNCTION ipd.on_bed_assignment();
CREATE TRIGGER trg_bed_assignment_no_delete
    BEFORE DELETE ON ipd.bed_assignment
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

CREATE FUNCTION ipd.guard_admission_exit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status NOT IN ('ADMITTED', 'DISCHARGE_INITIATED')
       AND OLD.status IN ('ADMITTED', 'DISCHARGE_INITIATED')
       AND EXISTS (SELECT 1 FROM ipd.bed_assignment
                   WHERE admission_id = NEW.id AND released_at IS NULL) THEN
        RAISE EXCEPTION 'Admission % still occupies a bed: release it before setting status %',
            NEW.admission_number, NEW.status USING ERRCODE = 'SYN04';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_admission_guard_exit
    BEFORE UPDATE OF status ON ipd.admission
    FOR EACH ROW EXECUTE FUNCTION ipd.guard_admission_exit();


-- =============================================================================
--  PHARMACY formulary and CDSS knowledge base
-- =============================================================================

CREATE TABLE pharmacy.generic (
    id         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    name       varchar(150) NOT NULL,
    atc_code   varchar(7)   CHECK (atc_code ~ '^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$'),
    drug_class varchar(100),
    is_active  boolean      NOT NULL DEFAULT true,
    created_at timestamptz  NOT NULL DEFAULT now(),
    updated_at timestamptz  NOT NULL DEFAULT now()
);
COMMENT ON TABLE pharmacy.generic IS 'Active ingredients (molecules); CDSS checks operate at this level';
COMMENT ON COLUMN pharmacy.generic.atc_code IS 'WHO ATC level-5 code';
COMMENT ON COLUMN pharmacy.generic.drug_class IS 'Pharmacological class used for class-level allergy checks (e.g. Penicillins)';
CREATE UNIQUE INDEX generic_name_uq ON pharmacy.generic (lower(name));
CREATE INDEX generic_name_trgm ON pharmacy.generic USING gin (name gin_trgm_ops);

CREATE TABLE pharmacy.drug (
    id            uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code          varchar(16)  UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,16}$'),
    brand_name    varchar(150) NOT NULL,
    manufacturer  varchar(150),
    dosage_form   varchar(20)  NOT NULL CHECK (dosage_form IN (
                      'TABLET', 'CAPSULE', 'SYRUP', 'SUSPENSION', 'INJECTION', 'INFUSION', 'DROPS',
                      'OINTMENT', 'CREAM', 'GEL', 'LOTION', 'INHALER', 'NEBULE', 'SUPPOSITORY',
                      'PATCH', 'POWDER', 'SPRAY', 'OTHER')),
    strength      varchar(60),
    default_route varchar(12)  CHECK (default_route IN (
                      'ORAL', 'IV', 'IM', 'SC', 'TOPICAL', 'INHALATION', 'NASAL', 'OPHTHALMIC',
                      'OTIC', 'RECTAL', 'VAGINAL', 'SUBLINGUAL', 'TRANSDERMAL', 'OTHER')),
    schedule      varchar(4)   CHECK (schedule IN ('OTC', 'G', 'H', 'H1', 'X')),
    is_high_alert boolean      NOT NULL DEFAULT false,
    is_nlem       boolean      NOT NULL DEFAULT false,
    -- Sale: HSN code and GST (medicines are taxable, unlike clinical services); MRP is per batch.
    hsn_code      varchar(8)   NOT NULL DEFAULT '3004' CHECK (hsn_code ~ '^[0-9]{4,8}$'),
    gst_rate      numeric(5,2) NOT NULL DEFAULT 12 CHECK (gst_rate IN (0, 5, 12, 18, 28)),
    dispensing_unit varchar(12) NOT NULL DEFAULT 'unit',
    -- Reorder when the stock in all stores falls below this (in dispensing units).
    reorder_level integer      NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
    is_active     boolean      NOT NULL DEFAULT true,
    created_at    timestamptz  NOT NULL DEFAULT now(),
    updated_at    timestamptz  NOT NULL DEFAULT now()
);
COMMENT ON COLUMN pharmacy.drug.strength IS 'Display strength, e.g. "500 mg" or "250 mg/5 ml"';
COMMENT ON COLUMN pharmacy.drug.schedule IS 'Schedule under the Drugs and Cosmetics Rules, 1945';
COMMENT ON COLUMN pharmacy.drug.is_high_alert IS 'High-alert medication: requires double-check workflows';
COMMENT ON COLUMN pharmacy.drug.is_nlem IS 'Listed in the National List of Essential Medicines';
CREATE INDEX drug_brand_trgm ON pharmacy.drug USING gin (brand_name gin_trgm_ops);

CREATE TABLE pharmacy.drug_component (
    drug_id        uuid          NOT NULL REFERENCES pharmacy.drug (id) ON DELETE CASCADE,
    generic_id     uuid          NOT NULL REFERENCES pharmacy.generic (id),
    strength_value numeric(12,4) CHECK (strength_value > 0),
    strength_unit  varchar(12),
    PRIMARY KEY (drug_id, generic_id)
);
CREATE INDEX drug_component_generic_idx ON pharmacy.drug_component (generic_id);

-- Stores: the main store receives from suppliers; the dispensary (OPD pharmacy) dispenses.
CREATE TABLE pharmacy.store (
    id         uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    code       varchar(12)  NOT NULL UNIQUE CHECK (code ~ '^[A-Z][A-Z0-9-]{1,11}$'),
    name       varchar(100) NOT NULL,
    kind       varchar(12)  NOT NULL CHECK (kind IN ('MAIN', 'DISPENSARY', 'WARD')),
    created_at timestamptz  NOT NULL DEFAULT now(),
    updated_at timestamptz  NOT NULL DEFAULT now()
);

-- A manufacturer's batch: MRP (per dispensing unit, GST included) and expiry travel with it.
CREATE TABLE pharmacy.batch (
    id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    drug_id       uuid          NOT NULL REFERENCES pharmacy.drug (id),
    batch_number  varchar(30)   NOT NULL CHECK (batch_number ~ '^[A-Za-z0-9./-]{1,30}$'),
    expiry_date   date          NOT NULL,
    mrp           numeric(10,2) NOT NULL CHECK (mrp > 0),
    purchase_rate numeric(10,2) NOT NULL CHECK (purchase_rate >= 0),
    created_at    timestamptz   NOT NULL DEFAULT now(),
    updated_at    timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT batch_number_per_drug UNIQUE (drug_id, batch_number),
    CONSTRAINT batch_cost_within_mrp CHECK (purchase_rate <= mrp)
);

-- Quantity on hand per store and batch, in dispensing units; never negative.
CREATE TABLE pharmacy.stock (
    store_id   uuid          NOT NULL REFERENCES pharmacy.store (id),
    batch_id   uuid          NOT NULL REFERENCES pharmacy.batch (id),
    quantity   numeric(10,2) NOT NULL CHECK (quantity >= 0),
    updated_at timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (store_id, batch_id)
);

-- Every change of stock (append-only): the ledger behind the expiry logs and audits.
CREATE TABLE pharmacy.stock_movement (
    id           bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    store_id     uuid          NOT NULL REFERENCES pharmacy.store (id),
    batch_id     uuid          NOT NULL REFERENCES pharmacy.batch (id),
    quantity     numeric(10,2) NOT NULL CHECK (quantity <> 0),
    kind         varchar(16)   NOT NULL CHECK (kind IN (
                     'RECEIPT', 'TRANSFER_OUT', 'TRANSFER_IN', 'DISPENSE', 'RETURN', 'WRITE_OFF', 'WARD_ISSUE',
                     'ADJUSTMENT', 'SUPPLIER_RETURN')),
    reference_id uuid,
    reason       varchar(200),
    staff_id     uuid          NOT NULL REFERENCES core.staff (id),
    occurred_at  timestamptz   NOT NULL DEFAULT now(),
    -- ADJUSTMENT (a stock count correction) goes either way; every other kind has one direction.
    CONSTRAINT movement_sign CHECK (kind = 'ADJUSTMENT' OR (kind IN ('RECEIPT', 'TRANSFER_IN', 'RETURN')) = (quantity > 0)),
    CONSTRAINT movement_write_off_reason CHECK (kind NOT IN ('WRITE_OFF', 'ADJUSTMENT', 'SUPPLIER_RETURN')
                                                OR length(btrim(COALESCE(reason, ''))) > 0)
);
CREATE INDEX stock_movement_batch_idx ON pharmacy.stock_movement (batch_id, occurred_at);
CREATE TRIGGER trg_stock_movement_append_only
    BEFORE UPDATE OR DELETE ON pharmacy.stock_movement
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();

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

CREATE TABLE pharmacy.goods_receipt (
    id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_number varchar(16)  NOT NULL UNIQUE DEFAULT core.next_document_number('GRN'),
    store_id       uuid         NOT NULL REFERENCES pharmacy.store (id),
    supplier       varchar(150) NOT NULL,
    invoice_number varchar(40)  NOT NULL,
    invoice_date   date         NOT NULL,
    received_by    uuid         NOT NULL REFERENCES core.staff (id),
    received_at    timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT goods_receipt_invoice_once UNIQUE (supplier, invoice_number)
);

CREATE TABLE pharmacy.goods_receipt_line (
    id            uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_id    uuid          NOT NULL REFERENCES pharmacy.goods_receipt (id),
    batch_id      uuid          NOT NULL REFERENCES pharmacy.batch (id),
    quantity      numeric(10,2) NOT NULL CHECK (quantity > 0),
    free_quantity numeric(10,2) NOT NULL DEFAULT 0 CHECK (free_quantity >= 0)
);

-- A store asks another for stock (the dispensary from the main store); issued FEFO.
CREATE TABLE pharmacy.requisition (
    id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    requisition_number varchar(16) NOT NULL UNIQUE DEFAULT core.next_document_number('REQ'),
    from_store_id      uuid        NOT NULL REFERENCES pharmacy.store (id),
    to_store_id        uuid        NOT NULL REFERENCES pharmacy.store (id),
    status             varchar(10) NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'ISSUED', 'PARTIAL', 'CANCELLED')),
    requested_by       uuid        NOT NULL REFERENCES core.staff (id),
    requested_at       timestamptz NOT NULL DEFAULT now(),
    issued_by          uuid        REFERENCES core.staff (id),
    issued_at          timestamptz,
    CONSTRAINT requisition_between_stores CHECK (from_store_id <> to_store_id),
    CONSTRAINT requisition_issue_recorded CHECK ((status IN ('ISSUED', 'PARTIAL')) = (issued_at IS NOT NULL))
);

CREATE TABLE pharmacy.requisition_line (
    id                 uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    requisition_id     uuid          NOT NULL REFERENCES pharmacy.requisition (id),
    drug_id            uuid          NOT NULL REFERENCES pharmacy.drug (id),
    quantity_requested numeric(10,2) NOT NULL CHECK (quantity_requested > 0),
    quantity_issued    numeric(10,2) NOT NULL DEFAULT 0 CHECK (quantity_issued >= 0 AND quantity_issued <= quantity_requested),
    CONSTRAINT requisition_drug_once UNIQUE (requisition_id, drug_id)
);





-- =============================================================================
--  CLINICAL: EMR
-- =============================================================================

CREATE TABLE clinical.dictation_session (
    id            uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    ai_session_id varchar(64)  NOT NULL UNIQUE,
    encounter_id  uuid         NOT NULL REFERENCES clinical.encounter (id),
    doctor_id     uuid         NOT NULL REFERENCES core.staff (id),
    language      varchar(8)   NOT NULL CHECK (language IN ('en-IN', 'hi-IN')),
    engine        varchar(40)  NOT NULL,
    audio_seconds numeric(8,3) NOT NULL DEFAULT 0 CHECK (audio_seconds >= 0),
    outcome       varchar(24)  NOT NULL,
    started_at    timestamptz  NOT NULL,
    ended_at      timestamptz,
    created_at    timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT dictation_period CHECK (ended_at IS NULL OR ended_at >= started_at)
);
COMMENT ON TABLE clinical.dictation_session IS
    'Provenance of Shrutlekhan dictation. Audio is never stored; confirmed text lands in notes/vitals/prescriptions';
CREATE INDEX dictation_session_encounter_idx ON clinical.dictation_session (encounter_id);

CREATE TABLE clinical.vital_sign (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id         uuid         NOT NULL REFERENCES clinical.encounter (id),
    recorded_at          timestamptz  NOT NULL DEFAULT now(),
    recorded_by          varchar(64)  NOT NULL,
    temperature_c        numeric(4,1) CHECK (temperature_c BETWEEN 25 AND 45),
    pulse_bpm            smallint     CHECK (pulse_bpm BETWEEN 20 AND 250),
    respiratory_rate     smallint     CHECK (respiratory_rate BETWEEN 4 AND 80),
    bp_systolic          smallint     CHECK (bp_systolic BETWEEN 40 AND 300),
    bp_diastolic         smallint     CHECK (bp_diastolic BETWEEN 20 AND 200),
    spo2_percent         smallint     CHECK (spo2_percent BETWEEN 30 AND 100),
    weight_kg            numeric(5,2) CHECK (weight_kg BETWEEN 0.3 AND 400),
    height_cm            numeric(5,1) CHECK (height_cm BETWEEN 20 AND 250),
    bmi                  numeric      GENERATED ALWAYS AS (
                                          round(weight_kg / ((height_cm / 100) * (height_cm / 100)), 2)) STORED,
    blood_glucose_mg_dl  smallint     CHECK (blood_glucose_mg_dl BETWEEN 10 AND 1500),
    pain_score           smallint     CHECK (pain_score BETWEEN 0 AND 10),
    source               varchar(10)  NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL', 'DICTATION', 'DEVICE', 'IMPORTED')),
    dictation_session_id uuid         REFERENCES clinical.dictation_session (id),
    is_entered_in_error  boolean      NOT NULL DEFAULT false,
    created_at           timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT vital_bp_pair CHECK (bp_systolic IS NULL OR bp_diastolic IS NULL OR bp_systolic > bp_diastolic),
    CONSTRAINT vital_dictation_provenance CHECK ((source = 'DICTATION') = (dictation_session_id IS NOT NULL)),
    CONSTRAINT vital_not_empty CHECK (num_nonnulls(
        temperature_c, pulse_bpm, respiratory_rate, bp_systolic, bp_diastolic, spo2_percent,
        weight_kg, height_cm, blood_glucose_mg_dl, pain_score) > 0)
);
CREATE INDEX vital_sign_encounter_idx ON clinical.vital_sign (encounter_id, recorded_at DESC);

CREATE TABLE clinical.complaint (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id         uuid         NOT NULL REFERENCES clinical.encounter (id),
    description          varchar(500) NOT NULL,
    duration_value       smallint     CHECK (duration_value > 0),
    duration_unit        varchar(6)   CHECK (duration_unit IN ('HOURS', 'DAYS', 'WEEKS', 'MONTHS', 'YEARS')),
    severity             varchar(10)  CHECK (severity IN ('MILD', 'MODERATE', 'SEVERE')),
    snomed_code          varchar(18)  CHECK (snomed_code ~ '^[0-9]{6,18}$'),
    is_chief             boolean      NOT NULL DEFAULT false,
    source               varchar(10)  NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL', 'DICTATION', 'IMPORTED')),
    dictation_session_id uuid         REFERENCES clinical.dictation_session (id),
    is_entered_in_error  boolean      NOT NULL DEFAULT false,
    recorded_by          varchar(64)  NOT NULL,
    created_at           timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT complaint_duration_pair CHECK ((duration_value IS NULL) = (duration_unit IS NULL)),
    CONSTRAINT complaint_dictation_provenance CHECK ((source = 'DICTATION') = (dictation_session_id IS NOT NULL))
);
CREATE INDEX complaint_encounter_idx ON clinical.complaint (encounter_id);

CREATE TABLE clinical.diagnosis (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id         uuid         NOT NULL REFERENCES clinical.encounter (id),
    icd10_code           varchar(8)   CHECK (icd10_code ~ '^[A-Z][0-9]{2}(\.[0-9A-Z]{1,4})?$'),
    snomed_code          varchar(18)  CHECK (snomed_code ~ '^[0-9]{6,18}$'),
    description          varchar(500) NOT NULL,
    diagnosis_type       varchar(12)  NOT NULL DEFAULT 'PROVISIONAL' CHECK (diagnosis_type IN ('PROVISIONAL', 'DIFFERENTIAL', 'FINAL')),
    is_primary           boolean      NOT NULL DEFAULT false,
    source               varchar(10)  NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL', 'DICTATION', 'IMPORTED')),
    dictation_session_id uuid         REFERENCES clinical.dictation_session (id),
    is_entered_in_error  boolean      NOT NULL DEFAULT false,
    diagnosed_by         varchar(64)  NOT NULL,
    created_at           timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT diagnosis_dictation_provenance CHECK ((source = 'DICTATION') = (dictation_session_id IS NOT NULL))
);
CREATE INDEX diagnosis_encounter_idx ON clinical.diagnosis (encounter_id);
CREATE INDEX diagnosis_icd10_idx ON clinical.diagnosis (icd10_code) WHERE icd10_code IS NOT NULL;
CREATE UNIQUE INDEX diagnosis_one_primary_final ON clinical.diagnosis (encounter_id)
    WHERE is_primary AND diagnosis_type = 'FINAL' AND NOT is_entered_in_error;

CREATE TABLE clinical.clinical_note (
    id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id         uuid        NOT NULL REFERENCES clinical.encounter (id),
    note_type            varchar(20) NOT NULL CHECK (note_type IN (
                             'HISTORY', 'EXAMINATION', 'PROGRESS', 'PROCEDURE', 'NURSING', 'ADVICE',
                             'DISCHARGE_SUMMARY', 'RADIOLOGY_REPORT', 'RESUSCITATION', 'OTHER')),
    content              text        NOT NULL CHECK (length(content) BETWEEN 1 AND 100000),
    author_id            uuid        NOT NULL REFERENCES core.staff (id),
    source               varchar(10) NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL', 'DICTATION', 'IMPORTED')),
    dictation_session_id uuid        REFERENCES clinical.dictation_session (id),
    signed_at            timestamptz,
    amends_note_id       uuid        REFERENCES clinical.clinical_note (id),
    is_entered_in_error  boolean     NOT NULL DEFAULT false,
    -- Structured discharge summary (final diagnoses, hospital course, procedures, discharge
    -- medications, follow-up); content holds the same summary rendered as text.
    sections             jsonb,
    version              bigint      NOT NULL DEFAULT 0,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT note_dictation_provenance CHECK ((source = 'DICTATION') = (dictation_session_id IS NOT NULL)),
    CONSTRAINT note_sections_discharge_only CHECK (
        sections IS NULL OR (note_type = 'DISCHARGE_SUMMARY' AND jsonb_typeof(sections) = 'object'))
);
COMMENT ON TABLE clinical.clinical_note IS
    'Free-text notes. Once signed a note is immutable; corrections are new notes with amends_note_id';
COMMENT ON COLUMN clinical.clinical_note.sections IS
    'DISCHARGE_SUMMARY only: {finalDiagnoses[], hospitalCourse, procedures[], conditionAtDischarge, dischargeMedications[], followUp}';
CREATE INDEX clinical_note_encounter_idx ON clinical.clinical_note (encounter_id, created_at);
-- One structured discharge summary is drafted at a time per stay (amendments included)
CREATE UNIQUE INDEX clinical_note_one_summary_draft ON clinical.clinical_note (encounter_id)
    WHERE note_type = 'DISCHARGE_SUMMARY' AND sections IS NOT NULL AND signed_at IS NULL AND NOT is_entered_in_error;

CREATE FUNCTION clinical.guard_signed_note() RETURNS trigger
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
CREATE TRIGGER trg_clinical_note_guard
    BEFORE UPDATE OR DELETE ON clinical.clinical_note
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_signed_note();

CREATE TABLE clinical.allergy (
    id            uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id    uuid         NOT NULL REFERENCES patient.patient (id),
    allergen_type varchar(12)  NOT NULL CHECK (allergen_type IN ('DRUG', 'DRUG_CLASS', 'FOOD', 'ENVIRONMENT', 'OTHER')),
    generic_id    uuid         REFERENCES pharmacy.generic (id),
    drug_class    varchar(100),
    allergen_text varchar(200) NOT NULL,
    reaction      varchar(300),
    severity      varchar(16)  CHECK (severity IN ('MILD', 'MODERATE', 'SEVERE', 'LIFE_THREATENING')),
    status        varchar(10)  NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE', 'RESOLVED', 'REFUTED')),
    recorded_by   varchar(64)  NOT NULL,
    created_at    timestamptz  NOT NULL DEFAULT now(),
    updated_at    timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT allergy_drug_class_named CHECK (allergen_type <> 'DRUG_CLASS' OR drug_class IS NOT NULL)
);
CREATE INDEX allergy_active_patient_idx ON clinical.allergy (patient_id) WHERE status = 'ACTIVE';

CREATE TABLE clinical.prescription (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id    uuid        NOT NULL,
    patient_id      uuid        NOT NULL,
    prescribed_by   uuid        NOT NULL REFERENCES core.staff (id),
    status          varchar(10) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ISSUED', 'CANCELLED')),
    issued_at       timestamptz,
    advice          text,
    follow_up_date  date,
    cancelled_reason varchar(300),
    version         bigint      NOT NULL DEFAULT 0,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT prescription_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT prescription_issued_has_time CHECK (status <> 'ISSUED' OR issued_at IS NOT NULL),
    CONSTRAINT prescription_cancel_reason CHECK (status <> 'CANCELLED' OR cancelled_reason IS NOT NULL)
);
CREATE INDEX prescription_encounter_idx ON clinical.prescription (encounter_id);
CREATE INDEX prescription_patient_idx ON clinical.prescription (patient_id, created_at DESC);

CREATE TABLE clinical.prescription_item (
    id                   uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    prescription_id      uuid         NOT NULL REFERENCES clinical.prescription (id),
    line_no              smallint     NOT NULL CHECK (line_no > 0),
    drug_id              uuid         REFERENCES pharmacy.drug (id),
    drug_text            varchar(200) NOT NULL,
    dose                 varchar(40),
    route                varchar(12)  CHECK (route IN (
                             'ORAL', 'IV', 'IM', 'SC', 'TOPICAL', 'INHALATION', 'NASAL', 'OPHTHALMIC',
                             'OTIC', 'RECTAL', 'VAGINAL', 'SUBLINGUAL', 'TRANSDERMAL', 'OTHER')),
    frequency            varchar(12)  CHECK (frequency IN (
                             'OD', 'BD', 'TDS', 'QID', 'HS', 'SOS', 'STAT', 'Q4H', 'Q6H', 'Q8H',
                             'WEEKLY', 'ALT_DAYS', 'OTHER')),
    timing               varchar(16)  CHECK (timing IN (
                             'BEFORE_FOOD', 'AFTER_FOOD', 'WITH_FOOD', 'EMPTY_STOMACH', 'BEDTIME', 'ANY')),
    duration_days        smallint     CHECK (duration_days BETWEEN 1 AND 365),
    quantity             numeric(8,2) CHECK (quantity > 0),
    instructions         varchar(300),
    source               varchar(10)  NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL', 'DICTATION', 'IMPORTED')),
    dictation_session_id uuid         REFERENCES clinical.dictation_session (id),
    created_at           timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT prescription_item_line_uq UNIQUE (prescription_id, line_no),
    CONSTRAINT prescription_item_dictation_provenance CHECK ((source = 'DICTATION') = (dictation_session_id IS NOT NULL))
);
COMMENT ON COLUMN clinical.prescription_item.drug_text IS 'As printed (brand + strength); also covers non-formulary drugs';
CREATE INDEX prescription_item_drug_idx ON clinical.prescription_item (drug_id) WHERE drug_id IS NOT NULL;

CREATE FUNCTION clinical.guard_prescription() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Prescription % is %: cancel it instead', OLD.id, OLD.status USING ERRCODE = 'SYN01';
        END IF;
        RETURN OLD;
    END IF;
    IF OLD.status = 'CANCELLED'
       OR (OLD.status = 'ISSUED'
           AND (NEW.status <> 'CANCELLED'
                OR (NEW.encounter_id, NEW.patient_id, NEW.prescribed_by, NEW.issued_at, NEW.advice, NEW.follow_up_date)
                   IS DISTINCT FROM
                   (OLD.encounter_id, OLD.patient_id, OLD.prescribed_by, OLD.issued_at, OLD.advice, OLD.follow_up_date))) THEN
        RAISE EXCEPTION 'Prescription % is %: it can only be cancelled', OLD.id, OLD.status USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_prescription_guard
    BEFORE UPDATE OR DELETE ON clinical.prescription
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_prescription();

CREATE FUNCTION clinical.guard_prescription_item() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_prescription_id uuid;
    v_status          varchar;
BEGIN
    IF TG_OP = 'DELETE' THEN
        v_prescription_id := OLD.prescription_id;
    ELSE
        v_prescription_id := NEW.prescription_id;
        IF TG_OP = 'UPDATE' AND NEW.prescription_id <> OLD.prescription_id THEN
            RAISE EXCEPTION 'Prescription lines cannot move between prescriptions' USING ERRCODE = 'SYN01';
        END IF;
    END IF;

    SELECT status INTO v_status FROM clinical.prescription WHERE id = v_prescription_id FOR UPDATE;
    IF v_status <> 'DRAFT' THEN
        RAISE EXCEPTION 'Prescription % is %: its lines can no longer change', v_prescription_id, v_status
            USING ERRCODE = 'SYN01';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER trg_prescription_item_guard
    BEFORE INSERT OR UPDATE OR DELETE ON clinical.prescription_item
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_prescription_item();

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

CREATE TABLE clinical.vaccine (
    code            varchar(16)  PRIMARY KEY CHECK (code ~ '^[A-Z0-9-]{2,16}$'),
    name            varchar(150) NOT NULL,
    target_disease  varchar(200) NOT NULL,
    default_route   varchar(12)  NOT NULL CHECK (default_route IN ('IM', 'SC', 'ORAL', 'ID', 'INTRANASAL')),
    default_dose_ml numeric(4,2) CHECK (default_dose_ml > 0),
    series_doses    smallint     CHECK (series_doses BETWEEN 1 AND 10),
    programme       varchar(10)  NOT NULL CHECK (programme IN ('UIP', 'ADULT', 'OTHER')),
    is_active       boolean      NOT NULL DEFAULT true
);
COMMENT ON TABLE clinical.vaccine IS
    'Vaccine catalogue (Universal Immunization Programme and others); edit to match the hospital''s stock';

CREATE TABLE clinical.immunization (
    id                      uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id            uuid         NOT NULL,
    patient_id              uuid         NOT NULL,
    vaccine_code            varchar(16)  NOT NULL REFERENCES clinical.vaccine (code),
    status                  varchar(10)  NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'NOT_DONE')),
    not_done_reason         varchar(200),
    dose_number             smallint     CHECK (dose_number BETWEEN 1 AND 10),
    administered_at         timestamptz  NOT NULL,
    -- false: an earlier dose transcribed from a vaccination card or certificate
    primary_source          boolean      NOT NULL DEFAULT true,
    report_origin           varchar(100),
    lot_number              varchar(40),
    manufacturer            varchar(100),
    expiry_date             date,
    route                   varchar(12)  CHECK (route IN ('IM', 'SC', 'ORAL', 'ID', 'INTRANASAL')),
    site                    varchar(16)  CHECK (site IN ('LEFT_ARM', 'RIGHT_ARM', 'LEFT_DELTOID', 'RIGHT_DELTOID',
                                                         'LEFT_THIGH', 'RIGHT_THIGH', 'ORAL', 'NASAL')),
    dose_ml                 numeric(4,2) CHECK (dose_ml > 0),
    administered_by         uuid         REFERENCES core.staff (id),
    next_due_date           date,
    notes                   varchar(500),
    recorded_by             varchar(64)  NOT NULL,
    is_entered_in_error     boolean      NOT NULL DEFAULT false,
    entered_in_error_reason varchar(300),
    created_at              timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT immunization_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT immunization_not_done_reason CHECK ((status = 'NOT_DONE') = (not_done_reason IS NOT NULL)),
    CONSTRAINT immunization_report_origin CHECK (primary_source = (report_origin IS NULL)),
    -- A dose given here is traceable to its vial: batch and expiry, and it was in date
    CONSTRAINT immunization_traceable CHECK (status <> 'COMPLETED' OR NOT primary_source
                                             OR (lot_number IS NOT NULL AND expiry_date IS NOT NULL)),
    CONSTRAINT immunization_in_date CHECK (expiry_date IS NULL
                                           OR expiry_date >= (administered_at AT TIME ZONE 'Asia/Kolkata')::date),
    CONSTRAINT immunization_next_due CHECK (next_due_date IS NULL
                                            OR next_due_date > (administered_at AT TIME ZONE 'Asia/Kolkata')::date),
    CONSTRAINT immunization_error_reason CHECK (is_entered_in_error = (entered_in_error_reason IS NOT NULL))
);
COMMENT ON TABLE clinical.immunization IS
    'Vaccinations given (or transcribed from a card, primary_source = false). Rows are never edited: mark entered-in-error';
CREATE INDEX immunization_patient_idx ON clinical.immunization (patient_id, administered_at DESC);
CREATE INDEX immunization_encounter_idx ON clinical.immunization (encounter_id);
-- One valid record per dose of a vaccine
CREATE UNIQUE INDEX immunization_one_dose ON clinical.immunization (patient_id, vaccine_code, dose_number)
    WHERE status = 'COMPLETED' AND dose_number IS NOT NULL AND NOT is_entered_in_error;

CREATE FUNCTION clinical.guard_immunization() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Immunization % cannot be deleted; mark it entered in error', OLD.id USING ERRCODE = 'SYN01';
    END IF;
    IF OLD.is_entered_in_error
       OR (to_jsonb(NEW) - 'is_entered_in_error' - 'entered_in_error_reason')
          IS DISTINCT FROM (to_jsonb(OLD) - 'is_entered_in_error' - 'entered_in_error_reason') THEN
        RAISE EXCEPTION 'Immunization % is immutable; only marking it entered in error is allowed', OLD.id
            USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_immunization_guard
    BEFORE UPDATE OR DELETE ON clinical.immunization
    FOR EACH ROW EXECUTE FUNCTION clinical.guard_immunization();

CREATE TABLE clinical.cdss_alert (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id        uuid          NOT NULL REFERENCES clinical.encounter (id),
    prescription_id     uuid          REFERENCES clinical.prescription (id),
    alert_type          varchar(20)   NOT NULL CHECK (alert_type IN (
                            'DRUG_DRUG', 'DRUG_ALLERGY', 'DUPLICATE_THERAPY', 'DOSE_RANGE', 'CONTRAINDICATION')),
    severity            varchar(16)   NOT NULL CHECK (severity IN ('CONTRAINDICATED', 'MAJOR', 'MODERATE', 'MINOR')),
    message             varchar(1000) NOT NULL,
    -- Rule in the AI service's CDSS knowledge base, and the knowledge-base version that raised it
    rule_code           varchar(64)   NOT NULL,
    kb_version          varchar(20)   NOT NULL,
    allergy_id          uuid          REFERENCES clinical.allergy (id),
    raised_at           timestamptz   NOT NULL DEFAULT now(),
    resolution          varchar(12)   NOT NULL DEFAULT 'PENDING' CHECK (resolution IN (
                            'PENDING', 'ACCEPTED', 'OVERRIDDEN', 'ACKNOWLEDGED')),
    resolved_by         varchar(64),
    resolved_at         timestamptz,
    override_reason     varchar(500),
    CONSTRAINT cdss_alert_resolution_time CHECK ((resolution = 'PENDING') = (resolved_at IS NULL)),
    CONSTRAINT cdss_alert_override_justified CHECK (
        resolution <> 'OVERRIDDEN' OR (override_reason IS NOT NULL AND resolved_by IS NOT NULL))
);
COMMENT ON TABLE clinical.cdss_alert IS
    'Every CDSS alert shown to a prescriber and how it was resolved (ACCEPTED = order changed; OVERRIDDEN needs a reason)';
CREATE INDEX cdss_alert_encounter_idx ON clinical.cdss_alert (encounter_id);
CREATE INDEX cdss_alert_pending_idx ON clinical.cdss_alert (prescription_id) WHERE resolution = 'PENDING';

CREATE TABLE clinical.service_order (
    id                  uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    encounter_id        uuid         NOT NULL,
    patient_id          uuid         NOT NULL,
    service_id          uuid         NOT NULL REFERENCES billing.service (id),
    order_type          varchar(12)  NOT NULL CHECK (order_type IN ('LABORATORY', 'RADIOLOGY', 'PROCEDURE')),
    priority            varchar(8)   NOT NULL DEFAULT 'ROUTINE' CHECK (priority IN ('ROUTINE', 'URGENT', 'STAT')),
    status              varchar(16)  NOT NULL DEFAULT 'ORDERED' CHECK (status IN (
                            'ORDERED', 'SCHEDULED', 'SAMPLE_COLLECTED', 'IN_PROGRESS', 'COMPLETED',
                            'REPORTED', 'CANCELLED')),
    clinical_indication varchar(500),
    accession_number    varchar(16)  UNIQUE CHECK (accession_number ~ '^[A-Z0-9/-]{1,16}$'),
    ordered_by          uuid         NOT NULL REFERENCES core.staff (id),
    ordered_at          timestamptz  NOT NULL DEFAULT now(),
    completed_at        timestamptz,
    cancelled_reason    varchar(300),
    -- Free-text result (the structured per-parameter values are rows of clinical.lab_observation)
    result_summary      text,
    sample_collected_at timestamptz,
    reported_by         uuid         REFERENCES core.staff (id),
    version             bigint       NOT NULL DEFAULT 0,
    created_at          timestamptz  NOT NULL DEFAULT now(),
    updated_at          timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT service_order_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT service_order_accession_radiology CHECK (accession_number IS NULL OR order_type = 'RADIOLOGY'),
    CONSTRAINT service_order_cancel_reason CHECK (status <> 'CANCELLED' OR cancelled_reason IS NOT NULL)
);
COMMENT ON COLUMN clinical.service_order.accession_number IS
    'DICOM Accession Number (0008,0050), max 16 chars; issue with core.next_document_number(''RAD'')';
CREATE INDEX service_order_encounter_idx ON clinical.service_order (encounter_id);
CREATE INDEX service_order_patient_idx ON clinical.service_order (patient_id, ordered_at DESC);
CREATE INDEX service_order_worklist_idx ON clinical.service_order (order_type, status, priority)
    WHERE status NOT IN ('COMPLETED', 'REPORTED', 'CANCELLED');

-- Parameters (analytes) of each laboratory test, with reference intervals and critical limits.
-- The result-entry screen is built from these, and the Patient Service flags each value
-- (L, H, C) from them, so a critical result does not depend on a hand-typed flag.
-- Intervals are for adults (18+). Children are not flagged automatically: paediatric
-- intervals vary with age and must come from the laboratory itself.
CREATE TABLE clinical.lab_analyte (
    id              uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id      uuid          NOT NULL REFERENCES billing.service (id),
    code            varchar(16)   NOT NULL CHECK (code ~ '^[A-Z0-9_]{2,16}$'),
    name            varchar(100)  NOT NULL,
    unit            varchar(20),
    decimals        smallint      NOT NULL DEFAULT 1 CHECK (decimals BETWEEN 0 AND 4),
    ref_low         numeric(12,4),
    ref_high        numeric(12,4),
    -- Adult women, when their interval differs (otherwise ref_low/ref_high apply to all)
    ref_low_female  numeric(12,4),
    ref_high_female numeric(12,4),
    critical_low    numeric(12,4),
    critical_high   numeric(12,4),
    -- LOINC code of the measured property (the code of the ABDM Observation)
    loinc_code      varchar(10)   CHECK (loinc_code ~ '^[0-9]{1,7}-[0-9]$'),
    loinc_display   varchar(150),
    display_order   smallint      NOT NULL DEFAULT 0,
    is_active       boolean       NOT NULL DEFAULT true,
    created_at      timestamptz   NOT NULL DEFAULT now(),
    updated_at      timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT lab_analyte_code_per_test UNIQUE (service_id, code),
    CONSTRAINT lab_analyte_loinc_whole CHECK ((loinc_code IS NULL) = (loinc_display IS NULL)),
    CONSTRAINT lab_analyte_ref_order CHECK (ref_low IS NULL OR ref_high IS NULL OR ref_low <= ref_high),
    CONSTRAINT lab_analyte_female_ref_order CHECK (
        ref_low_female IS NULL OR ref_high_female IS NULL OR ref_low_female <= ref_high_female),
    CONSTRAINT lab_analyte_critical_outside_ref CHECK (
        (critical_low IS NULL OR ref_low IS NULL OR critical_low <= ref_low)
        AND (critical_high IS NULL OR ref_high IS NULL OR critical_high >= ref_high))
);
-- A critical lab result and how it reached the treating doctor (ISO 15189 / NABL: who told whom,
-- when, how, with read-back), then the doctor's acknowledgement. Opened when a value is reported C.
CREATE TABLE clinical.critical_result (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    service_order_id    uuid          NOT NULL UNIQUE REFERENCES clinical.service_order (id),
    patient_id          uuid          NOT NULL REFERENCES patient.patient (id),
    -- The critical values as reported: [{code, name, value, unit}]
    critical_values     jsonb         NOT NULL CHECK (jsonb_typeof(critical_values) = 'array'
                                                      AND jsonb_array_length(critical_values) > 0),
    reported_by         uuid          NOT NULL REFERENCES core.staff (id),
    reported_at         timestamptz   NOT NULL DEFAULT now(),
    communicated_to     varchar(150),
    communication_method varchar(12)  CHECK (communication_method IN ('PHONE', 'IN_PERSON', 'WARD_NURSE')),
    read_back           boolean,
    communicated_by     uuid          REFERENCES core.staff (id),
    communicated_at     timestamptz,
    acknowledged_by     uuid          REFERENCES core.staff (id),
    acknowledged_at     timestamptz,
    acknowledgement_note varchar(500),
    created_at          timestamptz   NOT NULL DEFAULT now(),
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    -- A communication is recorded whole, and only with the value read back.
    CONSTRAINT critical_result_communication_whole CHECK (
        (communicated_at IS NULL AND communicated_to IS NULL AND communication_method IS NULL
             AND communicated_by IS NULL AND read_back IS NULL)
        OR (communicated_at IS NOT NULL AND communicated_to IS NOT NULL AND communication_method IS NOT NULL
             AND communicated_by IS NOT NULL AND read_back IS TRUE)),
    CONSTRAINT critical_result_acknowledgement_whole CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL))
);
CREATE INDEX critical_result_open_idx ON clinical.critical_result (reported_at) WHERE acknowledged_at IS NULL;

COMMENT ON TABLE clinical.lab_analyte IS
    'Lab test parameters. Seeded intervals are STARTER adult values from general references: the laboratory '
    'must replace them with its own validated, method-specific intervals (NABL / ISO 15189) before go-live.';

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


-- =============================================================================
--  IMAGING: index of Orthanc studies
-- =============================================================================

CREATE TABLE imaging.study (
    id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id         uuid         NOT NULL REFERENCES patient.patient (id),
    service_order_id   uuid         REFERENCES clinical.service_order (id),
    study_instance_uid varchar(64)  NOT NULL UNIQUE CHECK (study_instance_uid ~ '^[0-9]+(\.[0-9]+)*$'),
    accession_number   varchar(16),
    orthanc_study_id   varchar(64)  UNIQUE,
    modality           varchar(4),
    study_date         date,
    study_description  varchar(200),
    series_count       smallint     CHECK (series_count >= 0),
    instance_count     integer      CHECK (instance_count >= 0),
    received_at        timestamptz  NOT NULL DEFAULT now(),
    report_status      varchar(12)  NOT NULL DEFAULT 'UNREPORTED' CHECK (report_status IN (
                           'UNREPORTED', 'DRAFT', 'FINAL', 'ADDENDUM')),
    report_note_id     uuid         REFERENCES clinical.clinical_note (id),
    reported_by        uuid         REFERENCES core.staff (id),
    reported_at        timestamptz,
    created_at         timestamptz  NOT NULL DEFAULT now(),
    updated_at         timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT study_final_report CHECK (report_status NOT IN ('FINAL', 'ADDENDUM')
                                         OR (report_note_id IS NOT NULL AND reported_at IS NOT NULL))
);
COMMENT ON TABLE imaging.study IS
    'Studies received by Orthanc and matched to a patient (DICOM PatientID = UHID). Pixel data stays in Orthanc';
CREATE INDEX study_patient_idx ON imaging.study (patient_id, study_date DESC);
CREATE INDEX study_accession_idx ON imaging.study (accession_number) WHERE accession_number IS NOT NULL;
CREATE INDEX study_unreported_idx ON imaging.study (received_at) WHERE report_status = 'UNREPORTED';

CREATE TABLE imaging.pacs_sync (
    id          smallint    PRIMARY KEY CHECK (id = 1),
    last_change bigint      NOT NULL DEFAULT 0 CHECK (last_change >= 0),
    synced_at   timestamptz
);
COMMENT ON TABLE imaging.pacs_sync IS
    'Position in Orthanc''s change log up to which stable studies have been indexed into imaging.study';


-- =============================================================================
--  BILLING transactions: bills, items, payments
-- =============================================================================

CREATE TABLE billing.bill (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    bill_number         varchar(16)   UNIQUE,
    bill_type           varchar(10)   NOT NULL CHECK (bill_type IN ('OPD', 'IPD', 'PHARMACY', 'EMERGENCY')),
    patient_id          uuid          NOT NULL,
    encounter_id        uuid          NOT NULL,
    admission_id        uuid          REFERENCES ipd.admission (id),
    tariff_plan_id      uuid          NOT NULL REFERENCES billing.tariff_plan (id),
    status              varchar(10)   NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'INTERIM', 'FINAL', 'CANCELLED')),
    gross_amount        numeric(12,2) NOT NULL DEFAULT 0 CHECK (gross_amount >= 0),
    discount_amount     numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    tax_amount          numeric(12,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
    net_amount          numeric(12,2) NOT NULL DEFAULT 0,
    round_off           numeric(4,2)  NOT NULL DEFAULT 0 CHECK (round_off > -1 AND round_off < 1),
    payable_amount      numeric(12,2) GENERATED ALWAYS AS (net_amount + round_off) STORED,
    finalized_at        timestamptz,
    finalized_by        varchar(64),
    cancelled_at        timestamptz,
    cancelled_by        varchar(64),
    cancellation_reason varchar(300),
    remarks             varchar(500),
    version             bigint        NOT NULL DEFAULT 0,
    created_at          timestamptz   NOT NULL DEFAULT now(),
    created_by          varchar(64)   NOT NULL DEFAULT 'system',
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    updated_by          varchar(64),
    CONSTRAINT bill_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT bill_totals CHECK (net_amount = gross_amount - discount_amount + tax_amount
                                  AND discount_amount <= gross_amount),
    CONSTRAINT bill_ipd_has_admission CHECK (bill_type <> 'IPD' OR admission_id IS NOT NULL),
    CONSTRAINT bill_number_only_when_issued CHECK (status NOT IN ('DRAFT', 'INTERIM') OR bill_number IS NULL),
    CONSTRAINT bill_final_is_numbered CHECK (status <> 'FINAL' OR (bill_number IS NOT NULL AND finalized_at IS NOT NULL)),
    CONSTRAINT bill_cancel_reason CHECK (status <> 'CANCELLED' OR (cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL))
);
COMMENT ON TABLE billing.bill IS
    'OPD slips and IPD bills. Totals are maintained from bill_item by trigger; the number is issued at finalisation';
COMMENT ON COLUMN billing.bill.status IS 'INTERIM = running IPD bill shown before discharge (not numbered)';
CREATE INDEX bill_patient_idx ON billing.bill (patient_id, created_at DESC);
CREATE INDEX bill_encounter_idx ON billing.bill (encounter_id);
CREATE UNIQUE INDEX bill_one_live_ipd_bill ON billing.bill (admission_id)
    WHERE bill_type = 'IPD' AND status <> 'CANCELLED';

-- A package applied to an IPD bill. Its charge is the bill line with source PACKAGE; while it is
-- valid, the services it covers are billed at nil (bill_item.covered_by). Packages change only
-- while the bill is open.
CREATE TABLE billing.bill_package (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    bill_id    uuid        NOT NULL REFERENCES billing.bill (id),
    package_id uuid        NOT NULL REFERENCES billing.package (service_id),
    starts_on  date        NOT NULL,
    ends_on    date        NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now(),
    applied_by varchar(64) NOT NULL,
    CONSTRAINT bill_package_period CHECK (ends_on >= starts_on),
    CONSTRAINT bill_package_once UNIQUE (bill_id, package_id)
);
CREATE INDEX bill_package_bill_idx ON billing.bill_package (bill_id);

CREATE FUNCTION billing.guard_bill_package() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_bill billing.bill%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'An applied package does not change: remove it and apply it again' USING ERRCODE = 'SYN01';
    END IF;
    SELECT * INTO v_bill FROM billing.bill
    WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.bill_id ELSE NEW.bill_id END FOR UPDATE;
    IF v_bill.status NOT IN ('DRAFT', 'INTERIM') THEN
        RAISE EXCEPTION 'Bill % is %: its packages can no longer change', COALESCE(v_bill.bill_number, v_bill.id::text),
            v_bill.status USING ERRCODE = 'SYN01';
    END IF;
    IF TG_OP = 'INSERT' AND v_bill.bill_type <> 'IPD' THEN
        RAISE EXCEPTION 'Packages apply to in-patient bills' USING ERRCODE = 'SYN04';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER trg_bill_package_guard
    BEFORE INSERT OR UPDATE OR DELETE ON billing.bill_package
    FOR EACH ROW EXECUTE FUNCTION billing.guard_bill_package();

CREATE TABLE billing.bill_item (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    bill_id              uuid          NOT NULL REFERENCES billing.bill (id),
    service_id           uuid          NOT NULL REFERENCES billing.service (id),
    tariff_rate_id       uuid          REFERENCES billing.tariff_rate (id),
    description          varchar(200)  NOT NULL,
    service_date         date          NOT NULL DEFAULT core.ist_today(),
    quantity             numeric(10,2) NOT NULL CHECK (quantity > 0),
    unit_price           numeric(12,2) NOT NULL CHECK (unit_price >= 0),
    discount_amount      numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    gst_rate             numeric(5,2)  NOT NULL DEFAULT 0 CHECK (gst_rate BETWEEN 0 AND 40),
    gross_amount         numeric(12,2) GENERATED ALWAYS AS (round(quantity * unit_price, 2)) STORED,
    taxable_amount       numeric(12,2) GENERATED ALWAYS AS (round(quantity * unit_price, 2) - discount_amount) STORED,
    tax_amount           numeric(12,2) GENERATED ALWAYS AS (
                             round((round(quantity * unit_price, 2) - discount_amount) * gst_rate / 100, 2)) STORED,
    line_total           numeric(12,2) GENERATED ALWAYS AS (
                             round(quantity * unit_price, 2) - discount_amount
                             + round((round(quantity * unit_price, 2) - discount_amount) * gst_rate / 100, 2)) STORED,
    discount_approved_by varchar(64),
    source_type          varchar(20)   CHECK (source_type IN (
                             'OPD_VISIT', 'BED_ASSIGNMENT', 'SERVICE_ORDER', 'PRESCRIPTION_ITEM',
                             'DOCTOR_VISIT', 'DISPENSE_LINE', 'MANUAL', 'PACKAGE', 'OT_BOOKING', 'OT_CONSUMABLE')),
    source_id            uuid,
    covered_by           uuid          REFERENCES billing.bill_package (id),
    ordered_by           uuid          REFERENCES core.staff (id),
    created_at           timestamptz   NOT NULL DEFAULT now(),
    created_by           varchar(64)   NOT NULL DEFAULT 'system',
    CONSTRAINT bill_item_discount_within_gross CHECK (discount_amount <= round(quantity * unit_price, 2)),
    CONSTRAINT bill_item_discount_approved CHECK (discount_amount = 0 OR discount_approved_by IS NOT NULL),
    CONSTRAINT bill_item_source_pair CHECK ((source_type IS NULL) = (source_id IS NULL)),
    CONSTRAINT bill_item_covered_is_free CHECK (covered_by IS NULL OR (unit_price = 0 AND discount_amount = 0))
);
COMMENT ON COLUMN billing.bill_item.source_type IS 'What generated the charge (traceability, prevents silent double billing)';
COMMENT ON COLUMN billing.bill_item.covered_by IS 'The applied package this line is included in (charged at nil); source PACKAGE marks the package''s own charge';
CREATE INDEX bill_item_bill_idx ON billing.bill_item (bill_id);
CREATE INDEX bill_item_source_idx ON billing.bill_item (source_type, source_id) WHERE source_id IS NOT NULL;

CREATE FUNCTION billing.guard_bill() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status NOT IN ('DRAFT', 'INTERIM') THEN
            RAISE EXCEPTION 'Bills are created as DRAFT or INTERIM, then finalised' USING ERRCODE = 'SYN04';
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Bill % is %: only drafts can be deleted, cancel it instead',
                COALESCE(OLD.bill_number, OLD.id::text), OLD.status USING ERRCODE = 'SYN01';
        END IF;
        RETURN OLD;
    END IF;

    -- UPDATE
    IF OLD.status = 'CANCELLED' THEN
        RAISE EXCEPTION 'Bill % is cancelled and cannot change', COALESCE(OLD.bill_number, OLD.id::text)
            USING ERRCODE = 'SYN01';
    END IF;

    IF OLD.status = 'FINAL' THEN
        IF NEW.status <> 'CANCELLED'
           OR (NEW.bill_number, NEW.bill_type, NEW.patient_id, NEW.encounter_id, NEW.admission_id,
               NEW.tariff_plan_id, NEW.gross_amount, NEW.discount_amount, NEW.tax_amount, NEW.net_amount,
               NEW.round_off, NEW.finalized_at, NEW.finalized_by)
              IS DISTINCT FROM
              (OLD.bill_number, OLD.bill_type, OLD.patient_id, OLD.encounter_id, OLD.admission_id,
               OLD.tariff_plan_id, OLD.gross_amount, OLD.discount_amount, OLD.tax_amount, OLD.net_amount,
               OLD.round_off, OLD.finalized_at, OLD.finalized_by) THEN
            RAISE EXCEPTION 'Final bill % can only be cancelled', OLD.bill_number USING ERRCODE = 'SYN01';
        END IF;
        RETURN NEW;
    END IF;

    -- DRAFT/INTERIM -> FINAL: issue the GST-compliant serial number
    IF NEW.status = 'FINAL' THEN
        IF NOT EXISTS (SELECT 1 FROM billing.bill_item WHERE bill_id = NEW.id) THEN
            RAISE EXCEPTION 'Cannot finalise a bill without items' USING ERRCODE = 'SYN04';
        END IF;
        NEW.bill_number := core.next_document_number(
            CASE NEW.bill_type WHEN 'OPD' THEN 'OPB' WHEN 'IPD' THEN 'IPB'
                               WHEN 'PHARMACY' THEN 'PHB' ELSE 'ERB' END);
        NEW.finalized_at := COALESCE(NEW.finalized_at, now());
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_bill_guard
    BEFORE INSERT OR UPDATE OR DELETE ON billing.bill
    FOR EACH ROW EXECUTE FUNCTION billing.guard_bill();

CREATE FUNCTION billing.guard_bill_item() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_bill_id uuid;
    v_status  varchar;
BEGIN
    IF TG_OP = 'DELETE' THEN
        v_bill_id := OLD.bill_id;
    ELSE
        v_bill_id := NEW.bill_id;
        IF TG_OP = 'UPDATE' AND NEW.bill_id <> OLD.bill_id THEN
            RAISE EXCEPTION 'Bill items cannot move between bills' USING ERRCODE = 'SYN01';
        END IF;
    END IF;

    SELECT status INTO v_status FROM billing.bill WHERE id = v_bill_id FOR UPDATE;
    IF v_status NOT IN ('DRAFT', 'INTERIM') THEN
        RAISE EXCEPTION 'Bill is %: its items can no longer change', v_status USING ERRCODE = 'SYN01';
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;
CREATE TRIGGER trg_bill_item_guard
    BEFORE INSERT OR UPDATE OR DELETE ON billing.bill_item
    FOR EACH ROW EXECUTE FUNCTION billing.guard_bill_item();

CREATE FUNCTION billing.recalculate_bill_totals() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_bill_id uuid;
BEGIN
    IF TG_OP = 'DELETE' THEN
        v_bill_id := OLD.bill_id;
    ELSE
        v_bill_id := NEW.bill_id;
    END IF;

    UPDATE billing.bill AS b
    SET gross_amount    = t.gross,
        discount_amount = t.discount,
        tax_amount      = t.tax,
        net_amount      = t.gross - t.discount + t.tax
    FROM (SELECT COALESCE(sum(i.gross_amount), 0)    AS gross,
                 COALESCE(sum(i.discount_amount), 0) AS discount,
                 COALESCE(sum(i.tax_amount), 0)      AS tax
          FROM billing.bill_item AS i
          WHERE i.bill_id = v_bill_id) AS t
    WHERE b.id = v_bill_id;
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_bill_item_totals
    AFTER INSERT OR UPDATE OR DELETE ON billing.bill_item
    FOR EACH ROW EXECUTE FUNCTION billing.recalculate_bill_totals();

CREATE TABLE billing.payment (
    id               uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_number   varchar(16)   NOT NULL UNIQUE,
    patient_id       uuid          NOT NULL REFERENCES patient.patient (id),
    bill_id          uuid          REFERENCES billing.bill (id),
    admission_id     uuid          REFERENCES ipd.admission (id),
    payment_type     varchar(10)   NOT NULL CHECK (payment_type IN ('ADVANCE', 'SETTLEMENT', 'REFUND')),
    payment_mode     varchar(16)   NOT NULL CHECK (payment_mode IN (
                         'CASH', 'CARD', 'UPI', 'NET_BANKING', 'CHEQUE', 'DEMAND_DRAFT', 'INSURANCE',
                         'GOVT_SCHEME', 'CORPORATE_CREDIT')),
    amount           numeric(12,2) NOT NULL CHECK (amount > 0),
    reference_number varchar(64),
    card_last4       char(4)       CHECK (card_last4 ~ '^[0-9]{4}$'),
    received_at      timestamptz   NOT NULL DEFAULT now(),
    received_by      varchar(64)   NOT NULL,
    status           varchar(10)   NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'VOIDED')),
    voided_at        timestamptz,
    voided_by        varchar(64),
    void_reason      varchar(300),
    remarks          varchar(300),
    created_at       timestamptz   NOT NULL DEFAULT now(),
    updated_at       timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT payment_advance_has_admission CHECK (payment_type <> 'ADVANCE' OR admission_id IS NOT NULL),
    CONSTRAINT payment_settlement_has_bill CHECK (payment_type <> 'SETTLEMENT' OR bill_id IS NOT NULL),
    CONSTRAINT payment_refund_has_target CHECK (payment_type <> 'REFUND' OR bill_id IS NOT NULL OR admission_id IS NOT NULL),
    CONSTRAINT payment_non_cash_reference CHECK (payment_mode = 'CASH' OR reference_number IS NOT NULL),
    CONSTRAINT payment_void_reason CHECK (status <> 'VOIDED' OR (voided_at IS NOT NULL AND void_reason IS NOT NULL))
);
COMMENT ON TABLE billing.payment IS
    'Receipts (RCT/..) and refunds (RFD/..). IPD advances are allocated to the final bill by setting bill_id. Never store full card numbers';
CREATE INDEX payment_bill_idx ON billing.payment (bill_id) WHERE bill_id IS NOT NULL;
CREATE INDEX payment_admission_idx ON billing.payment (admission_id) WHERE admission_id IS NOT NULL;
CREATE INDEX payment_patient_idx ON billing.payment (patient_id, received_at DESC);
CREATE INDEX payment_received_at_idx ON billing.payment (received_at);

CREATE FUNCTION billing.guard_payment() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'COMPLETED' THEN
            RAISE EXCEPTION 'Payments are recorded as COMPLETED, then voided if needed' USING ERRCODE = 'SYN04';
        END IF;
        IF NEW.receipt_number IS NULL THEN
            NEW.receipt_number := core.next_document_number(
                CASE WHEN NEW.payment_type = 'REFUND' THEN 'RFD' ELSE 'RCT' END, NEW.received_at);
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Receipt % cannot be deleted: void it instead', OLD.receipt_number USING ERRCODE = 'SYN01';
    END IF;

    -- UPDATE: allow advance allocation (bill_id NULL -> value) and COMPLETED -> VOIDED only
    IF (NEW.receipt_number, NEW.patient_id, NEW.admission_id, NEW.payment_type, NEW.payment_mode,
        NEW.amount, NEW.reference_number, NEW.card_last4, NEW.received_at, NEW.received_by)
       IS DISTINCT FROM
       (OLD.receipt_number, OLD.patient_id, OLD.admission_id, OLD.payment_type, OLD.payment_mode,
        OLD.amount, OLD.reference_number, OLD.card_last4, OLD.received_at, OLD.received_by)
       OR (OLD.bill_id IS NOT NULL AND NEW.bill_id IS DISTINCT FROM OLD.bill_id)
       OR (OLD.status = 'VOIDED' AND NEW.status <> 'VOIDED') THEN
        RAISE EXCEPTION 'Receipt % is immutable (only allocation to a bill or voiding is allowed)',
            OLD.receipt_number USING ERRCODE = 'SYN01';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_payment_guard
    BEFORE INSERT OR UPDATE OR DELETE ON billing.payment
    FOR EACH ROW EXECUTE FUNCTION billing.guard_payment();

-- Claims to a payer for an in-patient stay: the pre-authorisation while the patient is in, then
-- the claim on the final bill. DRAFT -> SUBMITTED -> APPROVED | PARTIAL | REJECTED, and
-- APPROVED/PARTIAL -> SETTLED when the payer's money arrives, recorded as a receipt on the bill
-- (so the bill's balance stays the one computed in billing.v_bill_balance). The patient owes the
-- bill less what the payer approved.
CREATE TABLE billing.claim (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    claim_number         varchar(16)   NOT NULL UNIQUE DEFAULT core.next_document_number('CLM'),
    policy_id            uuid          NOT NULL REFERENCES billing.patient_policy (id),
    patient_id           uuid          NOT NULL REFERENCES patient.patient (id),
    admission_id         uuid          NOT NULL REFERENCES ipd.admission (id),
    bill_id              uuid          REFERENCES billing.bill (id),
    status               varchar(10)   NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
                             'DRAFT', 'SUBMITTED', 'APPROVED', 'PARTIAL', 'REJECTED', 'SETTLED')),
    preauth_number       varchar(50),
    preauth_amount       numeric(12,2) CHECK (preauth_amount >= 0),
    claimed_amount       numeric(12,2) CHECK (claimed_amount > 0),
    approved_amount      numeric(12,2) CHECK (approved_amount >= 0),
    settled_amount       numeric(12,2) CHECK (settled_amount > 0),
    payer_reference      varchar(50),
    rejection_reason     varchar(300),
    settlement_reference varchar(64),
    payment_id           uuid          UNIQUE REFERENCES billing.payment (id),
    remarks              varchar(300),
    submitted_at         timestamptz,
    decided_at           timestamptz,
    settled_at           timestamptz,
    version              bigint        NOT NULL DEFAULT 0,
    created_at           timestamptz   NOT NULL DEFAULT now(),
    created_by           varchar(64)   NOT NULL DEFAULT 'system',
    updated_at           timestamptz   NOT NULL DEFAULT now(),
    updated_by           varchar(64),
    CONSTRAINT claim_amounts CHECK (approved_amount <= claimed_amount AND settled_amount <= approved_amount),
    CONSTRAINT claim_submitted CHECK (status = 'DRAFT'
        OR (bill_id IS NOT NULL AND claimed_amount IS NOT NULL AND submitted_at IS NOT NULL)),
    CONSTRAINT claim_decided CHECK ((status IN ('APPROVED', 'PARTIAL', 'REJECTED', 'SETTLED'))
        = (decided_at IS NOT NULL AND approved_amount IS NOT NULL)),
    CONSTRAINT claim_approved_in_full CHECK (status <> 'APPROVED' OR approved_amount = claimed_amount),
    CONSTRAINT claim_partly_approved CHECK (status <> 'PARTIAL' OR (approved_amount > 0 AND approved_amount < claimed_amount)),
    CONSTRAINT claim_rejection_explained CHECK (status <> 'REJECTED' OR (approved_amount = 0 AND rejection_reason IS NOT NULL)),
    CONSTRAINT claim_settlement_recorded CHECK ((status = 'SETTLED') = (settled_amount IS NOT NULL
        AND settled_at IS NOT NULL AND settlement_reference IS NOT NULL AND payment_id IS NOT NULL))
);
COMMENT ON TABLE billing.claim IS
    'Insurance / scheme claims per stay (CLM/ numbers). Payer settlements are receipts on the bill (mode INSURANCE or GOVT_SCHEME)';
CREATE INDEX claim_status_idx ON billing.claim (status, created_at DESC);
CREATE INDEX claim_bill_idx ON billing.claim (bill_id) WHERE bill_id IS NOT NULL;
CREATE UNIQUE INDEX claim_one_live_per_stay ON billing.claim (admission_id, policy_id) WHERE status <> 'REJECTED';

CREATE FUNCTION billing.guard_claim() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_policy    billing.patient_policy%ROWTYPE;
    v_admission ipd.admission%ROWTYPE;
    v_bill      billing.bill%ROWTYPE;
    v_payment   billing.payment%ROWTYPE;
    v_admitted  date;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Claims start as DRAFT' USING ERRCODE = 'SYN04';
        END IF;
        SELECT * INTO v_policy FROM billing.patient_policy WHERE id = NEW.policy_id;
        SELECT * INTO v_admission FROM ipd.admission WHERE id = NEW.admission_id;
        IF v_policy.patient_id <> NEW.patient_id OR v_admission.patient_id <> NEW.patient_id THEN
            RAISE EXCEPTION 'A claim uses the patient''s own policy for the patient''s own stay' USING ERRCODE = 'SYN04';
        END IF;
        IF NOT v_policy.is_active THEN
            RAISE EXCEPTION 'Policy % is no longer active', v_policy.policy_number USING ERRCODE = 'SYN04';
        END IF;
        IF v_admission.status = 'CANCELLED' THEN
            RAISE EXCEPTION 'Admission % was cancelled', v_admission.admission_number USING ERRCODE = 'SYN04';
        END IF;
        v_admitted := (v_admission.admitted_at AT TIME ZONE 'Asia/Kolkata')::date;
        IF v_admitted < COALESCE(v_policy.valid_from, v_admitted) OR v_admitted > COALESCE(v_policy.valid_to, v_admitted) THEN
            RAISE EXCEPTION 'Policy % was not valid on the day of admission (%)', v_policy.policy_number, v_admitted
                USING ERRCODE = 'SYN04';
        END IF;
        RETURN NEW;
    END IF;

    -- UPDATE
    IF (NEW.claim_number, NEW.policy_id, NEW.patient_id, NEW.admission_id, NEW.created_at, NEW.created_by)
       IS DISTINCT FROM (OLD.claim_number, OLD.policy_id, OLD.patient_id, OLD.admission_id, OLD.created_at, OLD.created_by) THEN
        RAISE EXCEPTION 'Claim %: its patient, policy and stay cannot change', OLD.claim_number USING ERRCODE = 'SYN01';
    END IF;
    IF OLD.status IN ('REJECTED', 'SETTLED') THEN
        RAISE EXCEPTION 'Claim % is % and closed', OLD.claim_number, lower(OLD.status) USING ERRCODE = 'SYN01';
    END IF;
    IF OLD.status <> 'DRAFT'
       AND (NEW.bill_id, NEW.claimed_amount, NEW.preauth_number, NEW.preauth_amount, NEW.submitted_at)
           IS DISTINCT FROM (OLD.bill_id, OLD.claimed_amount, OLD.preauth_number, OLD.preauth_amount, OLD.submitted_at) THEN
        RAISE EXCEPTION 'Claim % has been submitted: what was claimed cannot change', OLD.claim_number USING ERRCODE = 'SYN01';
    END IF;
    IF OLD.status IN ('APPROVED', 'PARTIAL')
       AND (NEW.approved_amount, NEW.decided_at, NEW.payer_reference)
           IS DISTINCT FROM (OLD.approved_amount, OLD.decided_at, OLD.payer_reference) THEN
        RAISE EXCEPTION 'The payer''s decision on claim % is recorded', OLD.claim_number USING ERRCODE = 'SYN01';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
           (OLD.status = 'DRAFT' AND NEW.status = 'SUBMITTED')
        OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('APPROVED', 'PARTIAL', 'REJECTED'))
        OR (OLD.status IN ('APPROVED', 'PARTIAL') AND NEW.status = 'SETTLED')) THEN
        RAISE EXCEPTION 'Claim % cannot go from % to %', OLD.claim_number, OLD.status, NEW.status USING ERRCODE = 'SYN04';
    END IF;

    IF NEW.status = 'SUBMITTED' AND OLD.status = 'DRAFT' THEN
        SELECT * INTO v_bill FROM billing.bill WHERE id = NEW.bill_id;
        IF v_bill.status IS DISTINCT FROM 'FINAL' OR v_bill.admission_id IS DISTINCT FROM NEW.admission_id THEN
            RAISE EXCEPTION 'A claim is submitted on the stay''s final bill' USING ERRCODE = 'SYN04';
        END IF;
        IF NEW.claimed_amount > v_bill.payable_amount THEN
            RAISE EXCEPTION 'The claim (Rs %) is more than bill % (Rs %)', NEW.claimed_amount, v_bill.bill_number,
                v_bill.payable_amount USING ERRCODE = 'SYN04';
        END IF;
    END IF;

    IF NEW.status = 'SETTLED' THEN
        SELECT * INTO v_payment FROM billing.payment WHERE id = NEW.payment_id;
        IF v_payment.bill_id IS DISTINCT FROM NEW.bill_id OR v_payment.status <> 'COMPLETED'
           OR v_payment.payment_type <> 'SETTLEMENT' OR v_payment.payment_mode NOT IN ('INSURANCE', 'GOVT_SCHEME')
           OR v_payment.amount <> NEW.settled_amount THEN
            RAISE EXCEPTION 'Claim % is settled by the payer''s receipt for Rs % on its bill', OLD.claim_number,
                NEW.settled_amount USING ERRCODE = 'SYN04';
        END IF;
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER trg_claim_guard
    BEFORE INSERT OR UPDATE ON billing.claim
    FOR EACH ROW EXECUTE FUNCTION billing.guard_claim();
CREATE TRIGGER trg_claim_no_delete
    BEFORE DELETE ON billing.claim
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();


-- =============================================================================
--  ABDM: ABHA, care contexts, consents, health-information transfers (HIP)
-- =============================================================================

CREATE TABLE abdm.abha_verification (
    id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id     uuid         REFERENCES patient.patient (id),
    abha_number    char(14)     CHECK (abha_number ~ '^[0-9]{14}$'),
    abha_address   varchar(100),
    method         varchar(20)  NOT NULL CHECK (method IN (
                       'MOBILE_OTP', 'AADHAAR_OTP', 'AADHAAR_BIO', 'PASSWORD', 'QR_SCAN', 'DEMOGRAPHIC')),
    outcome        varchar(10)  NOT NULL CHECK (outcome IN ('SUCCESS', 'FAILED', 'EXPIRED')),
    abdm_txn_id    varchar(64),
    failure_reason varchar(300),
    -- Demographics returned by ABDM, kept only to match the ABHA against a patient record
    gender         char(1)      CHECK (gender IN ('M', 'F', 'O', 'U')),
    year_of_birth  smallint     CHECK (year_of_birth BETWEEN 1900 AND 2100),
    performed_by   varchar(64)  NOT NULL,
    performed_at   timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT abha_verification_subject CHECK (abha_number IS NOT NULL OR abha_address IS NOT NULL)
);
COMMENT ON TABLE abdm.abha_verification IS 'Milestone 1: every ABHA verification attempt (patient_id is null until registration)';
CREATE INDEX abha_verification_patient_idx ON abdm.abha_verification (patient_id) WHERE patient_id IS NOT NULL;

CREATE TABLE abdm.abha_enrolment (
    id              uuid         PRIMARY KEY,
    abha_number     char(14)     CHECK (abha_number ~ '^[0-9]{14}$'),
    abha_address    varchar(100),
    outcome         varchar(10)  NOT NULL CHECK (outcome IN ('CREATED', 'EXISTING', 'FAILED')),
    mobile_verified boolean      NOT NULL DEFAULT false,
    consent_version varchar(10)  NOT NULL,
    verification_id uuid         REFERENCES abdm.abha_verification (id),
    failure_reason  varchar(300),
    performed_by    varchar(64)  NOT NULL,
    performed_at    timestamptz  NOT NULL DEFAULT now(),
    updated_at      timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT abha_enrolment_result CHECK (
        (outcome = 'FAILED') = (abha_number IS NULL) AND (outcome = 'FAILED') = (verification_id IS NULL))
);
COMMENT ON TABLE abdm.abha_enrolment IS
    'ABHA numbers created at the desk by Aadhaar OTP, with the patient''s consent. The Aadhaar number is never stored (Aadhaar Act 2016 s.29)';

CREATE TABLE abdm.share_token_counter (
    share_date date        NOT NULL,
    context    varchar(64) NOT NULL,
    last_value integer     NOT NULL CHECK (last_value > 0),
    PRIMARY KEY (share_date, context)
);
COMMENT ON TABLE abdm.share_token_counter IS 'Scan & Share queue numbers: one gap-free daily sequence per counter (QR context)';

CREATE TABLE abdm.patient_share (
    id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    gateway_request_id uuid         NOT NULL UNIQUE,
    share_date         date         NOT NULL,
    context            varchar(64)  NOT NULL,
    token_number       integer      NOT NULL CHECK (token_number > 0),
    abha_number        char(14)     CHECK (abha_number ~ '^[0-9]{14}$'),
    abha_address       varchar(100) NOT NULL,
    name               varchar(200) NOT NULL,
    gender             char(1)      NOT NULL CHECK (gender IN ('M', 'F', 'O', 'U')),
    year_of_birth      smallint     CHECK (year_of_birth BETWEEN 1900 AND 2100),
    month_of_birth     smallint     CHECK (month_of_birth BETWEEN 1 AND 12),
    day_of_birth       smallint     CHECK (day_of_birth BETWEEN 1 AND 31),
    mobile             varchar(10)  CHECK (mobile ~ '^[6-9][0-9]{9}$'),
    address_line       varchar(250),
    district_name      varchar(100),
    state_name         varchar(60),
    pincode            char(6)      CHECK (pincode ~ '^[1-9][0-9]{5}$'),
    matched_patient_id uuid         REFERENCES patient.patient (id),
    status             varchar(10)  NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'REGISTERED', 'EXPIRED')),
    expires_at         timestamptz  NOT NULL,
    registered_patient_id uuid      REFERENCES patient.patient (id),
    completed_by       varchar(64),
    completed_at       timestamptz,
    received_at        timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT patient_share_token_uq UNIQUE (share_date, context, token_number),
    CONSTRAINT patient_share_completed CHECK (
        (status = 'REGISTERED') = (registered_patient_id IS NOT NULL AND completed_at IS NOT NULL))
);
COMMENT ON TABLE abdm.patient_share IS
    'Milestone 1 Scan & Share: profiles shared by patients at the registration desk. Rows are purged within a day';
CREATE INDEX patient_share_pending_idx ON abdm.patient_share (share_date, context, token_number) WHERE status = 'PENDING';

CREATE TABLE abdm.care_context (
    id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    patient_id          uuid          NOT NULL,
    encounter_id        uuid          NOT NULL UNIQUE,
    reference_number    varchar(64)   NOT NULL UNIQUE,
    display             varchar(200)  NOT NULL,
    hi_types            varchar(32)[] NOT NULL,
    link_status         varchar(12)   NOT NULL DEFAULT 'NOT_LINKED' CHECK (link_status IN (
                            'NOT_LINKED', 'PENDING', 'LINKED', 'FAILED')),
    linked_abha_address varchar(100),
    linked_at           timestamptz,
    link_error          varchar(300),
    -- REQUEST-ID of the pending link call; NULL while PENDING means "waiting for a link token"
    link_request_id     uuid,
    created_at          timestamptz   NOT NULL DEFAULT now(),
    updated_at          timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT care_context_encounter_fk FOREIGN KEY (encounter_id, patient_id)
        REFERENCES clinical.encounter (id, patient_id),
    CONSTRAINT care_context_hi_types CHECK (
        cardinality(hi_types) > 0
        AND hi_types <@ ARRAY['OPConsultation', 'Prescription', 'DischargeSummary', 'DiagnosticReport',
                              'ImmunizationRecord', 'HealthDocumentRecord', 'WellnessRecord',
                              'Invoice']::varchar[]),
    CONSTRAINT care_context_linked CHECK (
        link_status <> 'LINKED' OR (linked_at IS NOT NULL AND linked_abha_address IS NOT NULL))
);
COMMENT ON TABLE abdm.care_context IS
    'Milestone 2: one care context per encounter, linked to the patient''s ABHA. Link tokens are short-lived and kept in Redis, not here';
CREATE INDEX care_context_patient_idx ON abdm.care_context (patient_id);
CREATE INDEX care_context_link_request_idx ON abdm.care_context (link_request_id) WHERE link_request_id IS NOT NULL;

CREATE TABLE abdm.discovery_request (
    transaction_id     uuid          PRIMARY KEY,
    gateway_request_id uuid          NOT NULL UNIQUE,
    abha_address       varchar(100)  NOT NULL,
    patient_id         uuid          REFERENCES patient.patient (id),
    care_context_ids   uuid[]        NOT NULL DEFAULT '{}',
    matched_by         varchar(16)[] NOT NULL DEFAULT '{}',
    outcome            varchar(10)   NOT NULL CHECK (outcome IN ('MATCHED', 'NOT_FOUND', 'AMBIGUOUS', 'NO_RECORDS', 'INVALID')),
    requested_at       timestamptz   NOT NULL DEFAULT now(),
    expires_at         timestamptz   NOT NULL,
    CONSTRAINT discovery_matched_patient CHECK ((outcome = 'MATCHED') = (patient_id IS NOT NULL))
);
COMMENT ON TABLE abdm.discovery_request IS
    'Milestone 2 patient-initiated linking: who searched (ABHA address), whom they matched and which care contexts were offered';
CREATE INDEX discovery_request_patient_idx ON abdm.discovery_request (patient_id) WHERE patient_id IS NOT NULL;

CREATE TABLE abdm.link_session (
    id                 uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    link_reference     varchar(64)   NOT NULL UNIQUE,
    transaction_id     uuid          NOT NULL REFERENCES abdm.discovery_request (transaction_id),
    gateway_request_id uuid          NOT NULL UNIQUE,
    abha_address       varchar(100)  NOT NULL,
    patient_id         uuid          NOT NULL REFERENCES patient.patient (id),
    care_context_ids   uuid[]        NOT NULL CHECK (cardinality(care_context_ids) > 0),
    -- The OTP itself is never stored: SHA-256 of salt || OTP, compared in constant time
    otp_salt           char(32)      NOT NULL CHECK (otp_salt ~ '^[0-9a-f]{32}$'),
    otp_hash           char(64)      NOT NULL CHECK (otp_hash ~ '^[0-9a-f]{64}$'),
    attempts           smallint      NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    status             varchar(10)   NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'LINKED', 'FAILED', 'EXPIRED')),
    failure_reason     varchar(200),
    expires_at         timestamptz   NOT NULL,
    created_at         timestamptz   NOT NULL DEFAULT now(),
    completed_at       timestamptz,
    CONSTRAINT link_session_completed CHECK ((status = 'PENDING') = (completed_at IS NULL))
);
COMMENT ON TABLE abdm.link_session IS
    'OTP challenge sent to the patient''s registered mobile before care contexts are linked to the ABHA that discovered them';
CREATE INDEX link_session_patient_idx ON abdm.link_session (patient_id, created_at DESC);

CREATE TABLE abdm.consent_artefact (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    consent_artefact_id  uuid          NOT NULL UNIQUE,
    consent_request_id   uuid,
    patient_id           uuid          REFERENCES patient.patient (id),
    patient_abha_address varchar(100)  NOT NULL,
    hiu_id               varchar(64),
    hiu_name             varchar(200),
    requester_name       varchar(200),
    purpose_code         varchar(10)   NOT NULL CHECK (purpose_code IN (
                             'CAREMGT', 'BTG', 'PUBHLTH', 'HPAYMT', 'DSRCH', 'PATRQT')),
    hi_types             varchar(32)[] NOT NULL,
    access_mode          varchar(8)    NOT NULL CHECK (access_mode IN ('VIEW', 'STORE', 'QUERY', 'STREAM')),
    date_range_from      timestamptz   NOT NULL,
    date_range_to        timestamptz   NOT NULL,
    data_erase_at        timestamptz   NOT NULL,
    frequency_unit       varchar(8),
    frequency_value      smallint,
    frequency_repeats    smallint,
    status               varchar(10)   NOT NULL CHECK (status IN ('GRANTED', 'REVOKED', 'EXPIRED', 'DENIED')),
    signature            text,
    artefact             jsonb         NOT NULL,
    received_at          timestamptz   NOT NULL DEFAULT now(),
    status_changed_at    timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT consent_date_range CHECK (date_range_to >= date_range_from)
);
COMMENT ON TABLE abdm.consent_artefact IS 'Consent artefacts notified to this HIP; the signed artefact is kept verbatim for audit';
CREATE INDEX consent_artefact_patient_idx ON abdm.consent_artefact (patient_id);
CREATE INDEX consent_artefact_granted_idx ON abdm.consent_artefact (data_erase_at) WHERE status = 'GRANTED';

CREATE TABLE abdm.consent_care_context (
    consent_id      uuid NOT NULL REFERENCES abdm.consent_artefact (id) ON DELETE CASCADE,
    care_context_id uuid NOT NULL REFERENCES abdm.care_context (id),
    PRIMARY KEY (consent_id, care_context_id)
);
CREATE INDEX consent_care_context_cc_idx ON abdm.consent_care_context (care_context_id);

CREATE TABLE abdm.health_information_request (
    id                 uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id     uuid         NOT NULL UNIQUE,
    gateway_request_id uuid         NOT NULL UNIQUE,
    consent_id         uuid         NOT NULL REFERENCES abdm.consent_artefact (id),
    date_range_from    timestamptz  NOT NULL,
    date_range_to      timestamptz  NOT NULL,
    data_push_url      varchar(500) NOT NULL,
    key_curve          varchar(20)  NOT NULL DEFAULT 'Curve25519',
    key_algorithm      varchar(20)  NOT NULL DEFAULT 'ECDH',
    hiu_public_key     text         NOT NULL,
    hiu_nonce          varchar(64)  NOT NULL,
    key_expiry         timestamptz,
    status             varchar(14)  NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
                           'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRING', 'TRANSFERRED', 'FAILED', 'REJECTED')),
    rejection_reason   varchar(300),
    requested_at       timestamptz  NOT NULL DEFAULT now(),
    completed_at       timestamptz,
    updated_at         timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT hi_request_range CHECK (date_range_to >= date_range_from)
);
COMMENT ON TABLE abdm.health_information_request IS
    'HIU data requests. The HIP''s own ephemeral ECDH private key is never persisted';
CREATE INDEX hi_request_consent_idx ON abdm.health_information_request (consent_id);

CREATE TABLE abdm.health_information_transfer (
    id                uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    hi_request_id     uuid         NOT NULL REFERENCES abdm.health_information_request (id),
    care_context_id   uuid         NOT NULL REFERENCES abdm.care_context (id),
    hi_type           varchar(32)  NOT NULL,
    bundle_sha256     char(64)     NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
    bundle_size_bytes integer      NOT NULL CHECK (bundle_size_bytes > 0),
    status            varchar(10)  NOT NULL CHECK (status IN ('PENDING', 'DELIVERED', 'ERRORED')),
    error_message     varchar(500),
    sent_at           timestamptz,
    created_at        timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT hi_transfer_uq UNIQUE (hi_request_id, care_context_id, hi_type)
);
COMMENT ON TABLE abdm.health_information_transfer IS
    'One FHIR R4 bundle sent per care context and HI type. Only its SHA-256 is kept; bundles are regenerated from source records';

-- ---------------------------------------------------------------------------
-- HIU (Milestone 3): this hospital asking for a patient's records held elsewhere.
-- consent request -> artefact(s) granted per HIP -> data request -> encrypted push -> records.
-- ---------------------------------------------------------------------------
CREATE TABLE abdm.hiu_consent_request (
    id                 uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    -- REQUEST-ID of our consent/request/init; ABDM's id arrives with on-init
    gateway_request_id uuid          NOT NULL UNIQUE,
    consent_request_id uuid          UNIQUE,
    patient_id         uuid          NOT NULL REFERENCES patient.patient (id),
    abha_address       varchar(100)  NOT NULL,
    purpose_code       varchar(8)    NOT NULL CHECK (purpose_code IN ('CAREMGT', 'BTG', 'PUBHLTH', 'HPAYMT', 'DSRCH', 'PATRQT')),
    hi_types           varchar(32)[] NOT NULL CHECK (cardinality(hi_types) BETWEEN 1 AND 8),
    date_range_from    timestamptz   NOT NULL,
    date_range_to      timestamptz   NOT NULL,
    data_erase_at      timestamptz   NOT NULL,
    requested_by       uuid          NOT NULL REFERENCES core.staff (id),
    status             varchar(10)   NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
                           'REQUESTED', 'GRANTED', 'DENIED', 'EXPIRED', 'REVOKED', 'FAILED')),
    error_message      varchar(300),
    requested_at       timestamptz   NOT NULL DEFAULT now(),
    updated_at         timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT hiu_consent_request_range CHECK (date_range_to > date_range_from),
    CONSTRAINT hiu_consent_request_erase CHECK (data_erase_at > requested_at)
);
CREATE INDEX hiu_consent_request_patient_idx ON abdm.hiu_consent_request (patient_id, requested_at DESC);

-- One artefact per HIP that holds records for the patient, as ABDM's consent manager issued it.
CREATE TABLE abdm.hiu_consent_artefact (
    consent_id         uuid          PRIMARY KEY,
    consent_request_id uuid          NOT NULL REFERENCES abdm.hiu_consent_request (id),
    status             varchar(10)   NOT NULL CHECK (status IN ('GRANTED', 'REVOKED', 'EXPIRED', 'DENIED')),
    hip_id             varchar(64),
    hip_name           varchar(200),
    care_contexts      jsonb         CHECK (care_contexts IS NULL OR jsonb_typeof(care_contexts) = 'array'),
    hi_types           varchar(32)[],
    date_range_from    timestamptz,
    date_range_to      timestamptz,
    data_erase_at      timestamptz,
    fetched_at         timestamptz,
    created_at         timestamptz   NOT NULL DEFAULT now(),
    updated_at         timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX hiu_artefact_request_idx ON abdm.hiu_consent_artefact (consent_request_id);

-- The ECDH private key for a request lives only in Redis (expires with the key); it is never stored here.
CREATE TABLE abdm.hiu_data_request (
    id                 uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    gateway_request_id uuid          NOT NULL UNIQUE,
    consent_id         uuid          NOT NULL REFERENCES abdm.hiu_consent_artefact (consent_id),
    transaction_id     uuid          UNIQUE,
    -- SHA-256 of the secret in the data-push URL given to the HIP
    push_token_sha256  char(64)      NOT NULL UNIQUE CHECK (push_token_sha256 ~ '^[0-9a-f]{64}$'),
    date_range_from    timestamptz   NOT NULL,
    date_range_to      timestamptz   NOT NULL,
    status             varchar(12)   NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
                           'REQUESTED', 'ACKNOWLEDGED', 'TRANSFERRED', 'PARTIAL', 'FAILED')),
    page_count         integer       CHECK (page_count > 0),
    pages_received     integer       NOT NULL DEFAULT 0 CHECK (pages_received >= 0),
    -- care-context reference -> why its record could not be accepted (reported back to the HIP)
    failures           jsonb         NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(failures) = 'object'),
    error_message      varchar(300),
    requested_at       timestamptz   NOT NULL DEFAULT now(),
    completed_at       timestamptz,
    updated_at         timestamptz   NOT NULL DEFAULT now()
);
CREATE INDEX hiu_data_request_consent_idx ON abdm.hiu_data_request (consent_id);

-- Records received, decrypted and checked; deleted at the consent's data-erase time (or on revocation).
CREATE TABLE abdm.hiu_health_record (
    id                     uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    data_request_id        uuid          NOT NULL REFERENCES abdm.hiu_data_request (id),
    consent_id             uuid          NOT NULL REFERENCES abdm.hiu_consent_artefact (consent_id),
    patient_id             uuid          NOT NULL REFERENCES patient.patient (id),
    care_context_reference varchar(100)  NOT NULL,
    page_number            integer       NOT NULL CHECK (page_number > 0),
    record_type            varchar(80),
    title                  varchar(200),
    record_date            timestamptz,
    bundle                 jsonb         NOT NULL CHECK (jsonb_typeof(bundle) = 'object'),
    bundle_sha256          char(64)      NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
    -- HAPI FHIR R4 validation of the document as received (NULL: received before validation existed)
    validation_errors      integer       CHECK (validation_errors >= 0),
    validation_warnings    integer       CHECK (validation_warnings >= 0),
    validation_issues      jsonb         CHECK (validation_issues IS NULL OR jsonb_typeof(validation_issues) = 'array'),
    data_erase_at          timestamptz   NOT NULL,
    received_at            timestamptz   NOT NULL DEFAULT now(),
    CONSTRAINT hiu_record_once UNIQUE (data_request_id, bundle_sha256)
);
CREATE INDEX hiu_record_patient_idx ON abdm.hiu_health_record (patient_id, record_date DESC);
CREATE INDEX hiu_record_erase_idx ON abdm.hiu_health_record (data_erase_at);
COMMENT ON TABLE abdm.hiu_health_record IS
    'Health records received from other HIPs under consent (FHIR R4 documents). Erased at data_erase_at';

CREATE TABLE abdm.gateway_message (
    id             bigint       GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id     uuid         NOT NULL,
    direction      varchar(8)   NOT NULL CHECK (direction IN ('INBOUND', 'OUTBOUND')),
    api_path       varchar(200) NOT NULL,
    transaction_id uuid,
    -- Patient an outbound call was made for (lets callbacks be matched without trusting their body)
    patient_id     uuid,
    http_status    smallint,
    outcome        varchar(10)  NOT NULL CHECK (outcome IN ('RECEIVED', 'SENT', 'ACKED', 'ERROR')),
    error_code     varchar(40),
    error_message  varchar(500),
    occurred_at    timestamptz  NOT NULL DEFAULT now(),
    -- ABDM retries callbacks with the same REQUEST-ID: a conflict here means "already processed"
    CONSTRAINT gateway_message_idempotency UNIQUE (direction, request_id)
);
COMMENT ON TABLE abdm.gateway_message IS 'ABDM gateway traffic log for idempotency and support. Payloads (PHI) are not stored';
CREATE INDEX gateway_message_txn_idx ON abdm.gateway_message (transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX gateway_message_time_idx ON abdm.gateway_message USING brin (occurred_at);


-- =============================================================================
--  AUDIT: append-only trail
-- =============================================================================

CREATE TABLE audit.event_log (
    id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    actor       varchar(64) NOT NULL,
    actor_role  varchar(32),
    action      varchar(16) NOT NULL CHECK (action IN (
                    'CREATE', 'READ', 'UPDATE', 'DELETE', 'PRINT', 'EXPORT', 'SHARE',
                    'LOGIN', 'LOGOUT', 'ACCESS_DENIED', 'BREAK_GLASS')),
    entity_type varchar(64) NOT NULL,
    entity_id   varchar(64),
    patient_id  uuid,
    request_id  varchar(64),
    client_ip   inet,
    service     varchar(40) NOT NULL,
    details     jsonb
);
COMMENT ON TABLE audit.event_log IS
    'Who did what to which record. No FK on patient_id so the trail survives merges. details must not contain PHI values';
CREATE INDEX event_log_patient_idx ON audit.event_log (patient_id, occurred_at DESC) WHERE patient_id IS NOT NULL;
CREATE INDEX event_log_actor_idx ON audit.event_log (actor, occurred_at DESC);
CREATE INDEX event_log_time_idx ON audit.event_log USING brin (occurred_at);

CREATE TRIGGER trg_event_log_append_only
    BEFORE UPDATE OR DELETE ON audit.event_log
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();
CREATE TRIGGER trg_event_log_no_truncate
    BEFORE TRUNCATE ON audit.event_log
    FOR EACH STATEMENT EXECUTE FUNCTION core.forbid_change();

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

CREATE FUNCTION audit.log_claim() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.status = OLD.status AND NEW.remarks IS NOT DISTINCT FROM OLD.remarks
       AND (NEW.preauth_number, NEW.preauth_amount) IS NOT DISTINCT FROM (OLD.preauth_number, OLD.preauth_amount) THEN
        RETURN NULL;
    END IF;
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service, details)
    VALUES (CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by ELSE COALESCE(NEW.updated_by, NEW.created_by) END,
            CASE WHEN TG_OP = 'INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
            'claim', NEW.claim_number, NEW.patient_id, audit.source_service(),
            jsonb_build_object('status', NEW.status)
              || CASE WHEN TG_OP = 'UPDATE' AND NEW.status <> OLD.status
                      THEN jsonb_build_object('from', OLD.status) ELSE '{}'::jsonb END);
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_claim_audit
    AFTER INSERT OR UPDATE ON billing.claim
    FOR EACH ROW EXECUTE FUNCTION audit.log_claim();

CREATE FUNCTION audit.log_patient_policy() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service, details)
    VALUES (CASE WHEN TG_OP = 'INSERT' THEN NEW.created_by ELSE COALESCE(NEW.updated_by, NEW.created_by) END,
            CASE WHEN TG_OP = 'INSERT' THEN 'CREATE' ELSE 'UPDATE' END,
            'patient_policy', NEW.id::text, NEW.patient_id, audit.source_service(),
            jsonb_build_object('payer', (SELECT code FROM billing.payer WHERE id = NEW.payer_id), 'active', NEW.is_active));
    RETURN NULL;
END
$$;
CREATE TRIGGER trg_patient_policy_audit
    AFTER INSERT OR UPDATE ON billing.patient_policy
    FOR EACH ROW EXECUTE FUNCTION audit.log_patient_policy();


-- =============================================================================
--  PHARMACY: dispensing (after the clinical and billing tables it refers to)
-- =============================================================================

-- Medicines handed over against an issued prescription (FEFO batches, never expired).
CREATE TABLE pharmacy.dispense (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    dispense_number varchar(16) NOT NULL UNIQUE DEFAULT core.next_document_number('DSP'),
    prescription_id uuid        NOT NULL REFERENCES clinical.prescription (id),
    patient_id      uuid        NOT NULL REFERENCES patient.patient (id),
    store_id        uuid        NOT NULL REFERENCES pharmacy.store (id),
    dispensed_by    uuid        NOT NULL REFERENCES core.staff (id),
    dispensed_at    timestamptz NOT NULL DEFAULT now(),
    bill_id         uuid        REFERENCES billing.bill (id),
    -- Set for medicines charged to the patient's IPD bill instead of a pharmacy invoice
    admission_id    uuid        REFERENCES ipd.admission (id),
    CONSTRAINT dispense_billed_once CHECK (bill_id IS NULL OR admission_id IS NULL)
);
CREATE INDEX dispense_prescription_idx ON pharmacy.dispense (prescription_id);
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

CREATE TABLE pharmacy.dispense_line (
    id                   uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    dispense_id          uuid          NOT NULL REFERENCES pharmacy.dispense (id),
    prescription_item_id uuid          REFERENCES clinical.prescription_item (id),
    drug_id              uuid          NOT NULL REFERENCES pharmacy.drug (id),
    batch_id             uuid          NOT NULL REFERENCES pharmacy.batch (id),
    quantity             numeric(10,2) NOT NULL CHECK (quantity > 0),
    mrp                  numeric(10,2) NOT NULL CHECK (mrp > 0),
    gst_rate             numeric(5,2)  NOT NULL,
    schedule             varchar(4)
);
CREATE INDEX dispense_line_dispense_idx ON pharmacy.dispense_line (dispense_id);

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

-- Schedule H1 register (Drugs and Cosmetics Rules 1945, rule 65(3)(c)): prescriber, patient,
-- drug and quantity for every H1 supply, kept for three years.
CREATE VIEW pharmacy.v_schedule_h1_register AS
    SELECT d.dispensed_at, d.dispense_number, p.uhid, p.full_name AS patient_name,
           concat_ws(', ', p.address_line, p.city_village, p.district_name) AS patient_address,
           concat_ws(' ', ps.title, ps.full_name) AS prescriber, ps.council_registration AS prescriber_registration,
           dr.brand_name, dr.strength, b.batch_number, l.quantity, dr.dispensing_unit,
           concat_ws(' ', ds.title, ds.full_name) AS dispensed_by
    FROM pharmacy.dispense_line l
    JOIN pharmacy.dispense d ON d.id = l.dispense_id
    JOIN pharmacy.drug dr ON dr.id = l.drug_id
    JOIN pharmacy.batch b ON b.id = l.batch_id
    JOIN patient.patient p ON p.id = d.patient_id
    JOIN clinical.prescription rx ON rx.id = d.prescription_id
    JOIN core.staff ps ON ps.id = rx.prescribed_by
    JOIN core.staff ds ON ds.id = d.dispensed_by
    WHERE l.schedule = 'H1';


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

-- =============================================================================
--  IAM: staff sign-in (the IAM service issues the HS256 tokens every service checks)
-- =============================================================================

-- One account per member of staff. The username is the token's `sub`, and equals
-- core.staff.iam_subject so services find the caller's staff record.
CREATE TABLE iam.user_account (
    id                    uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
    username              varchar(64)   NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
    -- bcrypt only; the plain password is never stored or logged.
    password_hash         varchar(100)  NOT NULL CHECK (password_hash ~ '^\$2[aby]\$'),
    display_name          varchar(150)  NOT NULL,
    staff_id              uuid          UNIQUE REFERENCES core.staff (id),
    roles                 text[]        NOT NULL CHECK (cardinality(roles) BETWEEN 1 AND 4 AND roles <@ ARRAY[
                              'DOCTOR', 'NURSE', 'RECEPTIONIST', 'BILLING_CLERK', 'PHARMACIST', 'LAB_TECHNICIAN',
                              'RADIOGRAPHER', 'RADIOLOGIST', 'MRD_OFFICER', 'ADMINISTRATOR', 'HEALTH_WORKER']::text[]),
    status                varchar(10)   NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
    failed_attempts       smallint      NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until          timestamptz,
    -- Set for new accounts and after a reset: the temporary password must be replaced first.
    must_change_password  boolean       NOT NULL DEFAULT true,
    password_changed_at   timestamptz,
    last_login_at         timestamptz,
    created_by            varchar(64)   NOT NULL,
    created_at            timestamptz   NOT NULL DEFAULT now(),
    updated_at            timestamptz   NOT NULL DEFAULT now()
);

-- Refresh tokens are opaque random values; only their SHA-256 is stored. Each use rotates the
-- token within its family; presenting a rotated (already used) token revokes the whole family.
CREATE TABLE iam.refresh_token (
    id           uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid         NOT NULL REFERENCES iam.user_account (id) ON DELETE CASCADE,
    token_hash   char(64)     NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    family_id    uuid         NOT NULL,
    expires_at   timestamptz  NOT NULL,
    revoked_at   timestamptz,
    replaced_by  uuid         REFERENCES iam.refresh_token (id),
    created_at   timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX refresh_token_family_idx ON iam.refresh_token (family_id) WHERE revoked_at IS NULL;

-- Sign-in and account events (append-only), for security review.
CREATE TABLE iam.auth_event (
    id          bigint        GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at timestamptz   NOT NULL DEFAULT now(),
    username    varchar(64)   NOT NULL,
    event       varchar(24)   NOT NULL CHECK (event IN (
                    'LOGIN_SUCCEEDED', 'LOGIN_FAILED', 'ACCOUNT_LOCKED', 'LOGOUT', 'REFRESH_REUSED',
                    'PASSWORD_CHANGED', 'PASSWORD_RESET', 'ACCOUNT_CREATED', 'ACCOUNT_DISABLED',
                    'ACCOUNT_ENABLED', 'ACCOUNT_UNLOCKED', 'ROLES_CHANGED')),
    actor       varchar(64),
    client_ip   varchar(45)
);
CREATE INDEX auth_event_user_idx ON iam.auth_event (username, occurred_at DESC);
CREATE TRIGGER trg_auth_event_append_only
    BEFORE UPDATE OR DELETE ON iam.auth_event
    FOR EACH ROW EXECUTE FUNCTION core.forbid_change();


-- =============================================================================
--  updated_at maintenance for every base table that has the column
-- =============================================================================

DO $$
DECLARE
    r record;
BEGIN
    FOR r IN
        SELECT c.table_schema, c.table_name
        FROM information_schema.columns AS c
        JOIN information_schema.tables AS t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.column_name = 'updated_at'
          AND t.table_type = 'BASE TABLE'
          AND c.table_schema IN ('core', 'patient', 'clinical', 'opd', 'ipd', 'pharmacy',
                                 'billing', 'imaging', 'abdm', 'iam', 'ot', 'emergency', 'teleconsult')
    LOOP
        EXECUTE format(
            'CREATE TRIGGER trg_%s_updated_at BEFORE UPDATE ON %I.%I '
            'FOR EACH ROW EXECUTE FUNCTION core.set_updated_at()',
            r.table_name, r.table_schema, r.table_name);
    END LOOP;
END
$$;


-- =============================================================================
--  VIEWS
-- =============================================================================

CREATE VIEW opd.v_queue_today AS
SELECT v.id                 AS visit_id,
       v.encounter_id,
       d.code               AS department_code,
       d.name               AS department_name,
       v.token_number,
       v.priority,
       CASE v.priority
           WHEN 'EMERGENCY' THEN 0
           WHEN 'NORMAL'    THEN 2
           ELSE 1
       END                  AS priority_rank,
       v.queue_status,
       v.visit_type,
       p.id                 AS patient_id,
       p.uhid,
       p.full_name          AS patient_name,
       p.gender,
       date_part('year', age(core.ist_today(), p.date_of_birth))::int AS age_years,
       s.full_name          AS doctor_name,
       v.registered_at,
       v.called_at
FROM opd.visit AS v
JOIN core.department AS d ON d.id = v.department_id
JOIN patient.patient AS p ON p.id = v.patient_id
LEFT JOIN core.staff AS s ON s.id = v.doctor_id
WHERE v.visit_date = core.ist_today();
COMMENT ON VIEW opd.v_queue_today IS 'Today''s OPD queue; display ORDER BY priority_rank, token_number';

CREATE VIEW ipd.v_bed_board AS
SELECT w.code              AS ward_code,
       w.name              AS ward_name,
       w.ward_type,
       b.id                AS bed_id,
       b.bed_code,
       b.bed_category,
       b.status            AS bed_status,
       a.id                AS admission_id,
       a.admission_number,
       a.admitted_at,
       p.uhid,
       p.full_name         AS patient_name,
       p.gender,
       date_part('year', age(core.ist_today(), p.date_of_birth))::int AS age_years,
       s.full_name         AS admitting_doctor
FROM ipd.bed AS b
JOIN ipd.ward AS w ON w.id = b.ward_id
LEFT JOIN ipd.bed_assignment AS ba ON ba.bed_id = b.id AND ba.released_at IS NULL
LEFT JOIN ipd.admission AS a ON a.id = ba.admission_id
LEFT JOIN patient.patient AS p ON p.id = a.patient_id
LEFT JOIN core.staff AS s ON s.id = a.admitting_doctor_id
WHERE b.is_active AND w.is_active;
COMMENT ON VIEW ipd.v_bed_board IS 'Live bed occupancy board (one row per active bed)';

CREATE VIEW billing.v_bill_balance AS
SELECT b.id AS bill_id,
       b.bill_number,
       b.bill_type,
       b.status,
       b.patient_id,
       b.payable_amount,
       COALESCE(sum(p.amount) FILTER (WHERE p.payment_type IN ('ADVANCE', 'SETTLEMENT')), 0) AS amount_received,
       COALESCE(sum(p.amount) FILTER (WHERE p.payment_type = 'REFUND'), 0)                   AS amount_refunded,
       b.payable_amount
         - COALESCE(sum(p.amount) FILTER (WHERE p.payment_type IN ('ADVANCE', 'SETTLEMENT')), 0)
         + COALESCE(sum(p.amount) FILTER (WHERE p.payment_type = 'REFUND'), 0)              AS balance_due
FROM billing.bill AS b
LEFT JOIN billing.payment AS p ON p.bill_id = b.id AND p.status = 'COMPLETED'
GROUP BY b.id;
COMMENT ON VIEW billing.v_bill_balance IS 'Amount received/refunded and balance due per bill (completed payments only)';

CREATE VIEW billing.v_unallocated_advance AS
SELECT p.admission_id,
       a.admission_number,
       a.patient_id,
       COALESCE(sum(p.amount) FILTER (WHERE p.payment_type = 'ADVANCE'), 0)
         - COALESCE(sum(p.amount) FILTER (WHERE p.payment_type = 'REFUND'), 0) AS advance_balance
FROM billing.payment AS p
JOIN ipd.admission AS a ON a.id = p.admission_id
WHERE p.status = 'COMPLETED' AND p.bill_id IS NULL
GROUP BY p.admission_id, a.admission_number, a.patient_id;
COMMENT ON VIEW billing.v_unallocated_advance IS 'IPD deposits not yet set off against a bill';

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

-- m-Consultations: department, source, severity, outcome and waiting time (no patient identifiers)
CREATE VIEW mis.v_teleconsult AS
SELECT (r.requested_at AT TIME ZONE 'Asia/Kolkata')::date AS day, d.code AS department_code, d.name AS department_name,
       r.source, r.severity, r.status, r.outcome, (r.red_flags > 0) AS has_red_flag,
       CASE WHEN r.started_at IS NOT NULL THEN extract(epoch FROM (r.started_at - r.requested_at)) / 60 END AS wait_minutes
FROM teleconsult.request AS r
JOIN core.department AS d ON d.id = r.department_id;

-- Indexes the dashboards' date filters use
CREATE INDEX payment_received_idx ON billing.payment (received_at) WHERE status = 'COMPLETED';
CREATE INDEX diagnosis_created_idx ON clinical.diagnosis (created_at) WHERE icd10_code IS NOT NULL;
CREATE INDEX critical_result_reported_idx ON clinical.critical_result (reported_at);
CREATE INDEX bed_assignment_period_idx ON ipd.bed_assignment (assigned_at, released_at);
CREATE INDEX admission_period_idx ON ipd.admission (admitted_at, discharged_at);


-- =============================================================================
--  SEED DATA (reference data; edit to match the hospital before go-live)
-- =============================================================================

INSERT INTO core.department (code, name, is_clinical, opd_enabled) VALUES
    ('GMED', 'General Medicine',              true, true),
    ('GSUR', 'General Surgery',               true, true),
    ('OBGY', 'Obstetrics & Gynaecology',      true, true),
    ('PAED', 'Paediatrics',                   true, true),
    ('ORTH', 'Orthopaedics',                  true, true),
    ('ENT',  'ENT',                           true, true),
    ('OPTH', 'Ophthalmology',                 true, true),
    ('DERM', 'Dermatology',                   true, true),
    ('DENT', 'Dental',                        true, true),
    ('EMER', 'Emergency & Casualty',          true, true),
    ('ANES', 'Anaesthesiology',               true, false),
    ('RADI', 'Radiology',                     true, false),
    ('PATH', 'Pathology & Laboratory',        true, false);

-- 50-bed layout: 13 + 13 + 6 + 6 + 4 + 4 + 4 = 50
INSERT INTO ipd.ward (code, name, ward_type, gender_restriction, default_bed_category, department_id, floor_label)
SELECT w.code, w.name, w.ward_type, w.gender, w.category, d.id, w.floor_label
FROM (VALUES
    ('GMW', 'General Ward - Male',   'GENERAL',      'M',   'GENERAL',      NULL,   'Ground'),
    ('GFW', 'General Ward - Female', 'GENERAL',      'F',   'GENERAL',      NULL,   'Ground'),
    ('PED', 'Paediatric Ward',       'PAEDIATRIC',   'ANY', 'GENERAL',      'PAED', 'First'),
    ('MAT', 'Maternity Ward',        'MATERNITY',    'F',   'GENERAL',      'OBGY', 'First'),
    ('ICU', 'Intensive Care Unit',   'ICU',          'ANY', 'ICU',          NULL,   'First'),
    ('SPV', 'Semi-Private Rooms',    'SEMI_PRIVATE', 'ANY', 'SEMI_PRIVATE', NULL,   'Second'),
    ('PVT', 'Private Rooms',         'PRIVATE',      'ANY', 'PRIVATE',      NULL,   'Second')
) AS w (code, name, ward_type, gender, category, dept_code, floor_label)
LEFT JOIN core.department AS d ON d.code = w.dept_code;

INSERT INTO ipd.bed (ward_id, bed_code, bed_category, has_oxygen, has_monitor)
SELECT w.id,
       w.code || '-' || lpad(n::text, 2, '0'),
       w.default_bed_category,
       w.ward_type = 'ICU',
       w.ward_type = 'ICU'
FROM ipd.ward AS w
JOIN (VALUES ('GMW', 13), ('GFW', 13), ('PED', 6), ('MAT', 6), ('ICU', 4), ('SPV', 4), ('PVT', 4))
     AS c (code, beds) ON c.code = w.code
CROSS JOIN LATERAL generate_series(1, c.beds) AS n;

INSERT INTO imaging.pacs_sync (id) VALUES (1);

-- Indicative vaccine catalogue (Universal Immunization Programme schedule, plus common others)
INSERT INTO clinical.vaccine (code, name, target_disease, default_route, default_dose_ml, series_doses, programme) VALUES
    ('BCG',       'BCG',                                    'Tuberculosis',                                          'ID',   0.05, 1, 'UIP'),
    ('HEPB-BD',   'Hepatitis B (birth dose)',               'Hepatitis B',                                           'IM',   0.50, 1, 'UIP'),
    ('OPV',       'Oral Polio Vaccine',                     'Poliomyelitis',                                         'ORAL', NULL, 5, 'UIP'),
    ('PENTA',     'Pentavalent (DPT-HepB-Hib)',             'Diphtheria, pertussis, tetanus, hepatitis B, Hib disease', 'IM', 0.50, 3, 'UIP'),
    ('ROTA',      'Rotavirus Vaccine',                      'Rotavirus diarrhoea',                                   'ORAL', NULL, 3, 'UIP'),
    ('FIPV',      'Fractional Inactivated Polio Vaccine',   'Poliomyelitis',                                         'ID',   0.10, 3, 'UIP'),
    ('PCV',       'Pneumococcal Conjugate Vaccine',         'Pneumococcal disease',                                  'IM',   0.50, 3, 'UIP'),
    ('MR',        'Measles-Rubella',                        'Measles, rubella',                                      'SC',   0.50, 2, 'UIP'),
    ('JE',        'Japanese Encephalitis',                  'Japanese encephalitis',                                 'SC',   0.50, 2, 'UIP'),
    ('DPT-B',     'DPT booster',                            'Diphtheria, pertussis, tetanus',                        'IM',   0.50, 2, 'UIP'),
    ('TD',        'Tetanus and adult Diphtheria (Td)',      'Tetanus, diphtheria',                                   'IM',   0.50, 3, 'UIP'),
    ('HPV',       'Human Papillomavirus Vaccine',           'Human papillomavirus infection',                        'IM',   0.50, 2, 'OTHER'),
    ('TCV',       'Typhoid Conjugate Vaccine',              'Typhoid fever',                                         'IM',   0.50, 1, 'OTHER'),
    ('HEPB',      'Hepatitis B (adult)',                    'Hepatitis B',                                           'IM',   1.00, 3, 'ADULT'),
    ('INFLUENZA', 'Influenza (inactivated)',                'Influenza',                                             'IM',   0.50, NULL, 'ADULT'),
    ('COVID19',   'COVID-19 Vaccine',                       'COVID-19',                                              'IM',   0.50, 3, 'ADULT'),
    ('ARV',       'Anti-Rabies Vaccine (post-exposure)',    'Rabies',                                                'IM',   0.50, 5, 'OTHER');

INSERT INTO billing.tariff_plan (code, name, payer_type, is_default, description) VALUES
    ('GENERAL', 'General (Self-pay)', 'SELF', true,
     'Indicative default rates seeded at install. Replace with the hospital''s approved tariff before go-live.');

INSERT INTO billing.service (code, name, category, department_id, sac_code, charge_unit, dicom_modality)
SELECT s.code, s.name, s.category, d.id, s.sac, s.unit, s.modality
FROM (VALUES
    ('REG-OPD', 'OPD Registration',               'REGISTRATION', NULL,   '999312', 'PER_VISIT', NULL),
    ('CON-NEW', 'Consultation - New Visit',       'CONSULTATION', NULL,   '999312', 'PER_VISIT', NULL),
    ('CON-FUP', 'Consultation - Follow-up',       'CONSULTATION', NULL,   '999312', 'PER_VISIT', NULL),
    ('CON-EMR', 'Emergency Consultation',         'CONSULTATION', 'EMER', '999312', 'PER_VISIT', NULL),
    ('ADM-CHG', 'Admission Charges',              'ADMISSION',    NULL,   '999311', 'PER_UNIT',  NULL),
    ('BED-DAY', 'Bed Charges',                    'BED',          NULL,   '999311', 'PER_DAY',   NULL),
    ('NUR-DAY', 'Nursing Charges',                'NURSING',      NULL,   '999314', 'PER_DAY',   NULL),
    ('VIS-IPD', 'Consultant Visit (IPD)',         'DOCTOR_VISIT', NULL,   '999311', 'PER_UNIT',  NULL),
    ('LAB-CBC', 'Complete Blood Count',           'LABORATORY',   'PATH', '999316', 'PER_TEST',  NULL),
    ('LAB-RBS', 'Random Blood Sugar',             'LABORATORY',   'PATH', '999316', 'PER_TEST',  NULL),
    ('LAB-LFT', 'Liver Function Test',            'LABORATORY',   'PATH', '999316', 'PER_TEST',  NULL),
    ('LAB-RFT', 'Renal Function Test',            'LABORATORY',   'PATH', '999316', 'PER_TEST',  NULL),
    ('RAD-XCH', 'X-Ray Chest PA View',            'RADIOLOGY',    'RADI', '999316', 'PER_STUDY', 'DX'),
    ('RAD-USA', 'USG Whole Abdomen',              'RADIOLOGY',    'RADI', '999316', 'PER_STUDY', 'US'),
    ('RAD-CTH', 'CT Head (Plain)',                'RADIOLOGY',    'RADI', '999316', 'PER_STUDY', 'CT'),
    ('OT-HR',   'Operation Theatre Charges',      'OT',           NULL,   '999311', 'PER_HOUR',  NULL),
    ('ANS-GA',  'Anaesthesia - General',          'PROCEDURE',    'ANES', '999311', 'PER_UNIT',  NULL),
    ('ANS-RA',  'Anaesthesia - Spinal / Epidural / Regional', 'PROCEDURE', 'ANES', '999311', 'PER_UNIT', NULL),
    ('ANS-LA',  'Anaesthesia - Local / Monitored Sedation', 'PROCEDURE', 'ANES', '999311', 'PER_UNIT', NULL),
    ('CNS-SUT', 'Suture Pack',                    'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-DRP', 'Sterile Drape Set',              'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-GLV', 'Sterile Surgical Gloves (pair)', 'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-CTH', 'Foley Catheter with Bag',        'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-IVS', 'IV Cannula and Infusion Set',    'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-ETT', 'Endotracheal Tube',              'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-CAU', 'Disposable Cautery Pencil',      'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL),
    ('CNS-SPN', 'Spinal Needle',                  'CONSUMABLE',   NULL,   '999311', 'PER_UNIT',  NULL)
) AS s (code, name, category, dept_code, sac, unit, modality)
LEFT JOIN core.department AS d ON d.code = s.dept_code;

INSERT INTO billing.tariff_rate (tariff_plan_id, service_id, bed_category, amount, valid_from)
SELECT tp.id, sv.id, r.bed_category, r.amount, DATE '2026-04-01'
FROM (VALUES
    ('REG-OPD', 'ALL',            50.00),
    ('CON-NEW', 'ALL',           300.00),
    ('CON-FUP', 'ALL',           150.00),
    ('CON-EMR', 'ALL',           500.00),
    ('ADM-CHG', 'ALL',           500.00),
    ('BED-DAY', 'GENERAL',       800.00),
    ('BED-DAY', 'SEMI_PRIVATE', 1500.00),
    ('BED-DAY', 'PRIVATE',      3000.00),
    ('BED-DAY', 'ICU',          4500.00),
    ('NUR-DAY', 'GENERAL',       300.00),
    ('NUR-DAY', 'SEMI_PRIVATE',  400.00),
    ('NUR-DAY', 'PRIVATE',       500.00),
    ('NUR-DAY', 'ICU',          1000.00),
    ('VIS-IPD', 'GENERAL',       300.00),
    ('VIS-IPD', 'SEMI_PRIVATE',  400.00),
    ('VIS-IPD', 'PRIVATE',       500.00),
    ('VIS-IPD', 'ICU',           700.00),
    ('LAB-CBC', 'ALL',           300.00),
    ('LAB-RBS', 'ALL',            80.00),
    ('LAB-LFT', 'ALL',           600.00),
    ('LAB-RFT', 'ALL',           600.00),
    ('RAD-XCH', 'ALL',           400.00),
    ('RAD-USA', 'ALL',          1200.00),
    ('RAD-CTH', 'ALL',          2500.00),
    ('OT-HR',   'ALL',          3000.00),
    ('ANS-GA',  'ALL',          4000.00),
    ('ANS-RA',  'ALL',          2500.00),
    ('ANS-LA',  'ALL',          1000.00),
    ('CNS-SUT', 'ALL',           450.00),
    ('CNS-DRP', 'ALL',           350.00),
    ('CNS-GLV', 'ALL',            60.00),
    ('CNS-CTH', 'ALL',           250.00),
    ('CNS-IVS', 'ALL',           180.00),
    ('CNS-ETT', 'ALL',           300.00),
    ('CNS-CAU', 'ALL',           600.00),
    ('CNS-SPN', 'ALL',           400.00)
) AS r (service_code, bed_category, amount)
JOIN billing.service AS sv ON sv.code = r.service_code
CROSS JOIN billing.tariff_plan AS tp
WHERE tp.code = 'GENERAL';
-- Government scheme tariffs and packages. INDICATIVE seed values: load the notified CGHS rate
-- list of the city and the state's PM-JAY health benefit package rates before go-live.
INSERT INTO billing.tariff_plan (code, name, payer_type, description) VALUES
    ('CGHS', 'CGHS', 'GOVT_SCHEME',
     'Central Government Health Scheme rates. Indicative seed (80% of the general tariff): load the notified CGHS rates.'),
    ('PMJAY', 'PM-JAY (Ayushman Bharat)', 'GOVT_SCHEME',
     'AB PM-JAY rates. Indicative seed (70% of the general tariff): load the state''s health benefit package rates.');

INSERT INTO billing.service (code, name, category, department_id, sac_code, charge_unit)
SELECT s.code, s.name, 'PACKAGE', d.id, '999311', 'PER_UNIT'
FROM (VALUES
    ('PKG-NVD',  'Normal Delivery Package',           'OBGY'),
    ('PKG-LAPC', 'Laparoscopic Cholecystectomy Package', 'GSUR')
) AS s (code, name, dept_code)
JOIN core.department AS d ON d.code = s.dept_code;

INSERT INTO billing.tariff_rate (tariff_plan_id, service_id, bed_category, amount, valid_from)
SELECT tp.id, sv.id, 'ALL', r.amount, DATE '2026-04-01'
FROM (VALUES ('PKG-NVD', 18000.00), ('PKG-LAPC', 45000.00)) AS r (service_code, amount)
JOIN billing.service AS sv ON sv.code = r.service_code
CROSS JOIN billing.tariff_plan AS tp
WHERE tp.code = 'GENERAL';

INSERT INTO billing.tariff_rate (tariff_plan_id, service_id, bed_category, amount, gst_rate, valid_from)
SELECT p.id, r.service_id, r.bed_category, round(r.amount * f.factor), r.gst_rate, r.valid_from
FROM billing.tariff_rate AS r
JOIN billing.tariff_plan AS g ON g.id = r.tariff_plan_id AND g.code = 'GENERAL'
CROSS JOIN (VALUES ('CGHS', 0.80), ('PMJAY', 0.70)) AS f (code, factor)
JOIN billing.tariff_plan AS p ON p.code = f.code;

INSERT INTO billing.package (service_id, validity_days, inclusions, exclusions)
SELECT sv.id, p.days, p.inclusions, p.exclusions
FROM (VALUES
    ('PKG-NVD', 3,
     'Admission, ward bed and nursing for 3 days, delivery and labour room charges, up to 3 consultant visits, one complete blood count, routine drugs and consumables.',
     'Caesarean section, NICU care of the newborn, blood and blood products, stay beyond 3 days.'),
    ('PKG-LAPC', 3,
     'Admission, ward bed and nursing for 3 days, surgeon, anaesthetist and OT charges, up to 4 consultant visits, CBC, LFT and an abdominal ultrasound.',
     'Conversion to open surgery, ICU stay, implants, investigations not listed, stay beyond 3 days.')
) AS p (code, days, inclusions, exclusions)
JOIN billing.service AS sv ON sv.code = p.code;

INSERT INTO billing.package_service (package_id, service_id, max_quantity)
SELECT pk.id, sv.id, m.max_quantity
FROM (VALUES
    ('PKG-NVD',  'ADM-CHG', NULL), ('PKG-NVD',  'BED-DAY', NULL), ('PKG-NVD',  'NUR-DAY', NULL),
    ('PKG-NVD',  'VIS-IPD', 3),    ('PKG-NVD',  'LAB-CBC', 1),
    ('PKG-LAPC', 'ADM-CHG', NULL), ('PKG-LAPC', 'BED-DAY', NULL), ('PKG-LAPC', 'NUR-DAY', NULL),
    ('PKG-LAPC', 'VIS-IPD', 4),    ('PKG-LAPC', 'LAB-CBC', 1),    ('PKG-LAPC', 'LAB-LFT', 1),
    ('PKG-LAPC', 'RAD-USA', 1),    ('PKG-LAPC', 'OT-HR',   NULL), ('PKG-LAPC', 'ANS-GA',  1)
) AS m (package_code, service_code, max_quantity)
JOIN billing.service AS pk ON pk.code = m.package_code
JOIN billing.service AS sv ON sv.code = m.service_code;

INSERT INTO billing.payer (code, name, payer_type, scheme, tariff_plan_id, requires_preauth)
SELECT p.code, p.name, 'GOVT_SCHEME', p.scheme, tp.id, true
FROM (VALUES
    ('CGHS',  'Central Government Health Scheme',               'CGHS',  'CGHS'),
    ('PMJAY', 'Ayushman Bharat PM-JAY (National Health Authority)', 'PMJAY', 'PMJAY')
) AS p (code, name, scheme, plan_code)
JOIN billing.tariff_plan AS tp ON tp.code = p.plan_code;

-- STARTER adult intervals (see the table comment): to be replaced by the laboratory's own.
INSERT INTO clinical.lab_analyte (service_id, code, name, unit, decimals, ref_low, ref_high,
                                  ref_low_female, ref_high_female, critical_low, critical_high, display_order)
SELECT sv.id, a.code, a.name, a.unit, a.decimals, a.lo, a.hi, a.lo_f, a.hi_f, a.crit_lo, a.crit_hi, a.ord
FROM (VALUES
    ('LAB-CBC', 'HB',        'Haemoglobin',             'g/dL',     1,  13.0,  17.0,  12.0,  15.0,   7.0,   20.0, 1),
    ('LAB-CBC', 'TLC',       'Total leucocyte count',   '10^3/uL',  1,   4.0,  11.0,  NULL,  NULL,   2.0,   30.0, 2),
    ('LAB-CBC', 'PLT',       'Platelet count',          '10^3/uL',  0, 150.0, 410.0,  NULL,  NULL,  20.0, 1000.0, 3),
    ('LAB-RBS', 'GLU_R',     'Random blood glucose',    'mg/dL',    0,  70.0, 140.0,  NULL,  NULL,  50.0,  400.0, 1),
    ('LAB-LFT', 'TBIL',      'Total bilirubin',         'mg/dL',    2,   0.3,   1.2,  NULL,  NULL,  NULL,   NULL, 1),
    ('LAB-LFT', 'DBIL',      'Direct bilirubin',        'mg/dL',    2,   0.0,   0.3,  NULL,  NULL,  NULL,   NULL, 2),
    ('LAB-LFT', 'AST',       'AST (SGOT)',              'U/L',      0,   0.0,  40.0,  NULL,  NULL,  NULL,   NULL, 3),
    ('LAB-LFT', 'ALT',       'ALT (SGPT)',              'U/L',      0,   0.0,  40.0,  NULL,  NULL,  NULL,   NULL, 4),
    ('LAB-LFT', 'ALP',       'Alkaline phosphatase',    'U/L',      0,  44.0, 147.0,  NULL,  NULL,  NULL,   NULL, 5),
    ('LAB-LFT', 'TP',        'Total protein',           'g/dL',     1,   6.0,   8.3,  NULL,  NULL,  NULL,   NULL, 6),
    ('LAB-LFT', 'ALB',       'Albumin',                 'g/dL',     1,   3.5,   5.0,  NULL,  NULL,  NULL,   NULL, 7),
    ('LAB-RFT', 'UREA',      'Blood urea',              'mg/dL',    0,  15.0,  40.0,  NULL,  NULL,  NULL,   NULL, 1),
    -- CREAT is the code the drug-safety renal guard reads.
    ('LAB-RFT', 'CREAT',     'Serum creatinine',        'mg/dL',    2,   0.7,   1.3,   0.6,   1.1,  NULL,   NULL, 2),
    ('LAB-RFT', 'SODIUM',    'Sodium',                  'mmol/L',   0, 135.0, 145.0,  NULL,  NULL, 120.0,  160.0, 3),
    ('LAB-RFT', 'POTASSIUM', 'Potassium',               'mmol/L',   1,   3.5,   5.1,  NULL,  NULL,   2.8,    6.2, 4)
) AS a (service_code, code, name, unit, decimals, lo, hi, lo_f, hi_f, crit_lo, crit_hi, ord)
JOIN billing.service AS sv ON sv.code = a.service_code;

-- LOINC codes of the tests and their parameters, so shared lab reports are coded (ABDM / NRCES).
UPDATE billing.service AS sv SET loinc_code = l.loinc, loinc_display = l.display
FROM (VALUES
    ('LAB-CBC', '58410-2', 'CBC panel - Blood by Automated count'),
    ('LAB-RBS', '2345-7',  'Glucose [Mass/volume] in Serum or Plasma'),
    ('LAB-LFT', '24325-3', 'Hepatic function 2000 panel - Serum or Plasma'),
    ('LAB-RFT', '24362-6', 'Renal function 2000 panel - Serum or Plasma')
) AS l (code, loinc, display)
WHERE sv.code = l.code;

UPDATE clinical.lab_analyte AS a SET loinc_code = l.loinc, loinc_display = l.display
FROM billing.service AS sv, (VALUES
    ('LAB-CBC', 'HB',        '718-7',  'Hemoglobin [Mass/volume] in Blood'),
    ('LAB-CBC', 'TLC',       '6690-2', 'Leukocytes [#/volume] in Blood by Automated count'),
    ('LAB-CBC', 'PLT',       '777-3',  'Platelets [#/volume] in Blood by Automated count'),
    ('LAB-RBS', 'GLU_R',     '2345-7', 'Glucose [Mass/volume] in Serum or Plasma'),
    ('LAB-LFT', 'TBIL',      '1975-2', 'Bilirubin.total [Mass/volume] in Serum or Plasma'),
    ('LAB-LFT', 'DBIL',      '1968-7', 'Bilirubin.direct [Mass/volume] in Serum or Plasma'),
    ('LAB-LFT', 'AST',       '1920-8', 'Aspartate aminotransferase [Enzymatic activity/volume] in Serum or Plasma'),
    ('LAB-LFT', 'ALT',       '1742-6', 'Alanine aminotransferase [Enzymatic activity/volume] in Serum or Plasma'),
    ('LAB-LFT', 'ALP',       '6768-6', 'Alkaline phosphatase [Enzymatic activity/volume] in Serum or Plasma'),
    ('LAB-LFT', 'TP',        '2885-2', 'Protein [Mass/volume] in Serum or Plasma'),
    ('LAB-LFT', 'ALB',       '1751-7', 'Albumin [Mass/volume] in Serum or Plasma'),
    ('LAB-RFT', 'UREA',      '3091-6', 'Urea [Mass/volume] in Serum or Plasma'),
    ('LAB-RFT', 'CREAT',     '2160-0', 'Creatinine [Mass/volume] in Serum or Plasma'),
    ('LAB-RFT', 'SODIUM',    '2951-2', 'Sodium [Moles/volume] in Serum or Plasma'),
    ('LAB-RFT', 'POTASSIUM', '2823-3', 'Potassium [Moles/volume] in Serum or Plasma')
) AS l (service_code, code, loinc, display)
WHERE sv.code = l.service_code AND a.service_id = sv.id AND a.code = l.code;

-- Medicines sold by the pharmacy: one catalogue entry; each bill line names the drug and batch.
INSERT INTO billing.service (code, name, category, sac_code, charge_unit)
VALUES ('PHM-DRUG', 'Medicines', 'PHARMACY', '3004', 'PER_UNIT');

INSERT INTO pharmacy.store (code, name, kind) VALUES
    ('MAIN', 'Main store', 'MAIN'),
    ('DISPENSARY', 'OPD pharmacy', 'DISPENSARY');

-- STARTER formulary of common OPD medicines, for the pharmacist to review and extend
-- (schedules, GST rates and reorder levels included). Brands are examples, not preferences.
INSERT INTO pharmacy.generic (name, atc_code, drug_class) VALUES
    ('Paracetamol', 'N02BE01', 'Anilides'),
    ('Ibuprofen', 'M01AE01', 'NSAIDs'),
    ('Amoxicillin', 'J01CA04', 'Penicillins'),
    ('Azithromycin', 'J01FA10', 'Macrolides'),
    ('Cefixime', 'J01DD08', 'Cephalosporins'),
    ('Cetirizine', 'R06AE07', 'Antihistamines'),
    ('Pantoprazole', 'A02BC02', 'Proton pump inhibitors'),
    ('Metformin', 'A10BA02', 'Biguanides'),
    ('Amlodipine', 'C08CA01', 'Calcium channel blockers'),
    ('Atorvastatin', 'C10AA05', 'Statins'),
    ('Oral rehydration salts', NULL, 'Oral rehydration'),
    ('Ondansetron', 'A04AA01', 'Antiemetics'),
    ('Salbutamol', 'R03AC02', 'Beta-2 agonists'),
    ('Alprazolam', 'N05BA12', 'Benzodiazepines'),
    ('Warfarin', 'B01AA03', 'Vitamin K antagonists'),
    ('Insulin (human, regular)', 'A10AB01', 'Insulins');

INSERT INTO pharmacy.drug (code, brand_name, manufacturer, dosage_form, strength, default_route, schedule, is_high_alert,
                           is_nlem, gst_rate, dispensing_unit, reorder_level)
VALUES
    ('PCM-650', 'Dolo 650', 'Micro Labs', 'TABLET', '650 mg', 'ORAL', 'OTC', false, true, 12, 'tablet', 500),
    ('IBU-400', 'Brufen 400', 'Abbott', 'TABLET', '400 mg', 'ORAL', 'H', false, true, 12, 'tablet', 200),
    ('AMX-500', 'Mox 500', 'Sun Pharma', 'CAPSULE', '500 mg', 'ORAL', 'H', false, true, 12, 'capsule', 200),
    ('AZI-500', 'Azithral 500', 'Alembic', 'TABLET', '500 mg', 'ORAL', 'H', false, true, 12, 'tablet', 100),
    ('CFX-200', 'Taxim-O 200', 'Alkem', 'TABLET', '200 mg', 'ORAL', 'H1', false, false, 12, 'tablet', 100),
    ('CTZ-10', 'Okacet 10', 'Cipla', 'TABLET', '10 mg', 'ORAL', 'H', false, true, 12, 'tablet', 200),
    ('PAN-40', 'Pan 40', 'Alkem', 'TABLET', '40 mg', 'ORAL', 'H', false, true, 12, 'tablet', 300),
    ('MET-500', 'Glycomet 500', 'USV', 'TABLET', '500 mg', 'ORAL', 'H', false, true, 12, 'tablet', 300),
    ('AML-5', 'Amlong 5', 'Micro Labs', 'TABLET', '5 mg', 'ORAL', 'H', false, true, 12, 'tablet', 300),
    ('ATV-10', 'Atorva 10', 'Zydus', 'TABLET', '10 mg', 'ORAL', 'H', false, true, 12, 'tablet', 200),
    ('ORS', 'Electral', 'FDC', 'POWDER', '21.8 g', 'ORAL', 'OTC', false, true, 12, 'sachet', 100),
    ('OND-4', 'Emeset 4', 'Cipla', 'TABLET', '4 mg', 'ORAL', 'H', false, true, 12, 'tablet', 100),
    ('SAL-INH', 'Asthalin inhaler', 'Cipla', 'INHALER', '100 mcg/dose', 'INHALATION', 'H', false, true, 12, 'inhaler', 20),
    ('ALP-025', 'Restyl 0.25', 'Cipla', 'TABLET', '0.25 mg', 'ORAL', 'H1', false, true, 12, 'tablet', 50),
    ('WAR-5', 'Warf 5', 'Intas', 'TABLET', '5 mg', 'ORAL', 'H', true, true, 12, 'tablet', 50),
    ('INS-R', 'Huminsulin R 40 IU/ml', 'Eli Lilly', 'INJECTION', '40 IU/ml, 10 ml', 'SC', 'H', true, true, 5, 'vial', 10);

INSERT INTO pharmacy.drug_component (drug_id, generic_id, strength_value, strength_unit)
SELECT d.id, g.id, c.value, c.unit
FROM (VALUES
    ('PCM-650', 'Paracetamol', 650, 'mg'), ('IBU-400', 'Ibuprofen', 400, 'mg'), ('AMX-500', 'Amoxicillin', 500, 'mg'),
    ('AZI-500', 'Azithromycin', 500, 'mg'), ('CFX-200', 'Cefixime', 200, 'mg'), ('CTZ-10', 'Cetirizine', 10, 'mg'),
    ('PAN-40', 'Pantoprazole', 40, 'mg'), ('MET-500', 'Metformin', 500, 'mg'), ('AML-5', 'Amlodipine', 5, 'mg'),
    ('ATV-10', 'Atorvastatin', 10, 'mg'), ('ORS', 'Oral rehydration salts', 21.8, 'g'), ('OND-4', 'Ondansetron', 4, 'mg'),
    ('SAL-INH', 'Salbutamol', 100, 'mcg'), ('ALP-025', 'Alprazolam', 0.25, 'mg'), ('WAR-5', 'Warfarin', 5, 'mg'),
    ('INS-R', 'Insulin (human, regular)', 40, 'IU/ml')
) AS c (code, generic, value, unit)
JOIN pharmacy.drug d ON d.code = c.code
JOIN pharmacy.generic g ON g.name = c.generic;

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
