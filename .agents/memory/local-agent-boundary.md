---
name: Granica lokalnego agenta
description: Lokalny bridge wykonuje wyłącznie jawnie zarejestrowane capabilities i traktuje wynik urządzenia jako dane narzędzia.
---

Lokalny klient nie może wykonywać arbitrary shell, czytać sekretów ani rozszerzać uprawnień poza capabilities zaakceptowane przez registry i policy. Wynik urządzenia wraca jako dane narzędzia, a wykonanie jest trwałe, idempotentne i związane z konkretnym urządzeniem.

**Why:** Kanał do prywatnego urządzenia ma większe skutki niż zwykłe narzędzie HTTP; jawna lista capabilities i brak powłoki ograniczają blast radius błędu modelu lub przejętego klienta.

**How to apply:** Każdą nową capability dodawaj osobno do registry, policy, walidacji klienta i Evidence; nie wprowadzaj ogólnego endpointu wykonywania poleceń.