-- =============================================================================
--  Upgrade: tariff packages, payers (CGHS / PM-JAY / insurers), policies and claims
--
--  Brings a database created from an earlier database/init-schema.sql up to date.
--  New databases get all of this from init-schema.sql itself. Run once, as the schema
--  owner, inside one transaction (the application role gets DML on the new tables through
--  the default privileges set up by infra/postgres/initdb/00-bootstrap.sh):
--    docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" \
--      -d "$POSTGRES_DB" -f /syncra/database/upgrades/2026-12-billing-packages-claims.sql'
-- =============================================================================
\set ON_ERROR_STOP on
BEGIN;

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

-- Bill lines: the package's own charge (source PACKAGE) and lines included in a package (free)
ALTER TABLE billing.bill_item DROP CONSTRAINT bill_item_source_type_check;
ALTER TABLE billing.bill_item ADD CONSTRAINT bill_item_source_type_check CHECK (source_type IN (
    'OPD_VISIT', 'BED_ASSIGNMENT', 'SERVICE_ORDER', 'PRESCRIPTION_ITEM', 'DOCTOR_VISIT', 'DISPENSE_LINE', 'MANUAL',
    'PACKAGE'));
ALTER TABLE billing.bill_item ADD COLUMN covered_by uuid REFERENCES billing.bill_package (id);
ALTER TABLE billing.bill_item ADD CONSTRAINT bill_item_covered_is_free
    CHECK (covered_by IS NULL OR (unit_price = 0 AND discount_amount = 0));
COMMENT ON COLUMN billing.bill_item.covered_by IS 'The applied package this line is included in (charged at nil); source PACKAGE marks the package''s own charge';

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

CREATE TRIGGER trg_package_updated_at BEFORE UPDATE ON billing.package
    FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();
CREATE TRIGGER trg_payer_updated_at BEFORE UPDATE ON billing.payer
    FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();
CREATE TRIGGER trg_patient_policy_updated_at BEFORE UPDATE ON billing.patient_policy
    FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();
CREATE TRIGGER trg_claim_updated_at BEFORE UPDATE ON billing.claim
    FOR EACH ROW EXECUTE FUNCTION core.set_updated_at();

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
    ('PKG-LAPC', 'RAD-USA', 1)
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

COMMIT;
