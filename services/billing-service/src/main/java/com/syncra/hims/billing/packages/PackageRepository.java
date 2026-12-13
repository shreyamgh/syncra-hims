package com.syncra.hims.billing.packages;

import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/**
 * Fixed-price packages: the PACKAGE service, its terms ({@code billing.package}) and the
 * services it covers ({@code billing.package_service}); and packages applied to bills.
 */
@Repository
public class PackageRepository {

    /** A covered service; {@code maxQuantity} null means every unit while the package is valid. */
    public record Inclusion(String serviceCode, String serviceName, String category, BigDecimal maxQuantity) {
    }

    /** A package with its price under one plan and ward class (null when it has none there). */
    public record Package(UUID id, String code, String name, String department, boolean active, int validityDays,
                          String inclusions, String exclusions, BigDecimal price, BigDecimal gstRate,
                          List<Inclusion> services) {
    }

    /** A package applied to a bill. */
    public record Applied(UUID id, UUID packageId, String code, String name, LocalDate startsOn, LocalDate endsOn,
                          List<Inclusion> services) {

        public Optional<Inclusion> inclusion(String serviceCode) {
            return services.stream().filter(s -> s.serviceCode().equals(serviceCode)).findFirst();
        }

        public boolean validOn(LocalDate day) {
            return !day.isBefore(startsOn) && !day.isAfter(endsOn);
        }
    }

    private final JdbcClient jdbc;

