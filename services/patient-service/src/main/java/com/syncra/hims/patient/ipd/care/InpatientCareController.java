package com.syncra.hims.patient.ipd.care;

import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.web.ETags;
import com.syncra.hims.patient.ipd.care.CareViews.Administration;
import com.syncra.hims.patient.ipd.care.CareViews.ChartDoseRequest;
import com.syncra.hims.patient.ipd.care.CareViews.DischargeSummary;
import com.syncra.hims.patient.ipd.care.CareViews.EnteredInErrorRequest;
import com.syncra.hims.patient.ipd.care.CareViews.Mar;
import com.syncra.hims.patient.ipd.care.CareViews.Sections;
import com.syncra.hims.patient.security.Roles;
import jakarta.validation.Valid;
import java.time.LocalDate;
import java.util.UUID;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * Bedside charting of an inpatient stay.
 * <pre>
 * GET  /api/v1/ipd/admissions/{id}/mar?date=                         medicines and the doses charted that day
 * POST /api/v1/ipd/admissions/{id}/mar?confirmRepeat=                chart a dose (given, held, refused…)
 * POST /api/v1/ipd/admissions/{id}/mar/{doseId}/entered-in-error     correct a charting mistake
 * GET  /api/v1/ipd/admissions/{id}/discharge-summary                 current version, history, suggestions
 * PUT  /api/v1/ipd/admissions/{id}/discharge-summary                 save the draft (If-Match once drafted)
 * POST /api/v1/ipd/admissions/{id}/discharge-summary/sign            sign it (If-Match)
 * </pre>
 * Responses carrying a summary send the open draft's ETag.
 */
@RestController
@RequestMapping("/api/v1/ipd/admissions/{admissionId}")
public class InpatientCareController {

    private final MarService mar;
    private final DischargeSummaryService summaries;
    private final AuditService audit;

    public InpatientCareController(MarService mar, DischargeSummaryService summaries, AuditService audit) {
        this.mar = mar;
        this.summaries = summaries;
        this.audit = audit;
    }

    @GetMapping("/mar")
    @PreAuthorize(Roles.CLINICAL)
    public Mar mar(@PathVariable UUID admissionId,
                   @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate date) {
        Mar record = mar.mar(admissionId, date);
        audit.record(Action.READ, "medication_administration_record", admissionId, record.patientId());
        return record;
    }

    @PostMapping("/mar")
    @PreAuthorize(Roles.CLINICAL)
    @ResponseStatus(HttpStatus.CREATED)
    public Administration chart(@PathVariable UUID admissionId, @Valid @RequestBody ChartDoseRequest request,
                                @RequestParam(defaultValue = "false") boolean confirmRepeat) {
        return mar.chart(admissionId, request, confirmRepeat);
    }

    @PostMapping("/mar/{administrationId}/entered-in-error")
    @PreAuthorize(Roles.CLINICAL)
    public Administration enteredInError(@PathVariable UUID admissionId, @PathVariable UUID administrationId,
                                         @Valid @RequestBody EnteredInErrorRequest request) {
        return mar.enteredInError(admissionId, administrationId, request.reason());
    }

    @GetMapping("/discharge-summary")
    @PreAuthorize(Roles.CLINICAL)
    public ResponseEntity<DischargeSummary> summary(@PathVariable UUID admissionId) {
        DischargeSummary summary = summaries.get(admissionId);
        audit.record(Action.READ, "discharge_summary", admissionId, summary.admission().patientId());
        return withTag(summary);
    }

    @PutMapping("/discharge-summary")
    @PreAuthorize(Roles.CONSULTATION)
    public ResponseEntity<DischargeSummary> save(@PathVariable UUID admissionId, @Valid @RequestBody Sections sections,
                                                 @RequestHeader(value = "If-Match", required = false) String ifMatch) {
        Long version = ifMatch == null || ifMatch.isBlank() ? null : ETags.requireVersion(ifMatch);
        return withTag(summaries.save(admissionId, sections, version));
    }

    @PostMapping("/discharge-summary/sign")
    @PreAuthorize(Roles.CONSULTATION)
    public ResponseEntity<DischargeSummary> sign(@PathVariable UUID admissionId,
                                                 @RequestHeader(value = "If-Match", required = false) String ifMatch) {
        return withTag(summaries.sign(admissionId, ETags.requireVersion(ifMatch)));
    }

    private static ResponseEntity<DischargeSummary> withTag(DischargeSummary summary) {
        ResponseEntity.BodyBuilder response = ResponseEntity.ok();
        if (summary.current() != null && summary.current().signedAt() == null) {
            response.eTag(ETags.of(summary.current().version()));
        }
        return response.body(summary);
    }
}
