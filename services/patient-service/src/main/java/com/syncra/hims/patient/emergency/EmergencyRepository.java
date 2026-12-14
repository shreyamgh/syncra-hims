package com.syncra.hims.patient.emergency;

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

/** Casualty visits, triage and the medico-legal case register (schema {@code emergency}). */
@Repository
public class EmergencyRepository {

    public record Visit(UUID id, String number, UUID encounterId, UUID patientId, String uhid, String patientName,
                        String gender, LocalDate dateOfBirth, boolean unidentified, String mergedIntoUhid,
                        Instant arrivedAt, String arrivalMode, String broughtByName, String broughtByRelation,
                        String broughtByMobile, boolean registeredUnidentified, String identificationNote,
                        String chiefComplaint, String triageCategory, Instant triagedAt, String triagedBy, Integer gcs,
                        String status, String attendingDoctor, String disposition, Instant dispositionAt,
                        String dispositionNote, String admissionNumber, String bedCode, String otBookingNumber,
                        UUID mlcId, String mlcNumber, String mlcStatus, long version) {
    }

    public record Triage(UUID id, String category, Integer gcsEye, Integer gcsVerbal, Integer gcsMotor, Integer gcsTotal,
                         String mechanism, String reason, String assessedBy, Instant assessedAt) {
    }

    public record Injury(int injuryNo, String injuryType, String bodySite, String size, String description, String weapon,
                         String nature) {
    }

    public record Amendment(UUID id, String reason, String content, String author, Instant recordedAt) {
    }

    public record Mlc(UUID id, String number, UUID visitId, String erNumber, UUID patientId, String uhid, String patientName,
                      String caseType, Instant incidentAt, String incidentPlace, String broughtByName,
                      String broughtByRelation, String broughtByAddress, String broughtByMobile, String policeStation,
                      Instant policeInformedAt, String policeInformedTo, String gdEntryNumber, String firNumber,
                      String identificationMarks, String history, String examination, String opinion,
                      UUID examiningDoctorId, String examiningDoctor, Instant examinedAt, String status, Instant signedAt,
                      long version) {
    }

    /** One line of the register (no clinical contents). */
    public record MlcEntry(UUID id, String number, String erNumber, String uhid, String patientName, String caseType,
                           String policeStation, String gdEntryNumber, String firNumber, String examiningDoctor,
                           String status, Instant createdAt, int amendments) {
    }

    public record PatientFacts(UUID id, String uhid, boolean active, boolean merged, boolean deceased, boolean unidentified,
                               String gender) {
    }

    private static final String VISIT = """
            SELECT v.id, v.er_number, v.encounter_id, v.patient_id, p.uhid, p.full_name, p.gender, p.date_of_birth,
                   p.is_unidentified, mp.uhid AS merged_into_uhid, v.arrived_at, v.arrival_mode, v.brought_by_name,
                   v.brought_by_relation, v.brought_by_mobile, v.registered_unidentified, v.identification_note,
                   v.chief_complaint, v.triage_category, v.triaged_at, concat_ws(' ', ts.title, ts.full_name) AS triaged_by,
                   (SELECT t.gcs_total FROM emergency.triage t WHERE t.visit_id = v.id AND t.gcs_total IS NOT NULL
                    ORDER BY t.assessed_at DESC LIMIT 1) AS gcs,
                   v.status, concat_ws(' ', ad.title, ad.full_name) AS attending_doctor, v.disposition, v.disposition_at,
                   v.disposition_note, a.admission_number, bed.bed_code, ob.booking_number AS ot_booking_number,
                   m.id AS mlc_id, m.mlc_number, m.status AS mlc_status, v.version
            FROM emergency.visit v
            JOIN patient.patient p ON p.id = v.patient_id
            LEFT JOIN patient.patient mp ON mp.id = p.merged_into_id
            JOIN clinical.encounter e ON e.id = v.encounter_id
            LEFT JOIN core.staff ad ON ad.id = e.attending_doctor_id
            LEFT JOIN core.staff ts ON ts.id = v.triaged_by
            LEFT JOIN ipd.admission a ON a.id = v.admission_id
            LEFT JOIN LATERAL (SELECT bd.bed_code FROM ipd.bed_assignment ba JOIN ipd.bed bd ON bd.id = ba.bed_id
                               WHERE ba.admission_id = a.id AND ba.released_at IS NULL LIMIT 1) bed ON true
            LEFT JOIN ot.booking ob ON ob.id = v.ot_booking_id
            LEFT JOIN emergency.mlc m ON m.visit_id = v.id
            """;

