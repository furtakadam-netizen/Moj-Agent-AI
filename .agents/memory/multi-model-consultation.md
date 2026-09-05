---
name: Multi-model consultation fan-out
description: Niezależne konsultacje modeli używają jednego wejścia, równoległego fan-outu i częściowego wyniku.
---

`model.consultMany` jest koordynatorem capability, nie drugim plannerem: każdy provider dostaje ten sam request, nie widzi wyników peerów, a awaria jednego nie anuluje pozostałych.

**Why:** Pierwsza wersja ma zastąpić ręczne kopiowanie promptów bez wprowadzania automatycznej syntezy ani zmiany głównej pętli decyzji PRIMARY AGENT.

**How to apply:** Utrzymuj stabilny provider registry z fail-closed availability. Zwracaj wszystkie indywidualne wyniki oraz status `completed`, `partial` albo `failed`; podłączenie capability do wyboru PRIMARY AGENT pozostaje osobnym krokiem.