package com.syncra.hims.patient.readiness;

import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.emr.cdss.CdssClient;
import com.syncra.hims.patient.emr.cdss.CdssProperties;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Go-live readiness of the clinical knowledge the system relies on. Two things must be signed off
 * by the hospital before patients are treated with it, and neither is ever marked reviewed by the
 * software itself:
 * <ul>
 *   <li>the drug-safety knowledge base ({@code knowledge.json}): reviewed when the pharmacist and
 *       drug & therapeutics committee have reviewed it and set {@code "reviewed": true} in the file
 *       the AI service loads;</li>
 *   <li>the laboratory reference intervals and critical limits ({@code clinical.lab_analyte}):
 *       signed off by the laboratory director against the lab's validated intervals (NABL /
 *       ISO 15189). A sign-off covers the intervals as they were; changing any re-opens it.</li>
 * </ul>
 */
@Service
public class ReadinessService {

    private static final Logger log = LoggerFactory.getLogger(ReadinessService.class);

    public enum KnowledgeStatus { REVIEWED, NOT_REVIEWED, UNAVAILABLE }

    public enum RangesStatus { SIGNED_OFF, CHANGED_SINCE_SIGN_OFF, NOT_SIGNED_OFF }

    public record Knowledge(KnowledgeStatus status, String version, String reviewNote, Integer interactions,
                            Integer generics, String howTo) {
    }

    public record SignOff(UUID id, String signatoryName, String signatoryDesignation, String authorityReference,
                          String note, String recordedBy, Instant recordedAt, int parameters, boolean current) {
    }

    public record LabRanges(RangesStatus status, int parameters, int withoutInterval, int withoutLoinc,
                            SignOff latest, List<SignOff> history, String howTo) {
    }

    public record Readiness(boolean ready, Knowledge cdss, LabRanges labRanges) {
    }

    static final String KNOWLEDGE_HOW_TO = "The hospital's pharmacist and drug & therapeutics committee review the rules in "
            + "knowledge.json against the formulary and local practice, set \"reviewed\": true with a version and review "
            + "note in the file, and mount it for the AI service (SYNCRA_CDSS_KNOWLEDGE_PATH). This screen only reports it.";

    static final String RANGES_HOW_TO = "The laboratory director or quality manager compares every parameter's reference "
            + "interval and critical limits with the laboratory's own validated, method-specific intervals (NABL / "
            + "ISO 15189), corrects them, and then records the sign-off here with the document it rests on. Any later "
            + "change to an interval re-opens the sign-off.";

    private final JdbcClient jdbc;
    private final CdssClient cdss;
    private final CdssProperties cdssProperties;
    private final CurrentUser currentUser;

    public ReadinessService(JdbcClient jdbc, CdssClient cdss, CdssProperties cdssProperties, CurrentUser currentUser) {
        this.jdbc = jdbc;
        this.cdss = cdss;
        this.cdssProperties = cdssProperties;
        this.currentUser = currentUser;
    }

    @Transactional(readOnly = true)
    public Readiness readiness() {
        Knowledge knowledge = knowledge();
        LabRanges ranges = labRanges();
        return new Readiness(knowledge.status() == KnowledgeStatus.REVIEWED && ranges.status() == RangesStatus.SIGNED_OFF,
                knowledge, ranges);
    }

    /**
     * Records the laboratory director's sign-off of the intervals as they stand now (the database
     * stamps the fingerprint and count). {@code attested} is the signatory's confirmation that they
     * reviewed every interval; without it nothing is recorded.
     */
    @Transactional
    public Readiness signOffLabRanges(String signatoryName, String designation, String authority, String note,
                                      boolean attested) {
        if (!attested) {
            throw ApiException.unprocessable("ATTESTATION_REQUIRED",
                    "Confirm that the signatory reviewed every reference interval and critical limit");
        }
        jdbc.sql("""
                INSERT INTO clinical.lab_range_signoff (fingerprint, parameters, signatory_name, signatory_designation,
                                                        authority_reference, note, recorded_by)
                VALUES ('00000000000000000000000000000000', 0, :name, :designation, :authority, :note, :by)
                """).param("name", signatoryName.trim()).param("designation", designation.trim())
                .param("authority", authority.trim()).param("note", note == null || note.isBlank() ? null : note.trim())
                .param("by", currentUser.subject()).update();
        return readiness();
    }

    private Knowledge knowledge() {
        if (!cdssProperties.configured()) {
            return new Knowledge(KnowledgeStatus.UNAVAILABLE, null,
                    "The AI service is not configured, so its knowledge base cannot be checked.", null, null, KNOWLEDGE_HOW_TO);
        }
        try {
            CdssClient.Knowledge kb = cdss.knowledge();
            return new Knowledge(kb.reviewed() ? KnowledgeStatus.REVIEWED : KnowledgeStatus.NOT_REVIEWED, kb.version(),
                    kb.reviewNote(), kb.interactions(), kb.generics(), KNOWLEDGE_HOW_TO);
        } catch (RuntimeException e) {
            log.warn("CDSS knowledge base status unavailable: {}", e.getClass().getSimpleName());
            return new Knowledge(KnowledgeStatus.UNAVAILABLE, null,
                    "The AI service did not answer, so its knowledge base cannot be checked.", null, null, KNOWLEDGE_HOW_TO);
        }
    }

    private LabRanges labRanges() {
        record Counts(int parameters, int withoutInterval, int withoutLoinc, String fingerprint) {
        }
        Counts counts = jdbc.sql("""
                SELECT count(*) FILTER (WHERE is_active) AS parameters,
                       count(*) FILTER (WHERE is_active AND ref_low IS NULL AND ref_high IS NULL
                                        AND ref_low_female IS NULL AND ref_high_female IS NULL) AS without_interval,
                       count(*) FILTER (WHERE is_active AND loinc_code IS NULL) AS without_loinc,
                       clinical.lab_range_fingerprint() AS fingerprint
                FROM clinical.lab_analyte
                """).query((rs, n) -> new Counts(rs.getInt("parameters"), rs.getInt("without_interval"),
                        rs.getInt("without_loinc"), rs.getString("fingerprint"))).single();
        List<SignOff> history = jdbc.sql("""
                SELECT id, signatory_name, signatory_designation, authority_reference, note, recorded_by, recorded_at,
                       parameters, fingerprint = :current AS current
                FROM clinical.lab_range_signoff ORDER BY recorded_at DESC, id LIMIT 20
                """).param("current", counts.fingerprint()).query(ReadinessService::signOff).list();
        SignOff latest = history.isEmpty() ? null : history.get(0);
        RangesStatus status = latest == null ? RangesStatus.NOT_SIGNED_OFF
                : latest.current() ? RangesStatus.SIGNED_OFF : RangesStatus.CHANGED_SINCE_SIGN_OFF;
        return new LabRanges(status, counts.parameters(), counts.withoutInterval(), counts.withoutLoinc(), latest, history,
                RANGES_HOW_TO);
    }

    private static SignOff signOff(ResultSet rs, int n) throws SQLException {
        return new SignOff(rs.getObject("id", UUID.class), rs.getString("signatory_name"),
                rs.getString("signatory_designation"), rs.getString("authority_reference"), rs.getString("note"),
                rs.getString("recorded_by"), rs.getTimestamp("recorded_at").toInstant(), rs.getInt("parameters"),
                rs.getBoolean("current"));
    }
}
