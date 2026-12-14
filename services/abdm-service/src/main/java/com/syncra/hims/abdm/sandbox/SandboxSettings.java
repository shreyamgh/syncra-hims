package com.syncra.hims.abdm.sandbox;

import com.syncra.hims.abdm.abha.AbhaNumbers;
import com.syncra.hims.abdm.config.AbdmProperties;
import com.syncra.hims.abdm.config.AbdmSandboxProperties;
import com.syncra.hims.abdm.config.AbdmSandboxProperties.Item;
import com.syncra.hims.abdm.gateway.AbdmPaths;
import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

/**
 * Applies the sandbox-confirmable details ({@link AbdmSandboxProperties}) where ABDM messages are built,
 * and reports them as the go-live checklist. Path overrides are checked at startup: only outbound
 * paths can be replaced (ABDM calls the inbound ones, whose routes are fixed in {@link AbdmPaths}).
 */
@Component
public class SandboxSettings {

    private static final Pattern PATH = Pattern.compile("^/[A-Za-z0-9/_.\\-]{1,200}$");

    public enum Status { CONFIRMED, TO_CONFIRM, ACTION_NEEDED }

    public record PathEntry(String name, String direction, String path, boolean overridden) {
    }

    public record Check(Item item, String title, String setting, String change, Status status, String note) {
    }

    public record Checklist(boolean enabled, String consentManager, boolean production, List<Check> items,
                            List<PathEntry> paths) {
    }

    private final AbdmSandboxProperties sandbox;
    private final AbdmProperties properties;
    /** Default outbound path to its replacement. */
    private final Map<String, String> overrides;
    private final List<PathEntry> paths;

    public SandboxSettings(AbdmSandboxProperties sandbox, AbdmProperties properties) {
        this.sandbox = sandbox;
        this.properties = properties;
        Map<String, Field> outbound = new TreeMap<>();
        List<PathEntry> all = new ArrayList<>();
        for (Field field : AbdmPaths.class.getDeclaredFields()) {
            int modifiers = field.getModifiers();
            if (!Modifier.isStatic(modifiers) || !Modifier.isPublic(modifiers) || field.getType() != String.class) {
                continue;
            }
            String value = value(field);
            boolean inbound = value.startsWith(AbdmPaths.CALLBACK_ROOT) || value.startsWith(AbdmPaths.HIU_DATA_PUSH_ROOT);
            if (!inbound) {
                outbound.put(normalise(field.getName()), field);
            }
        }
        Map<String, String> replaced = new LinkedHashMap<>();
        sandbox.paths().forEach((name, path) -> {
            Field field = outbound.get(normalise(name));
            if (field == null) {
                throw new IllegalStateException("syncra.abdm.sandbox.paths." + name + ": not an outbound ABDM path; use one of "
                        + outbound.values().stream().map(Field::getName).toList());
            }
            if (path == null || !PATH.matcher(path).matches()) {
                throw new IllegalStateException("syncra.abdm.sandbox.paths." + name + " must be a path starting with /");
            }
            replaced.put(value(field), path);
        });
        this.overrides = Map.copyOf(replaced);
        for (Field field : AbdmPaths.class.getDeclaredFields()) {
            if (!Modifier.isStatic(field.getModifiers()) || field.getType() != String.class
                    || field.getName().equals("CALLBACK_ROOT")) {
                continue;
            }
            String value = value(field);
            boolean inbound = value.startsWith(AbdmPaths.CALLBACK_ROOT) || value.startsWith(AbdmPaths.HIU_DATA_PUSH_ROOT);
            all.add(new PathEntry(field.getName(), inbound ? "INBOUND" : "OUTBOUND", overrides.getOrDefault(value, value),
                    overrides.containsKey(value)));
        }
        this.paths = List.copyOf(all);
    }

    /** The outbound path to call: the configured replacement, or the default. */
    public String path(String defaultPath) {
        return overrides.getOrDefault(defaultPath, defaultPath);
    }

    /** An ABHA number as ABDM expects it in generate-token and link requests. */
    public String abhaNumber(String digits) {
        return sandbox.abhaNumberFormat() == AbdmSandboxProperties.AbhaNumberFormat.HYPHENATED
                ? AbhaNumbers.hyphenated(digits) : digits.replace("-", "");
    }

