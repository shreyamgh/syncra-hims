# TLS certificates for the HTTPS edge

`docker compose --profile tls up -d` starts the `edge` container, which serves the desks and the ABDM
bridge over HTTPS on port 443 (80 redirects). Browsers give the microphone (Shrutlekhan dictation) and
the camera (m-Consultation video) only to HTTPS pages, and the sign-in cookie is `Secure`, so every OPD
and ward computer must open the HIMS at its `https://` address.

The edge reads two files from this directory (or from `SYNCRA_TLS_CERT_DIR`):

| File | Content |
|------|---------|
| `fullchain.pem` | the server certificate followed by the intermediate certificate(s) |
| `privkey.pem` | its private key (readable by the container user; keep the directory itself private to the server's admins) |

Set `SYNCRA_TLS_SERVER_NAME` in `.env` to the name staff type (for example `hims.hospital.in`), and bind the
plain ports to the server itself (`WEB_BIND=127.0.0.1`, `GATEWAY_BIND=127.0.0.1`) so nothing on the LAN
reaches the HIMS without TLS. `make check-prod` checks this.

## Hospital (enterprise) CA: the usual choice for an internal name

1. Generate a key and a certificate request on the server:
   `openssl req -newkey rsa:3072 -nodes -keyout privkey.pem -out hims.csr -subj "/CN=hims.hospital.lan" -addext "subjectAltName=DNS:hims.hospital.lan"`
2. The hospital's IT team signs `hims.csr` with the hospital CA (whose root is already trusted on the
   domain-joined computers) and returns the certificate and the CA chain.
3. Concatenate them into `fullchain.pem` (server certificate first), copy `privkey.pem` beside it, and
   `docker compose restart edge`.

## Let's Encrypt: for a name reachable from the internet (also the ABDM bridge's public URL)

ABDM calls the bridge at its public HTTPS URL (`SYNCRA_ABDM_PUBLIC_URL`), which needs a publicly trusted
certificate. With the name's DNS pointing at the server and port 80 open while issuing:

```
docker run --rm -p 80:80 -v /etc/letsencrypt:/etc/letsencrypt certbot/certbot certonly --standalone \
  -d hims.hospital.in --agree-tos -m it@hospital.in --non-interactive
cp /etc/letsencrypt/live/hims.hospital.in/fullchain.pem /etc/letsencrypt/live/hims.hospital.in/privkey.pem infra/tls/
```

Stop the edge while issuing (it holds port 80), or use the DNS-01 challenge (`--preferred-challenges dns`)
for names that are not reachable from the internet. Certificates last 90 days: schedule `certbot renew`
with a deploy hook that copies the files here and runs `docker compose restart edge`.

## Development and pilots

`./scripts/dev-tls.sh hims.hospital.lan 192.168.10.20` makes a local CA (`dev-ca.pem`) and a certificate
for localhost and the names given. Import `dev-ca.pem` as a trusted root certificate on each computer that
opens the desks. Never use the development CA in production; the script refuses when `.env` says production.
