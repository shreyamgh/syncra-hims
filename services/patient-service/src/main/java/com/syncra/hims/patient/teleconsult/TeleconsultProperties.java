package com.syncra.hims.patient.teleconsult;

import java.net.URI;
import java.util.Locale;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * m-Consultation settings ({@code syncra.teleconsult.*}).
 *
 * @param hospitalName    letterhead of the prescription PDF
 * @param hospitalAddress its address line
 * @param hospitalPhone   its telephone
 * @param videoLinkBase   optional HTTPS base of the hospital's own meeting server (for example a self-hosted
 *                        Jitsi Meet); each consultation then also gets the link {@code <base>/<room>} for a
 *                        patient joining from their own phone. Without it, only the built-in video is offered.
 * @param iceServers      JSON array of WebRTC ICE servers for the built-in video, as the browser's
 *                        {@code RTCPeerConnection} takes them: {@code [{"urls":["turn:turn.hospital.in:3478"],
 *                        "username":"…","credential":"…"}]}. Empty: direct connections only (same network or VPN).
 */
@ConfigurationProperties(prefix = "syncra.teleconsult")
public record TeleconsultProperties(String hospitalName, String hospitalAddress, String hospitalPhone,
                                    URI videoLinkBase, String iceServers) {

    public TeleconsultProperties {
        if (hospitalName == null || hospitalName.isBlank()) {
            hospitalName = "Hospital name not configured (set SYNCRA_HOSPITAL_NAME)";
        }
        if (videoLinkBase != null && videoLinkBase.toString().isBlank()) {
            videoLinkBase = null;
        }
        if (videoLinkBase != null && !"https".equals(String.valueOf(videoLinkBase.getScheme()).toLowerCase(Locale.ROOT))) {
            throw new IllegalStateException("syncra.teleconsult.video-link-base must be an https:// URL");
        }
        if (iceServers == null || iceServers.isBlank()) {
            iceServers = "[]";
        }
    }

    /** The external meeting link of a consultation's room, when a meeting server is configured. */
    public String videoLink(String room) {
        if (videoLinkBase == null) {
            return null;
        }
        String base = videoLinkBase.toString();
        return (base.endsWith("/") ? base : base + "/") + "syncra-" + room;
    }
}