    /** The {@code checksum} of a record pushed to an HIU. */
    public String checksum(String plainRecord) {
        byte[] bytes = plainRecord.getBytes(StandardCharsets.UTF_8);
        return switch (sandbox.checksumEncoding()) {
            case MD5_HEX -> HexFormat.of().formatHex(digest("MD5", bytes));
            case MD5_BASE64 -> Base64.getEncoder().encodeToString(digest("MD5", bytes));
            case SHA256_HEX -> HexFormat.of().formatHex(digest("SHA-256", bytes));
        };
    }

    /** Whether a checksum received from another HIP matches the record, in any of the encodings seen. */
    public static boolean checksumMatches(String checksum, String plainRecord) {
        byte[] bytes = plainRecord.getBytes(StandardCharsets.UTF_8);
        byte[] md5 = digest("MD5", bytes);
        String trimmed = checksum.trim();
        return trimmed.equalsIgnoreCase(HexFormat.of().formatHex(md5))
                || trimmed.equals(Base64.getEncoder().encodeToString(md5))
                || trimmed.equalsIgnoreCase(HexFormat.of().formatHex(digest("SHA-256", bytes)));
    }

    /** The {@code error} object of an {@code on-*} reply. */
    public Map<String, Object> error(int code, String message) {
        Object value = sandbox.errorFormat() == AbdmSandboxProperties.ErrorFormat.ABDM_STRING ? "ABDM-" + code : code;
        return Map.of("code", value, "message", message);
    }

    public Checklist checklist() {
        boolean production = "abdm".equalsIgnoreCase(properties.cmId());
        String issuer = properties.callbacks().issuer();
        boolean pinned = issuer != null && !issuer.isBlank();
        List<Check> items = List.of(
                check(Item.PATHS, "Gateway and callback paths",
                        overrides.isEmpty() ? "Defaults (" + paths.size() + " paths)" : overrides.size() + " outbound path(s) replaced",
                        "SYNCRA_ABDM_SANDBOX_PATH_OVERRIDES=NAME=/path,… (inbound paths: AbdmPaths)", null),
                check(Item.ABHA_NUMBER_FORMAT, "ABHA number in generate-token and link requests",
                        sandbox.abhaNumberFormat() == AbdmSandboxProperties.AbhaNumberFormat.HYPHENATED
                                ? "Hyphenated (91-1234-5678-9012)" : "Digits only (91123456789012)",
                        "SYNCRA_ABDM_SANDBOX_ABHA_NUMBER_FORMAT=HYPHENATED|DIGITS", null),
                check(Item.CHECKSUM, "Checksum of pushed records", switch (sandbox.checksumEncoding()) {
                    case MD5_HEX -> "MD5, hex, of the plain record";
                    case MD5_BASE64 -> "MD5, Base64, of the plain record";
                    case SHA256_HEX -> "SHA-256, hex, of the plain record";
                }, "SYNCRA_ABDM_SANDBOX_CHECKSUM_ENCODING=MD5_HEX|MD5_BASE64|SHA256_HEX",
                        "Records received are accepted with any of these"),
                check(Item.ERROR_FORMAT, "Error codes in this HIP's replies",
                        sandbox.errorFormat() == AbdmSandboxProperties.ErrorFormat.NUMERIC ? "Numeric (1400)" : "ABDM string (ABDM-1400)",
                        "SYNCRA_ABDM_SANDBOX_ERROR_FORMAT=NUMERIC|ABDM_STRING", null),
                new Check(Item.TOKEN_ISSUER, "Issuer of ABDM's callback tokens", pinned ? issuer : "Not pinned (any issuer)",
                        "SYNCRA_ABDM_TOKEN_ISSUER", !pinned && production ? Status.ACTION_NEEDED
                        : sandbox.confirmed().contains(Item.TOKEN_ISSUER) && pinned ? Status.CONFIRMED : Status.TO_CONFIRM,
                        pinned ? "Tokens from any other issuer are refused" : "Pin it to the issuer seen in the sandbox before production"));
        return new Checklist(properties.enabled(), properties.cmId(), production, items, paths);
    }

    private Check check(Item item, String title, String setting, String change, String note) {
        return new Check(item, title, setting, change,
                sandbox.confirmed().contains(item) ? Status.CONFIRMED : Status.TO_CONFIRM, note);
    }

    private static String normalise(String name) {
        return name.toUpperCase(Locale.ROOT).replaceAll("[^A-Z0-9]", "");
    }

    private static String value(Field field) {
        try {
            return (String) field.get(null);
        } catch (IllegalAccessException e) {
            throw new IllegalStateException(e);
        }
    }

    private static byte[] digest(String algorithm, byte[] bytes) {
        try {
            return MessageDigest.getInstance(algorithm).digest(bytes);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
