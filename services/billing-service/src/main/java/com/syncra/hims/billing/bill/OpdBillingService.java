package com.syncra.hims.billing.bill;

import com.syncra.hims.billing.BillingProperties;
import com.syncra.hims.billing.api.BillView;
import com.syncra.hims.billing.api.Requests.ExtraItem;
import com.syncra.hims.billing.api.Requests.OpdSlipRequest;
import com.syncra.hims.billing.api.Requests.SettlementType;
import com.syncra.hims.billing.payment.PaymentService;
import com.syncra.hims.billing.tariff.Plan;
import com.syncra.hims.billing.tariff.Rate;
import com.syncra.hims.billing.tariff.TariffService;
import com.syncra.hims.common.audit.AuditService;
import com.syncra.hims.common.audit.AuditService.Action;
import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.web.ApiException;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * OPD slips: one bill per token, issued (numbered) immediately at the counter.
 *
 * <ul>
 *   <li>Registration fee only when the patient has no paid registration within the
 *       validity period ({@code syncra.billing.registration-validity-days}).</li>
 *   <li>Consultation by visit type: new / referral, follow-up, or emergency.</li>
 *   <li>Investigation orders already placed for the encounter, plus desk extras.</li>
 * </ul>
 * A visit can only be charged once (unless its slip is cancelled).
 */
@Service
public class OpdBillingService {

    private final CareContext context;
    private final BillRepository bills;
    private final TariffService tariffs;
    private final PaymentService payments;
    private final BillViews views;
    private final BillingSupport support;
    private final BillingProperties properties;
    private final AuditService audit;
    private final HospitalTime time;

    public OpdBillingService(CareContext context, BillRepository bills, TariffService tariffs, PaymentService payments,
                             BillViews views, BillingSupport support, BillingProperties properties, AuditService audit,
                             HospitalTime time) {
        this.context = context;
        this.bills = bills;
        this.tariffs = tariffs;
        this.payments = payments;
        this.views = views;
        this.support = support;
        this.properties = properties;
        this.audit = audit;
        this.time = time;
    }

    /** What a slip would charge, line by line ({@code kind}: REGISTRATION, CONSULTATION, ORDER, EXTRA). */
    public record PreviewLine(String serviceCode, String description, String kind, BigDecimal quantity,
                              BigDecimal unitPrice, BigDecimal discount, BigDecimal gstRate, BigDecimal amount) {
    }

    /** The registration fee: due unless one was paid within the validity period. */
    public record Registration(boolean due, LocalDate lastPaidOn, LocalDate validUntil, int validityDays) {
    }

    public record SlipPreview(UUID visitId, int tokenNumber, LocalDate visitDate, String department, String visitType,
                              String queueStatus, String uhid, String patientName, String tariffPlanCode,
                              String tariffPlanName, Registration registration, List<PreviewLine> lines,
                              BigDecimal total, BigDecimal payable, String alreadyBilled) {
    }

    /** A visit on the counter's list, with the number of the slip that charged it (if any). */
    public record VisitRow(UUID visitId, int tokenNumber, LocalDate visitDate, String department, String visitType,
                           String queueStatus, String uhid, String patientName, String gender, Integer ageYears,
                           UUID billId, String billNumber) {
    }

    private record Planned(Rate rate, String description, LocalDate day, BigDecimal quantity, BigDecimal discount,
                           String sourceType, UUID sourceId, String kind) {
    }

    @Transactional
    public List<VisitRow> visits(LocalDate date, String query) {
        List<VisitRow> rows = context.visitsOn(date == null ? time.today() : date, query).stream()
                .map(v -> new VisitRow(v.visitId(), v.tokenNumber(), v.visitDate(), v.department(), v.visitType(),
                        v.queueStatus(), v.uhid(), v.patientName(), v.gender(), time.ageInYears(v.dateOfBirth()),
                        v.billId(), v.billNumber()))
                .toList();
        audit.record(Action.READ, "opd_visit_list", null, null, Map.of("results", rows.size()));
        return rows;
    }

    /** What issuing the slip would charge now, without issuing it. */
    @Transactional(readOnly = true)
    public SlipPreview preview(UUID visitId, String tariffPlanCode, List<ExtraItem> extras) {
        CareContext.Visit visit = requireVisit(visitId);
        Plan plan = tariffs.requirePlan(tariffPlanCode);
        CareContext.Patient patient = context.patient(visit.patientId()).orElseThrow();
        Registration registration = registration(visit);
        List<PreviewLine> lines = plan(visit, plan, registration, extras, false).stream()
                .map(p -> {
                    BigDecimal gross = p.rate().amount().multiply(p.quantity()).setScale(2, RoundingMode.HALF_UP);
                    BigDecimal taxable = gross.subtract(p.discount());
                    BigDecimal tax = taxable.multiply(p.rate().gstRate()).divide(BigDecimal.valueOf(100), 2, RoundingMode.HALF_UP);
                    return new PreviewLine(p.rate().serviceCode(), p.description(), p.kind(), p.quantity(),
                            p.rate().amount(), p.discount(), p.rate().gstRate(), taxable.add(tax));
                })
                .toList();
        BigDecimal total = lines.stream().map(PreviewLine::amount).reduce(BigDecimal.ZERO, BigDecimal::add);
        return new SlipPreview(visit.visitId(), visit.tokenNumber(), visit.visitDate(), visit.departmentName(),
                visit.visitType(), visit.queueStatus(), patient.uhid(), patient.name(), plan.code(), plan.name(),
                registration, lines, total, total.add(BillingSupport.roundOff(total)),
                bills.billForVisit(visit.visitId()).orElse(null));
    }

