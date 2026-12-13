package com.syncra.hims.patient.ipd.care;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.emr.dto.ClinicalCodes.Frequency;
import com.syncra.hims.patient.emr.dto.ClinicalCodes.Route;
import com.syncra.hims.patient.ipd.care.CareRepository.RecordedDiagnosis;
import com.syncra.hims.patient.ipd.care.CareRepository.SummaryRow;
import com.syncra.hims.patient.ipd.care.CareViews.AdmissionBrief;
import com.syncra.hims.patient.ipd.care.CareViews.DischargeMedication;
import com.syncra.hims.patient.ipd.care.CareViews.DischargeSummary;
import com.syncra.hims.patient.ipd.care.CareViews.FinalDiagnosis;
import com.syncra.hims.patient.ipd.care.CareViews.MarItem;
import com.syncra.hims.patient.ipd.care.CareViews.Sections;
import com.syncra.hims.patient.ipd.care.CareViews.Suggestions;
import com.syncra.hims.patient.ipd.care.CareViews.SummaryHistoryEntry;
import com.syncra.hims.patient.ipd.care.CareViews.SummaryNote;
import com.syncra.hims.patient.reference.ReferenceData;
import com.syncra.hims.patient.reference.Staff;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * The structured discharge summary of an inpatient stay. A doctor drafts it (final diagnoses,
 * hospital course, procedures, discharge medications, follow-up), then signs it as the stay's
 * {@code DISCHARGE_SUMMARY} clinical note. A signed summary is immutable (database trigger);
 * a correction is a new version that amends it. Signing also records the final diagnoses on
 * the encounter, where the ABDM DischargeSummary record and reports read them.
 */
@Service
public class DischargeSummaryService {

    private final CareRepository repository;
    private final MarService mar;
    private final ReferenceData reference;
    private final CurrentUser currentUser;
    private final HospitalTime time;
    private final AuditService audit;
    private final ObjectMapper json;

    public DischargeSummaryService(CareRepository repository, MarService mar, ReferenceData reference,
                                   CurrentUser currentUser, HospitalTime time, AuditService audit, ObjectMapper json) {
        this.repository = repository;
        this.mar = mar;
        this.reference = reference;
        this.currentUser = currentUser;
        this.time = time;
        this.audit = audit;
        this.json = json;
    }

    @Transactional(readOnly = true)
    public DischargeSummary get(UUID admissionId) {
        AdmissionBrief admission = mar.requireAdmission(admissionId);
        return view(admission);
    }

    /**
     * Saves the draft. With a draft open, {@code expectedVersion} must match it and only its
     * author may change it; with none (or after signing) a new draft is started, amending the
     * signed version.
     */
    @Transactional
    public DischargeSummary save(UUID admissionId, Sections input, Long expectedVersion) {
        AdmissionBrief admission = requireWritable(admissionId);
        Staff doctor = requireDoctor();
        Sections sections = input.normalized();
        String content = DischargeSummaryText.render(admission, sections, time.zone());
        repository.lockEncounterSummaries(admission.encounterId());

        Optional<SummaryRow> current = current(repository.summaries(admission.encounterId()));
        if (current.isPresent() && current.get().signedAt() == null) {
            SummaryRow draft = current.get();
            requireAuthor(draft, doctor);
            if (expectedVersion == null) {
                throw new ApiException(HttpStatus.PRECONDITION_REQUIRED, "IF_MATCH_REQUIRED",
                        "Send the draft's ETag in the If-Match header to update it");
            }
            if (repository.updateSummaryDraft(draft.id(), expectedVersion, content, write(sections)) == 0) {
                throw new ApiException(HttpStatus.PRECONDITION_FAILED, "STALE_SUMMARY",
                        "The draft was changed meanwhile. Reload it and try again.");
            }
            audit.record(Action.UPDATE, "clinical_note", draft.id(), admission.patientId(),
                    Map.of("type", "DISCHARGE_SUMMARY", "action", "draft_saved"));
        } else {
            UUID amends = current.map(SummaryRow::id).orElse(null);
            UUID id;
            try {
                id = repository.insertSummaryDraft(admission.encounterId(), doctor.getId(), amends, content,
                        write(sections));
            } catch (DuplicateKeyException e) {
                throw ApiException.conflict("DRAFT_EXISTS", "Another draft of this summary was started meanwhile. Reload it.");
            }
            audit.record(Action.CREATE, "clinical_note", id, admission.patientId(),
                    Map.of("type", "DISCHARGE_SUMMARY", "amendment", amends != null));
        }
        return view(admission);
    }

