-- =============================================================================
--  Syncra HIMS — schema smoke test
--
--  Exercises the rules encoded in init-schema.sql as the APPLICATION role, inside
--  a transaction that is rolled back, so it leaves no data behind.
--  Every check prints PASS; the first failure aborts with a non-zero exit.
--
--  Run (stack up):  make test-db
--  Development / staging databases only.
-- =============================================================================
\set ON_ERROR_STOP on

BEGIN;
SET LOCAL client_min_messages = notice;

DO $test$
DECLARE
    v_gmed     uuid;
    v_paed     uuid;
    v_doctor   uuid;
    v_plan     uuid;
    v_p1       patient.patient%ROWTYPE;
    v_p2       patient.patient%ROWTYPE;
    v_e1       uuid;
    v_e2       uuid;
    v_e3       uuid;
    v_e4       uuid;
    v_tmp      uuid;
    v_t1       integer;
    v_t2       integer;
    v_a1       ipd.admission%ROWTYPE;
    v_a2       uuid;
    v_bed_gm1  uuid;
    v_bed_gm2  uuid;
    v_bed_pvt1 uuid;
    v_ba1      uuid;
    v_ba2      uuid;
    v_transfer timestamptz := now() - interval '1 day';
    v_bill     billing.bill%ROWTYPE;
    v_pay      billing.payment%ROWTYPE;
    v_note     uuid;
    v_rx       uuid;
    v_svc_reg  uuid;
    v_svc_con  uuid;
    v_svc_bed  uuid;
    v_svc_cbc  uuid;
    v_audit    bigint;
    v_count    integer;
    v_amount   numeric;
    v_text     text;
    v_rx_ip    uuid;
    v_item     uuid;
    v_mar      uuid;
    v_store    uuid;
    v_drug     uuid;
    v_ward_gm  uuid;
    v_lab_ord  uuid;
    v_xr_ord   uuid;
    v_fp       text;
    v_ward_gf  uuid;
    v_bed_gf   uuid;
    v_indent   pharmacy.ward_indent%ROWTYPE;
    v_pkg      uuid;
    v_bp       uuid;
    v_payer    uuid;
    v_policy   uuid;
    v_policy2  uuid;
    v_claim    billing.claim%ROWTYPE;
    v_e5       uuid;
    v_e6       uuid;
    v_a3       ipd.admission%ROWTYPE;
    v_nurse    uuid;
    v_exp      uuid;
    v_okb      uuid;
    v_ot1      uuid;
    v_ot2      uuid;
    v_book     ot.booking%ROWTYPE;
    v_sut      uuid;
    v_erv      emergency.visit%ROWTYPE;
    v_mlc      emergency.mlc%ROWTYPE;
    v_p3       patient.patient%ROWTYPE;
    v_hw       uuid;
    v_tc       teleconsult.request%ROWTYPE;
    v_e7       uuid;
    v_drug_x   uuid;
    v_rx_tc    uuid;
    v_doc      uuid;
