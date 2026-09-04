---
name: Daty w providerach trwałych
description: Normalizacja dat wejściowych w providerach wykonywanych przez trwały runner.
---

Provider wywoływany przez trwały Action Runner nie może zakładać, że pola datowe nadal są instancjami `Date`. Wykonanie może przejść przez JSONB i wrócić ze stringami ISO.

**Why:** Obliczenia oparte bezpośrednio na `getTime()` lub podobnych metodach Date mogą wtedy zakończyć krok narzędzia mimo poprawnej walidacji wejścia przed zapisaniem.

**How to apply:** Na wejściu każdej implementacji providera ponownie przepuść payload przez ten sam ścisły schema, zanim wykonasz obliczenia lub wywołasz zewnętrzne API. Wynik również waliduj kontraktem providera.