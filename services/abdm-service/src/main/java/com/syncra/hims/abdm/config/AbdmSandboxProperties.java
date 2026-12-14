package com.syncra.hims.abdm.config;

import java.util.Map;
import java.util.Set;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * Details of ABDM's V3 messages that came from community guides where the official pages could not be
 * read, so they are confirmed in the first sandbox run ({@code syncra.abdm.sandbox.*}). Each is a setting:
 * what the run shows is applied in {@code .env}, without a code change. {@code confirmed} records the items
 * checked in the sandbox; the Administration desk lists the rest as still to confirm.
 *
 * @param paths            outbound ABDM paths to replace, by their {@code AbdmPaths} name
 * @param pathOverrides    the same as one list, as {@code .env} gives it:
 *                         {@code SYNCRA_ABDM_SANDBOX_PATH_OVERRIDES=HIU_CONSENT_FETCH=/consent/v3/fetch,SESSIONS=/gateway/v3/sessions}
 * @param abhaNumberFormat how ABHA numbers are written in {@code generate-token} and link requests
 * @param checksumEncoding the {@code checksum} sent with each pushed record (computed over the plain record)
 * @param errorFormat      how this HIP writes {@code error.code} in its {@code on-*} replies
 * @param confirmed        items checked in the sandbox
 */
@ConfigurationProperties(prefix = "syncra.abdm.sandbox")
public record AbdmSandboxProperties(
        Map<String, String> paths,
        @DefaultValue("HYPHENATED") AbhaNumberFormat abhaNumberFormat,
        @DefaultValue("MD5_HEX") ChecksumEncoding checksumEncoding,
        @DefaultValue("NUMERIC") ErrorFormat errorFormat,
        Set<Item> confirmed,
        String pathOverrides) {

    /** {@code 91-1234-5678-9012} or {@code 91123456789012}. */
    public enum AbhaNumberFormat { HYPHENATED, DIGITS }

    /** Hex or Base64 MD5, or hex SHA-256, of the plain (unencrypted) record. */
    public enum ChecksumEncoding { MD5_HEX, MD5_BASE64, SHA256_HEX }

    /** {@code {"code": 1400}} or {@code {"code": "ABDM-1400"}}. */
    public enum ErrorFormat { NUMERIC, ABDM_STRING }

    /** The checklist: one entry per detail to confirm. */
    public enum Item { PATHS, ABHA_NUMBER_FORMAT, CHECKSUM, ERROR_FORMAT, TOKEN_ISSUER }

    public AbdmSandboxProperties {
        java.util.Map<String, String> all = new java.util.LinkedHashMap<>(paths == null ? Map.of() : paths);
        if (pathOverrides != null && !pathOverrides.isBlank()) {
            for (String pair : pathOverrides.split(",")) {
                int eq = pair.indexOf('=');
                if (eq <= 0) {
                    throw new IllegalStateException("syncra.abdm.sandbox.path-overrides: expected NAME=/path, got " + pair.trim());
                }
                all.put(pair.substring(0, eq).trim(), pair.substring(eq + 1).trim());
            }
        }
        paths = Map.copyOf(all);
        abhaNumberFormat = abhaNumberFormat == null ? AbhaNumberFormat.HYPHENATED : abhaNumberFormat;
        checksumEncoding = checksumEncoding == null ? ChecksumEncoding.MD5_HEX : checksumEncoding;
        errorFormat = errorFormat == null ? ErrorFormat.NUMERIC : errorFormat;
        confirmed = confirmed == null ? Set.of() : Set.copyOf(confirmed);
    }

    /** The defaults, for tests and tools without Spring. */
    public static AbdmSandboxProperties defaults() {
        return new AbdmSandboxProperties(null, null, null, null, null, null);
    }
}
