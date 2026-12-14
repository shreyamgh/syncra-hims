package com.syncra.hims.patient.mis;

import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.patient.mis.MisRepository.Amount;
import com.syncra.hims.patient.mis.MisRepository.CategoryCount;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.springframework.stereotype.Service;

/**
 * MIS dashboards for the administration and medical records: OPD footfall and waiting, IPD bed
 * occupancy and turnover, collections and dues, and disease surveillance. Aggregates only; each
 * report read is audited with its name and period (no patient is named anywhere).
 */
@Service
public class MisService {

    static final int MAX_DAYS = 366;
    static final Set<String> PAYER_MODES = Set.of("INSURANCE", "GOVT_SCHEME", "CORPORATE_CREDIT");

    public record Period(LocalDate from, LocalDate to, long days) {
    }

    public record OpdReport(Period period, MisRepository.DepartmentLoad totals, List<MisRepository.DepartmentLoad> departments,
                            List<MisRepository.DayCount> days) {
    }

    public record WardOccupancy(MisRepository.WardBeds ward, BigDecimal occupancyPercent, BigDecimal bedDays) {
    }

    public record IpdReport(Period period, long beds, long occupiedNow, BigDecimal occupancyPercent,
                            MisRepository.AdmissionTotals totals, BigDecimal bedTurnover, List<WardOccupancy> wards,
                            List<MisRepository.DayFlow> days) {
    }

    public record RevenueReport(Period period, BigDecimal collected, BigDecimal refunded, BigDecimal net,
                                BigDecimal selfPay, BigDecimal payerSettled, List<Amount> byBillType, List<Amount> byMode,
                                List<MisRepository.DayAmount> days, List<MisRepository.Due> dues, BigDecimal duesTotal,
                                List<MisRepository.ClaimLine> claims) {
    }

    public record Category(String icd10Category, String chapter, long count, String notifiableCondition) {
    }

    public record EpidemiologyReport(Period period, long codedDiagnoses, List<Category> topCategories,
                                     Map<String, Long> byChapter, List<MisRepository.WeekCount> weekly,
                                     List<MisRepository.Notifiable> notifiable, List<MisRepository.CriticalLine> criticalResults,
                                     long criticalTotal, MisRepository.EmergencyTotals emergency) {
    }

    private final MisRepository repository;
    private final AuditService audit;
    private final HospitalTime time;

    public MisService(MisRepository repository, AuditService audit, HospitalTime time) {
        this.repository = repository;
        this.audit = audit;
        this.time = time;
    }

    public OpdReport opd(LocalDate from, LocalDate to) {
        Period period = period("opd", from, to);
        return new OpdReport(period, repository.opdTotals(from, to), repository.opdByDepartment(from, to),
                repository.opdByDay(from, to));
    }

    public IpdReport ipd(LocalDate from, LocalDate to) {
        Period period = period("ipd", from, to);
        Instant start = from.atStartOfDay(time.zone()).toInstant();
        Instant end = min(to.plusDays(1).atStartOfDay(time.zone()).toInstant(), time.now());
        BigDecimal periodHours = BigDecimal.valueOf(Math.max(0, Duration.between(start, end).toMinutes()))
                .divide(BigDecimal.valueOf(60), 4, RoundingMode.HALF_UP);
        Map<String, BigDecimal> occupied = end.isAfter(start) ? repository.bedHours(start, end) : Map.of();
        long beds = 0;
        long occupiedNow = 0;
        BigDecimal allHours = BigDecimal.ZERO;
        List<WardOccupancy> wards = new java.util.ArrayList<>();
        for (MisRepository.WardBeds ward : repository.wardBeds()) {
            BigDecimal hours = occupied.getOrDefault(ward.wardCode(), BigDecimal.ZERO);
            allHours = allHours.add(hours);
            beds += ward.beds();
            occupiedNow += ward.occupied();
            wards.add(new WardOccupancy(ward, percent(hours, periodHours.multiply(BigDecimal.valueOf(ward.beds()))),
                    hours.divide(BigDecimal.valueOf(24), 1, RoundingMode.HALF_UP)));
        }
        MisRepository.AdmissionTotals totals = end.isAfter(start) ? repository.admissionTotals(start, end)
                : new MisRepository.AdmissionTotals(0, 0, 0, 0, null);
        BigDecimal turnover = beds == 0 ? null
                : BigDecimal.valueOf(totals.discharges()).divide(BigDecimal.valueOf(beds), 2, RoundingMode.HALF_UP);
        return new IpdReport(period, beds, occupiedNow, percent(allHours, periodHours.multiply(BigDecimal.valueOf(beds))),
                totals, turnover, wards, repository.admissionFlow(from, to));
    }

