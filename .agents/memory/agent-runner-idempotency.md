---
name: Idempotencja trwałego runnera
description: Reguły zachowania trwałych wykonań agenta i bezpiecznego przejmowania pracy.
---

Każde wykonanie agenta musi przechodzić przez trwały Task i Action w PostgreSQL, identyfikowane tym samym unikalnym kluczem idempotencji. Klucz jest trwale związany z hashem pierwszego payloadu; tylko identyczny payload może otrzymać replay.

**Why:** Duplikaty żądań i wznowienia po błędzie nie mogą powtarzać kosztownych efektów ani zwracać wyniku należącego do innego payloadu. Sama dzierżawa nie wystarcza, bo stary worker może zakończyć pracę po przejęciu jej przez nowy.

**How to apply:** Klient zachowuje klucz wyłącznie przy ponowieniu tego samego żądania. Runner zapisuje input hash przed claimem i odrzuca zmianę payloadu także przy wyścigu; worker używa tokenu własności, odnawia dzierżawę i finalizuje rekord tylko z aktualnym tokenem.

Wygasły lease nie może automatycznie uruchomić ponownie efektu o nieznanej idempotencji. Domyślnie takie wykonanie kończy się fail-closed; takeover jest dozwolony tylko po jawnej deklaracji idempotentnego wykonawcy i z przekazaniem stabilnego klucza do systemu zewnętrznego.

**Why:** Fencing chroni zapis wyniku, ale nie cofa efektu wykonanego przed utratą lease. Exactly-once wymaga deduplikacji po stronie granicy zewnętrznej.

**How to apply:** Efekty bez downstream idempotency używają domyślnego `abort`. Tryb idempotentnego takeover wolno włączyć tylko wtedy, gdy executor przekazuje stabilny klucz do systemu, który atomowo deduplikuje operację. Ostatnia próba zawsze kończy się bez przekroczenia limitu.

Wszystkie produkcyjne akcje agenta muszą wejść przez Action Gateway; route nie może bezpośrednio składać runnera i wykonawcy.

**Why:** Jedna bramka uniemożliwia przypadkowe pominięcie trwałości i idempotencji przez nowy endpoint.

**How to apply:** Test architektoniczny ma blokować użycie wewnętrznego runnera lub handlera poza modułem gatewaya.

Action Gateway wymaga niepodrabialnego grantu `allow` z Policy Engine. Brak jawnej reguły polityki oznacza `deny`; `approval` nie może być traktowane jak `allow`.

**Why:** Samo wywołanie polityki w route można przypadkowo pominąć. Walidacja grantu wewnątrz gatewaya wymusza kontrolę także dla przyszłych punktów wejścia.

**How to apply:** Każda nowa akcja dostaje jawną decyzję, a test bypassu musi potwierdzać, że podrobiony grant nie dociera do runnera ani PostgreSQL.

Action może otrzymać status `completed` dopiero po zapisaniu obiektywnego dowodu i pozytywnej, oddzielnej weryfikacji wyniku. Błąd weryfikacji oznacza `failed` i brak wyniku końcowego.

**Why:** Sam sukces wykonawcy nie dowodzi poprawności rezultatu; trwały runner musi odróżniać wykonanie od potwierdzonego wykonania.

**How to apply:** Każdy typ akcji dostarcza generator dowodu i niezależny weryfikator. Trwała koperta evidence zawiera akcję, czas, status, hashe wejścia i wyjścia, status weryfikacji oraz dowód bez zapisywania treści wejścia. PostgreSQL wymusza, że `completed` ma jednocześnie `verified`, niepusty evidence i wynik; replay waliduje także strukturę koperty i hash wyniku. Finalizacja nadal wymaga aktualnego fencing tokenu.

Po nieudanej weryfikacji correction policy wybiera jawnie jedną z pięciu strategii. Retry i replan zachowują pierwotny klucz idempotencji oraz mają trwały limit prób; `REQUEST_HUMAN` i `ABORT` są terminalne.

**Why:** Automatyczne ponawianie bez klasyfikacji błędu może powtarzać trwały błąd, a reset licznika po restarcie prowadzi do nieskończonych wykonań.

**How to apply:** `RETRY_SAME` wymaga jawnego sygnału weryfikatora, że identyczne wejście może zadziałać. Zmienione wejście i replan są zapisywane przed retry. Osiągnięcie limitu przechodzi fail-closed do `ABORT`.

Human Gateway działa wyłącznie jako moduł backendowy i wymaga niepodrabialnego grantu Policy Engine. Każda decyzja jest związana z konkretnym Action i Task, ma TTL oraz własny klucz idempotencji.

**Why:** Publiczna lub nieskopowana zgoda tworzyłaby obejście Policy/Gateway, a zgoda bez wygaśnięcia mogłaby zostać użyta długo po zmianie kontekstu akcji.

**How to apply:** `APPROVE_ONCE` jest konsumowane atomowo przy claimie. Pozostałe zgody obowiązują tylko wskazaną akcję do wygaśnięcia; replay klucza zwraca tę samą decyzję i nie pozwala przypisać jej innej akcji.