package com.syncra.hims.pharmacy;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.pharmacy.support.PharmacyTestSupport;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/** Ward indents: raised by the ward for a bed, issued by the pharmacy earliest expiry first. */
class WardIndentIntegrationTest extends PharmacyTestSupport {

    private static final LocalDate SOON = LocalDate.now().plusMonths(2).withDayOfMonth(1).minusDays(1);
    private static final LocalDate LATER = LocalDate.now().plusYears(1).withDayOfMonth(1).minusDays(1);
    private static final RequestPostProcessor DOCTOR = as("test.doctor", "DOCTOR");

    @BeforeEach
    void staff() {
        pharmacist();
        jdbc.sql("""
                INSERT INTO core.staff (iam_subject, employee_code, full_name, staff_role)
                VALUES ('test.nurse', 'NU-TEST', 'Test Ward Nurse', 'NURSE') ON CONFLICT (employee_code) DO NOTHING
                """).update();
    }

    @Test
    void theWardRaisesAnIndentForABedAndThePharmacyIssuesItEarliestExpiryFirst() throws Exception {
        String suffix = UUID.randomUUID().toString().substring(0, 6).toUpperCase();
        receive("WI-" + suffix, List.of(stockLine("PCM-650", "PCM-SOON-" + suffix, SOON, 10),
                stockLine("PCM-650", "PCM-LATE-" + suffix, LATER, 50)));
        UUID patient = admittedTo("PED-02");

        get("/api/v1/pharmacy/indents/items?q=paracetamol", NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$[?(@.code == 'PCM-650')].inMainStore").value(Matchers.hasItem(Matchers.greaterThanOrEqualTo(60.0))));

        Map<String, Object> request = indent("PED", "PED-02", List.of(drugLine("PCM-650", 15),
                Map.of("itemType", "CONSUMABLE", "itemText", "IV cannula 22G", "quantity", 2, "unit", "piece")), false);
        JsonNode draft = body(postJson("/api/v1/pharmacy/indents", request, NURSE)
                .andExpect(status().isCreated())
                .andExpect(header().string("ETag", "\"0\""))
                .andExpect(jsonPath("$.number").value(Matchers.matchesPattern("^IND/\\d{2}-\\d{2}/\\d{6}$")))
                .andExpect(jsonPath("$.status").value("DRAFT"))
                .andExpect(jsonPath("$.priority").value("URGENT"))
                .andExpect(jsonPath("$.bedCode").value("PED-02"))
                .andExpect(jsonPath("$.admissionNumber").exists())
                .andExpect(jsonPath("$.raisedBy").value("Test Ward Nurse"))
                .andExpect(jsonPath("$.lines[0].itemText").value("Dolo 650"))
                .andExpect(jsonPath("$.lines[0].unit").exists())
                .andExpect(jsonPath("$.lines[1].itemType").value("CONSUMABLE")));
        String url = "/api/v1/pharmacy/indents/" + draft.get("id").asText();

        // The pharmacy cannot touch a draft the ward has not sent.
        postJson(url + "/cancel", Map.of("reason", "Not needed"), PHARMACIST)
                .andExpect(status().isForbidden()).andExpect(jsonPath("$.code").value("NOT_SENT"));

        // Edit and send in one step (If-Match), then the indent is locked for the ward.
        request = indent("PED", "PED-02", List.of(drugLine("PCM-650", 12),
                Map.of("itemType", "CONSUMABLE", "itemText", "IV cannula 22G", "quantity", 2, "unit", "piece")), true);
        putJson(url, request, "\"1\"", NURSE).andExpect(status().isPreconditionFailed());
        putJson(url, request, "\"0\"", NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("SUBMITTED"))
                .andExpect(jsonPath("$.submittedAt").exists())
                .andExpect(jsonPath("$.lines[0].requested").value(12));
        putJson(url, request, "\"2\"", NURSE).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("INDENT_SENT"));

        JsonNode sent = body(get(url, PHARMACIST).andExpect(status().isOk()));
        String drugLine = sent.at("/lines/0/id").asText();
        String cannulaLine = sent.at("/lines/1/id").asText();
        postJson(url + "/issue", Map.of("lines", List.of(Map.of("lineId", drugLine, "quantity", 12))), PHARMACIST)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("LINE_MISSING"));
        postJson(url + "/issue", Map.of("lines", List.of(Map.of("lineId", drugLine, "quantity", 12),
                Map.of("lineId", cannulaLine, "quantity", 2))), NURSE).andExpect(status().isForbidden());
        postJson(url + "/issue", Map.of("lines", List.of(Map.of("lineId", drugLine, "quantity", 12),
                Map.of("lineId", cannulaLine, "quantity", 2))), PHARMACIST)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("ISSUED"))
                .andExpect(jsonPath("$.issuedBy").value("Test Pharmacist"))
                .andExpect(jsonPath("$.lines[0].issued").value(12))
                .andExpect(jsonPath("$.lines[1].issued").value(2));

        // Earliest expiry first, recorded as ward issues against the indent.
        assertThat(onHand("MAIN", "PCM-SOON-" + suffix)).isEqualByComparingTo("0");
        assertThat(onHand("MAIN", "PCM-LATE-" + suffix)).isEqualByComparingTo("48");
        BigDecimal issued = jdbc.sql("""
                SELECT sum(quantity) FROM pharmacy.stock_movement WHERE kind = 'WARD_ISSUE' AND reference_id = :id
                """).param("id", UUID.fromString(draft.get("id").asText())).query(BigDecimal.class).single();
        assertThat(issued).isEqualByComparingTo("-12");

        // Every step is in the audit trail (by trigger), against the patient in the bed.
        List<String> actors = jdbc.sql("""
                SELECT actor FROM audit.event_log WHERE entity_type = 'ward_indent' AND entity_id = :n AND patient_id = :p
                ORDER BY id
                """).param("n", draft.get("number").asText()).param("p", patient).query(String.class).list();
        assertThat(actors).containsExactly("test.nurse", "test.nurse", "test.nurse", "test.pharmacist");

        postJson(url + "/cancel", Map.of("reason", "Late"), NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("INDENT_CLOSED"));

        // Unused tablets come back from the ward: at most what went out, batch by batch, into the
        // store that issued them (the pharmacist checks them in).
        JsonNode batches = body(get(url + "/batches", NURSE).andExpect(status().isOk()));
        assertThat(batches.findValuesAsText("batchNumber")).containsExactly("PCM-SOON-" + suffix, "PCM-LATE-" + suffix);
        String late = batches.get(1).path("batchId").asText();
        assertThat(batches.get(1).path("issued").decimalValue()).isEqualByComparingTo("2");
        postJson(url + "/returns", Map.of("lines", List.of(Map.of("batchId", late, "quantity", 1))), NURSE)
                .andExpect(status().isForbidden());
        postJson(url + "/returns", Map.of("lines", List.of(Map.of("batchId", late, "quantity", 3))), PHARMACIST)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("MORE_THAN_ISSUED"));
        postJson(url + "/returns", Map.of("lines", List.of(Map.of("batchId", late, "quantity", 2)), "reason", "Patient discharged"),
                PHARMACIST).andExpect(status().isOk()).andExpect(jsonPath("$[1].returned").value(2));
        assertThat(onHand("MAIN", "PCM-LATE-" + suffix)).isEqualByComparingTo("50");
        postJson(url + "/returns", Map.of("lines", List.of(Map.of("batchId", late, "quantity", 1))), PHARMACIST)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("MORE_THAN_ISSUED"));
        get("/api/v1/pharmacy/indents?ward=PED", DOCTOR).andExpect(status().isOk())
                .andExpect(jsonPath("$[*].number", Matchers.hasItem(draft.get("number").asText())));
        get("/api/v1/pharmacy/indents", as("test.reception", "RECEPTIONIST")).andExpect(status().isForbidden());
    }

    @Test
    void shortagesAreReportedAndAnIndentCanBeDeclinedWithAReason() throws Exception {
        JsonNode sent = body(postJson("/api/v1/pharmacy/indents",
                indent("GMW", null, List.of(drugLine("PCM-650", 9999)), true), NURSE)
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.status").value("SUBMITTED"))
                .andExpect(jsonPath("$.bedCode").doesNotExist()));
        String url = "/api/v1/pharmacy/indents/" + sent.get("id").asText();
        String line = sent.at("/lines/0/id").asText();

        postJson(url + "/issue", Map.of("lines", List.of(Map.of("lineId", line, "quantity", 9999))), PHARMACIST)
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("INSUFFICIENT_STOCK"))
                .andExpect(jsonPath("$.available").exists());
        postJson(url + "/issue", Map.of("lines", List.of(Map.of("lineId", line, "quantity", 0))), PHARMACIST)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("NOTHING_TO_ISSUE"));
        postJson(url + "/cancel", Map.of("reason", "Raise a smaller quantity"), PHARMACIST)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("CANCELLED"))
                .andExpect(jsonPath("$.cancelReason").value("Raise a smaller quantity"));

        postJson("/api/v1/pharmacy/indents", indent("GMW", "PED-02", List.of(drugLine("PCM-650", 1)), false), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("BED_NOT_IN_WARD"));
        postJson("/api/v1/pharmacy/indents", indent("GMW", null,
                List.of(Map.of("itemType", "CONSUMABLE", "quantity", 1)), false), NURSE)
                .andExpect(status().isBadRequest());
        postJson("/api/v1/pharmacy/indents", indent("GMW", null, List.of(drugLine("PCM-650", 1)), false), DOCTOR)
                .andExpect(status().isForbidden());
    }

    // ------------------------------------------------------------------ helpers

    private Map<String, Object> indent(String ward, String bed, List<Map<String, Object>> lines, boolean submit) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("wardCode", ward);
        if (bed != null) {
            body.put("bedCode", bed);
        }
        body.put("store", "MAIN");
        body.put("priority", "URGENT");
        body.put("lines", lines);
        body.put("submit", submit);
        return body;
    }

    private Map<String, Object> drugLine(String code, int quantity) {
        return Map.of("itemType", "DRUG", "drugId", drug(code).toString(), "quantity", quantity);
    }

    private Map<String, Object> stockLine(String code, String batch, LocalDate expiry, int quantity) {
        return new HashMap<>(Map.of("drugId", drug(code), "batchNumber", batch, "expiryDate", expiry.toString(),
                "quantity", quantity, "purchaseRate", "1.00", "mrp", "2.00"));
    }

    private void receive(String invoice, List<Map<String, Object>> lines) throws Exception {
        postJson("/api/v1/pharmacy/receipts", Map.of("supplier", "Ward Test Supplier", "invoiceNumber", invoice,
                "invoiceDate", LocalDate.now().toString(), "lines", lines), PHARMACIST).andExpect(status().isCreated());
    }

    private ResultActions putJson(String url, Object body, String ifMatch, RequestPostProcessor caller) throws Exception {
        return mvc.perform(put(url).with(caller).header("If-Match", ifMatch)
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)));
    }

    /** A patient admitted into {@code bedCode}; returns the patient id. */
    private UUID admittedTo(String bedCode) {
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        UUID doctor = jdbc.sql("""
                INSERT INTO core.staff (employee_code, full_name, title, staff_role, department_id, council_registration)
                SELECT :code, 'Physician ' || :code, 'Dr', 'DOCTOR', id, 'KMC/' || :code FROM core.department WHERE code = 'PAED'
                RETURNING id
                """).param("code", "IP-" + suffix).query(UUID.class).single();
        UUID patient = jdbc.sql("""
                INSERT INTO patient.patient (first_name, last_name, gender, date_of_birth, address_line, city_village)
                VALUES ('Child', :s, 'M', DATE '2019-03-03', '7 Lake Road', 'Mysuru') RETURNING id
                """).param("s", suffix).query(UUID.class).single();
        UUID encounter = jdbc.sql("""
                INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id, status)
                SELECT :p, 'IPD', id, :d, 'IN_PROGRESS' FROM core.department WHERE code = 'PAED' RETURNING id
                """).param("p", patient).param("d", doctor).query(UUID.class).single();
        UUID admission = jdbc.sql("""
                INSERT INTO ipd.admission (encounter_id, patient_id, department_id, admitting_doctor_id, admission_type,
                                           tariff_plan_id)
                SELECT :e, :p, d.id, :doc, 'EMERGENCY', (SELECT id FROM billing.tariff_plan WHERE is_default)
                FROM core.department AS d WHERE d.code = 'PAED' RETURNING id
                """).param("e", encounter).param("p", patient).param("doc", doctor).query(UUID.class).single();
        jdbc.sql("""
                INSERT INTO ipd.bed_assignment (admission_id, bed_id) SELECT :a, id FROM ipd.bed WHERE bed_code = :b
                """).param("a", admission).param("b", bedCode).update();
        return patient;
    }

    private BigDecimal onHand(String store, String batch) {
        return jdbc.sql("""
                SELECT COALESCE(SUM(s.quantity), 0) FROM pharmacy.stock s JOIN pharmacy.store st ON st.id = s.store_id
                JOIN pharmacy.batch b ON b.id = s.batch_id WHERE st.code = :store AND b.batch_number = :batch
                """).param("store", store).param("batch", batch).query(BigDecimal.class).single();
    }
}
