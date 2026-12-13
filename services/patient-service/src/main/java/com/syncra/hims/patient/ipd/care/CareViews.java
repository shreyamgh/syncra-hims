package com.syncra.hims.patient.ipd.care;

import com.syncra.hims.patient.emr.dto.ClinicalCodes.Frequency;
import com.syncra.hims.patient.emr.dto.ClinicalCodes.Route;
import jakarta.validation.Valid;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;

/** Requests and views of inpatient care: the medication administration record and the discharge summary. */
public final class CareViews {

    private CareViews() {
    }

    /** The inpatient stay a chart belongs to. */
    public record AdmissionBrief(UUID admissionId, String admissionNumber, UUID encounterId, UUID patientId, String uhid,
                                 String patientName, String gender, Integer ageYears, String departmentName,
                                 String admittingDoctor, Instant admittedAt, Instant dischargedAt, String status,
                                 String provisionalDiagnosis) {

        public boolean isOpen() {
            return "ADMITTED".equals(status) || "DISCHARGE_INITIATED".equals(status);
        }
    }

    // ------------------------------------------------------------------ MAR

    public enum DoseStatus { GIVEN, HELD, REFUSED, MISSED, NOT_AVAILABLE }

    /** Chart one dose. {@code administeredAt} defaults to now; a dose not given needs the reason. */
    public record ChartDoseRequest(@NotNull UUID prescriptionItemId, @NotNull DoseStatus status, Instant administeredAt,
                                   @Size(max = 40) String doseGiven, Route route, @Size(max = 300) String reason) {

        @AssertTrue(message = "a dose that was not given needs the reason")
        public boolean isReasonGivenWhenNotGiven() {
            return status == null || status == DoseStatus.GIVEN || (reason != null && !reason.isBlank());
        }
    }

    public record EnteredInErrorRequest(@NotBlank @Size(max = 300) String reason) {
    }

    public record Administration(UUID id, UUID prescriptionItemId, String status, Instant administeredAt,
                                 String doseGiven, String route, String reason, String administeredBy,
                                 String recordedBy, Instant recordedAt, boolean enteredInError, String errorReason) {
    }

    /** One prescribed medicine and the doses charted for it on the chosen day. */
    public record MarItem(UUID prescriptionItemId, UUID prescriptionId, int lineNo, String drugText, String dose,
                          String route, String frequency, String timing, Integer durationDays, String instructions,
                          String prescribedBy, Instant issuedAt, LocalDate endsOn, boolean active, Instant lastGivenAt,
                          List<Administration> administrations) {
    }

    public record Mar(UUID admissionId, String admissionNumber, UUID encounterId, UUID patientId, boolean stayOpen,
                      LocalDate date, List<MarItem> items) {
    }

    // ------------------------------------------------------------------ discharge summary

    public record FinalDiagnosis(
            @NotBlank @Size(max = 500) String description,
            @Pattern(regexp = "^[A-Za-z][0-9]{2}(\\.[0-9A-Za-z]{1,4})?$", message = "must be an ICD-10 code such as J18.9")
            String icd10Code,
            boolean primary) {
    }

    public record Procedure(@NotBlank @Size(max = 300) String name, LocalDate performedOn,
                            @Size(max = 500) String notes) {
    }

    public record DischargeMedication(@NotBlank @Size(max = 200) String drugText, @Size(max = 40) String dose,
                                      Route route, Frequency frequency, @Min(1) @Max(365) Integer durationDays,
                                      @Size(max = 300) String instructions) {
    }

    /** The structured discharge summary, stored on the note and rendered into its text. */
    public record Sections(
            @Size(max = 20) List<@Valid FinalDiagnosis> finalDiagnoses,
            @Size(max = 20_000) String hospitalCourse,
            @Size(max = 30) List<@Valid Procedure> procedures,
            @Size(max = 500) String conditionAtDischarge,
            @Size(max = 40) List<@Valid DischargeMedication> dischargeMedications,
            @Size(max = 4_000) String followUpAdvice,
            LocalDate followUpDate) {

        /** Empty lists instead of nulls, trimmed text, blank text as null, ICD-10 codes upper-cased. */
        public Sections normalized() {
            return new Sections(
                    finalDiagnoses == null ? List.of() : finalDiagnoses.stream()
                            .map(d -> new FinalDiagnosis(d.description().trim(), blankToNull(
                                    d.icd10Code() == null ? null : d.icd10Code().toUpperCase(java.util.Locale.ROOT)),
                                    d.primary()))
                            .toList(),
                    blankToNull(hospitalCourse),
                    procedures == null ? List.of() : procedures.stream()
                            .map(p -> new Procedure(p.name().trim(), p.performedOn(), blankToNull(p.notes()))).toList(),
                    blankToNull(conditionAtDischarge),
                    dischargeMedications == null ? List.of() : dischargeMedications.stream()
                            .map(m -> new DischargeMedication(m.drugText().trim(), blankToNull(m.dose()), m.route(),
                                    m.frequency(), m.durationDays(), blankToNull(m.instructions())))
                            .toList(),
                    blankToNull(followUpAdvice),
                    followUpDate);
        }

        /** What a doctor must still write before signing. */
        public List<String> missing() {
            List<String> missing = new java.util.ArrayList<>();
            if (finalDiagnoses == null || finalDiagnoses.isEmpty()) {
                missing.add("finalDiagnoses");
            }
            if (hospitalCourse == null || hospitalCourse.isBlank()) {
                missing.add("hospitalCourse");
            }
            if (followUpAdvice == null || followUpAdvice.isBlank()) {
                missing.add("followUpAdvice");
            }
            if (finalDiagnoses != null && finalDiagnoses.stream().filter(FinalDiagnosis::primary).count() > 1) {
                missing.add("onePrimaryDiagnosis");
            }
            return missing;
        }

        private static String blankToNull(String value) {
            return value == null || value.isBlank() ? null : value.trim();
        }
    }

    public record SummaryNote(UUID noteId, String status, long version, UUID authorId, String author,
                              Instant createdAt, Instant signedAt, UUID amendsNoteId, Sections sections, String content) {
    }

    public record SummaryHistoryEntry(UUID noteId, String status, String author, Instant createdAt, Instant signedAt,
                                      UUID amendsNoteId, boolean enteredInError) {
    }

    /** Starting points for a new summary: the stay's recorded diagnoses and current medicines. */
    public record Suggestions(List<FinalDiagnosis> diagnoses, List<DischargeMedication> medications) {
    }

    /**
     * The stay's discharge summary: the latest version (a draft or the signed one), its history,
     * suggestions, and what is still missing before the current draft can be signed.
     */
    public record DischargeSummary(AdmissionBrief admission, SummaryNote current, List<SummaryHistoryEntry> history,
                                   Suggestions suggestions, List<String> missing) {
    }
}
