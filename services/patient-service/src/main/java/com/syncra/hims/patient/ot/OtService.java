package com.syncra.hims.patient.ot;

import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.ot.OtRepository.AdmissionFacts;
import com.syncra.hims.patient.ot.OtRepository.AnaesthesiaRecord;
import com.syncra.hims.patient.ot.OtRepository.Booking;
import com.syncra.hims.patient.ot.OtRepository.IntraopRecord;
import com.syncra.hims.patient.ot.OtRepository.Theatre;
import com.syncra.hims.patient.reference.ReferenceData;
import com.syncra.hims.patient.reference.Staff;
import java.math.BigDecimal;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Operation theatre: slots booked for admitted patients, the pre-anaesthesia check-up, the
 * surgery itself and its records. The database is the authority for the hard rules (no overlap
 * per theatre, surgeon or patient: SYN03; no start without a valid PAC clearance and no close
 * without the signed intra-operative record: SYN04; signed records are final: SYN01); this
 * service adds the checks that need the caller (who signs) and the clock.
 */
@Service
public class OtService {

    static final Set<String> ANAESTHESIA = Set.of("GA", "SPINAL", "EPIDURAL", "REGIONAL", "LOCAL", "SEDATION");
    private static final Duration CLOCK_TOLERANCE = Duration.ofMinutes(5);

    /** A booking as the OT desk shows it. */
    public record BookingView(Booking booking, Integer ageYears, boolean pacClears) {
    }

    public record Detail(BookingView summary, List<OtRepository.Pac> pacs, AnaesthesiaRecord anaesthesia,
                         IntraopRecord intraop, List<OtRepository.Amendment> amendments,
                         List<OtRepository.ConsumableLine> consumables) {
    }

    public record BookingInput(UUID admissionId, String theatreCode, String procedure, String laterality, String priority,
                               UUID surgeonId, UUID assistantId, UUID anaesthetistId, String plannedAnaesthesia,
                               Instant start, int durationMinutes, String remarks) {
    }

    public record PacInput(int asaClass, boolean asaEmergency, Integer mallampati, String comorbidities,
                           String currentMedication, boolean allergiesReviewed, boolean investigationsReviewed,
                           boolean consentObtained, Instant npoFrom, String plannedAnaesthesia, String outcome,
                           String riskNote, int validDays) {
    }

    private final OtRepository repository;
    private final ReferenceData reference;
    private final CurrentUser currentUser;
    private final AuditService audit;
    private final HospitalTime time;

    public OtService(OtRepository repository, ReferenceData reference, CurrentUser currentUser, AuditService audit,
                     HospitalTime time) {
        this.repository = repository;
        this.reference = reference;
        this.currentUser = currentUser;
        this.audit = audit;
        this.time = time;
    }

    public List<Theatre> theatres() {
        return repository.theatres();
    }

    public List<OtRepository.Doctor> doctors() {
        return repository.doctors();
    }

    public List<OtRepository.ConsumableItem> consumables() {
        return repository.consumables();
    }

    /** The day's board: every booking touching the hospital day, and any surgery still running. */
    public List<BookingView> schedule(LocalDate day) {
        Instant from = day.atStartOfDay(time.zone()).toInstant();
        return repository.schedule(from, day.plusDays(1).atStartOfDay(time.zone()).toInstant()).stream().map(this::view).toList();
    }

    public Detail detail(UUID id) {
        Booking booking = require(id);
        return new Detail(view(booking), repository.pacs(id), repository.anaesthesia(id).orElse(null),
                repository.intraop(id).orElse(null), repository.amendments(id), repository.consumablesUsed(id));
    }

