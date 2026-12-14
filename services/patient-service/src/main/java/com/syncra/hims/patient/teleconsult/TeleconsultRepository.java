package com.syncra.hims.patient.teleconsult;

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

/** m-Consultation tables ({@code teleconsult.*}) and the documents archived in encounters. */
@Repository
public class TeleconsultRepository {

    public record Question(String code, String question, boolean redFlag) {
    }

    public record PatientMatch(UUID id, String uhid, String name, String gender, LocalDate dateOfBirth,
                               boolean provisional) {
    }

    public record PatientFacts(UUID id, String uhid, boolean active, boolean merged, boolean deceased, String mobile) {
    }

    public record Request(UUID id, String number, UUID patientId, String uhid, String patientName, String gender,
                          LocalDate dateOfBirth, boolean provisional, UUID encounterId, String departmentCode,
                          String departmentName, String source, String centreName, UUID requestedById,
                          String requestedByName, String contactMobile, String chiefComplaint, Integer symptomDays,
                          String severity, int redFlags, UUID preferredDoctorId, String preferredDoctorName, String status,
                          UUID doctorId, String doctorName, String videoRoom, Instant requestedAt, Instant startedAt,
                          Instant endedAt, String outcome, String outcomeNote, String cancelReason) {

        public boolean isOpen() {
            return "WAITING".equals(status) || "IN_CALL".equals(status);
        }
    }

    public record Answer(String code, String question, boolean redFlag, boolean answer) {
    }

    public record Signal(long id, String sender, String kind, String payload) {
    }

    public record DocumentMeta(UUID id, String title, Instant createdAt, String sha256, int sizeBytes) {
    }

    public record Document(UUID id, UUID encounterId, UUID patientId, String title, String mediaType, byte[] content,
                           String sha256) {
    }

    private static final String REQUEST_SELECT = """
            SELECT r.id, r.request_number, r.patient_id, p.uhid, p.full_name, p.gender, p.date_of_birth, p.is_provisional,
                   r.encounter_id, d.code AS department_code, d.name AS department_name, r.source, r.centre_name,
                   r.requested_by, concat_ws(' ', rb.title, rb.full_name) AS requested_by_name, r.contact_mobile,
                   r.chief_complaint, r.symptom_days, r.severity, r.red_flags, r.preferred_doctor_id,
                   concat_ws(' ', pd.title, pd.full_name) AS preferred_doctor_name, r.status, r.doctor_id,
                   concat_ws(' ', ds.title, ds.full_name) AS doctor_name, r.video_room, r.requested_at, r.started_at,
                   r.ended_at, r.outcome, r.outcome_note, r.cancel_reason
            FROM teleconsult.request r
            JOIN patient.patient p ON p.id = r.patient_id
            JOIN core.department d ON d.id = r.department_id
            JOIN core.staff rb ON rb.id = r.requested_by
            LEFT JOIN core.staff pd ON pd.id = r.preferred_doctor_id
            LEFT JOIN core.staff ds ON ds.id = r.doctor_id
            """;

    /** Queue order: emergencies first, then urgent, then by waiting time. */
    private static final String QUEUE_ORDER = """
            ORDER BY CASE r.severity WHEN 'EMERGENCY' THEN 0 WHEN 'URGENT' THEN 1 ELSE 2 END, r.requested_at
            """;

    private final JdbcClient jdbc;

    public TeleconsultRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    // ------------------------------------------------------------------ screening and patients

    public List<Question> questions() {
        return jdbc.sql("""
                SELECT code, question, red_flag FROM teleconsult.screening_question WHERE is_active ORDER BY sort_order
                """).query((rs, n) -> new Question(rs.getString("code"), rs.getString("question"), rs.getBoolean("red_flag")))
                .list();
    }

    public List<PatientMatch> patientsByMobile(String mobile) {
        return jdbc.sql("""
                SELECT id, uhid, full_name, gender, date_of_birth, is_provisional FROM patient.patient
                WHERE (mobile = :mobile OR alternate_mobile = :mobile) AND is_active AND merged_into_id IS NULL
                  AND NOT is_deceased
                ORDER BY created_at LIMIT 10
                """).param("mobile", mobile).query(TeleconsultRepository::match).list();
    }

    public List<PatientMatch> patientsByUhid(String uhid) {
        return jdbc.sql("""
                SELECT id, uhid, full_name, gender, date_of_birth, is_provisional FROM patient.patient
                WHERE uhid = :uhid AND is_active AND merged_into_id IS NULL AND NOT is_deceased
                """).param("uhid", uhid).query(TeleconsultRepository::match).list();
    }