    /** Signs the open draft. It must be complete; the final diagnoses are recorded on the encounter. */
    @Transactional
    public DischargeSummary sign(UUID admissionId, long expectedVersion) {
        AdmissionBrief admission = requireWritable(admissionId);
        Staff doctor = requireDoctor();
        repository.lockEncounterSummaries(admission.encounterId());
        SummaryRow draft = current(repository.summaries(admission.encounterId()))
                .filter(row -> row.signedAt() == null)
                .orElseThrow(() -> ApiException.conflict("NO_DRAFT", "There is no draft to sign"));
        requireAuthor(draft, doctor);
        Sections sections = read(draft.sectionsJson());
        List<String> missing = sections.missing();
        if (!missing.isEmpty()) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "SUMMARY_INCOMPLETE",
                    "Complete the summary before signing: " + String.join(", ", missing),
                    Map.of("missing", missing));
        }
        // Signed with the latest facts of the stay (a discharge recorded since the draft was saved).
        String content = DischargeSummaryText.render(admission, sections, time.zone());
        if (repository.signSummary(draft.id(), expectedVersion, content) == 0) {
            throw new ApiException(HttpStatus.PRECONDITION_FAILED, "STALE_SUMMARY",
                    "The draft was changed meanwhile. Reload it and try again.");
        }
        int recorded = recordFinalDiagnoses(admission, sections);
        Map<String, Object> details = new LinkedHashMap<>();
        details.put("type", "DISCHARGE_SUMMARY");
        details.put("action", "signed");
        details.put("amendment", draft.amendsNoteId() != null);
        details.put("finalDiagnosesRecorded", recorded);
        audit.record(Action.UPDATE, "clinical_note", draft.id(), admission.patientId(), details);
        return view(admission);
    }

    // ------------------------------------------------------------------ helpers

    /** Adds each final diagnosis not already on the encounter; the first primary one only if none is. */
    private int recordFinalDiagnoses(AdmissionBrief admission, Sections sections) {
        List<RecordedDiagnosis> existing = repository.diagnoses(admission.encounterId()).stream()
                .filter(d -> "FINAL".equals(d.type())).toList();
        boolean hasPrimary = existing.stream().anyMatch(RecordedDiagnosis::primary);
        int added = 0;
        for (FinalDiagnosis d : sections.finalDiagnoses()) {
            boolean known = existing.stream().anyMatch(e -> d.icd10Code() != null
                    ? d.icd10Code().equalsIgnoreCase(e.icd10Code())
                    : e.icd10Code() == null && e.description().equalsIgnoreCase(d.description()));
            if (known) {
                continue;
            }
            boolean primary = d.primary() && !hasPrimary;
            repository.insertFinalDiagnosis(admission.encounterId(), d.description(), d.icd10Code(), primary,
                    currentUser.subject());
            hasPrimary |= primary;
            added++;
        }
        return added;
    }

    private DischargeSummary view(AdmissionBrief admission) {
        List<SummaryRow> rows = repository.summaries(admission.encounterId());
        Optional<SummaryRow> current = current(rows);
        SummaryNote note = current.map(row -> new SummaryNote(row.id(), row.signedAt() == null ? "DRAFT" : "SIGNED",
                row.version(), row.authorId(), row.author(), row.createdAt(), row.signedAt(), row.amendsNoteId(),
                read(row.sectionsJson()), row.content())).orElse(null);
        List<SummaryHistoryEntry> history = rows.stream()
                .map(row -> new SummaryHistoryEntry(row.id(), row.signedAt() == null ? "DRAFT" : "SIGNED", row.author(),
                        row.createdAt(), row.signedAt(), row.amendsNoteId(), row.enteredInError()))
                .toList();
        List<String> missing = note == null || note.signedAt() != null ? List.of() : note.sections().missing();
        return new DischargeSummary(admission, note, history, suggestions(admission), missing);
    }

    private Suggestions suggestions(AdmissionBrief admission) {
        List<FinalDiagnosis> diagnoses = new ArrayList<>();
        for (RecordedDiagnosis d : repository.diagnoses(admission.encounterId())) {
            if (diagnoses.stream().noneMatch(x -> x.description().equalsIgnoreCase(d.description()))) {
                diagnoses.add(new FinalDiagnosis(d.description(), d.icd10Code(), d.primary()));
            }
        }
        if (diagnoses.isEmpty() && admission.provisionalDiagnosis() != null && !admission.provisionalDiagnosis().isBlank()) {
            diagnoses.add(new FinalDiagnosis(admission.provisionalDiagnosis().trim(), null, true));
        }
        List<DischargeMedication> medications = mar.mar(admission.admissionId(), null).items().stream()
                .filter(MarItem::active)
                .map(item -> new DischargeMedication(item.drugText(), item.dose(), parse(Route.class, item.route()),
                        parse(Frequency.class, item.frequency()), null, item.instructions()))
                .toList();
        return new Suggestions(diagnoses, medications);
    }

    private static Optional<SummaryRow> current(List<SummaryRow> rows) {
        return rows.stream().filter(row -> !row.enteredInError()).reduce((first, second) -> second);
    }

    private AdmissionBrief requireWritable(UUID admissionId) {
        AdmissionBrief admission = mar.requireAdmission(admissionId);
        if ("CANCELLED".equals(admission.status())) {
            throw ApiException.conflict("ADMISSION_CANCELLED", "This admission was cancelled");
        }
        return admission;
    }

    private Staff requireDoctor() {
        return reference.currentStaff().filter(Staff::isDoctor)
                .orElseThrow(() -> ApiException.unprocessable("NO_DOCTOR_RECORD",
                        "Your login is not linked to a doctor's staff record, so you cannot write a discharge summary"));
    }

    private static void requireAuthor(SummaryRow draft, Staff doctor) {
        if (!draft.authorId().equals(doctor.getId())) {
            throw ApiException.conflict("DRAFT_BY_ANOTHER_DOCTOR", draft.author()
                    + " is writing this summary; they sign it or hand it over");
        }
    }

    private static <E extends Enum<E>> E parse(Class<E> type, String value) {
        if (value == null) {
            return null;
        }
        try {
            return Enum.valueOf(type, value.toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private String write(Sections sections) {
        try {
            return json.writeValueAsString(sections);
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Discharge summary sections could not be serialised", e);
        }
    }

    private Sections read(String sectionsJson) {
        try {
            return json.readValue(sectionsJson, Sections.class).normalized();
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("Stored discharge summary sections are unreadable", e);
        }
    }
}
