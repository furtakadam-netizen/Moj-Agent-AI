---
name: Multi-model consultation fan-out
description: Niezależne konsultacje modeli używają jednego wejścia, równoległego fan-outu i częściowego wyniku.
---

`model.consultMany` jest koordynatorem capability, nie drugim plannerem: każdy provider dostaje ten sam request, nie widzi wyników peerów, a awaria jednego nie anuluje pozostałych. PRIMARY AGENT wybiera capability przez jawny `capability_call`, a kolejna decyzja dostaje wyłącznie bounded observation. Waliduj request zarówno przed routingiem orchestratora, jak i na granicy capability/gateway, bo capability może być wywołana poza główną pętlą.

**Why:** Konsultacja ma wspierać decyzję PRIMARY AGENT bez oddawania modelowi zewnętrznemu kontroli nad celem, planem lub kolejnymi capabilities.

**How to apply:** Utrzymuj stabilny provider registry z fail-closed availability. Odrzucaj pustą lub zduplikowaną listę providerów przed fan-outem. Pełny wynik zachowuj w istniejącym step result, ale do następnego decision context przekazuj observation z preview do 300 znaków; zachowuj status `completed`, `partial` albo `failed` i blokuj drugie consultMany w tym samym planie.