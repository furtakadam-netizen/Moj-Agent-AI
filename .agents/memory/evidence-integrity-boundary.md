---
name: Granica integralności Evidence
description: Granica ochrony evidence przed bezpośrednim autorem PostgreSQL.
---

HMAC z kluczem pozostającym poza PostgreSQL może uwierzytelnić treść zachowanego evidence, wynik oraz ich tożsamość. Nie należy jednak przedstawiać go jako pełnej odporności na administratora bazy: taki podmiot może usunąć rekord, odtworzyć wcześniejszy poprawnie podpisany stan albo zastąpić cały stan workflow.

**Why:** In-process MAC nie dowodzi, że rekord kiedyś istniał, ani nie zapewnia świeżości i monotoniczności stanu wobec podmiotu kontrolującego trwały zapis.

**How to apply:** Silniejszą gwarancję deklaruj dopiero po dodaniu niezależnego, append-only/WORM trust anchor lub zewnętrznego podpisującego/KMS z monotonicznym dziennikiem; dla efektów nadal wymagaj idempotencji downstream.