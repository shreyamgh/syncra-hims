package com.syncra.hims.billing.packages;

import com.syncra.hims.billing.packages.PackageRepository.Package;
import com.syncra.hims.billing.tariff.TariffService;
import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * The package catalogue: what each fixed-price package covers, for how long, and its price
 * under each tariff plan. Prices are tariff rates; a new price starts on a date and the old
 * one ends the day before, so bills already priced keep theirs.
 */
@Service
public class PackageService {

    public record Inclusion(String serviceCode, BigDecimal maxQuantity) {
    }

    public record Price(String planCode, String bedCategory, BigDecimal amount) {
    }

    public record Definition(String code, String name, String departmentCode, int validityDays, String inclusions,
                             String exclusions, List<Inclusion> services, List<Price> prices, Boolean active) {
    }

    private static final Set<String> BED_CATEGORIES = Set.of("ALL", "GENERAL", "SEMI_PRIVATE", "PRIVATE", "ICU");

    private final PackageRepository packages;
    private final TariffService tariffs;
    private final CurrentUser currentUser;
    private final AuditService audit;
    private final HospitalTime time;

    public PackageService(PackageRepository packages, TariffService tariffs, CurrentUser currentUser, AuditService audit,
                          HospitalTime time) {
        this.packages = packages;
        this.tariffs = tariffs;
        this.currentUser = currentUser;
        this.audit = audit;
        this.time = time;
    }

    /** Packages with their price under a plan (default: the hospital's default plan) and ward class. */
    public List<Package> catalogue(String planCode, String bedCategory, boolean includeInactive) {
        return packages.catalogue(tariffs.requirePlan(planCode).id(), category(bedCategory), time.today(), includeInactive);
    }

    public Package get(String code, String planCode, String bedCategory) {
        String c = code.trim().toUpperCase(Locale.ROOT);
        return packages.find(c, tariffs.requirePlan(planCode).id(), category(bedCategory), time.today())
                .orElseThrow(() -> ApiException.notFound("Package", c));
    }

    @Transactional
    public Package create(Definition d) {
        String code = d.code().trim().toUpperCase(Locale.ROOT);
        if (packages.serviceId(code).isPresent()) {
            throw ApiException.conflict("SERVICE_EXISTS", "A service with code " + code + " exists");
        }
        UUID department = d.departmentCode() == null || d.departmentCode().isBlank() ? null
                : packages.departmentId(d.departmentCode().trim().toUpperCase(Locale.ROOT))
                        .orElseThrow(() -> ApiException.notFound("Department", d.departmentCode()));
        UUID id = packages.createService(code, d.name().trim(), department, currentUser.subject());
        packages.insertPackage(id, d.validityDays(), d.inclusions().trim(), blank(d.exclusions()), currentUser.subject());
        packages.replaceInclusions(id, inclusions(d.services()));
        for (Price price : d.prices() == null ? List.<Price>of() : d.prices()) {
            setPrice(id, price, time.today());
        }
        audit.record(Action.CREATE, "package", code, null);
        return get(code, null, null);
    }

    @Transactional
    public Package update(String code, Definition d) {
        Package current = get(code, null, null);
        packages.updatePackage(current.id(), d.name() == null ? current.name() : d.name().trim(),
                d.active() == null ? current.active() : d.active(), d.validityDays(), d.inclusions().trim(),
                blank(d.exclusions()), currentUser.subject());
        if (d.services() != null) {
            packages.replaceInclusions(current.id(), inclusions(d.services()));
        }
        audit.record(Action.UPDATE, "package", current.code(), null);
        return get(current.code(), null, null);
    }

    /** A new price for a plan and ward class from {@code validFrom} (default today). */
    @Transactional
    public Package reprice(String code, Price price, LocalDate validFrom) {
        Package current = get(code, null, null);
        setPrice(current.id(), price, validFrom == null ? time.today() : validFrom);
        audit.record(Action.UPDATE, "package", current.code(), null, Map.of("action", "price", "plan", price.planCode()));
        return get(current.code(), price.planCode(), price.bedCategory());
    }

    private void setPrice(UUID serviceId, Price price, LocalDate from) {
        UUID plan = tariffs.requirePlan(price.planCode()).id();
        String category = category(price.bedCategory());
        packages.openRate(serviceId, plan, category).ifPresent(open -> {
            if (!open.getValue().isBefore(from)) {
                throw ApiException.conflict("PRICE_EXISTS", "A price from " + open.getValue()
                        + " exists; a new price starts after it");
            }
            packages.closeRate(open.getKey(), from);
        });
        packages.insertRate(serviceId, plan, category, price.amount(), from, currentUser.subject());
    }

    private Map<UUID, BigDecimal> inclusions(List<Inclusion> services) {
        Map<UUID, BigDecimal> byId = new LinkedHashMap<>();
        for (Inclusion inclusion : services == null ? List.<Inclusion>of() : services) {
            String code = inclusion.serviceCode().trim().toUpperCase(Locale.ROOT);
            UUID id = packages.serviceId(code).orElseThrow(() -> ApiException.notFound("Service", code));
            if (byId.put(id, inclusion.maxQuantity()) != null) {
                throw ApiException.unprocessable("DUPLICATE_SERVICE", code + " is listed twice");
            }
        }
        return byId;
    }

    private static String category(String bedCategory) {
        String c = bedCategory == null || bedCategory.isBlank() ? TariffService.ALL : bedCategory.trim().toUpperCase(Locale.ROOT);
        if (!BED_CATEGORIES.contains(c)) {
            throw ApiException.unprocessable("BED_CATEGORY", "Ward class must be one of " + BED_CATEGORIES);
        }
        return c;
    }

    private static String blank(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }
}
