---
name: Idempotencja trwałego runnera
description: Reguły zachowania trwałych wykonań agenta i bezpiecznego przejmowania pracy.
---

Każde wykonanie agenta musi przechodzić przez trwały Task i Action w PostgreSQL, identyfikowane tym samym unikalnym kluczem idempotencji. Ponowienie z tym kluczem zwraca zapisany wynik zamiast uruchamiać akcję ponownie.

**Why:** Duplikaty żądań i wznowienia po błędzie nie mogą powtarzać kosztownych efektów. Sama dzierżawa nie wystarcza, bo stary worker może zakończyć pracę po przejęciu jej przez nowy.

**How to apply:** Klient zachowuje klucz przy ponowieniu. Worker używa tokenu własności, odnawia dzierżawę i finalizuje rekord tylko warunkowo z aktualnym tokenem; testy muszą obejmować replay, błąd, współbieżność i fencing po wygaśnięciu.

Wszystkie produkcyjne akcje agenta muszą wejść przez Action Gateway; route nie może bezpośrednio składać runnera i wykonawcy.

**Why:** Jedna bramka uniemożliwia przypadkowe pominięcie trwałości i idempotencji przez nowy endpoint.

**How to apply:** Test architektoniczny ma blokować użycie wewnętrznego runnera lub handlera poza modułem gatewaya.