    private final JdbcClient jdbc;

    public EmergencyRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    // ------------------------------------------------------------------ patients

    public Optional<PatientFacts> patient(String uhid) {
        return jdbc.sql("""
                SELECT id, uhid, is_active, merged_into_id IS NOT NULL AS merged, is_deceased, is_unidentified, gender
                FROM patient.patient WHERE uhid = :uhid
                """).param("uhid", uhid).query(EmergencyRepository::patientFacts).optional();
    }

    public Optional<PatientFacts> patient(UUID id) {
        return jdbc.sql("""
                SELECT id, uhid, is_active, merged_into_id IS NOT NULL AS merged, is_deceased, is_unidentified, gender
                FROM patient.patient WHERE id = :id
                """).param("id", id).query(EmergencyRepository::patientFacts).optional();
    }

    /** The UHID care continues under: the record itself, or the one it was merged into. */
    public String survivingUhid(UUID patientId) {
        return jdbc.sql("""
                SELECT COALESCE(m.uhid, p.uhid) FROM patient.patient p LEFT JOIN patient.patient m ON m.id = p.merged_into_id
                WHERE p.id = :id
                """).param("id", patientId).query(String.class).single();
    }

    public UUID insertPatient(String firstName, String middleName, String lastName, String gender, LocalDate dateOfBirth,
                              boolean dobEstimated, String mobile, boolean unidentified, String actor) {
        return jdbc.sql("""
                INSERT INTO patient.patient (first_name, middle_name, last_name, gender, date_of_birth, dob_is_estimated, mobile,
                                             registration_source, is_unidentified, created_by)
                VALUES (:first, :middle, :last, :gender, :dob, :estimated, :mobile, 'EMERGENCY', :unidentified, :actor)
                RETURNING id
                """).param("first", firstName).param("middle", middleName).param("last", lastName).param("gender", gender)
                .param("dob", dateOfBirth).param("estimated", dobEstimated).param("mobile", mobile)
                .param("unidentified", unidentified).param("actor", actor).query(UUID.class).single();
    }

