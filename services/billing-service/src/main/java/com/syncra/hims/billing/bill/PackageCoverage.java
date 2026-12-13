package com.syncra.hims.billing.bill;

import com.syncra.hims.billing.packages.PackageRepository.Applied;
import com.syncra.hims.billing.packages.PackageRepository.Inclusion;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;

/**
 * What the packages applied to a bill cover, as a bill is priced. A service is covered on a
 * day within a package's validity, up to the package's allowance of it (when one is set);
 * the first package applied wins where two would cover the same thing.
 */
public final class PackageCoverage {

    /** Consecutive days of a per-day charge, covered by one package (or by none). */
    public record Run(LocalDate first, LocalDate last, int days, UUID coveredBy) {
    }

    private final List<Applied> packages;
    private final Map<String, BigDecimal> used = new HashMap<>();

    public PackageCoverage(List<Applied> packages) {
        this.packages = List.copyOf(packages);
    }

    public boolean isEmpty() {
        return packages.isEmpty();
    }

    /** The package covering {@code quantity} units of the service on that day, taking them from its allowance. */
    public Optional<UUID> take(String serviceCode, LocalDate day, BigDecimal quantity) {
        for (Applied p : packages) {
            Optional<Inclusion> inclusion = p.inclusion(serviceCode);
            if (inclusion.isEmpty() || !p.validOn(day)) {
                continue;
            }
            String key = p.id() + "|" + serviceCode;
            BigDecimal sofar = used.getOrDefault(key, BigDecimal.ZERO);
            BigDecimal max = inclusion.get().maxQuantity();
            if (max != null && sofar.add(quantity).compareTo(max) > 0) {
                continue;
            }
            used.put(key, sofar.add(quantity));
            return Optional.of(p.id());
        }
        return Optional.empty();
    }

    /**
     * Splits a per-day charge (bed, nursing) over {@code first .. last} into runs of days each
     * covered by the same package, or by none.
     */
    public List<Run> runs(String serviceCode, LocalDate first, LocalDate last) {
        List<Run> runs = new ArrayList<>();
        LocalDate start = first;
        UUID current = take(serviceCode, first, BigDecimal.ONE).orElse(null);
        int days = 1;
        for (LocalDate day = first.plusDays(1); !day.isAfter(last); day = day.plusDays(1)) {
            UUID cover = take(serviceCode, day, BigDecimal.ONE).orElse(null);
            if (Objects.equals(cover, current)) {
                days++;
                continue;
            }
            runs.add(new Run(start, day.minusDays(1), days, current));
            start = day;
            current = cover;
            days = 1;
        }
        runs.add(new Run(start, last, days, current));
        return runs;
    }
}
