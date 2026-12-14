package com.syncra.hims.patient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.patient.support.IntegrationTestSupport;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;

/**
 * Casualty: rapid registration (unidentified patients included, identified or merged later),
 * triage, transfer to an IPD bed or to theatre, and the medico-legal case register (immutable once
 * signed, amendments only, every step audited).
 */
class EmergencyIntegrationTest extends IntegrationTestSupport {

    private static final ZoneId IST = ZoneId.of("Asia/Kolkata");
    private static final String ADMIN_SUBJECT = "test.admin";

    @BeforeEach
    void staff() {
        doctorIn("EMER");
        doctorIn("ORTH");
        doctorIn("GMED");
        staffMember("test.nurse", "NURSE", "Test Casualty Nurse");
    }

    @Test
    void anUnidentifiedPatientIsTriagedExaminedForTheMlcIdentifiedAndTakenToTheatre() throws Exception {
        postJson("/api/v1/emergency/visits", Map.of("unidentified", true, "gender", "M", "arrivalMode", "AMBULANCE"), RECEPTION)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("DESCRIPTION_REQUIRED"));
        JsonNode registered = body(postJson("/api/v1/emergency/visits", Map.of("unidentified", true, "gender", "M",
                "ageYears", 35, "identificationNote", "Male, about 35, tattoo 'OM' on right forearm, blue shirt",
                "arrivalMode", "AMBULANCE", "broughtByName", "108 ambulance (EMT Suresh)",
                "chiefComplaint", "RTA, head injury, unconscious"), RECEPTION).andExpect(status().isCreated()));
        String id = registered.at("/summary/visit/id").asText();
        String url = "/api/v1/emergency/visits/" + id;
        assertThat(registered.at("/summary/visit/number").asText()).matches("ERV/\\d{2}-\\d{2}/\\d{6}");
        assertThat(registered.at("/summary/visit/patientName").asText()).isEqualTo("Unknown Male");
        assertThat(registered.at("/summary/visit/unidentified").asBoolean()).isTrue();
        assertThat(registered.at("/summary/visit/status").asText()).isEqualTo("WAITING");
        UUID encounter = UUID.fromString(registered.at("/summary/visit/encounterId").asText());
        assertThat(jdbc.sql("SELECT encounter_type FROM clinical.encounter WHERE id = :id").param("id", encounter)
                .query(String.class).single()).isEqualTo("EMERGENCY");