    public Optional<PatientFacts> patient(UUID id) {
        return jdbc.sql("""
                SELECT id, uhid, is_active, merged_into_id IS NOT NULL AS merged, is_deceased, mobile
                FROM patient.patient WHERE id = :id
                """).param("id", id).query((rs, n) -> new PatientFacts(rs.getObject("id", UUID.class), rs.getString("uhid"),
                rs.getBoolean("is_active"), rs.getBoolean("merged"), rs.getBoolean("is_deceased"), rs.getString("mobile")))
                .optional();
    }

    /** A patient already registered with the same mobile, first name and gender (a likely duplicate). */
    public Optional<String> duplicate(String mobile, String firstName, String gender) {
        return jdbc.sql("""
                SELECT uhid FROM patient.patient
                WHERE mobile = :mobile AND lower(first_name) = lower(:first) AND gender = :gender
                  AND is_active AND merged_into_id IS NULL
                ORDER BY created_at LIMIT 1
                """).param("mobile", mobile).param("first", firstName).param("gender", gender)
                .query(String.class).optional();
    }

    public UUID insertProvisionalPatient(String firstName, String lastName, String gender, LocalDate dateOfBirth,
                                         boolean dobEstimated, String mobile, String village, String district,
                                         String state, String actor) {
        return jdbc.sql("""
                INSERT INTO patient.patient (first_name, last_name, gender, date_of_birth, dob_is_estimated, mobile,
                                             city_village, district_name, state_name, registration_source,
                                             is_provisional, created_by)
                VALUES (:first, :last, :gender, :dob, :estimated, :mobile, :village, :district, :state, 'TELECONSULT',
                        true, :actor)
                RETURNING id
                """).param("first", firstName).param("last", lastName).param("gender", gender).param("dob", dateOfBirth)
                .param("estimated", dobEstimated).param("mobile", mobile).param("village", village)
                .param("district", district).param("state", state).param("actor", actor).query(UUID.class).single();
    }

    // ------------------------------------------------------------------ requests

    public UUID insertEncounter(UUID patientId, UUID departmentId, Instant at, String actor) {
        return jdbc.sql("""
                INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, status, started_at, created_by)
                VALUES (:patient, 'TELE', :department, 'PLANNED', :at, :actor)
                RETURNING id
                """).param("patient", patientId).param("department", departmentId).param("at", utc(at))
                .param("actor", actor).query(UUID.class).single();
    }

    public UUID insertRequest(UUID patientId, UUID encounterId, UUID departmentId, String source, String centreName,
                              UUID requestedBy, String contactMobile, String chiefComplaint, Integer symptomDays,
                              String severity, UUID preferredDoctorId, Instant at, String actor) {
        return jdbc.sql("""
                INSERT INTO teleconsult.request (patient_id, encounter_id, department_id, source, centre_name, requested_by,
                                                 contact_mobile, chief_complaint, symptom_days, severity,
                                                 preferred_doctor_id, requested_at, created_by)
                VALUES (:patient, :encounter, :department, :source, :centre, :by, :mobile, :complaint, :days, :severity,
                        :preferred, :at, :actor)
                RETURNING id
                """).param("patient", patientId).param("encounter", encounterId).param("department", departmentId)
                .param("source", source).param("centre", centreName).param("by", requestedBy)
                .param("mobile", contactMobile).param("complaint", chiefComplaint).param("days", symptomDays)
                .param("severity", severity).param("preferred", preferredDoctorId).param("at", utc(at))
                .param("actor", actor).query(UUID.class).single();
    }

    public boolean hasOpenRequest(UUID patientId) {
        return jdbc.sql("""
                SELECT EXISTS (SELECT 1 FROM teleconsult.request WHERE patient_id = :p AND status IN ('WAITING', 'IN_CALL'))
                """).param("p", patientId).query(Boolean.class).single();
    }

    public void insertAnswer(UUID requestId, String code, boolean answer) {
        jdbc.sql("""
                INSERT INTO teleconsult.screening_answer (request_id, question_code, answer) VALUES (:id, :code, :answer)
                """).param("id", requestId).param("code", code).param("answer", answer).update();
    }

    public Optional<Request> request(UUID id) {
        return jdbc.sql(REQUEST_SELECT + " WHERE r.id = :id").param("id", id).query(TeleconsultRepository::request)
                .optional();
    }

