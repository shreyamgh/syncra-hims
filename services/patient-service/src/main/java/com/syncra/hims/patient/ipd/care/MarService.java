package com.syncra.hims.patient.ipd.care;

import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.ipd.care.CareRepository.PrescribedLine;
import com.syncra.hims.patient.ipd.care.CareViews.AdmissionBrief;
import com.syncra.hims.patient.ipd.care.CareViews.Administration;
import com.syncra.hims.patient.ipd.care.CareViews.ChartDoseRequest;
import com.syncra.hims.patient.ipd.care.CareViews.DoseStatus;
import com.syncra.hims.patient.ipd.care.CareViews.Mar;
import com.syncra.hims.patient.ipd.care.CareViews.MarItem;
import com.syncra.hims.patient.reference.ReferenceData;
import com.syncra.hims.patient.reference.Staff;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.stream.Collectors;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * The medication administration record (MAR) of an inpatient stay: the stay's issued prescription
 * lines with the doses charted against them. Charting is audited by database trigger, so every
 * write is traced whichever path made it.
 */
@Service
public class MarService {

    /** How far ahead of the clock a dose may be charted (clock drift between wards and server). */
    static final Duration CLOCK_TOLERANCE = Duration.ofMinutes(10);

    private final CareRepository repository;
    private final ReferenceData reference;
    private final CurrentUser currentUser;
    private final HospitalTime time;

    public MarService(CareRepository repository, ReferenceData reference, CurrentUser currentUser, HospitalTime time) {
        this.repository = repository;
        this.reference = reference;
        this.currentUser = currentUser;
        this.time = time;
    }

    @Transactional(readOnly = true)
    public Mar mar(UUID admissionId, LocalDate date) {
        AdmissionBrief admission = requireAdmission(admissionId);
        LocalDate day = date == null ? time.today() : date;
        Instant from = day.atStartOfDay(time.zone()).toInstant();
        Instant to = day.plusDays(1).atStartOfDay(time.zone()).toInstant();
        Map<UUID, List<Administration>> charted = repository.administrations(admission.encounterId(), from, to).stream()
                .collect(Collectors.groupingBy(Administration::prescriptionItemId));
        List<MarItem> items = repository.issuedLines(admission.encounterId()).stream()
                .map(line -> item(line, admission.isOpen(), day, charted.getOrDefault(line.id(), List.of())))
                .toList();
        return new Mar(admission.admissionId(), admission.admissionNumber(), admission.encounterId(),
                admission.patientId(), admission.isOpen(), day, items);
    }

    /**
     * Charts one dose. A second dose of the same line within an hour of another needs
     * {@code confirmRepeat}: double administration is the classic MAR error.
     */
    @Transactional
    public Administration chart(UUID admissionId, ChartDoseRequest request, boolean confirmRepeat) {
        AdmissionBrief admission = requireAdmission(admissionId);
        if (!admission.isOpen()) {
            throw ApiException.conflict("STAY_CLOSED", "This stay has ended (" + admission.status().toLowerCase()
                    + "); its medication record is closed");
        }
        PrescribedLine line = repository.line(request.prescriptionItemId())
                .filter(l -> l.encounterId().equals(admission.encounterId()))
                .orElseThrow(() -> ApiException.notFound("Prescription line", request.prescriptionItemId()));
        if (!"ISSUED".equals(line.prescriptionStatus())) {
            throw ApiException.unprocessable("NOT_ACTIVE", line.drugText() + " has been "
                    + line.prescriptionStatus().toLowerCase() + "; it cannot be charted");
        }
        Instant now = time.now();
        Instant at = request.administeredAt() == null ? now : request.administeredAt();
        if (at.isAfter(now.plus(CLOCK_TOLERANCE))) {
            throw ApiException.unprocessable("FUTURE_DOSE", "A dose cannot be charted ahead of time");
        }
        if (line.issuedAt() != null && at.isBefore(line.issuedAt())) {
            throw ApiException.unprocessable("BEFORE_PRESCRIBED", "That time is before " + line.drugText()
                    + " was prescribed");
        }
        if (request.status() == DoseStatus.GIVEN && !confirmRepeat) {
            Optional<Instant> near = repository.givenNear(line.id(), at);
            if (near.isPresent()) {
                throw new ApiException(HttpStatus.CONFLICT, "REPEAT_DOSE", line.drugText()
                        + " was already given within the hour. Chart another dose only if one was really given.",
                        Map.of("lastGivenAt", near.get().toString()));
            }
        }
        Staff staff = reference.currentStaff().orElseThrow(() -> ApiException.unprocessable("STAFF_RECORD_REQUIRED",
                "Your login is not linked to a staff record; ask the administrator to link it"));
        String dose = request.doseGiven() == null || request.doseGiven().isBlank() ? line.dose() : request.doseGiven().trim();
        String route = request.route() == null ? line.route() : request.route().name();
        String reason = request.reason() == null || request.reason().isBlank() ? null : request.reason().trim();
        UUID id = repository.chart(line.id(), admission.encounterId(), admission.patientId(), request.status().name(),
                at, request.status() == DoseStatus.GIVEN ? dose : null, route, reason, staff.getId(),
                currentUser.subject());
        return repository.administration(id).orElseThrow();
    }

    /** Marks a charted dose entered in error; the correct dose is then charted again. */
    @Transactional
    public Administration enteredInError(UUID admissionId, UUID administrationId, String reason) {
        AdmissionBrief admission = requireAdmission(admissionId);
        if (repository.markInError(administrationId, admission.encounterId(), reason.trim(), currentUser.subject()) == 0) {
            Administration existing = repository.administration(administrationId)
                    .orElseThrow(() -> ApiException.notFound("Charted dose", administrationId));
            if (existing.enteredInError()) {
                throw ApiException.conflict("ALREADY_IN_ERROR", "This dose is already marked entered in error");
            }
            throw ApiException.notFound("Charted dose", administrationId);
        }
        return repository.administration(administrationId).orElseThrow();
    }

    private MarItem item(PrescribedLine line, boolean stayOpen, LocalDate day, List<Administration> charted) {
        LocalDate issued = line.issuedAt() == null ? null : time.dateOf(line.issuedAt());
        LocalDate endsOn = issued == null || line.durationDays() == null ? null : issued.plusDays(line.durationDays() - 1L);
        boolean active = stayOpen
                && (endsOn == null || !day.isAfter(endsOn))
                && !("STAT".equals(line.frequency()) && line.lastGivenAt() != null);
        return new MarItem(line.id(), line.prescriptionId(), line.lineNo(), line.drugText(), line.dose(), line.route(),
                line.frequency(), line.timing(), line.durationDays(), line.instructions(), line.prescribedBy(),
                line.issuedAt(), endsOn, active, line.lastGivenAt(), charted);
    }

    AdmissionBrief requireAdmission(UUID admissionId) {
        return repository.admission(admissionId, time::ageInYears)
                .orElseThrow(() -> ApiException.notFound("Admission", admissionId));
    }
}
