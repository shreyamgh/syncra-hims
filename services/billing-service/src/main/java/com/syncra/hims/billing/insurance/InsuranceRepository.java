package com.syncra.hims.billing.insurance;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.syncra.hims.billing.bill.CareContext;
import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** Payers (schemes, insurers, TPAs, corporates), patients' policies and their claims. */
@Repository
public class InsuranceRepository {

    public record Payer(UUID id, String code, String name, String payerType, String scheme, String tariffPlanCode,
                        String tariffPlanName, boolean requiresPreauth, BigDecimal copayPercent, boolean active) {

        /** The payment mode the payer's money arrives in. */
        @JsonProperty("paymentMode")
        public String paymentMode() {
            return "GOVT_SCHEME".equals(payerType) ? "GOVT_SCHEME" : "INSURANCE";
        }
    }

    public record Policy(UUID id, UUID patientId, Payer payer, String policyNumber, String memberId, String holderName,
                         String relation, LocalDate validFrom, LocalDate validTo, BigDecimal sumInsured, boolean active,
                         Instant createdAt) {
    }

    public record Claim(UUID id, String claimNumber, String status, UUID policyId, UUID patientId, String uhid,
                        String patientName, UUID admissionId, String admissionNumber, UUID billId, String billNumber,
                        BigDecimal billPayable, Payer payer, String policyNumber, String memberId,
                        String preauthNumber, BigDecimal preauthAmount, BigDecimal claimedAmount,
                        BigDecimal approvedAmount, BigDecimal settledAmount, String payerReference,
                        String rejectionReason, String settlementReference, String receiptNumber, String remarks,
                        Instant submittedAt, Instant decidedAt, Instant settledAt, long version, Instant createdAt,
                        String createdBy, Instant updatedAt) {

        /** What the payer is expected to pay now: nothing once rejected, else the approved, claimed or pre-authorised amount. */
        @JsonProperty("payerShare")
        public BigDecimal payerShare() {
            return switch (status) {
                case "REJECTED" -> BigDecimal.ZERO;
                case "APPROVED", "PARTIAL", "SETTLED" -> approvedAmount;
                case "SUBMITTED" -> claimedAmount;
                default -> preauthAmount;
            };
        }

        /** Still owed by the payer: what it approved (or was claimed, pending a decision) less what it paid. */
        public BigDecimal outstanding() {
            return switch (status) {
                case "SUBMITTED" -> claimedAmount;
                case "APPROVED", "PARTIAL" -> approvedAmount;
                default -> BigDecimal.ZERO;
            };
        }
    }

    private static final String PAYER = """
            SELECT p.id, p.code, p.name, p.payer_type, p.scheme, tp.code AS plan_code, tp.name AS plan_name,
                   p.requires_preauth, p.copay_percent, p.is_active
            FROM billing.payer AS p JOIN billing.tariff_plan AS tp ON tp.id = p.tariff_plan_id
            """;

    private static final String POLICY = """
            SELECT pp.id AS policy_id, pp.patient_id, pp.policy_number, pp.member_id, pp.holder_name, pp.relation,
                   pp.valid_from, pp.valid_to, pp.sum_insured, pp.is_active AS policy_active, pp.created_at AS policy_created,
                   p.id, p.code, p.name, p.payer_type, p.scheme, tp.code AS plan_code, tp.name AS plan_name,
                   p.requires_preauth, p.copay_percent, p.is_active
            FROM billing.patient_policy AS pp
            JOIN billing.payer AS p ON p.id = pp.payer_id
            JOIN billing.tariff_plan AS tp ON tp.id = p.tariff_plan_id
            """;

