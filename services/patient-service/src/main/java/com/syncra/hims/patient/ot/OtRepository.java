package com.syncra.hims.patient.ot;

import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** Operation theatre bookings and their records (schema {@code ot}); the database enforces the workflow. */
@Repository
public class OtRepository {

    public record Theatre(UUID id, String code, String name, boolean active) {
    }

    public record Doctor(UUID id, String name, String department) {
    }

    public record ConsumableItem(String code, String name) {
    }

    /** The admission a booking is made on. */
    public record AdmissionFacts(UUID id, String number, UUID patientId, UUID encounterId, String status) {
    }

    public record Pac(UUID id, String assessedBy, Instant assessedAt, int asaClass, boolean asaEmergency, Integer mallampati,
                      String comorbidities, String currentMedication, boolean allergiesReviewed,
                      boolean investigationsReviewed, boolean consentObtained, Instant npoFrom, String plannedAnaesthesia,
                      String outcome, String riskNote, LocalDate validUntil) {
    }

    public record Booking(UUID id, String number, String theatreCode, String theatreName, UUID admissionId,
                          String admissionNumber, UUID patientId, String uhid, String patientName, String gender,
                          LocalDate dateOfBirth, String bedCode, String procedure, String laterality, String priority,
                          UUID surgeonId, String surgeon, UUID assistantId, String assistant, UUID anaesthetistId,
                          String anaesthetist, String plannedAnaesthesia, Instant scheduledStart, Instant scheduledEnd,
                          String status, Instant wheelsInAt, Instant incisionAt, Instant closureAt, Instant wheelsOutAt,
                          String cancelReason, String remarks, String pacOutcome, LocalDate pacValidUntil,
                          boolean anaesthesiaSigned, boolean intraopSigned, long version) {
    }

    public record AnaesthesiaRecord(UUID id, UUID anaesthetistId, String anaesthetist, String technique, String airway,
                                    String agents, Instant startedAt, Instant endedAt, String fluids, Integer bloodLossMl,
                                    Integer urineOutputMl, String events, String recoveryNote, Integer aldreteScore,
                                    Instant signedAt) {
    }

    public record IntraopRecord(UUID id, UUID surgeonId, String surgeon, String procedurePerformed, String findings,
                                String implants, String specimens, boolean signInDone, boolean timeOutDone,
                                boolean signOutDone, boolean countsCorrect, String countsNote, Integer bloodLossMl,
                                String complications, String postOpInstructions, Instant signedAt) {
    }

    public record Amendment(UUID id, String recordKind, String reason, String content, String author, Instant recordedAt) {
    }

    public record ConsumableLine(UUID id, String serviceCode, String name, BigDecimal quantity, String loggedBy,
                                 Instant loggedAt) {
    }

    private static final String BOOKING = """
            SELECT b.id, b.booking_number, t.code AS theatre_code, t.name AS theatre_name, b.admission_id, a.admission_number,
                   b.patient_id, p.uhid, p.full_name, p.gender, p.date_of_birth, bed.bed_code,
                   b.procedure_name, b.laterality, b.priority,
                   b.surgeon_id, concat_ws(' ', su.title, su.full_name) AS surgeon,
                   b.assistant_id, concat_ws(' ', asst.title, asst.full_name) AS assistant,
                   b.anaesthetist_id, concat_ws(' ', an.title, an.full_name) AS anaesthetist,
                   b.planned_anaesthesia, b.scheduled_start, b.scheduled_end, b.status,
                   b.wheels_in_at, b.incision_at, b.closure_at, b.wheels_out_at, b.cancel_reason, b.remarks,
                   pac.outcome AS pac_outcome, pac.valid_until AS pac_valid_until,
                   EXISTS (SELECT 1 FROM ot.anaesthesia_record r WHERE r.booking_id = b.id AND r.signed_at IS NOT NULL) AS anaesthesia_signed,
                   EXISTS (SELECT 1 FROM ot.intraop_record r WHERE r.booking_id = b.id AND r.signed_at IS NOT NULL) AS intraop_signed,
                   b.version
            FROM ot.booking b
            JOIN ot.theatre t ON t.id = b.theatre_id
            JOIN ipd.admission a ON a.id = b.admission_id
            JOIN patient.patient p ON p.id = b.patient_id
            JOIN core.staff su ON su.id = b.surgeon_id
            LEFT JOIN core.staff asst ON asst.id = b.assistant_id
            LEFT JOIN core.staff an ON an.id = b.anaesthetist_id
            LEFT JOIN LATERAL (SELECT x.outcome, x.valid_until FROM ot.pac x WHERE x.booking_id = b.id
                               ORDER BY x.assessed_at DESC, x.id DESC LIMIT 1) pac ON true
            LEFT JOIN LATERAL (SELECT bd.bed_code FROM ipd.bed_assignment ba JOIN ipd.bed bd ON bd.id = ba.bed_id
                               WHERE ba.admission_id = a.id AND ba.released_at IS NULL LIMIT 1) bed ON true
            """;

