package com.syncra.hims.billing.api;

import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;

/** A bill as shown at the counter and printed. */
public record BillView(
        UUID billId,
        String billNumber,
        String title,
        String billType,
        String status,
        Patient patient,
        String tariffPlan,
        UUID encounterId,
        UUID admissionId,
        String admissionNumber,
        List<Line> lines,
        Totals totals,
        List<Receipt> receipts,
        BigDecimal unallocatedAdvance,
        Instant createdAt,
        Instant finalizedAt,
        String finalizedBy,
        Instant cancelledAt,
        String cancellationReason,
        List<AppliedPackage> packages,
        Insurance insurance,
        String tariffPlanCode) {

    public record Patient(String uhid, String name, String gender, Integer ageYears, String address) {
    }

    /**
     * A line. {@code automatic}: an engine charge (admission, bed, nursing) the desk cannot edit;
     * {@code source} what generated it; {@code coveredBy} the package it is included in (at nil).
     */
    public record Line(UUID lineId, String serviceCode, String category, String sacCode, String description,
                       LocalDate serviceDate, BigDecimal quantity, BigDecimal unitPrice, BigDecimal grossAmount,
                       BigDecimal discountAmount, BigDecimal gstRate, BigDecimal taxAmount, BigDecimal lineTotal,
                       boolean automatic, String source, String coveredBy, String discountApprovedBy) {
    }

    /** A package applied to the bill; {@code billPackageId} removes it. */
    public record AppliedPackage(UUID billPackageId, String code, String name, LocalDate startsOn, LocalDate endsOn) {
    }

    /**
     * The payer's part of the bill, from the stay's claim. {@code payerShare}: approved (or, before
     * a decision, claimed / pre-authorised); {@code payerOutstanding}: still to come from the payer;
     * {@code patientShare}: the bill less the payer's share; {@code patientDue}: what to collect
     * from the patient now (negative = owed back to the patient).
     */
    public record Insurance(UUID claimId, String claimNumber, String status, String payerCode, String payerName,
                            String scheme, BigDecimal payerShare, BigDecimal payerOutstanding, BigDecimal settled,
                            BigDecimal patientShare, BigDecimal patientDue) {
    }

    public record Totals(BigDecimal gross, BigDecimal discount, BigDecimal tax, BigDecimal net, BigDecimal roundOff,
                         BigDecimal payable, BigDecimal received, BigDecimal refunded, BigDecimal balanceDue) {
    }

    public record Receipt(UUID paymentId, String receiptNumber, String type, String mode, BigDecimal amount,
                          String reference, Instant receivedAt, String receivedBy, String status) {
    }

    /** Compact row for bill lists. */
    public record Summary(UUID billId, String billNumber, String billType, String status, BigDecimal payable,
                          Instant createdAt) {
    }
}
