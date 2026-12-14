package com.syncra.hims.patient.teleconsult;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.emr.EmrRepository;
import com.syncra.hims.patient.emr.dto.VitalsInput;
import com.syncra.hims.patient.reference.Department;
import com.syncra.hims.patient.reference.ReferenceData;
import com.syncra.hims.patient.reference.Staff;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.Answer;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.DocumentMeta;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.PatientFacts;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.PatientMatch;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.Question;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.Request;
import com.syncra.hims.patient.teleconsult.TeleconsultRepository.Signal;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * m-Consultation, following e-Sushrut's three user flows.
 *
 * <ol>
 *   <li><b>Intake</b> (health worker at an outreach centre, or the hospital's tele-desk for a patient who
 *       phoned in): find the patient by mobile or UHID, or register them provisionally; answer the
 *       pre-consultation screening; raise the request with a severity. Red-flag answers rule out ROUTINE.</li>
 *   <li><b>Queue</b>: doctors see waiting requests on the Doctor Desk, emergencies first, and take one.
 *       The consultation happens over video: WebRTC between the doctor's desk and the patient's side,
 *       signalled through this service, or the hospital's meeting server when configured.</li>
 *   <li><b>Prescription</b>: the doctor signs on the Doctor Desk as for any consultation (dictation, CDSS);
 *       the signed prescription is filed in the encounter as a PDF, which the patient's side downloads.</li>
 * </ol>
 */
@Service
public class TeleconsultService {

    static final Set<String> SEVERITIES = Set.of("ROUTINE", "URGENT", "EMERGENCY");
    static final Set<String> OUTCOMES = Set.of("PRESCRIBED", "ADVICE_ONLY", "VISIT_HOSPITAL", "REFER_EMERGENCY");
    static final Set<String> SIGNAL_KINDS = Set.of("offer", "answer", "candidate", "bye");
    private static final Pattern MOBILE = Pattern.compile("^[6-9][0-9]{9}$");
    private static final Pattern UHID = Pattern.compile("^SYNC-[0-9]{8}-[0-9]{4}$");
    private static final Pattern ICE_URL = Pattern.compile("^(stun|turn|turns):[^\\s]{3,250}$");
    /** Staff at the hospital's tele-desk, who may act for any request (not only their own). */
    private static final List<String> DESK_ROLES = List.of("RECEPTIONIST", "NURSE");

    public record DepartmentOption(String code, String name) {
    }

    public record Config(List<Question> screening, List<DepartmentOption> departments,
                         List<Map<String, Object>> iceServers, boolean externalVideo) {
    }

    public record PatientOption(UUID id, String uhid, String name, String gender, Integer ageYears, boolean provisional) {
    }

    public record NewPatient(String firstName, String lastName, String gender, LocalDate dateOfBirth, Integer ageYears,
                             String mobile, String village, String district, String state) {
    }

    public record NewRequest(UUID patientId, String departmentCode, String source, String centreName,
                             String contactMobile, String chiefComplaint, Integer symptomDays, String severity,
                             UUID preferredDoctorId, Map<String, Boolean> answers, VitalsInput vitals) {
    }

    /** A request as listed; {@code videoLink} only for the doctor in the call and the patient's side. */
    public record RequestView(Request request, Integer ageYears, long waitingMinutes, String videoLink,
                              List<DocumentMeta> documents) {
    }

    public record Detail(RequestView summary, List<Answer> answers) {
    }

    public record SignalBatch(String status, List<Signal> signals) {
    }

    public record DocumentFile(String fileName, byte[] content, String sha256) {
    }

    private final TeleconsultRepository repository;
    private final EmrRepository emr;
    private final ReferenceData reference;
    private final CurrentUser currentUser;
    private final AuditService audit;
    private final HospitalTime time;
    private final TeleconsultProperties properties;
    private final List<Map<String, Object>> iceServers;

