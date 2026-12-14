package com.syncra.hims.patient.mis;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/**
 * Read-only aggregates over the {@code mis} views. Every query returns counts, durations and
 * amounts grouped by date, department, ward, payer or code: never a patient row.
 */
@Repository
public class MisRepository {

    public record DepartmentLoad(String departmentCode, String department, long visits, long newVisits, long followUps,
                                 long completed, long noShows, BigDecimal medianWaitMinutes, BigDecimal p90WaitMinutes,
                                 BigDecimal avgConsultationMinutes) {
    }

    public record DayCount(LocalDate day, long count) {
    }

    public record WardBeds(String wardCode, String ward, long beds, long occupied, long available, long cleaning,
                           long unavailable) {
    }

    public record AdmissionTotals(long admissions, long discharges, long deaths, long lama, BigDecimal alosDays) {
    }

    public record DayFlow(LocalDate day, long admissions, long discharges) {
    }

    public record Amount(String key, BigDecimal collected, BigDecimal refunded) {
    }

    public record DayAmount(LocalDate day, String billType, BigDecimal amount) {
    }

    public record Due(String billType, long bills, BigDecimal amount) {
    }

    public record ClaimLine(String payer, String payerType, String status, long claims, BigDecimal claimed,
                            BigDecimal approved, BigDecimal settled) {
    }

    public record CategoryCount(String icd10Category, long count, String notifiableCondition) {
    }

    public record WeekCount(LocalDate weekStart, String icd10Category, long count) {
    }

    public record Notifiable(String condition, long count, LocalDate firstSeen, LocalDate lastSeen) {
    }

    public record CriticalLine(String serviceCode, String test, long count, BigDecimal medianMinutesToCall) {
    }

    public record EmergencyTotals(long visits, long red, long yellow, long green, long untriaged, long admitted,
                                  long mlc) {
    }

    private final JdbcClient jdbc;

    public MisRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    // ------------------------------------------------------------------ OPD

