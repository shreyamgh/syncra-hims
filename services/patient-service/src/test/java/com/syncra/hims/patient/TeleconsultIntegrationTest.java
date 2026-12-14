package com.syncra.hims.patient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.patient.support.IntegrationTestSupport;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.text.PDFTextStripper;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.request.RequestPostProcessor;

/**
 * m-Consultation: intake by a health worker (provisional registration, screening, severity with red
 * flags), the doctor's queue and video signalling, the prescription signed on the Doctor Desk and archived
 * as a PDF the patient's side downloads; the tele-desk's own requests, release back to the queue and
 * cancellation.
 */
class TeleconsultIntegrationTest extends IntegrationTestSupport {

    private static final String BASE = "/api/v1/teleconsult";
    private static final RequestPostProcessor ASHA = as("test.asha", "HEALTH_WORKER");
    private static final RequestPostProcessor OTHER_ASHA = as("test.asha2", "HEALTH_WORKER");

    @BeforeEach
    void staff() {
        doctorIn("GMED");
        doctorIn("PAED");
        staffMember("test.asha", "HEALTH_WORKER", "ASHA Test One");
        staffMember("test.asha2", "HEALTH_WORKER", "ASHA Test Two");
        staffMember("test.reception", "RECEPTIONIST", "Tele-desk Reception");
        staffMember("test.nurse", "NURSE", "Tele-desk Nurse");
    }