    /** Locks the request for a state change; empty when it does not exist. */
    public Optional<String> lock(UUID id) {
        return jdbc.sql("SELECT status FROM teleconsult.request WHERE id = :id FOR UPDATE").param("id", id)
                .query(String.class).optional();
    }

    public List<Answer> answers(UUID requestId) {
        return jdbc.sql("""
                SELECT q.code, q.question, q.red_flag, a.answer
                FROM teleconsult.screening_answer a JOIN teleconsult.screening_question q ON q.code = a.question_code
                WHERE a.request_id = :id ORDER BY q.sort_order
                """).param("id", requestId).query((rs, n) -> new Answer(rs.getString("code"), rs.getString("question"),
                rs.getBoolean("red_flag"), rs.getBoolean("answer"))).list();
    }

    /** Requests raised in a period, all of them or one requester's. */
    public List<Request> requests(Instant from, Instant to, UUID requestedBy) {
        return jdbc.sql(REQUEST_SELECT + """
                 WHERE r.requested_at >= :from AND r.requested_at < :to
                   AND (CAST(:by AS uuid) IS NULL OR r.requested_by = :by)
                ORDER BY r.requested_at DESC
                """).param("from", utc(from)).param("to", utc(to)).param("by", requestedBy)
                .query(TeleconsultRepository::request).list();
    }

    /** The doctor's queue: requests waiting (in a department, or all) and their own consultations in progress. */
    public List<Request> queue(String departmentCode, UUID doctorId) {
        return jdbc.sql(REQUEST_SELECT + """
                 WHERE (r.status = 'WAITING' AND (CAST(:department AS varchar) IS NULL OR d.code = :department))
                    OR (r.status = 'IN_CALL' AND r.doctor_id = :doctor)
                """ + QUEUE_ORDER).param("department", departmentCode).param("doctor", doctorId)
                .query(TeleconsultRepository::request).list();
    }

