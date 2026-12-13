package com.syncra.hims.billing.insurance;

import com.syncra.hims.billing.bill.BillRepository;
import com.syncra.hims.billing.bill.BillingSupport;
import com.syncra.hims.billing.bill.CareContext;
import com.syncra.hims.billing.insurance.InsuranceRepository.Claim;
import com.syncra.hims.billing.insurance.InsuranceRepository.Payer;
import com.syncra.hims.billing.insurance.InsuranceRepository.Policy;
import com.syncra.hims.billing.payment.PaymentRepository;
import com.syncra.hims.billing.tariff.TariffService;
import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.web.ApiException;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Payers, patients' policies and claims. A claim follows its stay: the pre-authorisation while
 * the patient is in, the claim on the final bill, the payer's decision, and the payer's money
 * (a receipt on the bill in the payer's mode). The database enforces the lifecycle and audits it.
 */
@Service
public class InsuranceService {

    public record PayerInput(String code, String name, String payerType, String scheme, String tariffPlanCode,
                             Boolean requiresPreauth, BigDecimal copayPercent, Boolean active) {
    }

    public record PolicyInput(String payerCode, String policyNumber, String memberId, String holderName, String relation,
                              LocalDate validFrom, LocalDate validTo, BigDecimal sumInsured) {
    }

    public enum Outcome { APPROVED, PARTIAL, REJECTED }

    private final InsuranceRepository repository;
    private final BillRepository bills;
    private final PaymentRepository payments;
    private final TariffService tariffs;
    private final CareContext context;
    private final BillingSupport support;
    private final AuditService audit;
    private final HospitalTime time;
    private final JdbcClient jdbc;

    public InsuranceService(InsuranceRepository repository, BillRepository bills, PaymentRepository payments,
                            TariffService tariffs, CareContext context, BillingSupport support, AuditService audit,
                            HospitalTime time, JdbcClient jdbc) {
        this.repository = repository;
        this.bills = bills;
        this.payments = payments;
        this.tariffs = tariffs;
        this.context = context;
        this.support = support;
        this.audit = audit;
        this.time = time;
        this.jdbc = jdbc;
    }

    // ------------------------------------------------------------------ payers

    public List<Payer> payers(boolean includeInactive) {
        return repository.payers(includeInactive);
    }

    @Transactional
    public Payer createPayer(PayerInput input) {
        String code = input.code().trim().toUpperCase(Locale.ROOT);
        if (repository.payer(code).isPresent()) {
            throw ApiException.conflict("PAYER_EXISTS", "A payer with code " + code + " exists");
        }
        String type = input.payerType().trim().toUpperCase(Locale.ROOT);
        String scheme = input.scheme() == null || input.scheme().isBlank() ? null : input.scheme().trim().toUpperCase(Locale.ROOT);
        if ("GOVT_SCHEME".equals(type) != (scheme != null)) {
            throw ApiException.unprocessable("SCHEME_MISMATCH", "A government scheme names its scheme; other payers do not");
        }
        UUID plan = tariffs.requirePlan(input.tariffPlanCode()).id();
        repository.insertPayer(code, input.name().trim(), type, scheme, plan,
                input.requiresPreauth() == null || input.requiresPreauth(),
                input.copayPercent() == null ? BigDecimal.ZERO : input.copayPercent(), support.actor());
        audit.record(Action.CREATE, "payer", code, null);
        return repository.payer(code).orElseThrow();
    }

    @Transactional
    public Payer updatePayer(String code, PayerInput input) {
        Payer payer = requirePayer(code);
        UUID plan = tariffs.requirePlan(input.tariffPlanCode() == null ? payer.tariffPlanCode() : input.tariffPlanCode()).id();
        repository.updatePayer(payer.id(), input.name() == null ? payer.name() : input.name().trim(), plan,
                input.requiresPreauth() == null ? payer.requiresPreauth() : input.requiresPreauth(),
                input.copayPercent() == null ? payer.copayPercent() : input.copayPercent(),
                input.active() == null ? payer.active() : input.active(), support.actor());
        audit.record(Action.UPDATE, "payer", payer.code(), null);
        return repository.payer(payer.code()).orElseThrow();
    }

    // ------------------------------------------------------------------ policies

    public List<Policy> policies(String uhid) {
        UUID patientId = patientId(uhid);
        List<Policy> policies = repository.policies(patientId);
        audit.record(Action.READ, "patient_policy_list", null, patientId, Map.of("results", policies.size()));
        return policies;
    }

    @Transactional
    public Policy addPolicy(String uhid, PolicyInput input) {
        UUID patientId = patientId(uhid);
        Payer payer = requirePayer(input.payerCode());
        if (!payer.active()) {
            throw ApiException.unprocessable("PAYER_INACTIVE", payer.name() + " is no longer accepted");
        }
        if (aadhaarLike(input.policyNumber()) || aadhaarLike(input.memberId())) {
            throw ApiException.unprocessable("AADHAAR_NOT_ALLOWED",
                    "That looks like an Aadhaar number, which is never stored: enter the ID printed on the scheme card or policy");
        }
        String relation = input.relation() == null || input.relation().isBlank() ? "SELF" : input.relation().trim().toUpperCase(Locale.ROOT);
        if (!"SELF".equals(relation) && (input.holderName() == null || input.holderName().isBlank())) {
            throw ApiException.unprocessable("HOLDER_REQUIRED", "Enter the name of the card holder");
        }
        UUID id = repository.insertPolicy(patientId, payer.id(), input.policyNumber().trim(), blank(input.memberId()),
                blank(input.holderName()), relation, input.validFrom(), input.validTo(), input.sumInsured(), support.actor());
        return repository.policy(id).orElseThrow();
    }

    @Transactional
    public Policy deactivatePolicy(UUID policyId) {
        Policy policy = repository.policy(policyId).orElseThrow(() -> ApiException.notFound("Policy", policyId));
        repository.deactivatePolicy(policyId, support.actor());
        return repository.policy(policy.id()).orElseThrow();
    }

    // ------------------------------------------------------------------ claims

    public List<Claim> claims(List<String> statuses, String query) {
        List<Claim> claims = repository.claims(statuses, query, 200);
        audit.record(Action.READ, "claim_list", null, null, Map.of("results", claims.size()));
        return claims;
    }

    public List<Claim> claimsForAdmission(UUID admissionId) {
        return repository.forAdmission(admissionId);
    }

    public Claim claim(UUID id) {
        Claim claim = requireClaim(id);
        audit.record(Action.READ, "claim", claim.claimNumber(), claim.patientId());
        return claim;
    }

    /** Opens a claim for a stay (the pre-authorisation stage). */
    @Transactional
    public Claim openClaim(UUID admissionId, UUID policyId, String preauthNumber, BigDecimal preauthAmount, String remarks) {
        CareContext.Admission admission = context.admission(admissionId)
                .orElseThrow(() -> ApiException.notFound("Admission", admissionId));
        Policy policy = repository.policy(policyId).orElseThrow(() -> ApiException.notFound("Policy", policyId));
        if (!policy.patientId().equals(admission.patientId())) {
            throw ApiException.unprocessable("NOT_THE_PATIENTS_POLICY", "This card belongs to another patient");
        }
        UUID id = repository.insertClaim(policyId, admission.patientId(), admissionId, blank(preauthNumber), preauthAmount,
                blank(remarks), support.actor());
        return repository.claim(id).orElseThrow();
    }

    @Transactional
    public Claim updateDraft(UUID id, long version, String preauthNumber, BigDecimal preauthAmount, String remarks) {
        Claim claim = requireClaim(id);
        if (!"DRAFT".equals(claim.status())) {
            throw ApiException.conflict("CLAIM_SUBMITTED", "Claim " + claim.claimNumber() + " has been submitted");
        }
        if (repository.updateDraft(id, version, blank(preauthNumber), preauthAmount, blank(remarks), support.actor()) == 0) {
            throw new ApiException(HttpStatus.PRECONDITION_FAILED, "STALE_CLAIM",
                    "The claim was changed by someone else. Reload it and try again.");
        }
        return repository.claim(id).orElseThrow();
    }

    /** Submits the claim on the stay's final bill, for {@code amount} (default: the payer's share of the bill). */
    @Transactional
    public Claim submit(UUID id, BigDecimal amount) {
        repository.lock(id);
        Claim claim = requireClaim(id);
        if (!"DRAFT".equals(claim.status())) {
            throw ApiException.conflict("CLAIM_SUBMITTED", "Claim " + claim.claimNumber() + " is " + label(claim.status()));
        }
        BillRepository.Header bill = bills.liveIpdBill(claim.admissionId())
                .filter(b -> "FINAL".equals(b.status()))
                .orElseThrow(() -> ApiException.unprocessable("BILL_NOT_FINAL",
                        "Finalise the bill of " + claim.admissionNumber() + " before submitting the claim"));
        if (claim.payer().requiresPreauth() && claim.preauthNumber() == null) {
            throw ApiException.unprocessable("PREAUTH_REQUIRED", claim.payer().name()
                    + " needs the pre-authorisation number before a claim is submitted");
        }
        BigDecimal claimed = amount != null ? amount : defaultClaim(claim, bill);
        if (claimed.signum() <= 0) {
            throw ApiException.unprocessable("NOTHING_TO_CLAIM", "Nothing is left to claim on bill " + bill.billNumber());
        }
        if (claimed.compareTo(bill.payableAmount()) > 0) {
            throw ApiException.unprocessable("MORE_THAN_BILL", "Bill " + bill.billNumber() + " is Rs "
                    + bill.payableAmount().toPlainString());
        }
        repository.submit(id, bill.id(), claimed, time.now(), support.actor());
        return repository.claim(id).orElseThrow();
    }

    /** Records the payer's decision: approved in full, approved in part, or rejected (with the reason). */
    @Transactional
    public Claim decide(UUID id, Outcome outcome, BigDecimal approvedAmount, String payerReference, String reason) {
        repository.lock(id);
        Claim claim = requireClaim(id);
        if (!"SUBMITTED".equals(claim.status())) {
            throw ApiException.conflict("NOT_SUBMITTED", "Claim " + claim.claimNumber() + " is " + label(claim.status())
                    + "; a decision is recorded on a submitted claim");
        }
        BigDecimal approved = switch (outcome) {
            case APPROVED -> claim.claimedAmount();
            case REJECTED -> BigDecimal.ZERO;
            case PARTIAL -> {
                if (approvedAmount == null || approvedAmount.signum() <= 0 || approvedAmount.compareTo(claim.claimedAmount()) >= 0) {
                    throw ApiException.unprocessable("PARTIAL_AMOUNT", "A partial approval is more than nothing and less than the Rs "
                            + claim.claimedAmount().toPlainString() + " claimed");
                }
                yield approvedAmount;
            }
        };
        if (outcome == Outcome.REJECTED && (reason == null || reason.isBlank())) {
            throw ApiException.unprocessable("REASON_REQUIRED", "Record why the payer rejected the claim");
        }
        repository.decide(id, outcome.name(), approved, blank(payerReference),
                outcome == Outcome.REJECTED ? reason.trim() : null, time.now(), support.actor());
        return repository.claim(id).orElseThrow();
    }

    /**
     * The payer's money arrived: records it as a receipt on the bill (mode GOVT_SCHEME or
     * INSURANCE, with the bank reference) and closes the claim. {@code amount} defaults to what
     * was approved; less is a short settlement, and the rest stays due on the bill.
     */
    @Transactional
    public Claim settle(UUID id, BigDecimal amount, String reference) {
        repository.lock(id);
        Claim claim = requireClaim(id);
        if (!"APPROVED".equals(claim.status()) && !"PARTIAL".equals(claim.status())) {
            throw ApiException.conflict("NOT_APPROVED", "Claim " + claim.claimNumber() + " is " + label(claim.status())
                    + "; only an approved claim is settled");
        }
        BigDecimal settled = amount == null ? claim.approvedAmount() : amount;
        if (settled.signum() <= 0 || settled.compareTo(claim.approvedAmount()) > 0) {
            throw ApiException.unprocessable("SETTLEMENT_AMOUNT", "The settlement is at most the Rs "
                    + claim.approvedAmount().toPlainString() + " approved");
        }
        BillRepository.Header bill = bills.lock(claim.billId()).orElseThrow();
        BigDecimal due = bills.balance(bill.id()).due();
        if (settled.compareTo(due) > 0) {
            throw ApiException.unprocessable("MORE_THAN_DUE", "Only Rs " + due.toPlainString() + " is due on "
                    + bill.billNumber() + ": refund what the patient paid towards the payer's share first");
        }
        PaymentRepository.Payment payment = payments.insert(new PaymentRepository.NewPayment(bill.patientId(), bill.id(),
                bill.admissionId(), "SETTLEMENT", claim.payer().paymentMode(), settled, reference.trim(), null,
                support.actor(), "Claim " + claim.claimNumber()));
        audit.record(Action.CREATE, "payment", payment.receiptNumber(), bill.patientId(),
                Map.of("type", "SETTLEMENT", "mode", claim.payer().paymentMode(), "claim", claim.claimNumber()));
        repository.settle(id, settled, reference.trim(), payment.id(), time.now(), support.actor());
        return repository.claim(id).orElseThrow();
    }

    /** What a claim asks for by default: the bill less the patient's co-payment share. */
    private static BigDecimal defaultClaim(Claim claim, BillRepository.Header bill) {
        BigDecimal copay = bill.payableAmount().multiply(claim.payer().copayPercent())
                .divide(BigDecimal.valueOf(100), 0, java.math.RoundingMode.HALF_UP);
        return bill.payableAmount().subtract(copay);
    }

    private Claim requireClaim(UUID id) {
        return repository.claim(id).orElseThrow(() -> ApiException.notFound("Claim", id));
    }

    private Payer requirePayer(String code) {
        String c = code == null ? "" : code.trim().toUpperCase(Locale.ROOT);
        return repository.payer(c).orElseThrow(() -> ApiException.notFound("Payer", c));
    }

    private UUID patientId(String uhid) {
        return jdbc.sql("SELECT id FROM patient.patient WHERE uhid = :uhid").param("uhid", uhid.trim().toUpperCase(Locale.ROOT))
                .query(UUID.class).optional().orElseThrow(() -> ApiException.notFound("Patient", uhid));
    }

    private static boolean aadhaarLike(String value) {
        return value != null && value.replaceAll("[\\s-]", "").matches("\\d{12}");
    }

    private static String label(String status) {
        return status.toLowerCase(Locale.ROOT);
    }

    private static String blank(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }
}