    @Test
    void aHealthWorkersRedFlagRequestIsSeenByVideoAndItsSignedPrescriptionArchivedAsAPdf() throws Exception {
        JsonNode config = body(perform(get(BASE + "/config"), ASHA).andExpect(status().isOk()));
        assertThat(config.get("screening")).hasSize(12);
        assertThat(config.at("/departments").findValuesAsText("code")).contains("GMED");
        assertThat(config.get("iceServers")).isEmpty();
        perform(get(BASE + "/config"), BILLING).andExpect(status().isForbidden());

        // Intake: not found by mobile, so registered provisionally (and not twice).
        String mobile = randomMobile();
        perform(get(BASE + "/patients?mobile=" + mobile), ASHA).andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(0));
        perform(get(BASE + "/patients?mobile=" + mobile + "&uhid=SYNC-20260101-0001"), ASHA)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("ONE_KEY"));
        Map<String, Object> newPatient = Map.of("firstName", "Kamla", "lastName", "Bai", "gender", "F", "ageYears", 52,
                "mobile", mobile, "village", "Rampur", "district", "Sehore", "state", "Madhya Pradesh");
        JsonNode patient = body(postJson(BASE + "/patients", newPatient, ASHA).andExpect(status().isCreated()));
        assertThat(patient.get("provisional").asBoolean()).isTrue();
        assertThat(patient.get("ageYears").asInt()).isBetween(51, 52);
        postJson(BASE + "/patients", newPatient, ASHA).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("POSSIBLE_DUPLICATE"))
                .andExpect(jsonPath("$.uhid").value(patient.get("uhid").asText()));
        perform(get(BASE + "/patients?mobile=" + mobile), ASHA).andExpect(jsonPath("$[0].uhid").value(patient.get("uhid").asText()));
        assertThat(jdbc.sql("SELECT registration_source FROM patient.patient WHERE uhid = :u")
                .param("u", patient.get("uhid").asText()).query(String.class).single()).isEqualTo("TELECONSULT");

        // The request: every screening question answered; a red flag rules out ROUTINE; the centre is named.
        Map<String, Object> request = request(patient.get("id").asText(), "ROUTINE", Map.of("BREATHLESS", true, "FEVER", true));
        request.put("source", "PATIENT");
        request.put("vitals", Map.of("spo2Percent", 92, "pulseBpm", 104, "temperatureC", 38.6));
        postJson(BASE + "/requests", Map.of("patientId", patient.get("id").asText(), "departmentCode", "GMED",
                "centreName", "HWC Rampur", "chiefComplaint", "Fever", "severity", "URGENT", "answers", Map.of("FEVER", true)), ASHA)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("SCREENING_INCOMPLETE"));
        postJson(BASE + "/requests", request, ASHA).andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("RED_FLAG_SEVERITY"))
                .andExpect(jsonPath("$.redFlags[0]").value("BREATHLESS"));
        request.put("severity", "URGENT");
        Map<String, Object> noCentre = new HashMap<>(request);
        noCentre.remove("centreName");
        postJson(BASE + "/requests", noCentre, ASHA).andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("CENTRE_REQUIRED"));
        JsonNode raised = body(postJson(BASE + "/requests", request, ASHA).andExpect(status().isCreated()));
        String id = raised.at("/summary/request/id").asText();
        String url = BASE + "/requests/" + id;
        assertThat(raised.at("/summary/request/number").asText()).matches("TCR/\\d{2}-\\d{2}/\\d{6}");
        assertThat(raised.at("/summary/request/source").asText()).isEqualTo("HEALTH_WORKER"); // a health worker raises as one
        assertThat(raised.at("/summary/request/redFlags").asInt()).isEqualTo(1);
        assertThat(raised.at("/summary/request/status").asText()).isEqualTo("WAITING");
        assertThat(raised.at("/summary/request/provisional").asBoolean()).isTrue();
        assertThat(raised.get("answers")).hasSize(12);
        UUID encounter = UUID.fromString(raised.at("/summary/request/encounterId").asText());
        assertThat(jdbc.sql("SELECT encounter_type || ':' || status FROM clinical.encounter WHERE id = :id")
                .param("id", encounter).query(String.class).single()).isEqualTo("TELE:PLANNED");
        assertThat(jdbc.sql("SELECT spo2_percent FROM clinical.vital_sign WHERE encounter_id = :id")
                .param("id", encounter).query(Integer.class).single()).isEqualTo(92);
        postJson(BASE + "/requests", request, ASHA).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("ALREADY_REQUESTED"));

        // Another health worker does not see it.
        perform(get(url), OTHER_ASHA).andExpect(status().isNotFound());
        perform(get(BASE + "/requests"), OTHER_ASHA).andExpect(status().isOk())
                .andExpect(jsonPath("$[*].request.id", Matchers.not(Matchers.hasItem(id))));
        perform(get(BASE + "/requests"), ASHA).andExpect(jsonPath("$[*].request.id", Matchers.hasItem(id)));

        // The doctor's queue; one doctor takes it.
        perform(get(BASE + "/queue?department=GMED"), NURSE).andExpect(status().isForbidden());
        perform(get(BASE + "/queue?department=GMED"), asDoctor("GMED")).andExpect(status().isOk())
                .andExpect(jsonPath("$[*].request.id", Matchers.hasItem(id)));
        postJson(url + "/signals", Map.of("kind", "offer", "payload", "{}"), asDoctor("GMED"))
                .andExpect(status().isNotFound()); // not this doctor's call (yet)
        postJson(url + "/start", Map.of(), asDoctor("GMED")).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.request.status").value("IN_CALL"))
                .andExpect(jsonPath("$.summary.request.doctorName").value("Dr Test GMED Physician"));
        postJson(url + "/start", Map.of(), asDoctor("PAED")).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("ALREADY_TAKEN"));
        assertThat(jdbc.sql("SELECT status FROM clinical.encounter WHERE id = :id").param("id", encounter)
                .query(String.class).single()).isEqualTo("IN_PROGRESS");

        // Video signalling: each side reads only the other's messages.
        String offer = "{\"type\":\"offer\",\"sdp\":\"v=0 test\"}";
        postJson(url + "/signals", Map.of("kind", "offer", "payload", offer), asDoctor("GMED")).andExpect(status().isCreated());
        JsonNode atSite = body(perform(get(url + "/signals?after=0"), ASHA).andExpect(status().isOk()));
        assertThat(atSite.get("status").asText()).isEqualTo("IN_CALL");
        assertThat(atSite.at("/signals/0/kind").asText()).isEqualTo("offer");
        assertThat(atSite.at("/signals/0/payload").asText()).isEqualTo(offer);
        perform(get(url + "/signals?after=0"), asDoctor("GMED")).andExpect(jsonPath("$.signals.length()").value(0));
        postJson(url + "/signals", Map.of("kind", "answer", "payload", "{\"type\":\"answer\"}"), ASHA).andExpect(status().isCreated());
        perform(get(url + "/signals?after=0"), asDoctor("GMED")).andExpect(jsonPath("$.signals[0].kind").value("answer"));
        perform(get(url + "/signals?after=0"), OTHER_ASHA).andExpect(status().isNotFound());

        // The prescription: never Schedule X by teleconsultation; signed on the consultation and filed as a PDF.
        postJson(url + "/complete", Map.of("outcome", "PRESCRIBED"), asDoctor("GMED"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("NO_PRESCRIPTION"));
        jdbc.sql("""
                INSERT INTO pharmacy.drug (code, brand_name, dosage_form, schedule) VALUES ('TST-SCHX', 'Test Schedule X', 'TABLET', 'X')
                ON CONFLICT (code) DO NOTHING
                """).update();
        UUID scheduleX = jdbc.sql("SELECT id FROM pharmacy.drug WHERE code = 'TST-SCHX'").query(UUID.class).single();
        String consultation = "/api/v1/emr/encounters/" + encounter + "/consultation";
        postJson(consultation, Map.of("completeVisit", false, "prescription", Map.of("items", List.of(
                Map.of("drugId", scheduleX.toString(), "drugText", "Test Schedule X 10 mg", "frequency", "OD")))), asDoctor("GMED"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("WORKFLOW_PRECONDITION"))
                .andExpect(jsonPath("$.detail", Matchers.containsString("Telemedicine Practice Guidelines")));
        Map<String, Object> signed = new LinkedHashMap<>();
        signed.put("completeVisit", false);
        signed.put("complaints", List.of(Map.of("description", "Fever with breathlessness", "durationValue", 3,
                "durationUnit", "DAYS", "chief", true)));
        signed.put("diagnoses", List.of(Map.of("description", "Community-acquired pneumonia", "icd10Code", "J18.9",
                "type", "PROVISIONAL", "primary", true)));
        signed.put("prescription", Map.of("advice", "Go to the PHC for a chest X-ray today. Return at once if breathing worsens.",
                "items", List.of(
                        Map.of("drugText", "Tab Amoxicillin-Clavulanate 625 mg", "dose", "1 tab", "route", "ORAL", "frequency", "BD",
                                "timing", "AFTER_FOOD", "durationDays", 5),
                        Map.of("drugText", "Tab Paracetamol 650 mg", "frequency", "SOS", "instructions", "For fever above 100 F"))));
        postJson(consultation, signed, asDoctor("GMED")).andExpect(status().isCreated())
                .andExpect(jsonPath("$.prescriptions[0].status").value("ISSUED"));
        postJson(url + "/release", Map.of(), asDoctor("GMED")).andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.code").value("ALREADY_PRESCRIBED"));

        JsonNode detail = body(perform(get(url), ASHA).andExpect(status().isOk()));
        assertThat(detail.at("/summary/documents")).hasSize(1);
        String document = detail.at("/summary/documents/0/id").asText();
        String sha256 = detail.at("/summary/documents/0/sha256").asText();
        perform(get(url + "/documents/" + document), OTHER_ASHA).andExpect(status().isNotFound());
        byte[] pdf = mvc.perform(get(url + "/documents/" + document).with(ASHA)).andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CONTENT_TYPE, MediaType.APPLICATION_PDF_VALUE))
                .andExpect(header().string("X-Content-SHA256", sha256))
                .andExpect(header().string(HttpHeaders.CONTENT_DISPOSITION, Matchers.containsString("attachment")))
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(new String(pdf, 0, 5)).isEqualTo("%PDF-");
        assertThat(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(pdf))).isEqualTo(sha256);
        try (PDDocument doc = Loader.loadPDF(pdf)) {
            String text = new PDFTextStripper().getText(doc).replaceAll("\\s+", " ");
            assertThat(text).contains("Prescription (teleconsultation)", "Dr Test GMED Physician", "Reg. No. TEST/GMED",
                    "Kamla Bai", patient.get("uhid").asText(), "Female", "Amoxicillin-Clavulanate 625 mg", "twice a day",
                    "for 5 days", "Community-acquired pneumonia (ICD-10 J18.9)", raised.at("/summary/request/number").asText(),
                    "Telemedicine Practice Guidelines 2020");
        }

        // Completed: the call's signalling is gone and the request is final.
        postJson(url + "/complete", Map.of("outcome", "PRESCRIBED", "note", "Review in 3 days by m-Consultation"), asDoctor("GMED"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.summary.request.status").value("COMPLETED"))
                .andExpect(jsonPath("$.summary.request.outcome").value("PRESCRIBED"));
        assertThat(jdbc.sql("SELECT status FROM clinical.encounter WHERE id = :id").param("id", encounter)
                .query(String.class).single()).isEqualTo("FINISHED");
        assertThat(jdbc.sql("SELECT count(*) FROM teleconsult.signal WHERE request_id = :id").param("id", UUID.fromString(id))
                .query(Long.class).single()).isZero();
        postJson(url + "/cancel", Map.of("reason", "late"), ASHA).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("REQUEST_CLOSED"));

        // Audited, without the complaint.
        List<String> trail = jdbc.sql("""
                SELECT action || ':' || entity_type FROM audit.event_log WHERE patient_id = :p ORDER BY id
                """).param("p", UUID.fromString(patient.get("id").asText())).query(String.class).list();
        assertThat(trail).contains("CREATE:patient", "CREATE:teleconsult_request", "UPDATE:teleconsult_request",
                "CREATE:encounter_document", "EXPORT:encounter_document", "READ:teleconsult_request");
        assertThat(jdbc.sql("SELECT count(*) FROM audit.event_log WHERE patient_id = :p AND details::text ~* 'breath|fever|Rampur'")
                .param("p", UUID.fromString(patient.get("id").asText())).query(Long.class).single()).isZero();

        // The front office completes the provisional record.
        JsonNode full = body(perform(get("/api/v1/patients/" + patient.get("uhid").asText()), RECEPTION).andExpect(status().isOk()));
        assertThat(full.get("provisional").asBoolean()).isTrue();
        Map<String, Object> update = patientBody("Kamla", "Bai", "F", java.time.LocalDate.of(1974, 3, 1), mobile);
        perform(put("/api/v1/patients/" + patient.get("uhid").asText()).header(HttpHeaders.IF_MATCH, "\"" + full.get("version").asLong() + "\"")
                .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(update)), RECEPTION)
                .andExpect(status().isOk()).andExpect(jsonPath("$.provisional").value(false));
    }

    @Test
    void theTeleDeskRaisesForACallerAndTheDoctorReturnsCompletesOrItIsCancelled() throws Exception {
        JsonNode known = registerPatient("M", java.time.LocalDate.of(1966, 8, 15));
        String uhid = known.get("uhid").asText();
        JsonNode found = body(perform(get(BASE + "/patients?uhid=" + uhid.toLowerCase()), RECEPTION).andExpect(status().isOk()));
        assertThat(found).hasSize(1);
        perform(get(BASE + "/patients?uhid=" + uhid), BILLING).andExpect(status().isForbidden());
        perform(get(BASE + "/patients?mobile=12345"), RECEPTION).andExpect(status().isUnprocessableEntity());

        Map<String, Object> request = request(known.get("id").asText(), "ROUTINE", Map.of("CHRONIC", true));
        request.remove("centreName");
        request.put("source", "PATIENT");
        request.put("chiefComplaint", "Sugar readings high for a week, on metformin");
        JsonNode raised = body(postJson(BASE + "/requests", request, RECEPTION).andExpect(status().isCreated()));
        String url = BASE + "/requests/" + raised.at("/summary/request/id").asText();
        assertThat(raised.at("/summary/request/source").asText()).isEqualTo("PATIENT");
        assertThat(raised.at("/summary/request/redFlags").asInt()).isZero();
        postJson(BASE + "/requests", request, NURSE).andExpect(status().isConflict());

        // Taken, then back to the queue (the patient's phone was unreachable).
        postJson(url + "/start", Map.of(), asDoctor("GMED")).andExpect(status().isOk());
        postJson(url + "/release", Map.of(), asDoctor("PAED")).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("NOT_YOUR_CONSULTATION"));
        postJson(url + "/cancel", Map.of("reason", "x"), RECEPTION).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("IN_CALL"));
        postJson(url + "/release", Map.of(), asDoctor("GMED")).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.request.status").value("WAITING"))
                .andExpect(jsonPath("$.summary.request.doctorId").doesNotExist());
        UUID encounter = UUID.fromString(raised.at("/summary/request/encounterId").asText());
        assertThat(jdbc.sql("SELECT status FROM clinical.encounter WHERE id = :id").param("id", encounter)
                .query(String.class).single()).isEqualTo("PLANNED");

        // Advice only; a hospital visit needs a note.
        postJson(url + "/start", Map.of(), asDoctor("PAED")).andExpect(status().isOk());
        postJson(url + "/complete", Map.of("outcome", "VISIT_HOSPITAL"), asDoctor("PAED"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("NOTE_REQUIRED"));
        postJson(url + "/complete", Map.of("outcome", "VISIT_HOSPITAL", "note", "Medicine OPD tomorrow with fasting sugar"),
                asDoctor("PAED")).andExpect(status().isOk()).andExpect(jsonPath("$.summary.request.outcome").value("VISIT_HOSPITAL"));

        // A new request is possible once the last one closed; withdrawn by the tele-desk.
        JsonNode again = body(postJson(BASE + "/requests", request, RECEPTION).andExpect(status().isCreated()));
        String againUrl = BASE + "/requests/" + again.at("/summary/request/id").asText();
        postJson(againUrl + "/cancel", Map.of("reason", " "), RECEPTION).andExpect(status().isBadRequest());
        postJson(againUrl + "/cancel", Map.of("reason", "Patient will come to the OPD instead"), RECEPTION)
                .andExpect(status().isOk()).andExpect(jsonPath("$.summary.request.status").value("CANCELLED"));
        assertThat(jdbc.sql("SELECT status FROM clinical.encounter WHERE id = :id")
                .param("id", UUID.fromString(again.at("/summary/request/encounterId").asText())).query(String.class).single())
                .isEqualTo("CANCELLED");
        postJson(againUrl + "/start", Map.of(), asDoctor("GMED")).andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("REQUEST_CLOSED"));
    }

    /** A complete request body: every screening question answered (false unless given). */
    private Map<String, Object> request(String patientId, String severity, Map<String, Boolean> yes) {
        Map<String, Boolean> answers = new LinkedHashMap<>();
        jdbc.sql("SELECT code FROM teleconsult.screening_question WHERE is_active").query(String.class).list()
                .forEach(code -> answers.put(code, yes.getOrDefault(code, false)));
        Map<String, Object> body = new HashMap<>();
        body.put("patientId", patientId);
        body.put("departmentCode", "GMED");
        body.put("centreName", "HWC Rampur");
        body.put("chiefComplaint", "Fever for 3 days, now breathless on walking");
        body.put("symptomDays", 3);
        body.put("severity", severity);
        body.put("answers", answers);
        return body;
    }
}
