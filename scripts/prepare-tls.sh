#!/usr/bin/env bash
set -euo pipefail
umask 077
DOMAIN="${HOMELAB_DOMAIN:-homelab.example.com}"
TLS_DIR="${HOMELAB_ROOT:-$HOME/deploy/homelab}/shared/tls"
mkdir -p "$TLS_DIR"
if [[ ! -f "$TLS_DIR/privkey.pem" ]]; then
 openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$TLS_DIR/privkey.pem" 2>/dev/null
fi
openssl req -new -key "$TLS_DIR/privkey.pem" -out "$TLS_DIR/origin.csr" -subj "/CN=$DOMAIN" -addext "subjectAltName=DNS:$DOMAIN,DNS:*.$DOMAIN"
echo "Public CSR: $TLS_DIR/origin.csr; private key stays on the server."