    private static final String CLAIM = """
            SELECT c.*, pa.uhid, pa.full_name, a.admission_number, b.bill_number, b.payable_amount AS bill_payable,
                   pp.policy_number, pp.member_id, rc.receipt_number,
                   p.id AS payer_id, p.code, p.name, p.payer_type, p.scheme, tp.code AS plan_code, tp.name AS plan_name,
                   p.requires_preauth, p.copay_percent, p.is_active
            FROM billing.claim AS c
            JOIN patient.patient AS pa ON pa.id = c.patient_id
            JOIN ipd.admission AS a ON a.id = c.admission_id
            JOIN billing.patient_policy AS pp ON pp.id = c.policy_id
            JOIN billing.payer AS p ON p.id = pp.payer_id
            JOIN billing.tariff_plan AS tp ON tp.id = p.tariff_plan_id
            LEFT JOIN billing.bill AS b ON b.id = c.bill_id
            LEFT JOIN billing.payment AS rc ON rc.id = c.payment_id
            """;

    private final JdbcClient jdbc;

    public InsuranceRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    // ------------------------------------------------------------------ payers

    public List<Payer> payers(boolean includeInactive) {
        return jdbc.sql(PAYER + " WHERE p.is_active OR :all ORDER BY p.payer_type, p.name")
                .param("all", includeInactive).query(InsuranceRepository::payer).list();
    }

    public Optional<Payer> payer(String code) {
        return jdbc.sql(PAYER + " WHERE p.code = :code").param("code", code).query(InsuranceRepository::payer).optional();
    }

    public UUID insertPayer(String code, String name, String type, String scheme, UUID planId, boolean preauth,
                            BigDecimal copay, String by) {
        return jdbc.sql("""
                INSERT INTO billing.payer (code, name, payer_type, scheme, tariff_plan_id, requires_preauth, copay_percent,
                                           created_by)
                VALUES (:code, :name, :type, :scheme, :plan, :preauth, :copay, :by) RETURNING id
                """).param("code", code).param("name", name).param("type", type).param("scheme", scheme)
                .param("plan", planId).param("preauth", preauth).param("copay", copay).param("by", by)
                .query(UUID.class).single();
    }

    public void updatePayer(UUID id, String name, UUID planId, boolean preauth, BigDecimal copay, boolean active, String by) {
        jdbc.sql("""
                UPDATE billing.payer SET name = :name, tariff_plan_id = :plan, requires_preauth = :preauth,
                       copay_percent = :copay, is_active = :active, updated_by = :by
                WHERE id = :id
                """).param("name", name).param("plan", planId).param("preauth", preauth).param("copay", copay)
                .param("active", active).param("by", by).param("id", id).update();
    }

    // ------------------------------------------------------------------ policies

    public List<Policy> policies(UUID patientId) {
        return jdbc.sql(POLICY + " WHERE pp.patient_id = :patient ORDER BY pp.is_active DESC, pp.created_at DESC")
                .param("patient", patientId).query(InsuranceRepository::policy).list();
    }

    public Optional<Policy> policy(UUID id) {
        return jdbc.sql(POLICY + " WHERE pp.id = :id").param("id", id).query(InsuranceRepository::policy).optional();
    }

    public UUID insertPolicy(UUID patientId, UUID payerId, String policyNumber, String memberId, String holderName,
                             String relation, LocalDate validFrom, LocalDate validTo, BigDecimal sumInsured, String by) {
        return jdbc.sql("""
                INSERT INTO billing.patient_policy (patient_id, payer_id, policy_number, member_id, holder_name, relation,
                                                    valid_from, valid_to, sum_insured, created_by)
                VALUES (:patient, :payer, :number, :member, :holder, :relation, :from, :to, :sum, :by) RETURNING id
                """).param("patient", patientId).param("payer", payerId).param("number", policyNumber)
                .param("member", memberId).param("holder", holderName).param("relation", relation)
                .param("from", validFrom).param("to", validTo).param("sum", sumInsured).param("by", by)
                .query(UUID.class).single();
    }

    public void deactivatePolicy(UUID id, String by) {
        jdbc.sql("UPDATE billing.patient_policy SET is_active = false, updated_by = :by WHERE id = :id")
                .param("by", by).param("id", id).update();
    }

