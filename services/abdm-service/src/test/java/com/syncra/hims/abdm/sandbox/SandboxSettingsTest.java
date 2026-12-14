package com.syncra.hims.abdm.sandbox;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.syncra.hims.abdm.config.AbdmProperties;
import com.syncra.hims.abdm.config.AbdmSandboxProperties;
import com.syncra.hims.abdm.config.AbdmSandboxProperties.ChecksumEncoding;
import com.syncra.hims.abdm.config.AbdmSandboxProperties.ErrorFormat;
import com.syncra.hims.abdm.config.AbdmSandboxProperties.Item;
import com.syncra.hims.abdm.gateway.AbdmPaths;
import com.syncra.hims.abdm.support.TestProperties;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

/** The ABDM details to confirm in the sandbox are settings, applied where messages are built. */
class SandboxSettingsTest {

    private static final String RECORD = "{\"resourceType\":\"Bundle\"}";

    @Test
    void defaultsMatchWhatWasBuiltAgainstTheSimulatedGateway() {
        SandboxSettings settings = new SandboxSettings(AbdmSandboxProperties.defaults(), TestProperties.abdm(false, true));
        assertThat(settings.path(AbdmPaths.HIU_CONSENT_FETCH)).isEqualTo("/consent/v3/fetch");
        assertThat(settings.abhaNumber("91123456789012")).isEqualTo("91-1234-5678-9012");
        assertThat(settings.checksum(RECORD)).matches("[0-9a-f]{32}");
        assertThat(settings.error(1400, "Bad request")).containsEntry("code", 1400).containsEntry("message", "Bad request");
        SandboxSettings.Checklist checklist = settings.checklist();
        assertThat(checklist.items()).extracting(SandboxSettings.Check::item).containsExactly(Item.values());
        assertThat(checklist.items()).allMatch(c -> c.status() == SandboxSettings.Status.TO_CONFIRM);
        assertThat(checklist.paths()).anyMatch(p -> p.name().equals("HIU_CONSENT_ON_FETCH") && p.direction().equals("INBOUND"));
        assertThat(checklist.production()).isFalse();
    }

    @Test
    void sandboxFindingsAreAppliedAndRecordedAsConfirmed() {
        AbdmSandboxProperties found = new AbdmSandboxProperties(Map.of("hiu.consent.fetch", "/consent/v3/fetch-details",
                "GENERATE_LINK_TOKEN", "/v3/token/generate"), AbdmSandboxProperties.AbhaNumberFormat.DIGITS,
                ChecksumEncoding.MD5_BASE64, ErrorFormat.ABDM_STRING, Set.of(Item.PATHS, Item.CHECKSUM),
                "CONSENT_ON_NOTIFY=/consent/v3/request/hip/on-notify-v2");
        SandboxSettings settings = new SandboxSettings(found, TestProperties.abdm(false, true));
        assertThat(settings.path(AbdmPaths.HIU_CONSENT_FETCH)).isEqualTo("/consent/v3/fetch-details");
        assertThat(settings.path(AbdmPaths.GENERATE_LINK_TOKEN)).isEqualTo("/v3/token/generate");
        assertThat(settings.path(AbdmPaths.CONSENT_ON_NOTIFY)).as("from the .env list").isEqualTo("/consent/v3/request/hip/on-notify-v2");
        assertThat(settings.path(AbdmPaths.HIU_CONSENT_REQUEST_INIT)).isEqualTo(AbdmPaths.HIU_CONSENT_REQUEST_INIT);
        assertThat(settings.abhaNumber("91-1234-5678-9012")).isEqualTo("91123456789012");
        assertThat(settings.checksum(RECORD)).endsWith("==");
        assertThat(settings.error(1404, "Not found")).containsEntry("code", "ABDM-1404");
        assertThat(settings.checklist().items()).filteredOn(c -> c.status() == SandboxSettings.Status.CONFIRMED)
                .extracting(SandboxSettings.Check::item).containsExactlyInAnyOrder(Item.PATHS, Item.CHECKSUM);
        assertThat(settings.checklist().paths()).filteredOn(SandboxSettings.PathEntry::overridden).hasSize(3);
    }

    @Test
    void onlyOutboundPathsCanBeReplacedAndOnlyWithPaths() {
        AbdmProperties abdm = TestProperties.abdm(false, true);
        assertThatThrownBy(() -> new SandboxSettings(new AbdmSandboxProperties(Map.of("HIU_CONSENT_NOTIFY", "/api/v3/x"),
                null, null, null, null, null), abdm)).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("not an outbound ABDM path");
        assertThatThrownBy(() -> new SandboxSettings(new AbdmSandboxProperties(Map.of("NO_SUCH_PATH", "/x"),
                null, null, null, null, null), abdm)).isInstanceOf(IllegalStateException.class);
        assertThatThrownBy(() -> new AbdmSandboxProperties(null, null, null, null, null, "SESSIONS"))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("NAME=/path");
        assertThatThrownBy(() -> new SandboxSettings(new AbdmSandboxProperties(Map.of("SESSIONS", "https://evil.test/x"),
                null, null, null, null, null), abdm)).isInstanceOf(IllegalStateException.class).hasMessageContaining("starting with /");
    }

    @Test
    void checksumsFromOtherHospitalsAreAcceptedInAnyEncodingSeen() {
        for (ChecksumEncoding encoding : ChecksumEncoding.values()) {
            String checksum = new SandboxSettings(new AbdmSandboxProperties(null, null, encoding, null, null, null),
                    TestProperties.abdm(false, true)).checksum(RECORD);
            assertThat(SandboxSettings.checksumMatches(checksum, RECORD)).as(encoding.name()).isTrue();
            assertThat(SandboxSettings.checksumMatches(checksum, RECORD + " ")).as(encoding.name()).isFalse();
        }
    }

    @Test
    void anUnpinnedTokenIssuerNeedsActionInProduction() {
        AbdmProperties sandbox = TestProperties.abdm(false, true);
        AbdmProperties production = new AbdmProperties(false, "abdm", sandbox.hipId(), sandbox.hipName(), sandbox.gateway(),
                sandbox.abha(), sandbox.callbacks(), sandbox.dataPush(), sandbox.linking(), sandbox.scanShare(),
                sandbox.discovery(), sandbox.otp(), sandbox.hiu(), sandbox.fhir());
        SandboxSettings.Check issuer = new SandboxSettings(AbdmSandboxProperties.defaults(), production).checklist().items()
                .stream().filter(c -> c.item() == Item.TOKEN_ISSUER).findFirst().orElseThrow();
        assertThat(issuer.status()).isEqualTo(SandboxSettings.Status.ACTION_NEEDED);
        assertThat(issuer.setting()).contains("Not pinned");
    }
}
