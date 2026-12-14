package com.syncra.hims.billing.bill;

import com.syncra.hims.billing.api.BillView;
import com.syncra.hims.billing.api.Requests.AddLineRequest;
import com.syncra.hims.billing.bill.BedDayCalculator.Charge;
import com.syncra.hims.billing.packages.PackageRepository;
import com.syncra.hims.billing.payment.PaymentRepository;
import com.syncra.hims.billing.tariff.Rate;
import com.syncra.hims.billing.tariff.TariffService;
import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.web.ApiException;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * The IPD bill: one per admission, kept INTERIM (unnumbered) while the patient is
 * in hospital and issued FINAL at discharge.
 *
 * <p>Admission, bed and nursing charges are owned by the engine and regenerated on
 * every refresh from the admission and its bed stays (midnight census, priced at
 * each bed's ward class). Investigation orders are added once each. Everything
 * else (procedures, consultant visits, consumables) is added by the billing desk
 * and survives refreshes. Finalising sets off the patient's advances.
 */
@Service
public class IpdBillingService {

    private final CareContext context;
    private final BillRepository bills;
    private final PackageRepository packages;
    private final PaymentRepository payments;
    private final TariffService tariffs;
    private final BillViews views;
    private final BillingSupport support;
    private final AuditService audit;
    private final HospitalTime time;

    public IpdBillingService(CareContext context, BillRepository bills, PackageRepository packages,
                             PaymentRepository payments, TariffService tariffs, BillViews views, BillingSupport support,
                             AuditService audit, HospitalTime time) {
        this.context = context;
        this.bills = bills;
        this.packages = packages;
        this.payments = payments;
        this.tariffs = tariffs;
        this.views = views;
        this.support = support;
        this.audit = audit;
        this.time = time;
    }

    @Transactional(readOnly = true)
    public BillView current(UUID admissionId) {
        BillRepository.Header bill = bills.liveIpdBill(admissionId)
                .orElseThrow(() -> ApiException.notFound("IPD bill for admission", admissionId));
        return views.view(bill.id());
    }

    /** Recalculates automatic charges up to now (or the discharge time) and returns the interim bill. */
    @Transactional
    public BillView refresh(UUID admissionId) {
        CareContext.Admission admission = requireAdmission(admissionId);
        BillRepository.Header bill = openBill(admission);
        if ("FINAL".equals(bill.status())) {
            throw ApiException.conflict("BILL_FINAL", "Bill " + bill.billNumber() + " is already final");
        }
        regenerate(bill, admission);
        audit.record(Action.UPDATE, "bill", bill.id(), admission.patientId(), Map.of("action", "refresh"));
        return views.view(bill.id());
    }

    /**
     * Issues the final bill once discharge has been initiated (or the stay has ended):
     * recalculates charges to the discharge time, sets off advances, rounds to the
     * rupee and lets the database assign the serial number.
     */
    @Transactional
    public BillView finalizeBill(UUID admissionId) {
        CareContext.Admission admission = requireAdmission(admissionId);
        if ("ADMITTED".equals(admission.status())) {
            throw ApiException.unprocessable("DISCHARGE_NOT_INITIATED",
                    "Initiate the discharge of " + admission.admissionNumber() + " before finalising its bill");
        }
        BillRepository.Header bill = openBill(admission);
        if ("FINAL".equals(bill.status())) {
            throw ApiException.conflict("BILL_FINAL", "Bill " + bill.billNumber() + " is already final");
        }
        regenerate(bill, admission);
        int advances = payments.allocateAdvances(admissionId, bill.id());
        BillRepository.Header totals = bills.lock(bill.id()).orElseThrow();
        bills.finalizeBill(bill.id(), BillingSupport.roundOff(totals.netAmount()), support.actor());
        BillRepository.Header issued = bills.find(bill.id()).orElseThrow();
        audit.record(Action.UPDATE, "bill", bill.id(), admission.patientId(),
                Map.of("action", "finalise", "number", issued.billNumber(), "advancesSetOff", advances));
        return views.view(bill.id());
    }

    /** Adds a desk-entered service to the open bill, priced at the patient's current ward class. */
    @Transactional
    public BillView addLine(UUID billId, AddLineRequest request) {
        BillRepository.Header bill = requireOpenBill(billId);
        String category = bill.admissionId() == null ? TariffService.ALL
                : context.currentBedCategory(bill.admissionId()).orElse(TariffService.ALL);
        LocalDate day = request.serviceDate() == null ? time.today() : request.serviceDate();
        String code = request.serviceCode().trim().toUpperCase();
        OpdBillingService.requireNotAutomatic(tariffs, code);
        if ("PACKAGE".equals(tariffs.category(code).orElse(""))) {
            throw ApiException.unprocessable("PACKAGE_SERVICE", "Apply a package from the bill's packages, not as a line");
        }
        Rate rate = tariffs.requireRate(bill.tariffPlanId(), code, category, day);
        bills.addLine(billId, rate, rate.serviceName(), day, request.quantity(), request.discountAmount(),
                support.discountApprover(request.discountAmount()), null, null, support.actor());
        cover(billId);
        audit.record(Action.UPDATE, "bill", billId, bill.patientId(), Map.of("action", "add_line", "service", rate.serviceCode()));
        return views.view(billId);
    }

    @Transactional
    public BillView removeLine(UUID billId, UUID lineId) {
        BillRepository.Header bill = requireOpenBill(billId);
        BillRepository.Line line = bills.line(billId, lineId).orElseThrow(() -> ApiException.notFound("Bill line", lineId));
        if (line.engineGenerated()) {
            throw ApiException.unprocessable("AUTOMATIC_CHARGE",
                    "Admission, bed and nursing charges follow the bed stays and cannot be removed by hand");
        }
        if ("PACKAGE".equals(line.sourceType())) {
            return removePackage(billId, line.sourceId());
        }
        bills.deleteLine(billId, lineId);
        cover(billId);
        audit.record(Action.UPDATE, "bill", billId, bill.patientId(), Map.of("action", "remove_line"));
        return views.view(billId);
    }

    /**
     * Applies a fixed-price package from {@code startsOn} (default: the day of admission) for
     * its validity: the package is charged at the bill's tariff and the patient's ward class,
     * and the services it covers in that window are charged at nil.
     */
    @Transactional
    public BillView applyPackage(UUID billId, String packageCode, LocalDate startsOn) {
        BillRepository.Header bill = requireOpenBill(billId);
        if (!"IPD".equals(bill.billType())) {
            throw ApiException.unprocessable("NOT_INPATIENT", "Packages apply to in-patient bills");
        }
        CareContext.Admission admission = requireAdmission(bill.admissionId());
        LocalDate start = startsOn != null ? startsOn : time.dateOf(admission.admittedAt());
        if (start.isBefore(time.dateOf(admission.admittedAt()))) {
            throw ApiException.unprocessable("BEFORE_ADMISSION", "A package starts on or after the day of admission");
        }
        String category = context.currentBedCategory(admission.admissionId()).orElse(TariffService.ALL);
        String code = packageCode.trim().toUpperCase();
        PackageRepository.Package pkg = packages.find(code, bill.tariffPlanId(), category, start)
                .orElseThrow(() -> ApiException.notFound("Package", code));
        if (!pkg.active()) {
            throw ApiException.unprocessable("PACKAGE_INACTIVE", pkg.name() + " is no longer offered");
        }
        if (packages.applied(billId).stream().anyMatch(a -> a.packageId().equals(pkg.id()))) {
            throw ApiException.conflict("PACKAGE_APPLIED", pkg.name() + " is already on this bill");
        }
        Rate rate = tariffs.requireRate(bill.tariffPlanId(), pkg.code(), category, start);
        LocalDate end = start.plusDays(pkg.validityDays() - 1L);
        UUID applied = packages.apply(billId, pkg.id(), start, end, support.actor());
        bills.addLine(billId, rate, pkg.name() + " (" + BillingSupport.dayRange(start, end) + ")", start, BigDecimal.ONE,
                BigDecimal.ZERO, null, "PACKAGE", applied, support.actor());
        regenerate(bill, admission);
        audit.record(Action.UPDATE, "bill", billId, bill.patientId(), Map.of("action", "apply_package", "package", pkg.code()));
        return views.view(billId);
    }

    /** Takes a package off an open bill: its charge goes, and what it covered is charged again. */
    @Transactional
    public BillView removePackage(UUID billId, UUID billPackageId) {
        BillRepository.Header bill = requireOpenBill(billId);
        PackageRepository.Applied applied = packages.applied(billId).stream().filter(a -> a.id().equals(billPackageId))
                .findFirst().orElseThrow(() -> ApiException.notFound("Package on the bill", billPackageId));
        bills.deleteEngineLines(billId);
        bills.uncoverAll(billPackageId);
        bills.deletePackageCharge(billId, billPackageId);
        packages.remove(billPackageId);
        regenerate(bill, requireAdmission(bill.admissionId()));
        audit.record(Action.UPDATE, "bill", billId, bill.patientId(), Map.of("action", "remove_package", "package", applied.code()));
        return views.view(billId);
    }

    /**
     * A discount on one line of an open bill, granted (and recorded) by an administrator. Engine
     * charges are recalculated on every refresh and lines in a package cost nothing, so neither
     * takes a discount. Zero removes the discount.
     */
    @Transactional
    public BillView discountLine(UUID billId, UUID lineId, BigDecimal amount) {
        BillRepository.Header bill = requireOpenBill(billId);
        BillRepository.Line line = bills.line(billId, lineId).orElseThrow(() -> ApiException.notFound("Bill line", lineId));
        if (line.engineGenerated()) {
            throw ApiException.unprocessable("AUTOMATIC_CHARGE",
                    "Admission, bed and nursing charges are recalculated from the stay; discount another line");
        }
        if (line.coveredBy() != null) {
            throw ApiException.unprocessable("IN_PACKAGE", line.description() + " is included in " + line.coveredByName());
        }
        if (amount.compareTo(line.grossAmount()) > 0) {
            throw ApiException.unprocessable("DISCOUNT_TOO_HIGH", "The discount cannot exceed Rs "
                    + line.grossAmount().toPlainString());
        }
        String approver = amount.signum() == 0 ? null : support.discountApprover(amount);
        bills.setDiscount(lineId, amount, approver);
        audit.record(Action.UPDATE, "bill", billId, bill.patientId(),
                Map.of("action", "discount", "service", line.serviceCode(), "approvedBy", String.valueOf(approver)));
        return views.view(billId);
    }

    /** Re-applies package coverage to the desk and order lines (the engine lines carry theirs). */
    private void cover(UUID billId) {
        PackageCoverage coverage = new PackageCoverage(packages.applied(billId));
        for (BillRepository.CoverableLine line : bills.coverableLines(billId)) {
            UUID wanted = coverage.isEmpty() ? null
                    : coverage.take(line.serviceCode(), line.serviceDate(), line.quantity()).orElse(null);
            if (Objects.equals(wanted, line.coveredBy())) {
                continue;
            }
            if (wanted == null) {
                bills.uncover(line.id());
            } else {
                bills.cover(line.id(), wanted);
            }
        }
    }

    /**
     * Rebuilds the engine's lines (admission, bed and nursing days per bed stay, split where a
     * package covers some of the days), adds new investigation orders, and re-applies package
     * coverage to the other lines.
     */
    private void regenerate(BillRepository.Header bill, CareContext.Admission admission) {
        String actor = support.actor();
        Instant end = admission.dischargedAt() != null ? admission.dischargedAt() : time.now();
        bills.deleteEngineLines(bill.id());
        PackageCoverage coverage = new PackageCoverage(packages.applied(bill.id()));

        LocalDate admitted = time.dateOf(admission.admittedAt());
        Rate admissionCharge = tariffs.requireRate(bill.tariffPlanId(), "ADM-CHG", TariffService.ALL, admitted);
        bills.addLine(bill.id(), admissionCharge, admissionCharge.serviceName(), admitted, BigDecimal.ONE,
                BigDecimal.ZERO, null, null, null, actor,
                coverage.take("ADM-CHG", admitted, BigDecimal.ONE).orElse(null));

        for (Charge charge : BedDayCalculator.calculate(context.stays(admission.admissionId()), end, time.zone())) {
            if (charge.days() == 0) {
                continue;
            }
            String ward = BillingSupport.wardClass(charge.bedCategory());
            Rate bed = tariffs.requireRate(bill.tariffPlanId(), "BED-DAY", charge.bedCategory(), charge.firstDay());
            for (PackageCoverage.Run run : coverage.runs("BED-DAY", charge.firstDay(), charge.lastDay())) {
                String period = BillingSupport.dayRange(run.first(), run.last());
                bills.addLine(bill.id(), bed, "Bed charges — " + charge.bedCode() + ", " + ward + " (" + period + ")",
                        run.first(), BigDecimal.valueOf(run.days()), BigDecimal.ZERO, null, "BED_ASSIGNMENT",
                        charge.assignmentId(), actor, run.coveredBy());
            }
            Rate nursing = tariffs.requireRate(bill.tariffPlanId(), "NUR-DAY", charge.bedCategory(), charge.firstDay());
            for (PackageCoverage.Run run : coverage.runs("NUR-DAY", charge.firstDay(), charge.lastDay())) {
                String period = BillingSupport.dayRange(run.first(), run.last());
                bills.addLine(bill.id(), nursing, "Nursing charges — " + ward + " (" + period + ")", run.first(),
                        BigDecimal.valueOf(run.days()), BigDecimal.ZERO, null, "BED_ASSIGNMENT", charge.assignmentId(),
                        actor, run.coveredBy());
            }
        }

        String category = context.currentBedCategory(admission.admissionId()).orElse(TariffService.ALL);
        for (CareContext.Order order : context.unbilledOrders(admission.encounterId())) {
            LocalDate day = time.dateOf(order.orderedAt());
            Rate rate = tariffs.requireRate(bill.tariffPlanId(), order.serviceCode(), category, day);
            bills.addLine(bill.id(), rate, rate.serviceName(), day, BigDecimal.ONE, BigDecimal.ZERO, null,
                    "SERVICE_ORDER", order.orderId(), actor);
        }

        // Theatre: OT time (wheels in to wheels out, each started hour), the anaesthesia given, and
        // the consumables logged during surgery.
        for (CareContext.Surgery surgery : context.unbilledSurgeries(admission.admissionId())) {
            LocalDate day = time.dateOf(surgery.wheelsIn());
            long minutes = java.time.Duration.between(surgery.wheelsIn(), surgery.wheelsOut()).toMinutes();
            BigDecimal hours = BigDecimal.valueOf(Math.max(1, (minutes + 59) / 60));
            Rate theatre = tariffs.requireRate(bill.tariffPlanId(), "OT-HR", category, day);
            bills.addLine(bill.id(), theatre, BillingSupport.trim200("OT charges — " + surgery.theatre() + ", "
                    + surgery.procedure() + " (" + surgery.bookingNumber() + ")"), day, hours, BigDecimal.ZERO, null,
                    "OT_BOOKING", surgery.bookingId(), actor);
            String code = anaesthesiaCode(surgery.technique(), surgery.anaesthetist());
            if (code != null) {
                Rate anaesthesia = tariffs.requireRate(bill.tariffPlanId(), code, category, day);
                bills.addLine(bill.id(), anaesthesia, BillingSupport.trim200(anaesthesia.serviceName() + " ("
                        + surgery.bookingNumber() + ")"), day, BigDecimal.ONE, BigDecimal.ZERO, null, "OT_BOOKING",
                        surgery.bookingId(), actor);
            }
        }
        for (CareContext.Consumable used : context.unbilledConsumables(admission.admissionId())) {
            LocalDate day = time.dateOf(used.loggedAt());
            Rate rate = tariffs.requireRate(bill.tariffPlanId(), used.serviceCode(), category, day);
            bills.addLine(bill.id(), rate, BillingSupport.trim200(rate.serviceName() + " (" + used.bookingNumber() + ")"), day,
                    used.quantity(), BigDecimal.ZERO, null, "OT_CONSUMABLE", used.id(), actor);
        }

        // Medicines the pharmacy dispensed against this admission, at MRP (GST included), as on
        // a pharmacy invoice.
        java.util.List<CareContext.Medicine> medicines = context.unbilledMedicines(admission.admissionId());
        if (!medicines.isEmpty()) {
            UUID medicinesService = context.activeService("PHM-DRUG")
                    .orElseThrow(() -> ApiException.unprocessable("NO_PHARMACY_SERVICE", "The medicines service PHM-DRUG is missing"));
            for (CareContext.Medicine m : medicines) {
                BigDecimal taxable = PharmacyBillingService.taxableUnitPrice(m.mrp(), m.gstRate());
                Rate rate = new Rate(medicinesService, "PHM-DRUG", "Medicines", "PHARMACY", m.hsn(), "PER_UNIT", null,
                        taxable, m.gstRate());
                String description = m.brandName() + (m.strength() == null ? "" : " " + m.strength()) + " · batch "
                        + m.batchNumber() + " · exp " + java.time.format.DateTimeFormatter.ofPattern("MM/yyyy").format(m.expiryDate());
                bills.addLine(bill.id(), rate, BillingSupport.trim200(description), time.dateOf(m.dispensedAt()), m.quantity(),
                        BigDecimal.ZERO, null, "DISPENSE_LINE", m.lineId(), actor);
            }
        }
        cover(bill.id());
    }

    /** GA, regional (spinal, epidural, block) or local/sedation; local anaesthesia by the surgeon alone is not charged. */
    static String anaesthesiaCode(String technique, boolean anaesthetist) {
        if (technique == null) {
            return null;
        }
        return switch (technique) {
            case "GA" -> "ANS-GA";
            case "SPINAL", "EPIDURAL", "REGIONAL" -> "ANS-RA";
            case "LOCAL", "SEDATION" -> anaesthetist ? "ANS-LA" : null;
            default -> null;
        };
    }

    private BillRepository.Header openBill(CareContext.Admission admission) {
        return bills.lockLiveIpdBill(admission.admissionId()).orElseGet(() -> {
            UUID id = bills.create("IPD", admission.patientId(), admission.encounterId(), admission.admissionId(),
                    admission.tariffPlanId(), "INTERIM", support.actor());
            return bills.lock(id).orElseThrow();
        });
    }

    private BillRepository.Header requireOpenBill(UUID billId) {
        BillRepository.Header bill = bills.lock(billId).orElseThrow(() -> ApiException.notFound("Bill", billId));
        if (!"DRAFT".equals(bill.status()) && !"INTERIM".equals(bill.status())) {
            throw ApiException.conflict("BILL_CLOSED", "Bill " + bill.billNumber() + " is " + bill.status().toLowerCase()
                    + "; its lines can no longer change");
        }
        return bill;
    }

    private CareContext.Admission requireAdmission(UUID admissionId) {
        CareContext.Admission admission = context.admission(admissionId)
                .orElseThrow(() -> ApiException.notFound("Admission", admissionId));
        if ("CANCELLED".equals(admission.status())) {
            throw ApiException.unprocessable("ADMISSION_CANCELLED", "Admission " + admission.admissionNumber()
                    + " was cancelled and is not billable");
        }
        return admission;
    }
}
