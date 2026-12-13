package com.syncra.hims.patient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.patient.support.IntegrationTestSupport;
import java.time.Instant;
import java.time.LocalDate;
import java.time.temporal.ChronoUnit;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/**
 * The nursing station's inpatient chart: medication administration record (MAR) and the
 * structured discharge summary, against the real schema and its triggers.
 */
class InpatientCareIntegrationTest extends IntegrationTestSupport {

    private static final RequestPostProcessor WARD_NURSE = as("test.ward.nurse", "NURSE");

    @BeforeEach
    void staff() {
        staffMember("test.ward.nurse", "NURSE", "Asha Ward Nurse");
        doctorIn("GMED");
        doctorIn("PAED");
    }

    // ------------------------------------------------------------------ MAR

    @Test
    void chartsDosesAgainstInpatientPrescriptionsAndGuardsRepeatsAndMistakes() throws Exception {
        JsonNode patient = registerPatient("M", LocalDate.of(1961, 4, 4));
        JsonNode admission = admit(patient, "GMW-10");
        String mar = "/api/v1/ipd/admissions/" + admission.get("admissionId").asText() + "/mar";
        prescribe(admission, List.of(
                item("Ceftriaxone 1 g injection", "1 g", "IV", "BD", 5),
                item("Paracetamol 650 mg tablet", "1 tab", "ORAL", "SOS", null)));

        JsonNode record = body(perform(get(mar), WARD_NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.stayOpen").value(true))
                .andExpect(jsonPath("$.items.length()").value(2))
                .andExpect(jsonPath("$.items[0].drugText").value("Ceftriaxone 1 g injection"))
                .andExpect(jsonPath("$.items[0].active").value(true))
                .andExpect(jsonPath("$.items[0].endsOn").exists())
                .andExpect(jsonPath("$.items[1].endsOn").doesNotExist())
                .andExpect(jsonPath("$.items[0].administrations.length()").value(0)));
        String ceftriaxone = record.get("items").get(0).get("prescriptionItemId").asText();

        JsonNode first = body(postJson(mar, Map.of("prescriptionItemId", ceftriaxone, "status", "GIVEN"), WARD_NURSE)
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.status").value("GIVEN"))
                .andExpect(jsonPath("$.doseGiven").value("1 g"))
                .andExpect(jsonPath("$.route").value("IV"))
                .andExpect(jsonPath("$.administeredBy").value("Asha Ward Nurse"))
                .andExpect(jsonPath("$.recordedBy").value("test.ward.nurse")));

        // A second dose within the hour is challenged, then accepted when confirmed.
        postJson(mar, Map.of("prescriptionItemId", ceftriaxone, "status", "GIVEN"), WARD_NURSE)
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("REPEAT_DOSE"))
                .andExpect(jsonPath("$.lastGivenAt").exists());
        JsonNode repeat = body(postJson(mar + "?confirmRepeat=true",
                Map.of("prescriptionItemId", ceftriaxone, "status", "GIVEN"), WARD_NURSE)
                .andExpect(status().isCreated()));

        postJson(mar, Map.of("prescriptionItemId", ceftriaxone, "status", "HELD"), WARD_NURSE)
                .andExpect(status().isBadRequest());
        postJson(mar, Map.of("prescriptionItemId", ceftriaxone, "status", "GIVEN",
                "administeredAt", Instant.now().plus(2, ChronoUnit.HOURS).toString()), WARD_NURSE)
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("FUTURE_DOSE"));
        postJson(mar, Map.of("prescriptionItemId", UUID.randomUUID().toString(), "status", "GIVEN"), WARD_NURSE)
                .andExpect(status().isNotFound());

        String inError = mar + "/" + repeat.get("id").asText() + "/entered-in-error";
        postJson(inError, Map.of("reason", "Charted twice by mistake"), WARD_NURSE)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.enteredInError").value(true))
                .andExpect(jsonPath("$.errorReason").value("Charted twice by mistake"));
        postJson(inError, Map.of("reason", "Again"), WARD_NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("ALREADY_IN_ERROR"));