    // ------------------------------------------------------------------ claims

    public List<Claim> claims(List<String> statuses, String query, int limit) {
        String q = query == null || query.isBlank() ? null : query.trim();
        return jdbc.sql(CLAIM + """
                 WHERE c.status IN (:statuses)
                   AND (CAST(:q AS text) IS NULL OR pa.uhid ILIKE '%' || CAST(:q AS text) || '%'
                        OR pa.full_name ILIKE '%' || CAST(:q AS text) || '%'
                        OR c.claim_number ILIKE '%' || CAST(:q AS text) || '%'
                        OR a.admission_number ILIKE '%' || CAST(:q AS text) || '%')
                 ORDER BY CASE c.status WHEN 'SUBMITTED' THEN 0 WHEN 'DRAFT' THEN 1 WHEN 'APPROVED' THEN 2
                          WHEN 'PARTIAL' THEN 2 ELSE 3 END, c.updated_at DESC
                 LIMIT :limit
                """)
                .param("statuses", statuses).param("q", q).param("limit", limit)
                .query(InsuranceRepository::claim).list();
    }

    public List<Claim> forAdmission(UUID admissionId) {
        return jdbc.sql(CLAIM + " WHERE c.admission_id = :id ORDER BY c.created_at DESC")
                .param("id", admissionId).query(InsuranceRepository::claim).list();
    }

    /** The claims on a bill's stay that still count (not rejected), newest first. */
    public List<Claim> liveForBill(UUID billId, UUID admissionId) {
        return jdbc.sql(CLAIM + """
                 WHERE c.status <> 'REJECTED' AND (c.bill_id = :bill OR (c.bill_id IS NULL AND c.admission_id = :admission))
                 ORDER BY c.created_at DESC
                """).param("bill", billId).param("admission", admissionId)
                .query(InsuranceRepository::claim).list();
    }

    public Optional<Claim> claim(UUID id) {
        return jdbc.sql(CLAIM + " WHERE c.id = :id").param("id", id).query(InsuranceRepository::claim).optional();
    }

    /** Locks the claim row for the rest of the transaction. */
    public void lock(UUID id) {
        jdbc.sql("SELECT id FROM billing.claim WHERE id = :id FOR UPDATE").param("id", id).query(UUID.class).optional();
    }

    public UUID insertClaim(UUID policyId, UUID patientId, UUID admissionId, String preauthNumber, BigDecimal preauthAmount,
                            String remarks, String by) {
        return jdbc.sql("""
                INSERT INTO billing.claim (policy_id, patient_id, admission_id, preauth_number, preauth_amount, remarks,
                                           created_by)
                VALUES (:policy, :patient, :admission, :number, :amount, :remarks, :by) RETURNING id
                """).param("policy", policyId).param("patient", patientId).param("admission", admissionId)
                .param("number", preauthNumber).param("amount", preauthAmount).param("remarks", remarks).param("by", by)
                .query(UUID.class).single();
    }

    public int updateDraft(UUID id, long version, String preauthNumber, BigDecimal preauthAmount, String remarks, String by) {
        return jdbc.sql("""
                UPDATE billing.claim SET preauth_number = :number, preauth_amount = :amount, remarks = :remarks,
                       updated_by = :by, version = version + 1
                WHERE id = :id AND version = :version AND status = 'DRAFT'
                """).param("number", preauthNumber).param("amount", preauthAmount).param("remarks", remarks)
                .param("by", by).param("id", id).param("version", version).update();
    }

    public void submit(UUID id, UUID billId, BigDecimal claimed, Instant at, String by) {
        jdbc.sql("""
                UPDATE billing.claim SET status = 'SUBMITTED', bill_id = :bill, claimed_amount = :claimed,
                       submitted_at = :at, updated_by = :by, version = version + 1
                WHERE id = :id
                """).param("bill", billId).param("claimed", claimed).param("at", CareContext.utc(at)).param("by", by)
                .param("id", id).update();
    }

