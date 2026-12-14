package com.syncra.hims.patient.mis;

import com.syncra.hims.patient.security.Roles;
import java.time.LocalDate;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** MIS / BI dashboards: {@code /api/v1/mis/**}, administrators and medical records only. */
@RestController
@RequestMapping("/api/v1/mis")
@PreAuthorize(Roles.MIS)
public class MisController {

    private final MisService mis;

    public MisController(MisService mis) {
        this.mis = mis;
    }

    @GetMapping("/opd")
    public MisService.OpdReport opd(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
                                    @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to) {
        return mis.opd(from, to);
    }

    @GetMapping("/ipd")
    public MisService.IpdReport ipd(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
                                    @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to) {
        return mis.ipd(from, to);
    }

    @GetMapping("/revenue")
    public MisService.RevenueReport revenue(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
                                            @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to) {
        return mis.revenue(from, to);
    }

    @GetMapping("/epidemiology")
    public MisService.EpidemiologyReport epidemiology(@RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate from,
                                                      @RequestParam @DateTimeFormat(iso = DateTimeFormat.ISO.DATE) LocalDate to) {
        return mis.epidemiology(from, to);
    }
}