BEGIN
    ---------------------------------------------------------------- reference data
    SELECT count(*) INTO v_count FROM ipd.bed WHERE is_active;
    ASSERT v_count = 50, format('expected 50 beds, found %s', v_count);
    SELECT count(*) INTO v_count FROM core.department;
    ASSERT v_count = 13, format('expected 13 departments, found %s', v_count);
    SELECT id INTO v_plan FROM billing.tariff_plan WHERE is_default;
    ASSERT v_plan IS NOT NULL, 'no default tariff plan';
    SELECT id INTO v_gmed FROM core.department WHERE code = 'GMED';
    SELECT id INTO v_paed FROM core.department WHERE code = 'PAED';
    SELECT id INTO v_svc_reg FROM billing.service WHERE code = 'REG-OPD';
    SELECT id INTO v_svc_con FROM billing.service WHERE code = 'CON-NEW';
    SELECT id INTO v_svc_bed FROM billing.service WHERE code = 'BED-DAY';
    SELECT id INTO v_svc_cbc FROM billing.service WHERE code = 'LAB-CBC';
    RAISE NOTICE 'PASS  reference data: 50 beds, 13 departments, default tariff plan';

    ---------------------------------------------------------------- staff
    INSERT INTO core.staff (employee_code, full_name, staff_role, department_id, council_registration)
    VALUES ('SMOKE-D1', 'Dr Smoke Test', 'DOCTOR', v_gmed, 'TEST/12345')
    RETURNING id INTO v_doctor;
    BEGIN
        INSERT INTO core.staff (employee_code, full_name, staff_role) VALUES ('SMOKE-D2', 'Dr No Reg', 'DOCTOR');
        RAISE EXCEPTION 'FAIL: doctor without council registration accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  doctors require a council registration';
    END;

    ---------------------------------------------------------------- patient / UHID
    INSERT INTO patient.patient (first_name, last_name, gender, date_of_birth, mobile)
    VALUES ('Ramesh', 'Kumar', 'M', DATE '1980-05-01', '9876543210') RETURNING * INTO v_p1;
    INSERT INTO patient.patient (first_name, last_name, gender, date_of_birth, mobile)
    VALUES ('Sita', 'Devi', 'F', DATE '1990-07-15', '9876501234') RETURNING * INTO v_p2;
    ASSERT v_p1.uhid ~ ('^SYNC-' || to_char(core.ist_today(), 'YYYYMMDD') || '-[0-9]{4}$'),
        'bad UHID ' || v_p1.uhid;
    ASSERT right(v_p2.uhid, 4)::int = right(v_p1.uhid, 4)::int + 1, 'UHIDs are not sequential';
    ASSERT v_p1.full_name = 'Ramesh Kumar', 'full_name not generated';
    RAISE NOTICE 'PASS  UHIDs % and % issued in sequence', v_p1.uhid, v_p2.uhid;

    BEGIN
        UPDATE patient.patient SET uhid = 'SYNC-20000101-0001' WHERE id = v_p1.id;
        RAISE EXCEPTION 'FAIL: UHID change accepted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  UHID is permanent';
    END;
    BEGIN
        INSERT INTO patient.patient (first_name, gender, mobile) VALUES ('Bad', 'M', '12345');
        RAISE EXCEPTION 'FAIL: invalid mobile accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  mobile numbers validated';
    END;
    BEGIN
        INSERT INTO patient.patient_identifier (patient_id, id_type, id_value)
        VALUES (v_p1.id, 'AADHAAR', '123412341234');
        RAISE EXCEPTION 'FAIL: Aadhaar number stored';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  Aadhaar numbers cannot be stored';
    END;

    ---------------------------------------------------------------- OPD tokens
    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id)
    VALUES (v_p1.id, 'OPD', v_gmed, v_doctor) RETURNING id INTO v_e1;
    INSERT INTO opd.visit (encounter_id, patient_id, department_id, doctor_id)
    VALUES (v_e1, v_p1.id, v_gmed, v_doctor) RETURNING token_number INTO v_t1;
    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id)
    VALUES (v_p2.id, 'OPD', v_gmed) RETURNING id INTO v_e2;
    INSERT INTO opd.visit (encounter_id, patient_id, department_id, priority)
    VALUES (v_e2, v_p2.id, v_gmed, 'SENIOR_CITIZEN') RETURNING token_number INTO v_t2;
    ASSERT v_t2 = v_t1 + 1, format('tokens %s, %s not sequential', v_t1, v_t2);
    RAISE NOTICE 'PASS  OPD tokens % and % auto-assigned', v_t1, v_t2;

    BEGIN
        INSERT INTO clinical.encounter (patient_id, encounter_type, department_id)
        VALUES (v_p1.id, 'OPD', v_gmed) RETURNING id INTO v_tmp;
        INSERT INTO opd.visit (encounter_id, patient_id, department_id) VALUES (v_tmp, v_p1.id, v_gmed);
        RAISE EXCEPTION 'FAIL: second live token for the same patient/department/day';
    EXCEPTION WHEN unique_violation THEN
        RAISE NOTICE 'PASS  one live token per patient per department per day';
    END;
    BEGIN
        INSERT INTO clinical.encounter (patient_id, encounter_type, department_id)
        VALUES (v_p1.id, 'OPD', v_paed) RETURNING id INTO v_tmp;
        INSERT INTO opd.visit (encounter_id, patient_id, department_id) VALUES (v_tmp, v_p2.id, v_paed);
        RAISE EXCEPTION 'FAIL: visit accepted for an encounter of another patient';
    EXCEPTION WHEN foreign_key_violation THEN
        RAISE NOTICE 'PASS  visit/encounter patient consistency enforced';
    END;
    SELECT count(*) INTO v_count FROM opd.v_queue_today WHERE visit_id IS NOT NULL;
    ASSERT v_count >= 2, 'queue view missing visits';

    ---------------------------------------------------------------- vitals
    INSERT INTO clinical.vital_sign (encounter_id, recorded_by, weight_kg, height_cm, bp_systolic, bp_diastolic)
    VALUES (v_e1, 'smoke', 70, 175, 120, 80);
    SELECT bmi INTO v_amount FROM clinical.vital_sign WHERE encounter_id = v_e1;
    ASSERT v_amount = 22.86, format('BMI %s', v_amount);
    BEGIN
        INSERT INTO clinical.vital_sign (encounter_id, recorded_by, bp_systolic, bp_diastolic)
        VALUES (v_e1, 'smoke', 80, 120);
        RAISE EXCEPTION 'FAIL: systolic below diastolic accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  vitals: BMI computed, implausible BP rejected';
    END;
    BEGIN
        INSERT INTO clinical.vital_sign (encounter_id, recorded_by, pulse_bpm, source)
        VALUES (v_e1, 'smoke', 72, 'DICTATION');
        RAISE EXCEPTION 'FAIL: dictation-sourced vital without a session accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  dictation provenance required';
    END;

    ---------------------------------------------------------------- IPD / beds
    -- Free beds of each kind (a development database may already have patients in some)
    SELECT b.id INTO v_bed_gm1 FROM ipd.bed AS b JOIN ipd.ward AS w ON w.id = b.ward_id
    WHERE w.code = 'GMW' AND b.status = 'AVAILABLE' AND b.is_active ORDER BY b.bed_code LIMIT 1;
    SELECT b.id INTO v_bed_gm2 FROM ipd.bed AS b JOIN ipd.ward AS w ON w.id = b.ward_id
    WHERE w.code = 'GMW' AND b.status = 'AVAILABLE' AND b.is_active AND b.id <> v_bed_gm1 ORDER BY b.bed_code LIMIT 1;
    SELECT b.id INTO v_bed_pvt1 FROM ipd.bed AS b JOIN ipd.ward AS w ON w.id = b.ward_id
    WHERE w.code = 'PVT' AND b.status = 'AVAILABLE' AND b.is_active ORDER BY b.bed_code LIMIT 1;
    ASSERT v_bed_gm1 IS NOT NULL AND v_bed_gm2 IS NOT NULL AND v_bed_pvt1 IS NOT NULL,
        'needs two free male-ward beds and a free private room';

    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id)
    VALUES (v_p1.id, 'IPD', v_gmed, v_doctor) RETURNING id INTO v_e3;
    INSERT INTO ipd.admission (encounter_id, patient_id, department_id, admitting_doctor_id,
                               admission_type, tariff_plan_id, admitted_at)
    VALUES (v_e3, v_p1.id, v_gmed, v_doctor, 'EMERGENCY', v_plan, now() - interval '2 days')
    RETURNING * INTO v_a1;
    ASSERT v_a1.admission_number ~ '^ADM/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'admission number ' || v_a1.admission_number;

    INSERT INTO ipd.bed_assignment (admission_id, bed_id, assigned_at)
    VALUES (v_a1.id, v_bed_gm1, now() - interval '2 days') RETURNING id INTO v_ba1;
    SELECT status INTO v_text FROM ipd.bed WHERE id = v_bed_gm1;
    ASSERT v_text = 'OCCUPIED', 'bed not marked occupied';
    SELECT bed_category INTO v_text FROM ipd.bed_assignment WHERE id = v_ba1;
    ASSERT v_text = 'GENERAL', 'bed category not captured';
    RAISE NOTICE 'PASS  admission % placed in a male-ward bed (now OCCUPIED)', v_a1.admission_number;

    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id)
    VALUES (v_p2.id, 'IPD', v_gmed) RETURNING id INTO v_e4;
    INSERT INTO ipd.admission (encounter_id, patient_id, department_id, admitting_doctor_id, admission_type, tariff_plan_id)
    VALUES (v_e4, v_p2.id, v_gmed, v_doctor, 'ELECTIVE', v_plan) RETURNING id INTO v_a2;
    BEGIN
        INSERT INTO ipd.bed_assignment (admission_id, bed_id) VALUES (v_a2, v_bed_gm2);
        RAISE EXCEPTION 'FAIL: female patient placed in the male ward';
    EXCEPTION WHEN SQLSTATE 'SYN03' THEN
        RAISE NOTICE 'PASS  ward gender restriction enforced';
    END;
    BEGIN
        INSERT INTO ipd.bed_assignment (admission_id, bed_id) VALUES (v_a2, v_bed_gm1);
        RAISE EXCEPTION 'FAIL: occupied bed assigned again';
    EXCEPTION WHEN SQLSTATE 'SYN03' THEN
        RAISE NOTICE 'PASS  occupied bed cannot be assigned';
    END;
    BEGIN
        INSERT INTO clinical.encounter (patient_id, encounter_type, department_id)
        VALUES (v_p1.id, 'IPD', v_gmed) RETURNING id INTO v_tmp;
        INSERT INTO ipd.admission (encounter_id, patient_id, department_id, admitting_doctor_id, admission_type, tariff_plan_id)
        VALUES (v_tmp, v_p1.id, v_gmed, v_doctor, 'ELECTIVE', v_plan);
        RAISE EXCEPTION 'FAIL: second active admission for one patient';
    EXCEPTION WHEN unique_violation THEN
        RAISE NOTICE 'PASS  one active admission per patient';
    END;
    BEGIN
        UPDATE ipd.admission SET status = 'DISCHARGED', discharged_at = now() WHERE id = v_a1.id;
        RAISE EXCEPTION 'FAIL: discharged while still holding a bed';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  discharge blocked until the bed is released';
    END;

    -- Transfer from the male ward to a private room at the same instant
    UPDATE ipd.bed_assignment SET released_at = v_transfer, released_by = 'smoke' WHERE id = v_ba1;
    INSERT INTO ipd.bed_assignment (admission_id, bed_id, assigned_at, reason)
    VALUES (v_a1.id, v_bed_pvt1, v_transfer, 'TRANSFER') RETURNING id INTO v_ba2;
    SELECT status INTO v_text FROM ipd.bed WHERE id = v_bed_gm1;
    ASSERT v_text = 'CLEANING', 'released bed not sent to CLEANING';
    RAISE NOTICE 'PASS  transfer to a private room; the ward bed moved to CLEANING';

    BEGIN
        -- A back-dated stay overlapping the open private-room assignment (bypasses the status check)
        INSERT INTO ipd.bed_assignment (admission_id, bed_id, assigned_at, released_at)
        VALUES (v_a2, v_bed_pvt1, now() - interval '12 hours', now() - interval '6 hours');
        RAISE EXCEPTION 'FAIL: overlapping occupancy accepted';
    EXCEPTION WHEN exclusion_violation THEN
        RAISE NOTICE 'PASS  exclusion constraint prevents double-booking';
    END;
    BEGIN
        UPDATE ipd.bed_assignment SET bed_id = v_bed_gm2 WHERE id = v_ba1;
        RAISE EXCEPTION 'FAIL: bed history rewritten';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  bed assignment history is immutable';
    END;
    BEGIN
        DELETE FROM ipd.bed_assignment WHERE id = v_ba1;
        RAISE EXCEPTION 'FAIL: bed assignment deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    SELECT count(*) INTO v_count FROM ipd.v_bed_board;
    ASSERT v_count = 50, format('bed board shows %s rows', v_count);

    ---------------------------------------------------------------- tariff
    SELECT amount INTO v_amount FROM billing.resolve_rate(v_plan, v_svc_bed, 'PRIVATE');
    ASSERT v_amount = 3000, format('private bed rate %s', v_amount);
    SELECT amount INTO v_amount FROM billing.resolve_rate(v_plan, v_svc_con, 'PRIVATE');
    ASSERT v_amount = 300, format('consultation fallback rate %s', v_amount);
    RAISE NOTICE 'PASS  tariff resolution (ward-class rate, ALL fallback)';
    BEGIN
        INSERT INTO billing.tariff_rate (tariff_plan_id, service_id, amount, valid_from)
        VALUES (v_plan, v_svc_con, 350, DATE '2026-06-01');
        RAISE EXCEPTION 'FAIL: overlapping tariff accepted';
    EXCEPTION WHEN exclusion_violation THEN
        RAISE NOTICE 'PASS  overlapping tariff validity rejected';
    END;

    ---------------------------------------------------------------- OPD bill
    INSERT INTO billing.bill (bill_type, patient_id, encounter_id, tariff_plan_id)
    VALUES ('OPD', v_p1.id, v_e1, v_plan) RETURNING * INTO v_bill;
    BEGIN
        UPDATE billing.bill SET status = 'FINAL' WHERE id = v_bill.id;
        RAISE EXCEPTION 'FAIL: empty bill finalised';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  empty bill cannot be finalised';
    END;

    INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price)
    VALUES (v_bill.id, v_svc_reg, 'OPD Registration', 1, 50),
           (v_bill.id, v_svc_con, 'Consultation - New Visit', 1, 300);
    INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price,
                                   discount_amount, discount_approved_by, gst_rate)
    VALUES (v_bill.id, v_svc_cbc, 'Complete Blood Count', 2, 100, 10, 'smoke-supervisor', 5);
    BEGIN
        INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price, discount_amount)
        VALUES (v_bill.id, v_svc_cbc, 'Unapproved discount', 1, 100, 20);
        RAISE EXCEPTION 'FAIL: unapproved discount accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  discounts need an approver';
    END;

    UPDATE billing.bill SET round_off = 0.50 WHERE id = v_bill.id;
    UPDATE billing.bill SET status = 'FINAL', finalized_by = 'smoke' WHERE id = v_bill.id;
    SELECT * INTO v_bill FROM billing.bill WHERE id = v_bill.id;
    -- 50 + 300 + (200 - 10) + 5% GST on 190 (9.50) = 549.50, +0.50 round-off
    ASSERT v_bill.gross_amount = 550 AND v_bill.discount_amount = 10 AND v_bill.tax_amount = 9.50
           AND v_bill.net_amount = 549.50 AND v_bill.payable_amount = 550,
        format('totals gross=%s disc=%s tax=%s net=%s payable=%s', v_bill.gross_amount,
               v_bill.discount_amount, v_bill.tax_amount, v_bill.net_amount, v_bill.payable_amount);
    ASSERT v_bill.bill_number ~ '^OPB/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'bill number ' || v_bill.bill_number;
    RAISE NOTICE 'PASS  bill % finalised, payable Rs %', v_bill.bill_number, v_bill.payable_amount;

    BEGIN
        INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price)
        VALUES (v_bill.id, v_svc_reg, 'Late charge', 1, 50);
        RAISE EXCEPTION 'FAIL: item added to a final bill';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  final bill items are locked';
    END;
    BEGIN
        UPDATE billing.bill SET remarks = 'edited' WHERE id = v_bill.id;
        RAISE EXCEPTION 'FAIL: final bill edited';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  final bill header is locked';
    END;
    BEGIN
        INSERT INTO billing.bill (bill_type, patient_id, encounter_id, tariff_plan_id, status)
        VALUES ('OPD', v_p2.id, v_e2, v_plan, 'FINAL');
        RAISE EXCEPTION 'FAIL: bill created directly as FINAL';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;

    ---------------------------------------------------------------- payments
    INSERT INTO billing.payment (patient_id, bill_id, payment_type, payment_mode, amount, received_by)
    VALUES (v_p1.id, v_bill.id, 'SETTLEMENT', 'CASH', 550, 'smoke') RETURNING * INTO v_pay;
    ASSERT v_pay.receipt_number ~ '^RCT/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'receipt ' || v_pay.receipt_number;
    SELECT balance_due INTO v_amount FROM billing.v_bill_balance WHERE bill_id = v_bill.id;
    ASSERT v_amount = 0, format('balance due %s', v_amount);
    RAISE NOTICE 'PASS  receipt % settles the bill (balance 0)', v_pay.receipt_number;

    BEGIN
        INSERT INTO billing.payment (patient_id, bill_id, payment_type, payment_mode, amount, received_by)
        VALUES (v_p1.id, v_bill.id, 'SETTLEMENT', 'UPI', 10, 'smoke');
        RAISE EXCEPTION 'FAIL: UPI payment without reference accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  non-cash payments need a reference';
    END;
    BEGIN
        UPDATE billing.payment SET amount = 500 WHERE id = v_pay.id;
        RAISE EXCEPTION 'FAIL: receipt amount edited';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM billing.payment WHERE id = v_pay.id;
        RAISE EXCEPTION 'FAIL: receipt deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  receipts are immutable (void only)';
    END;

    UPDATE billing.bill
    SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = 'smoke', cancellation_reason = 'smoke test'
    WHERE id = v_bill.id;
    RAISE NOTICE 'PASS  final bill can be cancelled with a reason';

    INSERT INTO billing.payment (patient_id, admission_id, payment_type, payment_mode, amount,
                                 reference_number, received_by)
    VALUES (v_p1.id, v_a1.id, 'ADVANCE', 'UPI', 5000, 'UPI-RRN-0001', 'smoke');
    SELECT advance_balance INTO v_amount FROM billing.v_unallocated_advance WHERE admission_id = v_a1.id;
    ASSERT v_amount = 5000, format('advance balance %s', v_amount);
    RAISE NOTICE 'PASS  IPD advance tracked as unallocated deposit';

    -- Discharge after releasing the bed
    UPDATE ipd.bed_assignment SET released_at = now(), released_by = 'smoke' WHERE id = v_ba2;
    UPDATE ipd.admission SET status = 'DISCHARGED', discharged_at = now() WHERE id = v_a1.id;
    RAISE NOTICE 'PASS  discharge after bed release';

    ---------------------------------------------------------------- clinical notes
    INSERT INTO clinical.clinical_note (encounter_id, note_type, content, author_id)
    VALUES (v_e1, 'HISTORY', 'Fever for 3 days', v_doctor) RETURNING id INTO v_note;
    UPDATE clinical.clinical_note SET content = 'Fever for 3 days with chills' WHERE id = v_note;
    UPDATE clinical.clinical_note SET signed_at = now() WHERE id = v_note;
    BEGIN
        UPDATE clinical.clinical_note SET content = 'tampered' WHERE id = v_note;
        RAISE EXCEPTION 'FAIL: signed note edited';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  signed notes are immutable';
    END;
    INSERT INTO clinical.clinical_note (encounter_id, note_type, content, author_id, amends_note_id)
    VALUES (v_e1, 'HISTORY', 'Addendum: chills since day 2', v_doctor, v_note);
    UPDATE clinical.clinical_note SET is_entered_in_error = true WHERE id = v_note;
    RAISE NOTICE 'PASS  amendments and entered-in-error allowed';

    ---------------------------------------------------------------- prescriptions
    INSERT INTO clinical.prescription (encounter_id, patient_id, prescribed_by)
    VALUES (v_e1, v_p1.id, v_doctor) RETURNING id INTO v_rx;
    INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_text, dose, route, frequency, duration_days)
    VALUES (v_rx, 1, 'Paracetamol 500 mg tablet', '1 tab', 'ORAL', 'TDS', 3);
    UPDATE clinical.prescription SET status = 'ISSUED', issued_at = now() WHERE id = v_rx;
    BEGIN
        INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_text)
        VALUES (v_rx, 2, 'Added later');
        RAISE EXCEPTION 'FAIL: line added to an issued prescription';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  issued prescriptions are locked';
    END;
    UPDATE clinical.prescription SET status = 'CANCELLED', cancelled_reason = 'smoke test' WHERE id = v_rx;

    ---------------------------------------------------------------- discharge summary
    BEGIN
        INSERT INTO clinical.clinical_note (encounter_id, note_type, content, author_id, sections)
        VALUES (v_e1, 'PROGRESS', 'Better today', v_doctor, '{"hospitalCourse": "Better"}');
        RAISE EXCEPTION 'FAIL: structured sections accepted on a progress note';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  structured sections belong to discharge summaries only';
    END;
    INSERT INTO clinical.clinical_note (encounter_id, note_type, content, author_id, sections)
    VALUES (v_e3, 'DISCHARGE_SUMMARY', 'Discharge summary', v_doctor,
            '{"finalDiagnoses": [{"description": "Community-acquired pneumonia", "icd10Code": "J18.9"}],
              "hospitalCourse": "Improved on IV antibiotics"}')
    RETURNING id INTO v_note;
    UPDATE clinical.clinical_note SET sections = sections || '{"followUp": "Review in 7 days"}' WHERE id = v_note;
    UPDATE clinical.clinical_note SET signed_at = now() WHERE id = v_note;
    BEGIN
        UPDATE clinical.clinical_note SET sections = '{"hospitalCourse": "Rewritten"}' WHERE id = v_note;
        RAISE EXCEPTION 'FAIL: signed discharge summary rewritten';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  a signed discharge summary, sections included, is immutable';
    END;

    ---------------------------------------------------------------- medication administration (MAR)
    INSERT INTO clinical.prescription (encounter_id, patient_id, prescribed_by)
    VALUES (v_e4, v_p2.id, v_doctor) RETURNING id INTO v_rx_ip;
    INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_text, dose, route, frequency, duration_days)
    VALUES (v_rx_ip, 1, 'Ceftriaxone 1 g injection', '1 g', 'IV', 'BD', 5) RETURNING id INTO v_item;
    BEGIN
        INSERT INTO clinical.medication_administration
            (prescription_item_id, encounter_id, patient_id, status, administered_at, administered_by, recorded_by)
        VALUES (v_item, v_e4, v_p2.id, 'GIVEN', now(), v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: dose charted against a draft prescription';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  doses are charted only against issued prescriptions';
    END;
    UPDATE clinical.prescription SET status = 'ISSUED', issued_at = now() WHERE id = v_rx_ip;
    INSERT INTO clinical.medication_administration
        (prescription_item_id, encounter_id, patient_id, status, administered_at, dose_given, route,
         administered_by, recorded_by)
    VALUES (v_item, v_e4, v_p2.id, 'GIVEN', now() - interval '1 hour', '1 g', 'IV', v_doctor, 'smoke')
    RETURNING id INTO v_mar;
    BEGIN
        INSERT INTO clinical.medication_administration
            (prescription_item_id, encounter_id, patient_id, status, administered_at, administered_by, recorded_by)
        VALUES (v_item, v_e4, v_p2.id, 'HELD', now(), v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: dose held without a reason';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  a dose not given needs a reason';
    END;
    BEGIN
        INSERT INTO clinical.medication_administration
            (prescription_item_id, encounter_id, patient_id, status, administered_at, administered_by, recorded_by)
        VALUES (v_item, v_e4, v_p2.id, 'GIVEN', now() + interval '1 day', v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: dose charted ahead of time';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  doses cannot be charted ahead of time';
    END;
    BEGIN
        UPDATE clinical.medication_administration SET dose_given = '2 g' WHERE id = v_mar;
        RAISE EXCEPTION 'FAIL: charted dose edited';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        UPDATE clinical.medication_administration SET is_entered_in_error = true WHERE id = v_mar;
        RAISE EXCEPTION 'FAIL: dose marked in error without a reason';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    UPDATE clinical.medication_administration
    SET is_entered_in_error = true, error_reason = 'Charted on the wrong line', marked_in_error_by = 'smoke'
    WHERE id = v_mar;
    BEGIN
        DELETE FROM clinical.medication_administration WHERE id = v_mar;
        RAISE EXCEPTION 'FAIL: charted dose deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    SELECT count(*) INTO v_count FROM audit.event_log
    WHERE entity_type = 'medication_administration' AND entity_id = v_mar::text AND patient_id = v_p2.id;
    ASSERT v_count = 2, format('expected 2 audit rows for the charted dose, found %s', v_count);
    RAISE NOTICE 'PASS  charted doses are immutable, corrected only as entered in error, and audited';

    INSERT INTO clinical.prescription (encounter_id, patient_id, prescribed_by, status, issued_at)
    VALUES (v_e1, v_p1.id, v_doctor, 'DRAFT', NULL) RETURNING id INTO v_tmp;
    INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_text) VALUES (v_tmp, 1, 'Paracetamol 500 mg')
    RETURNING id INTO v_item;
    UPDATE clinical.prescription SET status = 'ISSUED', issued_at = now() WHERE id = v_tmp;
    BEGIN
        INSERT INTO clinical.medication_administration
            (prescription_item_id, encounter_id, patient_id, status, administered_at, administered_by, recorded_by)
        VALUES (v_item, v_e1, v_p1.id, 'GIVEN', now(), v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: OPD prescription charted on the MAR';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO clinical.prescription (encounter_id, patient_id, prescribed_by) VALUES (v_e3, v_p1.id, v_doctor)
    RETURNING id INTO v_tmp;
    INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_text) VALUES (v_tmp, 1, 'Paracetamol 500 mg')
    RETURNING id INTO v_item;
    UPDATE clinical.prescription SET status = 'ISSUED', issued_at = now() WHERE id = v_tmp;
    BEGIN
        INSERT INTO clinical.medication_administration
            (prescription_item_id, encounter_id, patient_id, status, administered_at, administered_by, recorded_by)
        VALUES (v_item, v_e3, v_p1.id, 'GIVEN', now(), v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: dose charted after discharge';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  the MAR is for current inpatients only (not OPD, not after discharge)';
    END;

    ---------------------------------------------------------------- ward indents
    SELECT id INTO v_store FROM pharmacy.store WHERE code = 'DISPENSARY';
    SELECT id INTO v_drug FROM pharmacy.drug WHERE is_active ORDER BY brand_name LIMIT 1;
    SELECT id INTO v_ward_gm FROM ipd.ward WHERE code = 'GMW';
    SELECT id INTO v_ward_gf FROM ipd.ward WHERE code = 'GFW';
    SELECT b.id INTO v_bed_gf FROM ipd.bed AS b
    WHERE b.ward_id = v_ward_gf AND b.status = 'AVAILABLE' AND b.is_active ORDER BY b.bed_code LIMIT 1;
    ASSERT v_bed_gf IS NOT NULL, 'no available bed in the female ward';
    INSERT INTO ipd.bed_assignment (admission_id, bed_id) VALUES (v_a2, v_bed_gf);
    BEGIN
        INSERT INTO pharmacy.ward_indent (ward_id, bed_id, store_id, raised_by, created_by)
        VALUES (v_ward_gm, v_bed_gf, v_store, v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: indent for a bed in another ward';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  an indent''s bed is in its ward';
    END;
    INSERT INTO pharmacy.ward_indent (ward_id, bed_id, admission_id, store_id, priority, raised_by, created_by)
    VALUES (v_ward_gf, v_bed_gf, v_a2, v_store, 'URGENT', v_doctor, 'smoke') RETURNING * INTO v_indent;
    ASSERT v_indent.indent_number ~ '^IND/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'indent number ' || v_indent.indent_number;
    BEGIN
        UPDATE pharmacy.ward_indent SET status = 'SUBMITTED', submitted_at = now(), updated_by = 'smoke'
        WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: empty indent sent';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  an empty indent cannot be sent';
    END;
    INSERT INTO pharmacy.ward_indent_line (indent_id, line_no, item_type, drug_id, item_text, quantity_requested)
    VALUES (v_indent.id, 1, 'DRUG', v_drug, 'Formulary medicine', 20),
           (v_indent.id, 2, 'CONSUMABLE', NULL, 'IV cannula 20G', 4);
    BEGIN
        INSERT INTO pharmacy.ward_indent_line (indent_id, line_no, item_type, item_text, quantity_requested)
        VALUES (v_indent.id, 3, 'DRUG', 'Unlisted medicine', 1);
        RAISE EXCEPTION 'FAIL: medicine line without a formulary item';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    BEGIN
        UPDATE pharmacy.ward_indent SET status = 'ISSUED', issued_at = now(), issued_by = v_doctor WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: draft indent issued';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  an indent is sent before it is issued';
    END;
    UPDATE pharmacy.ward_indent SET status = 'SUBMITTED', submitted_at = now(), updated_by = 'smoke'
    WHERE id = v_indent.id;
    BEGIN
        UPDATE pharmacy.ward_indent_line SET quantity_requested = 30 WHERE indent_id = v_indent.id AND line_no = 1;
        RAISE EXCEPTION 'FAIL: sent indent line changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        UPDATE pharmacy.ward_indent SET priority = 'STAT' WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: sent indent header changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  a sent indent is locked (only the quantities issued are recorded)';
    END;
    BEGIN
        UPDATE pharmacy.ward_indent SET status = 'ISSUED', issued_at = now(), issued_by = v_doctor WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: indent issued without quantities';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        UPDATE pharmacy.ward_indent_line SET quantity_issued = 10 WHERE indent_id = v_indent.id AND line_no = 2;
        RAISE EXCEPTION 'FAIL: more issued than requested';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    UPDATE pharmacy.ward_indent_line SET quantity_issued = quantity_requested WHERE indent_id = v_indent.id;
    UPDATE pharmacy.ward_indent SET status = 'ISSUED', issued_at = now(), issued_by = v_doctor, updated_by = 'smoke'
    WHERE id = v_indent.id;
    BEGIN
        UPDATE pharmacy.ward_indent SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = 'late'
        WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: issued indent cancelled';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM pharmacy.ward_indent WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: indent deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    SELECT count(*) INTO v_count FROM audit.event_log
    WHERE entity_type = 'ward_indent' AND entity_id = v_indent.indent_number AND patient_id = v_p2.id;
    ASSERT v_count = 3, format('expected 3 audit rows for the indent (raised, sent, issued), found %s', v_count);
    RAISE NOTICE 'PASS  indent % issued; issued indents are final and every step is audited', v_indent.indent_number;

    INSERT INTO pharmacy.ward_indent (ward_id, store_id, raised_by, created_by)
    VALUES (v_ward_gf, v_store, v_doctor, 'smoke') RETURNING * INTO v_indent;
    BEGIN
        UPDATE pharmacy.ward_indent SET status = 'CANCELLED', cancelled_at = now() WHERE id = v_indent.id;
        RAISE EXCEPTION 'FAIL: indent cancelled without a reason';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    UPDATE pharmacy.ward_indent SET status = 'CANCELLED', cancelled_at = now(), cancel_reason = 'Raised twice'
    WHERE id = v_indent.id;
    RAISE NOTICE 'PASS  a cancelled indent records why';

    ---------------------------------------------------------------- packages, policies and claims
    SELECT pk.service_id INTO v_pkg FROM billing.package AS pk JOIN billing.service AS s ON s.id = pk.service_id
    WHERE s.code = 'PKG-NVD';
    ASSERT v_pkg IS NOT NULL, 'seeded package PKG-NVD missing';
    SELECT count(*) INTO v_count FROM billing.tariff_rate AS r JOIN billing.tariff_plan AS tp ON tp.id = r.tariff_plan_id
    WHERE r.service_id = v_pkg AND tp.code IN ('GENERAL', 'CGHS', 'PMJAY');
    ASSERT v_count = 3, format('package priced under %s of 3 plans', v_count);
    SELECT count(*) INTO v_count FROM billing.tariff_rate AS r JOIN billing.tariff_plan AS tp ON tp.id = r.tariff_plan_id
    WHERE tp.code = 'GENERAL' AND NOT EXISTS (
        SELECT 1 FROM billing.tariff_rate AS x JOIN billing.tariff_plan AS xp ON xp.id = x.tariff_plan_id
        WHERE xp.code IN ('CGHS', 'PMJAY') AND x.service_id = r.service_id AND x.bed_category = r.bed_category
        GROUP BY x.service_id HAVING count(*) = 2);
    ASSERT v_count = 0, format('%s general rates have no CGHS / PM-JAY rate', v_count);
    RAISE NOTICE 'PASS  CGHS and PM-JAY plans price every service, packages included';

    BEGIN
        INSERT INTO billing.package (service_id, validity_days, inclusions) VALUES (v_svc_cbc, 1, 'smoke');
        RAISE EXCEPTION 'FAIL: a lab test made into a package';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO billing.package_service (package_id, service_id) VALUES (v_pkg, v_pkg);
        RAISE EXCEPTION 'FAIL: a package included in a package';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  a package is a PACKAGE service and cannot include another package';
    END;

    -- An IPD bill with the package applied: lines it covers are free
    INSERT INTO billing.bill (bill_type, patient_id, encounter_id, admission_id, tariff_plan_id, status)
    VALUES ('IPD', v_p1.id, v_e3, v_a1.id, v_plan, 'INTERIM') RETURNING * INTO v_bill;
    INSERT INTO billing.bill_package (bill_id, package_id, starts_on, ends_on, applied_by)
    VALUES (v_bill.id, v_pkg, core.ist_today() - 2, core.ist_today(), 'smoke') RETURNING id INTO v_bp;
    INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price, source_type, source_id)
    VALUES (v_bill.id, v_pkg, 'Normal Delivery Package', 1, 18000, 'PACKAGE', v_bp);
    INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price, covered_by)
    VALUES (v_bill.id, v_svc_bed, 'Bed charges (in the package)', 2, 0, v_bp);
    BEGIN
        INSERT INTO billing.bill_item (bill_id, service_id, description, quantity, unit_price, covered_by)
        VALUES (v_bill.id, v_svc_cbc, 'Complete Blood Count (in the package)', 1, 300, v_bp);
        RAISE EXCEPTION 'FAIL: a line in a package was charged';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  lines included in a package are free';
    END;
    BEGIN
        INSERT INTO billing.bill (bill_type, patient_id, encounter_id, tariff_plan_id)
        VALUES ('OPD', v_p2.id, v_e2, v_plan) RETURNING id INTO v_tmp;
        INSERT INTO billing.bill_package (bill_id, package_id, starts_on, ends_on, applied_by)
        VALUES (v_tmp, v_pkg, core.ist_today(), core.ist_today(), 'smoke');
        RAISE EXCEPTION 'FAIL: a package applied to an OPD slip';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  packages apply to in-patient bills';
    END;
    UPDATE billing.bill SET status = 'FINAL', finalized_by = 'smoke' WHERE id = v_bill.id;
    SELECT * INTO v_bill FROM billing.bill WHERE id = v_bill.id;
    ASSERT v_bill.payable_amount = 18000 AND v_bill.bill_number ~ '^IPB/[0-9]{2}-[0-9]{2}/[0-9]{6}$',
        format('package bill %s payable %s', v_bill.bill_number, v_bill.payable_amount);
    BEGIN
        DELETE FROM billing.bill_package WHERE id = v_bp;
        RAISE EXCEPTION 'FAIL: package removed from a final bill';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  bill % (Rs % package) is final: its packages are locked', v_bill.bill_number, v_bill.payable_amount;
    END;

    -- Scheme cards: never an Aadhaar number
    SELECT id INTO v_payer FROM billing.payer WHERE code = 'PMJAY';
    BEGIN
        INSERT INTO billing.patient_policy (patient_id, payer_id, policy_number, created_by)
        VALUES (v_p1.id, v_payer, '123456789012', 'smoke');
        RAISE EXCEPTION 'FAIL: a 12-digit (Aadhaar-like) number stored as a card number';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  a beneficiary card number is never an Aadhaar number';
    END;
    INSERT INTO billing.patient_policy (patient_id, payer_id, policy_number, member_id, valid_from, valid_to, created_by)
    VALUES (v_p1.id, v_payer, 'PMJ-SMOKE-01', 'M1', core.ist_today() - 365, core.ist_today() + 365, 'smoke')
    RETURNING id INTO v_policy;
    INSERT INTO billing.patient_policy (patient_id, payer_id, policy_number, relation, holder_name, created_by)
    VALUES (v_p2.id, v_payer, 'PMJ-SMOKE-02', 'SPOUSE', 'Smoke Holder', 'smoke') RETURNING id INTO v_policy2;

    -- Claims: the patient's own policy, a strict lifecycle, settled by the payer's receipt
    BEGIN
        INSERT INTO billing.claim (policy_id, patient_id, admission_id, created_by)
        VALUES (v_policy2, v_p1.id, v_a1.id, 'smoke');
        RAISE EXCEPTION 'FAIL: claim on another patient''s card';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  a claim uses the patient''s own policy';
    END;
    INSERT INTO billing.claim (policy_id, patient_id, admission_id, preauth_number, preauth_amount, created_by)
    VALUES (v_policy, v_p1.id, v_a1.id, 'PA-SMOKE-1', 15000, 'smoke') RETURNING * INTO v_claim;
    ASSERT v_claim.claim_number ~ '^CLM/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'claim number ' || v_claim.claim_number;
    BEGIN
        UPDATE billing.claim SET status = 'APPROVED', claimed_amount = 1, approved_amount = 1, decided_at = now(),
               bill_id = v_bill.id, submitted_at = now()
        WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: claim approved before it was submitted';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  claim % is submitted before the payer decides', v_claim.claim_number;
    END;
    BEGIN
        UPDATE billing.claim SET status = 'SUBMITTED', bill_id = v_bill.id, claimed_amount = 99999, submitted_at = now()
        WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: claim for more than the bill';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  a claim is at most the final bill';
    END;
    UPDATE billing.claim SET status = 'SUBMITTED', bill_id = v_bill.id, claimed_amount = 18000, submitted_at = now(),
           updated_by = 'smoke-billing'
    WHERE id = v_claim.id;
    BEGIN
        UPDATE billing.claim SET claimed_amount = 17000 WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: submitted claim changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  a submitted claim is locked';
    END;
    BEGIN
        UPDATE billing.claim SET status = 'PARTIAL', approved_amount = 18000, decided_at = now() WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: partial approval of the full amount';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    BEGIN
        UPDATE billing.claim SET status = 'REJECTED', approved_amount = 0, decided_at = now() WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: rejection without a reason';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  a decision is consistent with its amounts (partial below the claim, rejection explained)';
    END;
    UPDATE billing.claim SET status = 'PARTIAL', approved_amount = 15000, decided_at = now(), payer_reference = 'TID-SMOKE',
           updated_by = 'smoke-billing'
    WHERE id = v_claim.id;

    INSERT INTO billing.payment (patient_id, bill_id, payment_type, payment_mode, amount, received_by)
    VALUES (v_p1.id, v_bill.id, 'SETTLEMENT', 'CASH', 3000, 'smoke') RETURNING * INTO v_pay;
    BEGIN
        UPDATE billing.claim SET status = 'SETTLED', settled_amount = 3000, settled_at = now(),
               settlement_reference = 'UTR-SMOKE', payment_id = v_pay.id
        WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: claim settled by the patient''s cash';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO billing.payment (patient_id, bill_id, payment_type, payment_mode, amount, reference_number, received_by)
    VALUES (v_p1.id, v_bill.id, 'SETTLEMENT', 'GOVT_SCHEME', 15000, 'UTR-SMOKE', 'smoke') RETURNING * INTO v_pay;
    UPDATE billing.claim SET status = 'SETTLED', settled_amount = 15000, settled_at = now(),
           settlement_reference = 'UTR-SMOKE', payment_id = v_pay.id, updated_by = 'smoke-billing'
    WHERE id = v_claim.id;
    SELECT balance_due INTO v_amount FROM billing.v_bill_balance WHERE bill_id = v_bill.id;
    ASSERT v_amount = 0, format('balance after patient share and settlement %s', v_amount);
    RAISE NOTICE 'PASS  settled by the scheme''s receipt %; patient share and scheme share clear the bill', v_pay.receipt_number;

    BEGIN
        UPDATE billing.claim SET remarks = 'reopened' WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: settled claim changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM billing.claim WHERE id = v_claim.id;
        RAISE EXCEPTION 'FAIL: claim deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  a settled claim is closed and claims are never deleted';
    END;
    BEGIN
        INSERT INTO billing.claim (policy_id, patient_id, admission_id, created_by)
        VALUES (v_policy, v_p1.id, v_a1.id, 'smoke');
        RAISE EXCEPTION 'FAIL: second live claim on the same stay and card';
    EXCEPTION WHEN unique_violation THEN
        RAISE NOTICE 'PASS  one live claim per stay and card';
    END;
    SELECT count(*) INTO v_count FROM audit.event_log
    WHERE entity_type = 'claim' AND entity_id = v_claim.claim_number AND patient_id = v_p1.id;
    ASSERT v_count = 4, format('claim audited %s times (expected create, submit, decide, settle)', v_count);
    SELECT count(*) INTO v_count FROM audit.event_log
    WHERE entity_type = 'patient_policy' AND patient_id IN (v_p1.id, v_p2.id) AND details->>'payer' = 'PMJAY';
    ASSERT v_count = 2, format('policies audited %s times', v_count);
    RAISE NOTICE 'PASS  claims and policies are audited by trigger';

    ---------------------------------------------------------------- CDSS alerts
    BEGIN
        INSERT INTO clinical.cdss_alert (encounter_id, alert_type, severity, message, rule_code, kb_version,
                                         resolution, resolved_by, resolved_at)
        VALUES (v_e1, 'DRUG_DRUG', 'MAJOR', 'Smoke test', 'DDI-SMOKE', 'test', 'OVERRIDDEN', 'smoke', now());
        RAISE EXCEPTION 'FAIL: CDSS alert overridden without a reason';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  overriding a CDSS alert needs a recorded reason';
    END;

    ---------------------------------------------------------------- lab parameters
    BEGIN
        INSERT INTO clinical.lab_analyte (service_id, code, name, ref_low, ref_high, critical_high)
        SELECT id, 'SMOKE', 'Smoke test', 3.5, 5.1, 4.0 FROM billing.service WHERE code = 'LAB-RFT';
        RAISE EXCEPTION 'FAIL: critical limit inside the reference interval';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  a critical limit lies outside the reference interval';
    END;
    IF NOT EXISTS (SELECT 1 FROM clinical.lab_analyte a JOIN billing.service s ON s.id = a.service_id
                   WHERE s.code = 'LAB-RFT' AND a.code = 'CREAT' AND a.unit = 'mg/dL') THEN
        RAISE EXCEPTION 'FAIL: the renal function test has no CREAT (mg/dL) parameter for the renal guard';
    END IF;
    RAISE NOTICE 'PASS  the renal function test reports CREAT in mg/dL (read by the CDSS renal guard)';

    ---------------------------------------------------------------- structured lab values
    INSERT INTO clinical.service_order (encounter_id, patient_id, service_id, order_type, status, ordered_by, sample_collected_at)
    SELECT v_e1, v_p1.id, id, 'LABORATORY', 'SAMPLE_COLLECTED', v_doctor, now() FROM billing.service WHERE code = 'LAB-RFT'
    RETURNING id INTO v_lab_ord;
    INSERT INTO clinical.service_order (encounter_id, patient_id, service_id, order_type, status, ordered_by)
    SELECT v_e1, v_p1.id, id, 'RADIOLOGY', 'ORDERED', v_doctor FROM billing.service WHERE code = 'RAD-XCH'
    RETURNING id INTO v_xr_ord;
    INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, analyte_id, code, name, value_numeric, unit,
                                          ref_low, ref_high, reference_range, flag, flag_source, observed_at, reported_by)
    SELECT v_lab_ord, v_p1.id, 1, a.id, a.code, a.name, 2.4, a.unit, a.ref_low, a.ref_high, a.ref_low || '-' || a.ref_high, 'H', 'RANGE', now(), v_doctor
    FROM clinical.lab_analyte a JOIN billing.service s ON s.id = a.service_id WHERE s.code = 'LAB-RFT' AND a.code = 'CREAT'
    RETURNING id INTO v_tmp;
    BEGIN
        INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, code, name, unit, observed_at, reported_by)
        VALUES (v_lab_ord, v_p1.id, 2, 'UREA', 'Blood urea', 'mg/dL', now(), v_doctor);
        RAISE EXCEPTION 'FAIL: lab observation without a value';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, code, name, value_numeric, flag, observed_at, reported_by)
        VALUES (v_lab_ord, v_p1.id, 2, 'UREA', 'Blood urea', 68, 'H', now(), v_doctor);
        RAISE EXCEPTION 'FAIL: lab flag without its source';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  a lab observation carries a value, and a flag says where it came from';
    END;
    BEGIN
        INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, code, name, value_numeric, observed_at, reported_by)
        VALUES (v_xr_ord, v_p1.id, 1, 'CREAT', 'Creatinine', 1, now(), v_doctor);
        RAISE EXCEPTION 'FAIL: lab value on a radiology order';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, code, name, value_numeric, observed_at, reported_by)
        VALUES (v_lab_ord, v_p2.id, 2, 'UREA', 'Blood urea', 30, now(), v_doctor);
        RAISE EXCEPTION 'FAIL: lab value filed under another patient';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, analyte_id, code, name, value_numeric, observed_at, reported_by)
        SELECT v_lab_ord, v_p1.id, 2, a.id, a.code, a.name, 12, now(), v_doctor
        FROM clinical.lab_analyte a JOIN billing.service s ON s.id = a.service_id WHERE s.code = 'LAB-CBC' LIMIT 1;
        RAISE EXCEPTION 'FAIL: a parameter of another test accepted';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  lab values belong to a lab order, its patient and its test''s parameters';
    END;
    UPDATE clinical.service_order SET status = 'REPORTED', completed_at = now() WHERE id = v_lab_ord;
    BEGIN
        UPDATE clinical.lab_observation SET value_numeric = 1.1 WHERE id = v_tmp;
        RAISE EXCEPTION 'FAIL: reported lab value changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM clinical.lab_observation WHERE id = v_tmp;
        RAISE EXCEPTION 'FAIL: reported lab value deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.lab_observation (service_order_id, patient_id, seq, code, name, value_numeric, observed_at, reported_by)
        VALUES (v_lab_ord, v_p1.id, 3, 'EXTRA', 'Added later', 5, now(), v_doctor);
        RAISE EXCEPTION 'FAIL: value added to a reported order';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  reported lab values are final: no change, removal or late addition';
    END;

    ---------------------------------------------------------------- reference-range sign-off
    SELECT count(*) INTO v_count FROM audit.event_log WHERE entity_type = 'lab_range_signoff';
    INSERT INTO clinical.lab_range_signoff (fingerprint, parameters, signatory_name, signatory_designation, authority_reference, recorded_by)
    VALUES ('00000000000000000000000000000000', 0, 'Dr Smoke', 'Laboratory Director', 'SOP-SMOKE', 'smoke')
    RETURNING id INTO v_tmp;
    SELECT fingerprint INTO v_fp FROM clinical.lab_range_signoff WHERE id = v_tmp;
    ASSERT v_fp = clinical.lab_range_fingerprint(), 'sign-off not stamped with the current ranges';
    ASSERT (SELECT parameters FROM clinical.lab_range_signoff WHERE id = v_tmp)
           = (SELECT count(*) FROM clinical.lab_analyte WHERE is_active), 'sign-off parameter count not stamped';
    ASSERT (SELECT count(*) FROM audit.event_log WHERE entity_type = 'lab_range_signoff') = v_count + 1, 'sign-off not audited';
    RAISE NOTICE 'PASS  a reference-range sign-off is stamped by the database with the ranges it covers, and audited';
    UPDATE clinical.lab_analyte SET critical_high = critical_high + 0.1
    WHERE code = 'POTASSIUM' AND service_id = (SELECT id FROM billing.service WHERE code = 'LAB-RFT');
    ASSERT clinical.lab_range_fingerprint() <> v_fp, 'a changed critical limit kept the old fingerprint';
    RAISE NOTICE 'PASS  changing a range or critical limit invalidates the sign-off';
    BEGIN
        UPDATE clinical.lab_range_signoff SET signatory_name = 'Someone else' WHERE id = v_tmp;
        RAISE EXCEPTION 'FAIL: sign-off changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM clinical.lab_range_signoff WHERE id = v_tmp;
        RAISE EXCEPTION 'FAIL: sign-off deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.lab_range_signoff (fingerprint, parameters, signatory_name, signatory_designation, authority_reference, recorded_by)
        VALUES ('00000000000000000000000000000000', 0, ' ', 'Laboratory Director', 'SOP-SMOKE', 'smoke');
        RAISE EXCEPTION 'FAIL: sign-off without a signatory';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  sign-offs name their signatory and cannot be changed or removed';
    END;

    ---------------------------------------------------------------- immunizations
    BEGIN
        INSERT INTO clinical.immunization (encounter_id, patient_id, vaccine_code, dose_number, administered_at,
                                           lot_number, expiry_date, recorded_by)
        VALUES (v_e1, v_p1.id, 'TD', 1, now(), 'LOT1', current_date - 1, 'smoke');
        RAISE EXCEPTION 'FAIL: expired vaccine accepted';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.immunization (encounter_id, patient_id, vaccine_code, dose_number, administered_at, recorded_by)
        VALUES (v_e1, v_p1.id, 'TD', 1, now(), 'smoke');
        RAISE EXCEPTION 'FAIL: dose given here without batch and expiry accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  vaccinations given here need an in-date, traceable vial';
    END;
    INSERT INTO clinical.immunization (encounter_id, patient_id, vaccine_code, dose_number, administered_at,
                                       lot_number, expiry_date, recorded_by)
    VALUES (v_e1, v_p1.id, 'TD', 1, now(), 'LOT1', current_date + 180, 'smoke') RETURNING id INTO v_tmp;
    BEGIN
        INSERT INTO clinical.immunization (encounter_id, patient_id, vaccine_code, dose_number, administered_at,
                                           lot_number, expiry_date, recorded_by)
        VALUES (v_e1, v_p1.id, 'TD', 1, now(), 'LOT2', current_date + 180, 'smoke');
        RAISE EXCEPTION 'FAIL: same dose recorded twice';
    EXCEPTION WHEN unique_violation THEN
        NULL;
    END;
    BEGIN
        UPDATE clinical.immunization SET lot_number = 'LOT9' WHERE id = v_tmp;
        RAISE EXCEPTION 'FAIL: immunization edited';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    UPDATE clinical.immunization SET is_entered_in_error = true, entered_in_error_reason = 'smoke' WHERE id = v_tmp;
    INSERT INTO clinical.immunization (encounter_id, patient_id, vaccine_code, dose_number, administered_at,
                                       lot_number, expiry_date, recorded_by)
    VALUES (v_e1, v_p1.id, 'TD', 1, now(), 'LOT2', current_date + 180, 'smoke');
    RAISE NOTICE 'PASS  one record per dose; rows are immutable except marking entered in error';

    ---------------------------------------------------------------- ABDM
    INSERT INTO abdm.care_context (patient_id, encounter_id, reference_number, display, hi_types)
    VALUES (v_p1.id, v_e1, v_e1::text, 'OPD Consultation - General Medicine',
            ARRAY['OPConsultation', 'Prescription']::varchar[]);
    BEGIN
        INSERT INTO abdm.care_context (patient_id, encounter_id, reference_number, display, hi_types)
        VALUES (v_p2.id, v_e2, v_e2::text, 'Bad', ARRAY['XRayImages']::varchar[]);
        RAISE EXCEPTION 'FAIL: unknown HI type accepted';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  care contexts restricted to ABDM HI types';
    END;
    INSERT INTO abdm.gateway_message (request_id, direction, api_path, outcome)
    VALUES ('7b1e1d1c-0000-4000-8000-000000000001', 'INBOUND', '/v0.5/consents/hip/notify', 'RECEIVED');
    BEGIN
        INSERT INTO abdm.gateway_message (request_id, direction, api_path, outcome)
        VALUES ('7b1e1d1c-0000-4000-8000-000000000001', 'INBOUND', '/v0.5/consents/hip/notify', 'RECEIVED');
        RAISE EXCEPTION 'FAIL: duplicate gateway callback accepted';
    EXCEPTION WHEN unique_violation THEN
        RAISE NOTICE 'PASS  gateway callbacks are idempotent';
    END;
    BEGIN
        UPDATE abdm.care_context SET link_status = 'LINKED' WHERE encounter_id = v_e1;
        RAISE EXCEPTION 'FAIL: care context linked without ABHA address and time';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  a linked care context records the ABHA address and time';
    END;
    INSERT INTO abdm.patient_share (gateway_request_id, share_date, context, token_number, abha_address, name,
                                    gender, expires_at)
    VALUES (gen_random_uuid(), core.ist_today(), 'SMOKE', 1, 'smoke.test@sbx', 'Smoke Test', 'M', now() + interval '30 minutes');
    BEGIN
        INSERT INTO abdm.patient_share (gateway_request_id, share_date, context, token_number, abha_address, name,
                                        gender, expires_at)
        VALUES (gen_random_uuid(), core.ist_today(), 'SMOKE', 1, 'other.test@sbx', 'Other', 'F', now() + interval '30 minutes');
        RAISE EXCEPTION 'FAIL: duplicate Scan & Share token accepted';
    EXCEPTION WHEN unique_violation THEN
        NULL;
    END;
    BEGIN
        UPDATE abdm.patient_share SET status = 'REGISTERED' WHERE context = 'SMOKE';
        RAISE EXCEPTION 'FAIL: Scan & Share entry registered without a patient';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  Scan & Share tokens are unique per counter and day; registration names the patient';
    END;
    BEGIN
        INSERT INTO abdm.discovery_request (transaction_id, gateway_request_id, abha_address, outcome, expires_at)
        VALUES (gen_random_uuid(), gen_random_uuid(), 'smoke.test@sbx', 'MATCHED', now() + interval '30 minutes');
        RAISE EXCEPTION 'FAIL: discovery MATCHED without a patient';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO abdm.discovery_request (transaction_id, gateway_request_id, abha_address, patient_id, outcome, expires_at)
    VALUES ('7b1e1d1c-0000-4000-8000-0000000000d1', gen_random_uuid(), 'smoke.test@sbx', v_p1.id, 'MATCHED',
            now() + interval '30 minutes');
    BEGIN
        INSERT INTO abdm.link_session (link_reference, transaction_id, gateway_request_id, abha_address, patient_id,
                                       care_context_ids, otp_salt, otp_hash, expires_at)
        VALUES ('smoke-link', '7b1e1d1c-0000-4000-8000-0000000000d1', gen_random_uuid(), 'smoke.test@sbx', v_p1.id,
                ARRAY[gen_random_uuid()], repeat('a', 32), '123456', now() + interval '10 minutes');
        RAISE EXCEPTION 'FAIL: link session stored something other than an OTP hash';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  discoveries name the matched patient; link sessions store only an OTP hash';
    END;
    BEGIN
        INSERT INTO abdm.abha_enrolment (id, abha_number, outcome, consent_version, performed_by)
        VALUES (gen_random_uuid(), '91111122223333', 'FAILED', '1.4', 'smoke');
        RAISE EXCEPTION 'FAIL: failed ABHA enrolment recorded an ABHA number';
    EXCEPTION WHEN check_violation THEN
        RAISE NOTICE 'PASS  ABHA enrolments record an ABHA (and its verification) only when one was created';
    END;

    ---------------------------------------------------------------- pharmacy: expiry, adjustments, returns
    INSERT INTO pharmacy.batch (drug_id, batch_number, expiry_date, mrp, purchase_rate)
    VALUES (v_drug, 'SMK-EXP', core.ist_today() - 1, 10, 5) RETURNING id INTO v_exp;
    INSERT INTO pharmacy.batch (drug_id, batch_number, expiry_date, mrp, purchase_rate)
    VALUES (v_drug, 'SMK-OK', core.ist_today() + 400, 10, 5) RETURNING id INTO v_okb;
    INSERT INTO pharmacy.stock (store_id, batch_id, quantity) VALUES (v_store, v_exp, 10), (v_store, v_okb, 50);
    BEGIN
        INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, staff_id)
        VALUES (v_store, v_exp, -1, 'DISPENSE', v_doctor);
        RAISE EXCEPTION 'FAIL: expired batch dispensed';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reference_id, staff_id)
        VALUES (v_store, v_exp, -1, 'WARD_ISSUE', v_indent.id, v_doctor);
        RAISE EXCEPTION 'FAIL: expired batch issued to a ward';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reason, staff_id)
        VALUES (v_store, v_exp, 2, 'ADJUSTMENT', 'Count found more', v_doctor);
        RAISE EXCEPTION 'FAIL: expired stock counted back in';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO pharmacy.dispense_line (dispense_id, drug_id, batch_id, quantity, mrp, gst_rate)
        VALUES (gen_random_uuid(), v_drug, v_exp, 1, 10, 12);
        RAISE EXCEPTION 'FAIL: expired batch on a dispense line';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reason, staff_id)
    VALUES (v_store, v_exp, -4, 'SUPPLIER_RETURN', 'Expired: returned to distributor', v_doctor),
           (v_store, v_exp, -6, 'WRITE_OFF', 'Expired', v_doctor);
    RAISE NOTICE 'PASS  expired stock is never dispensed, issued or counted in; it is written off or returned (SYN04)';
    BEGIN
        INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, staff_id)
        VALUES (v_store, v_okb, -2, 'ADJUSTMENT', v_doctor);
        RAISE EXCEPTION 'FAIL: stock adjustment without a reason';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reason, staff_id)
    VALUES (v_store, v_okb, -2, 'ADJUSTMENT', 'Physical count', v_doctor),
           (v_store, v_okb, 1, 'ADJUSTMENT', 'Physical count', v_doctor);
    RAISE NOTICE 'PASS  stock count adjustments go either way and need a reason';
    INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reference_id, staff_id)
    VALUES (v_store, v_okb, -5, 'WARD_ISSUE', v_indent.id, v_doctor);
    INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reference_id, staff_id)
    VALUES (v_store, v_okb, 3, 'RETURN', v_indent.id, v_doctor);
    BEGIN
        INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, reference_id, staff_id)
        VALUES (v_store, v_okb, 3, 'RETURN', v_indent.id, v_doctor);
        RAISE EXCEPTION 'FAIL: ward returned more than it was issued';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO pharmacy.stock_movement (store_id, batch_id, quantity, kind, staff_id)
        VALUES (v_store, v_okb, 1, 'RETURN', v_doctor);
        RAISE EXCEPTION 'FAIL: return to stock without its indent';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  a ward returns at most what its indent issued, batch by batch';
    END;

    ---------------------------------------------------------------- operation theatre
    INSERT INTO core.staff (employee_code, full_name, staff_role) VALUES ('SMOKE-N1', 'Nurse Smoke', 'NURSE')
    RETURNING id INTO v_nurse;
    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id)
    VALUES (v_p1.id, 'IPD', v_gmed, v_doctor) RETURNING id INTO v_e6;
    INSERT INTO ipd.admission (encounter_id, patient_id, department_id, admitting_doctor_id, admission_type, tariff_plan_id)
    VALUES (v_e6, v_p1.id, v_gmed, v_doctor, 'ELECTIVE', v_plan) RETURNING * INTO v_a3;
    SELECT id INTO v_ot1 FROM ot.theatre WHERE code = 'OT-1';
    SELECT id INTO v_ot2 FROM ot.theatre WHERE code = 'OT-2';
    ASSERT (SELECT count(*) FROM ot.theatre WHERE is_active) = 2, 'expected two OT suites';
    BEGIN
        INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, surgeon_id,
                                scheduled_start, scheduled_end, created_by)
        VALUES (v_ot1, v_a1.id, v_p1.id, v_e3, 'Hernia repair', v_doctor, now() + interval '30 days',
                now() + interval '30 days 2 hours', 'smoke');
        RAISE EXCEPTION 'FAIL: surgery booked on a discharged admission';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  surgery is booked only on a current admission';
    END;
    INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, laterality, surgeon_id,
                            planned_anaesthesia, scheduled_start, scheduled_end, created_by)
    VALUES (v_ot1, v_a3.id, v_p1.id, v_e6, 'Inguinal hernioplasty', 'RIGHT', v_doctor, 'SPINAL',
            date_trunc('hour', now()) + interval '30 days', date_trunc('hour', now()) + interval '30 days 2 hours', 'smoke')
    RETURNING * INTO v_book;
    ASSERT v_book.booking_number ~ '^OTB/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'booking number ' || v_book.booking_number;
    BEGIN
        INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, surgeon_id,
                                scheduled_start, scheduled_end, created_by)
        VALUES (v_ot1, v_a3.id, v_p1.id, v_e6, 'Overlapping case', v_nurse, v_book.scheduled_start + interval '1 hour',
                v_book.scheduled_end + interval '1 hour', 'smoke');
        RAISE EXCEPTION 'FAIL: overlapping theatre slot accepted';
    EXCEPTION WHEN SQLSTATE 'SYN03' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, surgeon_id,
                                scheduled_start, scheduled_end, created_by)
        SELECT v_ot2, v_a2, a.patient_id, a.encounter_id, 'Same surgeon elsewhere', v_doctor,
               v_book.scheduled_start + interval '30 minutes', v_book.scheduled_end, 'smoke'
        FROM ipd.admission a WHERE a.id = v_a2;
        RAISE EXCEPTION 'FAIL: surgeon double-booked in another theatre';
    EXCEPTION WHEN SQLSTATE 'SYN03' THEN
        RAISE NOTICE 'PASS  overlapping slots are refused per theatre, surgeon and patient (SYN03)';
    END;
    BEGIN
        UPDATE ot.booking SET status = 'IN_PROGRESS', wheels_in_at = now(), updated_by = 'smoke' WHERE id = v_book.id;
        RAISE EXCEPTION 'FAIL: surgery started without PAC';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO ot.pac (booking_id, patient_id, assessed_by, asa_class, allergies_reviewed, investigations_reviewed,
                            consent_obtained, planned_anaesthesia, outcome, valid_until)
        VALUES (v_book.id, v_p1.id, v_nurse, 2, true, true, true, 'SPINAL', 'FIT', core.ist_today() + 7);
        RAISE EXCEPTION 'FAIL: PAC recorded by a nurse';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO ot.pac (booking_id, patient_id, assessed_by, asa_class, allergies_reviewed, investigations_reviewed,
                            consent_obtained, planned_anaesthesia, outcome, valid_until)
        VALUES (v_book.id, v_p1.id, v_doctor, 2, true, true, false, 'SPINAL', 'FIT', core.ist_today() + 7);
        RAISE EXCEPTION 'FAIL: clearance without consent';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO ot.pac (booking_id, patient_id, assessed_by, assessed_at, asa_class, allergies_reviewed,
                        investigations_reviewed, consent_obtained, planned_anaesthesia, outcome, valid_until)
    VALUES (v_book.id, v_p1.id, v_doctor, now() - interval '2 hours', 2, true, true, true, 'SPINAL', 'FIT', core.ist_today() + 7);
    INSERT INTO ot.pac (booking_id, patient_id, assessed_by, assessed_at, asa_class, allergies_reviewed,
                        investigations_reviewed, consent_obtained, planned_anaesthesia, outcome, risk_note, valid_until)
    VALUES (v_book.id, v_p1.id, v_doctor, now() - interval '1 hour', 3, true, true, true, 'SPINAL', 'DEFERRED',
            'Uncontrolled BP 190/110', core.ist_today());
    BEGIN
        UPDATE ot.booking SET status = 'IN_PROGRESS', wheels_in_at = now(), updated_by = 'smoke' WHERE id = v_book.id;
        RAISE EXCEPTION 'FAIL: surgery started on a superseded clearance';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO ot.pac (booking_id, patient_id, assessed_by, asa_class, allergies_reviewed, investigations_reviewed,
                        consent_obtained, planned_anaesthesia, outcome, risk_note, valid_until)
    VALUES (v_book.id, v_p1.id, v_doctor, 3, true, true, true, 'SPINAL', 'FIT_WITH_RISK', 'BP controlled on review', core.ist_today() + 3);
    BEGIN
        UPDATE ot.pac SET outcome = 'FIT' WHERE booking_id = v_book.id;
        RAISE EXCEPTION 'FAIL: PAC changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    UPDATE ot.booking SET status = 'IN_PROGRESS', wheels_in_at = now(), updated_by = 'smoke' WHERE id = v_book.id;
    RAISE NOTICE 'PASS  surgery starts only on the latest PAC clearing the patient, by a doctor, with consent (SYN04)';
    SELECT id INTO v_sut FROM billing.service WHERE code = 'CNS-SUT';
    INSERT INTO ot.consumable_use (booking_id, service_id, quantity, logged_by) VALUES (v_book.id, v_sut, 2, v_nurse);
    BEGIN
        INSERT INTO ot.consumable_use (booking_id, service_id, quantity, logged_by) VALUES (v_book.id, v_svc_cbc, 1, v_nurse);
        RAISE EXCEPTION 'FAIL: a lab test logged as a theatre consumable';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO ot.intraop_record (booking_id, surgeon_id, procedure_performed, counts_correct, sign_in_done, time_out_done)
    VALUES (v_book.id, v_doctor, 'Right inguinal hernioplasty (Lichtenstein mesh)', true, true, true);
    BEGIN
        UPDATE ot.booking SET status = 'COMPLETED', wheels_out_at = now() + interval '90 minutes', updated_by = 'smoke'
        WHERE id = v_book.id;
        RAISE EXCEPTION 'FAIL: surgery closed before the intra-operative record is signed';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        UPDATE ot.intraop_record SET signed_at = now() WHERE booking_id = v_book.id;
        RAISE EXCEPTION 'FAIL: intra-operative record signed before the sign-out check';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    UPDATE ot.intraop_record SET sign_out_done = true, signed_at = now() WHERE booking_id = v_book.id;
    BEGIN
        UPDATE ot.intraop_record SET findings = 'Rewritten' WHERE booking_id = v_book.id;
        RAISE EXCEPTION 'FAIL: signed intra-operative record changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    INSERT INTO ot.record_amendment (booking_id, record_kind, reason, content, author_id)
    VALUES (v_book.id, 'INTRAOP', 'Mesh size omitted', 'Mesh 15 x 7.5 cm polypropylene', v_doctor);
    UPDATE ot.booking SET status = 'COMPLETED', wheels_out_at = now() + interval '90 minutes', updated_by = 'smoke'
    WHERE id = v_book.id;
    BEGIN
        INSERT INTO ot.consumable_use (booking_id, service_id, quantity, logged_by) VALUES (v_book.id, v_sut, 1, v_nurse);
        RAISE EXCEPTION 'FAIL: consumable logged after surgery';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        UPDATE ot.booking SET procedure_name = 'Changed' WHERE id = v_book.id;
        RAISE EXCEPTION 'FAIL: completed booking changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  surgery closes on the signed WHO-checklist record; signed records are amended, never edited';
    END;

    ---------------------------------------------------------------- emergency and MLC
    INSERT INTO patient.patient (first_name, last_name, gender, registration_source, is_unidentified)
    VALUES ('Unknown', 'Male', 'M', 'EMERGENCY', true) RETURNING * INTO v_p3;
    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id, is_mlc)
    SELECT v_p3.id, 'EMERGENCY', id, v_doctor, false FROM core.department WHERE code = 'EMER' RETURNING id INTO v_e5;
    BEGIN
        INSERT INTO emergency.visit (encounter_id, patient_id, arrival_mode, created_by)
        VALUES (v_e1, v_p1.id, 'WALK_IN', 'smoke');
        RAISE EXCEPTION 'FAIL: emergency visit on an OPD encounter';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO emergency.visit (encounter_id, patient_id, arrival_mode, registered_unidentified, created_by)
        VALUES (v_e5, v_p3.id, 'AMBULANCE', true, 'smoke');
        RAISE EXCEPTION 'FAIL: unidentified patient without a description';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO emergency.visit (encounter_id, patient_id, arrival_mode, brought_by_name, registered_unidentified,
                                 identification_note, chief_complaint, created_by)
    VALUES (v_e5, v_p3.id, 'AMBULANCE', '108 ambulance crew', true, 'Male, about 35, scar over left eyebrow',
            'Road traffic accident, head injury', 'smoke') RETURNING * INTO v_erv;
    ASSERT v_erv.er_number ~ '^ERV/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'ER number ' || v_erv.er_number;
    BEGIN
        UPDATE emergency.visit SET status = 'DISPOSED', disposition = 'DISCHARGED', disposition_at = now(),
                                   disposed_by = v_doctor WHERE id = v_erv.id;
        RAISE EXCEPTION 'FAIL: disposed before triage';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO emergency.triage (visit_id, category, gcs_eye, gcs_verbal, gcs_motor, mechanism, reason, assessed_by)
    VALUES (v_erv.id, 'RED', 2, 3, 5, 'Two-wheeler skid, no helmet', 'GCS 10, scalp laceration', v_doctor);
    SELECT * INTO v_erv FROM emergency.visit WHERE id = v_erv.id;
    ASSERT v_erv.triage_category = 'RED' AND v_erv.triaged_by = v_doctor, 'triage not applied to the visit';
    ASSERT (SELECT gcs_total FROM emergency.triage WHERE visit_id = v_erv.id) = 10, 'GCS total';
    RAISE NOTICE 'PASS  casualty visits are EMERGENCY encounters, triaged before disposal; unknown patients are described';

    SELECT count(*) INTO v_count FROM audit.event_log WHERE entity_type = 'mlc';
    INSERT INTO emergency.mlc (visit_id, encounter_id, patient_id, case_type, incident_at, brought_by_name, police_station,
                               examining_doctor_id, examined_at, created_by)
    VALUES (v_erv.id, v_e5, v_p3.id, 'ROAD_ACCIDENT', now() - interval '1 hour', '108 ambulance crew', 'Shivajinagar PS',
            v_doctor, now(), 'smoke') RETURNING * INTO v_mlc;
    ASSERT v_mlc.mlc_number ~ '^MLC/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'MLC number ' || v_mlc.mlc_number;
    ASSERT (SELECT is_mlc AND mlc_number = v_mlc.mlc_number FROM clinical.encounter WHERE id = v_e5), 'encounter not flagged MLC';
    INSERT INTO emergency.mlc_injury (mlc_id, injury_no, injury_type, body_site, size, weapon, nature)
    VALUES (v_mlc.id, 1, 'LACERATION', 'Left parietal scalp', '4 x 1 cm, bone deep', 'BLUNT', 'PENDING');
    BEGIN
        INSERT INTO emergency.mlc_amendment (mlc_id, reason, content, author_id, recorded_by)
        VALUES (v_mlc.id, 'Too early', 'Draft is edited instead', v_doctor, 'smoke');
        RAISE EXCEPTION 'FAIL: amendment to a draft MLC';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        UPDATE emergency.mlc SET status = 'SIGNED', signed_at = now(), updated_by = 'smoke' WHERE id = v_mlc.id;
        RAISE EXCEPTION 'FAIL: MLC signed before the police were informed';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    UPDATE emergency.mlc SET police_informed_at = now(), police_informed_to = 'HC 1123 (duty officer)', gd_entry_number = 'GD 45/2026',
           examination = 'Conscious, disoriented; laceration as noted', opinion = 'Injury caused by blunt force; nature pending CT head',
           status = 'SIGNED', signed_at = now(), updated_by = 'smoke'
    WHERE id = v_mlc.id;
    BEGIN
        UPDATE emergency.mlc SET opinion = 'Rewritten', updated_by = 'smoke' WHERE id = v_mlc.id;
        RAISE EXCEPTION 'FAIL: signed MLC changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        UPDATE emergency.mlc_injury SET nature = 'GRIEVOUS' WHERE mlc_id = v_mlc.id;
        RAISE EXCEPTION 'FAIL: injury of a signed MLC changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM emergency.mlc WHERE id = v_mlc.id;
        RAISE EXCEPTION 'FAIL: MLC deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    INSERT INTO emergency.mlc_amendment (mlc_id, reason, content, author_id, recorded_by)
    VALUES (v_mlc.id, 'CT head reported', 'Injury 1: linear parietal fracture on CT: grievous', v_doctor, 'smoke');
    ASSERT (SELECT count(*) FROM audit.event_log WHERE entity_type = 'mlc' AND entity_id = v_mlc.id::text) = 3,
        'MLC open, sign and amendment not all audited';
    ASSERT (SELECT count(*) FROM audit.event_log WHERE entity_type = 'mlc' AND entity_id = v_mlc.id::text
            AND details::text ~* 'parietal|blunt|Shivajinagar') = 0, 'MLC audit details carry clinical or police detail';
    RAISE NOTICE 'PASS  a signed MLC is immutable (amendments only) and every step is audited without its contents';

    BEGIN
        UPDATE patient.patient SET merged_into_id = v_p1.id, is_active = false WHERE id = v_p3.id;
        UPDATE patient.patient SET merged_into_id = v_p2.id WHERE id = v_p3.id;
        RAISE EXCEPTION 'FAIL: merge redirected';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        UPDATE patient.patient SET merged_into_id = v_p3.id, is_active = false WHERE id = v_p2.id;
        RAISE EXCEPTION 'FAIL: merged into an inactive record';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        RAISE NOTICE 'PASS  an unidentified record merges once, into an active patient';
    END;

    ---------------------------------------------------------------- m-Consultation (teleconsultation)
    INSERT INTO core.staff (employee_code, full_name, staff_role) VALUES ('SMOKE-H1', 'ASHA Smoke', 'HEALTH_WORKER')
    RETURNING id INTO v_hw;
    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, status)
    VALUES (v_p2.id, 'TELE', v_gmed, 'PLANNED') RETURNING id INTO v_e7;
    BEGIN
        INSERT INTO teleconsult.request (patient_id, encounter_id, department_id, source, requested_by, contact_mobile,
                                         chief_complaint, severity)
        VALUES (v_p2.id, v_e7, v_gmed, 'HEALTH_WORKER', v_hw, '9876501234', 'Fever and cough for 3 days', 'ROUTINE');
        RAISE EXCEPTION 'FAIL: health-worker request without its centre';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO teleconsult.request (patient_id, encounter_id, department_id, source, centre_name, requested_by,
                                     contact_mobile, chief_complaint, symptom_days, severity, created_by)
    VALUES (v_p2.id, v_e7, v_gmed, 'HEALTH_WORKER', 'HWC Rampur', v_hw, '9876501234', 'Fever and cough, now breathless', 3,
            'ROUTINE', 'smoke') RETURNING * INTO v_tc;
    ASSERT v_tc.request_number ~ '^TCR/[0-9]{2}-[0-9]{2}/[0-9]{6}$', 'TCR number ' || v_tc.request_number;
    ASSERT v_tc.video_room ~ '^[0-9a-f]{32}$', 'video room ' || v_tc.video_room;
    INSERT INTO teleconsult.screening_answer (request_id, question_code, answer) VALUES (v_tc.id, 'FEVER', true);
    BEGIN
        INSERT INTO teleconsult.screening_answer (request_id, question_code, answer) VALUES (v_tc.id, 'BREATHLESS', true);
        RAISE EXCEPTION 'FAIL: red-flag answer accepted on a ROUTINE request';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    UPDATE teleconsult.request SET severity = 'URGENT', updated_by = 'smoke' WHERE id = v_tc.id;
    INSERT INTO teleconsult.screening_answer (request_id, question_code, answer) VALUES (v_tc.id, 'BREATHLESS', true);
    ASSERT (SELECT red_flags FROM teleconsult.request WHERE id = v_tc.id) = 1, 'red flag not counted';
    BEGIN
        UPDATE teleconsult.request SET severity = 'ROUTINE' WHERE id = v_tc.id;
        RAISE EXCEPTION 'FAIL: red-flag request downgraded to ROUTINE';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        UPDATE teleconsult.screening_answer SET answer = false WHERE request_id = v_tc.id AND question_code = 'BREATHLESS';
        RAISE EXCEPTION 'FAIL: screening answer changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        UPDATE teleconsult.request SET chief_complaint = 'Something else' WHERE id = v_tc.id;
        RAISE EXCEPTION 'FAIL: intake rewritten';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, status)
        VALUES (v_p2.id, 'TELE', v_gmed, 'PLANNED') RETURNING id INTO v_tmp;
        INSERT INTO teleconsult.request (patient_id, encounter_id, department_id, source, requested_by, contact_mobile,
                                         chief_complaint, severity)
        VALUES (v_p2.id, v_tmp, v_gmed, 'PATIENT', v_hw, '9876501234', 'A second request', 'ROUTINE');
        RAISE EXCEPTION 'FAIL: second open request for the same patient';
    EXCEPTION WHEN unique_violation THEN
        NULL;
    END;
    BEGIN
        INSERT INTO teleconsult.signal (request_id, sender, kind, payload) VALUES (v_tc.id, 'DOCTOR', 'offer', '{}');
        RAISE EXCEPTION 'FAIL: video signalling before the call';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    BEGIN
        UPDATE teleconsult.request SET status = 'IN_CALL', doctor_id = v_nurse, started_at = now() WHERE id = v_tc.id;
        RAISE EXCEPTION 'FAIL: a nurse took the consultation';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    UPDATE teleconsult.request SET status = 'IN_CALL', doctor_id = v_doctor, started_at = now(), updated_by = 'smoke'
    WHERE id = v_tc.id;
    UPDATE clinical.encounter SET status = 'IN_PROGRESS', attending_doctor_id = v_doctor WHERE id = v_e7;
    INSERT INTO teleconsult.signal (request_id, sender, kind, payload) VALUES (v_tc.id, 'DOCTOR', 'offer', '{"sdp":"v=0"}');
    BEGIN
        UPDATE teleconsult.request SET status = 'COMPLETED', outcome = 'PRESCRIBED', ended_at = now() WHERE id = v_tc.id;
        RAISE EXCEPTION 'FAIL: completed as prescribed without a signed prescription';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO pharmacy.drug (code, brand_name, dosage_form, schedule) VALUES ('SMK-X1', 'Smoke Schedule X', 'TABLET', 'X')
    RETURNING id INTO v_drug_x;
    INSERT INTO clinical.prescription (encounter_id, patient_id, prescribed_by) VALUES (v_e7, v_p2.id, v_doctor)
    RETURNING id INTO v_rx_tc;
    BEGIN
        INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_id, drug_text)
        VALUES (v_rx_tc, 1, v_drug_x, 'Smoke Schedule X');
        RAISE EXCEPTION 'FAIL: Schedule X prescribed by teleconsultation';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    INSERT INTO clinical.prescription_item (prescription_id, line_no, drug_text, dose, frequency, duration_days)
    VALUES (v_rx_tc, 1, 'Paracetamol 650 mg', '1 tab', 'TDS', 3);
    BEGIN
        INSERT INTO clinical.encounter_document (encounter_id, patient_id, document_type, source_id, title, media_type,
                                                 content, sha256, created_by)
        VALUES (v_e7, v_p2.id, 'PRESCRIPTION', v_rx_tc, 'Prescription', 'application/pdf', '\x255044462d312e370a'::bytea,
                encode(sha256('\x255044462d312e370a'::bytea), 'hex'), 'smoke');
        RAISE EXCEPTION 'FAIL: a draft prescription archived';
    EXCEPTION WHEN SQLSTATE 'SYN04' THEN
        NULL;
    END;
    UPDATE clinical.prescription SET status = 'ISSUED', issued_at = now() WHERE id = v_rx_tc;
    BEGIN
        INSERT INTO clinical.encounter_document (encounter_id, patient_id, document_type, source_id, title, media_type,
                                                 content, sha256, created_by)
        VALUES (v_e7, v_p2.id, 'PRESCRIPTION', v_rx_tc, 'Prescription', 'application/pdf', '\x255044462d312e370a'::bytea,
                repeat('0', 64), 'smoke');
        RAISE EXCEPTION 'FAIL: archived with a wrong checksum';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    BEGIN
        INSERT INTO clinical.encounter_document (encounter_id, patient_id, document_type, source_id, title, media_type,
                                                 content, sha256, created_by)
        VALUES (v_e7, v_p2.id, 'PRESCRIPTION', v_rx_tc, 'Prescription', 'application/pdf', '\x68656c6c6f'::bytea,
                encode(sha256('\x68656c6c6f'::bytea), 'hex'), 'smoke');
        RAISE EXCEPTION 'FAIL: a file that is not a PDF archived';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    INSERT INTO clinical.encounter_document (encounter_id, patient_id, document_type, source_id, title, media_type,
                                             content, sha256, created_by)
    VALUES (v_e7, v_p2.id, 'PRESCRIPTION', v_rx_tc, 'Prescription', 'application/pdf', '\x255044462d312e370a'::bytea,
            encode(sha256('\x255044462d312e370a'::bytea), 'hex'), 'smoke') RETURNING id INTO v_doc;
    BEGIN
        UPDATE clinical.encounter_document SET title = 'Changed' WHERE id = v_doc;
        RAISE EXCEPTION 'FAIL: an archived document changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    UPDATE teleconsult.request SET status = 'COMPLETED', outcome = 'PRESCRIBED', ended_at = now(), updated_by = 'smoke'
    WHERE id = v_tc.id;
    ASSERT NOT EXISTS (SELECT 1 FROM teleconsult.signal WHERE request_id = v_tc.id), 'signalling not purged at the end';
    BEGIN
        UPDATE teleconsult.request SET outcome_note = 'Later note' WHERE id = v_tc.id;
        RAISE EXCEPTION 'FAIL: a completed m-Consultation changed';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM teleconsult.request WHERE id = v_tc.id;
        RAISE EXCEPTION 'FAIL: an m-Consultation deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    ASSERT (SELECT count(*) FROM mis.v_teleconsult WHERE has_red_flag AND outcome = 'PRESCRIBED' AND wait_minutes >= 0) >= 1,
        'm-Consultation missing from MIS';
    RAISE NOTICE 'PASS  m-Consultation: red flags rule out ROUTINE, one open request, doctors only, intake fixed, no Schedule X';
    RAISE NOTICE 'PASS  the signed prescription is archived once as a checksummed PDF; signalling is purged at the end';

    ---------------------------------------------------------------- MIS views
    PERFORM count(*) FROM mis.v_opd_visit;
    PERFORM count(*) FROM mis.v_bed_stay;
    PERFORM count(*) FROM mis.v_collection;
    PERFORM count(*) FROM mis.v_due;
    PERFORM count(*) FROM mis.v_claim;
    PERFORM count(*) FROM mis.v_critical_result;
    PERFORM count(*) FROM mis.v_emergency_visit;
    PERFORM count(*) FROM mis.v_teleconsult;
    ASSERT (SELECT sum(beds) FROM mis.v_ward_beds) = 50, 'MIS ward beds do not add up to 50';
    INSERT INTO clinical.diagnosis (encounter_id, icd10_code, description, diagnosis_type, diagnosed_by)
    VALUES (v_e5, 'A90', 'Dengue fever', 'PROVISIONAL', 'smoke');
    ASSERT (SELECT notifiable_condition FROM mis.v_diagnosis WHERE icd10_code = 'A90' ORDER BY day DESC LIMIT 1) = 'Dengue',
        'notifiable condition not flagged';
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'mis'
               AND column_name ~ '(uhid|name|mobile|address|patient_id|abha)' AND column_name NOT IN
               ('department_name', 'ward_name', 'payer_name', 'service_name')) THEN
        RAISE EXCEPTION 'FAIL: an MIS view exposes a patient identifier';
    END IF;
    RAISE NOTICE 'PASS  MIS views aggregate without patient identifiers; IDSP-notifiable diagnoses are flagged';

    ---------------------------------------------------------------- audit
    INSERT INTO audit.event_log (actor, action, entity_type, entity_id, patient_id, service)
    VALUES ('smoke', 'READ', 'patient', v_p1.id::text, v_p1.id, 'smoke-test') RETURNING id INTO v_audit;
    BEGIN
        UPDATE audit.event_log SET actor = 'someone-else' WHERE id = v_audit;
        RAISE EXCEPTION 'FAIL: audit row updated';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        NULL;
    END;
    BEGIN
        DELETE FROM audit.event_log WHERE id = v_audit;
        RAISE EXCEPTION 'FAIL: audit row deleted';
    EXCEPTION WHEN SQLSTATE 'SYN01' THEN
        RAISE NOTICE 'PASS  audit log is append-only';
    END;

    ---------------------------------------------------------------- terminology
    IF EXISTS (SELECT 1 FROM clinical.lab_analyte WHERE loinc_code IS NULL)
       OR EXISTS (SELECT 1 FROM billing.service WHERE category = 'LABORATORY' AND loinc_code IS NULL) THEN
        RAISE EXCEPTION 'FAIL: a seeded lab test or parameter has no LOINC code';
    END IF;
    RAISE NOTICE 'PASS  seeded lab tests and parameters carry LOINC codes';

    ---------------------------------------------------------------- privileges
    BEGIN
        EXECUTE 'CREATE TABLE core.smoke_ddl (x int)';
        RAISE EXCEPTION 'FAIL: application role can run DDL (connected as %)', current_user;
    EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'PASS  application role (%) cannot run DDL', current_user;
    END;

    RAISE NOTICE '';
    RAISE NOTICE 'ALL SCHEMA CHECKS PASSED';
END
$test$;

ROLLBACK;
