package com.syncra.hims.patient.ot;

import com.syncra.hims.patient.ot.OtRepository.AnaesthesiaRecord;
import com.syncra.hims.patient.ot.OtRepository.IntraopRecord;
import com.syncra.hims.patient.security.Roles;
import jakarta.validation.Valid;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.UUID;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.HttpStatus;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Operation theatre management: {@code /api/v1/ot/**}. */
@RestController
@RequestMapping("/api/v1/ot")
public class OtController {

    public record BookingRequest(@NotNull UUID admissionId, @NotBlank @Size(max = 8) String theatreCode,
                                 @NotBlank @Size(max = 200) String procedure,
                                 @NotNull @Pattern(regexp = "LEFT|RIGHT|BILATERAL|NA") String laterality,
                                 @NotNull @Pattern(regexp = "ELECTIVE|URGENT|EMERGENCY") String priority,
                                 @NotNull UUID surgeonId, UUID assistantId, UUID anaesthetistId,
                                 @Size(max = 10) String plannedAnaesthesia, @NotNull Instant start,
                                 @Min(15) @Max(720) int durationMinutes, @Size(max = 300) String remarks) {
    }

    public record RescheduleRequest(@NotBlank @Size(max = 8) String theatreCode, @NotNull Instant start,
                                    @Min(15) @Max(720) int durationMinutes) {
    }

    public record ReasonRequest(@NotBlank @Size(max = 300) String reason) {
    }

    public record PacRequest(@Min(1) @Max(6) int asaClass, boolean asaEmergency, @Min(1) @Max(4) Integer mallampati,
                             @Size(max = 500) String comorbidities, @Size(max = 500) String currentMedication,
                             boolean allergiesReviewed, boolean investigationsReviewed, boolean consentObtained,
                             Instant npoFrom, @NotBlank @Size(max = 10) String plannedAnaesthesia,
                             @NotNull @Pattern(regexp = "FIT|FIT_WITH_RISK|UNFIT|DEFERRED") String outcome,
                             @Size(max = 500) String riskNote, @Min(0) @Max(30) int validDays) {
    }

    public record MomentRequest(Instant at) {
    }

    public record TimesRequest(Instant incisionAt, Instant closureAt) {
    }

    public record AnaesthesiaRequest(@NotBlank @Size(max = 10) String technique, @Size(max = 100) String airway,
                                     @Size(max = 500) String agents, @NotNull Instant startedAt, Instant endedAt,
                                     @Size(max = 300) String fluids, @Min(0) @Max(20000) Integer bloodLossMl,
                                     @Min(0) @Max(20000) Integer urineOutputMl, @Size(max = 2000) String events,
                                     @Size(max = 1000) String recoveryNote, @Min(0) @Max(10) Integer aldreteScore,
                                     boolean sign) {
    }

    public record IntraopRequest(@NotBlank @Size(max = 300) String procedurePerformed, @Size(max = 2000) String findings,
                                 @Size(max = 500) String implants, @Size(max = 300) String specimens, boolean signInDone,
                                 boolean timeOutDone, boolean signOutDone, boolean countsCorrect,
                                 @Size(max = 300) String countsNote, @Min(0) @Max(20000) Integer bloodLossMl,
                                 @Size(max = 1000) String complications, @Size(max = 1000) String postOpInstructions,
                                 boolean sign) {
    }

    public record AmendmentRequest(@NotNull @Pattern(regexp = "ANAESTHESIA|INTRAOP") String recordKind,
                                   @NotBlank @Size(max = 300) String reason, @NotBlank @Size(max = 4000) String content) {
    }

    public record ConsumableRequest(@NotBlank @Size(max = 16) String serviceCode,
                                    @NotNull @DecimalMin("0.01") @DecimalMax("1000") BigDecimal quantity) {
    }

    private final OtService ot;

    public OtController(OtService ot) {
        this.ot = ot;
    }

    @GetMapping("/theatres")
    @PreAuthorize(Roles.OT_DESK)
    public List<OtRepository.Theatre> theatres() {
        return ot.theatres();
    }

    @GetMapping("/doctors")
    @PreAuthorize(Roles.OT_DESK)
    public List<OtRepository.Doctor> doctors() {
        return ot.doctors();
    }

    @GetMapping("/consumables")
    @PreAuthorize(Roles.OT_DESK)
    public List<OtRepository.ConsumableItem> consumables() {
        return ot.consumables();
    }

    @GetMapping("/bookings")
    @PreAuthorize(Roles.OT_DESK)
    public List<OtService.BookingView> schedule(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate date) {
        return ot.schedule(date);
    }

    @GetMapping("/bookings/{id}")
    @PreAuthorize(Roles.OT_DESK)
    public OtService.Detail detail(@PathVariable UUID id) {
        return ot.detail(id);
    }

    @PostMapping("/bookings")
    @PreAuthorize(Roles.OT_DESK)
    @ResponseStatus(HttpStatus.CREATED)
    public OtService.Detail book(@Valid @RequestBody BookingRequest r) {
        return ot.book(new OtService.BookingInput(r.admissionId(), r.theatreCode(), r.procedure(), r.laterality(), r.priority(),
                r.surgeonId(), r.assistantId(), r.anaesthetistId(), r.plannedAnaesthesia(), r.start(), r.durationMinutes(),
                r.remarks()));
    }

    @PostMapping("/bookings/{id}/reschedule")
    @PreAuthorize(Roles.OT_DESK)
    public OtService.Detail reschedule(@PathVariable UUID id, @Valid @RequestBody RescheduleRequest r) {
        return ot.reschedule(id, r.theatreCode(), r.start(), r.durationMinutes());
    }

    @PostMapping("/bookings/{id}/cancel")
    @PreAuthorize(Roles.OT_DESK)
    public OtService.Detail cancel(@PathVariable UUID id, @Valid @RequestBody ReasonRequest r) {
        return ot.cancel(id, r.reason());
    }

    @PostMapping("/bookings/{id}/pac")
    @PreAuthorize(Roles.OT_CLINICAL)
    @ResponseStatus(HttpStatus.CREATED)
    public OtService.Detail pac(@PathVariable UUID id, @Valid @RequestBody PacRequest r) {
        return ot.recordPac(id, new OtService.PacInput(r.asaClass(), r.asaEmergency(), r.mallampati(), r.comorbidities(),
                r.currentMedication(), r.allergiesReviewed(), r.investigationsReviewed(), r.consentObtained(), r.npoFrom(),
                r.plannedAnaesthesia(), r.outcome(), r.riskNote(), r.validDays()));
    }

    @PostMapping("/bookings/{id}/start")
    @PreAuthorize(Roles.OT_FLOOR)
    public OtService.Detail start(@PathVariable UUID id, @RequestBody(required = false) MomentRequest r) {
        return ot.start(id, r == null ? null : r.at());
    }

    @PutMapping("/bookings/{id}/times")
    @PreAuthorize(Roles.OT_FLOOR)
    public OtService.Detail times(@PathVariable UUID id, @RequestBody TimesRequest r) {
        return ot.times(id, r.incisionAt(), r.closureAt());
    }

    @PutMapping("/bookings/{id}/anaesthesia")
    @PreAuthorize(Roles.OT_CLINICAL)
    public OtService.Detail anaesthesia(@PathVariable UUID id, @Valid @RequestBody AnaesthesiaRequest r) {
        return ot.saveAnaesthesia(id, new AnaesthesiaRecord(null, null, null, r.technique(), blank(r.airway()), blank(r.agents()),
                r.startedAt(), r.endedAt(), blank(r.fluids()), r.bloodLossMl(), r.urineOutputMl(), blank(r.events()),
                blank(r.recoveryNote()), r.aldreteScore(), null), r.sign());
    }

    @PutMapping("/bookings/{id}/intraop")
    @PreAuthorize(Roles.OT_CLINICAL)
    public OtService.Detail intraop(@PathVariable UUID id, @Valid @RequestBody IntraopRequest r) {
        return ot.saveIntraop(id, new IntraopRecord(null, null, null, r.procedurePerformed().trim(), blank(r.findings()),
                blank(r.implants()), blank(r.specimens()), r.signInDone(), r.timeOutDone(), r.signOutDone(), r.countsCorrect(),
                blank(r.countsNote()), r.bloodLossMl(), blank(r.complications()), blank(r.postOpInstructions()), null), r.sign());
    }

    @PostMapping("/bookings/{id}/amendments")
    @PreAuthorize(Roles.OT_CLINICAL)
    @ResponseStatus(HttpStatus.CREATED)
    public OtService.Detail amend(@PathVariable UUID id, @Valid @RequestBody AmendmentRequest r) {
        return ot.amend(id, r.recordKind(), r.reason(), r.content());
    }

    @PostMapping("/bookings/{id}/consumables")
    @PreAuthorize(Roles.OT_FLOOR)
    @ResponseStatus(HttpStatus.CREATED)
    public OtService.Detail addConsumable(@PathVariable UUID id, @Valid @RequestBody ConsumableRequest r) {
        return ot.addConsumable(id, r.serviceCode(), r.quantity());
    }

    @DeleteMapping("/bookings/{id}/consumables/{consumableId}")
    @PreAuthorize(Roles.OT_FLOOR)
    public OtService.Detail removeConsumable(@PathVariable UUID id, @PathVariable UUID consumableId) {
        return ot.removeConsumable(id, consumableId);
    }

    @PostMapping("/bookings/{id}/complete")
    @PreAuthorize(Roles.OT_FLOOR)
    public OtService.Detail complete(@PathVariable UUID id, @RequestBody(required = false) MomentRequest r) {
        return ot.complete(id, r == null ? null : r.at());
    }

    private static String blank(String s) {
        return s == null || s.isBlank() ? null : s.trim();
    }
}
