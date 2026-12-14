package com.syncra.hims.patient.emergency;

import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.emergency.EmergencyRepository.Injury;
import com.syncra.hims.patient.emergency.EmergencyRepository.Mlc;
import com.syncra.hims.patient.emergency.EmergencyRepository.PatientFacts;
import com.syncra.hims.patient.emergency.EmergencyRepository.Visit;
import com.syncra.hims.patient.ipd.AdmissionService;
import com.syncra.hims.patient.ipd.AdmissionType;
import com.syncra.hims.patient.ipd.dto.AdmissionResponse;
import com.syncra.hims.patient.ipd.dto.AdmitRequest;
import com.syncra.hims.patient.ot.OtService;
import com.syncra.hims.patient.reference.ReferenceData;
import com.syncra.hims.patient.reference.Staff;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Emergency and casualty: rapid registration (known, new or unidentified patients), triage,
 * treatment, transfer to an IPD bed or to theatre, and the medico-legal case register.
 * The database keeps the hard rules: a visit is an EMERGENCY encounter, it is triaged before it
 * is closed, a closed visit and a signed MLC never change, and every MLC step is audited.
 */
@Service
public class EmergencyService {

    static final Set<String> CLOSING = Set.of("DISCHARGED", "REFERRED", "LAMA", "ABSCONDED", "DIED");

    public record VisitView(Visit visit, Integer ageYears, long waitingMinutes) {
    }

    public record Detail(VisitView summary, List<EmergencyRepository.Triage> triages) {
    }

    public record MlcDetail(Mlc mlc, List<Injury> injuries, List<EmergencyRepository.Amendment> amendments) {
    }

    /** Who is registered: an existing UHID, a new patient, or an unidentified one (described). */
    public record Registration(String uhid, String firstName, String lastName, String gender, LocalDate dateOfBirth,
                               Integer ageYears, String mobile, boolean unidentified, String identificationNote,
                               String arrivalMode, String broughtByName, String broughtByRelation, String broughtByMobile,
                               String chiefComplaint) {
    }

    public record Identity(String firstName, String middleName, String lastName, String gender, LocalDate dateOfBirth,
                           Integer ageYears, String mobile, String address, String city) {
    }

    public record AdmitInput(String departmentCode, UUID admittingDoctorId, String bedCode, String provisionalDiagnosis) {
    }

    public record OtTransfer(AdmitInput admission, String theatreCode, String procedure, String laterality, UUID surgeonId,
                             UUID anaesthetistId, String plannedAnaesthesia, Instant start, int durationMinutes) {
    }

    private final EmergencyRepository repository;
    private final AdmissionService admissions;
    private final OtService ot;
    private final ReferenceData reference;
    private final CurrentUser currentUser;
    private final AuditService audit;
    private final HospitalTime time;

    public EmergencyService(EmergencyRepository repository, AdmissionService admissions, OtService ot, ReferenceData reference,
                            CurrentUser currentUser, AuditService audit, HospitalTime time) {
        this.repository = repository;
        this.admissions = admissions;
        this.ot = ot;
        this.reference = reference;
        this.currentUser = currentUser;
        this.audit = audit;
        this.time = time;
    }

    // ------------------------------------------------------------------ board and visits

    /** Everyone in the department now: RED first, then YELLOW, untriaged, GREEN; longest waiting first. */
    public List<VisitView> board() {
        return repository.board().stream().map(this::view).toList();
    }

    public List<VisitView> register(LocalDate day) {
        return repository.register(day.atStartOfDay(time.zone()).toInstant(), day.plusDays(1).atStartOfDay(time.zone()).toInstant())
                .stream().map(this::view).toList();
    }

    public Detail detail(UUID id) {
        return new Detail(view(require(id)), repository.triages(id));
    }