    public void start(UUID id, UUID doctorId, Instant at, String actor) {
        jdbc.sql("""
                UPDATE teleconsult.request SET status = 'IN_CALL', doctor_id = :doctor, started_at = :at,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("doctor", doctorId).param("at", utc(at)).param("actor", actor).param("id", id).update();
    }

    public void release(UUID id, String actor) {
        jdbc.sql("""
                UPDATE teleconsult.request SET status = 'WAITING', doctor_id = NULL, started_at = NULL,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("actor", actor).param("id", id).update();
    }

    public void complete(UUID id, String outcome, String note, Instant at, String actor) {
        jdbc.sql("""
                UPDATE teleconsult.request SET status = 'COMPLETED', outcome = :outcome, outcome_note = :note, ended_at = :at,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("outcome", outcome).param("note", note).param("at", utc(at)).param("actor", actor)
                .param("id", id).update();
    }

    public void cancel(UUID id, String reason, Instant at, String actor) {
        jdbc.sql("""
                UPDATE teleconsult.request SET status = 'CANCELLED', cancel_reason = :reason, ended_at = :at,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("reason", reason).param("at", utc(at)).param("actor", actor).param("id", id).update();
    }

    public void encounterInProgress(UUID encounterId, UUID doctorId, Instant at, String actor) {
        jdbc.sql("""
                UPDATE clinical.encounter SET status = 'IN_PROGRESS', attending_doctor_id = :doctor, started_at = :at,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("doctor", doctorId).param("at", utc(at)).param("actor", actor).param("id", encounterId).update();
    }

    public void encounterPlanned(UUID encounterId, String actor) {
        jdbc.sql("""
                UPDATE clinical.encounter SET status = 'PLANNED', attending_doctor_id = NULL, version = version + 1,
                       updated_by = :actor
                WHERE id = :id
                """).param("actor", actor).param("id", encounterId).update();
    }

    public void encounterClosed(UUID encounterId, String status, Instant at, String actor) {
        jdbc.sql("""
                UPDATE clinical.encounter SET status = :status, ended_at = :at, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("status", status).param("at", utc(at)).param("actor", actor).param("id", encounterId).update();
    }

    public boolean hasIssuedPrescription(UUID encounterId) {
        return jdbc.sql("""
                SELECT EXISTS (SELECT 1 FROM clinical.prescription WHERE encounter_id = :e AND status = 'ISSUED')
                """).param("e", encounterId).query(Boolean.class).single();
    }

    // ------------------------------------------------------------------ video signalling

    public long insertSignal(UUID requestId, String sender, String kind, String payload) {
        return jdbc.sql("""
                INSERT INTO teleconsult.signal (request_id, sender, kind, payload) VALUES (:id, :sender, :kind, :payload)
                RETURNING id
                """).param("id", requestId).param("sender", sender).param("kind", kind).param("payload", payload)
                .query(Long.class).single();
    }

    /** Messages from the other side, after the last one seen. */
    public List<Signal> signals(UUID requestId, long after, String otherSide) {
        return jdbc.sql("""
                SELECT id, sender, kind, payload FROM teleconsult.signal
                WHERE request_id = :id AND id > :after AND sender = :sender
                ORDER BY id LIMIT 100
                """).param("id", requestId).param("after", after).param("sender", otherSide)
                .query((rs, n) -> new Signal(rs.getLong("id"), rs.getString("sender"), rs.getString("kind"),
                        rs.getString("payload"))).list();
    }

    // ------------------------------------------------------------------ archived documents

    public void insertDocument(UUID encounterId, UUID patientId, UUID prescriptionId, String title, byte[] pdf,
                               String sha256, String actor) {
        jdbc.sql("""
                INSERT INTO clinical.encounter_document (encounter_id, patient_id, document_type, source_id, title, media_type,
                                                         content, sha256, created_by)
                VALUES (:encounter, :patient, 'PRESCRIPTION', :source, :title, 'application/pdf', :content, :sha, :actor)
                """).param("encounter", encounterId).param("patient", patientId).param("source", prescriptionId)
                .param("title", title).param("content", pdf).param("sha", sha256).param("actor", actor).update();
    }

    public List<DocumentMeta> documents(UUID encounterId) {
        return jdbc.sql("""
                SELECT id, title, created_at, sha256, octet_length(content) AS size
                FROM clinical.encounter_document WHERE encounter_id = :e ORDER BY created_at, id
                """).param("e", encounterId).query((rs, n) -> new DocumentMeta(rs.getObject("id", UUID.class),
                rs.getString("title"), instant(rs, "created_at"), rs.getString("sha256"), rs.getInt("size"))).list();
    }

    public Optional<Document> document(UUID id) {
        return jdbc.sql("""
                SELECT id, encounter_id, patient_id, title, media_type, content, sha256
                FROM clinical.encounter_document WHERE id = :id
                """).param("id", id).query((rs, n) -> new Document(rs.getObject("id", UUID.class),
                rs.getObject("encounter_id", UUID.class), rs.getObject("patient_id", UUID.class), rs.getString("title"),
                rs.getString("media_type"), rs.getBytes("content"), rs.getString("sha256"))).optional();
    }

    // ------------------------------------------------------------------ mapping

    private static PatientMatch match(ResultSet rs, int n) throws SQLException {
        return new PatientMatch(rs.getObject("id", UUID.class), rs.getString("uhid"), rs.getString("full_name"),
                rs.getString("gender"), rs.getObject("date_of_birth", LocalDate.class), rs.getBoolean("is_provisional"));
    }

    private static Request request(ResultSet rs, int n) throws SQLException {
        return new Request(rs.getObject("id", UUID.class), rs.getString("request_number"),
                rs.getObject("patient_id", UUID.class), rs.getString("uhid"), rs.getString("full_name"),
                rs.getString("gender"), rs.getObject("date_of_birth", LocalDate.class), rs.getBoolean("is_provisional"),
                rs.getObject("encounter_id", UUID.class), rs.getString("department_code"), rs.getString("department_name"),
                rs.getString("source"), rs.getString("centre_name"), rs.getObject("requested_by", UUID.class),
                rs.getString("requested_by_name"), rs.getString("contact_mobile"), rs.getString("chief_complaint"),
                (Integer) rs.getObject("symptom_days"), rs.getString("severity"), rs.getInt("red_flags"),
                rs.getObject("preferred_doctor_id", UUID.class), blank(rs.getString("preferred_doctor_name")),
                rs.getString("status"), rs.getObject("doctor_id", UUID.class), blank(rs.getString("doctor_name")),
                rs.getString("video_room"), instant(rs, "requested_at"), instant(rs, "started_at"),
                instant(rs, "ended_at"), rs.getString("outcome"), rs.getString("outcome_note"),
                rs.getString("cancel_reason"));
    }

    private static String blank(String value) {
        return value == null || value.isBlank() ? null : value;
    }

    private static Instant instant(ResultSet rs, String column) throws SQLException {
        OffsetDateTime value = rs.getObject(column, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }

    static OffsetDateTime utc(Instant instant) {
        return instant == null ? null : instant.atOffset(ZoneOffset.UTC);
    }
}