    private final JdbcClient jdbc;

    public OtRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public List<Theatre> theatres() {
        return jdbc.sql("SELECT id, code, name, is_active FROM ot.theatre ORDER BY code")
                .query((rs, n) -> new Theatre(rs.getObject("id", UUID.class), rs.getString("code"), rs.getString("name"),
                        rs.getBoolean("is_active"))).list();
    }

    public Optional<Theatre> theatre(String code) {
        return theatres().stream().filter(t -> t.code().equalsIgnoreCase(code)).findFirst();
    }

    public List<Doctor> doctors() {
        return jdbc.sql("""
                SELECT s.id, concat_ws(' ', s.title, s.full_name) AS name, d.name AS department
                FROM core.staff s LEFT JOIN core.department d ON d.id = s.department_id
                WHERE s.staff_role = 'DOCTOR' AND s.is_active ORDER BY s.full_name
                """).query((rs, n) -> new Doctor(rs.getObject("id", UUID.class), rs.getString("name"),
                        rs.getString("department"))).list();
    }

    public boolean isActiveDoctor(UUID staffId) {
        return jdbc.sql("SELECT EXISTS (SELECT 1 FROM core.staff WHERE id = :id AND staff_role = 'DOCTOR' AND is_active)")
                .param("id", staffId).query(Boolean.class).single();
    }

    public List<ConsumableItem> consumables() {
        return jdbc.sql("SELECT code, name FROM billing.service WHERE category = 'CONSUMABLE' AND is_active ORDER BY name")
                .query((rs, n) -> new ConsumableItem(rs.getString("code"), rs.getString("name"))).list();
    }

    public Optional<UUID> consumableService(String code) {
        return jdbc.sql("SELECT id FROM billing.service WHERE code = :c AND category = 'CONSUMABLE' AND is_active")
                .param("c", code).query(UUID.class).optional();
    }

    public Optional<AdmissionFacts> admission(UUID admissionId) {
        return jdbc.sql("SELECT id, admission_number, patient_id, encounter_id, status FROM ipd.admission WHERE id = :id")
                .param("id", admissionId).query((rs, n) -> new AdmissionFacts(rs.getObject("id", UUID.class),
                        rs.getString("admission_number"), rs.getObject("patient_id", UUID.class),
                        rs.getObject("encounter_id", UUID.class), rs.getString("status"))).optional();
    }

    /** Bookings whose slot touches the day [from, to), plus any surgery still in progress. */
    public List<Booking> schedule(Instant from, Instant to) {
        return jdbc.sql(BOOKING + """
                WHERE (b.scheduled_start < :to AND b.scheduled_end > :from) OR b.status = 'IN_PROGRESS'
                ORDER BY t.code, b.scheduled_start
                """).param("from", utc(from)).param("to", utc(to)).query(OtRepository::booking).list();
    }

    public Optional<Booking> booking(UUID id) {
        return jdbc.sql(BOOKING + " WHERE b.id = :id").param("id", id).query(OtRepository::booking).optional();
    }

    /** Locks the booking row and returns its status (empty if there is no such booking). */
    public Optional<String> lock(UUID id) {
        return jdbc.sql("SELECT status FROM ot.booking WHERE id = :id FOR UPDATE").param("id", id).query(String.class).optional();
    }