    @Transactional
    public BillView issueSlip(OpdSlipRequest request) {
        CareContext.Visit visit = requireVisit(request.visitId());
        bills.billForVisit(visit.visitId()).ifPresent(existing -> {
            throw new ApiException(HttpStatus.CONFLICT, "ALREADY_BILLED",
                    "This OPD visit is already billed on " + existing, Map.of("billNumber", existing));
        });

        Plan plan = tariffs.requirePlan(request.tariffPlanCode());
        boolean emergency = "EMERGENCY".equals(visit.encounterType()) || "EMERGENCY".equals(visit.visitType());
        String actor = support.actor();
        UUID billId = bills.create(emergency ? "EMERGENCY" : "OPD", visit.patientId(), visit.encounterId(), null,
                plan.id(), "DRAFT", actor);
        for (Planned line : plan(visit, plan, registration(visit), request.itemList(), true)) {
            bills.addLine(billId, line.rate(), line.description(), line.day(), line.quantity(), line.discount(),
                    line.discount().signum() > 0 ? support.discountApprover(line.discount()) : null,
                    line.sourceType(), line.sourceId(), actor);
        }

        BillRepository.Header draft = bills.lock(billId).orElseThrow();
        bills.finalizeBill(billId, BillingSupport.roundOff(draft.netAmount()), actor);
        BillRepository.Header issued = bills.find(billId).orElseThrow();

        Map<String, Object> details = new LinkedHashMap<>();
        details.put("number", issued.billNumber());
        details.put("visit", visit.visitId().toString());
        audit.record(Action.CREATE, "bill", billId, visit.patientId(), details);

        if (request.payment() != null) {
            payments.record(issued, SettlementType.SETTLEMENT, request.payment());
        }
        return views.view(billId);
    }

    /**
     * The slip's lines: registration (when due), consultation by visit type, the encounter's
     * investigation orders not yet billed, and the desk's extras. {@code strict} checks extras
     * (and their discounts) as issuing does; a preview lists what it can price.
     */
    private List<Planned> plan(CareContext.Visit visit, Plan plan, Registration registration, List<ExtraItem> extras,
                               boolean strict) {
        boolean emergency = "EMERGENCY".equals(visit.encounterType()) || "EMERGENCY".equals(visit.visitType());
        LocalDate day = visit.visitDate();
        List<Planned> lines = new ArrayList<>();
        if (registration.due()) {
            Rate rate = tariffs.requireRate(plan.id(), "REG-OPD", TariffService.ALL, day);
            lines.add(new Planned(rate, rate.serviceName(), day, BigDecimal.ONE, BigDecimal.ZERO, "OPD_VISIT",
                    visit.visitId(), "REGISTRATION"));
        }
        String consultation = emergency ? "CON-EMR" : "FOLLOW_UP".equals(visit.visitType()) ? "CON-FUP" : "CON-NEW";
        Rate consult = tariffs.requireRate(plan.id(), consultation, TariffService.ALL, day);
        lines.add(new Planned(consult, consult.serviceName() + " — " + visit.departmentName(), day, BigDecimal.ONE,
                BigDecimal.ZERO, "OPD_VISIT", visit.visitId(), "CONSULTATION"));
        for (CareContext.Order order : context.unbilledOrders(visit.encounterId())) {
            LocalDate ordered = time.dateOf(order.orderedAt());
            Rate rate = tariffs.requireRate(plan.id(), order.serviceCode(), TariffService.ALL, ordered);
            lines.add(new Planned(rate, rate.serviceName(), ordered, BigDecimal.ONE, BigDecimal.ZERO, "SERVICE_ORDER",
                    order.orderId(), "ORDER"));
        }
        for (ExtraItem item : extras == null ? List.<ExtraItem>of() : extras) {
            String code = item.serviceCode().trim().toUpperCase();
            if (strict) {
                requireNotAutomatic(tariffs, code);
            }
            Rate rate = tariffs.requireRate(plan.id(), code, TariffService.ALL, day);
            BigDecimal discount = item.discountAmount() == null ? BigDecimal.ZERO : item.discountAmount();
            lines.add(new Planned(rate, rate.serviceName(), day, item.quantity(), discount, null, null, "EXTRA"));
        }
        return lines;
    }

    private Registration registration(CareContext.Visit visit) {
        int validity = properties.registrationValidityDays();
        Optional<LocalDate> last = context.lastRegistrationPaidOn(visit.patientId());
        boolean due = last.map(d -> d.isBefore(visit.visitDate().minusDays(validity))).orElse(true);
        return new Registration(due, last.orElse(null), last.map(d -> d.plusDays(validity)).orElse(null), validity);
    }

    private CareContext.Visit requireVisit(UUID visitId) {
        CareContext.Visit visit = context.visit(visitId).orElseThrow(() -> ApiException.notFound("OPD visit", visitId));
        if ("CANCELLED".equals(visit.queueStatus())) {
            throw ApiException.unprocessable("VISIT_CANCELLED", "Token " + visit.tokenNumber() + " was cancelled");
        }
        return visit;
    }

    /** Admission, bed and nursing charges come from the engine only; 404 for unknown services. */
    static void requireNotAutomatic(TariffService tariffs, String serviceCode) {
        String category = tariffs.category(serviceCode).orElseThrow(() -> ApiException.notFound("Service", serviceCode));
        if (BillRepository.ENGINE_CATEGORIES.contains(category)) {
            throw ApiException.unprocessable("AUTOMATIC_CHARGE",
                    serviceCode + " is calculated automatically from the admission and bed stays");
        }
    }
}
