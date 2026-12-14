package com.syncra.hims.patient.teleconsult;

import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.patient.emr.dto.VitalsInput;
import com.syncra.hims.patient.security.Roles;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Past;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.LocalDate;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.CacheControl;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * m-Consultation (teleconsultation): {@code /api/v1/teleconsult/**}.
 *
 * <pre>
 * GET  /config                                 screening questions, departments, ICE servers
 * GET  /patients?mobile= | ?uhid=              exact lookup for intake
 * POST /patients                               provisional registration
 * POST /requests                               raise a request (screening, severity, optional vitals)
 * GET  /requests?date=                         a day's requests (a health worker sees their own)
 * GET  /requests/{id}                          one request with its screening (audited)
 * POST /requests/{id}/cancel                   withdraw
 * GET  /queue?department=                      the doctor's queue
 * POST /requests/{id}/start | release | complete
 * POST /requests/{id}/signals                  WebRTC signalling (offer, answer, candidate, bye)
 * GET  /requests/{id}/signals?after=           the other side's signalling, and the request status
 * GET  /requests/{id}/documents/{documentId}   the archived prescription PDF (audited)
 * </pre>
 */
@RestController
@RequestMapping("/api/v1/teleconsult")
public class TeleconsultController {

    private static final String MOBILE = "^[6-9][0-9]{9}$";

    public record PatientBody(@NotBlank @Size(max = 60) String firstName, @Size(max = 60) String lastName,
                              @NotNull @Pattern(regexp = "M|F|O") String gender, @Past LocalDate dateOfBirth,
                              @Min(0) @Max(120) Integer ageYears, @NotNull @Pattern(regexp = MOBILE) String mobile,
                              @Size(max = 100) String village, @Size(max = 100) String district,
                              @Size(max = 60) String state) {
    }

    public record RequestForm(@NotNull UUID patientId, @NotBlank @Size(max = 8) String departmentCode,
                               @Pattern(regexp = "PATIENT|HEALTH_WORKER") String source, @Size(max = 150) String centreName,
                               @Pattern(regexp = MOBILE) String contactMobile,
                               @NotBlank @Size(max = 500) String chiefComplaint,
                               @Min(0) @Max(3650) Integer symptomDays,
                               @NotNull @Pattern(regexp = "ROUTINE|URGENT|EMERGENCY") String severity,
                               UUID preferredDoctorId, @NotNull @Size(max = 40) Map<@Size(max = 20) String, @NotNull Boolean> answers,
                               @Valid VitalsInput vitals) {
    }

    public record CompleteBody(@NotNull @Pattern(regexp = "PRESCRIBED|ADVICE_ONLY|VISIT_HOSPITAL|REFER_EMERGENCY") String outcome,
                               @Size(max = 500) String note) {
    }

    public record CancelBody(@NotBlank @Size(max = 300) String reason) {
    }

    public record SignalBody(@NotNull @Pattern(regexp = "offer|answer|candidate|bye") String kind,
                             @NotNull @Size(max = 16000) String payload) {
    }

    public record SignalId(long id) {
    }

    private final TeleconsultService service;
    private final HospitalTime time;

    public TeleconsultController(TeleconsultService service, HospitalTime time) {
        this.service = service;
        this.time = time;
    }

    @GetMapping("/config")
    @PreAuthorize(Roles.TELE_VIEW)
    public TeleconsultService.Config config() {
        return service.config();
    }

    @GetMapping("/patients")
    @PreAuthorize(Roles.TELE_INTAKE)
    public List<TeleconsultService.PatientOption> lookup(@RequestParam(required = false) String mobile,
                                                         @RequestParam(required = false) String uhid) {
        return service.lookup(mobile, uhid);
    }

    @PostMapping("/patients")
    @PreAuthorize(Roles.TELE_INTAKE)
    @ResponseStatus(HttpStatus.CREATED)
    public TeleconsultService.PatientOption register(@Valid @RequestBody PatientBody body) {
        return service.registerProvisional(new TeleconsultService.NewPatient(body.firstName(), body.lastName(),
                body.gender(), body.dateOfBirth(), body.ageYears(), body.mobile(), body.village(), body.district(),
                body.state()));
    }

    @PostMapping("/requests")
    @PreAuthorize(Roles.TELE_INTAKE)
    @ResponseStatus(HttpStatus.CREATED)
    public TeleconsultService.Detail raise(@Valid @RequestBody RequestForm body) {
        return service.raise(new TeleconsultService.NewRequest(body.patientId(), body.departmentCode(), body.source(),
                body.centreName(), body.contactMobile(), body.chiefComplaint(), body.symptomDays(), body.severity(),
                body.preferredDoctorId(), body.answers(), body.vitals()));
    }

    @GetMapping("/requests")
    @PreAuthorize(Roles.TELE_VIEW)
    public List<TeleconsultService.RequestView> requests(
            @RequestParam(required = false) @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate date) {
        return service.requests(date == null ? time.today() : date);
    }

    @GetMapping("/requests/{id}")
    @PreAuthorize(Roles.TELE_VIEW)
    public TeleconsultService.Detail read(@PathVariable UUID id) {
        return service.read(id);
    }

    @PostMapping("/requests/{id}/cancel")
    @PreAuthorize(Roles.TELE_CANCEL)
    public TeleconsultService.Detail cancel(@PathVariable UUID id, @Valid @RequestBody CancelBody body) {
        return service.cancel(id, body.reason());
    }

    @GetMapping("/queue")
    @PreAuthorize(Roles.TELE_DOCTOR)
    public List<TeleconsultService.RequestView> queue(@RequestParam(required = false) String department) {
        return service.queue(department);
    }

    @PostMapping("/requests/{id}/start")
    @PreAuthorize(Roles.TELE_DOCTOR)
    public TeleconsultService.Detail start(@PathVariable UUID id) {
        return service.start(id);
    }

    @PostMapping("/requests/{id}/release")
    @PreAuthorize(Roles.TELE_DOCTOR)
    public TeleconsultService.Detail release(@PathVariable UUID id) {
        return service.release(id);
    }

    @PostMapping("/requests/{id}/complete")
    @PreAuthorize(Roles.TELE_DOCTOR)
    public TeleconsultService.Detail complete(@PathVariable UUID id, @Valid @RequestBody CompleteBody body) {
        return service.complete(id, body.outcome(), body.note());
    }

    @PostMapping("/requests/{id}/signals")
    @PreAuthorize(Roles.TELE_VIDEO)
    @ResponseStatus(HttpStatus.CREATED)
    public SignalId signal(@PathVariable UUID id, @Valid @RequestBody SignalBody body) {
        return new SignalId(service.signal(id, body.kind(), body.payload()));
    }

    @GetMapping("/requests/{id}/signals")
    @PreAuthorize(Roles.TELE_VIDEO)
    public ResponseEntity<TeleconsultService.SignalBatch> signals(@PathVariable UUID id,
                                                                  @RequestParam(defaultValue = "0") long after) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(service.signals(id, after));
    }

    @GetMapping("/requests/{id}/documents/{documentId}")
    @PreAuthorize(Roles.TELE_VIEW)
    public ResponseEntity<byte[]> document(@PathVariable UUID id, @PathVariable UUID documentId) {
        TeleconsultService.DocumentFile file = service.document(id, documentId);
        return ResponseEntity.ok()
                .contentType(MediaType.APPLICATION_PDF)
                .cacheControl(CacheControl.noStore())
                .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(file.fileName()).build().toString())
                .header("X-Content-SHA256", file.sha256())
                .body(file.content());
    }
}
