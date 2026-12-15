#!/usr/bin/env bash
# Etapa de ingresso simulada (bootstrap.test.ts): sai com o código de $STUB_STATE/ingress_code.
printf 'ingress %s\n' "$*" >>"$STUB_STATE/log"
exit "$(cat "$STUB_STATE/ingress_code" 2>/dev/null || echo 0)"