    @Transactional
    public Detail book(BookingInput input) {
        AdmissionFacts admission = repository.admission(input.admissionId())
                .orElseThrow(() -> ApiException.notFound("Admission", input.admissionId()));
        if (!Set.of("ADMITTED", "DISCHARGE_INITIATED").contains(admission.status())) {
            throw ApiException.conflict("NOT_ADMITTED", "Admission " + admission.number() + " is closed");
        }
        Theatre theatre = theatre(input.theatreCode());
        requireDoctor(input.surgeonId(), "surgeon");
        if (input.assistantId() != null) {
            requireDoctor(input.assistantId(), "assistant surgeon");
        }
        if (input.anaesthetistId() != null) {
            requireDoctor(input.anaesthetistId(), "anaesthetist");
        }
        Instant start = input.start();
        if (start.isBefore(time.now().minus(Duration.ofMinutes(15)))) {
            throw ApiException.unprocessable("SLOT_IN_PAST", "A slot is booked from now on");
        }
        Instant end = start.plus(Duration.ofMinutes(input.durationMinutes()));
        UUID id = repository.insert(theatre.id(), admission, input.procedure().trim(), input.laterality(), input.priority(),
                input.surgeonId(), input.assistantId(), input.anaesthetistId(), anaesthesia(input.plannedAnaesthesia()),
                start, end, blankToNull(input.remarks()), currentUser.subject());
        Booking booking = require(id);
        audit.record(Action.CREATE, "ot_booking", id, admission.patientId(),
                Map.of("number", booking.number(), "theatre", theatre.code(), "priority", input.priority()));
        return detail(id);
    }