    public UUID insert(UUID theatreId, AdmissionFacts admission, String procedure, String laterality, String priority,
                       UUID surgeonId, UUID assistantId, UUID anaesthetistId, String plannedAnaesthesia, Instant start,
                       Instant end, String remarks, String actor) {
        return jdbc.sql("""
                INSERT INTO ot.booking (theatre_id, admission_id, patient_id, encounter_id, procedure_name, laterality, priority,
                                        surgeon_id, assistant_id, anaesthetist_id, planned_anaesthesia, scheduled_start,
                                        scheduled_end, remarks, created_by)
                VALUES (:theatre, :admission, :patient, :encounter, :procedure, :laterality, :priority, :surgeon, :assistant,
                        :anaesthetist, :anaesthesia, :start, :end, :remarks, :actor)
                RETURNING id
                """).param("theatre", theatreId).param("admission", admission.id()).param("patient", admission.patientId())
                .param("encounter", admission.encounterId()).param("procedure", procedure).param("laterality", laterality)
                .param("priority", priority).param("surgeon", surgeonId).param("assistant", assistantId)
                .param("anaesthetist", anaesthetistId).param("anaesthesia", plannedAnaesthesia).param("start", utc(start))
                .param("end", utc(end)).param("remarks", remarks).param("actor", actor).query(UUID.class).single();
    }

