package com.syncra.hims.billing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.billing.support.BillingTestSupport;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/**
 * Charges that reach the IPD bill from other desks: theatre time and anaesthesia from a completed
 * OT booking, the consumables logged during surgery, and medicines the pharmacy dispensed against
 * the admission. Each is billed once, and a package that includes OT charges covers them.
 */
class TheatreAndWardChargesIntegrationTest extends BillingTestSupport {

    @Test
    void theatreTimeAnaesthesiaConsumablesAndWardMedicinesJoinTheIpdBillOnce() throws Exception {
        UUID patient = patient("Kavya", "F");
        Stay stay = admission(patient, ist("2026-11-02T08:00"));
        bedStay(stay.admissionId(), "GFW-11", ist("2026-11-02T08:00"), ist("2026-11-05T10:00"));
        UUID booking = completedSurgery(patient, stay, ist("2026-11-03T10:00"), ist("2026-11-03T11:40"));
        UUID dispense = wardMedicines(patient, stay, ist("2026-11-03T18:00"));

        String admission = "/api/v1/billing/admissions/" + stay.admissionId();
        JsonNode bill = body(postJson(admission + "/bill/refresh", Map.of(), CLERK).andExpect(status().isOk()));
        String number = jdbc.sql("SELECT booking_number FROM ot.booking WHERE id = :id").param("id", booking).query(String.class).single();

        // 1 h 40 min in theatre bills two started hours; GA by the anaesthetist; the consumables.
        JsonNode theatre = line(bill, "OT-HR");
        assertThat(theatre.get("description").asText()).isEqualTo("OT charges — OT-1, Laparoscopic cholecystectomy (" + number + ")");
        assertThat(theatre.get("quantity").decimalValue()).isEqualByComparingTo("2");
        assertThat(theatre.get("lineTotal").decimalValue()).isEqualByComparingTo("6000");
        assertThat(theatre.get("source").asText()).isEqualTo("OT_BOOKING");
        assertThat(line(bill, "ANS-GA").get("lineTotal").decimalValue()).isEqualByComparingTo("4000");
        assertThat(line(bill, "CNS-SUT").get("lineTotal").decimalValue()).isEqualByComparingTo("900");
        assertThat(line(bill, "CNS-GLV").get("lineTotal").decimalValue()).isEqualByComparingTo("240");
        // Medicines at MRP, GST included: 10 x 11.20 = 112.00 (taxable 100.00 + 12% GST).
        JsonNode medicine = line(bill, "PHM-DRUG");
        assertThat(medicine.get("description").asText()).startsWith("Pan 40").contains("batch PAN-IPD");
        assertThat(medicine.get("lineTotal").decimalValue()).isEqualByComparingTo("112.00");
        assertThat(medicine.get("gstRate").decimalValue()).isEqualByComparingTo("12");

        // Refreshing does not bill them twice.
        bill = body(postJson(admission + "/bill/refresh", Map.of(), CLERK).andExpect(status().isOk()));
        assertThat(sources(bill)).filteredOn("OT_BOOKING"::equals).hasSize(2);
        assertThat(sources(bill)).filteredOn("OT_CONSUMABLE"::equals).hasSize(2);
        assertThat(sources(bill)).filteredOn("DISPENSE_LINE"::equals).hasSize(1);

        // The pharmacy does not invoice what is already on the IPD bill.
        postJson("/api/v1/billing/pharmacy-sales", Map.of("dispenseId", dispense), CLERK)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("ON_IPD_BILL"));