    public PackageRepository(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    public List<Package> catalogue(UUID planId, String bedCategory, LocalDate on, boolean includeInactive) {
        Map<UUID, List<Inclusion>> services = inclusions(null);
        return jdbc.sql("""
                SELECT s.id, s.code, s.name, d.name AS department, s.is_active, p.validity_days, p.inclusions,
                       p.exclusions, r.amount, r.gst_rate
                FROM billing.package AS p
                JOIN billing.service AS s ON s.id = p.service_id
                LEFT JOIN core.department AS d ON d.id = s.department_id
                LEFT JOIN LATERAL billing.resolve_rate(:plan, s.id, :category, :on) AS r ON true
                WHERE s.is_active OR :inactive
                ORDER BY s.name
                """)
                .param("plan", planId).param("category", bedCategory).param("on", on).param("inactive", includeInactive)
                .query((rs, n) -> pkg(rs, services))
                .list();
    }

    public Optional<Package> find(String code, UUID planId, String bedCategory, LocalDate on) {
        return jdbc.sql("""
                SELECT s.id, s.code, s.name, d.name AS department, s.is_active, p.validity_days, p.inclusions,
                       p.exclusions, r.amount, r.gst_rate
                FROM billing.package AS p
                JOIN billing.service AS s ON s.id = p.service_id
                LEFT JOIN core.department AS d ON d.id = s.department_id
                LEFT JOIN LATERAL billing.resolve_rate(:plan, s.id, :category, :on) AS r ON true
                WHERE s.code = :code
                """)
                .param("plan", planId).param("category", bedCategory).param("on", on).param("code", code)
                .query((rs, n) -> pkg(rs, null))
                .optional()
                .map(p -> new Package(p.id(), p.code(), p.name(), p.department(), p.active(), p.validityDays(),
                        p.inclusions(), p.exclusions(), p.price(), p.gstRate(), inclusions(p.id()).getOrDefault(p.id(), List.of())));
    }

    // ------------------------------------------------------------------ catalogue changes

    public UUID createService(String code, String name, UUID departmentId, String by) {
        return jdbc.sql("""
                INSERT INTO billing.service (code, name, category, department_id, sac_code, charge_unit)
                VALUES (:code, :name, 'PACKAGE', :dept, '999311', 'PER_UNIT') RETURNING id
                """).param("code", code).param("name", name).param("dept", departmentId).query(UUID.class).single();
    }

    public void insertPackage(UUID serviceId, int validityDays, String inclusions, String exclusions, String by) {
        jdbc.sql("""
                INSERT INTO billing.package (service_id, validity_days, inclusions, exclusions, created_by)
                VALUES (:id, :days, :inclusions, :exclusions, :by)
                """).param("id", serviceId).param("days", validityDays).param("inclusions", inclusions)
                .param("exclusions", exclusions).param("by", by).update();
    }

    public void updatePackage(UUID serviceId, String name, boolean active, int validityDays, String inclusions,
                              String exclusions, String by) {
        jdbc.sql("UPDATE billing.service SET name = :name, is_active = :active WHERE id = :id")
                .param("name", name).param("active", active).param("id", serviceId).update();
        jdbc.sql("""
                UPDATE billing.package SET validity_days = :days, inclusions = :inclusions, exclusions = :exclusions,
                       updated_by = :by
                WHERE service_id = :id
                """).param("days", validityDays).param("inclusions", inclusions).param("exclusions", exclusions)
                .param("by", by).param("id", serviceId).update();
    }

    public void replaceInclusions(UUID packageId, Map<UUID, BigDecimal> services) {
        jdbc.sql("DELETE FROM billing.package_service WHERE package_id = :id").param("id", packageId).update();
        services.forEach((serviceId, max) -> jdbc.sql("""
                INSERT INTO billing.package_service (package_id, service_id, max_quantity) VALUES (:p, :s, :max)
                """).param("p", packageId).param("s", serviceId).param("max", max).update());
    }

    public Optional<UUID> serviceId(String code) {
        return jdbc.sql("SELECT id FROM billing.service WHERE code = :code").param("code", code).query(UUID.class).optional();
    }

    public Optional<UUID> departmentId(String code) {
        return jdbc.sql("SELECT id FROM core.department WHERE code = :code").param("code", code).query(UUID.class).optional();
    }

    /** The open-ended rate of the package under a plan and ward class, if any: (id, valid_from). */
    public Optional<Map.Entry<UUID, LocalDate>> openRate(UUID serviceId, UUID planId, String bedCategory) {
        return jdbc.sql("""
                SELECT id, valid_from FROM billing.tariff_rate
                WHERE service_id = :s AND tariff_plan_id = :p AND bed_category = :c AND valid_to IS NULL
                """).param("s", serviceId).param("p", planId).param("c", bedCategory)
                .query((rs, n) -> Map.entry(rs.getObject("id", UUID.class), rs.getObject("valid_from", LocalDate.class)))
                .optional();
    }

    public void closeRate(UUID rateId, LocalDate validTo) {
        jdbc.sql("UPDATE billing.tariff_rate SET valid_to = :to WHERE id = :id").param("to", validTo).param("id", rateId).update();
    }

    public void insertRate(UUID serviceId, UUID planId, String bedCategory, BigDecimal amount, LocalDate validFrom, String by) {
        jdbc.sql("""
                INSERT INTO billing.tariff_rate (tariff_plan_id, service_id, bed_category, amount, valid_from, created_by)
                VALUES (:p, :s, :c, :amount, :from, :by)
                """).param("p", planId).param("s", serviceId).param("c", bedCategory).param("amount", amount)
                .param("from", validFrom).param("by", by).update();
    }

    // ------------------------------------------------------------------ applied to bills

    public List<Applied> applied(UUID billId) {
        Map<UUID, List<Inclusion>> services = inclusions(null);
        return jdbc.sql("""
                SELECT bp.id, bp.package_id, s.code, s.name, bp.starts_on, bp.ends_on
                FROM billing.bill_package AS bp JOIN billing.service AS s ON s.id = bp.package_id
                WHERE bp.bill_id = :bill ORDER BY bp.applied_at
                """)
                .param("bill", billId)
                .query((rs, n) -> new Applied(rs.getObject("id", UUID.class), rs.getObject("package_id", UUID.class),
                        rs.getString("code"), rs.getString("name"), rs.getObject("starts_on", LocalDate.class),
                        rs.getObject("ends_on", LocalDate.class),
                        services.getOrDefault(rs.getObject("package_id", UUID.class), List.of())))
                .list();
    }

    public UUID apply(UUID billId, UUID packageId, LocalDate startsOn, LocalDate endsOn, String by) {
        return jdbc.sql("""
                INSERT INTO billing.bill_package (bill_id, package_id, starts_on, ends_on, applied_by)
                VALUES (:bill, :package, :from, :to, :by) RETURNING id
                """).param("bill", billId).param("package", packageId).param("from", startsOn).param("to", endsOn)
                .param("by", by).query(UUID.class).single();
    }

    public void remove(UUID billPackageId) {
        jdbc.sql("DELETE FROM billing.bill_package WHERE id = :id").param("id", billPackageId).update();
    }

    private Map<UUID, List<Inclusion>> inclusions(UUID packageId) {
        Map<UUID, List<Inclusion>> byPackage = new LinkedHashMap<>();
        jdbc.sql("""
                SELECT ps.package_id, s.code, s.name, s.category, ps.max_quantity
                FROM billing.package_service AS ps JOIN billing.service AS s ON s.id = ps.service_id
                WHERE CAST(:package AS uuid) IS NULL OR ps.package_id = CAST(:package AS uuid)
                ORDER BY CASE s.category WHEN 'ADMISSION' THEN 0 WHEN 'BED' THEN 1 WHEN 'NURSING' THEN 2 ELSE 3 END, s.name
                """)
                .param("package", packageId == null ? null : packageId.toString())
                .query((rs, n) -> {
                    byPackage.computeIfAbsent(rs.getObject("package_id", UUID.class), k -> new ArrayList<>())
                            .add(new Inclusion(rs.getString("code"), rs.getString("name"), rs.getString("category"),
                                    rs.getBigDecimal("max_quantity")));
                    return null;
                })
                .list();
        return byPackage;
    }

    private static Package pkg(ResultSet rs, Map<UUID, List<Inclusion>> services) throws SQLException {
        UUID id = rs.getObject("id", UUID.class);
        return new Package(id, rs.getString("code"), rs.getString("name"), rs.getString("department"),
                rs.getBoolean("is_active"), rs.getInt("validity_days"), rs.getString("inclusions"),
                rs.getString("exclusions"), rs.getBigDecimal("amount"), rs.getBigDecimal("gst_rate"),
                services == null ? List.of() : services.getOrDefault(id, List.of()));
    }
}
