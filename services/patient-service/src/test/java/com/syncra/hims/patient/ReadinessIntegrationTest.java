package com.syncra.hims.patient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.patient.support.IntegrationTestSupport;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/**
 * Go-live readiness: the drug-safety knowledge base and the lab reference intervals must be
 * signed off by the hospital. The software reports their state and records sign-offs; it never
 * marks anything reviewed by itself.
 */
class ReadinessIntegrationTest extends IntegrationTestSupport {

    private static final RequestPostProcessor ADMIN = as("test.admin", "ADMINISTRATOR");
    private static final RequestPostProcessor LAB = as("test.lab", "LAB_TECHNICIAN");
    private static final RequestPostProcessor PHARMACIST = as("test.pharmacist", "PHARMACIST");

    private static final Map<String, Object> SIGN_OFF = Map.of("signatoryName", "Dr Meena Kulkarni",
            "signatoryDesignation", "Laboratory Director (MD Pathology)",
            "authorityReference", "LAB-QM-07 v3: reference interval verification report, Dec 2026", "attested", true);

    @AfterEach
    void restore() {
        UPSTREAMS.kbReviewed(false);
        UPSTREAMS.cdssDown(false);
    }

    @Test
    void nothingIsReadyUntilThePharmacistAndTheLaboratorySignOff() throws Exception {
        JsonNode before = body(perform(get("/api/v1/emr/readiness"), LAB)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.ready").value(false))
                .andExpect(jsonPath("$.cdss.status").value("NOT_REVIEWED"))
                .andExpect(jsonPath("$.cdss.version").value("test-kb-1"))
                .andExpect(jsonPath("$.cdss.howTo").value(org.hamcrest.Matchers.containsString("\"reviewed\": true"))));
        assertThat(before.at("/labRanges/parameters").asInt()).isGreaterThanOrEqualTo(15);
        assertThat(before.at("/labRanges/withoutLoinc").asInt()).isZero();
        perform(get("/api/v1/emr/readiness"), PHARMACIST).andExpect(status().isOk());
        perform(get("/api/v1/emr/readiness"), RECEPTION).andExpect(status().isForbidden());

        // Only an administrator records the laboratory director's sign-off, and only with the attestation.
        postJson("/api/v1/emr/readiness/lab-ranges/sign-off", SIGN_OFF, LAB).andExpect(status().isForbidden());
        Map<String, Object> unattested = new java.util.HashMap<>(SIGN_OFF);
        unattested.put("attested", false);
        postJson("/api/v1/emr/readiness/lab-ranges/sign-off", unattested, ADMIN)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("ATTESTATION_REQUIRED"));

        int audited = jdbc.sql("SELECT count(*) FROM audit.event_log WHERE entity_type = 'lab_range_signoff'")
                .query(Integer.class).single();
        JsonNode signed = body(postJson("/api/v1/emr/readiness/lab-ranges/sign-off", SIGN_OFF, ADMIN)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.labRanges.status").value("SIGNED_OFF"))
                .andExpect(jsonPath("$.labRanges.latest.signatoryName").value("Dr Meena Kulkarni"))
                .andExpect(jsonPath("$.labRanges.latest.recordedBy").value("test.admin"))
                .andExpect(jsonPath("$.labRanges.latest.current").value(true))
                // The knowledge base is still the unreviewed starter set: not ready.
                .andExpect(jsonPath("$.ready").value(false)));
        assertThat(signed.at("/labRanges/latest/parameters").asInt()).isEqualTo(before.at("/labRanges/parameters").asInt());
        assertThat(jdbc.sql("SELECT count(*) FROM audit.event_log WHERE entity_type = 'lab_range_signoff'")
                .query(Integer.class).single()).isEqualTo(audited + 1);
        // The database stamps what was signed: never the fingerprint the caller sends.
        assertThat(jdbc.sql("SELECT fingerprint = clinical.lab_range_fingerprint() FROM clinical.lab_range_signoff "
                + "ORDER BY recorded_at DESC LIMIT 1").query(Boolean.class).single()).isTrue();

        // Changing any interval re-opens the sign-off; the old one stays on record.
        jdbc.sql("""
                UPDATE clinical.lab_analyte SET ref_high = 1.25 WHERE code = 'CREAT'
                  AND service_id = (SELECT id FROM billing.service WHERE code = 'LAB-RFT')
                """).update();
        try {
            perform(get("/api/v1/emr/readiness"), ADMIN)
                    .andExpect(jsonPath("$.labRanges.status").value("CHANGED_SINCE_SIGN_OFF"))
                    .andExpect(jsonPath("$.labRanges.latest.current").value(false));
            postJson("/api/v1/emr/readiness/lab-ranges/sign-off", SIGN_OFF, ADMIN)
                    .andExpect(jsonPath("$.labRanges.status").value("SIGNED_OFF"))
                    .andExpect(jsonPath("$.labRanges.history.length()").value(org.hamcrest.Matchers.greaterThanOrEqualTo(2)));

            // Ready once the pharmacist's reviewed knowledge base is loaded as well.
            UPSTREAMS.kbReviewed(true);
            perform(get("/api/v1/emr/readiness"), ADMIN)
                    .andExpect(jsonPath("$.cdss.status").value("REVIEWED"))
                    .andExpect(jsonPath("$.cdss.version").value("hospital-2027.1"))
                    .andExpect(jsonPath("$.ready").value(true));
            UPSTREAMS.cdssDown(true);
            perform(get("/api/v1/emr/readiness"), ADMIN)
                    .andExpect(jsonPath("$.cdss.status").value("UNAVAILABLE"))
                    .andExpect(jsonPath("$.ready").value(false));
        } finally {
            jdbc.sql("""
                    UPDATE clinical.lab_analyte SET ref_high = 1.3 WHERE code = 'CREAT'
                      AND service_id = (SELECT id FROM billing.service WHERE code = 'LAB-RFT')
                    """).update();
        }
    }
}
