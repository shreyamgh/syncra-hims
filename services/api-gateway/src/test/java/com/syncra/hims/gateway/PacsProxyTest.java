package com.syncra.hims.gateway;

import static org.assertj.core.api.Assertions.assertThat;

import com.nimbusds.jose.jwk.source.ImmutableSecret;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import javax.crypto.spec.SecretKeySpec;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.reactive.server.WebTestClient;

/**
 * The browser's view of the PACS through the gateway, against a stand-in Orthanc: the viewer's
 * DICOMweb and OHIF requests reach Orthanc with the gateway's service credentials only, and
 * nothing of Orthanc's own authentication (credentials, challenges, cookies) reaches the browser.
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "syncra.gateway.jwt.secret=" + PacsProxyTest.SECRET,
            "syncra.gateway.jwt.issuer=https://auth.test",
            "syncra.gateway.jwt.audience=syncra-hims",
            "syncra.gateway.cors.allowed-origins=http://localhost:4200",
            "syncra.gateway.orthanc.username=pacs",
            "syncra.gateway.orthanc.password=pacs-secret",
            "SYNCRA_ROUTES_PATIENT_SERVICE_URI=http://127.0.0.1:1",
            "SYNCRA_ROUTES_BILLING_SERVICE_URI=http://127.0.0.1:1",
            "SYNCRA_ROUTES_ABDM_SERVICE_URI=http://127.0.0.1:1",
            "SYNCRA_ROUTES_AI_SERVICE_URI=http://127.0.0.1:1",
            "SYNCRA_ROUTES_AI_SERVICE_WS_URI=ws://127.0.0.1:1",
            "spring.data.redis.port=1",
            "management.server.port=0"
        })
class PacsProxyTest {

    static final String SECRET = "pacs-test-secret-pacs-test-secret-01234567";
    static final String SERVICE_CREDENTIALS = "Basic " + Base64.getEncoder()
            .encodeToString("pacs:pacs-secret".getBytes(StandardCharsets.UTF_8));

    /** What the stand-in Orthanc last received, by path. */
    static final Map<String, Map<String, String>> RECEIVED = new ConcurrentHashMap<>();
    static final HttpServer ORTHANC = orthanc();

    @DynamicPropertySource
    static void orthancUri(DynamicPropertyRegistry registry) {
        registry.add("syncra.gateway.orthanc.uri", () -> "http://127.0.0.1:" + ORTHANC.getAddress().getPort());
    }

    @AfterAll
    static void stop() {
        ORTHANC.stop(0);
    }

    @Autowired
    private WebTestClient client;

    @BeforeEach
    void timeout() {
        client = client.mutate().responseTimeout(Duration.ofSeconds(20)).build();
        RECEIVED.clear();
    }

    @Test
    void theViewerReadsStudiesWithTheGatewaysCredentialsNeverTheBrowsers() {
        String doctor = token("DOCTOR");
        client.get().uri("/pacs/dicom-web/studies?PatientID=SYNC-20261120-0001")
                .headers(h -> h.setBearerAuth(doctor))
                .cookie("SESSION", "browser-session")
                .exchange()
                .expectStatus().isOk()
                .expectHeader().doesNotExist(HttpHeaders.WWW_AUTHENTICATE)
                .expectHeader().doesNotExist(HttpHeaders.SET_COOKIE)
                .expectHeader().doesNotExist(HttpHeaders.AUTHORIZATION)
                .expectBody(String.class).value(body -> assertThat(body).contains("1.2.840.113619"));

        Map<String, String> upstream = RECEIVED.get("/dicom-web/studies");
        assertThat(upstream).as("the request reached Orthanc without the /pacs prefix").isNotNull();
        assertThat(upstream.get("authorization")).isEqualTo(SERVICE_CREDENTIALS);
        assertThat(upstream.get("cookie")).as("browser cookies stay at the gateway").isNull();

        // The OHIF viewer pages are served the same way, with the viewer cookie instead of a bearer token.
        client.get().uri("/pacs/ohif/viewer?StudyInstanceUIDs=1.2.3").cookie("SYNCRA_PACS", doctor)
                .exchange()
                .expectStatus().isOk()
                .expectHeader().doesNotExist(HttpHeaders.SET_COOKIE);
        assertThat(RECEIVED.get("/ohif/viewer").get("authorization")).isEqualTo(SERVICE_CREDENTIALS);
    }

    @Test
    void orthancRefusingTheGatewayNeverPromptsTheBrowserForPacsCredentials() {
        client.get().uri("/pacs/dicom-web/studies/refused/series")
                .headers(h -> h.setBearerAuth(token("RADIOLOGIST")))
                .exchange()
                .expectStatus().isEqualTo(502)
                .expectHeader().doesNotExist(HttpHeaders.WWW_AUTHENTICATE);
        // Staff without access to images are stopped at the gateway, before Orthanc.
        client.get().uri("/pacs/dicom-web/studies").headers(h -> h.setBearerAuth(token("BILLING_CLERK")))
                .exchange().expectStatus().isForbidden();
        assertThat(RECEIVED).doesNotContainKey("/dicom-web/studies");
    }

    // ------------------------------------------------------------------ helpers

    /**
     * Answers DICOMweb and OHIF paths when called with the service credentials; challenges a
     * request with Basic authentication otherwise, and always for {@code .../refused/...}.
     * Every answer also tries to set a cookie, which the gateway must not pass on.
     */
    private static HttpServer orthanc() {
        try {
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/", PacsProxyTest::answer);
            server.start();
            return server;
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static void answer(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        Map<String, String> headers = new ConcurrentHashMap<>();
        exchange.getRequestHeaders().forEach((name, values) -> headers.put(name.toLowerCase(), String.join(",", values)));
        RECEIVED.put(path, headers);
        exchange.getResponseHeaders().add("Set-Cookie", "orthanc=internal; Path=/");
        boolean authorised = SERVICE_CREDENTIALS.equals(exchange.getRequestHeaders().getFirst("Authorization"));
        if (!authorised || path.contains("/refused/")) {
            exchange.getResponseHeaders().add("WWW-Authenticate", "Basic realm=\"Orthanc Secure Area\"");
            exchange.sendResponseHeaders(401, -1);
            exchange.close();
            return;
        }
        byte[] body = (path.startsWith("/dicom-web/")
                ? "[{\"0020000D\":{\"vr\":\"UI\",\"Value\":[\"1.2.840.113619.2.55.3\"]}}]"
                : "<!doctype html><title>OHIF Viewer</title>").getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", path.startsWith("/dicom-web/") ? "application/dicom+json" : "text/html");
        exchange.sendResponseHeaders(200, body.length);
        exchange.getResponseBody().write(body);
        exchange.close();
    }

    private static String token(String role) {
        NimbusJwtEncoder encoder = new NimbusJwtEncoder(new ImmutableSecret<>(
                new SecretKeySpec(SECRET.getBytes(StandardCharsets.UTF_8), "HmacSHA256")));
        Instant now = Instant.now();
        JwtClaimsSet claims = JwtClaimsSet.builder().issuer("https://auth.test").subject("dr.rao")
                .audience(List.of("syncra-hims")).issuedAt(now).expiresAt(now.plus(Duration.ofHours(1)))
                .claim("roles", List.of(role)).build();
        return encoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), claims)).getTokenValue();
    }
}
