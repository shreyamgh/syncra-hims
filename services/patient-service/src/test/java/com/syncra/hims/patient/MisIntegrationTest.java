package com.syncra.hims.patient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.patient.support.IntegrationTestSupport;
import java.time.LocalDate;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/**
 * MIS dashboards over a fixed past week (5-11 Jan 2025): OPD footfall and waiting, bed
 * occupancy and turnover, disease surveillance. Aggregates only, for administrators and the MRD.
 */
class MisIntegrationTest extends IntegrationTestSupport {

    private static final RequestPostProcessor ADMIN = as("test.admin", "ADMINISTRATOR");
    private static final RequestPostProcessor MRD = as("test.mrd", "MRD_OFFICER");
    private static final String WEEK = "from=2025-01-05&to=2025-01-11";

    @Test
    void theWeekIsReportedInAggregateToAdministratorsAndTheMrdOnly() throws Exception {
        String surname = uniqueName("Misreport");
        UUID patient = jdbc.sql("""
                INSERT INTO patient.patient (first_name, last_name, gender, date_of_birth) VALUES ('Lata', :s, 'F', DATE '1960-03-03')
                RETURNING id
                """).param("s", surname).query(UUID.class).single();
        UUID doctor = doctorIn("PAED");
        // Three paediatric OPD tokens on 7 Jan, seen after 10, 20 and 30 minutes.
        for (int i = 1; i <= 3; i++) {
            UUID encounter = jdbc.sql("""
                    INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id, started_at)
                    SELECT :p, 'OPD', id, :d, TIMESTAMPTZ '2025-01-07 09:00+05:30' FROM core.department WHERE code = 'PAED'
                    RETURNING id
                    """).param("p", patient).param("d", doctor).query(UUID.class).single();
            jdbc.sql("""
                    INSERT INTO opd.visit (encounter_id, patient_id, department_id, doctor_id, visit_date, token_number, visit_type,
                                           queue_status, registered_at, consultation_started_at, completed_at)
                    SELECT :e, :p, id, :d, DATE '2025-01-07', :n, :type, 'COMPLETED', TIMESTAMPTZ '2025-01-07 09:00+05:30',
                           TIMESTAMPTZ '2025-01-07 09:00+05:30' + make_interval(mins => 10 * :n),
                           TIMESTAMPTZ '2025-01-07 09:00+05:30' + make_interval(mins => 10 * :n + 8)
                    FROM core.department WHERE code = 'PAED'
                    """).param("e", encounter).param("p", patient).param("d", doctor).param("n", i)
                    .param("type", i == 1 ? "FOLLOW_UP" : "NEW").update();
            // Each consultation coded: dengue twice, an upper respiratory infection once.
            jdbc.sql("""
                    INSERT INTO clinical.diagnosis (encounter_id, icd10_code, description, diagnosis_type, diagnosed_by, created_at)
                    VALUES (:e, :code, :d, 'FINAL', 'test', TIMESTAMPTZ '2025-01-07 10:00+05:30')
                    """).param("e", encounter).param("code", i < 3 ? "A90" : "J06.9")
                    .param("d", i < 3 ? "Dengue fever" : "Acute URI").update();
        }
        // A two-day stay in the female general ward, 6-8 Jan.
        UUID ipd = jdbc.sql("""
                INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, started_at)
                SELECT :p, 'IPD', id, TIMESTAMPTZ '2025-01-06 10:00+05:30' FROM core.department WHERE code = 'GMED' RETURNING id
                """).param("p", patient).query(UUID.class).single();
        UUID admission = jdbc.sql("""
                INSERT INTO ipd.admission (encounter_id, patient_id, department_id, admitting_doctor_id, admission_type,
                                           tariff_plan_id, admitted_at)
                SELECT :e, :p, d.id, :doc, 'EMERGENCY', tp.id, TIMESTAMPTZ '2025-01-06 10:00+05:30'
                FROM core.department d, billing.tariff_plan tp WHERE d.code = 'GMED' AND tp.is_default RETURNING id
                """).param("e", ipd).param("p", patient).param("doc", doctor).query(UUID.class).single();
        jdbc.sql("""
                INSERT INTO ipd.bed_assignment (admission_id, bed_id, assigned_at, released_at)
                SELECT :a, id, TIMESTAMPTZ '2025-01-06 10:00+05:30', TIMESTAMPTZ '2025-01-08 10:00+05:30'
                FROM ipd.bed WHERE bed_code = 'GFW-13'
                """).param("a", admission).update();
        jdbc.sql("""
                UPDATE ipd.admission SET status = 'DISCHARGED', discharged_at = TIMESTAMPTZ '2025-01-08 10:00+05:30' WHERE id = :a
                """).param("a", admission).update();

        // OPD: footfall by department and waiting (median 20 minutes).
        JsonNode opd = body(perform(get("/api/v1/mis/opd?" + WEEK), ADMIN).andExpect(status().isOk()));
        JsonNode paed = null;
        for (JsonNode d : opd.get("departments")) {
            if ("PAED".equals(d.get("departmentCode").asText())) {
                paed = d;
            }
        }
        assertThat(paed).isNotNull();
        assertThat(paed.get("visits").asLong()).isEqualTo(3);
        assertThat(paed.get("newVisits").asLong()).isEqualTo(2);
        assertThat(paed.get("medianWaitMinutes").decimalValue()).isEqualByComparingTo("20");
        assertThat(paed.get("avgConsultationMinutes").decimalValue()).isEqualByComparingTo("8");
        assertThat(opd.at("/period/days").asLong()).isEqualTo(7);

        // IPD: the ward's 48 bed-hours, one discharge after two days.
        JsonNode ipdReport = body(perform(get("/api/v1/mis/ipd?" + WEEK), MRD).andExpect(status().isOk()));
        assertThat(ipdReport.get("beds").asLong()).isEqualTo(50);
        assertThat(ipdReport.at("/totals/discharges").asLong()).isGreaterThanOrEqualTo(1);
        assertThat(ipdReport.at("/totals/alosDays").decimalValue()).isEqualByComparingTo("2.0");
        JsonNode female = null;
        for (JsonNode w : ipdReport.get("wards")) {
            if ("GFW".equals(w.at("/ward/wardCode").asText())) {
                female = w;
            }
        }
        assertThat(female).isNotNull();
        assertThat(female.get("bedDays").decimalValue()).isEqualByComparingTo("2.0");
        // 48 hours of 13 beds over 7 days: 2.2%.
        assertThat(female.get("occupancyPercent").decimalValue()).isEqualByComparingTo("2.2");
        assertThat(ipdReport.get("days")).hasSize(7);

        // Disease surveillance: categories, ICD-10 chapters, the notifiable flag.
        JsonNode epi = body(perform(get("/api/v1/mis/epidemiology?" + WEEK), ADMIN).andExpect(status().isOk()));
        assertThat(epi.at("/topCategories/0/icd10Category").asText()).isEqualTo("A90");
        assertThat(epi.at("/topCategories/0/count").asLong()).isEqualTo(2);
        assertThat(epi.at("/topCategories/0/notifiableCondition").asText()).isEqualTo("Dengue");
        assertThat(epi.at("/topCategories/0/chapter").asText()).isEqualTo("Infectious and parasitic diseases");
        assertThat(epi.at("/byChapter/Respiratory system").asLong()).isEqualTo(1);
        assertThat(epi.at("/notifiable/0/condition").asText()).isEqualTo("Dengue");
        assertThat(epi.get("weekly").findValuesAsText("icd10Category")).contains("A90", "J06");

        JsonNode revenue = body(perform(get("/api/v1/mis/revenue?" + WEEK), ADMIN).andExpect(status().isOk()));
        assertThat(revenue.get("net").decimalValue())
                .isEqualByComparingTo(revenue.get("collected").decimalValue().subtract(revenue.get("refunded").decimalValue()));
        assertThat(revenue.get("selfPay").decimalValue().add(revenue.get("payerSettled").decimalValue()))
                .isEqualByComparingTo(revenue.get("collected").decimalValue());

        // Nothing identifies a patient: no names, UHIDs or ids in any report.
        for (JsonNode report : new JsonNode[] {opd, ipdReport, epi, revenue}) {
            String text = report.toString();
            assertThat(text).doesNotContain(surname).doesNotContain(patient.toString()).doesNotContain("SYNC-").doesNotContain("\"uhid\"");
        }
        // Each read is audited with the report and period only.
        assertThat(jdbc.sql("""
                SELECT count(*) FROM audit.event_log WHERE entity_type = 'mis_report' AND patient_id IS NULL
                AND details ->> 'from' = '2025-01-05' AND details ->> 'to' = '2025-01-11'
                """).query(Long.class).single()).isGreaterThanOrEqualTo(4);

        perform(get("/api/v1/mis/opd?" + WEEK), asDoctor("PAED")).andExpect(status().isForbidden());
        perform(get("/api/v1/mis/revenue?" + WEEK), NURSE).andExpect(status().isForbidden());
        perform(get("/api/v1/mis/opd?from=2025-01-11&to=2025-01-05"), ADMIN)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("BAD_PERIOD"));
        perform(get("/api/v1/mis/opd?from=2023-01-01&to=" + LocalDate.of(2025, 1, 1)), ADMIN)
                .andExpect(status().isUnprocessableEntity());
    }
}
