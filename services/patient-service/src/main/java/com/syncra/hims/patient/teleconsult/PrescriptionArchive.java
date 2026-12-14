package com.syncra.hims.patient.teleconsult;

import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import java.math.BigDecimal;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Files the PDF of a signed teleconsultation prescription in its encounter, in the transaction that
 * signs it: the prescription is never issued without its archived copy. The database keeps the copy
 * write-once and checks its SHA-256.
 */
@Service
public class PrescriptionArchive {

    private final JdbcClient jdbc;
    private final TeleconsultRepository repository;
    private final TeleconsultProperties properties;
    private final HospitalTime time;
    private final CurrentUser currentUser;
    private final AuditService audit;

    public PrescriptionArchive(JdbcClient jdbc, TeleconsultRepository repository, TeleconsultProperties properties,
                               HospitalTime time, CurrentUser currentUser, AuditService audit) {
        this.jdbc = jdbc;
        this.repository = repository;
        this.properties = properties;
        this.time = time;
        this.currentUser = currentUser;
        this.audit = audit;
    }

    private record Header(UUID encounterId, UUID patientId, Instant issuedAt, String advice, LocalDate followUp,
                          String doctorName, String qualification, String registration, String department,
                          String patientName, String uhid, LocalDate dateOfBirth, String gender, String requestNumber) {
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void archive(UUID prescriptionId) {
        Header h = jdbc.sql("""
                SELECT rx.encounter_id, rx.patient_id, rx.issued_at, rx.advice, rx.follow_up_date,
                       concat_ws(' ', s.title, s.full_name) AS doctor, s.qualification, s.council_registration,
                       d.name AS department, p.full_name, p.uhid, p.date_of_birth, p.gender, r.request_number
                FROM clinical.prescription rx
                JOIN clinical.encounter e ON e.id = rx.encounter_id
                JOIN patient.patient p ON p.id = rx.patient_id
                JOIN core.staff s ON s.id = rx.prescribed_by
                JOIN core.department d ON d.id = e.department_id
                LEFT JOIN teleconsult.request r ON r.encounter_id = e.id
                WHERE rx.id = :id AND rx.status = 'ISSUED'
                """).param("id", prescriptionId).query((rs, n) -> new Header(rs.getObject("encounter_id", UUID.class),
                rs.getObject("patient_id", UUID.class), rs.getObject("issued_at", OffsetDateTime.class).toInstant(),
                rs.getString("advice"), rs.getObject("follow_up_date", LocalDate.class), rs.getString("doctor"),
                rs.getString("qualification"), rs.getString("council_registration"), rs.getString("department"),
                rs.getString("full_name"), rs.getString("uhid"), rs.getObject("date_of_birth", LocalDate.class),
                rs.getString("gender"), rs.getString("request_number"))).single();

        List<String> complaints = jdbc.sql("""
                SELECT description || CASE WHEN duration_value IS NULL THEN ''
                                           ELSE ' (' || duration_value || ' ' || lower(duration_unit) || ')' END
                FROM clinical.complaint WHERE encounter_id = :e AND NOT is_entered_in_error
                ORDER BY is_chief DESC, created_at, id
                """).param("e", h.encounterId()).query(String.class).list();
        List<String> diagnoses = jdbc.sql("""
                SELECT description || COALESCE(' (ICD-10 ' || icd10_code || ')', '') || ', ' || lower(diagnosis_type)
                FROM clinical.diagnosis WHERE encounter_id = :e AND NOT is_entered_in_error
                ORDER BY is_primary DESC, created_at, id
                """).param("e", h.encounterId()).query(String.class).list();
        List<PrescriptionPdf.Item> items = jdbc.sql("""
                SELECT line_no, drug_text, dose, route, frequency, timing, duration_days, quantity, instructions
                FROM clinical.prescription_item WHERE prescription_id = :id ORDER BY line_no
                """).param("id", prescriptionId).query((rs, n) -> new PrescriptionPdf.Item(rs.getInt("line_no"),
                rs.getString("drug_text"), rs.getString("dose"), rs.getString("route"), rs.getString("frequency"),
                rs.getString("timing"), (Integer) rs.getObject("duration_days"), rs.getObject("quantity", BigDecimal.class),
                rs.getString("instructions"))).list();

        byte[] pdf = PrescriptionPdf.render(new PrescriptionPdf.Content(properties.hospitalName(),
                properties.hospitalAddress(), properties.hospitalPhone(), h.requestNumber(), prescriptionId, h.issuedAt(),
                h.doctorName(), h.qualification(), h.registration(), h.department(), h.patientName(), h.uhid(),
                time.ageInYears(h.dateOfBirth()), h.gender(), complaints, diagnoses, items, h.advice(), h.followUp()),
                time.zone());
        String sha256 = sha256(pdf);
        repository.insertDocument(h.encounterId(), h.patientId(), prescriptionId,
                "Prescription " + time.dateOf(h.issuedAt()), pdf, sha256, currentUser.subject());
        audit.record(Action.CREATE, "encounter_document", prescriptionId, h.patientId(),
                Map.of("type", "PRESCRIPTION", "bytes", pdf.length, "sha256", sha256));
    }

    static String sha256(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
