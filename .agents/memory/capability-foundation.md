---
name: Foundation capabilities
description: Granica między abstrakcyjnymi capabilities a istniejącymi tools i bezpiecznym wykonaniem.
---

Capability Registry jest warstwą opisową nad istniejącym Tool Registry; adapter capability nie wykonuje providera bezpośrednio, tylko deleguje do Action Gateway, który zachowuje Policy, Persistent Runner i Evidence.

**Why:** Foundation ma przygotować przyszły routing capability/provider bez ryzykownego przepinania działającej pętli decyzji, narzędzi i recovery.

**How to apply:** Dodawaj nowe capabilities jako adaptery używające zewnętrznego kontekstu Action Gateway. Rejestruj je osobno, fail-closed przy `isUsable`, blokuj duplikaty i podłączaj router punktowo. Przy wielu providerach niższy `priority` wygrywa, remis pozostaje fail-closed, a brak dostępnego providera zwraca `CAPABILITY_UNAVAILABLE`; router nie omija Action Gateway.