    public List<DepartmentLoad> opdByDepartment(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT department_code, department_name, count(*) AS visits,
                       count(*) FILTER (WHERE visit_type = 'NEW') AS new_visits,
                       count(*) FILTER (WHERE visit_type = 'FOLLOW_UP') AS follow_ups,
                       count(*) FILTER (WHERE queue_status = 'COMPLETED') AS completed,
                       count(*) FILTER (WHERE queue_status = 'NO_SHOW') AS no_shows,
                       percentile_cont(0.5) WITHIN GROUP (ORDER BY wait_minutes) AS median_wait,
                       percentile_cont(0.9) WITHIN GROUP (ORDER BY wait_minutes) AS p90_wait,
                       avg(consultation_minutes) AS avg_consultation
                FROM mis.v_opd_visit
                WHERE visit_date BETWEEN :from AND :to AND queue_status <> 'CANCELLED'
                GROUP BY department_code, department_name
                ORDER BY visits DESC, department_name
                """).param("from", from).param("to", to).query((rs, n) -> new DepartmentLoad(rs.getString("department_code"),
                        rs.getString("department_name"), rs.getLong("visits"), rs.getLong("new_visits"), rs.getLong("follow_ups"),
                        rs.getLong("completed"), rs.getLong("no_shows"), minutes(rs, "median_wait"), minutes(rs, "p90_wait"),
                        minutes(rs, "avg_consultation"))).list();
    }

    public DepartmentLoad opdTotals(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT count(*) AS visits,
                       count(*) FILTER (WHERE visit_type = 'NEW') AS new_visits,
                       count(*) FILTER (WHERE visit_type = 'FOLLOW_UP') AS follow_ups,
                       count(*) FILTER (WHERE queue_status = 'COMPLETED') AS completed,
                       count(*) FILTER (WHERE queue_status = 'NO_SHOW') AS no_shows,
                       percentile_cont(0.5) WITHIN GROUP (ORDER BY wait_minutes) AS median_wait,
                       percentile_cont(0.9) WITHIN GROUP (ORDER BY wait_minutes) AS p90_wait,
                       avg(consultation_minutes) AS avg_consultation
                FROM mis.v_opd_visit
                WHERE visit_date BETWEEN :from AND :to AND queue_status <> 'CANCELLED'
                """).param("from", from).param("to", to).query((rs, n) -> new DepartmentLoad(null, "All departments",
                        rs.getLong("visits"), rs.getLong("new_visits"), rs.getLong("follow_ups"), rs.getLong("completed"),
                        rs.getLong("no_shows"), minutes(rs, "median_wait"), minutes(rs, "p90_wait"),
                        minutes(rs, "avg_consultation"))).single();
    }

    public List<DayCount> opdByDay(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT visit_date, count(*) AS visits FROM mis.v_opd_visit
                WHERE visit_date BETWEEN :from AND :to AND queue_status <> 'CANCELLED'
                GROUP BY visit_date ORDER BY visit_date
                """).param("from", from).param("to", to)
                .query((rs, n) -> new DayCount(rs.getDate("visit_date").toLocalDate(), rs.getLong("visits"))).list();
    }

    // ------------------------------------------------------------------ IPD

    public List<WardBeds> wardBeds() {
        return jdbc.sql("SELECT * FROM mis.v_ward_beds ORDER BY ward_code").query((rs, n) -> new WardBeds(rs.getString("ward_code"),
                rs.getString("ward_name"), rs.getLong("beds"), rs.getLong("occupied"), rs.getLong("available"),
                rs.getLong("cleaning"), rs.getLong("unavailable"))).list();
    }

    /** Occupied bed-hours per ward within [start, end). */
    public Map<String, BigDecimal> bedHours(Instant start, Instant end) {
        return jdbc.sql("""
                SELECT ward_code,
                       sum(extract(epoch FROM (least(COALESCE(released_at, now()), :end) - greatest(assigned_at, :start)))) / 3600
                           AS bed_hours
                FROM mis.v_bed_stay
                WHERE assigned_at < :end AND COALESCE(released_at, now()) > :start
                GROUP BY ward_code
                """).param("start", utc(start)).param("end", utc(end))
                .query((ResultSet rs) -> {
                    Map<String, BigDecimal> hours = new java.util.HashMap<>();
                    while (rs.next()) {
                        hours.put(rs.getString("ward_code"), rs.getBigDecimal("bed_hours"));
                    }
                    return hours;
                });
    }

    public AdmissionTotals admissionTotals(Instant start, Instant end) {
        return jdbc.sql("""
                SELECT count(*) FILTER (WHERE admitted_at >= :start AND admitted_at < :end) AS admissions,
                       count(*) FILTER (WHERE discharged_at >= :start AND discharged_at < :end) AS discharges,
                       count(*) FILTER (WHERE discharged_at >= :start AND discharged_at < :end AND status = 'EXPIRED') AS deaths,
                       count(*) FILTER (WHERE discharged_at >= :start AND discharged_at < :end AND status = 'LAMA') AS lama,
                       avg(extract(epoch FROM (discharged_at - admitted_at)) / 86400)
                           FILTER (WHERE discharged_at >= :start AND discharged_at < :end) AS alos
                FROM mis.v_admission
                WHERE admitted_at < :end AND (discharged_at IS NULL OR discharged_at >= :start)
                """).param("start", utc(start)).param("end", utc(end)).query((rs, n) -> new AdmissionTotals(
                        rs.getLong("admissions"), rs.getLong("discharges"), rs.getLong("deaths"), rs.getLong("lama"),
                        scale(rs.getBigDecimal("alos"), 1))).single();
    }

    public List<DayFlow> admissionFlow(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT d::date AS day,
                       (SELECT count(*) FROM mis.v_admission a WHERE (a.admitted_at AT TIME ZONE 'Asia/Kolkata')::date = d::date) AS admissions,
                       (SELECT count(*) FROM mis.v_admission a WHERE (a.discharged_at AT TIME ZONE 'Asia/Kolkata')::date = d::date) AS discharges
                FROM generate_series(CAST(:from AS date), CAST(:to AS date), interval '1 day') AS d
                ORDER BY d
                """).param("from", from).param("to", to).query((rs, n) -> new DayFlow(rs.getDate("day").toLocalDate(),
                        rs.getLong("admissions"), rs.getLong("discharges"))).list();
    }

    // ------------------------------------------------------------------ revenue

    public List<Amount> collectionsByBillType(LocalDate from, LocalDate to) {
        return amounts("COALESCE(bill_type, 'OTHER')", from, to);
    }

    public List<Amount> collectionsByMode(LocalDate from, LocalDate to) {
        return amounts("payment_mode", from, to);
    }

    private List<Amount> amounts(String key, LocalDate from, LocalDate to) {
        return jdbc.sql("SELECT " + key + " AS k, "
                        + "COALESCE(sum(amount) FILTER (WHERE payment_type <> 'REFUND'), 0) AS collected, "
                        + "COALESCE(sum(amount) FILTER (WHERE payment_type = 'REFUND'), 0) AS refunded "
                        + "FROM mis.v_collection WHERE day BETWEEN :from AND :to GROUP BY 1 ORDER BY collected DESC")
                .param("from", from).param("to", to).query((rs, n) -> new Amount(rs.getString("k"), rs.getBigDecimal("collected"),
                        rs.getBigDecimal("refunded"))).list();
    }

    public List<DayAmount> collectionsByDay(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT day, COALESCE(bill_type, 'OTHER') AS bill_type,
                       sum(CASE WHEN payment_type = 'REFUND' THEN -amount ELSE amount END) AS net
                FROM mis.v_collection WHERE day BETWEEN :from AND :to
                GROUP BY day, 2 ORDER BY day, 2
                """).param("from", from).param("to", to).query((rs, n) -> new DayAmount(rs.getDate("day").toLocalDate(),
                        rs.getString("bill_type"), rs.getBigDecimal("net"))).list();
    }

    public List<Due> dues() {
        return jdbc.sql("""
                SELECT bill_type, count(*) AS bills, sum(balance_due) AS amount FROM mis.v_due GROUP BY bill_type ORDER BY amount DESC
                """).query((rs, n) -> new Due(rs.getString("bill_type"), rs.getLong("bills"), rs.getBigDecimal("amount"))).list();
    }

    public List<ClaimLine> claims(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT payer_name, payer_type, status, count(*) AS claims, COALESCE(sum(claimed_amount), 0) AS claimed,
                       COALESCE(sum(approved_amount), 0) AS approved, COALESCE(sum(settled_amount), 0) AS settled
                FROM mis.v_claim WHERE opened_on BETWEEN :from AND :to
                GROUP BY payer_name, payer_type, status ORDER BY payer_name, status
                """).param("from", from).param("to", to).query((rs, n) -> new ClaimLine(rs.getString("payer_name"),
                        rs.getString("payer_type"), rs.getString("status"), rs.getLong("claims"), rs.getBigDecimal("claimed"),
                        rs.getBigDecimal("approved"), rs.getBigDecimal("settled"))).list();
    }

    // ------------------------------------------------------------------ epidemiology

    public List<CategoryCount> diagnosisCategories(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT icd10_category, count(*) AS n, max(notifiable_condition) AS notifiable
                FROM mis.v_diagnosis WHERE day BETWEEN :from AND :to
                GROUP BY icd10_category ORDER BY n DESC, icd10_category
                """).param("from", from).param("to", to).query((rs, n) -> new CategoryCount(rs.getString("icd10_category"),
                        rs.getLong("n"), rs.getString("notifiable"))).list();
    }

    public List<WeekCount> weekly(LocalDate from, LocalDate to, List<String> categories) {
        if (categories.isEmpty()) {
            return List.of();
        }
        return jdbc.sql("""
                SELECT date_trunc('week', day)::date AS week, icd10_category, count(*) AS n
                FROM mis.v_diagnosis WHERE day BETWEEN :from AND :to AND icd10_category IN (:categories)
                GROUP BY 1, 2 ORDER BY 1, 2
                """).param("from", from).param("to", to).param("categories", categories)
                .query((rs, n) -> new WeekCount(rs.getDate("week").toLocalDate(), rs.getString("icd10_category"), rs.getLong("n")))
                .list();
    }

    public List<Notifiable> notifiable(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT notifiable_condition, count(*) AS n, min(day) AS first_seen, max(day) AS last_seen
                FROM mis.v_diagnosis WHERE day BETWEEN :from AND :to AND notifiable_condition IS NOT NULL
                GROUP BY notifiable_condition ORDER BY n DESC
                """).param("from", from).param("to", to).query((rs, n) -> new Notifiable(rs.getString("notifiable_condition"),
                        rs.getLong("n"), rs.getDate("first_seen").toLocalDate(), rs.getDate("last_seen").toLocalDate())).list();
    }

    public List<CriticalLine> criticalResults(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT service_code, service_name, count(*) AS n,
                       percentile_cont(0.5) WITHIN GROUP (ORDER BY minutes_to_call) AS median_call
                FROM mis.v_critical_result WHERE day BETWEEN :from AND :to
                GROUP BY service_code, service_name ORDER BY n DESC
                """).param("from", from).param("to", to).query((rs, n) -> new CriticalLine(rs.getString("service_code"),
                        rs.getString("service_name"), rs.getLong("n"), minutes(rs, "median_call"))).list();
    }

    public EmergencyTotals emergency(LocalDate from, LocalDate to) {
        return jdbc.sql("""
                SELECT count(*) AS visits, count(*) FILTER (WHERE triage_category = 'RED') AS red,
                       count(*) FILTER (WHERE triage_category = 'YELLOW') AS yellow,
                       count(*) FILTER (WHERE triage_category = 'GREEN') AS green,
                       count(*) FILTER (WHERE triage_category IS NULL) AS untriaged,
                       count(*) FILTER (WHERE disposition IN ('ADMITTED', 'SENT_TO_OT')) AS admitted,
                       count(*) FILTER (WHERE is_mlc) AS mlc
                FROM mis.v_emergency_visit WHERE day BETWEEN :from AND :to
                """).param("from", from).param("to", to).query((rs, n) -> new EmergencyTotals(rs.getLong("visits"),
                        rs.getLong("red"), rs.getLong("yellow"), rs.getLong("green"), rs.getLong("untriaged"),
                        rs.getLong("admitted"), rs.getLong("mlc"))).single();
    }

    // ------------------------------------------------------------------ helpers

    private static BigDecimal minutes(ResultSet rs, String column) throws SQLException {
        return scale(rs.getBigDecimal(column), 0);
    }

    private static BigDecimal scale(BigDecimal value, int places) {
        return value == null ? null : value.setScale(places, RoundingMode.HALF_UP);
    }

    private static OffsetDateTime utc(Instant instant) {
        return instant.atOffset(ZoneOffset.UTC);
    }
}
