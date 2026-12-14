package com.syncra.hims.patient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.patient.support.IntegrationTestSupport;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.temporal.ChronoUnit;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.ResultActions;

/**
 * Operation theatre: slots without overlap (SYN03), the PAC gate (SYN04), theatre records final
 * once signed, consumables during surgery, and the role split between the OT floor and doctors.
 */
class OtIntegrationTest extends IntegrationTestSupport {

    private static final ZoneId IST = ZoneId.of("Asia/Kolkata");

    private UUID surgeon;
    private UUID anaesthetist;

    @BeforeEach
    void team() {
        surgeon = doctorIn("GSUR");
        anaesthetist = doctorIn("ANES");
        staffMember("test.nurse", "NURSE", "Test OT Nurse");
    }

    @Test
    void aSurgeryIsBookedClearedOperatedOnAndClosedWithItsRecords() throws Exception {
        UUID admission = admitWithoutBed("F");
        Instant start = LocalDate.now(IST).plusDays(3).atTime(9, 0).atZone(IST).toInstant();
        JsonNode booked = body(book(admission, "OT-1", surgeon, start, 120, NURSE).andExpect(status().isCreated()));
        String id = booked.at("/summary/booking/id").asText();
        String url = "/api/v1/ot/bookings/" + id;
        assertThat(booked.at("/summary/booking/number").asText()).matches("OTB/\\d{2}-\\d{2}/\\d{6}");
        assertThat(booked.at("/summary/booking/status").asText()).isEqualTo("SCHEDULED");
        assertThat(booked.at("/summary/pacClears").asBoolean()).isFalse();

        // No double-booking: the theatre, the surgeon (in the other theatre) and the patient.
        UUID other = admitWithoutBed("M");
        book(other, "OT-1", doctorIn("ORTH"), start.plus(1, ChronoUnit.HOURS), 60, NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("SLOT_UNAVAILABLE"))
                .andExpect(jsonPath("$.detail").value(Matchers.startsWith("Operation Theatre 1 (Major) is booked")));
        book(other, "OT-2", surgeon, start.plus(30, ChronoUnit.MINUTES), 60, NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.detail").value(Matchers.startsWith("The surgeon is operating")));
        book(admission, "OT-2", doctorIn("ORTH"), start.plus(30, ChronoUnit.MINUTES), 60, NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.detail").value(Matchers.startsWith("The patient is booked")));
        book(other, "OT-1", doctorIn("ORTH"), start.plus(2, ChronoUnit.HOURS), 60, NURSE).andExpect(status().isCreated());
        book(admission, "OT-1", surgeon, start, 120, RECEPTION).andExpect(status().isForbidden());

        // The day's board shows it, uncleared.
        perform(get("/api/v1/ot/bookings?date=" + LocalDate.now(IST).plusDays(3)), NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$[?(@.booking.id == '" + id + "')].pacClears").value(Matchers.hasItem(false)));

        // The PAC gate.
        postJson(url + "/start", Map.of(), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("WORKFLOW_PRECONDITION"))
                .andExpect(jsonPath("$.detail").value(Matchers.containsString("pre-anaesthesia clearance")));
        postJson(url + "/pac", pac("FIT", true), NURSE).andExpect(status().isForbidden());
        postJson(url + "/pac", pac("FIT", false), asDoctor("ANES"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("PAC_INCOMPLETE"));
        Map<String, Object> deferred = pac("DEFERRED", true);
        deferred.put("riskNote", "HbA1c 11.2: control sugars first");
        postJson(url + "/pac", deferred, asDoctor("ANES")).andExpect(status().isCreated())
                .andExpect(jsonPath("$.summary.pacClears").value(false));
        postJson(url + "/start", Map.of(), NURSE).andExpect(status().isUnprocessableEntity())
                .andExpect(jsonPath("$.detail").value(Matchers.containsString("deferred")));
        JsonNode cleared = body(postJson(url + "/pac", pac("FIT", true), asDoctor("ANES")).andExpect(status().isCreated()));
        assertThat(cleared.at("/summary/pacClears").asBoolean()).isTrue();
        assertThat(cleared.get("pacs")).hasSize(2);
        assertThat(cleared.at("/pacs/0/outcome").asText()).as("latest first").isEqualTo("FIT");

        // Surgery: wheels in, consumables (theatre items only), times.
        postJson(url + "/start", Map.of(), NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.booking.status").value("IN_PROGRESS"));
        postJson(url + "/pac", pac("FIT", true), asDoctor("ANES")).andExpect(status().isConflict());
        postJson(url + "/consumables", Map.of("serviceCode", "LAB-CBC", "quantity", 1), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("UNKNOWN_CONSUMABLE"));
        postJson(url + "/consumables", Map.of("serviceCode", "CNS-SUT", "quantity", 2), NURSE).andExpect(status().isCreated());
        JsonNode withGloves = body(postJson(url + "/consumables", Map.of("serviceCode", "cns-glv", "quantity", 4), NURSE)
                .andExpect(status().isCreated()));
        assertThat(withGloves.get("consumables")).hasSize(2);
        String gloves = withGloves.at("/consumables/1/id").asText();
        perform(delete(url + "/consumables/" + gloves), NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.consumables.length()").value(1));
        perform(put(url + "/times").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("incisionAt", Instant.now().minusSeconds(3600).toString()))), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("BAD_TIMELINE"));
        perform(put(url + "/times").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("incisionAt", Instant.now().toString()))), NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.booking.incisionAt").exists());

        // The anaesthesia record: signed only once complete; final once signed.
        Map<String, Object> anaesthesia = new HashMap<>(Map.of("technique", "SPINAL", "airway", "Natural airway, O2 by mask",
                "startedAt", Instant.now().minusSeconds(600).toString(), "sign", true));
        putJson(url + "/anaesthesia", anaesthesia, asDoctor("ANES"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("END_REQUIRED"));
        anaesthesia.put("endedAt", Instant.now().toString());
        anaesthesia.put("aldreteScore", 9);
        putJson(url + "/anaesthesia", anaesthesia, asDoctor("ANES")).andExpect(status().isOk())
                .andExpect(jsonPath("$.anaesthesia.signedAt").exists())
                .andExpect(jsonPath("$.summary.booking.anaesthetistId").value(anaesthetist.toString()));
        putJson(url + "/anaesthesia", anaesthesia, asDoctor("ANES"))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("RECORD_LOCKED"));

        // Surgery closes only on the surgeon's signed record, after the WHO checklist.
        postJson(url + "/complete", Map.of(), NURSE)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.detail").value(Matchers.containsString("intra-operative record")));
        Map<String, Object> intraop = new HashMap<>(Map.of("procedurePerformed", "Open appendicectomy", "findings",
                "Inflamed retrocaecal appendix, no perforation", "specimens", "Appendix for histopathology", "signInDone", true,
                "timeOutDone", true, "signOutDone", false, "countsCorrect", true, "sign", true));
        putJson(url + "/intraop", intraop, asDoctor("GSUR"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("CHECKLIST_INCOMPLETE"));
        intraop.put("signOutDone", true);
        intraop.put("countsCorrect", false);
        putJson(url + "/intraop", intraop, asDoctor("GSUR"))
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("COUNT_DISCREPANCY"));
        intraop.put("countsCorrect", true);
        putJson(url + "/intraop", intraop, NURSE).andExpect(status().isForbidden());
        putJson(url + "/intraop", intraop, asDoctor("GSUR")).andExpect(status().isOk())
                .andExpect(jsonPath("$.intraop.signedAt").exists())
                .andExpect(jsonPath("$.summary.booking.intraopSigned").value(true));
        postJson(url + "/amendments", Map.of("recordKind", "INTRAOP", "reason", "Drain omitted",
                "content", "Corrugated drain left in the right iliac fossa"), asDoctor("GSUR"))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.amendments[0].reason").value("Drain omitted"));

        JsonNode done = body(postJson(url + "/complete", Map.of(), NURSE).andExpect(status().isOk()));
        assertThat(done.at("/summary/booking/status").asText()).isEqualTo("COMPLETED");
        assertThat(done.at("/summary/booking/intraopSigned").asBoolean()).isTrue();
        postJson(url + "/cancel", Map.of("reason", "Late"), NURSE).andExpect(status().isConflict());
        postJson(url + "/consumables", Map.of("serviceCode", "CNS-SUT", "quantity", 1), NURSE).andExpect(status().isConflict());

        // Every step is audited, without clinical content.
        List<String> actions = jdbc.sql("""
                SELECT COALESCE(details ->> 'action', 'created') FROM audit.event_log
                WHERE entity_type = 'ot_booking' AND entity_id = :id ORDER BY id
                """).param("id", id).query(String.class).list();
        assertThat(actions).containsExactly("created", "started", "anaesthesia_signed", "intraop_signed", "amended", "completed");
        assertThat(jdbc.sql("SELECT count(*) FROM audit.event_log WHERE entity_type IN ('ot_booking', 'ot_pac') "
                + "AND details::text ~* 'appendi|retrocaecal|HbA1c'").query(Long.class).single()).isZero();
    }

    @Test
    void aCancelledSlotIsFreedAndOnlyScheduledBookingsMove() throws Exception {
        UUID admission = admitWithoutBed("M");
        Instant start = LocalDate.now(IST).plusDays(4).atTime(14, 0).atZone(IST).toInstant();
        JsonNode booked = body(book(admission, "OT-2", surgeon, start, 60, asDoctor("GSUR")).andExpect(status().isCreated()));
        String url = "/api/v1/ot/bookings/" + booked.at("/summary/booking/id").asText();
        postJson(url + "/cancel", Map.of("reason", " "), NURSE).andExpect(status().isBadRequest());
        postJson(url + "/cancel", Map.of("reason", "Patient unfit: fever"), NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$.summary.booking.status").value("CANCELLED"));
        book(admitWithoutBed("F"), "OT-2", surgeon, start, 60, NURSE).andExpect(status().isCreated());
        JsonNode moved = body(book(admission, "OT-1", surgeon, start.plus(3, ChronoUnit.HOURS), 60, NURSE)
                .andExpect(status().isCreated()));
        postJson("/api/v1/ot/bookings/" + moved.at("/summary/booking/id").asText() + "/reschedule",
                Map.of("theatreCode", "OT-2", "start", start.toString(), "durationMinutes", 60), NURSE)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("SLOT_UNAVAILABLE"));
        postJson("/api/v1/ot/bookings/" + moved.at("/summary/booking/id").asText() + "/reschedule",
                Map.of("theatreCode", "OT-2", "start", start.plus(1, ChronoUnit.HOURS).toString(), "durationMinutes", 90), NURSE)
                .andExpect(status().isOk()).andExpect(jsonPath("$.summary.booking.theatreCode").value("OT-2"));
        perform(get("/api/v1/ot/theatres"), NURSE).andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(2));
        perform(get("/api/v1/ot/consumables"), NURSE).andExpect(status().isOk())
                .andExpect(jsonPath("$[*].code", Matchers.hasItems("CNS-SUT", "CNS-SPN")));
    }

    // ------------------------------------------------------------------ helpers

    private UUID admitWithoutBed(String gender) throws Exception {
        JsonNode patient = registerPatient(gender, LocalDate.of(1985, 4, 12));
        Map<String, Object> body = new HashMap<>();
        body.put("uhid", patient.get("uhid").asText());
        body.put("departmentCode", "GSUR");
        body.put("admittingDoctorId", surgeon.toString());
        body.put("admissionType", "ELECTIVE");
        body.put("provisionalDiagnosis", "For surgery");
        JsonNode admitted = body(postJson("/api/v1/ipd/admissions", body, RECEPTION).andExpect(status().isCreated()));
        return UUID.fromString(admitted.get("admissionId").asText());
    }

    private ResultActions book(UUID admission, String theatre, UUID surgeonId, Instant start, int minutes,
                               org.springframework.test.web.servlet.request.RequestPostProcessor caller) throws Exception {
        Map<String, Object> body = new HashMap<>();
        body.put("admissionId", admission.toString());
        body.put("theatreCode", theatre);
        body.put("procedure", "Appendicectomy");
        body.put("laterality", "NA");
        body.put("priority", "ELECTIVE");
        body.put("surgeonId", surgeonId.toString());
        body.put("anaesthetistId", anaesthetist.toString());
        body.put("plannedAnaesthesia", "SPINAL");
        body.put("start", start.toString());
        body.put("durationMinutes", minutes);
        return postJson("/api/v1/ot/bookings", body, caller);
    }

    private static Map<String, Object> pac(String outcome, boolean consent) {
        Map<String, Object> pac = new HashMap<>();
        pac.put("asaClass", 2);
        pac.put("mallampati", 2);
        pac.put("allergiesReviewed", true);
        pac.put("investigationsReviewed", true);
        pac.put("consentObtained", consent);
        pac.put("plannedAnaesthesia", "SPINAL");
        pac.put("outcome", outcome);
        pac.put("validDays", 7);
        return pac;
    }

    private ResultActions putJson(String url, Object body,
                                  org.springframework.test.web.servlet.request.RequestPostProcessor caller) throws Exception {
        return perform(put(url).contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(body)), caller);
    }
}
