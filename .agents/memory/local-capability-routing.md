---
name: Routing lokalnych capabilities
description: Zasady wyboru providera i bezpiecznego wykonania capabilities urządzenia lokalnego.
---

Lokalne capabilities są rejestrowane jako provider `local-action-gateway`; orchestrator wybiera go jawnie, a adapter przekazuje żądanie wyłącznie do Local Action Gateway z `deviceId` oddzielonym od payloadu.

**Why:** Jednolity routing nie może otworzyć ścieżki do arbitrary shell ani ominąć Policy Engine, trwałej kolejki lokalnych akcji i Human Gateway dla operacji wymagających zgody.

**How to apply:** Nowe lokalne capabilities dodawaj do jawnej listy registry i policy, waliduj reklamowanie capability przez urządzenie, a brak gatewaya, urządzenia albo jednoznacznego providera traktuj jako błąd fail-closed.