    @Transactional
    public Detail reschedule(UUID id, String theatreCode, Instant start, int durationMinutes) {
        Booking booking = lockScheduled(id, "rescheduled");
        Theatre theatre = theatre(theatreCode);
        if (start.isBefore(time.now().minus(Duration.ofMinutes(15)))) {
            throw ApiException.unprocessable("SLOT_IN_PAST", "A slot is booked from now on");
        }
        repository.reschedule(id, theatre.id(), start, start.plus(Duration.ofMinutes(durationMinutes)), currentUser.subject());
        audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(),
                Map.of("number", booking.number(), "action", "rescheduled", "theatre", theatre.code()));
        return detail(id);
    }

    @Transactional
    public Detail cancel(UUID id, String reason) {
        Booking booking = lockScheduled(id, "cancelled");
        repository.cancel(id, reason.trim(), time.now(), currentUser.subject());
        audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(), Map.of("number", booking.number(), "action", "cancelled"));
        return detail(id);
    }

    /** The anaesthetist's pre-anaesthesia check-up; the latest one decides whether surgery may start. */
    @Transactional
    public Detail recordPac(UUID id, PacInput input) {
        Booking booking = lockScheduled(id, "assessed");
        Staff anaesthetist = requireCurrentDoctor("A pre-anaesthesia check-up is recorded by the anaesthetist (a doctor)");
        boolean clears = Set.of("FIT", "FIT_WITH_RISK").contains(input.outcome());
        if (clears && !(input.allergiesReviewed() && input.investigationsReviewed() && input.consentObtained())) {
            throw ApiException.unprocessable("PAC_INCOMPLETE",
                    "Clear the patient only after reviewing allergies and investigations and taking anaesthesia consent");
        }
        if (!"FIT".equals(input.outcome()) && blankToNull(input.riskNote()) == null) {
            throw ApiException.unprocessable("RISK_NOTE_REQUIRED", "Say what the risk is, or why the patient is not fit now");
        }
        LocalDate validUntil = time.today().plusDays(input.validDays());
        repository.insertPac(id, booking.patientId(), anaesthetist.getId(), input.asaClass(), input.asaEmergency(),
                input.mallampati(), blankToNull(input.comorbidities()), blankToNull(input.currentMedication()),
                input.allergiesReviewed(), input.investigationsReviewed(), input.consentObtained(), input.npoFrom(),
                anaesthesia(input.plannedAnaesthesia()), input.outcome(), blankToNull(input.riskNote()), validUntil);
        audit.record(Action.CREATE, "ot_pac", id, booking.patientId(),
                Map.of("number", booking.number(), "outcome", input.outcome(), "asa", input.asaClass()));
        return detail(id);
    }

    /** Wheels in. The database refuses it without a valid PAC clearance (SYN04: 422). */
    @Transactional
    public Detail start(UUID id, Instant wheelsIn) {
        Booking booking = lockScheduled(id, "started");
        Instant at = wheelsIn == null ? time.now() : wheelsIn;
        notInFuture(at, "wheels-in time");
        repository.start(id, at, currentUser.subject());
        audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(), Map.of("number", booking.number(), "action", "started"));
        return detail(id);
    }

    @Transactional
    public Detail times(UUID id, Instant incision, Instant closure) {
        Booking booking = lockInProgress(id);
        if (incision != null) {
            notInFuture(incision, "incision time");
            if (incision.isBefore(booking.wheelsInAt())) {
                throw ApiException.unprocessable("BAD_TIMELINE", "The incision is after the patient is wheeled in");
            }
        }
        if (closure != null) {
            notInFuture(closure, "closure time");
            if (incision == null || closure.isBefore(incision)) {
                throw ApiException.unprocessable("BAD_TIMELINE", "Closure is recorded after the incision");
            }
        }
        repository.times(id, incision, closure, currentUser.subject());
        return detail(id);
    }

    @Transactional
    public Detail saveAnaesthesia(UUID id, AnaesthesiaRecord input, boolean sign) {
        Booking booking = lockStartedOrDone(id);
        Staff anaesthetist = requireCurrentDoctor("The anaesthesia record is written by the anaesthetist (a doctor)");
        repository.anaesthesia(id).ifPresent(existing -> {
            if (!existing.anaesthetistId().equals(anaesthetist.getId())) {
                throw ApiException.conflict("NOT_YOUR_RECORD", "This anaesthesia record is " + existing.anaesthetist()
                        + "'s; add an amendment once it is signed");
            }
        });
        anaesthesia(input.technique());
        if (input.endedAt() != null && input.endedAt().isBefore(input.startedAt())) {
            throw ApiException.unprocessable("BAD_PERIOD", "Anaesthesia ends after it starts");
        }
        if (sign && input.endedAt() == null) {
            throw ApiException.unprocessable("END_REQUIRED", "Record when anaesthesia ended before signing");
        }
        repository.saveAnaesthesia(id, anaesthetist.getId(), input, sign ? time.now() : null);
        repository.anaesthetist(id, anaesthetist.getId(), currentUser.subject());
        if (sign) {
            audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(),
                    Map.of("number", booking.number(), "action", "anaesthesia_signed"));
        }
        return detail(id);
    }

    @Transactional
    public Detail saveIntraop(UUID id, IntraopRecord input, boolean sign) {
        Booking booking = lockStartedOrDone(id);
        Staff surgeon = requireCurrentDoctor("The intra-operative record is written by the operating surgeon");
        repository.intraop(id).ifPresent(existing -> {
            if (!existing.surgeonId().equals(surgeon.getId())) {
                throw ApiException.conflict("NOT_YOUR_RECORD", "This intra-operative record is " + existing.surgeon()
                        + "'s; add an amendment once it is signed");
            }
        });
        if (!input.countsCorrect() && blankToNull(input.countsNote()) == null) {
            throw ApiException.unprocessable("COUNT_DISCREPANCY", "Record what the swab, needle or instrument count discrepancy is and what was done");
        }
        if (sign && !(input.signInDone() && input.timeOutDone() && input.signOutDone())) {
            throw ApiException.unprocessable("CHECKLIST_INCOMPLETE",
                    "Complete the WHO Surgical Safety Checklist (sign in, time out, sign out) before signing");
        }
        repository.saveIntraop(id, surgeon.getId(), input, sign ? time.now() : null);
        if (sign) {
            audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(),
                    Map.of("number", booking.number(), "action", "intraop_signed"));
        }
        return detail(id);
    }

    @Transactional
    public Detail amend(UUID id, String kind, String reason, String content) {
        Booking booking = require(id);
        Staff author = requireCurrentDoctor("Theatre records are amended by a doctor");
        repository.amend(id, kind, reason.trim(), content.trim(), author.getId());
        audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(),
                Map.of("number", booking.number(), "action", "amended", "record", kind.toLowerCase()));
        return detail(id);
    }

    @Transactional
    public Detail addConsumable(UUID id, String serviceCode, BigDecimal quantity) {
        lockInProgress(id);
        UUID service = repository.consumableService(serviceCode.trim().toUpperCase())
                .orElseThrow(() -> ApiException.unprocessable("UNKNOWN_CONSUMABLE", "Consumable " + serviceCode + " is not in the service master"));
        repository.addConsumable(id, service, quantity, requireStaff().getId());
        return detail(id);
    }

    @Transactional
    public Detail removeConsumable(UUID id, UUID consumableId) {
        lockInProgress(id);
        if (repository.removeConsumable(id, consumableId) == 0) {
            throw ApiException.notFound("Consumable line", consumableId);
        }
        return detail(id);
    }

    /** Wheels out. The database refuses it until the intra-operative record is signed (SYN04: 422). */
    @Transactional
    public Detail complete(UUID id, Instant wheelsOut) {
        Booking booking = lockInProgress(id);
        Instant at = wheelsOut == null ? time.now() : wheelsOut;
        notInFuture(at, "wheels-out time");
        if (at.isBefore(booking.wheelsInAt())) {
            throw ApiException.unprocessable("BAD_PERIOD", "Wheels out is after wheels in");
        }
        repository.complete(id, at, currentUser.subject());
        Map<String, Object> details = new LinkedHashMap<>();
        details.put("number", booking.number());
        details.put("action", "completed");
        audit.record(Action.UPDATE, "ot_booking", id, booking.patientId(), details);
        return detail(id);
    }

    // ------------------------------------------------------------------ helpers

    private BookingView view(Booking b) {
        boolean clears = b.pacOutcome() != null && Set.of("FIT", "FIT_WITH_RISK").contains(b.pacOutcome())
                && b.pacValidUntil() != null && !b.pacValidUntil().isBefore(time.today());
        return new BookingView(b, b.dateOfBirth() == null ? null : time.ageInYears(b.dateOfBirth()), clears);
    }

    private Booking require(UUID id) {
        return repository.booking(id).orElseThrow(() -> ApiException.notFound("OT booking", id));
    }

    private Booking lockScheduled(UUID id, String action) {
        String status = repository.lock(id).orElseThrow(() -> ApiException.notFound("OT booking", id));
        if (!"SCHEDULED".equals(status)) {
            throw ApiException.conflict("BOOKING_" + status, "This surgery is " + status.toLowerCase().replace('_', ' ')
                    + ": it cannot be " + action);
        }
        return require(id);
    }

    private Booking lockInProgress(UUID id) {
        String status = repository.lock(id).orElseThrow(() -> ApiException.notFound("OT booking", id));
        if (!"IN_PROGRESS".equals(status)) {
            throw ApiException.conflict("NOT_IN_PROGRESS", "This is done during surgery (the booking is "
                    + status.toLowerCase().replace('_', ' ') + ")");
        }
        return require(id);
    }

    private Booking lockStartedOrDone(UUID id) {
        String status = repository.lock(id).orElseThrow(() -> ApiException.notFound("OT booking", id));
        if (!Set.of("IN_PROGRESS", "COMPLETED").contains(status)) {
            throw ApiException.conflict("NOT_STARTED", "Theatre records are written once surgery has started");
        }
        return require(id);
    }

    private Theatre theatre(String code) {
        Theatre theatre = repository.theatre(code.trim())
                .orElseThrow(() -> ApiException.unprocessable("UNKNOWN_THEATRE", "There is no theatre " + code));
        if (!theatre.active()) {
            throw ApiException.conflict("THEATRE_CLOSED", theatre.name() + " is not in use");
        }
        return theatre;
    }

    private void requireDoctor(UUID staffId, String what) {
        if (!repository.isActiveDoctor(staffId)) {
            throw ApiException.unprocessable("NOT_A_DOCTOR", "The " + what + " must be an active doctor");
        }
    }

    private Staff requireStaff() {
        return reference.currentStaff().orElseThrow(() -> ApiException.unprocessable("STAFF_RECORD_REQUIRED",
                "Your login is not linked to a staff record; ask the administrator to link it"));
    }

    private Staff requireCurrentDoctor(String message) {
        Staff staff = requireStaff();
        if (!staff.isDoctor()) {
            throw ApiException.unprocessable("DOCTOR_ONLY", message);
        }
        return staff;
    }

    private void notInFuture(Instant at, String what) {
        if (at.isAfter(time.now().plus(CLOCK_TOLERANCE))) {
            throw ApiException.unprocessable("FUTURE_TIME", "The " + what + " is in the future");
        }
    }

    private static String anaesthesia(String technique) {
        if (technique == null || technique.isBlank()) {
            return null;
        }
        String value = technique.trim().toUpperCase();
        if (!ANAESTHESIA.contains(value)) {
            throw ApiException.unprocessable("UNKNOWN_ANAESTHESIA", "Anaesthesia is GA, spinal, epidural, regional, local or sedation");
        }
        return value;
    }

    private static String blankToNull(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }
}
