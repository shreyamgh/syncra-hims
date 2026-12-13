package com.syncra.hims.billing.api;

import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Digits;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;

/** Request bodies of the billing API. */
public final class Requests {

    private Requests() {
    }

    public enum PaymentMode {
        CASH, CARD, UPI, NET_BANKING, CHEQUE, DEMAND_DRAFT, INSURANCE, GOVT_SCHEME, CORPORATE_CREDIT
    }

    public enum SettlementType { SETTLEMENT, REFUND }

    /**
     * Money received or paid out. {@code amount} may be omitted on a settlement to take
     * the full balance due. Non-cash modes need a reference (UPI RRN, card approval
     * code, cheque number…). Never send full card numbers — only the last four digits.
     */
    public record PaymentInput(
            @NotNull PaymentMode mode,
            @DecimalMin("0.01") @Digits(integer = 10, fraction = 2) BigDecimal amount,
            @Size(max = 64) String reference,
            @Pattern(regexp = "^\\d{4}$") String cardLast4,
            @Size(max = 300) String remarks) {
    }

    /** An extra chargeable service on an OPD slip (e.g. a lab test ordered at the desk). */
    public record ExtraItem(
            @NotBlank @Size(max = 16) String serviceCode,
            @NotNull @DecimalMin("0.01") @DecimalMax("999") @Digits(integer = 3, fraction = 2) BigDecimal quantity,
            @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal discountAmount) {
    }

    /** Issue the OPD slip for a token: registration (when due), consultation, extras; optionally pay. */
    public record OpdSlipRequest(
            @NotNull UUID visitId,
            @Size(max = 16) String tariffPlanCode,
            @Valid @Size(max = 20) List<ExtraItem> items,
            @Valid PaymentInput payment) {

        public List<ExtraItem> itemList() {
            return items == null ? List.of() : items;
        }
    }

    /** A service added to an open IPD bill by the billing desk (procedures, consultant visits…). */
    public record AddLineRequest(
            @NotBlank @Size(max = 16) String serviceCode,
            @NotNull @DecimalMin("0.01") @DecimalMax("999") @Digits(integer = 3, fraction = 2) BigDecimal quantity,
            @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal discountAmount,
            LocalDate serviceDate) {
    }

    public record SettlementRequest(@NotNull SettlementType type, @Valid @NotNull PaymentInput payment) {
    }

    public record AdvanceRequest(@Valid @NotNull PaymentInput payment) {
    }

    public record PharmacySaleRequest(@NotNull UUID dispenseId, @Valid PaymentInput payment) {
    }

    public record ReasonRequest(@NotBlank @Size(max = 300) String reason) {
    }

    /** What an OPD slip would charge (nothing is issued). */
    public record OpdSlipPreviewRequest(@NotNull UUID visitId, @Size(max = 16) String tariffPlanCode,
                                        @Valid @Size(max = 20) List<ExtraItem> items) {
    }

    /** An administrator's discount on one line of an open bill (0 removes it). */
    public record DiscountRequest(@NotNull @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal amount) {
    }

    public record ApplyPackageRequest(@NotBlank @Size(max = 16) String packageCode, LocalDate startsOn) {
    }

    public record PackageInclusion(@NotBlank @Size(max = 16) String serviceCode,
                                   @DecimalMin("0.01") @Digits(integer = 8, fraction = 2) BigDecimal maxQuantity) {
    }

    public record PackagePrice(@NotBlank @Size(max = 16) String planCode, @Size(max = 12) String bedCategory,
                               @NotNull @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal amount) {
    }

    public record PackageRequest(
            @Pattern(regexp = "^[A-Za-z0-9-]{2,16}$") String code,
            @Size(min = 2, max = 150) String name,
            @Size(max = 8) String departmentCode,
            @NotNull @jakarta.validation.constraints.Min(1) @jakarta.validation.constraints.Max(60) Integer validityDays,
            @NotBlank @Size(max = 2000) String inclusions,
            @Size(max = 2000) String exclusions,
            @Valid @Size(max = 40) List<PackageInclusion> services,
            @Valid @Size(max = 10) List<PackagePrice> prices,
            Boolean active) {
    }

    public record PackagePriceRequest(@Valid @NotNull PackagePrice price, LocalDate validFrom) {
    }

    public record PayerRequest(
            @Pattern(regexp = "^[A-Za-z0-9_]{2,16}$") String code,
            @Size(min = 2, max = 150) String name,
            @Pattern(regexp = "^(GOVT_SCHEME|INSURANCE|TPA|CORPORATE)$") String payerType,
            @Pattern(regexp = "^(CGHS|PMJAY|ECHS|ESIC|STATE)$") String scheme,
            @Size(max = 16) String tariffPlanCode,
            Boolean requiresPreauth,
            @DecimalMin("0") @DecimalMax("100") BigDecimal copayPercent,
            Boolean active) {
    }

    /**
     * A policy or scheme card. Never an Aadhaar number: PM-JAY and CGHS cards carry their own IDs.
     */
    public record PolicyRequest(
            @NotBlank @Size(max = 16) String payerCode,
            @NotBlank @Pattern(regexp = "^[A-Za-z0-9][A-Za-z0-9/ -]{2,49}$") String policyNumber,
            @Pattern(regexp = "^[A-Za-z0-9][A-Za-z0-9/ -]{0,49}$") String memberId,
            @Size(max = 150) String holderName,
            @Pattern(regexp = "^(SELF|SPOUSE|CHILD|PARENT|OTHER)$") String relation,
            LocalDate validFrom,
            LocalDate validTo,
            @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal sumInsured) {
    }

    public record ClaimRequest(@NotNull UUID admissionId, @NotNull UUID policyId, @Size(max = 50) String preauthNumber,
                               @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal preauthAmount,
                               @Size(max = 300) String remarks) {
    }

    public record ClaimUpdateRequest(@Size(max = 50) String preauthNumber,
                                     @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal preauthAmount,
                                     @Size(max = 300) String remarks) {
    }

    public record ClaimSubmitRequest(@DecimalMin("0.01") @Digits(integer = 10, fraction = 2) BigDecimal claimedAmount) {
    }

    public record ClaimDecisionRequest(@NotNull com.syncra.hims.billing.insurance.InsuranceService.Outcome outcome,
                                       @DecimalMin("0") @Digits(integer = 10, fraction = 2) BigDecimal approvedAmount,
                                       @Size(max = 50) String payerReference, @Size(max = 300) String reason) {
    }

    public record ClaimSettlementRequest(@DecimalMin("0.01") @Digits(integer = 10, fraction = 2) BigDecimal amount,
                                         @NotBlank @Size(max = 64) String reference) {
    }
}
