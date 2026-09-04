---
name: Trwały recovery orchestratora
description: Reguły wznawiania planów i wyboru takeover dla akcji narzędziowych.
---

Plan orchestratora musi przechowywać stan, kroki i pamięć wejściową, a proces startowy powinien skanować plany `READY` i `EXECUTING` oraz wznawiać je przez ten sam runner i te same klucze idempotencji. Tylko wykonawcy jawnie oznaczeni jako idempotentni mogą przejąć wygasły lease.

**Why:** Sam replay po ponownym żądaniu nie wystarcza po awarii procesu; automatyczne wznowienie musi też chronić przed powtórzeniem nieidempotentnego efektu zewnętrznego.

**How to apply:** Nowe narzędzie deklaruje idempotencję przy rejestracji. Recovery nie uruchamia ponownie planów `COMPLETED`, `FAILED`, `CANCELLED` ani `WAITING_HUMAN`; decyzje Human Gateway pozostają wymagane.