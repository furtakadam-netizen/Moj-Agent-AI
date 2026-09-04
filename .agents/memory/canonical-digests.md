---
name: Kanonizacja digestów
description: Zasada stabilnych hashy dla payloadów i wyników przechodzących przez JSONB.
---

Wszystkie nowe digesty integralności i idempotency muszą powstawać z jednej kanonicznej reprezentacji JSON, która normalizuje klucze obiektów i wartości zgodnie z rzeczywistym JSON/JSONB round-trip. Zmiana kolejności kluczy nie zmienia digestu, ale zmiana wartości ani kolejności tablicy nadal go zmienia.

**Why:** Zwykły JSON.stringify powoduje konflikty dla semantycznie identycznych payloadów i fałszywe odrzucenia replay po normalizacji JSONB.

**How to apply:** Wspólny canonical serializer stosuj do inputHash, outputHash, verifiera i HMAC. Starszy format może być obsługiwany wyłącznie jako jawny, ograniczony fallback odczytu; nowe rekordy zawsze oznaczaj wersją canonical digestu.