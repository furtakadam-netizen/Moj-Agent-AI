---
name: Pętla decyzji modelu
description: Granica między propozycją modelu a trwałym, bezpiecznym wykonaniem kolejnej akcji.
---

Model może wybrać następne narzędzie, finalizację albo wymaganie decyzji człowieka, ale jego odpowiedź jest tylko danymi wejściowymi do walidacji. Model nie wykonuje narzędzi bezpośrednio.

**Why:** Dostęp do narzędzia musi pozostać kontrolowany przez Tool Registry, Policy Engine, Action Gateway i Persistent Action Runner; dzięki temu fallback bez providera zachowuje te same gwarancje co provider modelowy.

**How to apply:** Każdą decyzję waliduj ścisłym kontraktem, zapisz trwale przed wykonaniem następnego kroku i przekazuj wynik kolejnej decyzji jako obserwację. Human Gateway wznowiony po APPROVE musi używać tego samego trwałego action key.