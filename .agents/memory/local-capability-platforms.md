---
name: Platformowe capabilities lokalnego klienta
description: Capabilities zależne od systemu muszą pozostać po stronie klienta i być reklamowane dopiero po lokalnej weryfikacji.
---

Zależności clipboard/powiadomień oraz ich wykrywanie należą do klienta lokalnego, nie do bundla API. Klient reklamuje pliki dopiero z działającym `AGENT_LOCAL_ROOT`, a capabilities systemowe tylko na obsługiwanej platformie i z wymaganym środowiskiem graficznym.

**Why:** Pakiety platformowe mogą mieć własny kod CommonJS/ESM i odwołania do `import.meta.url`; wciągnięcie ich do niewłaściwego bundla psuje klienta, a serwer nie powinien udawać możliwości urządzenia.

**How to apply:** Buduj klienta lokalnego w formacie natywnym dla jego zależności, nie importuj handlerów urządzenia do API, waliduj realpath katalogu roboczego i sprawdzaj reklamowane capabilities przed zakolejkowaniem akcji.