#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# Development / pilot TLS: creates a local certificate authority (once) and a server certificate
# signed by it for the names and addresses given, in infra/tls/ (fullchain.pem, privkey.pem), for
# `docker compose --profile tls up -d`.
#
#   ./scripts/dev-tls.sh                          # localhost only
#   ./scripts/dev-tls.sh hims.hospital.lan 192.168.10.20
#
# Browsers trust the certificate once infra/tls/dev-ca.pem is imported as a trusted root on each
# OPD/ward computer. For production use a certificate from the hospital's CA or Let's Encrypt
# (infra/tls/README.md); this script refuses to run when .env says SYNCRA_ENVIRONMENT=production.
# -----------------------------------------------------------------------------
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="$ROOT_DIR/infra/tls"
command -v openssl >/dev/null || { echo "dev-tls: openssl is required" >&2; exit 1; }
if [[ -f "$ROOT_DIR/.env" ]] && grep -q '^SYNCRA_ENVIRONMENT=production' "$ROOT_DIR/.env"; then
  echo "dev-tls: refusing: production uses the hospital's CA or Let's Encrypt (infra/tls/README.md)" >&2
  exit 1
fi

names=("localhost" "$@")
san="IP:127.0.0.1"
for name in "${names[@]}"; do
  if [[ "$name" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then san+=",IP:$name"; else san+=",DNS:$name"; fi
done

umask 077
mkdir -p "$DIR"
if [[ ! -f "$DIR/dev-ca.key" ]]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
    -subj "/CN=Syncra HIMS development CA" -keyout "$DIR/dev-ca.key" -out "$DIR/dev-ca.pem" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  echo "dev-tls: created the development CA $DIR/dev-ca.pem (import it as a trusted root on the desk computers)"
fi

csr="$(mktemp)"; ext="$(mktemp)"
trap 'rm -f "$csr" "$ext"' EXIT
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=${1:-localhost}" \
  -keyout "$DIR/privkey.pem" -out "$csr" 2>/dev/null
printf 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\n' "$san" >"$ext"
# 397 days: the longest validity browsers accept for a server certificate.
openssl x509 -req -in "$csr" -CA "$DIR/dev-ca.pem" -CAkey "$DIR/dev-ca.key" -CAcreateserial -days 397 \
  -extfile "$ext" -out "$DIR/server.pem" 2>/dev/null
cat "$DIR/server.pem" "$DIR/dev-ca.pem" >"$DIR/fullchain.pem"
rm -f "$DIR/server.pem" "$DIR/dev-ca.srl"
# The edge container runs as an unprivileged user: the key must be readable by it (the directory is not shared).
chmod 644 "$DIR/fullchain.pem" "$DIR/privkey.pem"
echo "dev-tls: wrote $DIR/fullchain.pem and privkey.pem for: ${san//,/, }"
