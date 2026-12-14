package com.syncra.hims.abdm.sandbox;

import com.syncra.hims.abdm.security.Roles;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * {@code GET /api/v1/abdm/sandbox-checklist}: the ABDM message details to confirm in the sandbox, their
 * current settings and whether each was confirmed, with every ABDM path in use. Shown on the
 * Administration desk's go-live readiness tab.
 */
@RestController
public class SandboxChecklistController {

    private final SandboxSettings settings;

    public SandboxChecklistController(SandboxSettings settings) {
        this.settings = settings;
    }

    @GetMapping("/api/v1/abdm/sandbox-checklist")
    @PreAuthorize(Roles.ADMINISTRATION)
    public SandboxSettings.Checklist checklist() {
        return settings.checklist();
    }
}
