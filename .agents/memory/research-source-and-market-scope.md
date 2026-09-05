---
name: Ograniczony research i rynek
description: Zasady dla researchu ograniczonego do jednego URL oraz budowania slotów rynkowych.
---

Jawne polecenie użycia konkretnego URL bez search i innych źródeł tworzy lokalny invariant `EXACT_URL`: dozwolony jest tylko ten fetch, a brak evidence kończy się wynikiem częściowym. Nie używaj stagnation ani link discovery do rozszerzania takiego researchu.

**Why:** Ogólny fallback researchu może próbować odzyskać braki przez inne źródła, co narusza wyraźne ograniczenie użytkownika i może wprowadzić evidence z niewłaściwego rynku.

**How to apply:** Wykrywaj EXACT_URL już w planowaniu, powtarzaj ograniczenie w autonomous fallback i walidacji decyzji. Market slots twórz wyłącznie dla rynków nazwanych w aktualnym celu; nie wyprowadzaj ich z luźnych, przypadkowych dopasowań kodów.