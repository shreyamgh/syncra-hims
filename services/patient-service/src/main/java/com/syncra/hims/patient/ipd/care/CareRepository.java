package com.syncra.hims.patient.ipd.care;

import com.syncra.hims.patient.ipd.care.CareViews.AdmissionBrief;
import com.syncra.hims.patient.ipd.care.CareViews.Administration;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** SQL behind the medication administration record and the structured discharge summary. */
@Repository
public class CareRepository {

    /** A prescribed line as the MAR needs it. */
    public record PrescribedLine(UUID id, UUID prescriptionId, int lineNo, String drugText, String dose, String route,
                                 String frequency, String timing, Integer durationDays, String instructions,
                                 String prescribedBy, Instant issuedAt, String prescriptionStatus, UUID encounterId,
                                 Instant lastGivenAt) {
    }

    /** A structured discharge-summary note. */
    public record SummaryRow(UUID id, long version, UUID authorId, String author, Instant createdAt, Instant signedAt,
                             UUID amendsNoteId, boolean enteredInError, String sectionsJson, String content) {
    }

    public record RecordedDiagnosis(String description, String icd10Code, String type, boolean primary) {
    }

    private static final String LINE = """
            SELECT i.id, i.prescription_id, i.line_no, i.drug_text, i.dose, i.route, i.frequency, i.timing,
                   i.duration_days, i.instructions, concat_ws(' ', s.title, s.full_name) AS prescribed_by,
                   p.issued_at, p.status, p.encounter_id,
                   (SELECT max(m.administered_at) FROM clinical.medication_administration AS m
                    WHERE m.prescription_item_id = i.id AND m.status = 'GIVEN' AND NOT m.is_entered_in_error) AS last_given_at
            FROM clinical.prescription AS p
            JOIN clinical.prescription_item AS i ON i.prescription_id = p.id
            JOIN core.staff AS s ON s.id = p.prescribed_by
            """;

    private static final String ADMINISTRATION = """
            SELECT m.id, m.prescription_item_id, m.status, m.administered_at, m.dose_given, m.route, m.reason,
                   concat_ws(' ', s.title, s.full_name) AS administered_by, m.recorded_by, m.recorded_at,
                   m.is_entered_in_error, m.error_reason
            FROM clinical.medication_administration AS m
            JOIN core.staff AS s ON s.id = m.administered_by
            """;

    private final JdbcClient jdbc;

    public CareRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public Optional<AdmissionBrief> admission(UUID admissionId, java.util.function.Function<LocalDate, Integer> age) {
        return jdbc.sql("""
                SELECT a.id, a.admission_number, a.encounter_id, a.patient_id, a.status, a.admitted_at,
                       a.discharged_at, a.provisional_diagnosis, p.uhid, p.full_name, p.gender, p.date_of_birth,
                       d.name AS department_name, concat_ws(' ', s.title, s.full_name) AS doctor_name
                FROM ipd.admission AS a
                JOIN patient.patient AS p ON p.id = a.patient_id
                JOIN core.department AS d ON d.id = a.department_id
                JOIN core.staff AS s ON s.id = a.admitting_doctor_id
                WHERE a.id = :id
                """).param("id", admissionId)
                .query((rs, n) -> new AdmissionBrief(rs.getObject("id", UUID.class), rs.getString("admission_number"),
                        rs.getObject("encounter_id", UUID.class), rs.getObject("patient_id", UUID.class),
                        rs.getString("uhid"), rs.getString("full_name"), rs.getString("gender"),
                        rs.getDate("date_of_birth") == null ? null : age.apply(rs.getDate("date_of_birth").toLocalDate()),
                        rs.getString("department_name"), rs.getString("doctor_name"), instant(rs, "admitted_at"),
                        instant(rs, "discharged_at"), rs.getString("status"), rs.getString("provisional_diagnosis")))
                .optional();
    }

    // ------------------------------------------------------------------ MAR

    /** Issued prescription lines of an encounter, in the order they were written. */
    public List<PrescribedLine> issuedLines(UUID encounterId) {
        return jdbc.sql(LINE + " WHERE p.encounter_id = :e AND p.status = 'ISSUED' ORDER BY p.issued_at, i.line_no")
                .param("e", encounterId).query(CareRepository::line).list();
    }

