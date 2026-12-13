package com.syncra.hims.pharmacy.ward;

import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.stream.Collectors;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** Ward indents and their lines ({@code pharmacy.ward_indent}, guarded and audited by triggers). */
@Repository
public class WardIndentRepository {

    public record IndentLine(UUID id, int lineNo, String itemType, UUID drugId, String drugCode, String itemText,
                             String unit, BigDecimal requested, BigDecimal issued, String remarks) {
    }

    public record Indent(UUID id, String number, String wardCode, String wardName, String bedCode, UUID admissionId,
                         String admissionNumber, String uhid, String patientName, String store, String storeName,
                         String priority, String status, String remarks, String raisedBy, Instant createdAt,
                         Instant submittedAt, Instant issuedAt, String issuedBy, Instant cancelledAt,
                         String cancelReason, long version, List<IndentLine> lines) {
    }

    /** Where an indent goes: ward, bed and the patient in it. */
    public record Target(UUID wardId, UUID bedId, UUID admissionId) {
    }

    private static final String HEADER = """
            SELECT i.id, i.indent_number, w.code AS ward_code, w.name AS ward_name, b.bed_code, i.admission_id,
                   a.admission_number, p.uhid, p.full_name AS patient_name, st.code AS store, st.name AS store_name,
                   i.priority, i.status, i.remarks, concat_ws(' ', rs.title, rs.full_name) AS raised_by,
                   i.created_at, i.submitted_at, i.issued_at, concat_ws(' ', iss.title, iss.full_name) AS issued_by,
                   i.cancelled_at, i.cancel_reason, i.version
            FROM pharmacy.ward_indent AS i
            JOIN ipd.ward AS w ON w.id = i.ward_id
            JOIN pharmacy.store AS st ON st.id = i.store_id
            JOIN core.staff AS rs ON rs.id = i.raised_by
            LEFT JOIN core.staff AS iss ON iss.id = i.issued_by
            LEFT JOIN ipd.bed AS b ON b.id = i.bed_id
            LEFT JOIN ipd.admission AS a ON a.id = i.admission_id
            LEFT JOIN patient.patient AS p ON p.id = a.patient_id
            """;

    private final JdbcClient jdbc;

    public WardIndentRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public List<Indent> list(String wardCode, List<String> statuses, int limit) {
        List<Indent> headers = jdbc.sql(HEADER + """
                 WHERE (CAST(:ward AS text) IS NULL OR w.code = :ward) AND i.status IN (:statuses)
                ORDER BY CASE i.status WHEN 'SUBMITTED' THEN 0 WHEN 'DRAFT' THEN 1 ELSE 2 END,
                         CASE i.priority WHEN 'STAT' THEN 0 WHEN 'URGENT' THEN 1 ELSE 2 END,
                         COALESCE(i.submitted_at, i.created_at) DESC
                LIMIT :limit
                """).param("ward", wardCode).param("statuses", statuses).param("limit", limit)
                .query((rs, n) -> header(rs, List.of())).list();
        if (headers.isEmpty()) {
            return headers;
        }
        Map<UUID, List<IndentLine>> lines = jdbc.sql("""
                SELECT l.*, d.code AS drug_code FROM pharmacy.ward_indent_line AS l
                LEFT JOIN pharmacy.drug AS d ON d.id = l.drug_id
                WHERE l.indent_id IN (:ids) ORDER BY l.line_no
                """).param("ids", headers.stream().map(Indent::id).toList())
                .query((rs, n) -> Map.entry(rs.getObject("indent_id", UUID.class), line(rs)))
                .list().stream()
                .collect(Collectors.groupingBy(Map.Entry::getKey,
                        Collectors.mapping(Map.Entry::getValue, Collectors.toList())));
        return headers.stream().map(h -> withLines(h, lines.getOrDefault(h.id(), List.of()))).toList();
    }

    public Optional<Indent> find(UUID id) {
        return jdbc.sql(HEADER + " WHERE i.id = :id").param("id", id).query((rs, n) -> header(rs, List.of())).optional()
                .map(h -> withLines(h, lines(id)));
    }

    /** Locks the indent row for a status change; returns its status and version. */
    public Optional<Map.Entry<String, Long>> lock(UUID id) {
        return jdbc.sql("SELECT status, version FROM pharmacy.ward_indent WHERE id = :id FOR UPDATE").param("id", id)
                .query((rs, n) -> Map.entry(rs.getString("status"), rs.getLong("version"))).optional();
    }

    public Optional<Target> target(String wardCode, String bedCode) {
        return jdbc.sql("""
                SELECT w.id AS ward_id, b.id AS bed_id, ba.admission_id
                FROM ipd.ward AS w
                LEFT JOIN ipd.bed AS b ON b.ward_id = w.id AND b.bed_code = :bed
                LEFT JOIN ipd.bed_assignment AS ba ON ba.bed_id = b.id AND ba.released_at IS NULL
                WHERE w.code = :ward AND w.is_active
                """).param("ward", wardCode).param("bed", bedCode == null ? "" : bedCode)
                .query((rs, n) -> new Target(rs.getObject("ward_id", UUID.class), rs.getObject("bed_id", UUID.class),
                        rs.getObject("admission_id", UUID.class)))
                .optional();
    }

    public UUID insert(Target target, UUID admissionId, UUID storeId, String priority, String remarks, UUID raisedBy,
                       String subject) {
        return jdbc.sql("""
                INSERT INTO pharmacy.ward_indent (ward_id, bed_id, admission_id, store_id, priority, remarks, raised_by,
                                                  created_by)
                VALUES (:ward, :bed, :admission, :store, :priority, :remarks, :by, :subject)
                RETURNING id
                """).param("ward", target.wardId()).param("bed", target.bedId()).param("admission", admissionId)
                .param("store", storeId).param("priority", priority).param("remarks", remarks).param("by", raisedBy)
                .param("subject", subject).query(UUID.class).single();
    }