    @Transactional
    public Detail register(Registration r) {
        String actor = currentUser.subject();
        Instant now = time.now();
        UUID patientId;
        boolean unidentified = false;
        if (r.uhid() != null && !r.uhid().isBlank()) {
            PatientFacts patient = repository.patient(r.uhid().trim().toUpperCase(Locale.ROOT))
                    .orElseThrow(() -> ApiException.notFound("Patient", r.uhid()));
            if (patient.merged() || !patient.active()) {
                throw ApiException.conflict("PATIENT_INACTIVE", "UHID " + patient.uhid() + " is no longer active (merged or deactivated)");
            }
            if (patient.deceased()) {
                throw ApiException.unprocessable("PATIENT_DECEASED", "UHID " + patient.uhid() + " is recorded as deceased");
            }
            if (repository.hasOpenVisit(patient.id())) {
                throw ApiException.conflict("ALREADY_IN_EMERGENCY", "UHID " + patient.uhid() + " is already in the emergency department");
            }
            patientId = patient.id();
        } else if (r.unidentified()) {
            if (blank(r.identificationNote()) == null) {
                throw ApiException.unprocessable("DESCRIPTION_REQUIRED",
                        "Describe the unidentified patient (apparent age, build, marks, clothing) so they can be identified later");
            }
            String gender = gender(r.gender());
            LocalDate dob = r.ageYears() == null ? null : time.today().minusYears(r.ageYears()).withDayOfYear(1);
            patientId = repository.insertPatient("Unknown", null, switch (gender) {
                case "M" -> "Male";
                case "F" -> "Female";
                default -> "Person";
            }, gender, dob, dob != null, null, true, actor);
            unidentified = true;
        } else {
            if (blank(r.firstName()) == null) {
                throw ApiException.unprocessable("NAME_REQUIRED", "Enter the patient's name, a UHID, or register them as unidentified");
            }
            LocalDate dob = r.dateOfBirth() != null ? r.dateOfBirth()
                    : r.ageYears() == null ? null : time.today().minusYears(r.ageYears()).withDayOfYear(1);
            patientId = repository.insertPatient(r.firstName().trim(), null, blank(r.lastName()), gender(r.gender()), dob,
                    r.dateOfBirth() == null && dob != null, blank(r.mobile()), false, actor);
        }
        UUID doctor = reference.currentStaff().filter(Staff::isDoctor).map(Staff::getId).orElse(null);
        UUID encounter = repository.insertEncounter(patientId, doctor, now, actor);
        UUID visit = repository.insertVisit(encounter, patientId, now, r.arrivalMode(), blank(r.broughtByName()),
                blank(r.broughtByRelation()), blank(r.broughtByMobile()), unidentified, blank(r.identificationNote()),
                blank(r.chiefComplaint()), actor);
        Visit created = require(visit);
        audit.record(Action.CREATE, "emergency_visit", visit, patientId,
                Map.of("number", created.number(), "arrival", r.arrivalMode(), "unidentified", unidentified));
        return detail(visit);
    }

    @Transactional
    public Detail triage(UUID id, String category, Integer eye, Integer verbal, Integer motor, String mechanism, String reason) {
        Visit visit = lockOpen(id);
        if ((eye == null) != (verbal == null) || (eye == null) != (motor == null)) {
            throw ApiException.unprocessable("GCS_INCOMPLETE", "Record all three GCS components (eye, verbal, motor) or none");
        }
        repository.triage(id, category, eye, verbal, motor, blank(mechanism), reason.trim(), requireStaff().getId());
        audit.record(Action.UPDATE, "emergency_visit", id, visit.patientId(),
                Map.of("number", visit.number(), "action", "triaged", "category", category));
        return detail(id);
    }

    @Transactional
    public Detail attend(UUID id) {
        Visit visit = lockOpen(id);
        UUID doctor = reference.currentStaff().filter(Staff::isDoctor).map(Staff::getId).orElse(null);
        repository.attend(id, visit.encounterId(), doctor, currentUser.subject());
        return detail(id);
    }

    /** Admits the patient from casualty into an IPD bed (the admission is EMERGENCY, medico-legal if an MLC is open). */
    @Transactional
    public Detail admit(UUID id, AdmitInput input) {
        Visit visit = lockOpen(id);
        requireTriaged(visit);
        AdmissionResponse admission = admitFrom(visit, input);
        close(visit, "ADMITTED", "Admitted under " + admission.admissionNumber(), admission.admissionId(), null);
        return detail(id);
    }

    /** Takes the patient to theatre: admits them (a bed is optional) and books an emergency OT slot. */
    @Transactional
    public Detail sendToTheatre(UUID id, OtTransfer transfer) {
        Visit visit = lockOpen(id);
        requireTriaged(visit);
        AdmissionResponse admission = admitFrom(visit, transfer.admission());
        Instant start = transfer.start() == null ? time.now() : transfer.start();
        OtService.Detail booking = ot.book(new OtService.BookingInput(admission.admissionId(), transfer.theatreCode(),
                transfer.procedure(), transfer.laterality() == null ? "NA" : transfer.laterality(), "EMERGENCY",
                transfer.surgeonId(), null, transfer.anaesthetistId(), transfer.plannedAnaesthesia(), start,
                transfer.durationMinutes(), "From casualty " + visit.number()));
        close(visit, "SENT_TO_OT", "To theatre: " + booking.summary().booking().number(), admission.admissionId(),
                booking.summary().booking().id());
        return detail(id);
    }

    @Transactional
    public Detail dispose(UUID id, String disposition, String note) {
        Visit visit = lockOpen(id);
        if (!CLOSING.contains(disposition)) {
            throw ApiException.unprocessable("UNKNOWN_DISPOSITION", "Admit and theatre transfers have their own actions");
        }
        if (!"DISCHARGED".equals(disposition) && blank(note) == null) {
            throw ApiException.unprocessable("NOTE_REQUIRED", "Record where the patient went or what happened");
        }
        requireTriaged(visit);
        close(visit, disposition, blank(note), null, null);
        return detail(id);
    }