    public TeleconsultService(TeleconsultRepository repository, EmrRepository emr, ReferenceData reference,
                              CurrentUser currentUser, AuditService audit, HospitalTime time,
                              TeleconsultProperties properties, ObjectMapper json) {
        this.repository = repository;
        this.emr = emr;
        this.reference = reference;
        this.currentUser = currentUser;
        this.audit = audit;
        this.time = time;
        this.properties = properties;
        this.iceServers = parseIceServers(properties.iceServers(), json);
    }

    // ------------------------------------------------------------------ intake

    @Transactional(readOnly = true)
    public Config config() {
        return new Config(repository.questions(),
                reference.opdDepartments().stream().map(d -> new DepartmentOption(d.getCode(), d.getName())).toList(),
                iceServers, properties.videoLinkBase() != null);
    }

    /** Exact lookup by mobile or UHID (never by name), so intake staff cannot browse the patient index. */
    @Transactional
    public List<PatientOption> lookup(String mobile, String uhid) {
        boolean byMobile = mobile != null && !mobile.isBlank();
        boolean byUhid = uhid != null && !uhid.isBlank();
        if (byMobile == byUhid) {
            throw ApiException.unprocessable("ONE_KEY", "Search by the patient's mobile number or by UHID");
        }
        List<PatientMatch> found;
        if (byMobile) {
            if (!MOBILE.matcher(mobile.trim()).matches()) {
                throw ApiException.unprocessable("BAD_MOBILE", "Enter a 10-digit Indian mobile number");
            }
            found = repository.patientsByMobile(mobile.trim());
        } else {
            String normalised = uhid.trim().toUpperCase(Locale.ROOT);
            if (!UHID.matcher(normalised).matches()) {
                throw ApiException.unprocessable("BAD_UHID", "A UHID looks like SYNC-20261214-0001");
            }
            found = repository.patientsByUhid(normalised);
        }
        audit.record(Action.READ, "patient_lookup", null, found.size() == 1 ? found.get(0).id() : null,
                Map.of("by", byMobile ? "mobile" : "uhid", "matches", found.size(), "purpose", "m-consultation"));
        return found.stream().map(this::option).toList();
    }

    /** Provisional registration with minimal details; the front office completes the record later. */
    @Transactional
    public PatientOption registerProvisional(NewPatient p) {
        String first = required(p.firstName(), "FIRST_NAME", "Enter the patient's first name");
        if (!MOBILE.matcher(nz(p.mobile())).matches()) {
            throw ApiException.unprocessable("BAD_MOBILE", "A provisional registration needs the patient's (or family's) mobile");
        }
        if (p.dateOfBirth() == null && p.ageYears() == null) {
            throw ApiException.unprocessable("AGE_REQUIRED", "Enter the date of birth or the age in years");
        }
        repository.duplicate(p.mobile(), first, p.gender()).ifPresent(uhid -> {
            throw new ApiException(HttpStatus.CONFLICT, "POSSIBLE_DUPLICATE",
                    "Already registered with this mobile, name and gender as " + uhid + ": use that UHID",
                    Map.of("uhid", uhid));
        });
        LocalDate dob = p.dateOfBirth() != null ? p.dateOfBirth() : time.today().minusYears(p.ageYears()).withDayOfYear(1);
        UUID id = repository.insertProvisionalPatient(first, blank(p.lastName()), p.gender(), dob, p.dateOfBirth() == null,
                p.mobile(), blank(p.village()), blank(p.district()), blank(p.state()), currentUser.subject());
        audit.record(Action.CREATE, "patient", id, id, Map.of("source", "TELECONSULT", "provisional", true));
        return repository.patientsByMobile(p.mobile()).stream().filter(m -> m.id().equals(id)).findFirst()
                .map(this::option).orElseThrow();
    }