    public RevenueReport revenue(LocalDate from, LocalDate to) {
        Period period = period("revenue", from, to);
        List<Amount> byType = repository.collectionsByBillType(from, to);
        List<Amount> byMode = repository.collectionsByMode(from, to);
        BigDecimal collected = sum(byType.stream().map(Amount::collected).toList());
        BigDecimal refunded = sum(byType.stream().map(Amount::refunded).toList());
        BigDecimal payer = sum(byMode.stream().filter(a -> PAYER_MODES.contains(a.key())).map(Amount::collected).toList());
        List<MisRepository.Due> dues = repository.dues();
        return new RevenueReport(period, collected, refunded, collected.subtract(refunded), collected.subtract(payer), payer,
                byType, byMode, repository.collectionsByDay(from, to), dues,
                sum(dues.stream().map(MisRepository.Due::amount).toList()), repository.claims(from, to));
    }

    public EpidemiologyReport epidemiology(LocalDate from, LocalDate to) {
        Period period = period("epidemiology", from, to);
        List<CategoryCount> categories = repository.diagnosisCategories(from, to);
        Map<String, Long> chapters = new LinkedHashMap<>();
        long coded = 0;
        for (CategoryCount c : categories) {
            chapters.merge(Icd10Chapters.of(c.icd10Category()), c.count(), Long::sum);
            coded += c.count();
        }
        Map<String, Long> byChapter = new LinkedHashMap<>();
        chapters.entrySet().stream().sorted(Map.Entry.<String, Long>comparingByValue().reversed())
                .forEach(e -> byChapter.put(e.getKey(), e.getValue()));
        List<Category> top = categories.stream().limit(15)
                .map(c -> new Category(c.icd10Category(), Icd10Chapters.of(c.icd10Category()), c.count(), c.notifiableCondition()))
                .toList();
        List<String> trend = top.stream().limit(5).map(Category::icd10Category).toList();
        List<MisRepository.CriticalLine> critical = repository.criticalResults(from, to);
        return new EpidemiologyReport(period, coded, top, byChapter, repository.weekly(from, to, trend),
                repository.notifiable(from, to), critical, critical.stream().mapToLong(MisRepository.CriticalLine::count).sum(),
                repository.emergency(from, to));
    }

    // ------------------------------------------------------------------ helpers

    private Period period(String report, LocalDate from, LocalDate to) {
        if (to.isBefore(from)) {
            throw ApiException.unprocessable("BAD_PERIOD", "The period ends before it starts");
        }
        long days = Duration.between(from.atStartOfDay(), to.plusDays(1).atStartOfDay()).toDays();
        if (days > MAX_DAYS) {
            throw ApiException.unprocessable("BAD_PERIOD", "Choose a period of up to one year");
        }
        audit.record(Action.READ, "mis_report", report, null, Map.of("from", from.toString(), "to", to.toString()));
        return new Period(from, to, days);
    }

    private static BigDecimal percent(BigDecimal part, BigDecimal whole) {
        if (whole.signum() <= 0) {
            return null;
        }
        return part.multiply(BigDecimal.valueOf(100)).divide(whole, 1, RoundingMode.HALF_UP);
    }

    private static BigDecimal sum(List<BigDecimal> values) {
        return values.stream().reduce(BigDecimal.ZERO, BigDecimal::add);
    }

    private static Instant min(Instant a, Instant b) {
        return a.isBefore(b) ? a : b;
    }
}