    public void identify(UUID patientId, String firstName, String middleName, String lastName, String gender,
                         LocalDate dateOfBirth, boolean dobEstimated, String mobile, String address, String city, String actor) {
        jdbc.sql("""
                UPDATE patient.patient SET first_name = :first, middle_name = :middle, last_name = :last, gender = :gender,
                       date_of_birth = :dob, dob_is_estimated = :estimated, mobile = :mobile, address_line = :address,
                       city_village = :city, is_unidentified = false, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("first", firstName).param("middle", middleName).param("last", lastName).param("gender", gender)
                .param("dob", dateOfBirth).param("estimated", dobEstimated).param("mobile", mobile).param("address", address)
                .param("city", city).param("actor", actor).param("id", patientId).update();
    }

    public void merge(UUID patientId, UUID survivorId, String actor) {
        jdbc.sql("""
                UPDATE patient.patient SET merged_into_id = :survivor, is_active = false, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("survivor", survivorId).param("actor", actor).param("id", patientId).update();
    }

    // ------------------------------------------------------------------ visits

    public UUID insertEncounter(UUID patientId, UUID doctorId, Instant at, String actor) {
        return jdbc.sql("""
                INSERT INTO clinical.encounter (patient_id, encounter_type, department_id, attending_doctor_id, status, started_at,
                                                created_by)
                SELECT :p, 'EMERGENCY', id, :d, 'IN_PROGRESS', :at, :actor FROM core.department WHERE code = 'EMER'
                RETURNING id
                """).param("p", patientId).param("d", doctorId).param("at", utc(at)).param("actor", actor)
                .query(UUID.class).single();
    }

    public UUID insertVisit(UUID encounterId, UUID patientId, Instant arrivedAt, String arrivalMode, String broughtByName,
                            String broughtByRelation, String broughtByMobile, boolean unidentified, String identificationNote,
                            String chiefComplaint, String actor) {
        return jdbc.sql("""
                INSERT INTO emergency.visit (encounter_id, patient_id, arrived_at, arrival_mode, brought_by_name,
                                             brought_by_relation, brought_by_mobile, registered_unidentified,
                                             identification_note, chief_complaint, created_by)
                VALUES (:e, :p, :at, :mode, :by, :relation, :mobile, :unidentified, :note, :complaint, :actor)
                RETURNING id
                """).param("e", encounterId).param("p", patientId).param("at", utc(arrivedAt)).param("mode", arrivalMode)
                .param("by", broughtByName).param("relation", broughtByRelation).param("mobile", broughtByMobile)
                .param("unidentified", unidentified).param("note", identificationNote).param("complaint", chiefComplaint)
                .param("actor", actor).query(UUID.class).single();
    }

    public boolean hasOpenVisit(UUID patientId) {
        return jdbc.sql("SELECT EXISTS (SELECT 1 FROM emergency.visit WHERE patient_id = :p AND status <> 'DISPOSED')")
                .param("p", patientId).query(Boolean.class).single();
    }

    public List<Visit> board() {
        return jdbc.sql(VISIT + """
                WHERE v.status <> 'DISPOSED'
                ORDER BY CASE v.triage_category WHEN 'RED' THEN 0 WHEN 'YELLOW' THEN 1 WHEN 'GREEN' THEN 3 ELSE 2 END, v.arrived_at
                """).query(EmergencyRepository::visit).list();
    }

    public List<Visit> register(Instant from, Instant to) {
        return jdbc.sql(VISIT + " WHERE v.arrived_at >= :from AND v.arrived_at < :to ORDER BY v.arrived_at DESC")
                .param("from", utc(from)).param("to", utc(to)).query(EmergencyRepository::visit).list();
    }

    public Optional<Visit> visit(UUID id) {
        return jdbc.sql(VISIT + " WHERE v.id = :id").param("id", id).query(EmergencyRepository::visit).optional();
    }

    public Optional<String> lockVisit(UUID id) {
        return jdbc.sql("SELECT status FROM emergency.visit WHERE id = :id FOR UPDATE").param("id", id).query(String.class).optional();
    }

    public void attend(UUID visitId, UUID encounterId, UUID doctorId, String actor) {
        jdbc.sql("UPDATE emergency.visit SET status = 'IN_TREATMENT', version = version + 1, updated_by = :actor WHERE id = :id")
                .param("actor", actor).param("id", visitId).update();
        if (doctorId != null) {
            jdbc.sql("UPDATE clinical.encounter SET attending_doctor_id = :d, updated_by = :actor WHERE id = :id")
                    .param("d", doctorId).param("actor", actor).param("id", encounterId).update();
        }
    }

    public void dispose(UUID visitId, String disposition, String note, UUID staffId, UUID admissionId, UUID otBookingId,
                        Instant at, String actor) {
        jdbc.sql("""
                UPDATE emergency.visit SET status = 'DISPOSED', disposition = :d, disposition_at = :at, disposition_note = :note,
                       disposed_by = :staff, admission_id = :admission, ot_booking_id = :ot, version = version + 1,
                       updated_by = :actor
                WHERE id = :id
                """).param("d", disposition).param("at", utc(at)).param("note", note).param("staff", staffId)
                .param("admission", admissionId).param("ot", otBookingId).param("actor", actor).param("id", visitId).update();
    }

    public void finishEncounter(UUID encounterId, Instant at, String actor) {
        jdbc.sql("""
                UPDATE clinical.encounter SET status = 'FINISHED', ended_at = :at, updated_by = :actor
                WHERE id = :id AND status <> 'FINISHED'
                """).param("at", utc(at)).param("actor", actor).param("id", encounterId).update();
    }

    public void triage(UUID visitId, String category, Integer eye, Integer verbal, Integer motor, String mechanism,
                       String reason, UUID staffId) {
        jdbc.sql("""
                INSERT INTO emergency.triage (visit_id, category, gcs_eye, gcs_verbal, gcs_motor, mechanism, reason, assessed_by)
                VALUES (:v, :c, :e, :vb, :m, :mech, :reason, :staff)
                """).param("v", visitId).param("c", category).param("e", shortOf(eye)).param("vb", shortOf(verbal))
                .param("m", shortOf(motor)).param("mech", mechanism).param("reason", reason).param("staff", staffId).update();
    }

    public List<Triage> triages(UUID visitId) {
        return jdbc.sql("""
                SELECT t.*, concat_ws(' ', s.title, s.full_name) AS assessor
                FROM emergency.triage t JOIN core.staff s ON s.id = t.assessed_by
                WHERE t.visit_id = :v ORDER BY t.assessed_at DESC, t.id DESC
                """).param("v", visitId).query((rs, n) -> new Triage(rs.getObject("id", UUID.class), rs.getString("category"),
                        intOrNull(rs, "gcs_eye"), intOrNull(rs, "gcs_verbal"), intOrNull(rs, "gcs_motor"),
                        intOrNull(rs, "gcs_total"), rs.getString("mechanism"), rs.getString("reason"),
                        rs.getString("assessor"), instant(rs, "assessed_at"))).list();
    }

    // ------------------------------------------------------------------ medico-legal cases

    public UUID insertMlc(UUID visitId, UUID encounterId, UUID patientId, Mlc m, UUID doctorId, Instant examinedAt, String actor) {
        return jdbc.sql("""
                INSERT INTO emergency.mlc (visit_id, encounter_id, patient_id, case_type, incident_at, incident_place,
                                           brought_by_name, brought_by_relation, brought_by_address, brought_by_mobile,
                                           police_station, police_informed_at, police_informed_to, gd_entry_number, fir_number,
                                           identification_marks, history, examination, opinion, examining_doctor_id,
                                           examined_at, created_by)
                VALUES (:v, :e, :p, :type, :incidentAt, :place, :by, :relation, :address, :mobile, :ps, :informedAt,
                        :informedTo, :gd, :fir, :marks, :history, :exam, :opinion, :doctor, :examinedAt, :actor)
                RETURNING id
                """).param("v", visitId).param("e", encounterId).param("p", patientId)
                .param("type", m.caseType()).param("incidentAt", utc(m.incidentAt())).param("place", m.incidentPlace())
                .param("by", m.broughtByName()).param("relation", m.broughtByRelation()).param("address", m.broughtByAddress())
                .param("mobile", m.broughtByMobile()).param("ps", m.policeStation()).param("informedAt", utc(m.policeInformedAt()))
                .param("informedTo", m.policeInformedTo()).param("gd", m.gdEntryNumber()).param("fir", m.firNumber())
                .param("marks", m.identificationMarks()).param("history", m.history()).param("exam", m.examination())
                .param("opinion", m.opinion()).param("doctor", doctorId).param("examinedAt", utc(examinedAt))
                .param("actor", actor).query(UUID.class).single();
    }

    public void updateMlc(UUID id, Mlc m, String actor) {
        jdbc.sql("""
                UPDATE emergency.mlc SET case_type = :type, incident_at = :incidentAt, incident_place = :place,
                       brought_by_name = :by, brought_by_relation = :relation, brought_by_address = :address,
                       brought_by_mobile = :mobile, police_station = :ps, police_informed_at = :informedAt,
                       police_informed_to = :informedTo, gd_entry_number = :gd, fir_number = :fir,
                       identification_marks = :marks, history = :history, examination = :exam, opinion = :opinion,
                       version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("type", m.caseType()).param("incidentAt", utc(m.incidentAt())).param("place", m.incidentPlace())
                .param("by", m.broughtByName()).param("relation", m.broughtByRelation()).param("address", m.broughtByAddress())
                .param("mobile", m.broughtByMobile()).param("ps", m.policeStation()).param("informedAt", utc(m.policeInformedAt()))
                .param("informedTo", m.policeInformedTo()).param("gd", m.gdEntryNumber()).param("fir", m.firNumber())
                .param("marks", m.identificationMarks()).param("history", m.history()).param("exam", m.examination())
                .param("opinion", m.opinion()).param("actor", actor).param("id", id).update();
    }

    public void replaceInjuries(UUID mlcId, List<Injury> injuries) {
        jdbc.sql("DELETE FROM emergency.mlc_injury WHERE mlc_id = :m").param("m", mlcId).update();
        int n = 1;
        for (Injury i : injuries) {
            jdbc.sql("""
                    INSERT INTO emergency.mlc_injury (mlc_id, injury_no, injury_type, body_site, size, description, weapon, nature)
                    VALUES (:m, :n, :type, :site, :size, :description, :weapon, :nature)
                    """).param("m", mlcId).param("n", (short) n++).param("type", i.injuryType()).param("site", i.bodySite())
                    .param("size", i.size()).param("description", i.description()).param("weapon", i.weapon())
                    .param("nature", i.nature()).update();
        }
    }

    public void signMlc(UUID id, Instant at, String actor) {
        jdbc.sql("""
                UPDATE emergency.mlc SET status = 'SIGNED', signed_at = :at, version = version + 1, updated_by = :actor
                WHERE id = :id
                """).param("at", utc(at)).param("actor", actor).param("id", id).update();
    }

    public void amendMlc(UUID id, String reason, String content, UUID authorId, String actor) {
        jdbc.sql("""
                INSERT INTO emergency.mlc_amendment (mlc_id, reason, content, author_id, recorded_by)
                VALUES (:m, :r, :c, :a, :actor)
                """).param("m", id).param("r", reason).param("c", content).param("a", authorId).param("actor", actor).update();
    }

    public Optional<String> lockMlc(UUID id) {
        return jdbc.sql("SELECT status FROM emergency.mlc WHERE id = :id FOR UPDATE").param("id", id).query(String.class).optional();
    }

    public Optional<Mlc> mlc(UUID id) {
        return jdbc.sql("""
                SELECT m.*, v.er_number, p.uhid, p.full_name, concat_ws(' ', s.title, s.full_name) AS examining_doctor
                FROM emergency.mlc m JOIN emergency.visit v ON v.id = m.visit_id JOIN patient.patient p ON p.id = m.patient_id
                JOIN core.staff s ON s.id = m.examining_doctor_id
                WHERE m.id = :id
                """).param("id", id).query((rs, n) -> new Mlc(rs.getObject("id", UUID.class), rs.getString("mlc_number"),
                        rs.getObject("visit_id", UUID.class), rs.getString("er_number"), rs.getObject("patient_id", UUID.class),
                        rs.getString("uhid"), rs.getString("full_name"), rs.getString("case_type"), instant(rs, "incident_at"),
                        rs.getString("incident_place"), rs.getString("brought_by_name"), rs.getString("brought_by_relation"),
                        rs.getString("brought_by_address"), rs.getString("brought_by_mobile"), rs.getString("police_station"),
                        instant(rs, "police_informed_at"), rs.getString("police_informed_to"), rs.getString("gd_entry_number"),
                        rs.getString("fir_number"), rs.getString("identification_marks"), rs.getString("history"),
                        rs.getString("examination"), rs.getString("opinion"), rs.getObject("examining_doctor_id", UUID.class),
                        rs.getString("examining_doctor"), instant(rs, "examined_at"), rs.getString("status"),
                        instant(rs, "signed_at"), rs.getLong("version"))).optional();
    }

    public List<Injury> injuries(UUID mlcId) {
        return jdbc.sql("SELECT * FROM emergency.mlc_injury WHERE mlc_id = :m ORDER BY injury_no").param("m", mlcId)
                .query((rs, n) -> new Injury(rs.getInt("injury_no"), rs.getString("injury_type"), rs.getString("body_site"),
                        rs.getString("size"), rs.getString("description"), rs.getString("weapon"), rs.getString("nature")))
                .list();
    }

    public List<Amendment> amendments(UUID mlcId) {
        return jdbc.sql("""
                SELECT a.id, a.reason, a.content, concat_ws(' ', s.title, s.full_name) AS author, a.recorded_at
                FROM emergency.mlc_amendment a JOIN core.staff s ON s.id = a.author_id
                WHERE a.mlc_id = :m ORDER BY a.recorded_at
                """).param("m", mlcId).query((rs, n) -> new Amendment(rs.getObject("id", UUID.class), rs.getString("reason"),
                        rs.getString("content"), rs.getString("author"), instant(rs, "recorded_at"))).list();
    }

    public List<MlcEntry> mlcRegister(Instant from, Instant to) {
        return jdbc.sql("""
                SELECT m.id, m.mlc_number, v.er_number, p.uhid, p.full_name, m.case_type, m.police_station, m.gd_entry_number,
                       m.fir_number, concat_ws(' ', s.title, s.full_name) AS examining_doctor, m.status, m.created_at,
                       (SELECT count(*) FROM emergency.mlc_amendment a WHERE a.mlc_id = m.id) AS amendments
                FROM emergency.mlc m JOIN emergency.visit v ON v.id = m.visit_id JOIN patient.patient p ON p.id = m.patient_id
                JOIN core.staff s ON s.id = m.examining_doctor_id
                WHERE m.created_at >= :from AND m.created_at < :to
                ORDER BY m.created_at DESC
                """).param("from", utc(from)).param("to", utc(to)).query((rs, n) -> new MlcEntry(rs.getObject("id", UUID.class),
                        rs.getString("mlc_number"), rs.getString("er_number"), rs.getString("uhid"), rs.getString("full_name"),
                        rs.getString("case_type"), rs.getString("police_station"), rs.getString("gd_entry_number"),
                        rs.getString("fir_number"), rs.getString("examining_doctor"), rs.getString("status"),
                        instant(rs, "created_at"), rs.getInt("amendments"))).list();
    }

    // ------------------------------------------------------------------ mapping

    private static Visit visit(ResultSet rs, int n) throws SQLException {
        return new Visit(rs.getObject("id", UUID.class), rs.getString("er_number"), rs.getObject("encounter_id", UUID.class),
                rs.getObject("patient_id", UUID.class), rs.getString("uhid"), rs.getString("full_name"), rs.getString("gender"),
                rs.getDate("date_of_birth") == null ? null : rs.getDate("date_of_birth").toLocalDate(),
                rs.getBoolean("is_unidentified"), rs.getString("merged_into_uhid"), instant(rs, "arrived_at"),
                rs.getString("arrival_mode"), rs.getString("brought_by_name"), rs.getString("brought_by_relation"),
                rs.getString("brought_by_mobile"), rs.getBoolean("registered_unidentified"), rs.getString("identification_note"),
                rs.getString("chief_complaint"), rs.getString("triage_category"), instant(rs, "triaged_at"),
                blankToNull(rs.getString("triaged_by")), intOrNull(rs, "gcs"), rs.getString("status"),
                blankToNull(rs.getString("attending_doctor")), rs.getString("disposition"), instant(rs, "disposition_at"),
                rs.getString("disposition_note"), rs.getString("admission_number"), rs.getString("bed_code"),
                rs.getString("ot_booking_number"), rs.getObject("mlc_id", UUID.class), rs.getString("mlc_number"),
                rs.getString("mlc_status"), rs.getLong("version"));
    }

    private static PatientFacts patientFacts(ResultSet rs, int n) throws SQLException {
        return new PatientFacts(rs.getObject("id", UUID.class), rs.getString("uhid"), rs.getBoolean("is_active"),
                rs.getBoolean("merged"), rs.getBoolean("is_deceased"), rs.getBoolean("is_unidentified"), rs.getString("gender"));
    }

    static Instant instant(ResultSet rs, String column) throws SQLException {
        OffsetDateTime value = rs.getObject(column, OffsetDateTime.class);
        return value == null ? null : value.toInstant();
    }

    static OffsetDateTime utc(Instant instant) {
        return instant == null ? null : instant.atOffset(ZoneOffset.UTC);
    }

    private static Integer intOrNull(ResultSet rs, String column) throws SQLException {
        Object value = rs.getObject(column);
        return value == null ? null : ((Number) value).intValue();
    }

    private static Short shortOf(Integer value) {
        return value == null ? null : value.shortValue();
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s;
    }
}