        perform(get(mar), WARD_NURSE)
                .andExpect(jsonPath("$.items[0].administrations.length()").value(2))
                .andExpect(jsonPath("$.items[0].administrations[0].id").value(first.get("id").asText()))
                .andExpect(jsonPath("$.items[0].administrations[1].enteredInError").value(true))
                .andExpect(jsonPath("$.items[0].lastGivenAt").value(Matchers.notNullValue()));
        perform(get(mar), RECEPTION).andExpect(status().isForbidden());

        // Charting is audited by trigger: two doses and one correction, attributed to the nurse.
        Long audited = jdbc.sql("""
                SELECT count(*) FROM audit.event_log
                WHERE entity_type = 'medication_administration' AND actor = 'test.ward.nurse' AND patient_id = :p
                """).param("p", UUID.fromString(patient.get("id").asText())).query(Long.class).single();
        assertThat(audited).isEqualTo(3L);
        UUID doseId = UUID.fromString(first.get("id").asText());
        assertThatThrownBy(() -> jdbc.sql("UPDATE clinical.medication_administration SET dose_given = '2 g' WHERE id = :id")
                .param("id", doseId).update())
                .hasMessageContaining("cannot be changed");

        // Once the stay ends the record is closed.
        postJson("/api/v1/ipd/admissions/" + admission.get("admissionId").asText() + "/discharge",
                Map.of("outcome", "DISCHARGED"), WARD_NURSE).andExpect(status().isOk());
        postJson(mar, Map.of("prescriptionItemId", ceftriaxone, "status", "GIVEN"), WARD_NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("STAY_CLOSED"));
        perform(get(mar), WARD_NURSE).andExpect(jsonPath("$.stayOpen").value(false))
                .andExpect(jsonPath("$.items[0].active").value(false));
    }

    // ------------------------------------------------------------------ discharge summary

    @Test
    void doctorDraftsSignsAndAmendsAStructuredDischargeSummary() throws Exception {
        JsonNode patient = registerPatient("M", LocalDate.of(1955, 5, 5));
        JsonNode admission = admit(patient, "GMW-11");
        String url = "/api/v1/ipd/admissions/" + admission.get("admissionId").asText() + "/discharge-summary";
        String encounterId = admission.get("encounterId").asText();
        prescribe(admission, List.of(item("Amoxicillin 500 mg capsule", "1 cap", "ORAL", "TDS", 7)));

        perform(get(url), asDoctor("GMED")).andExpect(status().isOk())
                .andExpect(jsonPath("$.current").doesNotExist())
                .andExpect(jsonPath("$.suggestions.diagnoses[0].description").value("Pneumonia, for evaluation"))
                .andExpect(jsonPath("$.suggestions.medications[0].drugText").value("Amoxicillin 500 mg capsule"))
                .andExpect(jsonPath("$.suggestions.medications[0].frequency").value("TDS"));

        Map<String, Object> sections = new LinkedHashMap<>();
        sections.put("finalDiagnoses", List.of(Map.of("description", "Community-acquired pneumonia",
                "icd10Code", "j18.9", "primary", true)));
        sections.put("procedures", List.of(Map.of("name", "Chest X-ray", "performedOn", LocalDate.now().toString())));
        sections.put("dischargeMedications", List.of(Map.of("drugText", "Amoxicillin 500 mg capsule", "dose", "1 cap",
                "route", "ORAL", "frequency", "TDS", "durationDays", 5, "instructions", "After food")));
        perform(json(put(url), sections), asDoctor("GMED"))
                .andExpect(status().isOk())
                .andExpect(header().string("ETag", "\"0\""))
                .andExpect(jsonPath("$.current.status").value("DRAFT"))
                .andExpect(jsonPath("$.current.sections.finalDiagnoses[0].icd10Code").value("J18.9"))
                .andExpect(jsonPath("$.missing", Matchers.containsInAnyOrder("hospitalCourse", "followUpAdvice")));

        perform(post(url + "/sign").header("If-Match", "\"0\""), asDoctor("GMED"))
                .andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("SUMMARY_INCOMPLETE"))
                .andExpect(jsonPath("$.missing", Matchers.hasItem("hospitalCourse")));
        perform(json(put(url), sections), asDoctor("GMED"))
                .andExpect(status().isPreconditionRequired());
        perform(json(put(url), sections), asDoctor("PAED"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("DRAFT_BY_ANOTHER_DOCTOR"));
        perform(json(put(url), sections), WARD_NURSE).andExpect(status().isForbidden());

        sections.put("hospitalCourse", "Admitted with fever and cough. Improved on IV antibiotics; afebrile for 48 hours.");
        sections.put("conditionAtDischarge", "Stable");
        sections.put("followUpAdvice", "Complete the antibiotic course. Return if fever recurs.");
        sections.put("followUpDate", LocalDate.now().plusDays(7).toString());
        perform(json(put(url), sections).header("If-Match", "\"0\""), asDoctor("GMED"))
                .andExpect(status().isOk())
                .andExpect(header().string("ETag", "\"1\""))
                .andExpect(jsonPath("$.missing.length()").value(0));

        // The generic note editor cannot change or sign a structured summary.
        String noteId = body(perform(get(url), asDoctor("GMED"))).get("current").get("noteId").asText();
        perform(json(put("/api/v1/emr/encounters/" + encounterId + "/notes/" + noteId), Map.of("content", "x"))
                .header("If-Match", "\"1\""), asDoctor("GMED"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("STRUCTURED_SUMMARY"));
        perform(post("/api/v1/emr/encounters/" + encounterId + "/notes/" + noteId + "/sign"), asDoctor("GMED"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("STRUCTURED_SUMMARY"));

        perform(post(url + "/sign").header("If-Match", "\"0\""), asDoctor("GMED"))
                .andExpect(status().isPreconditionFailed());
        perform(post(url + "/sign").header("If-Match", "\"1\""), asDoctor("GMED"))
                .andExpect(status().isOk())
                .andExpect(header().doesNotExist("ETag"))
                .andExpect(jsonPath("$.current.status").value("SIGNED"))
                .andExpect(jsonPath("$.current.signedAt").exists())
                .andExpect(jsonPath("$.current.content").value(Matchers.containsString("Final diagnoses")))
                .andExpect(jsonPath("$.current.content").value(Matchers.containsString("ICD-10 J18.9")))
                .andExpect(jsonPath("$.current.content").value(Matchers.containsString("Amoxicillin 500 mg capsule - 1 cap, oral, TDS, 5 days")));

        // Signing recorded the final diagnosis on the encounter; the note is immutable.
        UUID encounter = UUID.fromString(encounterId);
        assertThat(finalDiagnoses(encounter)).isEqualTo(1L);
        assertThat(jdbc.sql("""
                SELECT is_primary FROM clinical.diagnosis WHERE encounter_id = :e AND diagnosis_type = 'FINAL'
                """).param("e", encounter).query(Boolean.class).single()).isTrue();
        UUID signedId = UUID.fromString(noteId);
        assertThatThrownBy(() -> jdbc.sql("UPDATE clinical.clinical_note SET sections = '{}'::jsonb WHERE id = :id")
                .param("id", signedId).update())
                .hasMessageContaining("immutable");

        // Death after the summary was signed: the stay closes as EXPIRED and the bed goes to cleaning.
        String admissionUrl = "/api/v1/ipd/admissions/" + admission.get("admissionId").asText();
        postJson(admissionUrl + "/discharge-initiation", Map.of(), asDoctor("GMED"))
                .andExpect(jsonPath("$.status").value("DISCHARGE_INITIATED"));
        postJson(admissionUrl + "/discharge", Map.of("outcome", "EXPIRED"), asDoctor("GMED"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("EXPIRED"));
        assertThat(jdbc.sql("SELECT status FROM ipd.bed WHERE bed_code = 'GMW-11'").query(String.class).single())
                .isEqualTo("CLEANING");

        // An amendment after the stay: a new version amending the signed one, diagnoses not repeated.
        sections.put("hospitalCourse", "Admitted with fever and cough. Deteriorated on day 3 despite treatment.");
        sections.put("conditionAtDischarge", "Expired");
        perform(json(put(url), sections), asDoctor("GMED"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.current.status").value("DRAFT"))
                .andExpect(jsonPath("$.current.amendsNoteId").value(noteId));
        perform(post(url + "/sign").header("If-Match", "\"0\""), asDoctor("GMED"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.current.content").value(Matchers.containsString("discharged")))
                .andExpect(jsonPath("$.history.length()").value(2))
                .andExpect(jsonPath("$.history[0].status").value("SIGNED"));
        assertThat(finalDiagnoses(encounter)).isEqualTo(1L);
    }

    @Test
    void theBedIsReleasedBeforeTheStayCloses() throws Exception {
        JsonNode patient = registerPatient("F", LocalDate.of(1988, 8, 8));
        JsonNode admission = admit(patient, "GFW-08");
        UUID admissionId = UUID.fromString(admission.get("admissionId").asText());
        assertThatThrownBy(() -> jdbc.sql("""
                UPDATE ipd.admission SET status = 'DISCHARGED', discharged_at = now() WHERE id = :id
                """).param("id", admissionId).update())
                .hasMessageContaining("still occupies a bed");
        postJson("/api/v1/ipd/admissions/" + admissionId + "/discharge", Map.of("outcome", "DISCHARGED"), WARD_NURSE)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.currentBed").doesNotExist());
        assertThat(jdbc.sql("""
                SELECT count(*) FROM ipd.bed_assignment WHERE admission_id = :id AND released_at IS NULL
                """).param("id", admissionId).query(Long.class).single()).isZero();
    }

    // ------------------------------------------------------------------ helpers

    private JsonNode admit(JsonNode patient, String bedCode) throws Exception {
        Map<String, Object> body = new HashMap<>();
        body.put("uhid", patient.get("uhid").asText());
        body.put("departmentCode", "GMED");
        body.put("admittingDoctorId", doctorIn("GMED").toString());
        body.put("admissionType", "EMERGENCY");
        body.put("provisionalDiagnosis", "Pneumonia, for evaluation");
        body.put("bedCode", bedCode);
        return body(postJson("/api/v1/ipd/admissions", body, RECEPTION).andExpect(status().isCreated()));
    }

    /** The doctor orders inpatient medicines by signing a prescription into the stay's encounter. */
    private void prescribe(JsonNode admission, List<Map<String, Object>> items) throws Exception {
        Map<String, Object> request = new HashMap<>();
        request.put("prescription", Map.of("items", items));
        request.put("completeVisit", false);
        postJson("/api/v1/emr/encounters/" + admission.get("encounterId").asText() + "/consultation", request,
                asDoctor("GMED")).andExpect(status().isCreated());
    }

    private static Map<String, Object> item(String drug, String dose, String route, String frequency, Integer days) {
        Map<String, Object> item = new HashMap<>();
        item.put("drugText", drug);
        item.put("dose", dose);
        item.put("route", route);
        item.put("frequency", frequency);
        if (days != null) {
            item.put("durationDays", days);
        }
        return item;
    }

    private MockHttpServletRequestBuilder json(MockHttpServletRequestBuilder request, Object body) throws Exception {
        return request.contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body));
    }

    private Long finalDiagnoses(UUID encounter) {
        return jdbc.sql("""
                SELECT count(*) FROM clinical.diagnosis
                WHERE encounter_id = :e AND diagnosis_type = 'FINAL' AND icd10_code = 'J18.9' AND NOT is_entered_in_error
                """).param("e", encounter).query(Long.class).single();
    }
}
