---
name: Granica konsultacji modelu
description: Zasady dla niezaufanej semantycznej konsultacji modelu nad już pobranym evidence.
---

`model.consult` jest ekspercką konsultacją, nie drugim agentem: dostaje zadanie, immutable binding i evidence, a zwraca wyłącznie wynik walidowany przez schema. Nie może wykonywać narzędzi, zmieniać celu, kandydata, rynku ani oznaczać całego zadania jako complete.

**Why:** Semantyka evidence zależy od kontekstu i języka, ale oddanie modelowi kontroli nad provenance lub wykonaniem pozwoliłoby ominąć istniejące policy, gateway i completion invariants.

**How to apply:** Traktuj wynik konsultacji jak niezaufany tool result i przekazuj go PRIMARY AGENT tylko jako dodatkowy kontekst decyzji. Przy braku modelu używaj konserwatywnego `PARTIAL/MISSING`; nie rozszerzaj deterministycznego fallbacku o kolejne słowniki semantyczne.