        // Triage is clinical; RED goes to the top of the board.
        Map<String, Object> triage = Map.of("category", "RED", "gcsEye", 2, "gcsVerbal", 2, "gcsMotor", 5,
                "mechanism", "Two-wheeler skid, no helmet", "reason", "GCS 9, scalp laceration, BP 90/60");
        postJson(url + "/triage", triage, RECEPTION).andExpect(status().isForbidden());
        postJson(url + "/triage", Map.of("category", "RED", "gcsEye", 2, "reason", "x"), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("GCS_INCOMPLETE"));
        postJson(url + "/triage", triage, NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.visit.triageCategory").value("RED"))
                .andExpect(jsonPath("$.summary.visit.gcs").value(9))
                .andExpect(jsonPath("$.triages[0].gcsTotal").value(9));
        JsonNode board = body(perform(get("/api/v1/emergency/board"), RECEPTION).andExpect(status().isOk()));
        assertThat(board.get(0).at("/visit/triageCategory").asText()).isEqualTo("RED");
        postJson(url + "/attend", Map.of(), asDoctor("EMER")).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.visit.status").value("IN_TREATMENT"))
                .andExpect(jsonPath("$.summary.visit.attendingDoctor").value("Dr Test EMER Physician"));

        // The medico-legal case: opened and signed by the examining doctor, final once signed.
        Map<String, Object> mlc = mlc(null);
        postJson(url + "/mlc", mlc, NURSE).andExpect(status().isForbidden());
        JsonNode opened = body(postJson(url + "/mlc", mlc, asDoctor("EMER")).andExpect(status().isCreated()));
        String mlcUrl = "/api/v1/emergency/mlc/" + opened.at("/mlc/id").asText();
        assertThat(opened.at("/mlc/number").asText()).matches("MLC/\\d{2}-\\d{2}/\\d{6}");
        assertThat(opened.at("/mlc/status").asText()).isEqualTo("DRAFT");
        assertThat(opened.get("injuries")).hasSize(2);
        assertThat(jdbc.sql("SELECT is_mlc FROM clinical.encounter WHERE id = :id").param("id", encounter)
                .query(Boolean.class).single()).isTrue();
        postJson(url + "/mlc", mlc, asDoctor("EMER")).andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("MLC_EXISTS"));
        postJson(mlcUrl + "/sign", Map.of(), asDoctor("EMER"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("POLICE_NOT_INFORMED"));
        putJson(mlcUrl, mlc(Instant.now().minusSeconds(300)), asDoctor("EMER")).andExpect(status().isOk())
                .andExpect(jsonPath("$.mlc.gdEntryNumber").value("GD 112/2026"));
        postJson(mlcUrl + "/sign", Map.of(), asDoctor("ORTH"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("NOT_EXAMINER"));
        postJson(mlcUrl + "/amendments", Map.of("reason", "x", "content", "y"), asDoctor("EMER"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("MLC_DRAFT"));
        postJson(mlcUrl + "/sign", Map.of(), asDoctor("EMER")).andExpect(status().isOk())
                .andExpect(jsonPath("$.mlc.status").value("SIGNED")).andExpect(jsonPath("$.mlc.signedAt").exists());
        putJson(mlcUrl, mlc(Instant.now().minusSeconds(300)), asDoctor("EMER"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("MLC_SIGNED"));
        postJson(mlcUrl + "/amendments", Map.of("reason", "CT head reported", "content",
                "Injury 1: linear fracture of the left parietal bone on CT: grievous"), asDoctor("ORTH"))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.amendments.length()").value(1));
        UUID mlcId = UUID.fromString(opened.at("/mlc/id").asText());
        assertThatThrownBy(() -> jdbc.sql("UPDATE emergency.mlc SET opinion = 'rewritten' WHERE id = :id").param("id", mlcId).update())
                .hasMessageContaining("immutable");

        // The register: reading a case is itself recorded; front desk staff cannot read it.
        perform(get("/api/v1/emergency/mlc?from=" + LocalDate.now(IST) + "&to=" + LocalDate.now(IST)), as(ADMIN_SUBJECT, "ADMINISTRATOR"))
                .andExpect(status().isOk()).andExpect(jsonPath("$[*].number", Matchers.hasItem(opened.at("/mlc/number").asText())));
        perform(get(mlcUrl), RECEPTION).andExpect(status().isForbidden());
        perform(get(mlcUrl), as(ADMIN_SUBJECT, "ADMINISTRATOR")).andExpect(status().isOk());
        List<String> trail = jdbc.sql("""
                SELECT action || ':' || COALESCE(details ->> 'action', '-') FROM audit.event_log
                WHERE entity_type = 'mlc' AND entity_id = :id ORDER BY id
                """).param("id", mlcId.toString()).query(String.class).list();
        assertThat(trail).contains("CREATE:opened", "UPDATE:edited", "UPDATE:signed", "UPDATE:amended", "READ:-");
        assertThat(jdbc.sql("SELECT count(*) FROM audit.event_log WHERE entity_type = 'mlc' AND entity_id = :id "
                + "AND details::text ~* 'Shivajinagar|parietal|helmet'").param("id", mlcId.toString()).query(Long.class).single()).isZero();

        // Identified later on the same UHID.
        postJson(url + "/identify", Map.of("firstName", "Mahesh", "lastName", "Patil", "gender", "M", "ageYears", 34,
                "mobile", randomMobile(), "city", "Pune"), RECEPTION).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.visit.patientName").value("Mahesh Patil"))
                .andExpect(jsonPath("$.summary.visit.unidentified").value(false));
        postJson(url + "/identify", Map.of("firstName", "X", "gender", "M"), RECEPTION)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("ALREADY_IDENTIFIED"));

        // To theatre: admitted (medico-legal) and booked in as an emergency case, in one step.
        Map<String, Object> theatre = new HashMap<>(Map.of("departmentCode", "ORTH", "admittingDoctorId", doctorIn("ORTH").toString(),
                "theatreCode", "OT-2", "procedure", "Debridement and suturing of scalp wound", "surgeonId", doctorIn("ORTH").toString(),
                "plannedAnaesthesia", "GA", "durationMinutes", 90));
        JsonNode sent = body(postJson(url + "/theatre", theatre, asDoctor("EMER")).andExpect(status().isOk()));
        assertThat(sent.at("/summary/visit/disposition").asText()).isEqualTo("SENT_TO_OT");
        assertThat(sent.at("/summary/visit/otBookingNumber").asText()).matches("OTB/.*");
        assertThat(sent.at("/summary/visit/admissionNumber").asText()).matches("ADM/.*");
        assertThat(jdbc.sql("""
                SELECT b.priority || ':' || e.is_mlc FROM ot.booking b JOIN clinical.encounter e ON e.id = b.encounter_id
                WHERE b.booking_number = :n
                """).param("n", sent.at("/summary/visit/otBookingNumber").asText()).query(String.class).single()).isEqualTo("EMERGENCY:true");
        assertThat(jdbc.sql("SELECT status FROM clinical.encounter WHERE id = :id").param("id", encounter).query(String.class).single())
                .isEqualTo("FINISHED");
        postJson(url + "/triage", triage, NURSE).andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("VISIT_CLOSED"));
    }

    @Test
    void anUnknownPatientFoundToBeRegisteredIsMergedAndAdmittedUnderTheirOwnUhid() throws Exception {
        JsonNode known = registerPatient("M", LocalDate.of(1970, 1, 15));
        String uhid = known.get("uhid").asText();
        JsonNode first = body(postJson("/api/v1/emergency/visits", Map.of("uhid", uhid, "arrivalMode", "WALK_IN",
                "chiefComplaint", "Chest pain"), RECEPTION).andExpect(status().isCreated()));
        postJson("/api/v1/emergency/visits", Map.of("uhid", uhid, "arrivalMode", "WALK_IN"), RECEPTION)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("ALREADY_IN_EMERGENCY"));
        String firstUrl = "/api/v1/emergency/visits/" + first.at("/summary/visit/id").asText();
        postJson(firstUrl + "/disposition", Map.of("disposition", "DISCHARGED"), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("NOT_TRIAGED"));
        postJson(firstUrl + "/triage", Map.of("category", "GREEN", "reason", "Musculoskeletal pain, ECG normal"), NURSE)
                .andExpect(status().isOk());
        postJson(firstUrl + "/disposition", Map.of("disposition", "REFERRED"), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("NOTE_REQUIRED"));
        postJson(firstUrl + "/disposition", Map.of("disposition", "DISCHARGED", "note", "Analgesics, review in OPD"), NURSE)
                .andExpect(status().isOk()).andExpect(jsonPath("$.summary.visit.status").value("DISPOSED"));

        // He comes back unconscious, unidentified; his family identifies him as the registered patient.
        JsonNode unknown = body(postJson("/api/v1/emergency/visits", Map.of("unidentified", true, "gender", "M",
                "identificationNote", "Elderly male, grey beard, found at bus stand", "arrivalMode", "POLICE"), RECEPTION)
                .andExpect(status().isCreated()));
        String url = "/api/v1/emergency/visits/" + unknown.at("/summary/visit/id").asText();
        postJson(url + "/merge", Map.of("uhid", uhid), RECEPTION).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.visit.mergedIntoUhid").value(uhid));
        postJson(url + "/merge", Map.of("uhid", uhid), RECEPTION)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("ALREADY_MERGED"));
        String unknownUhid = unknown.at("/summary/visit/uhid").asText();
        perform(get("/api/v1/patients/" + unknownUhid), RECEPTION).andExpect(status().isOk());
        postJson("/api/v1/emergency/visits", Map.of("uhid", unknownUhid, "arrivalMode", "WALK_IN"), RECEPTION)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("PATIENT_INACTIVE"));

        // Admitted from casualty into a bed, under the surviving UHID.
        postJson(url + "/triage", Map.of("category", "YELLOW", "reason", "Drowsy, sugar 42 mg/dL"), NURSE).andExpect(status().isOk());
        JsonNode admitted = body(postJson(url + "/admit", Map.of("departmentCode", "GMED", "admittingDoctorId",
                doctorIn("GMED").toString(), "bedCode", "GMW-12", "provisionalDiagnosis", "Hypoglycaemia"), asDoctor("EMER"))
                .andExpect(status().isOk()));
        assertThat(admitted.at("/summary/visit/disposition").asText()).isEqualTo("ADMITTED");
        assertThat(admitted.at("/summary/visit/bedCode").asText()).isEqualTo("GMW-12");
        assertThat(jdbc.sql("""
                SELECT p.uhid FROM ipd.admission a JOIN patient.patient p ON p.id = a.patient_id WHERE a.admission_number = :n
                """).param("n", admitted.at("/summary/visit/admissionNumber").asText()).query(String.class).single()).isEqualTo(uhid);

        // The day's register has both visits; the reception may read it.
        perform(get("/api/v1/emergency/visits?date=" + LocalDate.now(IST)), RECEPTION).andExpect(status().isOk())
                .andExpect(jsonPath("$[*].visit.id", Matchers.hasItems(first.at("/summary/visit/id").asText(),
                        unknown.at("/summary/visit/id").asText())));
        perform(get("/api/v1/emergency/board"), as("test.pharmacist", "PHARMACIST")).andExpect(status().isForbidden());
    }

    // ------------------------------------------------------------------ helpers

    private static Map<String, Object> mlc(Instant policeInformedAt) {
        Map<String, Object> mlc = new HashMap<>();
        mlc.put("caseType", "ROAD_ACCIDENT");
        mlc.put("incidentAt", Instant.now().minusSeconds(3600).toString());
        mlc.put("incidentPlace", "Near Shivajinagar flyover");
        mlc.put("broughtByName", "108 ambulance (EMT Suresh)");
        mlc.put("policeStation", "Shivajinagar Police Station");
        mlc.put("identificationMarks", "Tattoo 'OM' on right forearm");
        mlc.put("history", "Found unconscious after a two-wheeler skid; no helmet");
        mlc.put("injuries", List.of(
                Map.of("injuryType", "LACERATION", "bodySite", "Left parietal scalp", "size", "5 x 1 cm, bone deep",
                        "weapon", "BLUNT", "nature", "PENDING"),
                Map.of("injuryType", "ABRASION", "bodySite", "Right elbow", "size", "3 x 2 cm", "weapon", "BLUNT",
                        "nature", "SIMPLE")));
        if (policeInformedAt != null) {
            mlc.put("policeInformedAt", policeInformedAt.toString());
            mlc.put("policeInformedTo", "HC 1123, duty officer");
            mlc.put("gdEntryNumber", "GD 112/2026");
            mlc.put("examination", "GCS 9, left parietal laceration, pupils equal and reacting");
            mlc.put("opinion", "Injuries caused by blunt force, consistent with a road accident; nature of injury 1 pending CT");
        }
        return mlc;
    }

    private org.springframework.test.web.servlet.ResultActions putJson(String url, Object body,
            org.springframework.test.web.servlet.request.RequestPostProcessor caller) throws Exception {
        return perform(put(url).contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)), caller);
    }
}