    public Optional<PrescribedLine> line(UUID itemId) {
        return jdbc.sql(LINE + " WHERE i.id = :id").param("id", itemId).query(CareRepository::line).optional();
    }

    public List<Administration> administrations(UUID encounterId, Instant from, Instant to) {
        return jdbc.sql(ADMINISTRATION + """
                 WHERE m.encounter_id = :e AND m.administered_at >= :from AND m.administered_at < :to
                ORDER BY m.administered_at, m.recorded_at
                """).param("e", encounterId).param("from", Timestamp.from(from)).param("to", Timestamp.from(to))
                .query(CareRepository::administration).list();
    }

    public Optional<Administration> administration(UUID id) {
        return jdbc.sql(ADMINISTRATION + " WHERE m.id = :id").param("id", id)
                .query(CareRepository::administration).optional();
    }

    /** The latest dose given within an hour either side of {@code at}, if any. */
    public Optional<Instant> givenNear(UUID itemId, Instant at) {
        return jdbc.sql("""
                SELECT max(administered_at) FROM clinical.medication_administration
                WHERE prescription_item_id = :i AND status = 'GIVEN' AND NOT is_entered_in_error
                  AND administered_at BETWEEN CAST(:at AS timestamptz) - interval '1 hour'
                                          AND CAST(:at AS timestamptz) + interval '1 hour'
                """).param("i", itemId).param("at", Timestamp.from(at))
                .query((rs, n) -> Optional.ofNullable(instant(rs, 1))).single();
    }

    public UUID chart(UUID itemId, UUID encounterId, UUID patientId, String status, Instant at, String dose,
                      String route, String reason, UUID staffId, String recordedBy) {
        return jdbc.sql("""
                INSERT INTO clinical.medication_administration
                    (prescription_item_id, encounter_id, patient_id, status, administered_at, dose_given, route,
                     reason, administered_by, recorded_by)
                VALUES (:i, :e, :p, :status, :at, :dose, :route, :reason, :staff, :by)
                RETURNING id
                """).param("i", itemId).param("e", encounterId).param("p", patientId).param("status", status)
                .param("at", Timestamp.from(at)).param("dose", dose).param("route", route).param("reason", reason)
                .param("staff", staffId).param("by", recordedBy).query(UUID.class).single();
    }

    public int markInError(UUID id, UUID encounterId, String reason, String by) {
        return jdbc.sql("""
                UPDATE clinical.medication_administration
                SET is_entered_in_error = true, error_reason = :r, marked_in_error_by = :by
                WHERE id = :id AND encounter_id = :e AND NOT is_entered_in_error
                """).param("r", reason).param("by", by).param("id", id).param("e", encounterId).update();
    }

    // ------------------------------------------------------------------ discharge summary

    public List<SummaryRow> summaries(UUID encounterId) {
        return jdbc.sql("""
                SELECT n.id, n.version, n.author_id, concat_ws(' ', s.title, s.full_name) AS author, n.created_at,
                       n.signed_at, n.amends_note_id, n.is_entered_in_error, n.sections::text AS sections, n.content
                FROM clinical.clinical_note AS n JOIN core.staff AS s ON s.id = n.author_id
                WHERE n.encounter_id = :e AND n.note_type = 'DISCHARGE_SUMMARY' AND n.sections IS NOT NULL
                ORDER BY n.created_at, n.id
                """).param("e", encounterId)
                .query((rs, n) -> new SummaryRow(rs.getObject("id", UUID.class), rs.getLong("version"),
                        rs.getObject("author_id", UUID.class), rs.getString("author"), instant(rs, "created_at"),
                        instant(rs, "signed_at"), rs.getObject("amends_note_id", UUID.class),
                        rs.getBoolean("is_entered_in_error"), rs.getString("sections"), rs.getString("content")))
                .list();
    }

    public void lockEncounterSummaries(UUID encounterId) {
        jdbc.sql("SELECT id FROM clinical.encounter WHERE id = :e FOR UPDATE").param("e", encounterId)
                .query(UUID.class).optional();
    }

