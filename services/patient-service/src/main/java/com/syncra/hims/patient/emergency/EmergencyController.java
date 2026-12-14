package com.syncra.hims.patient.emergency;

import com.syncra.hims.patient.emergency.EmergencyRepository.Injury;
import com.syncra.hims.patient.emergency.EmergencyRepository.Mlc;
import com.syncra.hims.patient.security.Roles;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Past;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.HttpStatus;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Emergency and casualty: {@code /api/v1/emergency/**}. */
@RestController
@RequestMapping("/api/v1/emergency")
public class EmergencyController {

    private static final String MOBILE = "^[6-9][0-9]{9}$";

    public record RegistrationRequest(@Size(max = 18) String uhid, @Size(max = 60) String firstName,
                                      @Size(max = 60) String lastName, @Pattern(regexp = "M|F|O|U") String gender,
                                      @Past LocalDate dateOfBirth, @Min(0) @Max(120) Integer ageYears,
                                      @Pattern(regexp = MOBILE) String mobile, boolean unidentified,
                                      @Size(max = 300) String identificationNote,
                                      @NotNull @Pattern(regexp = "WALK_IN|AMBULANCE|PRIVATE_VEHICLE|POLICE|REFERRED") String arrivalMode,
                                      @Size(max = 150) String broughtByName, @Size(max = 40) String broughtByRelation,
                                      @Pattern(regexp = MOBILE) String broughtByMobile, @Size(max = 300) String chiefComplaint) {
    }

    public record TriageRequest(@NotNull @Pattern(regexp = "RED|YELLOW|GREEN") String category,
                                @Min(1) @Max(4) Integer gcsEye, @Min(1) @Max(5) Integer gcsVerbal, @Min(1) @Max(6) Integer gcsMotor,
                                @Size(max = 200) String mechanism, @NotBlank @Size(max = 300) String reason) {
    }

    public record AdmitRequest(@NotBlank @Size(max = 8) String departmentCode, @NotNull UUID admittingDoctorId,
                               @Size(max = 12) String bedCode, @Size(max = 500) String provisionalDiagnosis) {
    }

    public record TheatreRequest(@NotBlank @Size(max = 8) String departmentCode, @NotNull UUID admittingDoctorId,
                                 @Size(max = 12) String bedCode, @Size(max = 500) String provisionalDiagnosis,
                                 @NotBlank @Size(max = 8) String theatreCode, @NotBlank @Size(max = 200) String procedure,
                                 @Pattern(regexp = "LEFT|RIGHT|BILATERAL|NA") String laterality, @NotNull UUID surgeonId,
                                 UUID anaesthetistId, @Size(max = 10) String plannedAnaesthesia, Instant start,
                                 @Min(15) @Max(720) int durationMinutes) {
    }

    public record DispositionRequest(@NotNull @Pattern(regexp = "DISCHARGED|REFERRED|LAMA|ABSCONDED|DIED") String disposition,
                                     @Size(max = 500) String note) {
    }

    public record IdentityRequest(@NotBlank @Size(max = 60) String firstName, @Size(max = 60) String middleName,
                                  @Size(max = 60) String lastName, @NotNull @Pattern(regexp = "M|F|O") String gender,
                                  @Past LocalDate dateOfBirth, @Min(0) @Max(120) Integer ageYears,
                                  @Pattern(regexp = MOBILE) String mobile, @Size(max = 250) String address,
                                  @Size(max = 100) String city) {
    }

    public record MergeRequest(@NotBlank @Size(max = 18) String uhid) {
    }

    public record InjuryRequest(@NotNull @Pattern(regexp = "ABRASION|CONTUSION|LACERATION|INCISED|STAB|FRACTURE|BURN|FIREARM|BITE|OTHER")
                                String injuryType, @NotBlank @Size(max = 150) String bodySite, @Size(max = 60) String size,
                                @Size(max = 300) String description,
                                @Pattern(regexp = "BLUNT|SHARP|FIREARM|THERMAL|CHEMICAL|ANIMAL|UNKNOWN") String weapon,
                                @Pattern(regexp = "SIMPLE|GRIEVOUS|DANGEROUS|PENDING") String nature) {
    }

    public record MlcRequest(@NotNull @Pattern(regexp = "ROAD_ACCIDENT|ASSAULT|FALL|BURNS|POISONING|DOG_BITE|SNAKE_BITE|HANGING|DROWNING|ELECTROCUTION|FIREARM|OTHER")
                             String caseType, Instant incidentAt, @Size(max = 200) String incidentPlace,
                             @NotBlank @Size(max = 150) String broughtByName, @Size(max = 40) String broughtByRelation,
                             @Size(max = 250) String broughtByAddress, @Pattern(regexp = MOBILE) String broughtByMobile,
                             @NotBlank @Size(max = 150) String policeStation, Instant policeInformedAt,
                             @Size(max = 150) String policeInformedTo, @Size(max = 40) String gdEntryNumber,
                             @Size(max = 40) String firNumber, @Size(max = 300) String identificationMarks,
                             @Size(max = 2000) String history, @Size(max = 4000) String examination,
                             @Size(max = 1000) String opinion, @Size(max = 50) List<@Valid InjuryRequest> injuries) {

        Mlc toMlc() {
            return new Mlc(null, null, null, null, null, null, null, caseType, incidentAt, blank(incidentPlace),
                    broughtByName.trim(), blank(broughtByRelation), blank(broughtByAddress), blank(broughtByMobile),
                    policeStation.trim(), policeInformedAt, blank(policeInformedTo), blank(gdEntryNumber), blank(firNumber),
                    blank(identificationMarks), blank(history), blank(examination), blank(opinion), null, null, null, null,
                    null, 0);
        }

        List<Injury> toInjuries() {
            return injuries == null ? List.of() : injuries.stream().map(i -> new Injury(0, i.injuryType(), i.bodySite().trim(),
                    blank(i.size()), blank(i.description()), i.weapon() == null ? "UNKNOWN" : i.weapon(),
                    i.nature() == null ? "PENDING" : i.nature())).toList();
        }
    }

    public record AmendmentRequest(@NotBlank @Size(max = 300) String reason, @NotBlank @Size(max = 4000) String content) {
    }

    private final EmergencyService emergency;

    public EmergencyController(EmergencyService emergency) {
        this.emergency = emergency;
    }

    @GetMapping("/board")
    @PreAuthorize(Roles.EMERGENCY_DESK)
    public List<EmergencyService.VisitView> board() {
        return emergency.board();
    }

    @GetMapping("/visits")
    @PreAuthorize(Roles.EMERGENCY_DESK)
    public List<EmergencyService.VisitView> register(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate date) {
        return emergency.register(date);
    }

    @GetMapping("/visits/{id}")
    @PreAuthorize(Roles.EMERGENCY_DESK)
    public EmergencyService.Detail detail(@PathVariable UUID id) {
        return emergency.detail(id);
    }

    @PostMapping("/visits")
    @PreAuthorize(Roles.EMERGENCY_DESK)
    @ResponseStatus(HttpStatus.CREATED)
    public EmergencyService.Detail register(@Valid @RequestBody RegistrationRequest r) {
        return emergency.register(new EmergencyService.Registration(r.uhid(), r.firstName(), r.lastName(), r.gender(),
                r.dateOfBirth(), r.ageYears(), r.mobile(), r.unidentified(), r.identificationNote(), r.arrivalMode(),
                r.broughtByName(), r.broughtByRelation(), r.broughtByMobile(), r.chiefComplaint()));
    }

    @PostMapping("/visits/{id}/triage")
    @PreAuthorize(Roles.EMERGENCY_CLINICAL)
    public EmergencyService.Detail triage(@PathVariable UUID id, @Valid @RequestBody TriageRequest r) {
        return emergency.triage(id, r.category(), r.gcsEye(), r.gcsVerbal(), r.gcsMotor(), r.mechanism(), r.reason());
    }

    @PostMapping("/visits/{id}/attend")
    @PreAuthorize(Roles.EMERGENCY_CLINICAL)
    public EmergencyService.Detail attend(@PathVariable UUID id) {
        return emergency.attend(id);
    }

    @PostMapping("/visits/{id}/admit")
    @PreAuthorize(Roles.EMERGENCY_CLINICAL)
    public EmergencyService.Detail admit(@PathVariable UUID id, @Valid @RequestBody AdmitRequest r) {
        return emergency.admit(id, new EmergencyService.AdmitInput(r.departmentCode(), r.admittingDoctorId(), r.bedCode(),
                r.provisionalDiagnosis()));
    }

    @PostMapping("/visits/{id}/theatre")
    @PreAuthorize(Roles.EMERGENCY_CLINICAL)
    public EmergencyService.Detail sendToTheatre(@PathVariable UUID id, @Valid @RequestBody TheatreRequest r) {
        return emergency.sendToTheatre(id, new EmergencyService.OtTransfer(new EmergencyService.AdmitInput(r.departmentCode(),
                r.admittingDoctorId(), r.bedCode(), r.provisionalDiagnosis()), r.theatreCode(), r.procedure(), r.laterality(),
                r.surgeonId(), r.anaesthetistId(), r.plannedAnaesthesia(), r.start(), r.durationMinutes()));
    }

    @PostMapping("/visits/{id}/disposition")
    @PreAuthorize(Roles.EMERGENCY_CLINICAL)
    public EmergencyService.Detail dispose(@PathVariable UUID id, @Valid @RequestBody DispositionRequest r) {
        return emergency.dispose(id, r.disposition(), r.note());
    }

    @PostMapping("/visits/{id}/identify")
    @PreAuthorize(Roles.EMERGENCY_DESK)
    public EmergencyService.Detail identify(@PathVariable UUID id, @Valid @RequestBody IdentityRequest r) {
        return emergency.identify(id, new EmergencyService.Identity(r.firstName(), r.middleName(), r.lastName(), r.gender(),
                r.dateOfBirth(), r.ageYears(), r.mobile(), r.address(), r.city()));
    }

    @PostMapping("/visits/{id}/merge")
    @PreAuthorize(Roles.EMERGENCY_DESK)
    public EmergencyService.Detail merge(@PathVariable UUID id, @Valid @RequestBody MergeRequest r) {
        return emergency.merge(id, r.uhid());
    }

    @GetMapping("/mlc")
    @PreAuthorize(Roles.MLC_VIEW)
    public List<EmergencyRepository.MlcEntry> mlcRegister(
            @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
            @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to) {
        if (to.isBefore(from) || from.plusYears(1).isBefore(to)) {
            throw com.syncra.hims.common.web.ApiException.unprocessable("BAD_PERIOD", "Choose a period of up to one year");
        }
        return emergency.mlcRegister(from, to);
    }

    @GetMapping("/mlc/{id}")
    @PreAuthorize(Roles.MLC_VIEW)
    public EmergencyService.MlcDetail mlc(@PathVariable UUID id) {
        return emergency.mlc(id);
    }

    @PostMapping("/visits/{id}/mlc")
    @PreAuthorize(Roles.MLC_WRITE)
    @ResponseStatus(HttpStatus.CREATED)
    public EmergencyService.MlcDetail openMlc(@PathVariable UUID id, @Valid @RequestBody MlcRequest r) {
        return emergency.openMlc(id, r.toMlc(), r.toInjuries());
    }

    @PutMapping("/mlc/{id}")
    @PreAuthorize(Roles.MLC_WRITE)
    public EmergencyService.MlcDetail updateMlc(@PathVariable UUID id, @Valid @RequestBody MlcRequest r) {
        return emergency.updateMlc(id, r.toMlc(), r.toInjuries());
    }

    @PostMapping("/mlc/{id}/sign")
    @PreAuthorize(Roles.MLC_WRITE)
    public EmergencyService.MlcDetail signMlc(@PathVariable UUID id) {
        return emergency.signMlc(id);
    }

    @PostMapping("/mlc/{id}/amendments")
    @PreAuthorize(Roles.MLC_WRITE)
    @ResponseStatus(HttpStatus.CREATED)
    public EmergencyService.MlcDetail amendMlc(@PathVariable UUID id, @Valid @RequestBody AmendmentRequest r) {
        return emergency.amendMlc(id, r.reason(), r.content());
    }

    private static String blank(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }
}