    public void reschedule(UUID id, UUID theatreId, Instant start, Instant end, String actor) {
        jdbc.sql("""
                UPDATE ot.booking SET theatre_id = :theatre, scheduled_start = :start, scheduled_end = :end,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("theatre", theatreId).param("start", utc(start)).param("end", utc(end)).param("actor", actor)
                .param("id", id).update();
    }

    public void cancel(UUID id, String reason, Instant at, String actor) {
        jdbc.sql("""
                UPDATE ot.booking SET status = 'CANCELLED', cancelled_at = :at, cancel_reason = :reason, version = version + 1,
                       updated_by = :actor WHERE id = :id
                """).param("at", utc(at)).param("reason", reason).param("actor", actor).param("id", id).update();
    }

    public void start(UUID id, Instant wheelsIn, String actor) {
        jdbc.sql("""
                UPDATE ot.booking SET status = 'IN_PROGRESS', wheels_in_at = :at, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("at", utc(wheelsIn)).param("actor", actor).param("id", id).update();
    }

    public void times(UUID id, Instant incision, Instant closure, String actor) {
        jdbc.sql("""
                UPDATE ot.booking SET incision_at = :incision, closure_at = :closure, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("incision", utc(incision)).param("closure", utc(closure)).param("actor", actor).param("id", id).update();
    }

    public void anaesthetist(UUID id, UUID anaesthetistId, String actor) {
        jdbc.sql("""
                UPDATE ot.booking SET anaesthetist_id = :a, version = version + 1, updated_by = :actor
                WHERE id = :id AND anaesthetist_id IS NULL
                """).param("a", anaesthetistId).param("actor", actor).param("id", id).update();
    }

    public void complete(UUID id, Instant wheelsOut, String actor) {
        jdbc.sql("""
                UPDATE ot.booking SET status = 'COMPLETED', wheels_out_at = :at, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("at", utc(wheelsOut)).param("actor", actor).param("id", id).update();
    }

    // ------------------------------------------------------------------ PAC

    public UUID insertPac(UUID bookingId, UUID patientId, UUID assessedBy, int asaClass, boolean asaEmergency, Integer mallampati,
                          String comorbidities, String medication, boolean allergies, boolean investigations, boolean consent,
                          Instant npoFrom, String anaesthesia, String outcome, String riskNote, LocalDate validUntil) {
        return jdbc.sql("""
                INSERT INTO ot.pac (booking_id, patient_id, assessed_by, asa_class, asa_emergency, mallampati, comorbidities,
                                    current_medication, allergies_reviewed, investigations_reviewed, consent_obtained, npo_from,
                                    planned_anaesthesia, outcome, risk_note, valid_until)
                VALUES (:b, :p, :by, :asa, :e, :m, :co, :med, :al, :inv, :consent, :npo, :an, :outcome, :risk, :valid)
                RETURNING id
                """).param("b", bookingId).param("p", patientId).param("by", assessedBy).param("asa", asaClass)
                .param("e", asaEmergency).param("m", mallampati).param("co", comorbidities).param("med", medication)
                .param("al", allergies).param("inv", investigations).param("consent", consent).param("npo", utc(npoFrom))
                .param("an", anaesthesia).param("outcome", outcome).param("risk", riskNote).param("valid", validUntil)
                .query(UUID.class).single();
    }

    public List<Pac> pacs(UUID bookingId) {
        return jdbc.sql("""
                SELECT x.*, concat_ws(' ', s.title, s.full_name) AS assessor
                FROM ot.pac x JOIN core.staff s ON s.id = x.assessed_by
                WHERE x.booking_id = :b ORDER BY x.assessed_at DESC, x.id DESC
                """).param("b", bookingId).query((rs, n) -> new Pac(rs.getObject("id", UUID.class), rs.getString("assessor"),
                        instant(rs, "assessed_at"), rs.getInt("asa_class"), rs.getBoolean("asa_emergency"),
                        (Integer) rs.getObject("mallampati"), rs.getString("comorbidities"), rs.getString("current_medication"),
                        rs.getBoolean("allergies_reviewed"), rs.getBoolean("investigations_reviewed"),
                        rs.getBoolean("consent_obtained"), instant(rs, "npo_from"), rs.getString("planned_anaesthesia"),
                        rs.getString("outcome"), rs.getString("risk_note"), rs.getDate("valid_until").toLocalDate())).list();
    }

    // ------------------------------------------------------------------ theatre records

    public Optional<AnaesthesiaRecord> anaesthesia(UUID bookingId) {
        return jdbc.sql("""
                SELECT r.*, concat_ws(' ', s.title, s.full_name) AS anaesthetist
                FROM ot.anaesthesia_record r JOIN core.staff s ON s.id = r.anaesthetist_id WHERE r.booking_id = :b
                """).param("b", bookingId).query((rs, n) -> new AnaesthesiaRecord(rs.getObject("id", UUID.class),
                        rs.getObject("anaesthetist_id", UUID.class), rs.getString("anaesthetist"), rs.getString("technique"),
                        rs.getString("airway"), rs.getString("agents"), instant(rs, "started_at"), instant(rs, "ended_at"),
                        rs.getString("fluids"), (Integer) rs.getObject("blood_loss_ml"), (Integer) rs.getObject("urine_output_ml"),
                        rs.getString("events"), rs.getString("recovery_note"), shortOrNull(rs, "aldrete_score"),
                        instant(rs, "signed_at"))).optional();
    }

    public void saveAnaesthesia(UUID bookingId, UUID anaesthetistId, AnaesthesiaRecord r, Instant signedAt) {
        jdbc.sql("""
                INSERT INTO ot.anaesthesia_record (booking_id, anaesthetist_id, technique, airway, agents, started_at, ended_at,
                                                   fluids, blood_loss_ml, urine_output_ml, events, recovery_note, aldrete_score,
                                                   signed_at)
                VALUES (:b, :a, :technique, :airway, :agents, :started, :ended, :fluids, :loss, :urine, :events, :recovery,
                        :aldrete, :signed)
                ON CONFLICT (booking_id) DO UPDATE SET technique = EXCLUDED.technique, airway = EXCLUDED.airway,
                    agents = EXCLUDED.agents, started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at,
                    fluids = EXCLUDED.fluids, blood_loss_ml = EXCLUDED.blood_loss_ml, urine_output_ml = EXCLUDED.urine_output_ml,
                    events = EXCLUDED.events, recovery_note = EXCLUDED.recovery_note, aldrete_score = EXCLUDED.aldrete_score,
                    signed_at = EXCLUDED.signed_at, version = ot.anaesthesia_record.version + 1
                """).param("b", bookingId).param("a", anaesthetistId).param("technique", r.technique()).param("airway", r.airway())
                .param("agents", r.agents()).param("started", utc(r.startedAt())).param("ended", utc(r.endedAt()))
                .param("fluids", r.fluids()).param("loss", r.bloodLossMl()).param("urine", r.urineOutputMl())
                .param("events", r.events()).param("recovery", r.recoveryNote())
                .param("aldrete", r.aldreteScore() == null ? null : r.aldreteScore().shortValue())
                .param("signed", utc(signedAt)).update();
    }

    public Optional<IntraopRecord> intraop(UUID bookingId) {
        return jdbc.sql("""
                SELECT r.*, concat_ws(' ', s.title, s.full_name) AS surgeon
                FROM ot.intraop_record r JOIN core.staff s ON s.id = r.surgeon_id WHERE r.booking_id = :b
                """).param("b", bookingId).query((rs, n) -> new IntraopRecord(rs.getObject("id", UUID.class),
                        rs.getObject("surgeon_id", UUID.class), rs.getString("surgeon"), rs.getString("procedure_performed"),
                        rs.getString("findings"), rs.getString("implants"), rs.getString("specimens"),
                        rs.getBoolean("sign_in_done"), rs.getBoolean("time_out_done"), rs.getBoolean("sign_out_done"),
                        rs.getBoolean("counts_correct"), rs.getString("counts_note"), (Integer) rs.getObject("blood_loss_ml"),
                        rs.getString("complications"), rs.getString("post_op_instructions"), instant(rs, "signed_at"))).optional();
    }

    public void saveIntraop(UUID bookingId, UUID surgeonId, IntraopRecord r, Instant signedAt) {
        jdbc.sql("""
                INSERT INTO ot.intraop_record (booking_id, surgeon_id, procedure_performed, findings, implants, specimens,
                                               sign_in_done, time_out_done, sign_out_done, counts_correct, counts_note,
                                               blood_loss_ml, complications, post_op_instructions, signed_at)
                VALUES (:b, :s, :procedure, :findings, :implants, :specimens, :signIn, :timeOut, :signOut, :counts, :countsNote,
                        :loss, :complications, :postOp, :signed)
                ON CONFLICT (booking_id) DO UPDATE SET procedure_performed = EXCLUDED.procedure_performed,
                    findings = EXCLUDED.findings, implants = EXCLUDED.implants, specimens = EXCLUDED.specimens,
                    sign_in_done = EXCLUDED.sign_in_done, time_out_done = EXCLUDED.time_out_done,
                    sign_out_done = EXCLUDED.sign_out_done, counts_correct = EXCLUDED.counts_correct,
                    counts_note = EXCLUDED.counts_note, blood_loss_ml = EXCLUDED.blood_loss_ml,
                    complications = EXCLUDED.complications, post_op_instructions = EXCLUDED.post_op_instructions,
                    signed_at = EXCLUDED.signed_at, version = ot.intraop_record.version + 1
                """).param("b", bookingId).param("s", surgeonId).param("procedure", r.procedurePerformed())
                .param("findings", r.findings()).param("implants", r.implants()).param("specimens", r.specimens())
                .param("signIn", r.signInDone()).param("timeOut", r.timeOutDone()).param("signOut", r.signOutDone())
                .param("counts", r.countsCorrect()).param("countsNote", r.countsNote()).param("loss", r.bloodLossMl())
                .param("complications", r.complications()).param("postOp", r.postOpInstructions())
                .param("signed", utc(signedAt)).update();
    }

    public UUID amend(UUID bookingId, String kind, String reason, String content, UUID authorId) {
        return jdbc.sql("""
                INSERT INTO ot.record_amendment (booking_id, record_kind, reason, content, author_id)
                VALUES (:b, :k, :r, :c, :a) RETURNING id
                """).param("b", bookingId).param("k", kind).param("r", reason).param("c", content).param("a", authorId)
                .query(UUID.class).single();
    }

    public List<Amendment> amendments(UUID bookingId) {
        return jdbc.sql("""
                SELECT m.id, m.record_kind, m.reason, m.content, concat_ws(' ', s.title, s.full_name) AS author, m.recorded_at
                FROM ot.record_amendment m JOIN core.staff s ON s.id = m.author_id
                WHERE m.booking_id = :b ORDER BY m.recorded_at
                """).param("b", bookingId).query((rs, n) -> new Amendment(rs.getObject("id", UUID.class),
                        rs.getString("record_kind"), rs.getString("reason"), rs.getString("content"), rs.getString("author"),
                        instant(rs, "recorded_at"))).list();
    }

    // ------------------------------------------------------------------ consumables

    public UUID addConsumable(UUID bookingId, UUID serviceId, BigDecimal quantity, UUID staffId) {
        return jdbc.sql("""
                INSERT INTO ot.consumable_use (booking_id, service_id, quantity, logged_by) VALUES (:b, :s, :q, :by) RETURNING id
                """).param("b", bookingId).param("s", serviceId).param("q", quantity).param("by", staffId)
                .query(UUID.class).single();
    }

    public int removeConsumable(UUID bookingId, UUID id) {
        return jdbc.sql("DELETE FROM ot.consumable_use WHERE id = :id AND booking_id = :b").param("id", id).param("b", bookingId)
                .update();
    }

    public List<ConsumableLine> consumablesUsed(UUID bookingId) {
        return jdbc.sql("""
                SELECT c.id, s.code, s.name, c.quantity, concat_ws(' ', st.title, st.full_name) AS logged_by, c.logged_at
                FROM ot.consumable_use c JOIN billing.service s ON s.id = c.service_id JOIN core.staff st ON st.id = c.logged_by
                WHERE c.booking_id = :b ORDER BY c.logged_at, s.name
                """).param("b", bookingId).query((rs, n) -> new ConsumableLine(rs.getObject("id", UUID.class),
                        rs.getString("code"), rs.getString("name"), rs.getBigDecimal("quantity"), rs.getString("logged_by"),
                        instant(rs, "logged_at"))).list();
    }

    // ------------------------------------------------------------------ mapping

    private static Booking booking(ResultSet rs, int n) throws SQLException {
        return new Booking(rs.getObject("id", UUID.class), rs.getString("booking_number"), rs.getString("theatre_code"),
                rs.getString("theatre_name"), rs.getObject("admission_id", UUID.class), rs.getString("admission_number"),
                rs.getObject("patient_id", UUID.class), rs.getString("uhid"), rs.getString("full_name"), rs.getString("gender"),
                rs.getDate("date_of_birth") == null ? null : rs.getDate("date_of_birth").toLocalDate(), rs.getString("bed_code"),
                rs.getString("procedure_name"), rs.getString("laterality"), rs.getString("priority"),
                rs.getObject("surgeon_id", UUID.class), rs.getString("surgeon"), rs.getObject("assistant_id", UUID.class),
                blankToNull(rs.getString("assistant")), rs.getObject("anaesthetist_id", UUID.class),
                blankToNull(rs.getString("anaesthetist")), rs.getString("planned_anaesthesia"), instant(rs, "scheduled_start"),
                instant(rs, "scheduled_end"), rs.getString("status"), instant(rs, "wheels_in_at"), instant(rs, "incision_at"),
                instant(rs, "closure_at"), instant(rs, "wheels_out_at"), rs.getString("cancel_reason"), rs.getString("remarks"),
                rs.getString("pac_outcome"),
                rs.getDate("pac_valid_until") == null ? null : rs.getDate("pac_valid_until").toLocalDate(),
                rs.getBoolean("anaesthesia_signed"), rs.getBoolean("intraop_signed"), rs.getLong("version"));
    }

    static Instant instant(ResultSet rs, String column) throws SQLException {
        OffsetDateTime value = rs.getObject(column, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }

    static OffsetDateTime utc(Instant instant) {
        return instant == null ? null : instant.atOffset(ZoneOffset.UTC);
    }

    private static Integer shortOrNull(ResultSet rs, String column) throws SQLException {
        Object value = rs.getObject(column);
        return value == null ? null : ((Number) value).intValue();
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s;
    }
}