    public void decide(UUID id, String status, BigDecimal approved, String payerReference, String reason, Instant at,
                       String by) {
        jdbc.sql("""
                UPDATE billing.claim SET status = :status, approved_amount = :approved, payer_reference = :reference,
                       rejection_reason = :reason, decided_at = :at, updated_by = :by, version = version + 1
                WHERE id = :id
                """).param("status", status).param("approved", approved).param("reference", payerReference)
                .param("reason", reason).param("at", CareContext.utc(at)).param("by", by).param("id", id).update();
    }

    public void settle(UUID id, BigDecimal amount, String reference, UUID paymentId, Instant at, String by) {
        jdbc.sql("""
                UPDATE billing.claim SET status = 'SETTLED', settled_amount = :amount, settlement_reference = :reference,
                       payment_id = :payment, settled_at = :at, updated_by = :by, version = version + 1
                WHERE id = :id
                """).param("amount", amount).param("reference", reference).param("payment", paymentId)
                .param("at", CareContext.utc(at)).param("by", by).param("id", id).update();
    }

    // ------------------------------------------------------------------ mapping

    private static Payer payer(ResultSet rs, int n) throws SQLException {
        return new Payer(rs.getObject("id", UUID.class), rs.getString("code"), rs.getString("name"),
                rs.getString("payer_type"), rs.getString("scheme"), rs.getString("plan_code"), rs.getString("plan_name"),
                rs.getBoolean("requires_preauth"), rs.getBigDecimal("copay_percent"), rs.getBoolean("is_active"));
    }

    private static Policy policy(ResultSet rs, int n) throws SQLException {
        return new Policy(rs.getObject("policy_id", UUID.class), rs.getObject("patient_id", UUID.class), payer(rs, n),
                rs.getString("policy_number"), rs.getString("member_id"), rs.getString("holder_name"),
                rs.getString("relation"), rs.getObject("valid_from", LocalDate.class),
                rs.getObject("valid_to", LocalDate.class), rs.getBigDecimal("sum_insured"),
                rs.getBoolean("policy_active"), CareContext.instant(rs, "policy_created"));
    }

    private static Claim claim(ResultSet rs, int n) throws SQLException {
        Payer payer = new Payer(rs.getObject("payer_id", UUID.class), rs.getString("code"), rs.getString("name"),
                rs.getString("payer_type"), rs.getString("scheme"), rs.getString("plan_code"), rs.getString("plan_name"),
                rs.getBoolean("requires_preauth"), rs.getBigDecimal("copay_percent"), rs.getBoolean("is_active"));
        return new Claim(rs.getObject("id", UUID.class), rs.getString("claim_number"), rs.getString("status"),
                rs.getObject("policy_id", UUID.class), rs.getObject("patient_id", UUID.class), rs.getString("uhid"),
                rs.getString("full_name"), rs.getObject("admission_id", UUID.class), rs.getString("admission_number"),
                rs.getObject("bill_id", UUID.class), rs.getString("bill_number"), rs.getBigDecimal("bill_payable"), payer,
                rs.getString("policy_number"), rs.getString("member_id"), rs.getString("preauth_number"),
                rs.getBigDecimal("preauth_amount"), rs.getBigDecimal("claimed_amount"), rs.getBigDecimal("approved_amount"),
                rs.getBigDecimal("settled_amount"), rs.getString("payer_reference"), rs.getString("rejection_reason"),
                rs.getString("settlement_reference"), rs.getString("receipt_number"), rs.getString("remarks"),
                CareContext.instant(rs, "submitted_at"), CareContext.instant(rs, "decided_at"),
                CareContext.instant(rs, "settled_at"), rs.getLong("version"), CareContext.instant(rs, "created_at"),
                rs.getString("created_by"), CareContext.instant(rs, "updated_at"));
    }
}