    public int updateDraft(UUID id, long version, Target target, UUID admissionId, UUID storeId, String priority,
                           String remarks, String subject) {
        return jdbc.sql("""
                UPDATE pharmacy.ward_indent
                SET ward_id = :ward, bed_id = :bed, admission_id = :admission, store_id = :store, priority = :priority,
                    remarks = :remarks, version = version + 1, updated_by = :subject
                WHERE id = :id AND version = :v AND status = 'DRAFT'
                """).param("ward", target.wardId()).param("bed", target.bedId()).param("admission", admissionId)
                .param("store", storeId).param("priority", priority).param("remarks", remarks)
                .param("subject", subject).param("id", id).param("v", version).update();
    }

    public void deleteLines(UUID indentId) {
        jdbc.sql("DELETE FROM pharmacy.ward_indent_line WHERE indent_id = :id").param("id", indentId).update();
    }

    public void insertLine(UUID indentId, int lineNo, String itemType, UUID drugId, String itemText, String unit,
                           BigDecimal quantity, String remarks) {
        jdbc.sql("""
                INSERT INTO pharmacy.ward_indent_line (indent_id, line_no, item_type, drug_id, item_text, unit,
                                                       quantity_requested, remarks)
                VALUES (:i, :n, :type, :drug, :text, :unit, :q, :remarks)
                """).param("i", indentId).param("n", lineNo).param("type", itemType).param("drug", drugId)
                .param("text", itemText).param("unit", unit).param("q", quantity).param("remarks", remarks).update();
    }

    public void issued(UUID lineId, BigDecimal quantity) {
        jdbc.sql("UPDATE pharmacy.ward_indent_line SET quantity_issued = :q WHERE id = :id")
                .param("q", quantity).param("id", lineId).update();
    }

    public void submit(UUID id, Instant at, String subject) {
        jdbc.sql("""
                UPDATE pharmacy.ward_indent SET status = 'SUBMITTED', submitted_at = :at, version = version + 1,
                       updated_by = :subject
                WHERE id = :id
                """).param("at", Timestamp.from(at)).param("subject", subject).param("id", id).update();
    }

    public void markIssued(UUID id, Instant at, UUID staffId, String subject) {
        jdbc.sql("""
                UPDATE pharmacy.ward_indent SET status = 'ISSUED', issued_at = :at, issued_by = :staff,
                       version = version + 1, updated_by = :subject
                WHERE id = :id
                """).param("at", Timestamp.from(at)).param("staff", staffId).param("subject", subject).param("id", id)
                .update();
    }

    public void cancel(UUID id, Instant at, String reason, String subject) {
        jdbc.sql("""
                UPDATE pharmacy.ward_indent SET status = 'CANCELLED', cancelled_at = :at, cancel_reason = :reason,
                       version = version + 1, updated_by = :subject
                WHERE id = :id
                """).param("at", Timestamp.from(at)).param("reason", reason).param("subject", subject).param("id", id)
                .update();
    }

    private List<IndentLine> lines(UUID indentId) {
        return jdbc.sql("""
                SELECT l.*, d.code AS drug_code FROM pharmacy.ward_indent_line AS l
                LEFT JOIN pharmacy.drug AS d ON d.id = l.drug_id
                WHERE l.indent_id = :id ORDER BY l.line_no
                """).param("id", indentId).query((rs, n) -> line(rs)).list();
    }

    private static Indent withLines(Indent h, List<IndentLine> lines) {
        return new Indent(h.id(), h.number(), h.wardCode(), h.wardName(), h.bedCode(), h.admissionId(),
                h.admissionNumber(), h.uhid(), h.patientName(), h.store(), h.storeName(), h.priority(), h.status(),
                h.remarks(), h.raisedBy(), h.createdAt(), h.submittedAt(), h.issuedAt(), h.issuedBy(), h.cancelledAt(),
                h.cancelReason(), h.version(), lines);
    }

    private static Indent header(ResultSet rs, List<IndentLine> lines) throws SQLException {
        return new Indent(rs.getObject("id", UUID.class), rs.getString("indent_number"), rs.getString("ward_code"),
                rs.getString("ward_name"), rs.getString("bed_code"), rs.getObject("admission_id", UUID.class),
                rs.getString("admission_number"), rs.getString("uhid"), rs.getString("patient_name"),
                rs.getString("store"), rs.getString("store_name"), rs.getString("priority"), rs.getString("status"),
                rs.getString("remarks"), rs.getString("raised_by"), instant(rs, "created_at"),
                instant(rs, "submitted_at"), instant(rs, "issued_at"), blankToNull(rs.getString("issued_by")),
                instant(rs, "cancelled_at"), rs.getString("cancel_reason"), rs.getLong("version"), lines);
    }

    private static IndentLine line(ResultSet rs) throws SQLException {
        return new IndentLine(rs.getObject("id", UUID.class), rs.getInt("line_no"), rs.getString("item_type"),
                rs.getObject("drug_id", UUID.class), rs.getString("drug_code"), rs.getString("item_text"),
                rs.getString("unit"), rs.getBigDecimal("quantity_requested"), rs.getBigDecimal("quantity_issued"),
                rs.getString("remarks"));
    }

    private static Instant instant(ResultSet rs, String column) throws SQLException {
        Timestamp value = rs.getTimestamp(column);
        return value == null ? null : value.toInstant();
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value;
    }
}