    public UUID insertSummaryDraft(UUID encounterId, UUID authorId, UUID amends, String content, String sectionsJson) {
        return jdbc.sql("""
                INSERT INTO clinical.clinical_note (encounter_id, note_type, content, author_id, amends_note_id, sections)
                VALUES (:e, 'DISCHARGE_SUMMARY', :c, :a, :amends, CAST(:s AS jsonb))
                RETURNING id
                """).param("e", encounterId).param("c", content).param("a", authorId).param("amends", amends)
                .param("s", sectionsJson).query(UUID.class).single();
    }

    public int updateSummaryDraft(UUID noteId, long version, String content, String sectionsJson) {
        return jdbc.sql("""
                UPDATE clinical.clinical_note SET content = :c, sections = CAST(:s AS jsonb), version = version + 1
                WHERE id = :id AND signed_at IS NULL AND version = :v
                """).param("c", content).param("s", sectionsJson).param("id", noteId).param("v", version).update();
    }

    /** Signs the draft with its final text; 0 when it changed meanwhile. */
    public int signSummary(UUID noteId, long version, String content) {
        return jdbc.sql("""
                UPDATE clinical.clinical_note SET content = :c, signed_at = now(), version = version + 1
                WHERE id = :id AND signed_at IS NULL AND version = :v
                """).param("c", content).param("id", noteId).param("v", version).update();
    }

    public List<RecordedDiagnosis> diagnoses(UUID encounterId) {
        return jdbc.sql("""
                SELECT description, icd10_code, diagnosis_type, is_primary FROM clinical.diagnosis
                WHERE encounter_id = :e AND NOT is_entered_in_error
                ORDER BY diagnosis_type = 'FINAL' DESC, is_primary DESC, created_at
                """).param("e", encounterId)
                .query((rs, n) -> new RecordedDiagnosis(rs.getString("description"), rs.getString("icd10_code"),
                        rs.getString("diagnosis_type"), rs.getBoolean("is_primary")))
                .list();
    }

    public void insertFinalDiagnosis(UUID encounterId, String description, String icd10Code, boolean primary, String by) {
        jdbc.sql("""
                INSERT INTO clinical.diagnosis (encounter_id, icd10_code, description, diagnosis_type, is_primary, diagnosed_by)
                VALUES (:e, :icd, :d, 'FINAL', :p, :by)
                """).param("e", encounterId).param("icd", icd10Code).param("d", description).param("p", primary)
                .param("by", by).update();
    }

    // ------------------------------------------------------------------ mapping

    private static PrescribedLine line(ResultSet rs, int row) throws SQLException {
        return new PrescribedLine(rs.getObject("id", UUID.class), rs.getObject("prescription_id", UUID.class),
                rs.getInt("line_no"), rs.getString("drug_text"), rs.getString("dose"), rs.getString("route"),
                rs.getString("frequency"), rs.getString("timing"), (Integer) rs.getObject("duration_days"),
                rs.getString("instructions"), rs.getString("prescribed_by"), instant(rs, "issued_at"),
                rs.getString("status"), rs.getObject("encounter_id", UUID.class), instant(rs, "last_given_at"));
    }

    private static Administration administration(ResultSet rs, int row) throws SQLException {
        return new Administration(rs.getObject("id", UUID.class), rs.getObject("prescription_item_id", UUID.class),
                rs.getString("status"), instant(rs, "administered_at"), rs.getString("dose_given"), rs.getString("route"),
                rs.getString("reason"), rs.getString("administered_by"), rs.getString("recorded_by"),
                instant(rs, "recorded_at"), rs.getBoolean("is_entered_in_error"), rs.getString("error_reason"));
    }

    private static Instant instant(ResultSet rs, String column) throws SQLException {
        Timestamp value = rs.getTimestamp(column);
        return value == null ? null : value.toInstant();
    }

    private static Instant instant(ResultSet rs, int column) throws SQLException {
        Timestamp value = rs.getTimestamp(column);
        return value == null ? null : value.toInstant();
    }
}