    @Transactional
    public Detail raise(NewRequest r) {
        Staff me = reference.currentStaff().orElseThrow(() -> ApiException.unprocessable("NO_STAFF_RECORD",
                "Your login is not linked to a staff record, so you cannot raise m-Consultation requests"));
        boolean healthWorker = currentUser.hasRole("HEALTH_WORKER");
        String source = healthWorker ? "HEALTH_WORKER" : r.source() == null ? "PATIENT" : r.source();
        String centre = blank(r.centreName());
        if ("HEALTH_WORKER".equals(source) && centre == null) {
            throw ApiException.unprocessable("CENTRE_REQUIRED", "Name the centre the request comes from (HWC, PHC or sub-centre)");
        }
        PatientFacts patient = repository.patient(r.patientId()).orElseThrow(() -> ApiException.notFound("Patient", r.patientId()));
        if (!patient.active() || patient.merged()) {
            throw ApiException.conflict("PATIENT_INACTIVE", "UHID " + patient.uhid() + " is no longer active (merged or deactivated)");
        }
        if (patient.deceased()) {
            throw ApiException.unprocessable("PATIENT_DECEASED", "UHID " + patient.uhid() + " is recorded as deceased");
        }
        Department department = reference.requireOpdDepartment(r.departmentCode());
        if (r.preferredDoctorId() != null) {
            reference.requireDoctor(r.preferredDoctorId(), department);
        }
        String severity = r.severity() == null ? "" : r.severity();
        if (!SEVERITIES.contains(severity)) {
            throw ApiException.unprocessable("BAD_SEVERITY", "Severity is ROUTINE, URGENT or EMERGENCY");
        }
        List<Question> questions = repository.questions();
        Map<String, Boolean> answers = r.answers() == null ? Map.of() : r.answers();
        for (String code : answers.keySet()) {
            if (questions.stream().noneMatch(q -> q.code().equals(code))) {
                throw ApiException.unprocessable("UNKNOWN_QUESTION", "Unknown screening question " + code);
            }
        }
        List<String> missing = questions.stream().filter(q -> answers.get(q.code()) == null).map(Question::code).toList();
        if (!missing.isEmpty()) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "SCREENING_INCOMPLETE",
                    "Answer every screening question (" + missing.size() + " unanswered)", Map.of("unanswered", missing));
        }
        List<String> redFlags = questions.stream().filter(q -> q.redFlag() && answers.get(q.code())).map(Question::code).toList();
        if (!redFlags.isEmpty() && "ROUTINE".equals(severity)) {
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "RED_FLAG_SEVERITY",
                    "Red-flag symptoms were reported: mark the request URGENT or EMERGENCY", Map.of("redFlags", redFlags));
        }
        String contact = r.contactMobile() != null && !r.contactMobile().isBlank() ? r.contactMobile().trim() : patient.mobile();
        if (contact == null || !MOBILE.matcher(contact).matches()) {
            throw ApiException.unprocessable("CONTACT_REQUIRED", "Give a mobile number the doctor can call back on");
        }
        if (repository.hasOpenRequest(patient.id())) {
            throw ApiException.conflict("ALREADY_REQUESTED", "UHID " + patient.uhid() + " already has an open m-Consultation request");
        }
        String actor = currentUser.subject();
        Instant now = time.now();
        UUID encounter = repository.insertEncounter(patient.id(), department.getId(), now, actor);
        UUID id = repository.insertRequest(patient.id(), encounter, department.getId(), source, centre, me.getId(), contact,
                required(r.chiefComplaint(), "COMPLAINT_REQUIRED", "Describe the main complaint"), r.symptomDays(),
                severity, r.preferredDoctorId(), now, actor);
        for (Question q : questions) {
            repository.insertAnswer(id, q.code(), answers.get(q.code()));
        }
        if (r.vitals() != null && r.vitals().hasAnyValue()) {
            emr.insertVitals(encounter, actor, r.vitals(), null);
        }
        Request created = require(id);
        audit.record(Action.CREATE, "teleconsult_request", id, patient.id(), Map.of("number", created.number(),
                "severity", severity, "source", source, "redFlags", redFlags.size()));
        return detail(created);
    }

    // ------------------------------------------------------------------ lists

    /** Requests raised on a day: a health worker sees their own, the tele-desk and doctors see all. */
    @Transactional(readOnly = true)
    public List<RequestView> requests(LocalDate day) {
        Instant from = day.atStartOfDay(time.zone()).toInstant();
        Instant to = day.plusDays(1).atStartOfDay(time.zone()).toInstant();
        UUID only = null;
        if (onlyOwn()) {
            only = reference.currentStaff().map(Staff::getId).orElse(UUID.randomUUID());
        }
        return repository.requests(from, to, only).stream().map(this::view).toList();
    }

    @Transactional(readOnly = true)
    public List<RequestView> queue(String departmentCode) {
        Staff doctor = currentDoctor();
        String department = departmentCode == null || departmentCode.isBlank() ? null : departmentCode;
        return repository.queue(department, doctor.getId()).stream().map(this::view).toList();
    }

    @Transactional
    public Detail read(UUID id) {
        Request request = visible(id);
        audit.record(Action.READ, "teleconsult_request", id, request.patientId(), Map.of("number", request.number()));
        return detail(request);
    }

    // ------------------------------------------------------------------ the doctor

    @Transactional
    public Detail start(UUID id) {
        Staff doctor = currentDoctor();
        String status = lock(id);
        Request request = require(id);
        if ("IN_CALL".equals(status)) {
            if (doctor.getId().equals(request.doctorId())) {
                return detail(request);
            }
            throw ApiException.conflict("ALREADY_TAKEN", request.doctorName() + " is already consulting " + request.number());
        }
        if (!"WAITING".equals(status)) {
            throw ApiException.conflict("REQUEST_CLOSED", request.number() + " is " + status.toLowerCase(Locale.ROOT));
        }
        Instant now = time.now();
        repository.start(id, doctor.getId(), now, currentUser.subject());
        repository.encounterInProgress(request.encounterId(), doctor.getId(), now, currentUser.subject());
        audit.record(Action.UPDATE, "teleconsult_request", id, request.patientId(),
                Map.of("number", request.number(), "status", "IN_CALL"));
        return detail(require(id));
    }

    /** Back to the queue (the call could not go ahead now); only before anything was prescribed. */
    @Transactional
    public Detail release(UUID id) {
        Request request = mineInCall(id);
        if (repository.hasIssuedPrescription(request.encounterId())) {
            throw ApiException.unprocessable("ALREADY_PRESCRIBED", "A prescription was signed: complete the consultation instead");
        }
        repository.release(id, currentUser.subject());
        repository.encounterPlanned(request.encounterId(), currentUser.subject());
        audit.record(Action.UPDATE, "teleconsult_request", id, request.patientId(),
                Map.of("number", request.number(), "status", "WAITING"));
        return detail(require(id));
    }

    @Transactional
    public Detail complete(UUID id, String outcome, String note) {
        Request request = mineInCall(id);
        if (outcome == null || !OUTCOMES.contains(outcome)) {
            throw ApiException.unprocessable("BAD_OUTCOME", "Outcome is PRESCRIBED, ADVICE_ONLY, VISIT_HOSPITAL or REFER_EMERGENCY");
        }
        if ("PRESCRIBED".equals(outcome) && !repository.hasIssuedPrescription(request.encounterId())) {
            throw ApiException.unprocessable("NO_PRESCRIPTION", "Sign the prescription on the consultation first");
        }
        if (Set.of("VISIT_HOSPITAL", "REFER_EMERGENCY").contains(outcome) && blank(note) == null) {
            throw ApiException.unprocessable("NOTE_REQUIRED", "Say where and how soon the patient should go");
        }
        Instant now = time.now();
        repository.complete(id, outcome, blank(note), now, currentUser.subject());
        repository.encounterClosed(request.encounterId(), "FINISHED", now, currentUser.subject());
        audit.record(Action.UPDATE, "teleconsult_request", id, request.patientId(),
                Map.of("number", request.number(), "status", "COMPLETED", "outcome", outcome));
        return detail(require(id));
    }

    /** A waiting request is withdrawn by its side or the tele-desk; a call by its doctor (could not connect). */
    @Transactional
    public Detail cancel(UUID id, String reason) {
        String why = required(reason, "REASON_REQUIRED", "Give the reason for cancelling");
        String status = lock(id);
        Request request = visible(id);
        if ("IN_CALL".equals(status)) {
            Staff doctor = reference.currentStaff().orElse(null);
            if (doctor == null || !doctor.getId().equals(request.doctorId())) {
                throw ApiException.conflict("IN_CALL", request.doctorName() + " is consulting: only they can end it");
            }
            if (repository.hasIssuedPrescription(request.encounterId())) {
                throw ApiException.unprocessable("ALREADY_PRESCRIBED", "A prescription was signed: complete the consultation instead");
            }
        } else if (!"WAITING".equals(status)) {
            throw ApiException.conflict("REQUEST_CLOSED", request.number() + " is " + status.toLowerCase(Locale.ROOT));
        } else if (onlyOwn() && !isRequester(request)) {
            throw ApiException.notFound("m-Consultation request", id);
        }
        Instant now = time.now();
        repository.cancel(id, why, now, currentUser.subject());
        repository.encounterClosed(request.encounterId(), "CANCELLED", now, currentUser.subject());
        audit.record(Action.UPDATE, "teleconsult_request", id, request.patientId(),
                Map.of("number", request.number(), "status", "CANCELLED"));
        return detail(require(id));
    }

    // ------------------------------------------------------------------ video signalling

    @Transactional
    public long signal(UUID id, String kind, String payload) {
        if (!SIGNAL_KINDS.contains(kind)) {
            throw ApiException.unprocessable("BAD_SIGNAL", "Signal kind is offer, answer, candidate or bye");
        }
        Request request = require(id);
        String side = side(request);
        if (!"IN_CALL".equals(request.status())) {
            throw ApiException.conflict("NOT_IN_CALL", request.number() + " is not in a video call");
        }
        return repository.insertSignal(id, side, kind, payload);
    }

    @Transactional(readOnly = true)
    public SignalBatch signals(UUID id, long after) {
        Request request = require(id);
        String side = side(request);
        List<Signal> signals = "IN_CALL".equals(request.status())
                ? repository.signals(id, after, "DOCTOR".equals(side) ? "SITE" : "DOCTOR") : List.of();
        return new SignalBatch(request.status(), signals);
    }

    // ------------------------------------------------------------------ the archived prescription

    @Transactional
    public DocumentFile document(UUID requestId, UUID documentId) {
        Request request = visible(requestId);
        TeleconsultRepository.Document document = repository.document(documentId)
                .filter(d -> d.encounterId().equals(request.encounterId()))
                .orElseThrow(() -> ApiException.notFound("Document", documentId));
        audit.record(Action.EXPORT, "encounter_document", documentId, request.patientId(),
                Map.of("type", "PRESCRIPTION", "request", request.number()));
        return new DocumentFile("prescription-" + request.uhid() + "-" + time.today() + ".pdf", document.content(),
                document.sha256());
    }

    // ------------------------------------------------------------------ helpers

    private Detail detail(Request request) {
        return new Detail(view(request), repository.answers(request.id()));
    }

    private RequestView view(Request r) {
        Instant end = r.startedAt() != null ? r.startedAt() : r.endedAt() != null ? r.endedAt() : time.now();
        long waiting = Math.max(0, Duration.between(r.requestedAt(), end).toMinutes());
        String link = "IN_CALL".equals(r.status()) && canSeeVideo(r) ? properties.videoLink(r.videoRoom()) : null;
        return new RequestView(r, time.ageInYears(r.dateOfBirth()), waiting, link, repository.documents(r.encounterId()));
    }

    private PatientOption option(PatientMatch m) {
        return new PatientOption(m.id(), m.uhid(), m.name(), m.gender(), time.ageInYears(m.dateOfBirth()), m.provisional());
    }

    private Request require(UUID id) {
        return repository.request(id).orElseThrow(() -> ApiException.notFound("m-Consultation request", id));
    }

    private String lock(UUID id) {
        return repository.lock(id).orElseThrow(() -> ApiException.notFound("m-Consultation request", id));
    }

    /** A health worker sees only the requests they raised; others with access see all. */
    private Request visible(UUID id) {
        Request request = require(id);
        if (onlyOwn() && !isRequester(request)) {
            throw ApiException.notFound("m-Consultation request", id);
        }
        return request;
    }

    private boolean onlyOwn() {
        return currentUser.hasRole("HEALTH_WORKER") && DESK_ROLES.stream().noneMatch(currentUser::hasRole)
                && !currentUser.hasRole("DOCTOR") && !currentUser.hasRole("ADMINISTRATOR")
                && !currentUser.hasRole("MRD_OFFICER");
    }

    private boolean isRequester(Request request) {
        return reference.currentStaff().map(s -> s.getId().equals(request.requestedById())).orElse(false);
    }

    /** DOCTOR for the doctor in the call; SITE for whoever is with the patient (requester or tele-desk). */
    private String side(Request request) {
        UUID me = reference.currentStaff().map(Staff::getId).orElse(null);
        if (me != null && me.equals(request.doctorId())) {
            return "DOCTOR";
        }
        if (isRequester(request) || DESK_ROLES.stream().anyMatch(currentUser::hasRole)) {
            return "SITE";
        }
        throw ApiException.notFound("m-Consultation request", request.id());
    }

    private boolean canSeeVideo(Request request) {
        UUID me = reference.currentStaff().map(Staff::getId).orElse(null);
        return me != null && (me.equals(request.doctorId()) || me.equals(request.requestedById()))
                || DESK_ROLES.stream().anyMatch(currentUser::hasRole);
    }

    private Staff currentDoctor() {
        return reference.currentStaff().filter(Staff::isDoctor).orElseThrow(() -> ApiException.unprocessable(
                "NO_DOCTOR_RECORD", "Your login is not linked to a doctor's staff record"));
    }

    private Request mineInCall(UUID id) {
        Staff doctor = currentDoctor();
        String status = lock(id);
        Request request = require(id);
        if (!"IN_CALL".equals(status) || !doctor.getId().equals(request.doctorId())) {
            throw ApiException.conflict("NOT_YOUR_CONSULTATION", request.number() + " is not your consultation in progress");
        }
        return request;
    }

    private static List<Map<String, Object>> parseIceServers(String value, ObjectMapper json) {
        List<Map<String, Object>> servers;
        try {
            servers = json.readValue(value, new TypeReference<List<Map<String, Object>>>() { });
        } catch (JsonProcessingException e) {
            throw new IllegalStateException("syncra.teleconsult.ice-servers must be a JSON array of ICE servers", e);
        }
        List<Map<String, Object>> checked = new ArrayList<>();
        for (Map<String, Object> server : servers) {
            Object urls = server.get("urls");
            List<?> list = urls instanceof List<?> l ? l : urls == null ? List.of() : List.of(urls);
            if (list.isEmpty() || !list.stream().allMatch(u -> u instanceof String s && ICE_URL.matcher(s).matches())) {
                throw new IllegalStateException("Each ICE server needs urls starting with stun:, turn: or turns:");
            }
            Map<String, Object> copy = new LinkedHashMap<>();
            copy.put("urls", list);
            if (server.get("username") instanceof String username) {
                copy.put("username", username);
            }
            if (server.get("credential") instanceof String credential) {
                copy.put("credential", credential);
            }
            checked.add(copy);
        }
        return List.copyOf(checked);
    }

    private static String required(String value, String code, String message) {
        String trimmed = blank(value);
        if (trimmed == null) {
            throw ApiException.unprocessable(code, message);
        }
        return trimmed;
    }

    private static String blank(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }

    private static String nz(String value) {
        return value == null ? "" : value.trim();
    }
}