    /** The unidentified patient's real details, recorded on the same UHID. */
    @Transactional
    public Detail identify(UUID id, Identity identity) {
        Visit visit = require(id);
        PatientFacts patient = repository.patient(visit.patientId()).orElseThrow();
        if (!patient.unidentified()) {
            throw ApiException.conflict("ALREADY_IDENTIFIED", "This patient is identified; edit details at the front office");
        }
        LocalDate dob = identity.dateOfBirth() != null ? identity.dateOfBirth()
                : identity.ageYears() == null ? null : time.today().minusYears(identity.ageYears()).withDayOfYear(1);
        repository.identify(patient.id(), identity.firstName().trim(), blank(identity.middleName()), blank(identity.lastName()),
                gender(identity.gender()), dob, identity.dateOfBirth() == null && dob != null, blank(identity.mobile()),
                blank(identity.address()), blank(identity.city()), currentUser.subject());
        audit.record(Action.UPDATE, "patient", patient.id(), patient.id(),
                Map.of("action", "identified", "visit", visit.number()));
        return detail(id);
    }

    /**
     * The unidentified patient is already registered: their record is merged into that UHID. The
     * casualty episode stays filed where it was written; care continues under the surviving UHID.
     */
    @Transactional
    public Detail merge(UUID id, String survivingUhid) {
        Visit visit = require(id);
        PatientFacts patient = repository.patient(visit.patientId()).orElseThrow();
        if (patient.merged()) {
            throw ApiException.conflict("ALREADY_MERGED", "This record is already merged into UHID "
                    + repository.survivingUhid(patient.id()));
        }
        if (!patient.unidentified()) {
            throw ApiException.conflict("NOT_UNIDENTIFIED", "Only an unidentified emergency registration is merged here");
        }
        PatientFacts survivor = repository.patient(survivingUhid.trim().toUpperCase(Locale.ROOT))
                .orElseThrow(() -> ApiException.notFound("Patient", survivingUhid));
        if (survivor.id().equals(patient.id())) {
            throw ApiException.unprocessable("SAME_RECORD", "That is the same record");
        }
        repository.merge(patient.id(), survivor.id(), currentUser.subject());
        audit.record(Action.UPDATE, "patient", patient.id(), patient.id(),
                Map.of("action", "merged", "into", survivor.uhid(), "visit", visit.number()));
        return detail(id);
    }

    // ------------------------------------------------------------------ medico-legal cases

    public List<EmergencyRepository.MlcEntry> mlcRegister(LocalDate from, LocalDate to) {
        return repository.mlcRegister(from.atStartOfDay(time.zone()).toInstant(), to.plusDays(1).atStartOfDay(time.zone()).toInstant());
    }

    /** Reading an MLC is itself recorded (the register is medico-legal evidence). */
    public MlcDetail mlc(UUID mlcId) {
        Mlc mlc = repository.mlc(mlcId).orElseThrow(() -> ApiException.notFound("Medico-legal case", mlcId));
        audit.record(Action.READ, "mlc", mlcId, mlc.patientId(), Map.of("number", mlc.number()));
        return new MlcDetail(mlc, repository.injuries(mlcId), repository.amendments(mlcId));
    }

    @Transactional
    public MlcDetail openMlc(UUID visitId, Mlc input, List<Injury> injuries) {
        Visit visit = require(visitId);
        if (visit.mlcId() != null) {
            throw ApiException.conflict("MLC_EXISTS", "This visit already has medico-legal case " + visit.mlcNumber());
        }
        Staff doctor = requireDoctor("A medico-legal case is opened by the examining doctor");
        notInFuture(input.incidentAt(), "incident time");
        notInFuture(input.policeInformedAt(), "time the police were informed");
        UUID id = repository.insertMlc(visitId, visit.encounterId(), visit.patientId(), input, doctor.getId(), time.now(),
                currentUser.subject());
        repository.replaceInjuries(id, injuries);
        return mlc(id);
    }

    @Transactional
    public MlcDetail updateMlc(UUID mlcId, Mlc input, List<Injury> injuries) {
        Mlc mlc = lockDraft(mlcId);
        requireExaminer(mlc);
        notInFuture(input.incidentAt(), "incident time");
        notInFuture(input.policeInformedAt(), "time the police were informed");
        repository.updateMlc(mlcId, input, currentUser.subject());
        repository.replaceInjuries(mlcId, injuries);
        return mlc(mlcId);
    }

