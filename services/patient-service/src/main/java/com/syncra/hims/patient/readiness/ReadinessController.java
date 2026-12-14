package com.syncra.hims.patient.readiness;

import com.syncra.hims.patient.security.Roles;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * <pre>
 * GET  /api/v1/emr/readiness                       is the clinical knowledge signed off for go-live?
 * POST /api/v1/emr/readiness/lab-ranges/sign-off   the laboratory director's sign-off of the intervals
 * </pre>
 */
@RestController
@RequestMapping("/api/v1/emr/readiness")
public class ReadinessController {

    public record SignOffRequest(@NotBlank @Size(max = 150) String signatoryName,
                                 @NotBlank @Size(max = 100) String signatoryDesignation,
                                 @NotBlank @Size(max = 200) String authorityReference,
                                 @Size(max = 500) String note,
                                 boolean attested) {
    }

    private final ReadinessService readiness;

    public ReadinessController(ReadinessService readiness) {
        this.readiness = readiness;
    }

    @GetMapping
    @PreAuthorize(Roles.READINESS_VIEW)
    public ReadinessService.Readiness readiness() {
        return readiness.readiness();
    }

    @PostMapping("/lab-ranges/sign-off")
    @PreAuthorize(Roles.READINESS_SIGN_OFF)
    public ReadinessService.Readiness signOff(@Valid @RequestBody SignOffRequest request) {
        return readiness.signOffLabRanges(request.signatoryName(), request.signatoryDesignation(),
                request.authorityReference(), request.note(), request.attested());
    }
}