        // The laparoscopic cholecystectomy package includes OT and anaesthesia charges; consumables
        // and medicines stay charged.
        bill = body(postJson("/api/v1/billing/bills/" + bill.get("billId").asText() + "/packages",
                Map.of("packageCode", "PKG-LAPC"), CLERK).andExpect(status().isOk()));
        assertThat(line(bill, "OT-HR").hasNonNull("coveredBy")).isTrue();
        assertThat(line(bill, "OT-HR").get("lineTotal").decimalValue()).isEqualByComparingTo("0");
        assertThat(line(bill, "ANS-GA").hasNonNull("coveredBy")).isTrue();
        assertThat(line(bill, "CNS-SUT").get("lineTotal").decimalValue()).isEqualByComparingTo("900");
        assertThat(line(bill, "PHM-DRUG").get("lineTotal").decimalValue()).isEqualByComparingTo("112.00");
    }

    @Test
    void localAnaesthesiaByTheSurgeonAloneIsNotChargedAsAnaesthesia() throws Exception {
        UUID patient = patient("Ravi", "M");
        Stay stay = admission(patient, ist("2026-11-06T08:00"));
        UUID booking = jdbc.sql("""
                INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, surgeon_id,
                                        planned_anaesthesia, scheduled_start, scheduled_end, created_by)
                SELECT t.id, :a, :p, :e, 'Excision of sebaceous cyst', :s, 'LOCAL', :start, :end, 'test'
                FROM ot.theatre t WHERE t.code = 'OT-2' RETURNING id
                """).param("a", stay.admissionId()).param("p", patient).param("e", stay.encounterId()).param("s", doctor())
                .param("start", utc(ist("2026-11-06T15:00"))).param("end", utc(ist("2026-11-06T15:30"))).query(UUID.class).single();
        clear(booking, patient, ist("2026-11-06T09:00"), "LOCAL");
        jdbc.sql("UPDATE ot.booking SET status = 'IN_PROGRESS', wheels_in_at = :at, updated_by = 'test' WHERE id = :id")
                .param("at", utc(ist("2026-11-06T15:00"))).param("id", booking).update();
        signedIntraop(booking);
        jdbc.sql("UPDATE ot.booking SET status = 'COMPLETED', wheels_out_at = :at, updated_by = 'test' WHERE id = :id")
                .param("at", utc(ist("2026-11-06T15:25"))).param("id", booking).update();

        JsonNode bill = body(postJson("/api/v1/billing/admissions/" + stay.admissionId() + "/bill/refresh", Map.of(), CLERK)
                .andExpect(status().isOk()));
        assertThat(line(bill, "OT-HR").get("quantity").decimalValue()).as("a minimum of one hour").isEqualByComparingTo("1");
        List<String> codes = new ArrayList<>();
        bill.get("lines").forEach(l -> codes.add(l.get("serviceCode").asText()));
        assertThat(codes).doesNotContain("ANS-GA", "ANS-RA", "ANS-LA");
    }

    // ------------------------------------------------------------------ fixtures

    /** A laparoscopic cholecystectomy in OT-1 under GA, cleared at PAC, with sutures and gloves used. */
    private UUID completedSurgery(UUID patient, Stay stay, Instant wheelsIn, Instant wheelsOut) {
        UUID surgeon = doctor();
        UUID booking = jdbc.sql("""
                INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, surgeon_id,
                                        anaesthetist_id, planned_anaesthesia, scheduled_start, scheduled_end, created_by)
                SELECT t.id, :a, :p, :e, 'Laparoscopic cholecystectomy', :s, :s, 'GA', :start, :end, 'test'
                FROM ot.theatre t WHERE t.code = 'OT-1' RETURNING id
                """).param("a", stay.admissionId()).param("p", patient).param("e", stay.encounterId()).param("s", surgeon)
                .param("start", utc(wheelsIn)).param("end", utc(wheelsIn.plusSeconds(7200))).query(UUID.class).single();
        clear(booking, patient, wheelsIn.minusSeconds(86400), "GA");
        jdbc.sql("UPDATE ot.booking SET status = 'IN_PROGRESS', wheels_in_at = :at, updated_by = 'test' WHERE id = :id")
                .param("at", utc(wheelsIn)).param("id", booking).update();
        jdbc.sql("""
                INSERT INTO ot.anaesthesia_record (booking_id, anaesthetist_id, technique, airway, started_at, ended_at)
                VALUES (:b, :s, 'GA', 'ETT 7.0 cuffed', :start, :end)
                """).param("b", booking).param("s", surgeon).param("start", utc(wheelsIn)).param("end", utc(wheelsOut)).update();
        jdbc.sql("""
                INSERT INTO ot.consumable_use (booking_id, service_id, quantity, logged_by)
                SELECT :b, s.id, c.q, :staff FROM (VALUES ('CNS-SUT', 2), ('CNS-GLV', 4)) AS c (code, q)
                JOIN billing.service s ON s.code = c.code
                """).param("b", booking).param("staff", surgeon).update();
        signedIntraop(booking);
        jdbc.sql("UPDATE ot.booking SET status = 'COMPLETED', wheels_out_at = :at, updated_by = 'test' WHERE id = :id")
                .param("at", utc(wheelsOut)).param("id", booking).update();
        return booking;
    }

    private void clear(UUID booking, UUID patient, Instant assessedAt, String anaesthesia) {
        jdbc.sql("""
                INSERT INTO ot.pac (booking_id, patient_id, assessed_by, assessed_at, asa_class, allergies_reviewed,
                                    investigations_reviewed, consent_obtained, planned_anaesthesia, outcome, valid_until)
                VALUES (:b, :p, :d, :at, 1, true, true, true, :an, 'FIT', ((:at)::timestamptz AT TIME ZONE 'Asia/Kolkata')::date + 7)
                """).param("b", booking).param("p", patient).param("d", doctor()).param("at", utc(assessedAt))
                .param("an", anaesthesia).update();
    }

    private void signedIntraop(UUID booking) {
        jdbc.sql("""
                INSERT INTO ot.intraop_record (booking_id, surgeon_id, procedure_performed, counts_correct, sign_in_done,
                                               time_out_done, sign_out_done, signed_at)
                SELECT id, surgeon_id, procedure_name, true, true, true, true, now() FROM ot.booking WHERE id = :b
                """).param("b", booking).update();
    }

    /** Ten Pan 40 (MRP 11.20, GST 12%) dispensed against the admission. */
    private UUID wardMedicines(UUID patient, Stay stay, Instant at) {
        UUID doctor = doctor();
        UUID rx = jdbc.sql("""
                INSERT INTO clinical.prescription (encounter_id, patient_id, prescribed_by, status, issued_at)
                VALUES (:e, :p, :d, 'ISSUED', :at) RETURNING id
                """).param("e", stay.encounterId()).param("p", patient).param("d", doctor).param("at", utc(at)).query(UUID.class).single();
        UUID batch = jdbc.sql("""
                INSERT INTO pharmacy.batch (drug_id, batch_number, expiry_date, mrp, purchase_rate)
                SELECT id, 'PAN-IPD-' || substr(md5(random()::text), 1, 6), CURRENT_DATE + 365, 11.20, 7.00
                FROM pharmacy.drug WHERE code = 'PAN-40' RETURNING id
                """).query(UUID.class).single();
        UUID dispense = jdbc.sql("""
                INSERT INTO pharmacy.dispense (prescription_id, patient_id, store_id, dispensed_by, dispensed_at, admission_id)
                SELECT :rx, :p, s.id, :d, :at, :a FROM pharmacy.store s WHERE s.code = 'DISPENSARY' RETURNING id
                """).param("rx", rx).param("p", patient).param("d", doctor).param("at", utc(at)).param("a", stay.admissionId())
                .query(UUID.class).single();
        jdbc.sql("""
                INSERT INTO pharmacy.dispense_line (dispense_id, drug_id, batch_id, quantity, mrp, gst_rate, schedule)
                SELECT :d, b.drug_id, b.id, 10, 11.20, 12, 'H' FROM pharmacy.batch b WHERE b.id = :b
                """).param("d", dispense).param("b", batch).update();
        return dispense;
    }

    private static JsonNode line(JsonNode bill, String serviceCode) {
        for (JsonNode l : bill.get("lines")) {
            if (serviceCode.equals(l.get("serviceCode").asText())) {
                return l;
            }
        }
        throw new AssertionError("no " + serviceCode + " line on the bill");
    }

    private static List<String> sources(JsonNode bill) {
        List<String> sources = new ArrayList<>();
        bill.get("lines").forEach(l -> sources.add(l.path("source").asText()));
        return sources;
    }
}