    @Transactional
    public MlcDetail signMlc(UUID mlcId) {
        Mlc mlc = lockDraft(mlcId);
        requireExaminer(mlc);
        if (mlc.policeInformedAt() == null) {
            throw ApiException.unprocessable("POLICE_NOT_INFORMED", "Record when and to whom the police were informed before signing");
        }
        if (blank(mlc.examination()) == null || blank(mlc.opinion()) == null) {
            throw ApiException.unprocessable("MLC_INCOMPLETE", "The examination findings and the opinion are needed before signing");
        }
        repository.signMlc(mlcId, time.now(), currentUser.subject());
        return mlc(mlcId);
    }

    @Transactional
    public MlcDetail amendMlc(UUID mlcId, String reason, String content) {
        String status = repository.lockMlc(mlcId).orElseThrow(() -> ApiException.notFound("Medico-legal case", mlcId));
        if (!"SIGNED".equals(status)) {
            throw ApiException.conflict("MLC_DRAFT", "A draft is still edited; amendments are for a signed case");
        }
        Staff doctor = requireDoctor("A medico-legal case is amended by a doctor");
        repository.amendMlc(mlcId, reason.trim(), content.trim(), doctor.getId(), currentUser.subject());
        return mlc(mlcId);
    }

    // ------------------------------------------------------------------ helpers

    private AdmissionResponse admitFrom(Visit visit, AdmitInput input) {
        String uhid = repository.survivingUhid(visit.patientId());
        return admissions.admit(new AdmitRequest(uhid, input.departmentCode(), input.admittingDoctorId(), AdmissionType.EMERGENCY,
                blank(input.bedCode()), null, blank(input.provisionalDiagnosis()), null, null, null, visit.mlcId() != null));
    }

    private void close(Visit visit, String disposition, String note, UUID admissionId, UUID otBookingId) {
        Instant now = time.now();
        repository.dispose(visit.id(), disposition, note, requireStaff().getId(), admissionId, otBookingId, now,
                currentUser.subject());
        repository.finishEncounter(visit.encounterId(), now, currentUser.subject());
        audit.record(Action.UPDATE, "emergency_visit", visit.id(), visit.patientId(),
                Map.of("number", visit.number(), "action", "disposed", "disposition", disposition));
    }

    private VisitView view(Visit v) {
        Instant until = v.dispositionAt() != null ? v.dispositionAt() : time.now();
        return new VisitView(v, v.dateOfBirth() == null ? null : time.ageInYears(v.dateOfBirth()),
                Math.max(0, Duration.between(v.arrivedAt(), until).toMinutes()));
    }

    private Visit require(UUID id) {
        return repository.visit(id).orElseThrow(() -> ApiException.notFound("Emergency visit", id));
    }

    private Visit lockOpen(UUID id) {
        String status = repository.lockVisit(id).orElseThrow(() -> ApiException.notFound("Emergency visit", id));
        if ("DISPOSED".equals(status)) {
            throw ApiException.conflict("VISIT_CLOSED", "The patient has left the emergency department");
        }
        return require(id);
    }

    private Mlc lockDraft(UUID mlcId) {
        String status = repository.lockMlc(mlcId).orElseThrow(() -> ApiException.notFound("Medico-legal case", mlcId));
        if (!"DRAFT".equals(status)) {
            throw ApiException.conflict("MLC_SIGNED", "This medico-legal case is signed: record an amendment instead");
        }
        return repository.mlc(mlcId).orElseThrow();
    }

    private void requireExaminer(Mlc mlc) {
        if (!requireStaff().getId().equals(mlc.examiningDoctorId())) {
            throw ApiException.conflict("NOT_EXAMINER", "Only the examining doctor (" + mlc.examiningDoctor()
                    + ") writes and signs this medico-legal case");
        }
    }

    private static void requireTriaged(Visit visit) {
        if (visit.triageCategory() == null) {
            throw ApiException.unprocessable("NOT_TRIAGED", "Triage the patient first");
        }
    }

    private Staff requireStaff() {
        return reference.currentStaff().orElseThrow(() -> ApiException.unprocessable("STAFF_RECORD_REQUIRED",
                "Your login is not linked to a staff record; ask the administrator to link it"));
    }

    private Staff requireDoctor(String message) {
        Staff staff = requireStaff();
        if (!staff.isDoctor()) {
            throw ApiException.unprocessable("DOCTOR_ONLY", message);
        }
        return staff;
    }

    private void notInFuture(Instant at, String what) {
        if (at != null && at.isAfter(time.now().plus(Duration.ofMinutes(5)))) {
            throw ApiException.unprocessable("FUTURE_TIME", "The " + what + " is in the future");
        }
    }

    private static String gender(String value) {
        String g = value == null ? "U" : value.trim().toUpperCase(Locale.ROOT);
        if (!Set.of("M", "F", "O", "U").contains(g)) {
            throw ApiException.unprocessable("BAD_GENDER", "Gender is M, F, O or U (not known)");
        }
        return g;
    }

    private static String blank(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }
}
